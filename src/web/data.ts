// What the views read, filtered to the projects the signed-in user may see. Nothing outside
// the user's realms leaves this module, so views cannot leak it by accident.
import { getConnection, manageableBy } from "../ai/connections.ts";
import type { App } from "../app.ts";
import type { CompatReport } from "../archon/compat.ts";
import type { ArchonRun, AttentionItem } from "../archon/types.ts";
import type { WorkflowAdvice } from "../ci/advisor.ts";
import {
  type ActionsUsage,
  actionsUsage,
  type BillingPeriod,
  billingPeriod,
  type Crossing,
  type PeriodFigures,
  periodFigures,
  thresholdCrossings,
  type WorkflowConsumption,
  workflowConsumption,
} from "../ci/budget.ts";
import type { RunnerClass } from "../ci/detect.ts";
import { type LedgerEntry, type LedgerStatus, listLedger, unverifiedForSha } from "../ci/ledger.ts";
import { ciKeys, type RunHistory } from "../ci/monitor.ts";
import { type Probe, planReplay, type ReplayPlan } from "../ci/replay.ts";
import type { Config, TaskClass } from "../config/schema.ts";
import { actionsEnforced, repoOwner, unconfiguredHoldGaps } from "../config/semantics.ts";
import type {
  BillingUsageItem,
  Budget,
  Commit,
  Issue,
  Milestone,
  RateLimit,
  Repository,
} from "../github/client.ts";
import {
  type GuardState,
  type GuardStatus,
  guardStatus,
  type RepoGuardRow,
  readGuardState,
  repoGuardRows,
  UNRECORDED,
} from "../github/guard.ts";
import {
  type AncestrySnapshot,
  classifyPulls,
  HYGIENE_REFRESH_MS,
  hygieneKey,
  type PrHygiene,
} from "../github/hygiene.ts";
import type { HealthAssessment } from "../health/monitor.ts";
import { computeMetrics, costTrend } from "../metrics/metrics.ts";
import { type Decision, listDecisions } from "../orchestrator/decisions.ts";
import { type Intent, intents } from "../orchestrator/intents.ts";
import type { QueueEntry, QueueView } from "../orchestrator/planner.ts";
import type { PullWithChecks } from "../orchestrator/poller.ts";
import {
  type Classification,
  classifyRun,
  RECOVERY_ACTIONS,
  RECOVERY_OUTCOMES,
  RUN_CLASSES,
  type RecoveryAction,
  type RecoveryOutcome,
  type RunClass,
} from "../orchestrator/recovery.ts";
import {
  type CompletionReport,
  getReport,
  itemReports,
  listReports,
} from "../orchestrator/reports.ts";
import {
  autonomyStatus,
  type OrchestratorState,
  readState,
  timeboxEnd,
} from "../orchestrator/state.ts";
import { type Project, QueueError, type WorkItem } from "../queue/queue.ts";
import { STRATEGY_PREFIX } from "../scheduler/admission.ts";
import {
  actionsStates,
  forecastWindow,
  readStrategy,
  type StrategyState,
  type WindowForecast,
  type WindowState,
} from "../scheduler/capacity.ts";
import type { Figure } from "../scheduler/estimate.ts";
import { type Reason, redact, texts } from "../scheduler/reason.ts";
import {
  aiDemand,
  inFlightReserve,
  modeReservePercent,
  type StrategyVerdict,
} from "../scheduler/strategy.ts";
import { type AuditEntry, type AuditFilter, auditOf, recentAudit } from "../store/audit.ts";
import { json } from "../store/db.ts";
import { type Freshness, freshness, getSnapshot, type Snapshot } from "../store/snapshots.ts";
import { type User, visibleProjectIds } from "./auth.ts";

export interface Sourced<T> {
  data: T | null;
  source: string;
  fetchedAt: string | null;
  attemptedAt: string | null;
  error: string | null;
  freshness: Freshness;
}

export interface StoredRun {
  run: ArchonRun;
  itemId: string | null;
  launchedBy: string;
  costUsd: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  seenAt: string;
}

interface RunRow {
  data: string;
  item_id: string | null;
  launched_by: string;
  cost_usd: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  seen_at: string;
  codebase_id: string | null;
}

export interface ProjectRepoData {
  project: Project;
  pulls: Sourced<PullWithChecks[]>;
  commits: Sourced<Commit[]>;
  issues: Sourced<Issue[]>;
  milestones: Sourced<Milestone[]>;
}

export interface RepoHygiene {
  project: Project;
  repo: string;
  pulls: Sourced<PullWithChecks[]>;
  ancestry: Sourced<AncestrySnapshot>;
  /** Null until the open pull requests were read once. */
  hygiene: PrHygiene | null;
}

