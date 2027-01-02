// The blocked-verification ledger: one entry per repository, head SHA and workflow whose CI
// GitHub did not run. An entry stays unverified until a run of that workflow passes on that
// exact SHA. Every status change is audited against `owner/repo#pr` (or `owner/repo`), never a
// SHA, so the audit feed's realm filter applies to it.
import type { CompletionReport } from "../orchestrator/reports.ts";
import { listReports } from "../orchestrator/reports.ts";
import type { WorkItem } from "../queue/queue.ts";
import { type Actor, audit, ORCHESTRATOR } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import { json } from "../store/db.ts";
import type { BlockReason } from "./detect.ts";

export const LEDGER_STATUSES = ["unverified", "verified", "failed", "superseded"] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];

export interface DispatchInput {
  description?: string;
  default?: string;
  required?: boolean;
}

export type LocalEvidence =
  | {
      itemId: string;
      runId: string;
      outcome: CompletionReport["outcome"];
      at: string;
      artifacts: string[] | null;
    }
  | { none: string };

export interface LedgerEntry {
  id: string;
  projectId: string;
  repo: string;
  prNumber: number | null;
  branch: string | null;
  baseBranch: string | null;
  headSha: string;
  workflowId: number | null;
  workflowName: string;
  workflowPath: string;
  event: string;
  blockedRunId: number | null;
  blockedRunUrl: string | null;
  pendingJobs: string[];
  dispatchInputs: Record<string, DispatchInput> | null;
  reason: BlockReason;
  reasonDetail: string;
  firstBlockedAt: string;
  lastCheckedAt: string;
  lastRunUpdatedAt: string | null;
  localEvidence: LocalEvidence;
  status: LedgerStatus;
  verifiedRunId: number | null;
  verifiedRunUrl: string | null;
  resolvedAt: string | null;
  confirmedBy: string | null;
  confirmedAt: string | null;
}

interface Row {
  id: string;
  project_id: string;
  repo: string;
  pr_number: number | null;
  branch: string | null;
  base_branch: string | null;
  head_sha: string;
  workflow_id: number | null;
  workflow_name: string;
  workflow_path: string;
  event: string;
  blocked_run_id: number | null;
  blocked_run_url: string | null;
  pending_jobs: string;
  dispatch_inputs: string | null;
  reason: string;
  reason_detail: string;
  first_blocked_at: string;
  last_checked_at: string;
  last_run_updated_at: string | null;
  local_evidence: string;
  status: string;
  verified_run_id: number | null;
  verified_run_url: string | null;
  resolved_at: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
}

function toEntry(r: Row): LedgerEntry {
  return {
    id: r.id,
    projectId: r.project_id,
    repo: r.repo,
    prNumber: r.pr_number,
    branch: r.branch,
    baseBranch: r.base_branch,
    headSha: r.head_sha,
    workflowId: r.workflow_id,
    workflowName: r.workflow_name,
    workflowPath: r.workflow_path,
    event: r.event,
    blockedRunId: r.blocked_run_id,
    blockedRunUrl: r.blocked_run_url,
    pendingJobs: json<string[]>(r.pending_jobs, []),
    dispatchInputs: json<Record<string, DispatchInput> | null>(r.dispatch_inputs, null),
    reason: r.reason as BlockReason,
    reasonDetail: r.reason_detail,
    firstBlockedAt: r.first_blocked_at,
    lastCheckedAt: r.last_checked_at,
    lastRunUpdatedAt: r.last_run_updated_at,
    localEvidence: json<LocalEvidence>(r.local_evidence, { none: "not recorded" }),
    status: r.status as LedgerStatus,
    verifiedRunId: r.verified_run_id,
    verifiedRunUrl: r.verified_run_url,
    resolvedAt: r.resolved_at,
    confirmedBy: r.confirmed_by,
    confirmedAt: r.confirmed_at,
  };
}

/** The audit target: a pull request or repository, which the audit feed filters by realm. */
export function ledgerTarget(e: Pick<LedgerEntry, "repo" | "prNumber">): string {
  return e.prNumber === null ? e.repo : `${e.repo}#${e.prNumber}`;
}

function auditEntry(
  db: Db,
  actor: Actor,
  action: string,
  e: LedgerEntry,
  runUrl: string | null,
  now: number,
): void {
  audit(
    db,
    actor,
    action,
    ledgerTarget(e),
    "ok",
    { entryId: e.id, sha: e.headSha, workflow: e.workflowPath, reason: e.reason, runUrl },
    new Date(now).toISOString(),
  );
}

export function getEntry(db: Db, id: string): LedgerEntry | null {
  const r = db.query<Row, [string]>("SELECT * FROM ci_ledger WHERE id = ?").get(id);
  return r ? toEntry(r) : null;
}

export function findEntry(db: Db, repo: string, sha: string, path: string): LedgerEntry | null {
  const r = db
    .query<Row, [string, string, string]>(
      "SELECT * FROM ci_ledger WHERE repo = ? AND head_sha = ? AND workflow_path = ?",
    )
    .get(repo, sha, path);
  return r ? toEntry(r) : null;
}

