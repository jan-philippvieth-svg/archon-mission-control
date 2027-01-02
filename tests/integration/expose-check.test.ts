import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "../../src/ai/connections.ts";
import { createApp } from "../../src/app.ts";
import { main } from "../../src/cli.ts";
import { parseConfig } from "../../src/config/load.ts";
import { DB_FILE } from "../../src/store/db.ts";
import { runExposeCheck } from "../../src/validate/expose.ts";
import { sha256Hex } from "../../src/web/auth.ts";
import { SYNTHETIC_PROJECTS } from "../fixtures/harness.ts";

const ROOT = join(import.meta.dir, "../..");
const DIR = join(ROOT, `.amc-tmp/expose-check-${crypto.randomUUID()}`);
const PUBLIC = "https://mission-control.example.com";
const OVERLAY_ENV = { AMC_HTTPS_OVERLAY: "on", AMC_PUBLIC_HOST: "mission-control.example.com" };

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** The configuration docs/https-exposure.md asks for, on a fresh data directory. */
function prepared(extra: Record<string, unknown> = {}) {
  const dataDir = join(DIR, crypto.randomUUID());
  mkdirSync(dataDir, { recursive: true });
  return parseConfig({
    dataDir,
    projects: SYNTHETIC_PROJECTS,
    server: { trustedProxies: ["127.0.0.1/32"] },
    auth: {
      mode: "token",
      users: [
        {
          name: "ops",
          role: "operator",
          tokenSha256: sha256Hex("synthetic-ops"),
          realms: ["private", "business"],
        },
      ],
    },
    ai: { http: { exposure: "external", publicUrl: PUBLIC } },
    ...extra,
  });
}

const statusOf = (report: Awaited<ReturnType<typeof runExposeCheck>>) =>
  Object.fromEntries(report.checks.map((c) => [c.id, c.status]));

/** Answers like Caddy in front of Mission Control. */
function fakePublic(overrides: Record<string, Response> = {}): typeof fetch {
  const hsts = { "strict-transport-security": "max-age=31536000" };
  return (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    const own = overrides[path];
    if (own) return own;
    if (path === "/mcp")
      return new Response("", {
        status: 401,
        headers: { ...hsts, "www-authenticate": 'Bearer realm="archon-mission-control"' },
      });
    if (path === "/.well-known/oauth-authorization-server")
      return Response.json({ issuer: PUBLIC }, { headers: hsts });
    if (path === "/login" || path === "/oauth/authorize")
      return new Response("", { status: 401, headers: { ...hsts, "www-authenticate": "Basic" } });
    return new Response("", { status: 404, headers: hsts });
  }) as typeof fetch;
}

