import { redactValue } from "../log.ts";
import type { Db } from "./db.ts";

export type ActorKind = "operator" | "orchestrator" | "system" | "ai-connection";

export interface Actor {
  name: string;
  kind: ActorKind;
}

export const SYSTEM: Actor = { name: "system", kind: "system" };
export const ORCHESTRATOR: Actor = { name: "orchestrator", kind: "orchestrator" };

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  actor_kind: ActorKind;
  action: string;
  target: string | null;
  outcome: string;
  detail: string;
}

export function audit(
  db: Db,
  actor: Actor,
  action: string,
  target: string | null,
  outcome: "ok" | "refused" | "failed" | "requested",
  detail: Record<string, unknown> = {},
  at: string = new Date().toISOString(),
): void {
  db.query(
    "INSERT INTO audit_log (at, actor, actor_kind, action, target, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(at, actor.name, actor.kind, action, target, outcome, JSON.stringify(redactValue(detail)));
}

/** Actions starting with `prefix` and, when `exclude` is set, not starting with `exclude`. */
export interface AuditFilter {
  prefix?: string;
  exclude?: string;
}

export function recentAudit(db: Db, limit = 200, filter: AuditFilter = {}): AuditEntry[] {
  const prefix = filter.prefix ?? "";
  const exclude = filter.exclude ?? "";
  return db
    .query<AuditEntry, [number, string, string, number, string, number]>(
      `SELECT * FROM audit_log
       WHERE substr(action, 1, ?) = ? AND (? = '' OR substr(action, 1, ?) <> ?)
       ORDER BY id DESC LIMIT ?`,
    )
    .all(prefix.length, prefix, exclude, exclude.length, exclude, limit);
}

export function auditOf(db: Db, targets: string[]): AuditEntry[] {
  if (targets.length === 0) return [];
  return db
    .query<AuditEntry, string[]>(
      `SELECT * FROM audit_log WHERE target IN (${targets.map(() => "?").join(", ")}) ORDER BY id`,
    )
    .all(...targets);
}
