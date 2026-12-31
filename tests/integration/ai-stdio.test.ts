import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createConnection, revokeConnection } from "../../src/ai/connections.ts";
import { CONTRACTS } from "../../src/ai/contract.ts";
import { createApp } from "../../src/app.ts";
import { parseConfig } from "../../src/config/load.ts";
import { ALL_PROJECTS, envelopeOf, errorOf, OPERATOR } from "../fixtures/ai.ts";
import { SYNTHETIC_PROJECTS } from "../fixtures/harness.ts";

const ROOT = join(import.meta.dir, "../..");
const DIR = join(ROOT, `.amc-tmp/ai-stdio-${crypto.randomUUID()}`);
const CONFIG = join(DIR, "config.json");
const raw = { dataDir: join(DIR, "data"), projects: SYNTHETIC_PROJECTS };
mkdirSync(DIR, { recursive: true });
writeFileSync(CONFIG, JSON.stringify(raw));
const config = parseConfig(raw);
const app = createApp({ config, secrets: {} });

afterAll(() => {
  app.db.close();
  rmSync(DIR, { recursive: true, force: true });
});

function create(transport: "stdio" | "http") {
  const { connection, secret } = createConnection(
    app.db,
    config,
    {
      name: `synthetic ${transport}`,
      clientType: "generic",
      transport,
      auth: "token",
      scopes: ALL_PROJECTS,
      expiresInDays: 7,
    },
    { actor: OPERATOR, visibleProjects: ALL_PROJECTS },
    Date.now(),
  );
  if (secret.kind !== "token") throw new Error("expected a token");
  return { connection, token: secret.token };
}

function amcMcp(env: Record<string, string>) {
  return Bun.spawnSync(["bun", "src/cli.ts", "mcp"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", AMC_CONFIG: CONFIG, ...env },
    stdin: "ignore",
  });
}

describe("amc mcp (stdio)", () => {
  test("initialize, tools/list and tools/call over stdio; revocation applies to the next call", async () => {
    const { connection, token } = create("stdio");
    const client = new Client({ name: "synthetic-client", version: "0.0.1" });
    await client.connect(
      new StdioClientTransport({
        command: "bun",
        args: ["src/cli.ts", "mcp"],
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "", AMC_CONFIG: CONFIG, AMC_MCP_TOKEN: token },
        stderr: "pipe",
      }),
    );
    expect(client.getServerVersion()?.name).toBe("archon-mission-control");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toHaveLength(12);
    const ok = await client.callTool({ name: "list_projects", arguments: {} });
    expect(ok.isError).toBeFalsy();
    expect(envelopeOf(CONTRACTS.list_projects, ok.structuredContent).data.projects).toHaveLength(3);

    revokeConnection(app.db, connection.id, OPERATOR, Date.now());
    const refused = await client.callTool({ name: "list_projects", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(errorOf(refused.structuredContent).code).toBe("unauthenticated");
    await client.close();
    const audited = app.db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM audit_log WHERE actor = ?")
      .get(`ai:${connection.id}`);
    expect(audited?.n).toBe(2);
  }, 20_000);

  test("a missing token or a token of another transport exits 2 before speaking the protocol", () => {
    const missing = amcMcp({});
    expect(missing.exitCode).toBe(2);
    expect(missing.stdout.toString()).toBe("");
    expect(missing.stderr.toString()).toContain("AMC_MCP_TOKEN");

    const { token } = create("http");
    const wrong = amcMcp({ AMC_MCP_TOKEN: token });
    expect(wrong.exitCode).toBe(2);
    expect(wrong.stdout.toString()).toBe("");
    expect(wrong.stderr.toString()).toContain("unknown, revoked or expired");
    expect(wrong.stderr.toString()).not.toContain(token);
  }, 20_000);
});
