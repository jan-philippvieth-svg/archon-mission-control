// Classifies why GitHub Actions did not run a job, from the job's annotations. A job that
// matches nothing is a real result (passed or failed), never a block.
import type { Annotation } from "../github/client.ts";

export const BLOCK_REASONS = ["billing", "quota", "rate_limit", "outage"] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];

/** In match order; `example` quotes the GitHub message each pattern was written for. */
export const BLOCK_PATTERNS: ReadonlyArray<{
  reason: BlockReason;
  pattern: RegExp;
  example: string;
}> = [
  {
    reason: "billing",
    pattern: /job was not started because .*(spending limit|payments have failed|billing)/i,
    example:
      "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings",
  },
  {
    reason: "billing",
    pattern: /account is locked due to a billing issue/i,
    example: "The job was not started because your account is locked due to a billing issue.",
  },
  {
    reason: "quota",
    pattern: /(artifact|cache) storage quota/i,
    example: "Failed to CreateArtifact: Artifact storage quota has been hit.",
  },
  {
    reason: "quota",
    pattern: /usage (limit|quota) (has been )?(reached|exceeded)/i,
    example: "The usage limit has been reached for this account.",
  },
  {
    reason: "rate_limit",
    pattern: /rate limit (exceeded|reached)/i,
    example: "API rate limit exceeded for installation.",
  },
  {
    reason: "outage",
    pattern:
      /(lost communication with the server|internal server error|service unavailable|could not acquire a runner|GitHub Actions is (currently )?(experiencing|unavailable))/i,
    example: "The hosted runner: GitHub Actions 2 lost communication with the server.",
  },
];

export function classifyAnnotations(
  annotations: readonly Pick<Annotation, "message">[],
): { reason: BlockReason; detail: string } | null {
  for (const { reason, pattern } of BLOCK_PATTERNS) {
    const hit = annotations.find((a) => pattern.test(a.message));
    if (hit) return { reason, detail: hit.message };
  }
  return null;
}

/** Conclusions that mean the check did not pass, whatever the reason. */
export const NOT_PASSED: ReadonlySet<string> = new Set([
  "failure",
  "startup_failure",
  "cancelled",
  "action_required",
  "stale",
  "timed_out",
]);

export type RunnerClass = "standard" | "larger" | "self-hosted";

/** Standard GitHub-hosted runners are free on public repositories; larger runners never are. */
export function runnerClass(labels: readonly string[]): RunnerClass {
  if (labels.includes("self-hosted")) return "self-hosted";
  if (
    labels.length > 0 &&
    labels.every((l) => /^(ubuntu|windows|macos)-(latest|\d[\w.]*)(-arm)?$/.test(l))
  )
    return "standard";
  return "larger";
}
