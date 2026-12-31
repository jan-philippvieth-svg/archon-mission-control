import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authenticateBearer, getConnection } from "../../src/ai/connections.ts";
import { createApp } from "../../src/app.ts";
import { main } from "../../src/cli.ts";
import { parseConfig } from "../../src/config/load.ts";
import { recentAudit } from "../../src/store/audit.ts";
import { DB_FILE, json } from "../../src/store/db.ts";
import { sha256Hex } from "../../src/web/auth.ts";
import { SYNTHETIC_PROJECTS } from "../fixtures/harness.ts";

const ROOT = join(import.meta.dir, "../..");
const DIR = join(ROOT, `.amc-tmp/cli-connections-${crypto.randomUUID()}`);

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** A configured instance whose service has run once, so its projects exist in the database. */
function instance(extra: Record<string, unknown> = {}) {
  const dir = join(DIR, crypto.randomUUID());
  mkdirSync(dir, { recursive: true });
  const raw = { dataDir: join(dir, "data"), projects: SYNTHETIC_PROJECTS, ...extra };
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify(raw));
  const config = parseConfig(raw);
  createApp({ config, secrets: {} }).db.close();
  const amc = async (...argv: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await main(argv, {
      env: { AMC_CONFIG: file },
      stdout: async (text) => {
        stdout += String(text);
      },
      stderr: (text) => {
        stderr += text;
      },
      stdin: async () => new Uint8Array(),
    });
    return { code, stdout, stderr };
  };
  const open = () => createApp({ config, secrets: {}, reader: true });
  return { amc, open, config, dbFile: join(raw.dataDir, DB_FILE) };
}

const create = ["connection", "create", "--name", "synthetic cli", "--client", "generic"];

