// What a run needs after its owner may have died, decided from Archon's facts alone. Pure: the
// orchestrator, the dashboard and the read API all classify through these functions.
import type { ArchonRun, AttentionItem } from "../archon/types.ts";
import { TERMINAL_STATUSES } from "../archon/types.ts";

/**
 * `waiting` runs (paused, an attention item, an approval) are never recovered automatically;
 * `silent-but-alive` only warns; `unknown` means Archon did not observe the owner, so nothing acts;
 * `ended` runs are finished and take the resume check instead.
 */
export const RUN_CLASSES = [
  "active",
  "waiting",
  "silent-but-alive",
  "orphaned",
  "unknown",
  "ended",
] as const;
export type RunClass = (typeof RUN_CLASSES)[number];

export interface Classification {
  class: RunClass;
  evidence: string[];
  /** Minutes since Archon last reported activity; null for ended runs or without a report. */
  idleMinutes: number | null;
}

export type ClassifiedRun = Pick<
  ArchonRun,
  "id" | "status" | "owner_observation" | "last_activity_at"
>;

/** `attention` is null when Archon's attention list could not be read. */
export function classifyRun(
  run: ClassifiedRun,
  attention: readonly Pick<AttentionItem, "runId" | "kind" | "node">[] | null,
  now: number,
  staleRunAfterMinutes: number,
): Classification {
  const evidence = [`status ${run.status}`];
  const as = (c: RunClass, idleMinutes: number | null = null) => ({
    class: c,
    evidence,
    idleMinutes,
  });
  if (TERMINAL_STATUSES.has(run.status)) return as("ended");
  const waits = attention?.filter((a) => a.runId === run.id) ?? [];
  for (const a of waits) evidence.push(`attention item ${a.kind}${a.node ? ` at ${a.node}` : ""}`);
  if (run.status === "paused" || waits.length > 0) return as("waiting");
  if (attention === null) {
    evidence.push("Archon's attention list could not be read, so a wait cannot be ruled out");
    return as("unknown");
  }
  const owner = run.owner_observation ?? null;
  evidence.push(`owner ${owner ?? "not reported"}`);
  const idle = run.last_activity_at
    ? Math.floor((now - Date.parse(run.last_activity_at)) / 60_000)
    : null;
  evidence.push(
    idle === null
      ? "no activity reported yet"
      : `last activity ${run.last_activity_at} (${idle} min ago; staleRunAfterMinutes ${staleRunAfterMinutes})`,
  );
  if (owner === "unreachable") return as("orphaned", idle);
  if (owner !== "reachable") return as("unknown", idle);
  return as(idle !== null && idle > staleRunAfterMinutes ? "silent-but-alive" : "active", idle);
}

/** The recovery log records every resume, abandon, cancel and adopt, and the operator's Recover. */
export const RECOVERY_ACTIONS = ["recover", "abandon", "cancel", "resume", "adopt"] as const;
export type RecoveryAction = (typeof RECOVERY_ACTIONS)[number];
export const RECOVERY_OUTCOMES = ["ok", "refused", "failed"] as const;
export type RecoveryOutcome = (typeof RECOVERY_OUTCOMES)[number];

export const RESUME_VERDICTS = ["resumable", "adopt", "manual"] as const;
export type ResumeVerdict = (typeof RESUME_VERDICTS)[number];

export interface ResumeFacts {
  status: ArchonRun["status"];
  /** `unreadable` when Mission Control cannot look: no mount, or a path outside it. */
  worktree: "present" | "absent" | "unreadable";
  /** Whether the run's branch exists in its repository; null when it could not be checked. */
  branch: { name: string; present: boolean } | null;
  /** Node states from Archon's run detail; null when Archon did not answer. */
  nodes: { node_id: string; state: string }[] | null;
}

export interface ResumeCheck {
  verdict: ResumeVerdict;
  reasons: string[];
}

/**
 * The continuation an orphaned or ended run allows. Archon resumes only failed runs and skips
 * their completed nodes; abandoning removes the worktree but keeps the branch, and a new run with
 * `adopt_run_id` continues on that branch. Nothing here uses `--force`.
 */
export function resumeCheck(f: ResumeFacts): ResumeCheck {
  const reasons: string[] = [`status ${f.status}`, `worktree ${f.worktree}`];
  reasons.push(
    f.branch
      ? `branch ${f.branch.name} ${f.branch.present ? "present" : "missing"}`
      : "branch unknown",
  );
  const branchPresent = f.branch?.present === true;
  if (f.status === "failed" && f.worktree === "present" && branchPresent) {
    if (f.nodes === null)
      return { verdict: "manual", reasons: [...reasons, "node states unavailable from Archon"] };
    const done = f.nodes.filter((n) => n.state === "completed").map((n) => n.node_id);
    reasons.push(
      done.length
        ? `resume skips the completed nodes ${done.join(", ")}`
        : "no node completed; resume starts from the first node",
    );
    return { verdict: "resumable", reasons };
  }
  if (branchPresent) {
    reasons.push(
      f.status === "running"
        ? "Archon resumes only failed runs: back up, abandon (it removes the worktree, keeps the branch), then a new run adopts the branch"
        : "a new run adopts the branch",
    );
    return { verdict: "adopt", reasons };
  }
  reasons.push(
    f.worktree === "unreadable"
      ? "Mission Control cannot read the checkout; inspect it on the Archon host"
      : "neither a resume nor an adopt is possible from what is known",
  );
  return { verdict: "manual", reasons };
}

/**
 * An adopt is the next launch of the item the run belongs to: after the abandon of a running run
 * releases it, or after a requeue from the decision an ended run's item waits on. Without such an
 * item nothing would adopt the run, so the verdict is `manual`.
 */
export function withAdopter(
  check: ResumeCheck,
  run: Pick<ArchonRun, "id" | "status">,
  item: { id: string; state: string; currentRunId: string | null } | null,
): ResumeCheck {
  if (check.verdict !== "adopt") return check;
  const adopts =
    item?.currentRunId === run.id && (run.status === "running" || item.state === "needs_decision");
  if (adopts) return check;
  return {
    verdict: "manual",
    reasons: [
      ...check.reasons,
      item
        ? `item ${item.id} does not wait on this run, so no launch would adopt it`
        : "the run belongs to no Mission Control item, so no launch would adopt it; adopt it in Archon",
    ],
  };
}

/** Archon's answer when a resume or respond finds the run already continuing elsewhere. */
export function isContinuationInFlight(error: string): boolean {
  return /already continuing in another process/i.test(error);
}