export interface CiRepo {
  project: Project;
  repo: string;
  owner: string;
  meta: Sourced<Repository>;
  runs: Sourced<RunHistory>;
  consumption: WorkflowConsumption[];
  advice: Sourced<WorkflowAdvice[]>;
}

export type CiAccount =
  | {
      owner: string;
      hidden: string;
      period: BillingPeriod;
      limits: Config["ci"]["accounts"][string] | null;
    }
  | {
      owner: string;
      hidden: null;
      period: BillingPeriod;
      limits: Config["ci"]["accounts"][string] | null;
      usage: Sourced<BillingUsageItem[]>;
      summary: ActionsUsage | null;
      budgets: Sourced<Budget[]>;
      figures: PeriodFigures;
      crossings: Crossing[];
    };

export interface CapacityItem {
  itemId: string;
  projectId: string;
  title: string;
  taskClass: TaskClass;
  /** `start`: admitted now. `downsize`: held only by the strategy, which suggests a smaller class. */
  verdict: StrategyVerdict["verdict"];
  reasons: string[];
  /** The strategy's limit holding the item; null when the strategy does not hold it. */
  limit: string | null;
  until: string | null;
  isNext: boolean;
  demand: {
    ai: Array<{ windowId: string } & Figure>;
    ciMinutes: Figure | null;
    cpuCores: Figure;
    memMiB: Figure;
    pids: Figure | null;
    runtimeMin: Figure;
  };
}

/** Stands in for the id of a run the user may not see. */
export const HIDDEN_RUN = "hidden";

/** Stands in for the id of an item the user may not see. */
const HIDDEN_ITEM = "an item you cannot see";

/** One entry of the recovery log: an audited `recovery.<action>` entry, as the Recovery page shows it. */
export interface RecoveryLogEntry {
  id: number;
  at: string;
  runId: string;
  projectId: string | null;
  action: RecoveryAction;
  outcome: RecoveryOutcome;
  actor: string;
  actorKind: string;
  class: RunClass | null;
  classEvidence: string[];
  /** The backup directory, or `no backup: <reason>`; null when the action took none. */
  backup: string | null;
  manifestSha256: string | null;
  reason: string | null;
}

export interface Capacity {
  strategy: StrategyState;
  /** Launches after a reset happen only while this reads as running. */
  autonomy: ReturnType<typeof autonomySummary>;
  windows: WindowState[];
  /** Autonomous launches wait because included usage is not fully configured. */
  unconfiguredHold: boolean;
  actions: Array<CiAccount & { enforced: boolean; usageGap: string | null }>;
  host: HealthAssessment | null;
  forecast: WindowForecast[];
  items: CapacityItem[];
}

export interface ActivityEntry {
  at: string;
  kind: "queue" | "audit" | "decision" | "run";
  actor: string;
  text: string;
  href: string | null;
}

export interface TraceEntry {
  at: string;
  kind: "queue" | "decision" | "intent" | "run" | "report" | "audit";
  actor: string;
  text: string;
  detail: string | null;
  href: string | null;
}

/** Everything recorded about one work item, for its trace page. */
export interface ItemTrace {
  item: WorkItem;
  project: Project | null;
  /** Why it does not start now, from the same queue view the orchestrator launches from. */
  waiting: string[];
  runs: StoredRun[];
  /** The item's and its runs' decisions, newest first. */
  decisions: Decision[];
  /** Open decisions about its project as a whole, such as another launcher; they may hold it. */
  projectDecisions: Decision[];
  intents: Intent[];
  backups: Array<{ at: string; action: string; runId: string | null; location: string }>;
  reports: CompletionReport[];
  /** Oldest first. */
  entries: TraceEntry[];
}

/** Keys a form or intent carries that the trace already shows elsewhere. */
const TRACE_OMIT = new Set(["type", "itemId", "csrf", "back"]);

function traceDetail(fields: Record<string, unknown>): string | null {
  const shown = Object.entries(fields).filter(([k, v]) => !TRACE_OMIT.has(k) && v !== null);
  return shown.length === 0
    ? null
    : shown.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("; ");
}

export class ReadModel {
  readonly projectIds: string[] | null;

  constructor(
    readonly app: App,
    readonly user: User,
  ) {
    this.projectIds = visibleProjectIds(user, app.config);
  }

  /** Instance-wide switches affect every project, so they need a user who sees every project. */
  get seesEveryProject(): boolean {
    const ids = this.projectIds;
    return ids === null || this.app.config.projects.every((p) => ids.includes(p.codebaseId));
  }

  get now(): number {
    return this.app.clock();
  }

  /** Runs of codebases that are not configured projects are shown only to users who see every realm. */
  canSee(projectId: string | null | undefined): boolean {
    if (this.projectIds === null) return true;
    return projectId != null && this.projectIds.includes(projectId);
  }

