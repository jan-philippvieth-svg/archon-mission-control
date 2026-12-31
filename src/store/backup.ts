import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS } from "./migrations.ts";

export const DB_FILE = "mission-control.db";

export class BackupError extends Error {}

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

/**
 * Replaces the database with a checked backup. The current files move to
 * `pre-restore/<timestamp>/` and are never deleted. The service must be stopped.
 */
export function restoreFrom(dataDir: string, file: string, now: Date): string {
  checkBackup(file);
  const keep = join(dataDir, "pre-restore", now.toISOString().replace(/[:.]/g, "-"));
  const current = [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`].filter((f) =>
    existsSync(join(dataDir, f)),
  );
  if (current.length > 0) {
    mkdirSync(keep, { recursive: true });
    for (const f of current) renameSync(join(dataDir, f), join(keep, f));
  }
  mkdirSync(dataDir, { recursive: true });
  copyFileSync(file, join(dataDir, DB_FILE));
  return keep;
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
