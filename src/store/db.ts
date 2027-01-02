import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS } from "./migrations.ts";

export type Db = Database;

export const DB_FILE = "mission-control.db";
/** The database file and the sidecars SQLite keeps next to it in WAL mode. */
export const DB_FILES = [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`] as const;

export function openDatabase(dataDir: string): Db {
  mkdirSync(dataDir, { recursive: true });
  return initialise(new Database(join(dataDir, DB_FILE), { create: true, strict: true }));
}

/** In-memory database for tests. */
export function openMemoryDatabase(): Db {
  return initialise(new Database(":memory:", { strict: true }));
}

function initialise(db: Database): Database {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  const row = db
    .query<{ v: number | null }, []>("SELECT MAX(version) AS v FROM schema_version")
    .get();
  const current = row?.v ?? 0;
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.query("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)").run(
        migration.version,
        new Date().toISOString(),
      );
    })();
  }
  return db;
}

export function nowIso(clock: () => number = Date.now): string {
  return new Date(clock()).toISOString();
}

export function json<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  return JSON.parse(text) as T;
}
