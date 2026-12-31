import type { PullRequest } from "./client.ts";

const CLOSING = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(:?)(\s+)((?:[\w.-]+\/[\w.-]+)?#\d+)/gi;

/** Rewrites GitHub closing keywords (`Fixes #12`) to `Refs #12` so merging never closes issues implicitly. */
export function rewriteClosingKeywords(body: string): string {
  return body.replace(
    CLOSING,
    (_m, _kw, _colon, space: string, ref: string) => `Refs${space}${ref}`,
  );
}

export type DraftAction =
  | { kind: "restore-draft"; pull: PullRequest }
  | { kind: "rewrite-keywords"; pull: PullRequest; body: string }
  | { kind: "escalate"; pull: PullRequest; reason: string };

export interface DraftPolicy {
  governedBranchPrefix: string;
  enforceDraft: boolean;
  rewriteClosingKeywords: boolean;
  canWrite: boolean;
}

/** Decides what the Draft rules require for each governed open PR; nothing here touches GitHub. */
export function planDraftActions(pulls: PullRequest[], policy: DraftPolicy): DraftAction[] {
  const actions: DraftAction[] = [];
  for (const pull of pulls) {
    if (!pull.head.ref.startsWith(policy.governedBranchPrefix)) continue;
    if (!pull.draft) {
      if (policy.enforceDraft && policy.canWrite) actions.push({ kind: "restore-draft", pull });
      else
        actions.push({
          kind: "escalate",
          pull,
          reason: policy.enforceDraft
            ? "PR was marked ready for review; restoring Draft needs a write token"
            : "PR was marked ready for review; Draft enforcement is off",
        });
    }
    if (policy.rewriteClosingKeywords && pull.body) {
      const rewritten = rewriteClosingKeywords(pull.body);
      if (rewritten !== pull.body) {
        if (policy.canWrite) actions.push({ kind: "rewrite-keywords", pull, body: rewritten });
        else
          actions.push({
            kind: "escalate",
            pull,
            reason: "closing keywords found; rewriting needs a write token",
          });
      }
    }
  }
  return actions;
}
