import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { audit, SYSTEM } from "../../src/store/audit.ts";
import {
  BackupError,
  backupTo,
  DATABASE_UNCHANGED,
  exportAudit,
  restoreFrom,
} from "../../src/store/backup.ts";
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

/** A database with rows, a backup of it, and the database's bytes as they were before a restore. */
function restoreSetup() {
  const dir = dataDir();
  const db = openDatabase(dir);
  audit(db, SYSTEM, "synthetic.kept", null, "ok");
  const backup = join(dataDir(), "backup.db");
  backupTo(join(dir, "mission-control.db"), backup);
  audit(db, SYSTEM, "synthetic.after-backup", null, "ok");
  db.close();
  const original = readFileSync(join(dir, "mission-control.db"));
  const unchanged = () => {
    expect(readFileSync(join(dir, "mission-control.db")).equals(original)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["mission-control.db"]);
  };
  return { dir, backup, unchanged };
}

const halfCopy = (from: string, to: string) => {
  const bytes = readFileSync(from);
  writeFileSync(to, bytes.subarray(0, bytes.length / 2));
};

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
    const keep = join(dir, "pre-restore", "2026-06-01T10-00-00-000Z");
    expect(kept).toBe(keep);
    expect(readdirSync(keep)).toContain("mission-control.db");
    expect(auditCount(keep)).toBe(3);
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

  test("a copy that fails partway leaves the database byte-identical and no copy behind", () => {
    const { dir, backup, unchanged } = restoreSetup();
    const noSpace = (from: string, to: string) => {
      halfCopy(from, to);
      throw Object.assign(new Error("ENOSPC: no space left on device, copyfile"), {
        code: "ENOSPC",
      });
    };
    expect(() =>
      restoreFrom(dir, backup, new Date(), { copy: noSpace, rename: renameSync }),
    ).toThrow(/restore failed; the database is unchanged: ENOSPC/);
    unchanged();
  });

  test("a copy that comes out short is refused before anything is moved", () => {
    const { dir, backup, unchanged } = restoreSetup();
    expect(() =>
      restoreFrom(dir, backup, new Date(), { copy: halfCopy, rename: renameSync }),
    ).toThrow(/the database is unchanged: the copy of .* differs from the backup/);
    unchanged();
  });

  test("a truncated or corrupt backup is refused before anything is moved", () => {
    const { dir, backup, unchanged } = restoreSetup();
    const truncated = join(dataDir(), "truncated.db");
    halfCopy(backup, truncated);
    expect(() => restoreFrom(dir, truncated, new Date())).toThrow(
      /restore failed; the database is unchanged: /,
    );
    unchanged();
    const corrupt = join(dataDir(), "corrupt.db");
    const bytes = readFileSync(backup);
    bytes.fill(0x5a, 4096, 8192);
    writeFileSync(corrupt, bytes);
    expect(() => restoreFrom(dir, corrupt, new Date())).toThrow(
      /restore failed; the database is unchanged: /,
    );
    unchanged();
  });

  test("the words a refused restore uses are the ones the deploy scripts start the service on", () => {
    const { dir } = restoreSetup();
    const lib = readFileSync(join(import.meta.dir, "../../deploy/lib.sh"), "utf8");
    expect(lib).toContain(`says \\"${DATABASE_UNCHANGED}\\"; then start`);
    const garbage = join(dataDir(), "garbage.db");
    writeFileSync(garbage, "synthetic garbage");
    expect(() => restoreFrom(dir, garbage, new Date())).toThrow(DATABASE_UNCHANGED);
  });

  test("a restore that fails while moving the current files puts them back", () => {
    const { dir, backup } = restoreSetup();
    const wal = join(dir, "mission-control.db-wal");
    writeFileSync(wal, "synthetic wal bytes");
    const before = readFileSync(join(dir, "mission-control.db"));
    const now = new Date("2026-06-01T10:00:00.000Z");
    mkdirSync(join(dir, "pre-restore", "2026-06-01T10-00-00-000Z", "mission-control.db-wal"), {
      recursive: true,
    });
    expect(() => restoreFrom(dir, backup, now)).toThrow(
      /restore failed; the database is unchanged/,
    );
    expect(readFileSync(join(dir, "mission-control.db")).equals(before)).toBe(true);
    expect(readFileSync(wal, "utf8")).toBe("synthetic wal bytes");
    expect(readdirSync(dir).sort()).toEqual([
      "mission-control.db",
      "mission-control.db-wal",
      "pre-restore",
    ]);
  });

  test("a restore that cannot move the replaced files back says the database is incomplete", () => {
    const { dir, backup } = restoreSetup();
    writeFileSync(join(dir, "mission-control.db-wal"), "synthetic wal bytes");
    const ioError = () => Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
    const rename = (from: string, to: string) => {
      if (to.endsWith("-wal") || from.includes("pre-restore")) throw ioError();
      renameSync(from, to);
    };
    const now = new Date("2026-06-01T10:00:00.000Z");
    let message = "";
    try {
      restoreFrom(dir, backup, now, { copy: copyFileSync, rename });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(
      /the database is incomplete: move every file in .*pre-restore.* back into/,
    );
    expect(message).not.toMatch(/is unchanged/);
    expect(readdirSync(dir).sort()).toEqual(["mission-control.db-wal", "pre-restore"]);
    expect(readdirSync(join(dir, "pre-restore", "2026-06-01T10-00-00-000Z"))).toEqual([
      "mission-control.db",
    ]);
  });

  test("a restore onto an empty data directory keeps nothing and says so", () => {
    const { backup } = restoreSetup();
    const dir = dataDir();
    expect(restoreFrom(dir, backup, new Date())).toBeNull();
    expect(readdirSync(dir)).toEqual(["mission-control.db"]);
    expect(auditCount(dir)).toBe(1);
  });

  test("a restore leaves no copy behind", () => {
    const { dir, backup } = restoreSetup();
    restoreFrom(dir, backup, new Date());
    expect(readdirSync(dir).sort()).toEqual(["mission-control.db", "pre-restore"]);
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
      /the database is unchanged: .* restore with the image that wrote it/,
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
