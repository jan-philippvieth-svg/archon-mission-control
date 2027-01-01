import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AUTH_KINDS, TRANSPORTS } from "../../src/ai/connections.ts";
import { readGuardState, UNRECORDED } from "../../src/github/guard.ts";
import { redact, registerSecret } from "../../src/log.ts";
import { audit, SYSTEM } from "../../src/store/audit.ts";
import { DB_FILE, openDatabase, openMemoryDatabase } from "../../src/store/db.ts";
import { MIGRATIONS } from "../../src/store/migrations.ts";

describe("store", () => {
  test("queue_events and audit_log are append-only", () => {
    const db = openMemoryDatabase();
    db.query(
      "INSERT INTO queue_events (at, actor, actor_kind, command) VALUES ('t', 'a', 'operator', 'x')",
    ).run();
    audit(db, SYSTEM, "start", null, "ok");
    for (const table of ["queue_events", "audit_log"]) {
      expect(() => db.query(`UPDATE ${table} SET actor = 'b'`).run()).toThrow(/append-only/);
      expect(() => db.query(`DELETE FROM ${table}`).run()).toThrow(/append-only/);
    }
  });

  test("migration 2 creates the CI ledger and job timings", () => {
    const db = openMemoryDatabase();
    const version = db
      .query<{ v: number }, []>("SELECT MAX(version) AS v FROM schema_version")
      .get();
    expect(version?.v).toBeGreaterThanOrEqual(2);
    const columns = (table: string) =>
      db
        .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name);
    expect(columns("ci_ledger")).toEqual(
      expect.arrayContaining(["head_sha", "workflow_path", "reason", "first_blocked_at", "status"]),
    );
    expect(columns("ci_job_timings")).toContain("billable_minutes");
  });

  test("migration 3 upgrades a version-2 database with AI connections and one signing key", () => {
    const dir = join(import.meta.dir, `../../.amc-tmp/store-${crypto.randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const old = new Database(join(dir, DB_FILE), { create: true, strict: true });
      old.exec(
        "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
      );
      for (const m of MIGRATIONS.filter((m) => m.version <= 2)) {
        old.exec(m.sql);
        old
          .query("INSERT INTO schema_version (version, applied_at) VALUES (?, 't')")
          .run(m.version);
      }
      old.close();
      const db = openDatabase(dir);
      const keys = db.query<{ key: string }, []>("SELECT key FROM ai_signing_key").all();
      expect(keys).toHaveLength(1);
      expect(keys[0]?.key).toMatch(/^[0-9a-f]{64}$/);
      expect(db.query("SELECT COUNT(*) AS n FROM ai_connections").get()).toEqual({ n: 0 });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("migration 8 rewrites instance-wide decisions that named a repository, an error or a run", () => {
    const dir = join(import.meta.dir, `../../.amc-tmp/store-${crypto.randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const old = new Database(join(dir, DB_FILE), { create: true, strict: true });
      old.exec(
        "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
      );
      for (const m of MIGRATIONS.filter((m) => m.version <= 7)) {
        old.exec(m.sql);
        old
          .query("INSERT INTO schema_version (version, applied_at) VALUES (?, 't')")
          .run(m.version);
      }
      const decision = old.query(
        `INSERT INTO decisions (id, at, kind, category, title, why, evidence, status, dedupe_key)
         VALUES (?, 't', 'operator', ?, 'synthetic', ?, ?, 'resolved', ?)`,
      );
      decision.run(
        "dec-guard",
        "draft",
        "2 guard runs failed since t without a success in between; the latest error: demo-org/demo-api: synthetic 503. Last success: never.",
        "[]",
        "draft-guard:failing:t",
      );
      decision.run(
        "dec-limit",
        "capacity",
        "Archon reported run run-synthetic-limit stopped at a provider usage limit. Running work is not cancelled.",
        '[{"label":"Archon run run-synthetic-limit","url":"http://archon.invalid/runs/run-synthetic-limit"}]',
        "capacity-exhausted:five-hour:unknown:t",
      );
      old.exec(
        "UPDATE draft_guard_state SET last_error = 'demo-org/demo-api: synthetic 503' WHERE id = 1",
      );
      decision.run(
        "dec-reading",
        "capacity",
        "The latest manual reading shows 100% used. Running work is not cancelled.",
        "[]",
        "capacity-exhausted:five-hour:t",
      );
      old.close();
      const db = openDatabase(dir);
      const rows = db
        .query<{ id: string; why: string; evidence: string }, []>(
          "SELECT id, why, evidence FROM decisions ORDER BY id",
        )
        .all();
      const text = JSON.stringify(rows);
      for (const leak of ["demo-org/demo-api", "synthetic 503", "run-synthetic-limit"])
        expect(text, leak).not.toContain(leak);
      expect(rows.find((r) => r.id === "dec-limit")?.why).toBe(
        "Archon reported a run stopped at a provider usage limit; the Capacity page names it to those who may see it. Running work is not cancelled.",
      );
      expect(rows.find((r) => r.id === "dec-reading")?.why).toBe(
        "The latest manual reading shows 100% used. Running work is not cancelled.",
      );
      expect(readGuardState(db).lastErrorRepos).toBe(UNRECORDED);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("migration 9 moves an Actions budget alert from the owner's first project to the owner", () => {
    const dir = join(import.meta.dir, `../../.amc-tmp/store-${crypto.randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    try {
      const old = new Database(join(dir, DB_FILE), { create: true, strict: true });
      old.exec(
        "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
      );
      for (const m of MIGRATIONS.filter((m) => m.version <= 8)) {
        old.exec(m.sql);
        old
          .query("INSERT INTO schema_version (version, applied_at) VALUES (?, 't')")
          .run(m.version);
      }
      const decision = old.query(
        `INSERT INTO decisions (id, at, kind, category, project_id, title, why, evidence, status, dedupe_key)
         VALUES (?, 't', 'operator', ?, 'cb-demo-api', 'synthetic', 'synthetic', '[]', 'open', ?)`,
      );
      decision.run(
        "dec-budget",
        "ci-budget",
        "ci-budget:demo-org:2026-06-01T00:00:00.000Z:used-minutes:90",
      );
      decision.run("dec-blocked", "ci-blocked", "ci-blocked:demo-org/demo-api:not_started:t");
      old.close();
      const db = openDatabase(dir);
      expect(db.query("SELECT id, project_id, owner FROM decisions ORDER BY id").all()).toEqual([
        { id: "dec-blocked", project_id: "cb-demo-api", owner: null },
        { id: "dec-budget", project_id: null, owner: "demo-org" },
      ]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ai_connections accepts exactly the transports and sign-ins the code knows", () => {
    const sql = MIGRATIONS.find((m) => m.version === 3)?.sql ?? "";
    const allowed = (column: string) =>
      [
        ...(sql.match(new RegExp(`${column} IN \\(([^)]*)\\)`))?.[1] ?? "").matchAll(/'([^']+)'/g),
      ].map((m) => m[1]);
    expect(allowed("transport")).toEqual([...TRANSPORTS]);
    expect(allowed("auth")).toEqual([...AUTH_KINDS]);
  });

  test("orchestrator starts disabled", () => {
    const db = openMemoryDatabase();
    const row = db.query<{ mode: string }, []>("SELECT mode FROM orchestrator_state").get();
    expect(row?.mode).toBe("disabled");
  });

  test("registered secrets and token patterns are redacted, including in audit detail", () => {
    registerSecret("synthetic-secret-value");
    const githubLike = `ghp_${"A".repeat(36)}`;
    expect(redact(`x synthetic-secret-value y ${githubLike}`)).toBe("x [redacted] y [redacted]");
    expect(redact(`amc_ct_${"B".repeat(43)}`)).toBe("[redacted]");
    const db = openMemoryDatabase();
    audit(db, SYSTEM, "call", null, "failed", { error: "auth synthetic-secret-value refused" });
    const row = db.query<{ detail: string }, []>("SELECT detail FROM audit_log").get();
    expect(row?.detail).not.toContain("synthetic-secret-value");
  });
});
