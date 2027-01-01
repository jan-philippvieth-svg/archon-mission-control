import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli.ts";
import { audit, SYSTEM } from "../../src/store/audit.ts";
import { backupTo } from "../../src/store/backup.ts";
import { openDatabase } from "../../src/store/db.ts";

const ROOT = join(import.meta.dir, "../..");
const DIR = join(ROOT, `.amc-tmp/cli-restore-${crypto.randomUUID()}`);

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** A configured instance whose data directory is still empty, and a synthetic backup to restore. */
function instance() {
  const dir = join(DIR, crypto.randomUUID());
  const source = join(dir, "source");
  const db = openDatabase(source);
  audit(db, SYSTEM, "synthetic.kept", null, "ok");
  db.close();
  const backup = join(dir, "backup.db");
  backupTo(join(source, "mission-control.db"), backup);
  const dataDir = join(dir, "data");
  mkdirSync(dataDir);
  const configFile = join(dir, "config.json");
  writeFileSync(configFile, JSON.stringify({ dataDir }));
  const restore = async () => {
    let stderr = "";
    const code = await main(["restore", "--file", backup], {
      env: { AMC_CONFIG: configFile },
      stdout: async () => {},
      stderr: (text) => {
        stderr += text;
      },
      stdin: async () => new Uint8Array(),
    });
    return { code, stderr };
  };
  return { dataDir, restore };
}

describe("amc restore", () => {
  test("onto an empty data directory it says only that the database was restored", async () => {
    const { restore } = instance();
    expect(await restore()).toEqual({ code: 0, stderr: "database restored\n" });
  });

  test("over an existing database it names where the replaced files are kept", async () => {
    const { dataDir, restore } = instance();
    openDatabase(dataDir).close();
    const { code, stderr } = await restore();
    expect(code).toBe(0);
    expect(stderr).toStartWith(
      `database restored; the previous files are kept in ${join(dataDir, "pre-restore")}/`,
    );
  });
});
