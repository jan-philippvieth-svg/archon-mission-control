import { describe, expect, test } from "bun:test";
import { redact, registerSecret } from "../../src/log.ts";
import { audit, SYSTEM } from "../../src/store/audit.ts";
import { openMemoryDatabase } from "../../src/store/db.ts";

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
    expect(version?.v).toBe(2);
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

  test("orchestrator starts disabled", () => {
    const db = openMemoryDatabase();
    const row = db.query<{ mode: string }, []>("SELECT mode FROM orchestrator_state").get();
    expect(row?.mode).toBe("disabled");
  });

  test("registered secrets and token patterns are redacted, including in audit detail", () => {
    registerSecret("synthetic-secret-value");
    const githubLike = `ghp_${"A".repeat(36)}`;
    expect(redact(`x synthetic-secret-value y ${githubLike}`)).toBe("x [redacted] y [redacted]");
    const db = openMemoryDatabase();
    audit(db, SYSTEM, "call", null, "failed", { error: "auth synthetic-secret-value refused" });
    const row = db.query<{ detail: string }, []>("SELECT detail FROM audit_log").get();
    expect(row?.detail).not.toContain("synthetic-secret-value");
  });
});
