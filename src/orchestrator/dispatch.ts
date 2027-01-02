// What the dispatcher reads from Archon's gates and failed runs, and the text it writes for the
// operator. Everything here is pure; the orchestrator acts on it.
import type { AttentionItem } from "../archon/types.ts";
import { GITHUB_RATE_LIMIT_WORDING } from "../github/client.ts";
import type { CompletionReport } from "./reports.ts";

/** The one answer Mission Control gives on its own: finish with the pull request still Draft. */
export const DRAFT_EXIT_FINISH = "finish";
/** The option that would take the pull request out of Draft; Mission Control never sends it. */
const DRAFT_EXIT_READY = "ready";

/** The ids of the answers a gate offers, in Archon's order. */
export function optionIds(a: AttentionItem): string[] {
  return (a.options ?? []).map((o) => o.id);
}

/**
 * The gate that asks whether to take a pull request out of Draft offers both these answers among
 * its options, in any order. Without an occurrence an answer cannot be addressed.
 */
export function isDraftExitGate(a: AttentionItem): a is AttentionItem & { occurrence: string } {
  const ids = optionIds(a);
  return (
    a.occurrence !== undefined && ids.includes(DRAFT_EXIT_FINISH) && ids.includes(DRAFT_EXIT_READY)
  );
}

/** GitHub's rate-limit wording; an AI provider's own rate limit reads differently and stays a failure. */
export function isRateLimitFailure(error: string | null): boolean {
  return error !== null && GITHUB_RATE_LIMIT_WORDING.test(error);
}

/**
 * GitHub refuses a push that adds or changes `.github/workflows/*` with a token lacking the
 * `workflow` scope: "refusing to allow … to create or update workflow … without `workflow` scope".
 */
export function isWorkflowScopeFailure(error: string | null): boolean {
  return error !== null && /without [`'"]?workflow[`'"]? scope/i.test(error);
}

export function workflowScopeRecovery(run: {
  id: string;
  workingPath: string | null;
  branch: string | null;
}): string {
  const path = run.workingPath ?? "the run's worktree (see the Archon run)";
  const branch = run.branch ?? "<branch>";
  return [
    "GitHub refused the push: the branch adds or changes files under .github/workflows/ and the credential Archon pushes with lacks the `workflow` scope. Mission Control does not retry this, never resumes it on its own and never pushes with other credentials. Recovery, by an operator:",
    `1. In ${path}, check that the change under .github/workflows/ is intended (git -C ${path} log -p -- .github/workflows). If it is not, remove it from the branch there and go to step 4.`,
    "2. For a public repository, run its private-marker check on the branch before anything is pushed.",
    `3. Push the branch with your own credential that has the \`workflow\` scope: git -C ${path} push origin HEAD:${branch}`,
    `4. Resume run ${run.id} (Decisions → Resume, or in Archon); it continues at the publish step. The pull request stays Draft.`,
  ].join("\n");
}

/** A comment for a status issue. It names no Archon address: those are internal hosts. */
export function statusReportBody(r: CompletionReport): string {
  return [
    `Mission Control completion report for ${r.itemId}: ${r.outcome}`,
    "",
    `- Item: ${r.itemTitle}`,
    `- Workflow: ${r.workflow}, run ${r.runId}`,
    `- Runtime: ${r.runtimeMinutes === null ? "unknown" : `${Math.round(r.runtimeMinutes)} min`}`,
    ...(r.failingNode ? [`- Failing node: ${r.failingNode}`] : []),
    `- Attempts: ${r.attempts}`,
  ].join("\n");
}
