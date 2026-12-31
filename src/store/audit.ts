import { redactValue } from "../log.ts";
import type { Db } from "./db.ts";

export type ActorKind = "operator" | "orchestrator" | "system";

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

export function recentAudit(db: Db, limit = 200): AuditEntry[] {
  return db
    .query<AuditEntry, [number]>("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?")
    .all(limit);
}
