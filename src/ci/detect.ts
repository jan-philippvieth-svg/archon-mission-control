// Classifies why GitHub Actions did not run a job, from the job's annotations. A job that
// matches nothing and never started is an unrecognised refusal (see `jobBlock`).
import type { Annotation, Job } from "../github/client.ts";

export const BLOCK_REASONS = ["billing", "quota", "rate_limit", "outage", "unrecognised"] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];

export interface Block {
  reason: BlockReason;
  detail: string;
}

/**
 * In match order; `example` quotes the GitHub message each pattern was written for. Steps can
 * print any text as an annotation, so a pattern counts on a job that ran steps only when
 * `afterStart` says GitHub itself writes that message there.
 */
export const BLOCK_PATTERNS: ReadonlyArray<{
  reason: BlockReason;
  pattern: RegExp;
  example: string;
  afterStart?: true;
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
    afterStart: true,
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
    pattern: /runner: .* lost communication with the server/i,
    example: "The hosted runner: GitHub Actions 2 lost communication with the server.",
    afterStart: true,
  },
  {
    reason: "outage",
    pattern:
      /(internal server error|service unavailable|could not acquire a runner|GitHub Actions is (currently )?(experiencing|unavailable))/i,
    example: "Could not acquire a runner for this job.",
  },
];

/** A job a runner picked up; a refused job never ran a step. */
export function ran(job: Pick<Job, "started_at" | "steps">): boolean {
  return job.started_at !== null && job.steps.length > 0;
}

/**
 * Why GitHub kept a job that did not pass from running, or null when the job's own steps failed.
 * A job without a runner ever running a step was refused, whatever its annotation says;
 * cancelled jobs (a superseded run, an operator) are refusals only when an annotation says so.
 */
export function jobBlock(
  job: Pick<Job, "name" | "conclusion" | "started_at" | "steps">,
  annotations: readonly Pick<Annotation, "message">[],
): Block | null {
  if (job.conclusion === null || !NOT_PASSED.has(job.conclusion)) return null;
  const started = ran(job);
  for (const { reason, pattern, afterStart } of BLOCK_PATTERNS) {
    if (started && !afterStart) continue;
    const hit = annotations.find((a) => pattern.test(a.message));
    if (hit) return { reason, detail: hit.message };
  }
  if (started || job.conclusion === "cancelled") return null;
  const said = annotations.map((a) => a.message).join(" / ");
  return {
    reason: "unrecognised",
    detail: `job ${job.name} never started${said ? `: ${said}` : " and GitHub gave no annotation"}`,
  };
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