  /**
   * An owner's usage figures and budget alerts span its repositories, so only a user who sees
   * every configured project of that owner reads them. GitHub logins are case-insensitive.
   */
  seesOwner(owner: string): boolean {
    const login = owner.toLowerCase();
    const mine = this.app.config.projects.filter(
      (p) => p.repo && repoOwner(p.repo).toLowerCase() === login,
    );
    return mine.length > 0 ? mine.every((p) => this.canSee(p.codebaseId)) : this.seesEveryProject;
  }

  private staleAfterMs(): number {
    return this.app.config.orchestrator.tickSeconds * 3 * 1000;
  }

  sourced<T>(key: string, fallbackSource: string, maxAgeMs = this.staleAfterMs()): Sourced<T> {
    const s: Snapshot<T> | null = getSnapshot<T>(this.app.db, key);
    return {
      data: s?.data ?? null,
      source: s?.source ?? fallbackSource,
      fetchedAt: s?.fetchedAt ?? null,
      attemptedAt: s?.attemptedAt ?? null,
      error: s ? s.error : "not fetched yet",
      freshness: freshness(s, maxAgeMs, this.now),
    };
  }

  compat(): Sourced<CompatReport> {
    return this.sourced<CompatReport>("archon:compat", "Archon /api/health");
  }

  projects(): Project[] {
    return this.app.queue.projects().filter((p) => this.canSee(p.id));
  }

  /** The Archon run list as last fetched, with its provenance. */
  runsSnapshot(): Sourced<ArchonRun[]> {
    const s = this.sourced<{ runs: ArchonRun[] }>("archon:runs", "Archon /api/dashboard/runs");
    return {
      ...s,
      data: s.data ? s.data.runs.filter((r) => this.canSee(r.codebase_id)) : null,
    };
  }

  private storedRunRows(sql: string, ...args: Array<string | number>): StoredRun[] {
    return this.app.db
      .query<RunRow, Array<string | number>>(sql)
      .all(...args)
      .filter((r) => this.canSee(r.codebase_id))
      .map((r) => ({
        run: json<ArchonRun>(r.data, {} as ArchonRun),
        itemId: r.item_id,
        launchedBy: r.launched_by,
        costUsd: r.cost_usd,
        tokensIn: r.tokens_in,
        tokensOut: r.tokens_out,
        seenAt: r.seen_at,
      }));
  }

  storedRuns(limit = 200): StoredRun[] {
    return this.storedRunRows("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?", limit);
  }

  storedRun(runId: string): StoredRun | null {
    return this.storedRunRows("SELECT * FROM runs WHERE id = ?", runId)[0] ?? null;
  }

  /**
   * The Draft guard's status and state row, and a row per configured repository the user may
   * see; observations and backoffs only for those repositories. The run-level last error spans
   * every repository, so a user who cannot see every project sees only that it was withheld and
   * which of their repositories it concerns.
   */
  draftGuard(): { status: GuardStatus; state: GuardState; repos: RepoGuardRow[] } {
    const state = readGuardState(this.app.db);
    const visible = new Set(
      this.app.config.projects.flatMap((p) =>
        p.repo && this.canSee(p.codebaseId) ? [p.repo] : [],
      ),
    );
    const only = <T>(byRepo: Record<string, T>) =>
      Object.fromEntries(Object.entries(byRepo).filter(([repo]) => visible.has(repo)));
    const errorRepos = Array.isArray(state.lastErrorRepos)
      ? state.lastErrorRepos.filter((repo) => visible.has(repo))
      : state.lastErrorRepos;
    const scoped = {
      ...state,
      lastError:
        state.lastError && !this.seesEveryProject
          ? withheldGuardError(errorRepos)
          : state.lastError,
      lastErrorRepos: errorRepos,
      lastObserved: only(state.lastObserved),
      repoBackoff: only(state.repoBackoff),
    };
    return {
      status: guardStatus(this.app.db, this.app.config, this.app.github),
      state: scoped,
      repos: repoGuardRows(scoped, [...visible]),
    };
  }

  /** A run's class from its stored record and the attention list as last read without error. */
  runClass(run: ArchonRun): Classification {
    const attention = this.attention();
    return classifyRun(
      run,
      attention.error ? null : attention.data,
      this.now,
      this.app.config.orchestrator.staleRunAfterMinutes,
    );
  }

