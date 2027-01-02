import type { Db } from "../store/db.ts";
import { json } from "../store/db.ts";

export interface Evidence {
  label: string;
  url?: string;
  detail?: string;
}

export type DecisionCategory =
  | "gate"
  | "owner-died"
  | "failure"
  | "budget"
  | "draft"
  | "runtime"
  | "auto-resume"
  | "launch"
  | "launch-unconfirmed"
  | "recovery"
  | "compat"
  | "ci-blocked"
  | "ci-budget"
  | "capacity"
  | "import"
  | "mandate";

export interface Decision {
  id: string;
  at: string;
  /** `operator`: waits for a human. `autonomous`: Mission Control decided and documents what, why and evidence. */
  kind: "operator" | "autonomous";
  category: DecisionCategory;
  itemId: string | null;
  runId: string | null;
  projectId: string | null;
  /** The GitHub owner whose figures it carries; read only by those who see all its projects. */
  owner: string | null;
  title: string;
  why: string;
  evidence: Evidence[];
  status: "open" | "resolved";
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolution: string | null;
}

interface Row {
  id: string;
  at: string;
  kind: string;
  category: string;
  item_id: string | null;
  run_id: string | null;
  project_id: string | null;
  owner: string | null;
  title: string;
  why: string;
  evidence: string;
  status: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution: string | null;
}

function toDecision(r: Row): Decision {
  return {
    id: r.id,
    at: r.at,
    kind: r.kind as Decision["kind"],
    category: r.category as DecisionCategory,
    itemId: r.item_id,
    runId: r.run_id,
    projectId: r.project_id,
    owner: r.owner,
    title: r.title,
    why: r.why,
    evidence: json<Evidence[]>(r.evidence, []),
    status: r.status as Decision["status"],
    resolvedAt: r.resolved_at,
    resolvedBy: r.resolved_by,
    resolution: r.resolution,
  };
}

export interface NewDecision {
  kind: Decision["kind"];
  category: DecisionCategory;
  title: string;
  why: string;
  evidence?: Evidence[];
  itemId?: string | null;
  runId?: string | null;
  projectId?: string | null;
  owner?: string | null;
  /** An open decision with the same key is not raised twice. */
  dedupeKey?: string;
}

