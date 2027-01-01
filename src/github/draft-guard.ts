import type { Config } from "../config/schema.ts";
import type { Db } from "../store/db.ts";
import type { PullRequest } from "./client.ts";

const CLOSING = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(:?)(\s+)((?:[\w.-]+\/[\w.-]+)?#\d+)/gi;

/** Rewrites GitHub closing keywords (`Fixes #12`) to `Refs #12` so merging never closes issues implicitly. */
export function rewriteClosingKeywords(body: string): string {
  return body.replace(
    CLOSING,
    (_m, _kw, _colon, space: string, ref: string) => `Refs${space}${ref}`,
  );
}

/** `github.governedBranchPrefix` as a list; a single string is one prefix. */
export function governedPrefixes(config: Config): string[] {
  const p = config.github.governedBranchPrefix;
  return typeof p === "string" ? [p] : p;
}

/**
 * What Mission Control's database records about the runs of one project: its work items with
 * their branch, whether Mission Control launched them, and the working paths of the Archon runs
 * it recorded.
 */
export interface ProvenanceRecords {
  items: Array<{ id: string; branch: string | null; launched: boolean }>;
  runs: Array<{
    id: string;
    workflow: string;
    itemId: string | null;
    launchedByMissionControl: boolean;
    workingPath: string | null;
  }>;
}

export function readProvenance(db: Db, codebaseId: string): ProvenanceRecords {
  const items = db
    .query<{ id: string; branch: string | null; launched: number }, [string]>(
      `SELECT w.id, w.branch,
         EXISTS (SELECT 1 FROM runs r WHERE r.item_id = w.id AND r.launched_by <> 'external')
         OR EXISTS (SELECT 1 FROM action_intents i WHERE i.item_id = w.id AND i.kind = 'launch'
                    AND i.outcome IN ('accepted', 'done')) AS launched
       FROM work_items w WHERE w.project_id = ?`,
    )
    .all(codebaseId);
  const runs = db
    .query<
      {
        id: string;
        workflow: string;
        item_id: string | null;
        launched_by: string;
        working_path: string | null;
      },
      [string]
    >(
      `SELECT id, workflow, item_id, launched_by, json_extract(data, '$.working_path') AS working_path
       FROM runs WHERE codebase_id = ?`,
    )
    .all(codebaseId);
  return {
    items: items.map((i) => ({ id: i.id, branch: i.branch, launched: i.launched === 1 })),
    runs: runs.map((r) => ({
      id: r.id,
      workflow: r.workflow,
      itemId: r.item_id,
      launchedByMissionControl: r.item_id !== null && r.launched_by !== "external",
      workingPath: r.working_path,
    })),
  };
}

/**
 * `governed`: positive evidence that Mission Control's own workflow produced the PR, so the Draft
 * rules may write to it. `ambiguous`: a hint of automation without that evidence; the rules only
 * escalate. `manual`: no evidence at all; the rules never touch it.
 */
export interface Provenance {
  verdict: "governed" | "ambiguous" | "manual";
  evidence: string[];
}

/**
 * Archon checks a run's branch out at `<root>/worktrees/<branch>`. Only the whole path below
 * `worktrees/` counts: a suffix match would tie a manual `login` branch to a run on `feat/login`.
 */
function worksOnBranch(workingPath: string | null, branch: string): boolean {
  const at = workingPath?.indexOf("/worktrees/") ?? -1;
  return workingPath !== null && at >= 0 && workingPath.slice(at + "/worktrees/".length) === branch;
}

export function classifyProvenance(
  pull: PullRequest,
  repo: string,
  records: ProvenanceRecords,
  prefixes: string[],
): Provenance {
  const branch = pull.head.ref;
  const positive: string[] = [];
  const hints: string[] = [];
  for (const item of records.items) {
    if (item.branch !== branch) continue;
    if (item.launched)
      positive.push(`work item ${item.id}, launched by Mission Control, records branch ${branch}`);
    else hints.push(`work item ${item.id} records branch ${branch} but was never launched`);
  }
  for (const run of records.runs) {
    if (!worksOnBranch(run.workingPath, branch)) continue;
    if (run.launchedByMissionControl)
      positive.push(
        `Archon run ${run.id} (${run.workflow}), launched by Mission Control for ${run.itemId}, works in ${run.workingPath}`,
      );
    else
      hints.push(
        `Archon run ${run.id} (${run.workflow}), not launched by Mission Control, works in ${run.workingPath}`,
      );
  }
  for (const prefix of prefixes)
    if (branch.startsWith(prefix))
      hints.push(`head branch ${branch} matches github.governedBranchPrefix "${prefix}"`);
  const headRepo = pull.head.repo?.full_name ?? null;
  const sameRepo = headRepo?.toLowerCase() === repo.toLowerCase();
  if (positive.length > 0 && sameRepo)
    return { verdict: "governed", evidence: [...positive, ...hints] };
  if (positive.length > 0)
    return {
      verdict: "ambiguous",
      evidence: [...positive, ...hints, `head branch lives in ${headRepo ?? "a deleted fork"}`],
    };
  return hints.length > 0
    ? { verdict: "ambiguous", evidence: hints }
    : { verdict: "manual", evidence: [] };
}

export type DraftAction =
  | { kind: "restore-draft"; pull: PullRequest; provenance: Provenance }
  | { kind: "rewrite-keywords"; pull: PullRequest; body: string; provenance: Provenance }
  | { kind: "escalate"; pull: PullRequest; reason: string; provenance: Provenance };

export interface DraftPolicy {
  enforceDraft: boolean;
  rewriteClosingKeywords: boolean;
  canWrite: boolean;
}

export const AMBIGUOUS_READY =
  "PR was marked ready for review; its provenance is ambiguous, so Mission Control leaves it unchanged";
export const AMBIGUOUS_KEYWORDS =
  "closing keywords found; its provenance is ambiguous, so Mission Control leaves the body unchanged";

/**
 * Decides what the Draft rules require for each open PR; nothing here touches GitHub. Only
 * governed PRs get writes, ambiguous ones escalate and manual ones are skipped.
 */
export function planDraftActions(
  pulls: PullRequest[],
  policy: DraftPolicy,
  provenanceOf: (pull: PullRequest) => Provenance,
): DraftAction[] {
  const actions: DraftAction[] = [];
  for (const pull of pulls) {
    const provenance = provenanceOf(pull);
    if (provenance.verdict === "manual") continue;
    const escalate = (reason: string) =>
      actions.push({ kind: "escalate", pull, reason, provenance });
    const governed = provenance.verdict === "governed";
    if (!pull.draft) {
      if (!governed) escalate(AMBIGUOUS_READY);
      else if (policy.enforceDraft && policy.canWrite)
        actions.push({ kind: "restore-draft", pull, provenance });
      else
        escalate(
          policy.enforceDraft
            ? "PR was marked ready for review; restoring Draft needs a write token"
            : "PR was marked ready for review; Draft enforcement is off",
        );
    }
    if (policy.rewriteClosingKeywords && pull.body) {
      const rewritten = rewriteClosingKeywords(pull.body);
      if (rewritten !== pull.body) {
        if (!governed) escalate(AMBIGUOUS_KEYWORDS);
        else if (policy.canWrite)
          actions.push({ kind: "rewrite-keywords", pull, body: rewritten, provenance });
        else escalate("closing keywords found; rewriting needs a write token");
      }
    }
  }
  return actions;
}