  /** The recovery log, newest first; an entry is shown only to users who see its run's project. */
  recoveryLog(limit = 200): RecoveryLogEntry[] {
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    return this.audit(limit, { prefix: "recovery." }).flatMap((e) => {
      const d = json<Record<string, unknown>>(e.detail, {});
      const projectId = text(d.projectId);
      const action = RECOVERY_ACTIONS.find((a) => `recovery.${a}` === e.action);
      const outcome = RECOVERY_OUTCOMES.find((o) => o === e.outcome);
      if (!e.target || !action || !outcome || !this.canSee(projectId)) return [];
      const cls = RUN_CLASSES.find((c) => c === d.class) ?? null;
      return [
        {
          id: e.id,
          at: e.at,
          runId: e.target,
          projectId,
          action,
          outcome,
          actor: e.actor,
          actorKind: e.actor_kind,
          class: cls,
          classEvidence: Array.isArray(d.classEvidence) ? d.classEvidence.map(String) : [],
          backup: text(d.backup),
          manifestSha256: text(d.manifestSha256),
          reason: text(d.reason) ?? text(d.error),
        },
      ];
    });
  }

  attention(): Sourced<AttentionItem[]> {
    const s = this.sourced<AttentionItem[]>("archon:attention", "Archon /api/runs/attention");
    return { ...s, data: s.data ? s.data.filter((a) => this.storedRun(a.runId) !== null) : null };
  }

  repoData(): ProjectRepoData[] {
    return this.projects()
      .filter((p) => p.repo)
      .map((project) => {
        const key = (what: string) => `github:${project.repo}:${what}`;
        const src = (what: string) => `GitHub ${what} ${project.repo}`;
        return {
          project,
          pulls: this.sourced<PullWithChecks[]>(key("pulls"), src("open pull requests")),
          commits: this.sourced<Commit[]>(key("commits"), src("recent commits")),
          issues: this.sourced<Issue[]>(key("issues"), src("open issues")),
          milestones: this.sourced<Milestone[]>(key("milestones"), src("milestones")),
        };
      });
  }

  prHygiene(): RepoHygiene[] {
    return this.projects().flatMap((project) => {
      const repo = project.repo;
      if (!repo) return [];
      const pulls = this.sourced<PullWithChecks[]>(
        `github:${repo}:pulls`,
        `GitHub open pull requests ${repo}`,
      );
      const ancestry = this.sourced<AncestrySnapshot>(
        hygieneKey(repo),
        `GitHub branches and compare ${repo}`,
        3 * HYGIENE_REFRESH_MS,
      );
      const hygiene = pulls.data
        ? classifyPulls({
            repo,
            pulls: pulls.data,
            ancestry: ancestry.data,
            ancestryError: ancestry.error,
            blockedChecks: (sha) =>
              unverifiedForSha(this.app.db, repo, sha).flatMap((e) => e.pendingJobs),
            now: this.now,
          })
        : null;
      return [{ project, repo, pulls, ancestry, hygiene }];
    });
  }

  ciLedger(statuses?: readonly LedgerStatus[]): LedgerEntry[] {
    return listLedger(this.app.db, { statuses }).filter((e) => this.canSee(e.projectId));
  }

  /** Snapshots the CI monitor refreshes every `ci.refreshMinutes`. */
  private ciSourced<T>(key: string, fallbackSource: string): Sourced<T> {
    return this.sourced<T>(key, fallbackSource, this.app.config.ci.refreshMinutes * 2 * 60_000);
  }

  private period(owner: string): BillingPeriod {
    return billingPeriod(this.now, this.app.config.ci.accounts[owner]?.resetDay ?? 1);
  }

  ciRepos(): CiRepo[] {
    const seen = new Set<string>();
    const repos: CiRepo[] = [];
    for (const project of this.projects()) {
      const repo = project.repo;
      if (!repo || seen.has(repo)) continue;
      seen.add(repo);
      const meta = this.ciSourced<Repository>(ciKeys.meta(repo), `GitHub repository ${repo}`);
      const owner = repoOwner(repo);
      repos.push({
        project,
        repo,
        owner,
        meta,
        runs: this.ciSourced<RunHistory>(ciKeys.runs(repo), `GitHub workflow runs ${repo}`),
        consumption: workflowConsumption(this.app.db, repo, this.period(owner)),
        advice: this.ciSourced<WorkflowAdvice[]>(ciKeys.advice(repo), `CI advisor ${repo}`),
      });
    }
    return repos;
  }

  /** Usage reports name repositories, so an owner's figures follow `seesOwner`. */
  ciAccounts(): CiAccount[] {
    const owners = [...new Set(this.ciRepos().map((r) => r.owner))];
    return owners.map((owner) => {
      const limits = this.app.config.ci.accounts[owner] ?? null;
      const period = this.period(owner);
      if (!this.seesOwner(owner))
        return { owner, hidden: "spans projects in realms you cannot see", period, limits };
      const usage = this.ciSourced<BillingUsageItem[]>(
        ciKeys.usage(owner),
        `GitHub billing usage ${owner}`,
      );
      const summary = usage.data ? actionsUsage(usage.data) : null;
      const figures = periodFigures(summary, usage.fetchedAt, period);
      return {
        owner,
        hidden: null,
        period,
        limits,
        usage,
        summary,
        budgets: this.ciSourced<Budget[]>(ciKeys.budgets(owner), `GitHub budgets ${owner}`),
        figures,
        crossings: limits
          ? thresholdCrossings(figures, limits, this.app.config.ci.alertPercent)
          : [],
      };
    });
  }