export function raiseDecision(db: Db, d: NewDecision, now: number): Decision | null {
  if (d.dedupeKey && hasDecision(db, d.dedupeKey)) return null;
  const id = `dec-${crypto.randomUUID().slice(0, 8)}`;
  const at = new Date(now).toISOString();
  db.query(
    `INSERT INTO decisions (id, at, kind, category, item_id, run_id, project_id, owner, title, why, evidence, status, dedupe_key, resolved_at, resolved_by, resolution)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    at,
    d.kind,
    d.category,
    d.itemId ?? null,
    d.runId ?? null,
    d.projectId ?? null,
    d.owner ?? null,
    d.title,
    d.why,
    JSON.stringify(d.evidence ?? []),
    d.kind === "autonomous" ? "resolved" : "open",
    d.dedupeKey ?? null,
    d.kind === "autonomous" ? at : null,
    d.kind === "autonomous" ? "orchestrator" : null,
    d.kind === "autonomous" ? d.why : null,
  );
  return getDecision(db, id);
}

/**
 * A decision the operator already took outside Mission Control, kept with its own date and its
 * text verbatim; it waits for nobody, so it is recorded resolved.
 */
export function recordOperatorDecision(
  db: Db,
  d: Omit<NewDecision, "kind" | "runId"> & { at: string },
): Decision {
  const id = `dec-${crypto.randomUUID().slice(0, 8)}`;
  db.query(
    `INSERT INTO decisions (id, at, kind, category, item_id, run_id, project_id, title, why, evidence, status, dedupe_key, resolved_at, resolved_by, resolution)
     VALUES (?, ?, 'operator', ?, ?, NULL, ?, ?, ?, ?, 'resolved', ?, ?, 'operator', ?)`,
  ).run(
    id,
    d.at,
    d.category,
    d.itemId ?? null,
    d.projectId ?? null,
    d.title,
    d.why,
    JSON.stringify(d.evidence ?? []),
    d.dedupeKey ?? null,
    d.at,
    d.why,
  );
  return getDecision(db, id) as Decision;
}

/** True once a decision with this key was raised, whatever its status. */
export function hasDecision(db: Db, dedupeKey: string): boolean {
  return decisionByKey(db, dedupeKey) !== null;
}

export function decisionByKey(db: Db, dedupeKey: string): Decision | null {
  const r = db.query<Row, [string]>("SELECT * FROM decisions WHERE dedupe_key = ?").get(dedupeKey);
  return r ? toDecision(r) : null;
}

/** The newest decision whose key starts with `prefix`, whatever its status. */
export function latestByKeyPrefix(db: Db, prefix: string): Decision | null {
  const r = db
    .query<Row, [string]>(
      "SELECT * FROM decisions WHERE dedupe_key LIKE ? ORDER BY at DESC, rowid DESC LIMIT 1",
    )
    .get(`${prefix}%`);
  return r ? toDecision(r) : null;
}

export function countByKeyPrefix(db: Db, prefix: string): number {
  return (
    db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM decisions WHERE dedupe_key LIKE ?")
      .get(`${prefix}%`)?.n ?? 0
  );
}

export function openDecisionByKey(db: Db, dedupeKey: string): Decision | null {
  const r = db
    .query<Row, [string]>("SELECT * FROM decisions WHERE dedupe_key = ? AND status = 'open'")
    .get(dedupeKey);
  return r ? toDecision(r) : null;
}

export function appendEvidence(db: Db, decision: Decision, evidence: Evidence): void {
  db.query("UPDATE decisions SET evidence = ? WHERE id = ?").run(
    JSON.stringify([...decision.evidence, evidence]),
    decision.id,
  );
}

export function getDecision(db: Db, id: string): Decision | null {
  const r = db.query<Row, [string]>("SELECT * FROM decisions WHERE id = ?").get(id);
  return r ? toDecision(r) : null;
}

export function resolveDecision(
  db: Db,
  id: string,
  by: string,
  resolution: string,
  now: number,
): void {
  db.query(
    "UPDATE decisions SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution = ? WHERE id = ? AND status = 'open'",
  ).run(new Date(now).toISOString(), by, resolution, id);
}

/** Resolves open decisions whose condition no longer holds (gate answered elsewhere, run recovered). */
export function resolveByKeyPrefix(
  db: Db,
  prefix: string,
  keep: Set<string>,
  resolution: string,
  now: number,
): void {
  for (const d of openByKeyPrefix(db, prefix))
    if (!keep.has(d.dedupe_key)) resolveDecision(db, d.id, "orchestrator", resolution, now);
}

export function openByKeyPrefix(db: Db, prefix: string): { id: string; dedupe_key: string }[] {
  return db
    .query<{ id: string; dedupe_key: string }, [string]>(
      "SELECT id, dedupe_key FROM decisions WHERE status = 'open' AND dedupe_key LIKE ?",
    )
    .all(`${prefix}%`);
}

export function listDecisions(
  db: Db,
  filter: {
    status?: Decision["status"];
    kind?: Decision["kind"];
    itemId?: string;
    runId?: string;
    limit?: number;
  } = {},
): Decision[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.status) {
    where.push("status = ?");
    args.push(filter.status);
  }
  if (filter.kind) {
    where.push("kind = ?");
    args.push(filter.kind);
  }
  if (filter.itemId) {
    where.push("item_id = ?");
    args.push(filter.itemId);
  }
  if (filter.runId) {
    where.push("run_id = ?");
    args.push(filter.runId);
  }
  args.push(filter.limit ?? 200);
  return db
    .query<Row, (string | number)[]>(
      `SELECT * FROM decisions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, rowid DESC LIMIT ?`,
    )
    .all(...args)
    .map(toDecision);
}
