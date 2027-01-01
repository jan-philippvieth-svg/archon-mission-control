import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli.ts";
import { parseConfig } from "../../src/config/load.ts";
import { readState } from "../../src/orchestrator/state.ts";
import { recentAudit } from "../../src/store/audit.ts";
import { openDatabase } from "../../src/store/db.ts";
import { sha256Hex } from "../../src/web/auth.ts";

const ROOT = join(import.meta.dir, "../..");
const DIR = join(ROOT, `.amc-tmp/cli-activation-${crypto.randomUUID()}`);

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const user = (name: string, role: string) => ({
  name,
  role,
  realms: ["private"],
  tokenSha256: sha256Hex(`synthetic-${name}`),
});

function instance() {
  const dir = join(DIR, crypto.randomUUID());
  mkdirSync(dir, { recursive: true });
  const raw = {
    dataDir: join(dir, "data"),
    auth: { mode: "token", users: [user("ops", "operator"), user("watcher", "viewer")] },
  };
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify(raw));
  const config = parseConfig(raw);
  const read = <T>(use: (db: ReturnType<typeof openDatabase>) => T): T => {
    const db = openDatabase(config.dataDir);
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  const amc = async (...argv: string[]) => {
    let stderr = "";
    const code = await main(argv, {
      env: { AMC_CONFIG: file },
      stdout: async () => undefined,
      stderr: (text) => {
        stderr += text;
      },
      stdin: async () => new Uint8Array(),
    });
    return { code, stderr };
  };
  return { amc, read };
}

describe("amc activation approve", () => {
  test("records the owner's approval of a stage in the audit and changes nothing else", async () => {
    const { amc, read } = instance();
    const before = read((db) => readState(db));
    const note = "Owner approved stage 2 in writing on 2027-01-02 (synthetic change ticket 17)";
    const r = await amc("activation", "approve", "--stage", "2", "--note", note, "--as", "ops");
    expect(r).toEqual({
      code: 0,
      stderr: "approval of stage 2 recorded in the audit as activation.approve by ops\n",
    });
    const [entry, ...rest] = read((db) => recentAudit(db, 10, { prefix: "activation." }));
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      actor: "ops",
      actor_kind: "operator",
      action: "activation.approve",
      target: "stage-2",
      outcome: "ok",
    });
    expect(JSON.parse(entry?.detail ?? "{}")).toEqual({ note });
    expect(read((db) => readState(db))).toEqual(before);
  });

  test("refuses an unknown stage, a missing note and anyone but a configured operator", async () => {
    const { amc, read } = instance();
    const unknown = await amc(
      "activation",
      "approve",
      "--stage",
      "8",
      "--note",
      "x",
      "--as",
      "ops",
    );
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("activation approve needs --stage, one of 0, 1-import, 2,");
    const blank = await amc("activation", "approve", "--stage", "0", "--note", " ", "--as", "ops");
    expect(blank.code).toBe(2);
    expect((await amc("activation", "approve", "--stage", "0", "--note", "x")).code).toBe(2);
    const viewer = await amc(
      "activation",
      "approve",
      "--stage",
      "0",
      "--note",
      "x",
      "--as",
      "watcher",
    );
    expect(viewer).toEqual({ code: 1, stderr: "watcher is not a configured operator\n" });
    expect(read((db) => recentAudit(db, 10, { prefix: "activation." }))).toEqual([]);
  });
});