describe("amc expose-check", () => {
  test("the default configuration is not ready to go public", async () => {
    const report = await runExposeCheck({ config: parseConfig({ dataDir: DIR }), env: {} });
    expect(report.status).toBe("fail");
    expect(statusOf(report)).toMatchObject({
      "expose.config": "fail",
      "expose.tls": "fail",
      "expose.cookie": "fail",
    });
  });

  test("internal exposure is reported as not public", async () => {
    const config = prepared({
      ai: { http: { exposure: "internal", internalHosts: ["mission-control:4310"] } },
    });
    const report = await runExposeCheck({ config, env: OVERLAY_ENV });
    const check = report.checks.find((c) => c.id === "expose.config");
    expect(check?.status).toBe("fail");
    expect(check?.details).toEqual([
      'ai.http.exposure is "internal"; set "external" in a reviewed change',
      "internal exposure serves bearer tokens to mission-control:4310 only; it needs no public address (docs/ai-openwebui.md)",
    ]);
  });

  test("the prepared configuration passes offline; the database stays untouched", async () => {
    const config = prepared();
    const app = createApp({ config, secrets: {} });
    createConnection(
      app.db,
      config,
      {
        name: "synthetic remote",
        clientType: "claude-remote",
        transport: "http",
        auth: "token",
        scopes: ["cb-demo-docs"],
        expiresInDays: 7,
      },
      { actor: { name: "ops", kind: "operator" }, visibleProjects: ["cb-demo-docs"] },
      Date.now(),
    );
    app.db.close();
    const file = join(config.dataDir, DB_FILE);
    const before = {
      hash: sha256Hex(readFileSync(file).toString("hex")),
      mtime: statSync(file).mtimeMs,
    };

    const report = await runExposeCheck({ config, env: OVERLAY_ENV });
    expect(statusOf(report)).toEqual({
      "expose.config": "pass",
      "expose.tls": "pass",
      "expose.cookie": "pass",
      "expose.routes": "pass",
      "expose.scopes": "pass",
      "expose.rate-limits": "pass",
      "expose.dashboard": "pass",
    });
    const routes = report.checks.find((c) => c.id === "expose.routes");
    expect(routes?.details).toContain("GET /mcp → 401");
    expect(routes?.details).toContain("POST /oauth/token → 401");
    expect(sha256Hex(readFileSync(file).toString("hex"))).toBe(before.hash);
    expect(statSync(file).mtimeMs).toBe(before.mtime);
  });

  test("a missing trusted proxy, a public dashboard or a mismatched host is reported", async () => {
    const noProxy = await runExposeCheck({ config: prepared({ server: {} }), env: OVERLAY_ENV });
    expect(statusOf(noProxy)["expose.cookie"]).toBe("warn");
    const ownProxy = await runExposeCheck({ config: prepared({ server: {} }), env: {} });
    const cookie = ownProxy.checks.find((c) => c.id === "expose.cookie");
    expect(cookie?.status).toBe("warn");
    expect(cookie?.summary).not.toContain("Caddy");
    const exposed = await runExposeCheck({
      config: prepared(),
      env: { ...OVERLAY_ENV, AMC_PUBLISH_ADDRESS: "0.0.0.0" },
    });
    expect(statusOf(exposed)["expose.dashboard"]).toBe("fail");
    const other = await runExposeCheck({
      config: prepared(),
      env: { ...OVERLAY_ENV, AMC_PUBLIC_HOST: "other.example.com" },
    });
    expect(statusOf(other)["expose.tls"]).toBe("fail");
    const off = await runExposeCheck({ config: prepared(), env: {} });
    expect(statusOf(off)["expose.tls"]).toBe("warn");
    const limits = off.checks.find((c) => c.id === "expose.rate-limits")?.details.join("\n");
    expect(limits).toContain("set a body limit at your proxy");
    expect(limits).not.toContain("Caddy");
  });

  test("a check that cannot run fails on its own; the others still report", async () => {
    const config = prepared();
    writeFileSync(join(config.dataDir, DB_FILE), "not a database");
    const report = await runExposeCheck({ config, env: OVERLAY_ENV });
    const scopes = report.checks.find((c) => c.id === "expose.scopes");
    expect(scopes?.status).toBe("fail");
    expect(scopes?.summary).toStartWith("check could not run: ");
    expect(statusOf(report)["expose.dashboard"]).toBe("pass");
    expect(report.status).toBe("fail");
  });

  test("--url probes the public address with GET requests only", async () => {
    const config = prepared();
    const seen: string[] = [];
    const recording = (inner: typeof fetch) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
        return inner(input, init);
      }) as typeof fetch;
    const live = (f: typeof fetch) =>
      runExposeCheck({ config, env: OVERLAY_ENV, url: PUBLIC, fetch: recording(f) }).then((r) =>
        r.checks.find((c) => c.id === "expose.live"),
      );

    expect((await live(fakePublic()))?.status).toBe("pass");
    expect(seen.every((s) => s.startsWith("GET "))).toBe(true);
    const dashboard = await live(fakePublic({ "/ai": new Response("<html>", { status: 200 }) }));
    expect(dashboard).toMatchObject({ status: "fail" });
    expect(dashboard?.summary).toContain("/ai answered 200");
    const noHsts = await live(
      fakePublic({
        "/mcp": new Response("", { status: 401, headers: { "www-authenticate": "Bearer" } }),
      }),
    );
    expect(noHsts?.summary).toContain("no Strict-Transport-Security header");
    const down = await live((async (_input: RequestInfo | URL): Promise<Response> => {
      throw new Error("connection refused");
    }) as typeof fetch);
    expect(down?.summary).toContain("unreachable");
  });

  test("the CLI prints the report and exits 1 on a failed check", async () => {
    const file = join(DIR, "default.json");
    mkdirSync(DIR, { recursive: true });
    writeFileSync(file, JSON.stringify({ dataDir: join(DIR, "default-data") }));
    let out = "";
    const code = await main(["expose-check", "--json"], {
      env: { AMC_CONFIG: file },
      stdout: async (text) => {
        out += String(text);
      },
      stderr: () => {},
      stdin: async () => new Uint8Array(),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out).status).toBe("fail");
  });
});
