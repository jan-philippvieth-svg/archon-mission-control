// Read-only CI efficiency advice from a workflow file and its run history. Advice never removes
// a job or a check: each kind states what it risks and how every check keeps reporting.
import type { WorkflowRun } from "../github/client.ts";
import type { DispatchInput } from "./ledger.ts";

export type AdviceKind =
  | "duplicate-trigger"
  | "missing-concurrency"
  | "docs-only-trigger"
  | "uncached-install"
  | "heavy-job-every-commit"
  | "redundant-sha-runs";

export const ADVICE_KINDS: Record<
  AdviceKind,
  { title: string; saving: string; risk: string; keepsChecks: string }
> = {
  "duplicate-trigger": {
    title: "Runs twice per pull-request commit (push on every branch plus pull_request)",
    saving: "One run per commit instead of two",
    risk: "Limiting push to the default branch stops CI on branches without a pull request; keep workflow_dispatch so such a branch can still be checked by hand.",
    keepsChecks: "Every check still runs on pull requests and on the default branch.",
  },
  "missing-concurrency": {
    title: "No concurrency group: superseded runs keep running",
    saving: "Runs of commits that were already replaced stop early",
    risk: "Group pull-request runs by pull request and give every other run its own group (for example its run id): GitHub cancels a pending run whenever a newer one queues in the same group, so a ref group on the default branch drops the CI of queued commits.",
    keepsChecks:
      "Only superseded runs of the same pull request are cancelled; the newest commit runs every check, and every default-branch commit keeps its run.",
  },
  "docs-only-trigger": {
    title: "Documentation-only changes run the full workflow",
    saving: "Heavy jobs skip for changes under docs/ or root Markdown files",
    risk: "A file under docs/ that a test reads would skip its test; list such files as code. Skip at job level so the check still reports.",
    keepsChecks:
      "Use a job-level if: on a changes job; a skipped job reports success under its own name, while a workflow-level paths filter would leave required checks waiting forever.",
  },
  "uncached-install": {
    title: "Dependencies are installed without a cache",
    saving: "Package downloads are reused between runs",
    risk: "A stale or poisoned cache can hide a dependency change; key the cache on the lockfile and keep the frozen-lockfile install.",
    keepsChecks: "Nothing is skipped; only the download is reused.",
  },
  "heavy-job-every-commit": {
    title: "A heavy job runs on every commit",
    saving: "The heavy job runs once per stack top or on demand",
    risk: "Commits below the stack top are not checked by this job on their own; Mission Control keeps them unverified until a run passes on their exact SHA.",
    keepsChecks:
      "Keep the job required before merge; run it on the stack top or by workflow_dispatch, never drop it.",
  },
  "redundant-sha-runs": {
    title: "The same commit ran this workflow more than once",
    saving: "One run per commit",
    risk: "pull_request runs test the merge result and push runs the branch head; make sure the run you keep tests what you merge.",
    keepsChecks: "One run per commit still runs every check.",
  },
};

export interface Recommendation {
  kind: AdviceKind;
  title: string;
  evidence: string;
  saving: string;
  risk: string;
  keepsChecks: string;
}

export interface WorkflowAdvice {
  repo: string;
  path: string;
  recommendations: Recommendation[];
  note: string | null;
}

const INSTALL =
  /\b(npm ci|npm install|yarn install|pnpm install|bun install|pip install|poetry install)\b/;
const HEAVY_MINUTES = 10;

