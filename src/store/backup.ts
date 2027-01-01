import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { DB_FILE, DB_FILES } from "./db.ts";
import { MIGRATIONS } from "./migrations.ts";

export class BackupError extends Error {}

/** The words a failed restore uses when nothing was changed; deploy/lib.sh tells the operator to start on them. */
export const DATABASE_UNCHANGED = "the database is unchanged";

/** A consistent copy of the database, taken while the service may keep running. */
export function backupTo(dbPath: string, outFile: string): void {
  if (!existsSync(dbPath)) throw new BackupError(`no database at ${dbPath}`);
  if (existsSync(outFile)) throw new BackupError(`${outFile} already exists`);
  const db = new Database(dbPath, { readonly: true });
  try {
    db.query("VACUUM INTO ?").run(outFile);
  } finally {
    db.close();
  }
}

function checkBackup(file: string): void {
  let db: Database;
  try {
    db = new Database(file, { readonly: true });
  } catch (err) {
    throw new BackupError(`${file} is not a readable SQLite database: ${(err as Error).message}`);
  }
  try {
    const integrity = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (integrity?.integrity_check !== "ok")
      throw new BackupError(`${file} failed the integrity check`);
    const version = db
      .query<{ v: number | null }, []>("SELECT MAX(version) AS v FROM schema_version")
      .get()?.v;
    const known = Math.max(...MIGRATIONS.map((m) => m.version));
    if (!version) throw new BackupError(`${file} is not a Mission Control backup`);
    if (version > known)
      throw new BackupError(
        `${file} has schema version ${version}, newer than this image knows (${known}); restore with the image that wrote it`,
      );
  } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError(`${file} is not a Mission Control backup: ${(err as Error).message}`);
  } finally {
    db.close();
  }
}

/** The file operations a restore performs, replaceable so tests can make them fail. */
export interface RestoreFs {
  copy: (from: string, to: string) => void;
  rename: (from: string, to: string) => void;
}

/**
 * Replaces the database with a checked backup. The backup is first copied next to the database,
 * synced and verified; only then do the current files move to `pre-restore/<timestamp>/` (never
 * deleted) and the copy is renamed into place. A restore that fails leaves the database as it
 * was. Returns the `pre-restore/` directory, or null when there was no database to keep. The
 * service must be stopped.
 */
export function restoreFrom(
  dataDir: string,
  file: string,
  now: Date,
  { copy, rename }: RestoreFs = { copy: copyFileSync, rename: renameSync },
): string | null {
  mkdirSync(dataDir, { recursive: true });
  const target = join(dataDir, DB_FILE);
  const staged = `${target}.restoring`;
  try {
    checkBackup(file);
    copy(file, staged);
    fsync(staged, "r+");
    if (sha256(staged) !== sha256(file))
      throw new BackupError(`the copy of ${file} differs from the backup`);
    checkBackup(staged);
  } catch (err) {
    removeStaged(staged);
    throw new BackupError(`restore failed; ${DATABASE_UNCHANGED}: ${(err as Error).message}`);
  }
  const keep = join(dataDir, "pre-restore", now.toISOString().replace(/[:.]/g, "-"));
  const moved: string[] = [];
  try {
    const current = DB_FILES.filter((f) => existsSync(join(dataDir, f)));
    if (current.length > 0) mkdirSync(keep, { recursive: true });
    for (const f of current) {
      rename(join(dataDir, f), join(keep, f));
      moved.push(f);
    }
    rename(staged, target);
  } catch (err) {
    removeStaged(staged);
    try {
      for (const f of moved) rename(join(keep, f), join(dataDir, f));
    } catch (undo) {
      throw new BackupError(
        `restore failed (${(err as Error).message}) and the replaced files could not be moved back (${(undo as Error).message}); the database is incomplete: move every file in ${keep} back into ${dataDir} before starting the service`,
      );
    }
    throw new BackupError(`restore failed; ${DATABASE_UNCHANGED}: ${(err as Error).message}`);
  }
  fsync(dataDir, "r");
  return moved.length > 0 ? keep : null;
}

function fsync(path: string, flags: "r" | "r+"): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Best effort: a copy left behind is never opened as the database, and the next restore overwrites it. */
function removeStaged(staged: string): void {
  try {
    for (const f of [staged, `${staged}-wal`, `${staged}-shm`]) rmSync(f, { force: true });
  } catch {}
}

/** The audit log as JSON Lines, oldest first. */
export function exportAudit(dbPath: string, since?: string): string {
  if (!existsSync(dbPath)) throw new BackupError(`no database at ${dbPath}`);
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .query<Record<string, unknown> & { detail: string }, [string]>(
        "SELECT id, at, actor, actor_kind, action, target, outcome, detail FROM audit_log WHERE at >= ? ORDER BY id",
      )
      .all(since ?? "");
    return rows.map((r) => `${JSON.stringify({ ...r, detail: JSON.parse(r.detail) })}\n`).join("");
  } finally {
    db.close();
  }
}