  /**
   * Quota windows, Actions minutes, host and the strategy's verdict per queued item the user can
   * see. AI windows and the host are instance-wide, like host health.
   */
  capacity(): Capacity {
    const { config, db } = this.app;
    const view = this.queueView();
    // A provider's usage-limit report names the run that hit it, which may be in another realm.
    const windows = (view.strategy?.windows ?? []).map((w) =>
      w.limitReached && !this.seesEveryProject && this.storedRun(w.limitReached.runId) === null
        ? { ...w, limitReached: { ...w.limitReached, runId: HIDDEN_RUN } }
        : w,
    );
    const configs = new Map(config.quota.windows.map((w) => [w.id, w]));
    const strategy = readStrategy(db);
    const keep = modeReservePercent(strategy.mode, config);
    const forecast = windows.flatMap((w) => {
      const cfg = configs.get(w.id);
      if (!cfg) return [];
      const queued = view.entries.map((e) => aiDemand(e.estimate, cfg, config).value);
      const reserved = inFlightReserve(view.running, cfg);
      return [forecastWindow(db, config, w, reserved, keep, queued, this.now)];
    });
    const usageGaps = new Map(
      actionsStates(db, config, this.now).map((a) => [a.owner, a.usageGap]),
    );
    return {
      strategy,
      autonomy: autonomySummary(this),
      windows,
      unconfiguredHold: unconfiguredHoldGaps(config).length > 0,
      actions: this.ciAccounts().map((a) => ({
        ...a,
        enforced: actionsEnforced(config, a.owner),
        usageGap: a.hidden === null ? (usageGaps.get(a.owner) ?? null) : null,
      })),
      host: this.app.health(),
      forecast,
      items: view.entries.map((e) => {
        const reasons = texts(e.admission?.reasons ?? []);
        const held = e.admission?.strategy?.verdict ?? "start";
        const onlyStrategy = reasons.every((r) => r.startsWith(STRATEGY_PREFIX));
        return {
          itemId: e.item.id,
          projectId: e.item.projectId,
          title: e.item.title,
          taskClass: e.item.taskClass,
          verdict: e.admission?.startable
            ? "start"
            : held === "downsize" && onlyStrategy
              ? "downsize"
              : "wait",
          reasons,
          limit: held === "start" ? null : (e.admission?.strategy?.limit ?? null),
          until: held === "start" ? null : (e.admission?.strategy?.until ?? null),
          isNext: e.isNext,
          demand: {
            ai: config.quota.windows.map((w) => ({
              windowId: w.id,
              ...aiDemand(e.estimate, w, config),
            })),
            ciMinutes: e.estimate.ciMinutes,
            cpuCores: e.estimate.cpuCores,
            memMiB: e.estimate.memMiB,
            pids: e.estimate.pids,
            runtimeMin: e.estimate.runtimeMin,
          },
        };
      }),
    };
  }

  /** Replay plans for repositories with unverified entries; recent resolutions show as skipped. */
  ciReplay(): ReplayPlan[] {
    const probes = getSnapshot<Record<string, Probe>>(this.app.db, ciKeys.probe)?.data ?? {};
    const recent = new Date(this.now - 7 * 86_400_000).toISOString();
    const ledger = this.ciLedger();
    return this.ciRepos()
      .filter((r) => ledger.some((e) => e.repo === r.repo && e.status === "unverified"))
      .map((r) => {
        const runners: Record<string, RunnerClass[]> = {};
        for (const w of r.consumption) runners[w.workflowPath] = w.runnerClasses;
        return planReplay({
          repo: r.repo,
          probe: probes[r.repo] ?? { repo: r.repo, state: "unknown", evidence: ["not probed yet"] },
          entries: ledger.filter(
            (e) =>
              e.repo === r.repo &&
              (e.status === "unverified" ||
                e.status === "verified" ||
                (e.resolvedAt ?? "") >= recent),
          ),
          pulls: getSnapshot<PullWithChecks[]>(this.app.db, `github:${r.repo}:pulls`)?.data ?? [],
          isPublic: r.meta.data ? !r.meta.data.private : null,
          runners,
          githubWebUrl: this.app.config.github.webUrl,
        });
      });
  }

  ciHistory(limit = 50): AuditEntry[] {
    return this.audit(limit, { prefix: "ci." });
  }

  rateLimit(): Sourced<RateLimit> {
    return this.sourced<RateLimit>(ciKeys.rateLimit, "GitHub rate-limit headers");
  }

