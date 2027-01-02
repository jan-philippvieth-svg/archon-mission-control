// Internal exposure: an MCP client on the same Docker or internal network, such as Open WebUI,
// addresses Mission Control by an allowlisted Host over plain HTTP (docs/ai-openwebui.md).
// This proves the HTTP contract only; it is not a test of any language model. SYNTHETIC DATA only.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { signToken } from "../../src/ai/connections.ts";
import { CONTRACTS, TOOL_NAMES, type ToolName } from "../../src/ai/contract.ts";
import { main } from "../../src/cli.ts";
import { createServer } from "../../src/web/server.ts";
import { connect, envelopeOf, errorOf, tokenOf } from "../fixtures/ai.ts";
import { harness, SYNTHETIC_PROJECTS } from "../fixtures/harness.ts";

const ROOT = join(import.meta.dir, "../..");
const DIR = join(ROOT, `.amc-tmp/ai-internal-${crypto.randomUUID()}`);
const HOST = "mission-control:4310";
const INTERNAL = `http://${HOST}`;
const PUBLIC = "https://mission-control.example.com";
const WEBUI = "http://open-webui:8080";
const INTERNAL_HTTP = { exposure: "internal", internalHosts: [HOST] };

/** Every tool with arguments inside the cb-demo-api scope. */
const ARGS: Record<ToolName, Record<string, unknown>> = {
  list_projects: {},
  get_project_status: { project: "cb-demo-api" },
  list_active_runs: {},
  get_run_progress: { run: "run-api-0001" },
  get_backlog: {},
  get_pending_decisions: {},
  get_recent_reports: {},
  get_host_health: {},
  get_resource_usage: {},
  get_ci_status: {},
  get_autonomy_status: {},
  get_capacity: {},
  get_recovery_log: {},
  get_pr_hygiene: {},
};

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** An MCP session over a real socket whose requests carry `host` as their Host header. */
async function session(port: number, token: string, host = HOST) {
  const c = new Client({ name: "synthetic-open-webui", version: "0.0.1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { ...bearer(token), host } },
    }),
  );
  return c;
}

