// Builds the queue view the UI shows and the orchestrator acts on: priority with reasons,
// blockers, and the scheduler's admission preview, all from the same data.

import type { ArchonRun, AttentionItem } from "../archon/types.ts";
import { TERMINAL_STATUSES } from "../archon/types.ts";
import { unverifiedForBranch } from "../ci/ledger.ts";
import type { Config, TaskClass } from "../config/schema.ts";
import { repoOwner, unconfiguredHoldGaps } from "../config/semantics.ts";
import type { HealthAssessment } from "../health/monitor.ts";
import { computePriority, type Priority, queueBlockers } from "../queue/priority.ts";
import type { Project, Queue, WorkItem } from "../queue/queue.ts";
import {
  type AdmissionResult,
  admit,
  type Candidate,
  type RunningWork,
  STRATEGY_PREFIX,
} from "../scheduler/admission.ts";
import { actionsStates, readStrategy, windowStates } from "../scheduler/capacity.ts";
import {
  type Estimate,
  estimate,
  measuredCiMinutes,
  measuredHistory,
} from "../scheduler/estimate.ts";
import { type Reason, reason, restricted } from "../scheduler/reason.ts";
import type { StrategyContext, StrategyVerdict } from "../scheduler/strategy.ts";
import type { Db } from "../store/db.ts";
import { json } from "../store/db.ts";
import { getSnapshot } from "../store/snapshots.ts";
import { mandateVerdict } from "./mandate.ts";

export interface QueueEntry {
  item: WorkItem;
  project: Project | undefined;
  priority: Priority;
  estimate: Estimate;
  blockers: Reason[];
  admission: { startable: boolean; reasons: Reason[]; strategy: StrategyVerdict | null } | null;
  isNext: boolean;
}

export interface QueueView {
  entries: QueueEntry[];
  active: QueueEntry[];
  running: RunningWork[];
  admission: AdmissionResult;
  globalBlockers: string[];
  /** Null when no quota is configured; admission then runs without the strategy. */
  strategy: StrategyContext | null;
}

function pendingLaunches(db: Db): Set<string> {
  return new Set(
    db
      .query<{ item_id: string }, []>(
        "SELECT item_id FROM action_intents WHERE kind = 'launch' AND outcome IN ('pending', 'accepted') AND item_id IS NOT NULL",
      )
      .all()
      .map((r) => r.item_id),
  );
}

/** An Archon run in a governed project that carries no Mission Control item marker. */
export interface OutsideRun {
  id: string;
  workflow: string;
  status: string;
  startedAt: string;
}

/** What launched or merged in one project outside Mission Control, newest first. */
export interface OutsideLaunches {
  /** Runs of `orchestrator.competingWorkflows`: they hold every start in the project. */
  competing: OutsideRun[];
  /** Runs of `orchestrator.mergeWorkflows`: only observed. */
  merges: OutsideRun[];
  /** Runs of any other workflow: another launcher is active, so autonomous starts wait. */
  foreign: OutsideRun[];
}

/** Prefix of the reason a foreign launcher adds; it holds autonomous starts, not an operator's. */
export const FOREIGN_LAUNCH_PREFIX = "another launcher (";

/** Prefix of the reason unconfigured included usage adds; it holds autonomous starts, not an operator's. */
export const UNCONFIGURED_QUOTA_PREFIX = "included usage not configured (";

/** Whether a reason holds only autonomous starts; an operator start ignores it. */
export function isAutonomousOnlyReason({ text }: Reason): boolean {
  return text.startsWith(FOREIGN_LAUNCH_PREFIX) || text.startsWith(UNCONFIGURED_QUOTA_PREFIX);
}

/** What stands in the way of an operator starting this entry now. */
export function operatorStartReasons(e: QueueEntry): Reason[] {
  return (e.admission?.reasons ?? [reason("not admitted")]).filter(
    (r) => !isAutonomousOnlyReason(r),
  );
}

/**
 * Whether the strategy override lets an operator start this entry: only strategy reasons hold
 * it, and none of them means paid GitHub Actions minutes.
 */
export function strategyOverridable(e: QueueEntry): boolean {
  const reasons = operatorStartReasons(e);
  return (
    reasons.length > 0 &&
    reasons.every((r) => r.text.startsWith(STRATEGY_PREFIX)) &&
    !e.admission?.strategy?.paid
  );
}

/** Autonomous starts wait rather than guess whether a start would be paid. */
function unconfiguredQuotaBlockers(config: Config): Reason[] {
  const gaps = unconfiguredHoldGaps(config);
  return gaps.length === 0
    ? []
    : [
        reason(
          `${UNCONFIGURED_QUOTA_PREFIX}no paid overage): ${gaps.join("; ")}; autonomous launches wait until it is configured`,
        ),
      ];
}

