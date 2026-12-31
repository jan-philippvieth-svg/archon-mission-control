import type { Config, ResourceEstimate, TaskClass } from "../config/schema.ts";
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
      },
      [string, number]
    >(
      `SELECT started_at, completed_at, tokens_in, tokens_out, cost_usd FROM runs
       WHERE workflow = ? AND status = 'completed' AND completed_at IS NOT NULL
       ORDER BY completed_at DESC LIMIT ?`,
    )
    .all(workflow, limit)
    .reverse();
  return {
    runtimeMin: rows
      .map((r) => (Date.parse(r.completed_at) - Date.parse(r.started_at)) / 60_000)
      .filter((v) => v > 0),
    tokens: rows
      .filter((r) => r.tokens_in !== null && r.tokens_out !== null)
      .map((r) => (r.tokens_in ?? 0) + (r.tokens_out ?? 0)),
    costUsd: rows.filter((r) => r.cost_usd !== null).map((r) => r.cost_usd ?? 0),
  };
}

export function estimate(taskClass: TaskClass, history: MeasuredHistory, config: Config): Estimate {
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
  };
}
