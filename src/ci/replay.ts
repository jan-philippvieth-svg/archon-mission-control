// After a block ends: is GitHub Actions running jobs again (probe), and which runs should the
// operator start, in what order (plan). Both are pure. Mission Control never starts, re-runs or
// cancels a run; the plan holds commands for the operator to run.
import type { PullRequest } from "../github/client.ts";
import type { BlockReason, RunnerClass } from "./detect.ts";
import { type DispatchInput, IMPORTED_WORKFLOW_PATH, type LedgerEntry } from "./ledger.ts";

/** What Mission Control saw of one run's jobs. */
export interface RunObservation {
  runId: number;
  createdAt: string;
  url: string;
  /** Some job started. */
  started: boolean;
  blocked: BlockReason | null;
}

export type ProbeState = "available" | "blocked" | "unknown";

export interface Probe {
  repo: string;
  state: ProbeState;
  evidence: string[];
}

export function probe(input: {
  repo: string;
  unverified: readonly Pick<LedgerEntry, "reason" | "firstBlockedAt">[];
  observed: readonly RunObservation[];
  /** Null when GitHub's API answered; otherwise why it did not. */
  githubError: string | null;
  /** The start of the current billing period, when known. */
  periodStart: string | null;
}): Probe {
  const { repo } = input;
  if (input.githubError)
    return { repo, state: "unknown", evidence: [`GitHub does not answer: ${input.githubError}`] };
  const earliest = input.unverified.map((e) => e.firstBlockedAt).sort()[0];
  if (!earliest) return { repo, state: "available", evidence: ["nothing is blocked"] };
  const later = input.observed
    .filter((o) => o.createdAt > earliest)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const ran = later.find((o) => o.started && !o.blocked);
  if (ran)
    return {
      repo,
      state: "available",
      evidence: [`run ${ran.runId} (created ${utc(ran.createdAt)}) started its jobs: ${ran.url}`],
    };
  const refused = later.find((o) => o.blocked);
  if (refused)
    return {
      repo,
      state: "blocked",
      evidence: [
        `run ${refused.runId} (created ${utc(refused.createdAt)}) was refused for ${refused.blocked} after the first block`,
      ],
    };
  const spending = input.unverified.some((e) => e.reason === "billing" || e.reason === "quota");
  if (spending && input.periodStart && input.periodStart > earliest)
    return {
      repo,
      state: "unknown",
      evidence: [
        `the billing period reset on ${input.periodStart.slice(0, 10)}, after the first block; no run has started since`,
      ],
    };
  return {
    repo,
    state: "blocked",
    evidence: [`no run has started in this repository since the first block (${utc(earliest)})`],
  };
}

function utc(iso: string): string {
  return `${iso.replace("T", " ").slice(0, 19)} UTC`;
}

export interface ReplayStep {
  order: number;
  entryId: string;
  repo: string;
  prNumber: number | null;
  branch: string | null;
  sha: string;
  workflowName: string;
  workflowPath: string;
  pendingJobs: string[];
  event: string;
  inputs: Record<string, DispatchInput> | null;
  costly: boolean;
  manual: boolean;
  confirmedBy: string | null;
  why: string;
  /** Withheld until an operator confirms a costly or manual step. */
  command: string | null;
  link: string;
}

export interface ReplayPlan {
  repo: string;
  probe: Probe;
  advice: string;
  steps: ReplayStep[];
  skipped: Array<{ entryId: string; sha: string; workflowPath: string; why: string }>;
}

type Pull = Pick<PullRequest, "number" | "head" | "base">;

/**
 * Replay positions of pull requests: a pull is stacked on the pull whose head branch is its
 * base. Per stack, its tops (pulls nothing is stacked on) come first, deepest first, then the
 * rest from the bottom up. `top` marks the top of a stack of two or more.
 */
function stackOrder(pulls: readonly Pull[]): Map<number, { position: number; top: boolean }> {
  const byHead = new Map(pulls.map((p) => [p.head.ref, p]));
  const parents = new Set<number>();
  const placed = pulls.map((p) => {
    const seen = new Set([p.number]);
    let root = p;
    let depth = 0;
    for (
      let up = byHead.get(p.base.ref);
      up && !seen.has(up.number);
      up = byHead.get(up.base.ref)
    ) {
      if (depth === 0) parents.add(up.number);
      seen.add(up.number);
      root = up;
      depth++;
    }
    return { pull: p, root: root.number, depth };
  });
  const ranked = placed
    .map((x) => {
      const top = !parents.has(x.pull.number) && x.depth > 0;
      const group = parents.has(x.pull.number) ? 1 : 0;
      return { ...x, top, group, rank: group === 0 ? -x.depth : x.depth };
    })
    .sort((a, b) => a.root - b.root || a.group - b.group || a.rank - b.rank);
  return new Map(ranked.map((x, i) => [x.pull.number, { position: i, top: x.top }]));
}

