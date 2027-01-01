// Every Archon action is written as an intent before it is sent, so a crash between sending
// and recording is reconciled by reading Archon, never by sending again.
import type { Actor } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import { json } from "../store/db.ts";

export type IntentKind =
  | "conversation"
  | "launch"
  | "resume"
  | "abandon"
  | "cancel"
  | "cancel-for-pause"
  | "approve"
  | "reject"
  | "answer";
/** `skipped`: Archon answered that the run already continues in another process; nothing was started. */
export type IntentOutcome =
  "pending" | "accepted" | "done" | "failed" | "lost" | "unknown" | "skipped";

export interface Intent {
  id: string;
  itemId: string | null;
  runId: string | null;
  kind: IntentKind;
  actor: string;
  actorKind: string;
  params: Record<string, unknown>;
  createdAt: string;
  outcome: IntentOutcome;
  outcomeAt: string | null;
  result: Record<string, unknown>;
}

interface Row {
  id: string;
  item_id: string | null;
  run_id: string | null;
  kind: string;
  actor: string;
  actor_kind: string;
  params: string;
  created_at: string;
  outcome: string;
  outcome_at: string | null;
  result: string | null;
}

const toIntent = (r: Row): Intent => ({
  id: r.id,
  itemId: r.item_id,
  runId: r.run_id,
  kind: r.kind as IntentKind,
  actor: r.actor,
  actorKind: r.actor_kind,
  params: json(r.params, {}),
  createdAt: r.created_at,
  outcome: r.outcome as IntentOutcome,
  outcomeAt: r.outcome_at,
  result: json(r.result, {}),
});

/**
 * Refuses a launch while another launch of the same item is open or has already started it, and
 * an action whose idempotency key an open or completed intent already holds.
 */
export class IntentConflict extends Error {}

/**
 * A launch and an action carrying `params.idempotencyKey` are claimed in one immediate
 * transaction, so two processes sharing a database cannot both record them. A key is free again
 * only once its intent failed, was skipped or its launch was lost: then nothing was started. An
 * `unknown` outcome may have reached Archon, so it keeps the key until `releaseUnknown`.
 */
export function beginIntent(
  db: Db,
  kind: IntentKind,
  target: { itemId?: string | null; runId?: string | null },
  params: Record<string, unknown>,
  actor: Actor,
  now: number,
): string {
  const id = `int-${crypto.randomUUID().slice(0, 12)}`;
  const insert = () =>
    db
      .query(
        "INSERT INTO action_intents (id, item_id, run_id, kind, actor, actor_kind, params, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        target.itemId ?? null,
        target.runId ?? null,
        kind,
        actor.name,
        actor.kind,
        JSON.stringify(params),
        new Date(now).toISOString(),
      );
  const itemId = kind === "launch" ? target.itemId : null;
  const key = typeof params.idempotencyKey === "string" ? params.idempotencyKey : null;
  if (!itemId && !key) {
    insert();
    return id;
  }
  db.transaction(() => {
    const claimed =
      itemId &&
      db
        .query<{ id: string }, [string, string]>(
          `SELECT id FROM action_intents WHERE kind = 'launch' AND item_id = ? AND outcome IN ('pending', 'accepted')
           UNION ALL SELECT id FROM work_items WHERE id = ? AND state != 'queued'`,
        )
        .get(itemId, itemId);
    if (claimed) throw new IntentConflict("another launch of this item is in progress");
    const holder =
      key &&
      db
        .query<{ id: string; outcome: string }, [string]>(
          `SELECT id, outcome FROM action_intents
           WHERE json_extract(params, '$.idempotencyKey') = ? AND outcome NOT IN ('failed', 'skipped', 'lost')`,
        )
        .get(key);
    if (holder)
      throw new IntentConflict(
        `${key} is already ${holder.outcome === "pending" || holder.outcome === "accepted" ? "in flight" : "done"} (intent ${holder.id}); nothing was sent again`,
      );
    insert();
  }).immediate();
  return id;
}

export function completeIntent(
  db: Db,
  id: string,
  outcome: IntentOutcome,
  result: Record<string, unknown>,
  now: number,
  runId?: string,
): void {
  db.query(
    "UPDATE action_intents SET outcome = ?, outcome_at = ?, result = ?, run_id = COALESCE(?, run_id) WHERE id = ?",
  ).run(outcome, new Date(now).toISOString(), JSON.stringify(result), runId ?? null, id);
}

/**
 * Marks `unknown` intents holding `key` as `lost`, freeing the key. Only for a caller that has just
 * read from Archon that the action did not take effect.
 */
export function releaseUnknown(db: Db, key: string, why: string, now: number): void {
  db.query(
    `UPDATE action_intents SET outcome = 'lost', outcome_at = ?,
       result = json_set(COALESCE(result, '{}'), '$.released', ?)
     WHERE outcome = 'unknown' AND json_extract(params, '$.idempotencyKey') = ?`,
  ).run(new Date(now).toISOString(), why, key);
}

export function openIntents(db: Db): Intent[] {
  return db
    .query<Row, []>(
      "SELECT * FROM action_intents WHERE outcome IN ('pending', 'accepted') ORDER BY created_at",
    )
    .all()
    .map(toIntent);
}

export function intents(
  db: Db,
  filter: { itemId?: string; runId?: string; limit?: number } = {},
): Intent[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.itemId) {
    where.push("item_id = ?");
    args.push(filter.itemId);
  }
  if (filter.runId) {
    where.push("run_id = ?");
    args.push(filter.runId);
  }
  args.push(filter.limit ?? 500);
  return db
    .query<Row, (string | number)[]>(
      `SELECT * FROM action_intents ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...args)
    .map(toIntent);
}

export function getIntent(db: Db, id: string): Intent | null {
  const r = db.query<Row, [string]>("SELECT * FROM action_intents WHERE id = ?").get(id);
  return r ? toIntent(r) : null;
}