/**
 * Runs without an item marker in a configured project that are still open or started within
 * `orchestrator.competingLookbackHours`. Mission Control marks every run it launches, so an
 * unmarked run was started by something else.
 */
export function outsideLaunches(db: Db, config: Config, now: number): Map<string, OutsideLaunches> {
  const o = config.orchestrator;
  const since = new Date(now - o.competingLookbackHours * 3_600_000).toISOString();
  const governed = new Set(config.projects.map((p) => p.codebaseId));
  const terminal = [...TERMINAL_STATUSES];
  const rows = db
    .query<
      { id: string; codebase_id: string; workflow: string; status: string; started_at: string },
      string[]
    >(
      `SELECT id, codebase_id, workflow, status, started_at FROM runs
       WHERE item_id IS NULL AND codebase_id IS NOT NULL
       AND (started_at >= ? OR status NOT IN (${terminal.map(() => "?").join(", ")}))
       ORDER BY started_at DESC`,
    )
    .all(since, ...terminal);
  const byProject = new Map<string, OutsideLaunches>();
  for (const r of rows) {
    if (!governed.has(r.codebase_id)) continue;
    const entry = byProject.get(r.codebase_id) ?? { competing: [], merges: [], foreign: [] };
    byProject.set(r.codebase_id, entry);
    const run = { id: r.id, workflow: r.workflow, status: r.status, startedAt: r.started_at };
    if (o.competingWorkflows.includes(r.workflow)) entry.competing.push(run);
    else if (o.mergeWorkflows.includes(r.workflow)) entry.merges.push(run);
    else if (o.holdForeignLaunches) entry.foreign.push(run);
  }
  return byProject;
}

function outsideBlockers(outside: OutsideLaunches | undefined, lookbackHours: number): Reason[] {
  if (!outside) return [];
  const blockers: Reason[] = [];
  const named = new Set<string>();
  for (const run of outside.competing) {
    if (named.has(run.workflow)) continue;
    named.add(run.workflow);
    blockers.push(
      reason(
        `${run.workflow} active on this project: run ${run.id} at ${run.startedAt}; disable its trigger binding before Mission Control launches here`,
      ),
    );
  }
  const [foreign] = outside.foreign;
  if (foreign)
    blockers.push(
      reason(
        `${FOREIGN_LAUNCH_PREFIX}no Mission Control marker): run ${foreign.id} of ${foreign.workflow} started ${foreign.startedAt}; autonomous launches here wait until no such run is open or started within ${lookbackHours} h`,
      ),
    );
  return blockers;
}

/**
 * Archon runs that hold capacity: running ones of any origin, except runs whose owner Archon
 * reports unreachable (no live process; they wait for recovery), plus every other active item:
 * one whose run is paused (at a gate or waiting on CI) keeps its worktree and resumes into its slot.
 */
export function runningWork(db: Db, queue: Queue, config: Config): RunningWork[] {
  const items = queue.items({ states: ["active"] });
  const byRun = new Map(
    items.filter((i) => i.currentRunId).map((i) => [i.currentRunId as string, i]),
  );
  const rows = db
    .query<{ id: string; codebase_id: string | null; workflow: string; data: string }, []>(
      "SELECT id, codebase_id, workflow, data FROM runs WHERE status IN ('running', 'pending')",
    )
    .all();
  const live = rows.filter(
    (r) => json<ArchonRun | null>(r.data, null)?.owner_observation !== "unreachable",
  );
  const work: RunningWork[] = live.map((r) => {
    const item = byRun.get(r.id) ?? null;
    const project = config.projects.find((p) => p.codebaseId === r.codebase_id);
    const taskClass: TaskClass = item?.taskClass ?? project?.defaultTaskClass ?? "medium";
    const run = json<ArchonRun | null>(r.data, null);
    return {
      id: r.id,
      label: item
        ? `${item.id} "${item.title}"`
        : `Archon run ${r.id} (${run?.workflow_name ?? r.workflow})`,
      taskClass,
      phase: item?.phase ?? null,
      item,
      projectId: item?.projectId ?? project?.codebaseId ?? null,
    };
  });
  const listed = new Set(rows.map((r) => r.id));
  for (const item of items) {
    if (work.some((w) => w.item?.id === item.id)) continue;
    if (item.currentRunId && listed.has(item.currentRunId)) continue;
    if (item.currentRunId || item.phase === "waiting_external_ci") {
      work.push({
        id: item.currentRunId ?? item.id,
        label: `${item.id} "${item.title}"`,
        taskClass: item.taskClass,
        phase: item.phase,
        item,
        projectId: item.projectId,
      });
    }
  }
  return work;
}

