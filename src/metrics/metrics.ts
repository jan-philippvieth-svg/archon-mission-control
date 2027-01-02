// Metrics derived only from recorded events. Each carries its formula and sample size;
// with no samples the value is null and the UI shows "no data", never zero.
import type { Config } from "../config/schema.ts";
import type { Db } from "../store/db.ts";

export interface Metric {
  id: string;
  label: string;
  value: number | null;
  unit: string;
  n: number;
  formula: string;
}

const count = (db: Db, sql: string, args: string[]): number =>
  db.query<{ n: number }, string[]>(sql).get(...args)?.n ?? 0;

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

const round = (v: number | null, digits = 2) =>
  v === null ? null : Math.round(v * 10 ** digits) / 10 ** digits;

/**
 * Restricts every query to the given projects, so a user limited to some realms never sees
 * figures from others; `null` means every project. Each query binds `since` and then the scope.
 */
function projectScope(sinceIso: string, projectIds: string[] | null) {
  return {
    args: projectIds ? [sinceIso, JSON.stringify(projectIds)] : [sinceIso],
    on: (column: string) =>
      projectIds ? ` AND ${column} IN (SELECT value FROM json_each(?))` : "",
  };
}

const INTENT_PROJECT = "(SELECT project_id FROM work_items WHERE id = action_intents.item_id)";

export function computeMetrics(
  db: Db,
  sinceIso: string,
  projectIds: string[] | null = null,
): Metric[] {
  const scope = projectScope(sinceIso, projectIds);
  const args = scope.args;
  const events = scope.on("project_id");
  const intents = scope.on(INTENT_PROJECT);
  const decisions = scope.on("project_id");
  const runs = scope.on("codebase_id");
  const finished = count(
    db,
    `SELECT COUNT(*) AS n FROM queue_events WHERE command = 'finished' AND at >= ?${events}`,
    args,
  );
  const completed = count(
    db,
    `SELECT COUNT(DISTINCT item_id) AS n FROM queue_events WHERE command = 'finished' AND json_extract(payload, '$.outcome') = 'succeeded' AND at >= ?${events}`,
    args,
  );
  const queueEvents = count(
    db,
    `SELECT COUNT(*) AS n FROM queue_events WHERE at >= ?${events}`,
    args,
  );

  const autoResumes = db
    .query<{ run_id: string }, string[]>(
      `SELECT run_id FROM action_intents WHERE kind = 'resume' AND actor_kind = 'orchestrator' AND outcome = 'done' AND created_at >= ?${intents}`,
    )
    .all(...args);
  const autoFixed = autoResumes.filter(
    (r) =>
      db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(r.run_id)
        ?.status === "completed",
  ).length;

  const interventions =
    count(
      db,
      `SELECT COUNT(*) AS n FROM queue_events WHERE actor_kind = 'operator' AND command != 'create' AND at >= ?${events}`,
      args,
    ) +
    count(
      db,
      `SELECT COUNT(*) AS n FROM action_intents WHERE actor_kind = 'operator' AND kind IN ('approve', 'reject', 'answer', 'resume', 'abandon', 'cancel-for-pause') AND created_at >= ?${intents}`,
      args,
    );

  const waits = db
    .query<{ at: string; resolved_at: string }, string[]>(
      `SELECT at, resolved_at FROM decisions WHERE kind = 'operator' AND resolved_at IS NOT NULL AND resolved_by != 'orchestrator' AND at >= ?${decisions}`,
    )
    .all(...args)
    .map((d) => (Date.parse(d.resolved_at) - Date.parse(d.at)) / 60_000);

  const recoveries = db
    .query<{ run_id: string | null; item_id: string | null }, string[]>(
      `SELECT run_id, item_id FROM action_intents WHERE (kind = 'resume' OR (kind = 'launch' AND json_extract(params, '$.adoptRunId') IS NOT NULL)) AND outcome = 'done' AND created_at >= ?${intents}`,
    )
    .all(...args);
  const recovered = recoveries.filter((r) => {
    if (!r.run_id) return false;
    return (
      db.query<{ status: string }, [string]>("SELECT status FROM runs WHERE id = ?").get(r.run_id)
        ?.status === "completed"
    );
  }).length;

  const packageRuns = db
    .query<{ started_at: string; completed_at: string; cost_usd: number | null }, string[]>(
      `SELECT started_at, completed_at, cost_usd FROM runs WHERE item_id IS NOT NULL AND status = 'completed' AND completed_at IS NOT NULL AND started_at >= ?${runs}`,
    )
    .all(...args);
  const runtimes = packageRuns.map(
    (r) => (Date.parse(r.completed_at) - Date.parse(r.started_at)) / 60_000,
  );
  const costs = packageRuns.filter((r) => r.cost_usd !== null).map((r) => r.cost_usd as number);

  const autonomous = count(
    db,
    `SELECT COUNT(*) AS n FROM runs WHERE launched_by = 'autonomous' AND started_at >= ?${runs}`,
    args,
  );
  const human = count(
    db,
    `SELECT COUNT(*) AS n FROM runs WHERE launched_by = 'human' AND started_at >= ?${runs}`,
    args,
  );

  return [
    {
      id: "completed",
      label: "Completed work packages",
      value: finished ? completed : null,
      unit: "",
      n: finished,
      formula: "items whose run finished with outcome succeeded (n = finished runs of queue items)",
    },
    {
      id: "auto-fixed",
      label: "Autonomously fixed failures",
      value: autoResumes.length ? autoFixed : null,
      unit: "",
      n: autoResumes.length,
      formula: "automatic resumes whose run then completed / automatic resumes",
    },
    {
      id: "interventions",
      label: "Human interventions",
      value: queueEvents ? interventions : null,
      unit: "",
      n: queueEvents,
      formula:
        "operator queue commands (excluding creation) + operator run actions (n = queue events)",
    },
    {
      id: "decision-wait",
      label: "Mean decision wait",
      value: round(mean(waits), 1),
      unit: "min",
      n: waits.length,
      formula: "operator decision raised → resolved by a person",
    },
    {
      id: "recovered",
      label: "Recovered workflows",
      value: recoveries.length ? recovered : null,
      unit: "",
      n: recoveries.length,
      formula: "resumes and adopting launches whose run then completed",
    },
    {
      id: "runtime",
      label: "Mean runtime per package",
      value: round(mean(runtimes), 1),
      unit: "min",
      n: runtimes.length,
      formula: "completed Mission Control runs: completed_at − started_at",
    },
    {
      id: "cost",
      label: "Mean reported cost per package",
      value: round(mean(costs)),
      unit: "USD (reported)",
      n: costs.length,
      formula:
        "Archon total_cost_usd of completed Mission Control runs (provider-reported, API-equivalent)",
    },
    {
      id: "autonomy-ratio",
      label: "Autonomous share of launches",
      value: autonomous + human > 0 ? round(autonomous / (autonomous + human), 2) : null,
      unit: "ratio",
      n: autonomous + human,
      formula: "autonomous launches / (autonomous + operator-initiated launches)",
    },
  ];
}

