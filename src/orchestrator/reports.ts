import { type ArchonRun, runUsage } from "../archon/types.ts";
import type { WorkItem } from "../queue/queue.ts";
import type { Db } from "../store/db.ts";
import { type Decision, listDecisions } from "./decisions.ts";

export interface CompletionReport {
  id: string;
  at: string;
  itemId: string;
  itemTitle: string;
  projectId: string;
  runId: string;
  workflow: string;
  outcome: "succeeded" | "failed" | "cancelled";
  startedAt: string;
  completedAt: string | null;
  runtimeMinutes: number | null;
  reportedCostUsd: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  tokensUnknown: boolean;
  nodes: Array<{ node_id: string; state: string; error?: string }>;
  failingNode: string | null;
  error: string | null;
  artifacts: string[] | null;
  artifactsError: string | null;
  attempts: number;
  autonomousDecisions: Array<Pick<Decision, "title" | "why" | "evidence" | "at">>;
  operatorInterventions: number;
}

export interface ReportInput {
  item: WorkItem;
  run: ArchonRun;
  outcome: CompletionReport["outcome"];
  nodes: CompletionReport["nodes"];
  failingNode: string | null;
  error: string | null;
  artifacts: { files: string[] } | { error: string };
}

export function writeCompletionReport(db: Db, input: ReportInput, now: number): CompletionReport {
  const { item, run } = input;
  const usage = runUsage(run.metadata);
  const runtime = run.completed_at
    ? (Date.parse(run.completed_at) - Date.parse(run.started_at)) / 60_000
    : null;
  const decisions = listDecisions(db, { itemId: item.id });
  const interventions =
    db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM queue_events WHERE item_id = ? AND actor_kind = 'operator' AND command != 'create'",
      )
      .get(item.id)?.n ?? 0;
  const attempts =
    db
      .query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM action_intents WHERE item_id = ? AND kind IN ('launch', 'resume') AND outcome IN ('done', 'accepted')",
      )
      .get(item.id)?.n ?? 0;
  const report: CompletionReport = {
    id: `rep-${crypto.randomUUID().slice(0, 8)}`,
    at: new Date(now).toISOString(),
    itemId: item.id,
    itemTitle: item.title,
    projectId: item.projectId,
    runId: run.id,
    workflow: run.workflow_name,
    outcome: input.outcome,
    startedAt: run.started_at,
    completedAt: run.completed_at,
    runtimeMinutes: runtime === null ? null : Math.round(runtime * 10) / 10,
    reportedCostUsd: usage.costUsd,
    tokensIn: usage.tokensIn,
    tokensOut: usage.tokensOut,
    tokensUnknown: usage.tokensUnknown,
    nodes: input.nodes,
    failingNode: input.failingNode,
    error: input.error,
    artifacts: "files" in input.artifacts ? input.artifacts.files : null,
    artifactsError: "error" in input.artifacts ? input.artifacts.error : null,
    attempts,
    autonomousDecisions: decisions
      .filter((d) => d.kind === "autonomous")
      .map((d) => ({ title: d.title, why: d.why, evidence: d.evidence, at: d.at })),
    operatorInterventions:
      interventions +
      decisions.filter(
        (d) => d.kind === "operator" && d.resolvedBy && d.resolvedBy !== "orchestrator",
      ).length,
  };
  db.query(
    "INSERT INTO reports (id, item_id, run_id, project_id, at, data) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(report.id, item.id, run.id, item.projectId, report.at, JSON.stringify(report));
  return report;
}

export function listReports(db: Db, limit = 100): CompletionReport[] {
  return db
    .query<{ data: string }, [number]>("SELECT data FROM reports ORDER BY at DESC LIMIT ?")
    .all(limit)
    .map((r) => JSON.parse(r.data) as CompletionReport);
}

export function itemReports(db: Db, itemId: string): CompletionReport[] {
  return db
    .query<{ data: string }, [string]>("SELECT data FROM reports WHERE item_id = ? ORDER BY at")
    .all(itemId)
    .map((r) => JSON.parse(r.data) as CompletionReport);
}

export function getReport(db: Db, id: string): CompletionReport | null {
  const r = db.query<{ data: string }, [string]>("SELECT data FROM reports WHERE id = ?").get(id);
  return r ? (JSON.parse(r.data) as CompletionReport) : null;
}