/** A done dependency whose pull request head has unverified CI is not finished yet. */
function externalCiBlockers(
  db: Db,
  item: WorkItem,
  byId: Map<string, WorkItem>,
  projects: Map<string, Project>,
): Reason[] {
  const blockers: Reason[] = [];
  for (const depId of item.dependsOn) {
    const dep = byId.get(depId);
    const repo = dep ? projects.get(dep.projectId)?.repo : null;
    if (dep?.state !== "done" || !dep.branch || !repo) continue;
    for (const e of unverifiedForBranch(db, repo, dep.branch))
      blockers.push(
        restricted(
          `waits for external CI of ${dep.id} "${dep.title}" (${e.headSha.slice(0, 7)}: ${e.reason}, unverified since ${e.firstBlockedAt.slice(0, 10)})`,
          [dep.projectId],
          "waits for external CI of an item you cannot see",
        ),
      );
  }
  return blockers;
}

/** Only quota the operator configured can hold work, so an instance without it admits as before. */
export function strategyContext(db: Db, config: Config, now: number): StrategyContext | null {
  if (config.quota.windows.length === 0 && !config.quota.githubActions.enforce) return null;
  const attention = getSnapshot<AttentionItem[]>(db, "archon:attention")?.data ?? [];
  const owners = new Map<string, string>();
  for (const p of config.projects) if (p.repo) owners.set(p.codebaseId, repoOwner(p.repo));
  return {
    mode: readStrategy(db).mode,
    windows: windowStates(db, config, attention, now),
    actions: actionsStates(db, config, now),
    owners,
    config,
    now,
  };
}

export function buildQueueView(
  db: Db,
  queue: Queue,
  config: Config,
  health: HealthAssessment | null,
  globalBlockers: string[],
  now: number,
): QueueView {
  const all = queue.items();
  const byId = new Map(all.map((i) => [i.id, i]));
  const projects = new Map(queue.projects().map((p) => [p.id, p]));
  const dependents = new Map<string, number>();
  for (const i of all) {
    if (i.state === "done" || i.state === "dropped") continue;
    for (const d of i.dependsOn) dependents.set(d, (dependents.get(d) ?? 0) + 1);
  }
  const launching = pendingLaunches(db);
  const outside = outsideLaunches(db, config, now);
  const unconfigured = unconfiguredQuotaBlockers(config);
  const entryFor = (item: WorkItem): QueueEntry => {
    const project = projects.get(item.projectId);
    const blockers = queueBlockers(item, project, byId, now);
    blockers.push(...externalCiBlockers(db, item, byId, projects));
    if (launching.has(item.id)) blockers.push(reason("launch in progress"));
    blockers.push(
      ...outsideBlockers(outside.get(item.projectId), config.orchestrator.competingLookbackHours),
    );
    blockers.push(...unconfigured);
    const mandate = mandateVerdict(db, config, item);
    if (mandate.status !== "clear") blockers.push(reason(mandate.reason));
    const workflow = item.workflow ?? project?.workflow ?? "";
    return {
      item,
      project,
      priority: computePriority(item, project, dependents.get(item.id) ?? 0, config, now),
      estimate: estimate(item.taskClass, measuredHistory(db, workflow), config, {
        repo: Boolean(project?.repo),
        history: project?.repo ? measuredCiMinutes(db, project.repo, now) : null,
      }),
      blockers,
      admission: null,
      isNext: false,
    };
  };
  const queued = all
    .filter((i) => i.state === "queued")
    .map(entryFor)
    .sort(
      (a, b) =>
        Number(b.item.pinned) - Number(a.item.pinned) ||
        b.priority.effective - a.priority.effective ||
        a.item.createdAt.localeCompare(b.item.createdAt),
    );
  const running = runningWork(db, queue, config);
  const candidates: Candidate[] = queued.map((e) => ({
    item: e.item,
    estimate: e.estimate,
    blockers: e.blockers,
    agingMaxed: e.priority.aging >= config.resources.agingMax,
  }));
  const strategy = strategyContext(db, config, now);
  const admission = admit(
    candidates,
    running,
    health,
    globalBlockers,
    config,
    strategy ?? undefined,
  );
  for (const e of queued) {
    const d = admission.decisions.find((x) => x.itemId === e.item.id);
    e.admission = d ? { startable: d.startable, reasons: d.reasons, strategy: d.strategy } : null;
    e.isNext = admission.next === e.item.id;
  }
  const active = all
    .filter((i) => i.state === "active" || i.state === "needs_decision")
    .map(entryFor);
  return { entries: queued, active, running, admission, globalBlockers, strategy };
}

export function scoreLookup(view: QueueView): (itemId: string) => { score: number; aging: number } {
  return (itemId) => {
    const e = view.entries.find((x) => x.item.id === itemId);
    return { score: e?.priority.effective ?? 0, aging: e?.priority.aging ?? 0 };
  };
}

export function isTerminal(run: Pick<ArchonRun, "status">): boolean {
  return TERMINAL_STATUSES.has(run.status);
}