export interface BlockedRun {
  projectId: string;
  repo: string;
  prNumber: number | null;
  branch: string | null;
  baseBranch: string | null;
  headSha: string;
  workflowId: number | null;
  workflowName: string;
  workflowPath: string;
  event: string;
  runId: number;
  runUrl: string;
  /** When GitHub created the blocked run; the entry's first-blocked time. */
  runCreatedAt: string;
  runUpdatedAt: string;
  pendingJobs: string[];
  dispatchInputs: Record<string, DispatchInput> | null;
  reason: BlockReason;
  reasonDetail: string;
  localEvidence: LocalEvidence;
}

/**
 * Records that GitHub did not run this workflow on this SHA. The first-blocked time survives
 * every later block; a failed entry reopens because a newer run was blocked again, while a
 * verified or superseded one stays as it is. An operator's confirmation covers one blocked run
 * of an unverified entry: a reopened entry or another blocked run needs a new one.
 */
export function recordBlocked(db: Db, b: BlockedRun, now: number): LedgerEntry {
  const at = new Date(now).toISOString();
  const existing = findEntry(db, b.repo, b.headSha, b.workflowPath);
  if (existing && (existing.status === "verified" || existing.status === "superseded"))
    return existing;
  const id = existing?.id ?? `ci-${crypto.randomUUID().slice(0, 8)}`;
  const confirmed =
    existing?.status === "unverified" && existing.blockedRunId === b.runId ? existing : null;
  db.query(
    `INSERT INTO ci_ledger (id, project_id, repo, pr_number, branch, base_branch, head_sha, workflow_id, workflow_name,
       workflow_path, event, blocked_run_id, blocked_run_url, pending_jobs, dispatch_inputs, reason, reason_detail,
       first_blocked_at, last_checked_at, last_run_updated_at, local_evidence, confirmed_by, confirmed_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified')
     ON CONFLICT(id) DO UPDATE SET pr_number = excluded.pr_number, branch = excluded.branch,
       base_branch = excluded.base_branch, blocked_run_id = excluded.blocked_run_id,
       blocked_run_url = excluded.blocked_run_url, pending_jobs = excluded.pending_jobs,
       dispatch_inputs = excluded.dispatch_inputs, reason = excluded.reason, reason_detail = excluded.reason_detail,
       last_checked_at = excluded.last_checked_at, last_run_updated_at = excluded.last_run_updated_at,
       local_evidence = excluded.local_evidence, confirmed_by = excluded.confirmed_by,
       confirmed_at = excluded.confirmed_at, status = 'unverified', verified_run_id = NULL,
       verified_run_url = NULL, resolved_at = NULL`,
  ).run(
    id,
    b.projectId,
    b.repo,
    b.prNumber,
    b.branch,
    b.baseBranch,
    b.headSha,
    b.workflowId,
    b.workflowName,
    b.workflowPath,
    b.event,
    b.runId,
    b.runUrl,
    JSON.stringify(b.pendingJobs),
    b.dispatchInputs ? JSON.stringify(b.dispatchInputs) : null,
    b.reason,
    b.reasonDetail,
    b.runCreatedAt,
    at,
    b.runUpdatedAt,
    JSON.stringify(b.localEvidence),
    confirmed?.confirmedBy ?? null,
    confirmed?.confirmedAt ?? null,
  );
  const entry = getEntry(db, id) as LedgerEntry;
  if (existing?.status !== "unverified")
    auditEntry(db, ORCHESTRATOR, "ci.ledger.blocked", entry, b.runUrl, now);
  return entry;
}

export interface ImportedPending {
  projectId: string;
  repo: string;
  prNumber: number;
  branch: string | null;
  headSha: string;
  pendingJobs: string[];
  reasonDetail: string;
  firstBlockedAt: string;
}

/**
 * Pending CI an earlier control recorded in a file names checks, not workflow files, so the
 * entry carries this workflow path, which no run has: no run ever verifies it, and it stays
 * unverified until the pull request's head moves or the pull request closes.
 */
export const IMPORTED_WORKFLOW_PATH = "";

/** Records imported pending CI as an unverified entry; returns null when it is already there. */
export function recordImportedPending(
  db: Db,
  p: ImportedPending,
  actor: Actor,
  now: number,
): LedgerEntry | null {
  const at = new Date(now).toISOString();
  const id = `ci-${crypto.randomUUID().slice(0, 8)}`;
  const inserted = db
    .query(
      `INSERT INTO ci_ledger (id, project_id, repo, pr_number, branch, head_sha, workflow_name, workflow_path,
         event, pending_jobs, reason, reason_detail, first_blocked_at, last_checked_at, local_evidence, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending CI (imported)', ?, 'pull_request', ?, 'unrecognised', ?, ?, ?, ?, 'unverified')
       ON CONFLICT (repo, head_sha, workflow_path) DO NOTHING`,
    )
    .run(
      id,
      p.projectId,
      p.repo,
      p.prNumber,
      p.branch,
      p.headSha,
      IMPORTED_WORKFLOW_PATH,
      JSON.stringify(p.pendingJobs),
      p.reasonDetail,
      p.firstBlockedAt,
      at,
      JSON.stringify({ none: "imported from a pending-CI file; no local evidence recorded" }),
    );
  if (inserted.changes === 0) return null;
  const entry = getEntry(db, id) as LedgerEntry;
  auditEntry(db, actor, "ci.ledger.imported", entry, null, now);
  return entry;
}