  /** Check names GitHub did not run on this pull request's head, per the ledger. */
  blockedChecks(project: Project, pull: Pick<PullWithChecks, "head">): string[] {
    if (!project.repo) return [];
    return unverifiedForSha(this.app.db, project.repo, pull.head.sha).flatMap((e) => e.pendingJobs);
  }

  private decisionVisible(d: Decision): boolean {
    if (d.projectId) return this.canSee(d.projectId);
    if (d.owner) return this.seesOwner(d.owner);
    if (d.itemId) return this.itemVisible(d.itemId);
    if (d.runId) return this.storedRun(d.runId) !== null;
    return true;
  }

  private itemVisible(itemId: string): boolean {
    try {
      return this.canSee(this.app.queue.item(itemId).projectId);
    } catch {
      return false;
    }
  }

  /** A queue command's dependency or neighbour may be an item of another realm. */
  private readableQueueCommand(cmd: Record<string, unknown>): Record<string, unknown> {
    const readable = (id: unknown) =>
      typeof id === "string" && !this.itemVisible(id) ? HIDDEN_ITEM : id;
    const out = { ...cmd };
    for (const key of ["dependsOn", "beforeItemId"])
      if (key in out)
        out[key] = Array.isArray(out[key]) ? out[key].map(readable) : readable(out[key]);
    return out;
  }

  decisions(filter: Parameters<typeof listDecisions>[1] = {}): Decision[] {
    return listDecisions(this.app.db, filter).filter((d) => this.decisionVisible(d));
  }

  reports(limit = 100): CompletionReport[] {
    return listReports(this.app.db, limit).filter((r) => this.canSee(r.projectId));
  }

  report(id: string): CompletionReport | null {
    const r = getReport(this.app.db, id);
    return r && this.canSee(r.projectId) ? r : null;
  }

  /** Null for an unknown item or one outside the user's realms. */
  itemTrace(itemId: string): ItemTrace | null {
    let item: WorkItem;
    try {
      item = this.app.queue.item(itemId);
    } catch (err) {
      if (err instanceof QueueError) return null;
      throw err;
    }
    if (!this.canSee(item.projectId)) return null;
    const { db } = this.app;
    const runs = this.storedRunRows(
      "SELECT * FROM runs WHERE item_id = ? ORDER BY started_at",
      item.id,
    );
    const runIds = new Set(runs.map((r) => r.run.id));
    const byId = new Map<string, Decision>();
    for (const d of listDecisions(db, { itemId: item.id, limit: 1000 })) byId.set(d.id, d);
    for (const runId of runIds)
      for (const d of listDecisions(db, { runId, limit: 1000 })) byId.set(d.id, d);
    const decisions = [...byId.values()].sort((a, b) => b.at.localeCompare(a.at));
    const projectDecisions = this.decisions({ status: "open", limit: 1000 }).filter(
      (d) => d.projectId === item.projectId && !d.itemId && !(d.runId && runIds.has(d.runId)),
    );
    const itemIntents = intents(db, { itemId: item.id, limit: 1000 });
    const reports = itemReports(db, item.id);
    const audit = auditOf(db, [item.id, ...runIds]);
    const view = this.queueView();
    const entry = view.entries.find((e) => e.item.id === item.id);
    const autonomy = autonomyStatus(readState(db), this.app.config, this.now);
    const waiting = [
      ...new Set([
        ...(autonomy.active ? [] : [autonomy.reason]),
        ...(!entry || entry.admission?.startable
          ? []
          : texts(entry.admission?.reasons ?? entry.blockers)),
      ]),
    ];
    const backups = itemIntents
      .filter((i) => typeof i.params.backup === "string")
      .map((i) => ({
        at: i.createdAt,
        action: i.kind,
        runId: i.runId,
        location: i.params.backup as string,
      }));
    const runHref = (id: string | null) =>
      id && runIds.has(id) ? `/runs/${encodeURIComponent(id)}` : null;
    const entries: TraceEntry[] = [];
    // Newest-first reads are reversed so that entries recorded at the same instant keep their order.
    for (const e of this.app.queue.history(item.id, 1000).reverse()) {
      const payload = this.readableQueueCommand(json<Record<string, unknown>>(e.payload, {}));
      entries.push({
        at: e.at,
        kind: "queue",
        actor: `${e.actor} (${e.actor_kind})`,
        text: e.command === "pause" && payload.paused === false ? "resume" : e.command,
        detail: traceDetail(payload),
        href: null,
      });
    }
    for (const d of [...decisions].reverse()) {
      entries.push({
        at: d.at,
        kind: "decision",
        actor: d.kind === "autonomous" ? "Mission Control" : "needs operator",
        text: `${d.category}: ${d.title}`,
        detail: d.why,
        href: runHref(d.runId),
      });
      if (d.kind === "operator" && d.resolvedAt)
        entries.push({
          at: d.resolvedAt,
          kind: "decision",
          actor: d.resolvedBy ?? "unknown",
          text: `resolved ${d.category}: ${d.title}`,
          detail: d.resolution,
          href: null,
        });
    }
    for (const i of [...itemIntents].reverse())
      entries.push({
        at: i.createdAt,
        kind: "intent",
        actor: `${i.actor} (${i.actorKind})`,
        text: `${i.kind}${i.runId ? ` ${i.runId}` : ""}: ${i.outcome}`,
        detail: traceDetail(i.params),
        href: runHref(i.runId),
      });
    for (const r of runs) {
      entries.push({
        at: r.run.started_at,
        kind: "run",
        actor: r.launchedBy,
        text: `run ${r.run.id} (${r.run.workflow_name}) started`,
        detail: null,
        href: runHref(r.run.id),
      });
      if (r.run.completed_at)
        entries.push({
          at: r.run.completed_at,
          kind: "run",
          actor: "Archon",
          text: `run ${r.run.id} ${r.run.status}`,
          detail: null,
          href: runHref(r.run.id),
        });
    }
    for (const r of reports)
      entries.push({
        at: r.at,
        kind: "report",
        actor: "Mission Control",
        text: `completion report: ${r.outcome}`,
        detail: r.error,
        href: `/reports/${encodeURIComponent(r.id)}`,
      });
    for (const a of audit)
      entries.push({
        at: a.at,
        kind: "audit",
        actor: `${a.actor} (${a.actor_kind})`,
        text: `${a.action}${a.target === item.id ? "" : ` ${a.target}`}: ${a.outcome}`,
        detail: traceDetail(json<Record<string, unknown>>(a.detail, {})),
        href: runHref(a.target),
      });
    entries.sort((a, b) => a.at.localeCompare(b.at));
    return {
      item,
      project: this.projects().find((p) => p.id === item.projectId) ?? null,
      waiting,
      runs,
      decisions,
      projectDecisions,
      intents: itemIntents,
      backups,
      reports,
      entries,
    };
  }

