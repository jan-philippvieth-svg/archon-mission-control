import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit, SYSTEM } from "../../src/store/audit.ts";
import { BackupError, backupTo, exportAudit, restoreFrom } from "../../src/store/backup.ts";
import { openDatabase } from "../../src/store/db.ts";

function dataDir() {
  return mkdtempSync(join(tmpdir(), "amc-backup-"));
}

function auditCount(dir: string): number {
  const db = new Database(join(dir, "mission-control.db"), { readonly: true });
  try {
    return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log").get()?.n ?? 0;
  } finally {
    db.close();
  }
}

describe("backup and restore", () => {
  test("a restore brings back exactly the backed-up state and keeps the replaced files", () => {
    const dir = dataDir();
    const db = openDatabase(dir);
    audit(db, SYSTEM, "synthetic.first", null, "ok");
    audit(db, SYSTEM, "synthetic.second", null, "ok");
    const backup = join(dataDir(), "backup.db");
    backupTo(join(dir, "mission-control.db"), backup);
    audit(db, SYSTEM, "synthetic.after-backup", null, "ok");
    db.close();
    expect(auditCount(dir)).toBe(3);

    const kept = restoreFrom(dir, backup, new Date("2026-06-01T10:00:00.000Z"));
    expect(auditCount(dir)).toBe(2);
    expect(kept).toBe(join(dir, "pre-restore", "2026-06-01T10-00-00-000Z"));
    expect(readdirSync(kept)).toContain("mission-control.db");
    expect(auditCount(kept)).toBe(3);
  });

  test("a backup refuses to overwrite an existing file", () => {
    const dir = dataDir();
    openDatabase(dir).close();
    const out = join(dataDir(), "exists.db");
    writeFileSync(out, "keep me");
    expect(() => backupTo(join(dir, "mission-control.db"), out)).toThrow(/already exists/);
  });

  test("a corrupt file is refused and the database stays in place", () => {
    const dir = dataDir();
    openDatabase(dir).close();
    const bad = join(dataDir(), "corrupt.db");
    writeFileSync(bad, "not a database at all, synthetic garbage ".repeat(200));
    expect(() => restoreFrom(dir, bad, new Date())).toThrow(BackupError);
    expect(existsSync(join(dir, "pre-restore"))).toBe(false);
    expect(auditCount(dir)).toBe(0);
  });

  test("a backup from a newer schema is refused", () => {
    const source = dataDir();
    const db = openDatabase(source);
    db.query("INSERT INTO schema_version (version, applied_at) VALUES (999, 'synthetic')").run();
    db.close();
    const backup = join(dataDir(), "newer.db");
    backupTo(join(source, "mission-control.db"), backup);
    const target = dataDir();
    openDatabase(target).close();
    expect(() => restoreFrom(target, backup, new Date())).toThrow(
      /restore with the image that wrote it/,
    );
  });

  test("the audit export is one JSON object per line, oldest first, filtered by time", () => {
    const dir = dataDir();
    const db = openDatabase(dir);
    audit(db, SYSTEM, "synthetic.old", null, "ok", { n: 1 }, "2026-01-01T00:00:00.000Z");
    audit(db, SYSTEM, "synthetic.new", "target", "refused", { n: 2 }, "2026-06-01T00:00:00.000Z");
    db.close();
    const path = join(dir, "mission-control.db");
    const all = exportAudit(path)
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(all.map((r) => r.action)).toEqual(["synthetic.old", "synthetic.new"]);
    expect(all[1]).toMatchObject({ target: "target", outcome: "refused", detail: { n: 2 } });
    expect(exportAudit(path, "2026-03-01").trimEnd().split("\n")).toHaveLength(1);
  });
});