export interface ObservedRun {
  id: number;
  html_url: string;
  updated_at: string;
}

function resolve(
  db: Db,
  e: LedgerEntry,
  status: "verified" | "failed",
  run: ObservedRun,
  now: number,
): void {
  db.query(
    `UPDATE ci_ledger SET status = ?, verified_run_id = ?, verified_run_url = ?, resolved_at = ?,
       last_checked_at = ?, last_run_updated_at = ? WHERE id = ?`,
  ).run(
    status,
    run.id,
    run.html_url,
    new Date(now).toISOString(),
    new Date(now).toISOString(),
    run.updated_at,
    e.id,
  );
  auditEntry(db, ORCHESTRATOR, `ci.ledger.${status}`, e, run.html_url, now);
}

/** A run of the entry's workflow passed on the entry's exact SHA. */
export function markVerified(db: Db, e: LedgerEntry, run: ObservedRun, now: number): void {
  resolve(db, e, "verified", run, now);
}

/** A run of the entry's workflow on its SHA ran and did not pass, without being blocked. */
export function markFailed(db: Db, e: LedgerEntry, run: ObservedRun, now: number): void {
  resolve(db, e, "failed", run, now);
}

/** The SHA is no longer the head of an open pull request; it never counts as passed. */
export function markSuperseded(db: Db, e: LedgerEntry, why: string, now: number): void {
  db.query(
    "UPDATE ci_ledger SET status = 'superseded', resolved_at = ?, reason_detail = ? WHERE id = ?",
  ).run(new Date(now).toISOString(), `${e.reasonDetail} — superseded: ${why}`, e.id);
  auditEntry(db, ORCHESTRATOR, "ci.ledger.superseded", e, null, now);
}

/** Notes that the run was looked at again and is still blocked. */
export function touchEntry(db: Db, e: LedgerEntry, now: number): void {
  db.query("UPDATE ci_ledger SET last_checked_at = ? WHERE id = ?").run(
    new Date(now).toISOString(),
    e.id,
  );
}

export class LedgerError extends Error {}

/** An operator's go-ahead for a costly or manual replay step; recorded once. */
export function recordConfirmation(db: Db, id: string, actor: Actor, now: number): LedgerEntry {
  const e = getEntry(db, id);
  if (!e) throw new LedgerError("unknown entry");
  if (e.status !== "unverified") throw new LedgerError(`entry is ${e.status}, not unverified`);
  if (e.confirmedAt) throw new LedgerError(`already confirmed by ${e.confirmedBy}`);
  if (e.workflowPath === IMPORTED_WORKFLOW_PATH)
    throw new LedgerError("an imported entry has no run to re-run; check its pull request");
  db.query("UPDATE ci_ledger SET confirmed_by = ?, confirmed_at = ? WHERE id = ?").run(
    actor.name,
    new Date(now).toISOString(),
    id,
  );
  auditEntry(db, actor, "ci.replay.confirm", e, e.blockedRunUrl, now);
  return getEntry(db, id) as LedgerEntry;
}

export function listLedger(
  db: Db,
  filter: { statuses?: readonly LedgerStatus[]; repo?: string } = {},
): LedgerEntry[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.statuses) {
    where.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
    args.push(...filter.statuses);
  }
  if (filter.repo) {
    where.push("repo = ?");
    args.push(filter.repo);
  }
  return db
    .query<Row, string[]>(
      `SELECT * FROM ci_ledger ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY first_blocked_at, id`,
    )
    .all(...args)
    .map(toEntry);
}

export function unverifiedForSha(db: Db, repo: string, sha: string): LedgerEntry[] {
  return listLedger(db, { statuses: ["unverified"], repo }).filter((e) => e.headSha === sha);
}

export function unverifiedForBranch(db: Db, repo: string, branch: string): LedgerEntry[] {
  return listLedger(db, { statuses: ["unverified"], repo }).filter((e) => e.branch === branch);
}

/** The latest completion report Mission Control wrote for a queue item on this branch. */
export function localEvidence(
  db: Db,
  items: readonly WorkItem[],
  projectId: string,
  branch: string | null,
): LocalEvidence {
  const none = { none: "no local evidence recorded by Mission Control for this branch" };
  if (!branch) return none;
  const ids = new Set(
    items.filter((i) => i.projectId === projectId && i.branch === branch).map((i) => i.id),
  );
  if (ids.size === 0) return none;
  const report = listReports(db, 500).find((r) => ids.has(r.itemId));
  if (!report) return none;
  return {
    itemId: report.itemId,
    runId: report.runId,
    outcome: report.outcome,
    at: report.at,
    artifacts: report.artifacts,
  };
}