type YamlMap = Record<string, unknown>;
const isMap = (v: unknown): v is YamlMap =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function triggers(on: unknown): YamlMap {
  if (typeof on === "string") return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map((t) => [String(t), null]));
  return isMap(on) ? on : {};
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function adviseWorkflow(input: {
  repo: string;
  path: string;
  yamlText: string;
  runs: readonly WorkflowRun[];
  /** Measured minutes per job name. */
  jobMinutes: Readonly<Record<string, readonly number[]>>;
}): WorkflowAdvice {
  const advice: WorkflowAdvice = {
    repo: input.repo,
    path: input.path,
    recommendations: [],
    note: null,
  };
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(input.yamlText);
  } catch (err) {
    advice.note = `could not parse: ${(err as Error).message}`;
    return advice;
  }
  if (!isMap(doc)) {
    advice.note = "could not parse: not a workflow document";
    return advice;
  }
  const add = (kind: AdviceKind, evidence: string, title = ADVICE_KINDS[kind].title) =>
    advice.recommendations.push({ kind, evidence, ...ADVICE_KINDS[kind], title });
  const on = triggers(doc.on);
  const jobs = isMap(doc.jobs) ? doc.jobs : {};
  const jobList = Object.entries(jobs).filter((e): e is [string, YamlMap] => isMap(e[1]));
  const commitTriggers = ["push", "pull_request"].filter((t) => t in on);

  const push = on.push;
  if ("pull_request" in on && "push" in on && !(isMap(push) && "branches" in push)) {
    const bySha = new Map<string, Set<string>>();
    for (const r of input.runs)
      bySha.set(r.head_sha, (bySha.get(r.head_sha) ?? new Set()).add(r.event));
    const both = [...bySha.values()].filter((e) => e.has("push") && e.has("pull_request")).length;
    add(
      "duplicate-trigger",
      `on: push has no branches filter and pull_request is set; ${both} commit(s) in the history ran from both events`,
      both === 0
        ? "Can run twice per pull-request commit (no duplicate in the history yet)"
        : undefined,
    );
  }

  if (!("concurrency" in doc) && !jobList.some(([, j]) => "concurrency" in j))
    add("missing-concurrency", "neither the workflow nor any job sets concurrency");

  const pathFiltered = commitTriggers.some((t) => {
    const cfg = on[t];
    return isMap(cfg) && ("paths" in cfg || "paths-ignore" in cfg);
  });
  const gatedOnChanges = jobList.some(
    ([, j]) => typeof j.if === "string" && /needs\.[\w-]+\.outputs\./.test(j.if),
  );
  if (commitTriggers.length > 0 && !pathFiltered && !gatedOnChanges)
    add(
      "docs-only-trigger",
      `${commitTriggers.join(" and ")} run every job whatever files changed`,
    );

  const uncached = jobList
    .filter(([, j]) => {
      const steps = Array.isArray(j.steps) ? j.steps.filter(isMap) : [];
      const installs = steps.some((s) => typeof s.run === "string" && INSTALL.test(s.run));
      const cached = steps.some(
        (s) =>
          typeof s.uses === "string" &&
          (s.uses.startsWith("actions/cache") ||
            (/\/setup-[\w-]+@/.test(s.uses) && isMap(s.with) && "cache" in s.with)),
      );
      return installs && !cached;
    })
    .map(([name]) => name);
  if (uncached.length > 0)
    add("uncached-install", `jobs installing without a cache: ${uncached.join(", ")}`);

  if (commitTriggers.length > 0) {
    const heavy = Object.entries(input.jobMinutes)
      .filter(([, minutes]) => minutes.length > 0 && median(minutes) >= HEAVY_MINUTES)
      .map(([name, minutes]) => `${name} (median ${median(minutes).toFixed(1)} min)`);
    if (heavy.length > 0)
      add(
        "heavy-job-every-commit",
        `${heavy.join(", ")} on ${commitTriggers.join(" and ")}; measured from job timestamps`,
      );
  }

  const runsPerSha = new Map<string, number>();
  for (const r of input.runs) runsPerSha.set(r.head_sha, (runsPerSha.get(r.head_sha) ?? 0) + 1);
  const repeated = [...runsPerSha.entries()].filter(([, n]) => n > 1);
  if (repeated.length > 0)
    add(
      "redundant-sha-runs",
      `${repeated.length} commit(s) ran more than once, e.g. ${repeated[0]?.[0].slice(0, 7)} (${repeated[0]?.[1]} runs); re-run attempts are not counted`,
    );
  return advice;
}

/** The `workflow_dispatch` inputs a workflow declares, or null when it declares none. */
export function dispatchInputs(yamlText: string): Record<string, DispatchInput> | null {
  let doc: unknown;
  try {
    doc = Bun.YAML.parse(yamlText);
  } catch {
    return null;
  }
  const dispatch = isMap(doc) ? triggers(doc.on).workflow_dispatch : null;
  if (!isMap(dispatch) || !isMap(dispatch.inputs)) return null;
  const inputs: Record<string, DispatchInput> = {};
  for (const [name, spec] of Object.entries(dispatch.inputs)) {
    if (!isMap(spec)) continue;
    inputs[name] = {
      ...(typeof spec.description === "string" ? { description: spec.description } : {}),
      ...(spec.default !== undefined ? { default: String(spec.default) } : {}),
      ...(typeof spec.required === "boolean" ? { required: spec.required } : {}),
    };
  }
  return inputs;
}
