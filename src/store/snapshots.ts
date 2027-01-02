import type { Db } from "./db.ts";

/** Polled data with its provenance. On failure the last good data is kept and marked with the error. */
export interface Snapshot<T> {
  key: string;
  source: string;
  fetchedAt: string | null;
  attemptedAt: string;
  error: string | null;
  data: T | null;
}

export function putSnapshot(
  db: Db,
  key: string,
  source: string,
  result: { data: unknown } | { error: string },
  now: number,
): void {
  const at = new Date(now).toISOString();
  if ("data" in result) {
    db.query(
      `INSERT INTO snapshots (key, source, fetched_at, attempted_at, error, data) VALUES (?, ?, ?, ?, NULL, ?)
       ON CONFLICT(key) DO UPDATE SET source = excluded.source, fetched_at = excluded.fetched_at,
       attempted_at = excluded.attempted_at, error = NULL, data = excluded.data`,
    ).run(key, source, at, at, JSON.stringify(result.data));
  } else {
    db.query(
      `INSERT INTO snapshots (key, source, fetched_at, attempted_at, error, data) VALUES (?, ?, NULL, ?, ?, NULL)
       ON CONFLICT(key) DO UPDATE SET source = excluded.source, attempted_at = excluded.attempted_at, error = excluded.error`,
    ).run(key, source, at, result.error);
  }
}

export function getSnapshot<T>(db: Db, key: string): Snapshot<T> | null {
  const r = db
    .query<
      {
        key: string;
        source: string;
        fetched_at: string | null;
        attempted_at: string;
        error: string | null;
        data: string | null;
      },
      [string]
    >("SELECT * FROM snapshots WHERE key = ?")
    .get(key);
  if (!r) return null;
  return {
    key: r.key,
    source: r.source,
    fetchedAt: r.fetched_at,
    attemptedAt: r.attempted_at,
    error: r.error,
    data: r.data === null ? null : (JSON.parse(r.data) as T),
  };
}

export type Freshness = "fresh" | "stale" | "unavailable";

export function freshness(s: Snapshot<unknown> | null, maxAgeMs: number, now: number): Freshness {
  if (!s || s.fetchedAt === null) return "unavailable";
  if (s.error || now - Date.parse(s.fetchedAt) > maxAgeMs) return "stale";
  return "fresh";
}