  /** Reasons and dependencies name other work only when the user may see it. */
  queueView(): QueueView {
    const view = this.app.orchestrator.view();
    const visible = (projectId: string) => this.canSee(projectId);
    const readable = (reasons: Reason[]) => redact(reasons, visible);
    const readableVerdict = (v: StrategyVerdict | null) =>
      v && { ...v, reasons: readable(v.reasons) };
    const readableEntry = (e: QueueEntry): QueueEntry => ({
      ...e,
      item: { ...e.item, dependsOn: e.item.dependsOn.filter((d) => this.itemVisible(d)) },
      blockers: readable(e.blockers),
      admission: e.admission && {
        ...e.admission,
        reasons: readable(e.admission.reasons),
        strategy: readableVerdict(e.admission.strategy),
      },
    });
    return {
      ...view,
      entries: view.entries.filter((e) => visible(e.item.projectId)).map(readableEntry),
      active: view.active.filter((e) => visible(e.item.projectId)).map(readableEntry),
      // Hidden work still occupies slots, so it stays in the list without its details.
      running: view.running.map((w) =>
        (w.item ? visible(w.item.projectId) : this.storedRun(w.id) !== null)
          ? w
          : { ...w, id: HIDDEN_RUN, label: "work in another realm", item: null },
      ),
      admission: {
        ...view.admission,
        decisions: view.admission.decisions
          .filter((d) => this.itemVisible(d.itemId))
          .map((d) => ({
            ...d,
            reasons: readable(d.reasons),
            strategy: readableVerdict(d.strategy),
          })),
        next:
          view.admission.next && this.itemVisible(view.admission.next) ? view.admission.next : null,
      },
    };
  }

  queueHistory(limit = 100) {
    const titles = new Map(this.app.queue.items().map((i) => [i.id, i.title]));
    return this.app.queue
      .history(undefined, limit * 3)
      .filter((e) => (e.project_id ? this.canSee(e.project_id) : this.projectIds === null))
      .slice(0, limit)
      .map((e) => ({ ...e, item_title: e.item_id ? (titles.get(e.item_id) ?? null) : null }));
  }