describe("internal exposure", () => {
  test("a scoped MCP session on an internal host lists and calls all 14 tools", async () => {
    const h = harness({ config: { ai: { rateLimitPerMinute: 600, http: INTERNAL_HTTP } } });
    h.app.sampleHealth();
    await h.app.orchestrator.tick();
    const web = createServer(h.app, { remoteAddress: () => "192.0.2.3" });
    const hosts = new Set<string>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        hosts.add(new URL(req.url).host);
        return web.fetch(req);
      },
    });
    servers.push(server);
    const port = server.port ?? 0;
    const token = tokenOf(connect(h, { scopes: ["cb-demo-api"] }).secret);

    const c = await session(port, token);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
      expect(t.annotations?.destructiveHint, t.name).toBe(false);
    }
    for (const name of TOOL_NAMES) {
      const r = await c.callTool({ name, arguments: ARGS[name] });
      expect(r.isError, name).toBeFalsy();
    }
    const projects = await c.callTool({ name: "list_projects", arguments: {} });
    expect(
      envelopeOf(CONTRACTS.list_projects, projects.structuredContent).data.projects.map(
        (p) => p.id,
      ),
    ).toEqual(["cb-demo-api"]);
    for (const [name, args] of [
      ["get_project_status", { project: "cb-demo-web" }],
      ["get_project_status", { project: "cb-demo-docs" }],
      ["get_run_progress", { run: "run-web-0003" }],
    ] as const) {
      const r = await c.callTool({ name, arguments: args });
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(errorOf(r.structuredContent).code).toBe("not_found");
    }
    await c.close();
    expect([...hosts]).toEqual([HOST]);

    await expect(session(port, token, "mission-control:4311")).rejects.toThrow();
    await expect(session(port, token, "open-webui:8080")).rejects.toThrow();
  });

  test("only allowlisted hosts, own or allowed origins, unproxied, token connections, read routes", async () => {
    const h = harness({
      config: {
        ai: { http: { ...INTERNAL_HTTP, publicUrl: PUBLIC, allowedOrigins: [WEBUI] } },
      },
    });
    const web = createServer(h.app, { remoteAddress: () => "192.0.2.3" });
    const token = tokenOf(connect(h).secret);
    const get = (url: string, headers: Record<string, string> = {}, auth = token) =>
      web.request(url, { headers: { ...bearer(auth), ...headers } });
    const read = `${INTERNAL}/api/read/v1/tools/list_projects`;

    expect((await get(read)).status).toBe(200);
    expect((await get("http://127.0.0.1:4310/api/read/v1")).status).toBe(200);
    for (const url of [
      "http://mission-control:4311/api/read/v1",
      "http://mission-control/api/read/v1",
      "http://mission-control.example.com:4310/mcp",
      "http://192.0.2.2:4310/mcp",
      `${PUBLIC}/api/read/v1`,
    ]) {
      const res = await get(url);
      expect(res.status, url).toBe(403);
      expect((await res.json()).error.code).toBe("forbidden");
    }

    expect((await get(read, { origin: "https://evil.example.com" })).status).toBe(403);
    expect((await get(read, { origin: INTERNAL })).status).toBe(200);
    expect((await get(read, { origin: WEBUI })).status).toBe(200);
    expect((await get(read, { "x-forwarded-for": "192.0.2.1" })).status).toBe(403);
    expect((await get(read, { forwarded: "for=192.0.2.1" })).status).toBe(403);

    // OAuth stays on loopback only; an OAuth connection's token is refused here.
    for (const path of ["/.well-known/oauth-authorization-server", "/oauth/authorize"])
      expect((await web.request(`${INTERNAL}${path}`)).status, path).toBe(403);
    expect((await web.request(`${INTERNAL}/oauth/token`, { method: "POST" })).status).toBe(403);
    expect(
      (await web.request("http://127.0.0.1:4310/.well-known/oauth-authorization-server")).status,
    ).toBe(200);
    const oauth = connect(h, { auth: "oauth", redirectUris: [`${PUBLIC}/callback`] });
    const access = signToken(h.app.db, { k: "at", c: oauth.connection.id, exp: h.now() + 60_000 });
    expect((await get(read, {}, access)).status).toBe(401);
    expect((await get("http://127.0.0.1:4310/api/read/v1", {}, access)).status).toBe(200);

    for (const method of ["POST", "PUT", "DELETE", "PATCH"])
      expect((await web.request(read, { method, headers: bearer(token) })).status, method).toBe(
        405,
      );
  });

  test("internalHosts are not served unless exposure is internal", async () => {
    for (const http of [
      { exposure: "loopback", internalHosts: [HOST] },
      { exposure: "external", publicUrl: PUBLIC, internalHosts: [HOST] },
    ]) {
      const auth = {
        mode: "token",
        users: [
          { name: "ops", role: "operator", tokenSha256: "0".repeat(64), realms: ["private"] },
        ],
      };
      const h = harness({ config: { auth, ai: { http } } });
      const web = createServer(h.app, { remoteAddress: () => "192.0.2.3" });
      const token = tokenOf(connect(h).secret);
      for (const path of ["/api/read/v1", "/mcp"]) {
        const res = await web.request(`${INTERNAL}${path}`, { headers: bearer(token) });
        expect(res.status, `${http.exposure} ${path}`).toBe(403);
        expect((await res.json()).error.message).toBe(`host ${HOST} is not served`);
      }
    }
  });

  test("revoked, expired, unknown and stdio tokens are refused on an internal host", async () => {
    const h = harness({ config: { ai: { http: INTERNAL_HTTP } } });
    const web = createServer(h.app, { remoteAddress: () => "192.0.2.3" });
    const revoked = connect(h);
    const expired = connect(h, { expiresInDays: 1 });
    h.app.db
      .query("UPDATE ai_connections SET revoked_at = 'x', revoked_by = 'ops' WHERE id = ?")
      .run(revoked.connection.id);
    h.app.db
      .query("UPDATE ai_connections SET expires_at = ? WHERE id = ?")
      .run(new Date(h.now() - 1).toISOString(), expired.connection.id);
    const refused = {
      revoked: tokenOf(revoked.secret),
      expired: tokenOf(expired.secret),
      unknown: `amc_ct_${"Z".repeat(43)}`,
      stdio: tokenOf(connect(h, { transport: "stdio" }).secret),
    };
    for (const [kind, token] of Object.entries(refused)) {
      const res = await web.request(`${INTERNAL}/mcp`, { method: "POST", headers: bearer(token) });
      expect(res.status, kind).toBe(401);
    }
    const reasons = h.app.db
      .query<{ detail: string }, []>("SELECT detail FROM audit_log WHERE action = 'ai.auth'")
      .all()
      .map((r) => r.detail)
      .join("\n");
    for (const reason of ["revoked", "expired", "unknown", "wrong-transport"])
      expect(reasons).toContain(reason);
  });

  test("a connection created with amc connection create survives a restart of the app", async () => {
    const dir = join(DIR, crypto.randomUUID());
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        dataDir: join(dir, "data"),
        projects: SYNTHETIC_PROJECTS,
        archon: { baseUrl: "http://127.0.0.1:9" },
        github: { apiUrl: "http://127.0.0.1:9" },
        ci: { enabled: false },
        ai: { http: INTERNAL_HTTP },
      }),
    );
    let stdout = "";
    const amc = (...argv: string[]) =>
      main(argv, {
        env: { AMC_CONFIG: file },
        stdout: async (text) => {
          stdout += String(text);
        },
        stderr: () => {},
        stdin: async () => new Uint8Array(),
      });
    expect(
      await amc(
        ...["connection", "create", "--name", "synthetic open-webui", "--client", "generic"],
        ...["--transport", "http", "--scope", "cb-demo-api", "--expires", "7"],
      ),
    ).toBe(0);
    const token = stdout.trim();
    expect(token).toMatch(/^amc_ct_/);

    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port ?? 0;
    probe.stop(true);
    const start = async () => {
      const proc = Bun.spawn(["bun", "src/main.ts"], {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "", AMC_CONFIG: file, AMC_PORT: String(port) },
        stdout: "ignore",
        stderr: "ignore",
      });
      for (let i = 0; i < 100; i++) {
        if (
          await fetch(`http://127.0.0.1:${port}/healthz`).then(
            (r) => r.ok,
            () => false,
          )
        )
          return proc;
        await Bun.sleep(100);
      }
      proc.kill();
      throw new Error("Mission Control did not start");
    };
    const projects = async () => {
      const c = await session(port, token);
      const r = await c.callTool({ name: "list_projects", arguments: {} });
      await c.close();
      return envelopeOf(CONTRACTS.list_projects, r.structuredContent).data.projects.map(
        (p) => p.id,
      );
    };

    for (let run = 0; run < 2; run++) {
      const proc = await start();
      try {
        expect(await projects(), `process ${run + 1}`).toEqual(["cb-demo-api"]);
      } finally {
        proc.kill();
        await proc.exited;
      }
    }
  }, 30_000);
});