describe("amc connection", () => {
  test("create prints the token once on stdout and stores only its hash", async () => {
    const { amc, open, dbFile } = instance();
    const out = await amc(
      ...create,
      "--transport",
      "http",
      "--scope",
      "cb-demo-api",
      "--scope",
      "cb-demo-docs",
    );
    expect(out.code).toBe(0);
    const lines = out.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const token = lines[0] ?? "";
    expect(token).toMatch(/^amc_ct_/);
    expect(out.stderr).not.toContain(token);

    const app = open();
    const auth = authenticateBearer(app.db, app.config, token, "http", app.clock());
    if (!auth.ok) throw new Error(auth.reason);
    expect(auth.connection.scopes).toEqual(["cb-demo-api", "cb-demo-docs"]);
    const row = app.db
      .query<{ token_sha256: string }, [string]>(
        "SELECT token_sha256 FROM ai_connections WHERE id = ?",
      )
      .get(auth.connection.id);
    expect(row?.token_sha256).toBe(sha256Hex(token));
    const [entry] = recentAudit(app.db, 10, { prefix: "ai.connection." });
    expect(entry).toMatchObject({ actor: "local-operator", action: "ai.connection.create" });
    app.db.close();
    expect(readFileSync(dbFile).includes(token)).toBe(false);
  });

  test("an OAuth connection prints its client id and secret once", async () => {
    const { amc } = instance({
      ai: { http: { publicUrl: "https://mission-control.example.com" } },
    });
    const out = await amc(
      ...["connection", "create", "--name", "synthetic chat", "--client", "chatgpt"],
      ...["--transport", "http", "--auth", "oauth", "--scope", "cb-demo-api"],
      ...["--redirect-uri", "https://client.example.com/callback"],
    );
    expect(out.code).toBe(0);
    expect(out.stdout).toMatch(/^client_id amc-conn-[0-9a-f]+\nclient_secret amc_cs_\S+\n$/);
  });

  test("the dashboard's validation applies", async () => {
    const { amc } = instance();
    const oauth = await amc(
      ...create,
      "--transport",
      "http",
      "--auth",
      "oauth",
      "--scope",
      "cb-demo-api",
    );
    expect(oauth).toMatchObject({ code: 1, stdout: "" });
    expect(oauth.stderr).toContain("OAuth needs ai.http.publicUrl");
    const unknown = await amc(...create, "--transport", "stdio", "--scope", "cb-other");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("unknown project cb-other");
    expect(
      (await amc(...create, "--transport", "stdio", "--scope", "cb-demo-api", "--as", "ops")).code,
    ).toBe(2);
  });

  test("--scope accepts a project name and refuses an ambiguous one", async () => {
    const { amc, open } = instance();
    const byName = await amc(
      ...create,
      "--transport",
      "stdio",
      ...["--scope", "demo-api", "--scope", "DEMO-API", "--scope", "cb-demo-docs"],
    );
    expect(byName.code).toBe(0);
    const app = open();
    const auth = authenticateBearer(app.db, app.config, byName.stdout.trim(), "stdio", app.clock());
    if (!auth.ok) throw new Error(auth.reason);
    expect(auth.connection.scopes).toEqual(["cb-demo-api", "cb-demo-docs"]);
    app.db.close();

    const unknown = await amc(...create, "--transport", "stdio", "--scope", "nothing");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("unknown project nothing");

    const twins = instance({
      projects: [
        ...SYNTHETIC_PROJECTS,
        { codebaseId: "cb-demo-api-2", name: "Demo-API", workflow: "demo-implement" },
      ],
    });
    const ambiguous = await twins.amc(...create, "--transport", "stdio", "--scope", "demo-api");
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain(
      "ambiguous project demo-api: matches cb-demo-api, cb-demo-api-2",
    );
  });

  test("token auth acts as a named operator who sees every scoped project", async () => {
    const user = (name: string, role: string, realms: string[]) => ({
      name,
      role,
      realms,
      tokenSha256: sha256Hex(`synthetic-${name}`),
    });
    const { amc, open } = instance({
      auth: {
        mode: "token",
        users: [
          user("ops", "operator", ["private", "business"]),
          user("biz-ops", "operator", ["business"]),
          user("watcher", "viewer", ["private"]),
        ],
      },
    });
    const args = [...create, "--transport", "stdio", "--scope", "cb-demo-api"];
    expect((await amc(...args)).code).toBe(2);
    expect((await amc(...args, "--as", "watcher")).code).toBe(1);
    const foreign = await amc(...args, "--as", "biz-ops");
    expect(foreign.code).toBe(1);
    expect(foreign.stderr).toContain("unknown project cb-demo-api");
    expect((await amc(...args, "--as", "ops")).code).toBe(0);

    const list = await amc("connection", "list");
    expect(list.stdout).toContain("active");
    const id = list.stdout.match(/conn-[0-9a-f]+/)?.[0] ?? "";
    expect((await amc("connection", "revoke", id, "--as", "biz-ops")).code).toBe(1);
    expect((await amc("connection", "revoke", id, "--as", "ops")).code).toBe(0);
    const app = open();
    expect(getConnection(app.db, id)?.revokedBy).toBe("ops");
    app.db.close();
  });

  test("list never shows a secret; revoke and test write the dashboard's audit rows", async () => {
    const { amc, open } = instance();
    const token = (
      await amc(...create, "--transport", "stdio", "--scope", "cb-demo-api")
    ).stdout.trim();
    const list = await amc("connection", "list");
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("synthetic cli");
    expect(list.stdout).not.toContain(token);
    expect(list.stdout).not.toContain("amc_ct_");
    const id = list.stdout.match(/conn-[0-9a-f]+/)?.[0] ?? "";

    const ok = await amc("connection", "test", id);
    expect(ok.code).toBe(0);
    expect(ok.stderr).toContain("1 project(s) visible");

    expect((await amc("connection", "revoke", id)).code).toBe(0);
    const again = await amc("connection", "revoke", id);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already revoked");
    expect((await amc("connection", "list")).stdout).toContain("revoked");

    const refused = await amc("connection", "test", id);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("unauthenticated");

    const app = open();
    const rows = recentAudit(app.db, 20, { prefix: "ai." }).reverse();
    expect(rows.map((r) => [r.action, r.outcome])).toEqual([
      ["ai.connection.create", "ok"],
      ["ai.tool.list_projects", "ok"],
      ["ai.tool.get_autonomy_status", "ok"],
      ["ai.connection.test", "ok"],
      ["ai.connection.revoke", "ok"],
      ["ai.tool.list_projects", "refused"],
      ["ai.connection.test", "refused"],
    ]);
    for (const r of rows.filter((r) => r.action.startsWith("ai.tool.")))
      expect(json<{ via?: string }>(r.detail, {}).via).toBe("cli-test");
    app.db.close();
  });

  test("usage errors exit 2", async () => {
    const { amc } = instance();
    expect((await amc("connection")).code).toBe(2);
    expect((await amc("connection", "revoke")).code).toBe(2);
    expect((await amc("connection", "test", "--as", "ops")).code).toBe(2);
    expect((await amc("connection", "list", "extra")).code).toBe(2);
    const bare = await amc("connection", "create", "--name", "synthetic");
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain("connection create needs --client, --transport, --scope");
  });
});