  /** Audit entries about items, runs or projects outside the user's realms are hidden. */
  audit(limit = 200, filter: AuditFilter = {}): AuditEntry[] {
    if (this.projectIds === null) return recentAudit(this.app.db, limit, filter);
    const allItems = new Map(this.app.queue.items().map((i) => [i.id, i.projectId]));
    const runs = new Map(
      this.app.db
        .query<{ id: string; codebase_id: string | null }, []>("SELECT id, codebase_id FROM runs")
        .all()
        .map((r) => [r.id, r.codebase_id]),
    );
    const projects = new Set(this.app.config.projects.map((p) => p.codebaseId));
    const repoProjects = (repo: string) =>
      this.app.config.projects.filter((p) => p.repo === repo).map((p) => p.codebaseId);
    const decisionProject = (id: string) =>
      this.app.db
        .query<{ project_id: string | null }, [string]>(
          "SELECT project_id FROM decisions WHERE id = ?",
        )
        .get(id);
    return recentAudit(this.app.db, limit * 3, filter)
      .filter((a) => {
        if (a.target === null) return true;
        if (allItems.has(a.target)) return this.canSee(allItems.get(a.target));
        if (runs.has(a.target)) return this.canSee(runs.get(a.target));
        if (projects.has(a.target)) return this.canSee(a.target);
        const connection = getConnection(this.app.db, a.target);
        if (connection) return manageableBy(this, connection);
        // GitHub targets are `owner/repo` or `owner/repo#number`.
        const repo = repoProjects(a.target.replace(/#\d+$/, ""));
        if (repo.length) return repo.some((id) => this.canSee(id));
        const decision = decisionProject(a.target);
        if (decision) return this.canSee(decision.project_id);
        return true;
      })
      .slice(0, limit);
  }

  metrics(sinceIso: string) {
    return computeMetrics(this.app.db, sinceIso, this.projectIds);
  }

  costTrend(sinceIso: string) {
    return costTrend(this.app.db, sinceIso, this.projectIds);
  }

  activity(limit = 100): ActivityEntry[] {
    const entries: ActivityEntry[] = [];
    for (const e of this.queueHistory(limit)) {
      entries.push({
        at: e.at,
        kind: "queue",
        actor: `${e.actor} (${e.actor_kind})`,
        text: `${e.command}${e.item_id ? ` ${e.item_id}` : ""}${e.item_title ? ` "${e.item_title}"` : ""}${e.project_id ? ` in ${e.project_id}` : ""}`,
        href: e.item_id ? `/items/${encodeURIComponent(e.item_id)}` : null,
      });
    }
    // Assistant reads are listed on the AI integrations view, not in the activity feed.
    for (const a of this.audit(limit, { exclude: "ai.tool." })) {
      const external = a.action.startsWith("archon.") || a.action.startsWith("github.");
      entries.push({
        at: a.at,
        kind: external ? "run" : "audit",
        actor: `${a.actor} (${a.actor_kind})`,
        text: `${a.action}${a.target ? ` ${a.target}` : ""}: ${a.outcome}`,
        href: a.target && this.storedRun(a.target) ? `/runs/${encodeURIComponent(a.target)}` : null,
      });
    }
    for (const d of this.decisions({ limit })) {
      entries.push({
        at: d.at,
        kind: "decision",
        actor: d.kind === "autonomous" ? "Mission Control" : "needs operator",
        text: d.title,
        href: d.itemId ? `/items/${encodeURIComponent(d.itemId)}` : "/decisions",
      });
    }
    return entries.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
  }
}

/** `mine`: the user's repositories the error concerns, as `GuardState.lastErrorRepos`. */
function withheldGuardError(mine: GuardState["lastErrorRepos"]): string {
  const why = "withheld: it can name repositories in realms you cannot see";
  if (mine === null) return `${why}. It is not attributed to single repositories.`;
  if (mine === UNRECORDED)
    return `${why}. It was stored before Mission Control recorded which repositories an error concerns; the next failed run records that.`;
  if (mine.length === 0) return `${why}. It concerns none of your repositories.`;
  return `${why}. Of your repositories it concerns ${mine.join(", ")}.`;
}

export function activeModeLabel(s: OrchestratorState, maxTimeboxHours: number): string {
  switch (s.mode) {
    case "disabled":
      return "Autonomy disabled";
    case "timeboxed": {
      const until = timeboxEnd(s, maxTimeboxHours);
      return `Time-boxed until ${until === null ? "?" : new Date(until).toISOString()}`;
    }
    case "hours":
      return "Operating hours";
    case "continuous":
      return `Continuous (confirmed by ${s.modeSetBy ?? "operator"})`;
  }
}

export function autonomySummary(model: ReadModel): {
  label: string;
  tone: string;
  pausedBy?: string;
} {
  const s = readState(model.app.db);
  const config = model.app.config;
  if (s.emergencyStop)
    return { label: `EMERGENCY STOP — ${s.stopReason ?? "engaged"}`, tone: "failed" };
  if (config.access.readOnly)
    return { label: "Read-only instance — autonomy inactive", tone: "muted" };
  if (s.mode === "disabled") return { label: "Autonomy disabled", tone: "muted" };
  const label = activeModeLabel(s, config.autonomy.maxTimeboxHours);
  const status = autonomyStatus(s, config, model.now);
  const paused = status.active ? model.app.orchestrator.launchBlockers()[0] : status.reason;
  return paused
    ? { label: `${label} — paused`, tone: "paused", pausedBy: paused }
    : { label, tone: "running" };
}