export interface CostPoint {
  day: string;
  reportedUsd: number;
  runs: number;
}

/** Provider-reported cost per day from Archon run metadata; billed cost is configured separately. */
export function costTrend(
  db: Db,
  sinceIso: string,
  projectIds: string[] | null = null,
): CostPoint[] {
  const scope = projectScope(sinceIso, projectIds);
  return db
    .query<{ day: string; c: number; n: number }, string[]>(
      `SELECT substr(started_at, 1, 10) AS day, SUM(cost_usd) AS c, COUNT(*) AS n FROM runs WHERE cost_usd IS NOT NULL AND started_at >= ?${scope.on("codebase_id")} GROUP BY day ORDER BY day`,
    )
    .all(...scope.args)
    .map((r) => ({ day: r.day, reportedUsd: Math.round(r.c * 100) / 100, runs: r.n }));
}

export function billedCost(config: Config): { monthlyUsd: number; label: string } | null {
  return config.billing.monthlyUsd === undefined
    ? null
    : {
        monthlyUsd: config.billing.monthlyUsd,
        label: config.billing.label ?? "operator-entered billing",
      };
}

export interface ReportedUsage {
  runs: number;
  runsWithCost: number;
  reportedCostUsd: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
}

/** Totals of what Archon run metadata reported; null where no run reported the figure. */
export function reportedUsage(
  db: Db,
  sinceIso: string,
  projectIds: string[] | null = null,
): ReportedUsage {
  const scope = projectScope(sinceIso, projectIds);
  const r = db
    .query<
      { n: number; nc: number; c: number | null; ti: number | null; to: number | null },
      string[]
    >(
      `SELECT COUNT(*) AS n, COUNT(cost_usd) AS nc, SUM(cost_usd) AS c, SUM(tokens_in) AS ti, SUM(tokens_out) AS "to" FROM runs WHERE started_at >= ?${scope.on("codebase_id")}`,
    )
    .get(...scope.args);
  return {
    runs: r?.n ?? 0,
    runsWithCost: r?.nc ?? 0,
    reportedCostUsd: r?.c == null ? null : Math.round(r.c * 100) / 100,
    tokensIn: r?.ti ?? null,
    tokensOut: r?.to ?? null,
  };
}
