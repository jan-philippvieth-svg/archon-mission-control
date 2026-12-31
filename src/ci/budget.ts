// Billing periods, measured Actions minutes per workflow, forecasts and alert thresholds. Every
// figure here is either reported by GitHub or measured from job timestamps, and labelled so.
import type { BillingUsageItem, Job } from "../github/client.ts";
import type { Db } from "../store/db.ts";
import { type RunnerClass, runnerClass } from "./detect.ts";

const DAY_MS = 86_400_000;

export interface BillingPeriod {
  start: string;
  /** The next reset. */
  end: string;
  elapsedDays: number;
  totalDays: number;
}

/** The period (UTC) that started on the most recent `resetDay` of a month. */
export function billingPeriod(now: number, resetDay: number): BillingPeriod {
  const d = new Date(now);
  let start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), resetDay);
  if (start > now) start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, resetDay);
  const s = new Date(start);
  const end = Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, resetDay);
  return {
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    elapsedDays: (now - start) / DAY_MS,
    totalDays: Math.round((end - start) / DAY_MS),
  };
}

/**
 * GitHub bills each job in whole minutes, rounded up. Standard GitHub-hosted runners on public
 * repositories and self-hosted runners cost nothing; no per-OS multiplier is applied.
 */
export function billableMinutes(
  job: Pick<Job, "started_at" | "completed_at" | "labels">,
  isPublic: boolean,
): { runner: RunnerClass; measuredMinutes: number; billable: number } {
  const runner = runnerClass(job.labels);
  const measuredMinutes =
    job.started_at && job.completed_at
      ? Math.max(0, (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 60_000)
      : 0;
  const free = runner === "self-hosted" || (runner === "standard" && isPublic);
  return { runner, measuredMinutes, billable: free ? 0 : Math.ceil(measuredMinutes) };
}

export const FORECAST_FORMULA = "billable minutes so far ÷ elapsed days × days in the period";

export interface WorkflowConsumption {
  workflowPath: string;
  workflowName: string;
  runs: number;
  jobs: number;
  measuredMinutes: number;
  billableMinutes: number;
  runnerClasses: RunnerClass[];
  /** Null when the period is under a day old. */
  forecastBillable: number | null;
}

export function workflowConsumption(
  db: Db,
  repo: string,
  period: BillingPeriod,
): WorkflowConsumption[] {
  const rows = db
    .query<
      {
        workflow_path: string;
        workflow_name: string;
        runs: number;
        jobs: number;
        measured: number | null;
        billable: number;
        runners: string;
      },
      [string, string, string]
    >(
      `SELECT workflow_path, MAX(workflow_name) AS workflow_name, COUNT(DISTINCT run_id) AS runs,
         COUNT(*) AS jobs, SUM((julianday(completed_at) - julianday(started_at)) * 1440) AS measured,
         SUM(billable_minutes) AS billable, GROUP_CONCAT(DISTINCT runner_class) AS runners
       FROM ci_job_timings WHERE repo = ? AND started_at >= ? AND started_at < ?
       GROUP BY workflow_path ORDER BY billable DESC, workflow_path`,
    )
    .all(repo, period.start, period.end);
  return rows.map((r) => ({
    workflowPath: r.workflow_path,
    workflowName: r.workflow_name,
    runs: r.runs,
    jobs: r.jobs,
    measuredMinutes: Math.round((r.measured ?? 0) * 10) / 10,
    billableMinutes: r.billable,
    runnerClasses: r.runners.split(",") as RunnerClass[],
    forecastBillable: forecast(r.billable, period),
  }));
}

export function forecast(soFar: number, period: BillingPeriod): number | null {
  if (period.elapsedDays < 1) return null;
  return Math.round((soFar / period.elapsedDays) * period.totalDays);
}

export interface ActionsUsage {
  minutes: number;
  grossUsd: number;
  discountUsd: number;
  netUsd: number;
}

/** Sums GitHub-reported Actions minutes and amounts; other products are ignored. */
export function actionsUsage(items: readonly BillingUsageItem[]): ActionsUsage {
  const usage: ActionsUsage = { minutes: 0, grossUsd: 0, discountUsd: 0, netUsd: 0 };
  for (const i of items) {
    if (i.product.toLowerCase() !== "actions") continue;
    if (i.unitType.toLowerCase() === "minutes") usage.minutes += i.quantity;
    usage.grossUsd += i.grossAmount;
    usage.discountUsd += i.discountAmount;
    usage.netUsd += i.netAmount;
  }
  return usage;
}

/** Account figures for the billing period; null where GitHub's report does not cover it. */
export interface PeriodFigures {
  reportedMinutes: number | null;
  reportedNetUsd: number | null;
  /** GitHub-reported minutes extrapolated to the reset. */
  forecastMinutes: number | null;
}

/** GitHub reports usage per calendar month, which is the billing period only from the 1st. */
export function isCalendarMonth(period: BillingPeriod): boolean {
  return new Date(period.start).getUTCDate() === 1;
}

/** GitHub's figures measure the billing period when it is a calendar month they were read in. */
export function periodFigures(
  usage: ActionsUsage | null,
  fetchedAt: string | null,
  period: BillingPeriod,
): PeriodFigures {
  if (!usage || !fetchedAt || fetchedAt < period.start || !isCalendarMonth(period))
    return { reportedMinutes: null, reportedNetUsd: null, forecastMinutes: null };
  return {
    reportedMinutes: usage.minutes,
    reportedNetUsd: usage.netUsd,
    forecastMinutes: forecast(usage.minutes, period),
  };
}

export interface AccountLimits {
  includedMinutes?: number;
  budgetUsd?: number;
}

export type CrossingKind = "used-minutes" | "used-usd" | "forecast-minutes";

export interface Crossing {
  kind: CrossingKind;
  percent: number;
  value: number;
  limit: number;
}

/** Per kind, the highest alert percentage the value reached. */
export function thresholdCrossings(
  values: PeriodFigures,
  limits: AccountLimits,
  alertPercent: readonly number[],
): Crossing[] {
  const checks: Array<[CrossingKind, number | null, number | undefined]> = [
    ["used-minutes", values.reportedMinutes, limits.includedMinutes],
    ["used-usd", values.reportedNetUsd, limits.budgetUsd],
    ["forecast-minutes", values.forecastMinutes, limits.includedMinutes],
  ];
  const crossings: Crossing[] = [];
  for (const [kind, value, limit] of checks) {
    if (value === null || limit === undefined || limit <= 0) continue;
    const reached = [...alertPercent].sort((a, b) => b - a).find((p) => value >= (limit * p) / 100);
    if (reached !== undefined) crossings.push({ kind, percent: reached, value, limit });
  }
  return crossings;
}