/** An imported entry names no workflow file, so its pull request is where its checks show. */
function replayLink(githubWebUrl: string, e: LedgerEntry): string {
  const repo = `${githubWebUrl.replace(/\/$/, "")}/${e.repo}`;
  return e.workflowPath === IMPORTED_WORKFLOW_PATH && e.prNumber !== null
    ? `${repo}/pull/${e.prNumber}`
    : `${repo}/actions/workflows/${e.workflowPath.split("/").pop()}`;
}

export function planReplay(input: {
  repo: string;
  probe: Probe;
  /** Every ledger entry of the repository. */
  entries: readonly LedgerEntry[];
  pulls: readonly Pull[];
  /** Null when the repository's visibility could not be read. */
  isPublic: boolean | null;
  /** Runner classes measured per workflow path. */
  runners: Readonly<Record<string, readonly RunnerClass[]>>;
  githubWebUrl: string;
}): ReplayPlan {
  const verified = new Set(
    input.entries
      .filter((e) => e.status === "verified")
      .map((e) => `${e.headSha}:${e.workflowPath}`),
  );
  const skipped: ReplayPlan["skipped"] = [];
  const seen = new Set<string>();
  const pending: LedgerEntry[] = [];
  for (const e of input.entries) {
    const key = `${e.headSha}:${e.workflowPath}`;
    const skip = (why: string) =>
      skipped.push({ entryId: e.id, sha: e.headSha, workflowPath: e.workflowPath, why });
    if (e.status === "superseded") skip("not the head of an open pull request any more");
    else if (e.status === "failed") skip("a run on this SHA ran and failed; fix the code first");
    else if (e.status === "verified") continue;
    else if (verified.has(key)) skip("already verified on this SHA");
    else if (seen.has(key)) skip("identical SHA and workflow as an earlier step");
    else {
      seen.add(key);
      pending.push(e);
    }
  }

  const position = stackOrder(input.pulls);
  const orderOf = (e: LedgerEntry) =>
    (e.prNumber === null ? undefined : position.get(e.prNumber))?.position ??
    Number.MAX_SAFE_INTEGER;
  pending.sort(
    (a, b) => orderOf(a) - orderOf(b) || a.firstBlockedAt.localeCompare(b.firstBlockedAt),
  );

  const steps = pending.map((e, i): ReplayStep => {
    const runners = input.runners[e.workflowPath] ?? [];
    const allSelfHosted = runners.length > 0 && runners.every((r) => r === "self-hosted");
    const imported = e.workflowPath === IMPORTED_WORKFLOW_PATH;
    const costly =
      !imported && (runners.includes("larger") || (input.isPublic !== true && !allSelfHosted));
    const manual = e.event === "workflow_dispatch";
    const stackTop = e.prNumber !== null && position.get(e.prNumber)?.top === true;
    const blockedRun = e.blockedRunId === null ? null : String(e.blockedRunId);
    return {
      order: i + 1,
      entryId: e.id,
      repo: e.repo,
      prNumber: e.prNumber,
      branch: e.branch,
      sha: e.headSha,
      workflowName: e.workflowName,
      workflowPath: e.workflowPath,
      pendingJobs: e.pendingJobs,
      event: e.event,
      inputs: e.dispatchInputs,
      costly,
      manual,
      confirmedBy: e.confirmedBy,
      why: [
        `${e.reason} since ${e.firstBlockedAt.slice(0, 16).replace("T", " ")}`,
        stackTop ? "top of its stack" : null,
        imported
          ? "imported from a pending-CI file: no run to re-run; check the pull request"
          : costly
            ? "uses billed minutes"
            : "free (standard runners on a public repository)",
        manual ? "manually dispatched workflow" : null,
      ]
        .filter(Boolean)
        .join("; "),
      command:
        blockedRun && (!(costly || manual) || e.confirmedAt)
          ? `gh run rerun ${blockedRun} --failed --repo ${e.repo}`
          : null,
      link: e.blockedRunUrl ?? replayLink(input.githubWebUrl, e),
    };
  });

  const advice =
    steps.length === 0
      ? "nothing to replay"
      : input.probe.state === "available"
        ? "GitHub runs jobs again: run the steps in order"
        : input.probe.state === "blocked"
          ? "GitHub still refuses jobs: wait, fix the cause, then run step 1 alone first"
          : "unclear whether GitHub runs jobs again: run step 1 alone first and watch it";
  return { repo: input.repo, probe: input.probe, advice, steps, skipped };
}
