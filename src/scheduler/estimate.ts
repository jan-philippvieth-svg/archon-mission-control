import type { RunnerClass } from "../ci/detect.ts";
import {
  type Config,
  type ResourceEstimate,
  type TaskClass,
  taskClasses,
} from "../config/schema.ts";
import type { Db } from "../store/db.ts";

export interface Figure {
  value: number;
  basis: string;
}

export interface Estimate {
  taskClass: TaskClass;
  cpuCores: Figure;
  memMiB: Figure;
  diskMiB: Figure;
  runtimeMin: Figure;
  tokens: Figure;
  costUsd: Figure | null;
  /** Null when the class configures no PID figure; admission then checks no PID demand. */
  pids: Figure | null;
  /** GitHub Actions minutes; null when the project has no repository. */
  ciMinutes: Figure | null;
  /** The repository ran jobs on larger runners, which GitHub bills outside the included minutes. */
  ciLargerRunners: boolean;
  /** Tokens measured on runs of items of each class; a class without such runs is absent. */
  classTokens: Partial<Record<TaskClass, Figure>>;
}

const ALPHA = 0.3;

function ewma(values: number[]): number {
  let acc = values[0] ?? 0;
  for (const v of values.slice(1)) acc = ALPHA * v + (1 - ALPHA) * acc;
  return acc;
}

export interface MeasuredHistory {
  runtimeMin: number[];
  tokens: number[];
  costUsd: number[];
  /** `tokens` split by the class of the item each run worked on; runs without an item count in none. */
  classTokens: Record<TaskClass, number[]>;
}

/** Completed runs of a workflow, oldest first; Archon reports duration and usage but not per-run CPU or memory. */
export function measuredHistory(db: Db, workflow: string, limit = 20): MeasuredHistory {
  const rows = db
    .query<
      {
        started_at: string;
        completed_at: string;
        tokens_in: number | null;
        tokens_out: number | null;
        cost_usd: number | null;
        task_class: string | null;
      },
      [string, number]
    >(
      `SELECT r.started_at, r.completed_at, r.tokens_in, r.tokens_out, r.cost_usd, w.task_class
       FROM runs r LEFT JOIN work_items w ON w.id = r.item_id
       WHERE r.workflow = ? AND r.status = 'completed' AND r.completed_at IS NOT NULL
       ORDER BY r.completed_at DESC LIMIT ?`,
    )
    .all(workflow, limit)
    .reverse();
  const tokenRows = rows.filter((r) => r.tokens_in !== null && r.tokens_out !== null);
  const total = (r: (typeof rows)[number]) => (r.tokens_in ?? 0) + (r.tokens_out ?? 0);
  const ofClass = (c: TaskClass) => tokenRows.filter((r) => r.task_class === c).map(total);
  return {
    runtimeMin: rows
      .map((r) => (Date.parse(r.completed_at) - Date.parse(r.started_at)) / 60_000)
      .filter((v) => v > 0),
    tokens: tokenRows.map(total),
    costUsd: rows.filter((r) => r.cost_usd !== null).map((r) => r.cost_usd ?? 0),
    classTokens: { light: ofClass("light"), medium: ofClass("medium"), heavy: ofClass("heavy") },
  };
}

export interface CiHistory {
  minutesPerCommit: number;
  commits: number;
  largerRunners: boolean;
}

export const CI_HISTORY_DAYS = 30;

/**
 * Billable Actions minutes per tested commit of a repository over the last CI_HISTORY_DAYS days,
 * and whether any job ran on a larger runner. Job timings carry no item or branch, so this is a
 * repository figure, not a per-class one.
 */
export function measuredCiMinutes(db: Db, repo: string, now: number): CiHistory | null {
  const since = new Date(now - CI_HISTORY_DAYS * 86_400_000).toISOString();
  const r = db
    .query<
      { minutes: number | null; commits: number; larger: number | null },
      [RunnerClass, string, string]
    >(
      `SELECT SUM(billable_minutes) AS minutes, COUNT(DISTINCT head_sha) AS commits,
         MAX(runner_class = ?) AS larger
       FROM ci_job_timings WHERE repo = ? AND started_at >= ?`,
    )
    .get("larger", repo, since);
  if (!r || r.commits === 0) return null;
  return {
    minutesPerCommit: (r.minutes ?? 0) / r.commits,
    commits: r.commits,
    largerRunners: r.larger === 1,
  };
}

export function estimate(
  taskClass: TaskClass,
  history: MeasuredHistory,
  config: Config,
  ci: { repo: boolean; history: CiHistory | null } = { repo: false, history: null },
): Estimate {
  const base: ResourceEstimate = config.resources.classes[taskClass];
  const cfg = (value: number): Figure => ({ value, basis: `estimate (config, ${taskClass})` });
  const refined = (values: number[], fallback: number): Figure =>
    values.length > 0
      ? {
          value: Math.round(ewma(values) * 100) / 100,
          basis: `measured (${values.length} run${values.length === 1 ? "" : "s"})`,
        }
      : cfg(fallback);
  return {
    taskClass,
    cpuCores: cfg(base.cpuCores),
    memMiB: cfg(base.memMiB),
    diskMiB: cfg(base.diskMiB),
    runtimeMin: refined(history.runtimeMin, base.runtimeMin),
    tokens: refined(history.tokens, base.tokens),
    costUsd: history.costUsd.length > 0 ? refined(history.costUsd, 0) : null,
    pids: base.pids === undefined ? null : cfg(base.pids),
    ciMinutes: !ci.repo
      ? null
      : ci.history
        ? {
            value: Math.round(ci.history.minutesPerCommit * 10) / 10,
            basis: `measured per commit (${ci.history.commits} commit${ci.history.commits === 1 ? "" : "s"}, last ${CI_HISTORY_DAYS} days)`,
          }
        : cfg(config.quota.ciMinutesPerItem[taskClass]),
    ciLargerRunners: ci.history?.largerRunners ?? false,
    classTokens: Object.fromEntries(
      taskClasses.flatMap((c) => {
        const values = history.classTokens[c];
        return values.length > 0 ? [[c, refined(values, 0)]] : [];
      }),
    ),
  };
}
