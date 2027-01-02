// Coordinates existing Archon workflows for the queue. It never runs agents itself: every
// action is one Archon API call, written as an intent first, audited, and limited by mode,
// emergency stop, compatibility, budgets and admission.
import type { ArchonClient } from "../archon/client.ts";
import { ArchonError } from "../archon/client.ts";
import { actionAvailable, type CompatReport, type OperationId } from "../archon/compat.ts";
import {
  type ArchonRun,
  type AttentionItem,
  type RunDetail,
  TERMINAL_STATUSES,
} from "../archon/types.ts";
import { unverifiedForSha } from "../ci/ledger.ts";
import type { CiMonitor } from "../ci/monitor.ts";
import type { Config } from "../config/schema.ts";
import type { GitHubClient } from "../github/client.ts";
import type { HealthAssessment } from "../health/monitor.ts";
import {
  backupRun,
  inventoryEntry,
  latestBackup,
  recoveryCheck,
  type RunBackup,
} from "../health/runbook.ts";
import { log } from "../log.ts";
import type { Queue, WorkItem } from "../queue/queue.ts";
import {
  latestReadingId,
  leftExhaustionSince,
  readStrategy,
  refreshOfficialReadings,
  type WindowState,
} from "../scheduler/capacity.ts";
import { reason, redact, texts } from "../scheduler/reason.ts";
import { type Actor, audit, ORCHESTRATOR } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import { getSnapshot } from "../store/snapshots.ts";
import {
  appendEvidence,
  countByKeyPrefix,
  decisionByKey,
  type Evidence,
  hasDecision,
  latestByKeyPrefix,
  type NewDecision,
  openByKeyPrefix,
  openDecisionByKey,
  raiseDecision,
  resolveByKeyPrefix,
  resolveDecision,
} from "./decisions.ts";
import {
  beginIntent,
  completeIntent,
  getIntent,
  type Intent,
  IntentConflict,
  type IntentKind,
  intents,
  openIntents,
  releaseUnknown,
} from "./intents.ts";
import {
  buildQueueView,
  isTerminal,
  type OutsideRun,
  operatorStartReasons,
  outsideLaunches,
  type QueueEntry,
  type QueueView,
  strategyContext,
  strategyOverridable,
} from "./planner.ts";
import {
  ITEM_MARKER,
  itemIdFromMessage,
  type Poller,
  type PullWithChecks,
  recordRun,
} from "./poller.ts";
import {
  DRAFT_EXIT_FINISH,
  isDraftExitGate,
  isRateLimitFailure,
  isWorkflowScopeFailure,
  optionIds,
  statusReportBody,
  workflowScopeRecovery,
} from "./dispatch.ts";
import { mandateVerdict } from "./mandate.ts";
import {
  type Classification,
  classifyRun,
  isContinuationInFlight,
  type RecoveryAction,
  type RecoveryOutcome,
  withAdopter,
} from "./recovery.ts";
import { type CompletionReport, writeCompletionReport } from "./reports.ts";
import { acquireLease, autonomyActive, READ_ONLY_REASON, readState } from "./state.ts";

export interface OrchestratorDeps {
  db: Db;
  config: Config;
  archon: ArchonClient;
  github: GitHubClient | null;
  ci: CiMonitor | null;
  queue: Queue;
  poller: Poller;
  /** The latest host assessment, for display. */
  health: () => HealthAssessment | null;
  /** A fresh host measurement; taken before every start. */
  measure: () => HealthAssessment;
  clock: () => number;
  instanceId: string;
}

export interface TickReport {
  lease: boolean;
  autonomy: { active: boolean; reason: string };
  launched: string | null;
  notes: string[];
}

export type OperatorAction =
  | { type: "start"; itemId: string; overrideStrategy?: boolean }
  | { type: "pauseRunning"; itemId: string; confirm: boolean }
  | { type: "resume"; runId: string }
  | { type: "abandon"; runId: string; confirm: boolean }
  | { type: "recover"; runId: string; confirm: boolean }
  | { type: "approve"; runId: string; comment?: string }
  | { type: "reject"; runId: string; reason?: string }
  /** A select gate takes `choose`, one of its option ids, with `text` as an optional note. */
  | { type: "answer"; runId: string; occurrence: string; choose?: string; text?: string }
  | { type: "requeue"; itemId: string; decisionId?: string }
  | { type: "dismissDecision"; decisionId: string; note: string }
  | { type: "cancelLaunchedRuns"; confirm: boolean };

/**
 * An unknown-reset exhaustion keeps one decision while what holds it changes (a reading, then a
 * usage-limit report, or one report after another), so its advice must hold for every cause.
 */
const UNKNOWN_RESET_ADVICE =
  "Its reset time is unknown, so Mission Control cannot see it reset. While an Archon usage-limit report holds the window, the hold lasts until Archon no longer lists the report (its run is resumed or ends in Archon) and a reading recorded here does not lift it; otherwise record a fresh reading on Capacity & strategy once the provider has reset. Capacity & strategy shows what holds the window now. Launches then resume only while autonomy is active.";

export class ActionError extends Error {}

type ActResult =
  | { ok: true; result: unknown; intentId: string }
  /**
   * `contested`: another instance acts, another launch of the item is open, or autonomy ended
   * since the tick began; nothing failed. `unknown`: Archon never answered, so the call may have
   * taken effect.
   */
  | { ok: false; error: string; status: number | null; contested?: true; unknown?: true };

/** When a run last ended; a resumed run that ends again has a new one. */
const endedAt = (run: ArchonRun) => run.completed_at ?? run.last_activity_at ?? run.started_at;

type StopBackup = ({ ok: true } & RunBackup) | { ok: false; reason: string };

/** Names the manifest's hash and what was not copied, so a partial backup never reads as complete. */
function describeBackup(backup: RunBackup): string {
  const skipped = backup.manifest.skipped.length;
  return `${backup.dir} (manifest.json sha256 ${backup.manifestSha256}${skipped === 0 ? "" : `; ${skipped} files not copied, listed in manifest.json`})`;
}

/** What the recovery log records of a backup. */
function backupDetail(backup: StopBackup): Record<string, unknown> {
  return backup.ok
    ? {
        backup: backup.dir,
        manifestSha256: backup.manifestSha256,
        backupSkipped: backup.manifest.skipped.length,
      }
    : { backup: `no backup: ${backup.reason}` };
}

/** The Archon actions the recovery log records: every resume, abandon, cancel and adopt. */
function recoveryActionOf(
  kind: IntentKind,
  params: Record<string, unknown>,
): RecoveryAction | null {
  if (kind === "resume" || kind === "abandon") return kind;
  if (kind === "cancel-for-pause") return "cancel";
  if (kind === "launch" && typeof params.adoptRunId === "string") return "adopt";
  return null;
}

/**
 * A resume of a failed run is keyed by the run and the end Archon recorded for it, which every
 * route reads from Archon's live run: a resume changes the activity time, never the recorded end.
 */
const resumeKey = (run: ArchonRun) => `resume:${run.id}:${run.completed_at ?? "no end recorded"}`;

const LEASE_HELD = "another instance holds the orchestrator lease";

const AUTO_RECOVERY_SKIPPED = "automatic recovery skipped";

/** Names the resumes of runs that failed on GitHub's rate limit, which back off between attempts. */
const RATE_LIMIT_RESUME = "GitHub rate limit";
const PUBLISH_RESUME = "publish-step failure";
const RATE_LIMIT_RESUME_BASE_MS = 60_000;
const RATE_LIMIT_RESUME_MAX_MS = 60 * 60_000;
const RATE_LIMITED_RUN = "github-rate-limit-run:";

/** Archon lists an answered gate until its run continues; longer than this needs an operator. */
const GATE_STILL_LISTED_MS = 5 * 60_000;

/** A launched run must show up in Archon within this time, or the launch is reported as lost. */
const LAUNCH_LINK_TIMEOUT_MS = 10 * 60_000;

/** An ongoing unknown-reset exhaustion as the last sync saw it. */
interface UnknownExhaustion {
  key: string;
  readingId: number;
  heldByLimitReport: boolean;
}

export class Orchestrator {
  compat: CompatReport | null = null;
  private ticking = false;
  private tickStartedAt = 0;
  private readonly launching = new Set<string>();
  /** The decision key of each window's ongoing exhaustion without a reset time. */
  private unknownExhaustions = new Map<string, UnknownExhaustion>();

  constructor(private readonly d: OrchestratorDeps) {}

  private now(): number {
    return this.d.clock();
  }

  /** An instance that stops renewing loses the lease after three missed ticks. */
  private leaseTtl(): number {
    return this.d.config.orchestrator.tickSeconds * 3 * 1000;
  }

  private runUrl(runId: string): string {
    const base = (this.d.config.archon.webUrl ?? this.d.config.archon.baseUrl).replace(/\/$/, "");
    return `${base}/workflows/runs/${encodeURIComponent(runId)}`;
  }

  /** Reasons no launch may happen at all, independent of the autonomy mode. */
  launchBlockers(): string[] {
    const reasons: string[] = [];
    if (this.d.config.access.readOnly) reasons.push(READ_ONLY_REASON);
    const state = readState(this.d.db);
    if (state.emergencyStop) reasons.push(`emergency stop: ${state.stopReason ?? "engaged"}`);
    const compat =
      this.compat ?? getSnapshot<CompatReport>(this.d.db, "archon:compat")?.data ?? null;
    for (const op of ["createConversation", "launch"] as const) {
      const a = actionAvailable(compat, op);
      if (!a.ok) reasons.push(a.reason);
    }
    reasons.push(...this.budgetBlockers());
    const github = this.githubBudget();
    if (github) reasons.push(github);
    return [...new Set(reasons)];
  }

  /**
   * GitHub's request budget is shared by everything that uses the same identity, runs included:
   * launches wait during a rate-limit hold and while fewer core requests than `github.apiReserve`
   * remain before the reset, when the limit exceeds that reserve.
   */
  private githubBudget(): string | null {
    const github = this.d.github;
    if (!github) return null;
    const hold = github.rateLimitHold();
    if (hold) return `GitHub API budget: rate-limit hold until ${hold}`;
    const rl = github.lastRateLimit;
    const reserve = this.d.config.github.apiReserve;
    if (!rl || rl.remaining === null || (rl.resource !== null && rl.resource !== "core"))
      return null;
    // Unauthenticated reads get 60 requests an hour: a limit at or below the reserve can never
    // reach it, so only a rate-limit hold stops launches then.
    if (rl.limit !== null && rl.limit <= reserve) return null;
    if (rl.remaining >= reserve || (rl.resetAt && Date.parse(rl.resetAt) <= this.now()))
      return null;
    return `GitHub API budget low: ${rl.remaining} of ${rl.limit ?? "?"} core requests left until ${rl.resetAt ?? "the reset"} (github.apiReserve ${reserve})`;
  }

  private dayStart(): string {
    const d = new Date(this.now());
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
  }

  private budgetBlockers(): string[] {
    const b = this.d.config.orchestrator.budgets;
    const reasons: string[] = [];
    const since = this.dayStart();
    const launches =
      this.d.db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM action_intents WHERE kind = 'launch' AND created_at >= ? AND outcome != 'failed'",
        )
        .get(since)?.n ?? 0;
    if (launches >= b.perDayMaxLaunches)
      reasons.push(`daily launch budget used (${launches}/${b.perDayMaxLaunches})`);
    if (b.perDayMaxCostUsd !== undefined) {
      const cost =
        this.d.db
          .query<{ c: number | null }, [string]>(
            "SELECT SUM(cost_usd) AS c FROM runs WHERE item_id IS NOT NULL AND started_at >= ?",
          )
          .get(since)?.c ?? 0;
      if (cost >= b.perDayMaxCostUsd)
        reasons.push(
          `daily reported-cost budget used ($${cost.toFixed(2)} of $${b.perDayMaxCostUsd})`,
        );
    }
    return reasons;
  }

  private itemCost(itemId: string): number {
    return (
      this.d.db
        .query<{ c: number | null }, [string]>(
          "SELECT SUM(cost_usd) AS c FROM runs WHERE item_id = ?",
        )
        .get(itemId)?.c ?? 0
    );
  }

  view(fresh = false): QueueView {
    const health = fresh ? this.d.measure() : this.d.health();
    const view = buildQueueView(
      this.d.db,
      this.d.queue,
      this.d.config,
      health,
      this.launchBlockers(),
      this.now(),
    );
    const maxCost = this.d.config.orchestrator.budgets.perItemMaxCostUsd;
    if (maxCost !== undefined) {
      for (const e of view.entries) {
        const spent = this.itemCost(e.item.id);
        if (spent >= maxCost && e.admission) {
          e.admission.startable = false;
          e.admission.reasons.push(
            reason(`item cost budget used ($${spent.toFixed(2)} of $${maxCost})`),
          );
          if (e.isNext) e.isNext = false;
        }
      }
    }
    return view;
  }

  async tick(): Promise<TickReport> {
    const report: TickReport = {
      lease: false,
      autonomy: { active: false, reason: "" },
      launched: null,
      notes: [],
    };
    if (this.ticking) {
      report.notes.push("previous tick still running");
      this.flagHungTick();
      return report;
    }
    this.ticking = true;
    this.tickStartedAt = this.now();
    try {
      if (!acquireLease(this.d.db, this.d.instanceId, this.leaseTtl(), this.now())) {
        report.notes.push(LEASE_HELD);
        return report;
      }
      report.lease = true;
      const archon = await this.d.poller.refreshArchon();
      this.compat = archon.compat;
      report.autonomy = autonomyActive(this.d.db, this.d.config, this.now());
      refreshOfficialReadings(this.d.db, this.d.config, this.now());
      if (!archon.compat.reachable) {
        report.notes.push(`Archon unreachable: ${archon.compat.error}`);
        return report;
      }
      await this.d.poller.refreshGitHub();
      await this.d.ci?.refresh(report);
      this.syncGitHubHold();
      const runs = new Map(archon.runs.map((r) => [r.id, r]));
      await this.reconcileIntents(runs, report);
      await this.syncItems(runs, archon.runsRead, report);
      await this.syncGates(archon.attention, report);
      this.syncCapacity(report.autonomy.active);
      const attention = archon.attentionRead ? archon.attention : null;
      if (archon.runsRead) this.syncRunHealth(archon.runs, attention);
      if (report.autonomy.active) await this.recoverOwnerDiedRuns(runs, attention, report);
      this.syncOutsideLaunches(report.autonomy.active);
      this.syncMandates();
      if (report.autonomy.active) {
        if (!archon.runsRead)
          report.notes.push(
            "autonomous launches held: Archon's runs list could not be read, so another scheduler's runs cannot be ruled out",
          );
        else if (openByKeyPrefix(this.d.db, "foreign-item:").length > 0)
          report.notes.push(
            "autonomous launches held: an Archon run carries the marker of an item this database does not know",
          );
        else report.launched = await this.launchNext(ORCHESTRATOR);
      }
      return report;
    } catch (err) {
      log.error("orchestrator tick failed", { error: (err as Error).message });
      report.notes.push(`tick failed: ${(err as Error).message}`);
      return report;
    } finally {
      this.ticking = false;
      resolveByKeyPrefix(this.d.db, this.hungTickKey(), new Set(), "the tick finished", this.now());
    }
  }

  private hungTickKey(): string {
    return `orchestrator-hung:${new Date(this.tickStartedAt).toISOString()}`;
  }

  /** No parallel tick starts; a tick running past the lease is only made visible. */
  private flagHungTick(): void {
    const ms = this.now() - this.tickStartedAt;
    if (ms <= this.leaseTtl()) return;
    const startedAt = new Date(this.tickStartedAt).toISOString();
    raiseDecision(
      this.d.db,
      {
        kind: "operator",
        category: "recovery",
        title: `An orchestrator tick has been running since ${startedAt}`,
        why: `The tick started ${Math.round(ms / 60_000)} min ago, longer than the ${this.leaseTtl() / 1000} s lease, so another instance may take the lease over. This instance starts no other tick meanwhile and sends nothing to Archon without renewing the lease first. The decision resolves when the tick finishes; if it does not, restart Mission Control.`,
        dedupeKey: this.hungTickKey(),
      },
      this.now(),
    );
  }

  // ---- Archon actions -------------------------------------------------------------------

  private availability(op: OperationId): { ok: boolean; reason: string } {
    return this.d.config.access.readOnly
      ? { ok: false, reason: READ_ONLY_REASON }
      : actionAvailable(
          this.compat ?? getSnapshot<CompatReport>(this.d.db, "archon:compat")?.data ?? null,
          op,
        );
  }

  private async act(
    kind: IntentKind,
    op: OperationId,
    target: { itemId?: string | null; runId?: string | null },
    params: Record<string, unknown>,
    actor: Actor,
    call: () => Promise<unknown>,
  ): Promise<ActResult> {
    const recovery = recoveryActionOf(kind, params);
    const recoveryRun = kind === "launch" ? params.adoptRunId : target.runId;
    const logged = (outcome: RecoveryOutcome, detail: Record<string, unknown> = {}) => {
      if (recovery && typeof recoveryRun === "string")
        this.logRecovery(actor, recovery, recoveryRun, outcome, { ...params, ...detail });
    };
    const refuse = (reason: string, contested: boolean) => {
      audit(this.d.db, actor, `archon.${kind}`, target.runId ?? target.itemId ?? null, "refused", {
        reason,
      });
      logged("refused", { reason });
      return contested
        ? ({ ok: false, error: reason, status: null, contested } as const)
        : ({ ok: false, error: reason, status: null } as const);
    };
    const available = this.availability(op);
    if (!available.ok) return refuse(available.reason, false);
    if (actor.kind === "orchestrator") {
      if (!acquireLease(this.d.db, this.d.instanceId, this.leaseTtl(), this.now()))
        return refuse(LEASE_HELD, true);
      // Read now, not at the tick's start: an emergency stop or mode change meanwhile wins.
      const autonomy = autonomyActive(this.d.db, this.d.config, this.now());
      if (!autonomy.active) return refuse(autonomy.reason, true);
    }
    let intentId: string;
    try {
      intentId = beginIntent(this.d.db, kind, target, params, actor, this.now());
    } catch (err) {
      if (err instanceof IntentConflict) return refuse(err.message, true);
      throw err;
    }
    try {
      const result = await call();
      completeIntent(
        this.d.db,
        intentId,
        kind === "launch" ? "accepted" : "done",
        { response: result as Record<string, unknown> },
        this.now(),
      );
      audit(
        this.d.db,
        actor,
        `archon.${kind}`,
        target.runId ?? target.itemId ?? null,
        "ok",
        params,
      );
      logged("ok");
      return { ok: true, result, intentId };
    } catch (err) {
      const error = (err as Error).message;
      const status = err instanceof ArchonError ? err.status : null;
      if (isContinuationInFlight(error)) {
        completeIntent(this.d.db, intentId, "skipped", { error }, this.now());
        const skipped = `skipped, in flight: run ${target.runId} is already continuing in another process; nothing was started`;
        audit(this.d.db, actor, `archon.${kind}`, target.runId ?? null, "refused", {
          ...params,
          reason: skipped,
        });
        logged("refused", { reason: skipped });
        return { ok: false, error: skipped, status, contested: true };
      }
      // A timeout or lost connection leaves the outcome unknown. A launch stays pending so
      // reconciliation can link a run Archon may still have accepted, and nothing relaunches it.
      if (!(status === null && kind === "launch")) {
        completeIntent(
          this.d.db,
          intentId,
          status === null ? "unknown" : "failed",
          { error },
          this.now(),
        );
      }
      audit(this.d.db, actor, `archon.${kind}`, target.runId ?? target.itemId ?? null, "failed", {
        ...params,
        error,
      });
      logged("failed", { error });
      return status === null
        ? { ok: false, error, status, unknown: true }
        : { ok: false, error, status };
    }
  }

  private launchMessage(item: WorkItem): string {
    return [
      item.title,
      item.body,
      item.issueUrl ? `Refs ${item.issueUrl}` : "",
      `${ITEM_MARKER} ${item.id}`,
    ]
      .filter((s) => s.trim() !== "")
      .join("\n\n");
  }

  private async findOpenRunFor(item: WorkItem): Promise<ArchonRun | null> {
    const result = await this.d.archon.dashboardRuns({
      codebaseId: item.projectId,
      search: `${ITEM_MARKER} ${item.id}`,
      limit: 20,
    });
    return (
      result.runs.find((r) => !isTerminal(r) && itemIdFromMessage(r.user_message) === item.id) ??
      null
    );
  }

  /** Launches the next admitted item. Returns the item id, or null when nothing started. */
  async launchNext(actor: Actor): Promise<string | null> {
    const next = this.view(true).entries.find((e) => e.isNext);
    if (!next) return null;
    return (await this.launch(next, actor)).launched ? next.item.id : null;
  }

  /**
   * Claimed synchronously, before the first await, so two concurrent starts in this process
   * cannot both launch; the launch intent is the claim across processes. A `refusal` names why
   * a launch was not sent when no decision records it.
   */
  private async launch(
    entry: QueueEntry,
    actor: Actor,
  ): Promise<{ launched: boolean; refusal?: string }> {
    const id = entry.item.id;
    if (this.launching.has(id)) return { launched: false };
    this.launching.add(id);
    try {
      return await this.launchClaimed(entry, actor);
    } finally {
      this.launching.delete(id);
    }
  }

  private async launchClaimed(
    entry: QueueEntry,
    actor: Actor,
  ): Promise<{ launched: boolean; refusal?: string }> {
    const { item, project } = entry;
    if (!project) return { launched: false };
    const startedAt = this.now();
    const workflow = item.workflow ?? project.workflow;
    const { competingWorkflows, mergeWorkflows } = this.d.config.orchestrator;
    if (competingWorkflows.includes(workflow) || mergeWorkflows.includes(workflow))
      return this.launchFailed(
        item,
        `${workflow} is listed in orchestrator.competingWorkflows or mergeWorkflows; Mission Control never launches it`,
      );
    const existing = await this.findOpenRunFor(item);
    if (existing) {
      this.linkRun(item, existing, actor);
      raiseDecision(
        this.d.db,
        {
          kind: "autonomous",
          category: "launch",
          itemId: item.id,
          runId: existing.id,
          projectId: item.projectId,
          title: `Linked existing run ${existing.id} instead of launching`,
          why: "Archon already has an open run carrying this item's marker; a second launch would create a competing workstream.",
          evidence: [{ label: `Archon run ${existing.id}`, url: this.runUrl(existing.id) }],
        },
        this.now(),
      );
      return { launched: true };
    }
    const previous = item.currentRunId
      ? this.d.db
          .query<{ status: string; outcome: string | null }, [string]>(
            "SELECT status, outcome FROM runs WHERE id = ?",
          )
          .get(item.currentRunId)
      : null;
    const adoptRunId =
      previous && ["failed", "cancelled"].includes(previous.status) && item.currentRunId
        ? item.currentRunId
        : undefined;
    let adoptBackup: Record<string, unknown> = {};
    if (adoptRunId) {
      const backup = await this.backupForIntervention(adoptRunId, {
        worktreeOptional: true,
        reuseAfterEnd: true,
      });
      if (!backup.ok) {
        const reason = `no backup possible: ${backup.reason}; Mission Control adopts a run only after a complete backup`;
        audit(this.d.db, actor, "archon.launch", item.id, "refused", { adoptRunId, reason });
        this.logRecovery(actor, "adopt", adoptRunId, "refused", { itemId: item.id, reason });
        return this.launchFailed(item, reason);
      }
      adoptBackup = backupDetail(backup);
    }
    let conversationId = item.conversationId;
    let createdConversation = false;
    if (!conversationId) {
      const created = await this.act(
        "conversation",
        "createConversation",
        { itemId: item.id },
        { step: "conversation" },
        actor,
        () => this.d.archon.createConversation(project.id),
      );
      if (!created.ok)
        return created.contested
          ? { launched: false, refusal: created.error }
          : this.launchFailed(item, created.error);
      conversationId = (created.result as { conversationId: string }).conversationId;
      this.d.queue.lifecycle({ type: "conversation", itemId: item.id, conversationId }, actor);
      createdConversation = true;
    }
    const conv = conversationId;
    const launched = await this.act(
      "launch",
      "launch",
      { itemId: item.id },
      {
        workflow,
        conversationId: conv,
        adoptRunId: adoptRunId ?? null,
        ...(adoptRunId ? { idempotencyKey: `adopt:${adoptRunId}`, ...adoptBackup } : {}),
      },
      actor,
      () =>
        this.d.archon.launch(workflow, {
          conversationId: conv,
          message: this.launchMessage(item),
          adoptRunId,
        }),
    );
    if (!launched.ok) {
      if (!launched.contested) return this.launchFailed(item, launched.error);
      if (createdConversation) this.lostLaunchClaim(item, conv, startedAt, actor);
      return { launched: false, refusal: launched.error };
    }
    const intent = getIntent(this.d.db, launched.intentId);
    if (intent) await this.reconcileLaunch(intent);
    return { launched: true };
  }

  /**
   * A launch that lost the claim to a concurrent one (an operator start beside the orchestrator of
   * another process) may already have created its own Archon conversation. The item keeps the
   * conversation the winner launched into, and the unused one becomes a recovery decision; Mission
   * Control never deletes anything in Archon.
   */
  private lostLaunchClaim(
    item: WorkItem,
    conversationId: string,
    since: number,
    actor: Actor,
  ): void {
    const used = intents(this.d.db, { itemId: item.id }).find(
      (i) =>
        i.kind === "launch" &&
        Date.parse(i.createdAt) >= since &&
        i.params.conversationId !== conversationId,
    )?.params.conversationId;
    if (typeof used !== "string") return;
    if (this.d.queue.item(item.id).conversationId !== used)
      this.d.queue.lifecycle(
        { type: "conversation", itemId: item.id, conversationId: used },
        actor,
      );
    raiseDecision(
      this.d.db,
      {
        kind: "operator",
        category: "recovery",
        itemId: item.id,
        projectId: item.projectId,
        title: `Archon conversation ${conversationId} of "${item.title}" was created but never used`,
        why: `Two launches of this item started at the same moment. The other one won the launch claim and launched into conversation ${used} after ${actor.name} had already created conversation ${conversationId}, which stays empty in Archon. Mission Control never deletes anything in Archon; delete it there if you like, then dismiss this decision.`,
        evidence: [
          { label: `Archon conversation ${conversationId}`, detail: "empty, not used by any run" },
          { label: `Archon conversation ${used}`, detail: "holds the item's launch" },
        ],
        dedupeKey: `unused-conversation:${conversationId}`,
      },
      this.now(),
    );
  }

  private launchFailed(item: WorkItem, error: string): { launched: false } {
    raiseDecision(
      this.d.db,
      {
        kind: "operator",
        category: "launch",
        itemId: item.id,
        projectId: item.projectId,
        title: `Launch of "${item.title}" failed`,
        why: error,
        dedupeKey: `launch-failed:${item.id}:${error.slice(0, 80)}`,
      },
      this.now(),
    );
    return { launched: false };
  }

  private linkRun(item: WorkItem, run: ArchonRun, actor: Actor): void {
    this.d.queue.lifecycle(
      {
        type: "started",
        itemId: item.id,
        runId: run.id,
        // A run carries Archon's database id; launches need the platform id kept on the item.
        conversationId: item.conversationId ?? "",
      },
      actor,
    );
    recordRun(this.d.db, run, this.now(), actor.kind === "orchestrator" ? "autonomous" : "human");
  }

  /** Resolves intents whose outcome was not recorded, by reading Archon. Nothing is re-sent. */
  private async reconcileIntents(runs: Map<string, ArchonRun>, report: TickReport): Promise<void> {
    // An intent younger than the request timeout may still be in flight in a concurrent operator action.
    const settledBefore = this.now() - this.d.config.archon.timeoutMs - 5_000;
    for (const intent of openIntents(this.d.db)) {
      if (intent.kind === "launch" && intent.itemId) await this.reconcileLaunch(intent, report);
      else if (Date.parse(intent.createdAt) < settledBefore) {
        const run = intent.runId ? runs.get(intent.runId) : undefined;
        completeIntent(
          this.d.db,
          intent.id,
          "unknown",
          {
            note: "outcome not recorded; current Archon status observed instead",
            observedStatus: run?.status ?? "not observed",
          },
          this.now(),
        );
      }
    }
  }

  private async reconcileLaunch(intent: Intent, report?: TickReport): Promise<void> {
    const itemId = intent.itemId as string;
    let item: WorkItem;
    try {
      item = this.d.queue.item(itemId);
    } catch {
      completeIntent(
        this.d.db,
        intent.id,
        "unknown",
        { note: "item no longer exists" },
        this.now(),
      );
      return;
    }
    const overdue = this.now() - Date.parse(intent.createdAt) > LAUNCH_LINK_TIMEOUT_MS;
    let run: ArchonRun | null;
    try {
      run = await this.findOpenRunFor(item);
    } catch (err) {
      const error = (err as Error).message;
      report?.notes.push(`launch of ${itemId} unconfirmed: Archon search failed: ${error}`);
      // Unanswered is not absent: the intent stays open and keeps the item from launching again.
      const dedupeKey = `launch-unconfirmable:${intent.id}`;
      if (overdue && !hasDecision(this.d.db, dedupeKey)) {
        const { evidence, hint } = await this.launchEvidence(item);
        raiseDecision(
          this.d.db,
          {
            kind: "operator",
            category: "launch-unconfirmed",
            itemId,
            projectId: item.projectId,
            title: `Launch of "${item.title}" cannot be confirmed: Archon search fails`,
            why: `Searching Archon for "${ITEM_MARKER} ${itemId}" fails (${error}). The item stays reserved and is not launched again until the search answers.${hint}`,
            evidence,
            dedupeKey,
          },
          this.now(),
        );
      }
      return;
    }
    resolveByKeyPrefix(
      this.d.db,
      `launch-unconfirmable:${intent.id}`,
      new Set(),
      "Archon's search answers again",
      this.now(),
    );
    if (run && Date.parse(run.started_at) >= Date.parse(intent.createdAt) - 60_000) {
      if (item.state !== "active" || item.currentRunId !== run.id) {
        this.linkRun(item, run, { name: intent.actor, kind: intent.actorKind as Actor["kind"] });
      }
      completeIntent(this.d.db, intent.id, "done", { runId: run.id }, this.now(), run.id);
      return;
    }
    if (overdue) {
      completeIntent(
        this.d.db,
        intent.id,
        "lost",
        { note: "no Archon run with this item's marker appeared" },
        this.now(),
      );
      const dedupeKey = `launch-lost:${intent.id}`;
      if (hasDecision(this.d.db, dedupeKey)) return;
      const { evidence, hint } = await this.launchEvidence(item);
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "launch",
          itemId,
          projectId: item.projectId,
          title: `Launch of "${item.title}" was not confirmed by Archon`,
          why: `No run carrying "${ITEM_MARKER} ${itemId}" appeared within ${LAUNCH_LINK_TIMEOUT_MS / 60_000} minutes.${hint} Do not start it again before checking.`,
          evidence,
          dedupeKey,
        },
        this.now(),
      );
    }
  }

  /**
   * Links the run Archon lists in the item's conversation. Archon has no page for a single
   * conversation, so a run page is the only link to the launch itself. Returns the evidence and a
   * sentence (with a leading space, or empty) telling the operator what to check.
   */
  private async launchEvidence(item: WorkItem): Promise<{ evidence: Evidence[]; hint: string }> {
    const platformId = item.conversationId;
    if (!platformId) return { evidence: [], hint: "" };
    const label = `Archon conversation ${platformId}`;
    const hint = ` Check the Archon conversation ${platformId}.`;
    const missing = (["conversation", "conversationRuns"] as const).find(
      (op) => !this.compat?.available[op],
    );
    if (missing)
      return {
        evidence: [
          { label, detail: `run lookup unavailable: this Archon does not offer ${missing}` },
        ],
        hint,
      };
    try {
      const conversation = await this.d.archon.conversation(platformId);
      const { runs } = await this.d.archon.conversationRuns(conversation.id);
      const [run] = runs
        .filter((r) => itemIdFromMessage(r.user_message ?? "") === item.id)
        .sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""));
      if (!run)
        return {
          evidence: [
            {
              label,
              detail:
                "Archon lists no run of this item in this conversation (Archon has no page for a single conversation)",
            },
          ],
          hint,
        };
      return {
        evidence: [
          {
            label: `Archon run ${run.id}`,
            url: this.runUrl(run.id),
            detail: `${run.status}, in conversation ${platformId}`,
          },
        ],
        hint: " Check the linked Archon run.",
      };
    } catch (err) {
      return {
        evidence: [{ label, detail: `run lookup failed: ${(err as Error).message}` }],
        hint,
      };
    }
  }

  // ---- Synchronising items with their runs ----------------------------------------------

  private isPublishFailure(node: string | null): boolean {
    if (!node) return false;
    return this.d.config.orchestrator.failurePolicy.publishNodePatterns.some((p) =>
      new RegExp(`(^|[-_])${p}($|[-_])`, "i").test(node),
    );
  }

  /**
   * An open Archon run carrying a queued item's marker belongs to that item; link it rather than
   * launch a competitor. A marker naming an item this database does not know means another
   * Mission Control instance, or this one before a restore, launched it: that holds autonomous
   * launches until the run ends or the operator dismisses the decision.
   */
  private linkMarkedRuns(runs: Map<string, ArchonRun>, runsRead: boolean): void {
    const foreign = new Set<string>();
    for (const run of runs.values()) {
      if (isTerminal(run)) continue;
      const itemId = itemIdFromMessage(run.user_message);
      if (!itemId) continue;
      let item: WorkItem;
      try {
        item = this.d.queue.item(itemId);
      } catch {
        const key = `foreign-item:${run.id}`;
        foreign.add(key);
        raiseDecision(
          this.d.db,
          {
            kind: "operator",
            category: "launch",
            runId: run.id,
            projectId: run.codebase_id,
            title: `Run ${run.id} (${run.workflow_name}) carries item ${itemId}, which this database does not know`,
            why: "Another Mission Control instance, or this one before a database restore, launched it. Autonomous launches are held while this decision is open, so two schedulers do not work side by side. Dismiss it to accept the run and let launches continue; it resolves on its own when the run ends.",
            evidence: [{ label: `Archon run ${run.id}`, url: this.runUrl(run.id) }],
            dedupeKey: key,
          },
          this.now(),
        );
        continue;
      }
      if (item.state !== "queued" || item.currentRunId === run.id) continue;
      this.linkRun(item, run, ORCHESTRATOR);
      raiseDecision(
        this.d.db,
        {
          kind: "autonomous",
          category: "launch",
          itemId: item.id,
          runId: run.id,
          projectId: item.projectId,
          title: `Linked existing run ${run.id} to "${item.title}"`,
          why: "Archon has an open run carrying this item's marker; launching another would create a competing workstream.",
          evidence: [{ label: `Archon run ${run.id}`, url: this.runUrl(run.id) }],
        },
        this.now(),
      );
    }
    if (!runsRead) return;
    resolveByKeyPrefix(
      this.d.db,
      "foreign-item:",
      foreign,
      "the run is no longer open",
      this.now(),
    );
  }

  private async syncItems(
    runs: Map<string, ArchonRun>,
    runsRead: boolean,
    report: TickReport,
  ): Promise<void> {
    this.linkMarkedRuns(runs, runsRead);
    const rateLimited = new Set<string>();
    for (const item of this.d.queue.items({ states: ["active"] })) {
      if (!item.currentRunId) continue;
      let run = runs.get(item.currentRunId);
      let detail: Awaited<ReturnType<ArchonClient["runDetail"]>> | null = null;
      if (!run || isTerminal(run)) {
        try {
          detail = await this.d.archon.runDetail(item.currentRunId);
          run = detail.run;
        } catch (err) {
          report.notes.push(`run ${item.currentRunId} unreadable: ${(err as Error).message}`);
          for (const d of openByKeyPrefix(this.d.db, `${RATE_LIMITED_RUN}${item.currentRunId}:`))
            rateLimited.add(d.dedupe_key);
          continue;
        }
      }
      if (!isTerminal(run)) {
        this.updatePhase(item, run);
        this.checkRuntime(item, run);
        continue;
      }
      const held = await this.handleTerminal(item, run, detail, report);
      if (held) rateLimited.add(held);
    }
    resolveByKeyPrefix(
      this.d.db,
      RATE_LIMITED_RUN,
      rateLimited,
      "the run was resumed or has ended",
      this.now(),
    );
  }

  private updatePhase(item: WorkItem, run: ArchonRun): void {
    const project = this.d.config.projects.find((p) => p.codebaseId === item.projectId);
    let phase: WorkItem["phase"] = item.taskClass === "heavy" ? "heavy_local" : "local_dev";
    if (run.status === "paused" && project?.repo && item.branch) {
      const pulls =
        getSnapshot<PullWithChecks[]>(this.d.db, `github:${project.repo}:pulls`)?.data ?? [];
      const pull = pulls.find((p) => p.head.ref === item.branch);
      if (
        pull &&
        (pull.checks?.some((c) => c.status !== "completed") ||
          unverifiedForSha(this.d.db, project.repo, pull.head.sha).length > 0)
      )
        phase = "waiting_external_ci";
    }
    if (phase !== item.phase)
      this.d.queue.lifecycle({ type: "phase", itemId: item.id, phase }, ORCHESTRATOR);
  }

  private checkRuntime(item: WorkItem, run: ArchonRun): void {
    const max = this.d.config.orchestrator.budgets.perItemMaxRuntimeMin;
    const minutes = (this.now() - Date.parse(run.started_at)) / 60_000;
    if (minutes <= max) return;
    raiseDecision(
      this.d.db,
      {
        kind: "operator",
        category: "runtime",
        itemId: item.id,
        runId: run.id,
        projectId: item.projectId,
        title: `"${item.title}" has run ${Math.round(minutes)} min (budget ${max} min)`,
        why: "The runtime budget is exceeded. Mission Control does not stop running work; decide whether to let it continue or stop it.",
        evidence: [{ label: `Archon run ${run.id}`, url: this.runUrl(run.id) }],
        dedupeKey: `runtime:${run.id}`,
      },
      this.now(),
    );
  }

  /** Returns the decision key of a run held at GitHub's rate limit, which keeps its item active. */
  private async handleTerminal(
    item: WorkItem,
    run: ArchonRun,
    detail: Awaited<ReturnType<ArchonClient["runDetail"]>> | null,
    report: TickReport,
  ): Promise<string | undefined> {
    const nodes = detail?.run.nodes ?? [];
    const failingNode =
      detail?.run.terminal_record?.first_failed_node ??
      nodes.find((n) => n.state === "failed")?.node_id ??
      null;
    const error =
      detail?.run.terminal_record?.error ?? nodes.find((n) => n.state === "failed")?.error ?? null;
    const evidence: Evidence[] = [{ label: `Archon run ${run.id}`, url: this.runUrl(run.id) }];
    if (failingNode)
      evidence.push({ label: `failing node ${failingNode}`, detail: error ?? undefined });

    if (run.status === "cancelled") {
      const stoppedBy = this.d.db
        .query<{ kind: string }, [string]>(
          `SELECT kind FROM action_intents WHERE run_id = ? AND outcome = 'done'
           AND (kind = 'cancel-for-pause' OR (kind = 'abandon'
             AND (actor_kind = 'orchestrator' OR json_extract(params, '$.reason') = 'recovery')))`,
        )
        .get(run.id);
      if (stoppedBy) {
        this.d.queue.lifecycle(
          {
            type: "released",
            itemId: item.id,
            reason:
              stoppedBy.kind === "abandon"
                ? "run abandoned after a backup for recovery, work kept for adopt"
                : "paused by operator; run cancelled, work kept for adopt",
          },
          ORCHESTRATOR,
        );
        return;
      }
    }

    const policy = this.d.config.orchestrator.failurePolicy;
    const maxCost = this.d.config.orchestrator.budgets.perItemMaxCostUsd;
    // An automatic resume Archon did not accept (refused, in flight, unanswered) counts too, or a
    // run it never resumes would be retried forever.
    const unacceptedAutoResumes = intents(this.d.db, { itemId: item.id }).filter(
      (i) =>
        i.kind === "resume" &&
        (i.params.reason === RATE_LIMIT_RESUME || i.params.reason === PUBLISH_RESUME) &&
        i.outcome !== "done",
    ).length;
    const usedAutoResumes = item.autoResumes + unacceptedAutoResumes;
    const mayAutoResume =
      usedAutoResumes < policy.maxAutoResumes &&
      (maxCost === undefined || this.itemCost(item.id) < maxCost);
    const rateLimited = run.status === "failed" && isRateLimitFailure(error) && mayAutoResume;
    if (rateLimited) {
      const held = await this.resumeAfterRateLimit(item, run, usedAutoResumes, evidence, report);
      if (held) return held;
    }
    const workflowScope = run.status === "failed" && isWorkflowScopeFailure(error);
    if (run.status === "failed" && !workflowScope && !rateLimited) {
      const autonomy = autonomyActive(this.d.db, this.d.config, this.now());
      if (autonomy.active && this.isPublishFailure(failingNode) && mayAutoResume) {
        const resumed = await this.resumeAfterBackup(
          { itemId: item.id, runId: run.id },
          { reason: PUBLISH_RESUME },
          ORCHESTRATOR,
          run,
        );
        if (resumed.ok) {
          this.d.queue.lifecycle(
            { type: "autoResumed", itemId: item.id, runId: run.id },
            ORCHESTRATOR,
          );
          raiseDecision(
            this.d.db,
            {
              kind: "autonomous",
              category: "auto-resume",
              itemId: item.id,
              runId: run.id,
              projectId: item.projectId,
              title: `Resumed run ${run.id} after a publish-step failure`,
              why: `Node "${failingNode}" matches the publish-step policy and the item has used ${usedAutoResumes} of ${policy.maxAutoResumes} automatic resumes; Archon keeps the completed nodes and resumes from the failed one.`,
              evidence,
            },
            this.now(),
          );
          report.notes.push(`auto-resumed ${run.id}`);
          return;
        }
        // In flight elsewhere, or an answer that never came: Archon may be continuing the run, so
        // finishing the item would let a requeue adopt its branch as a second writer.
        if (resumed.contested || resumed.unknown) {
          report.notes.push(`resuming ${run.id} after a publish-step failure: ${resumed.error}`);
          return;
        }
        evidence.push({ label: "automatic resume refused", detail: resumed.error });
      }
    }

    const lastResume = intents(this.d.db, { runId: run.id }).find((i) => i.kind === "resume");
    const maybeContinuing =
      run.status === "failed" &&
      lastResume?.params.idempotencyKey === resumeKey(run) &&
      (lastResume.outcome === "skipped" || lastResume.outcome === "unknown");
    if (maybeContinuing) {
      evidence.push({
        label: "last resume",
        detail:
          lastResume.outcome === "skipped"
            ? "skipped: Archon answered that the run is already continuing in another process"
            : "unanswered: Archon may have accepted it and be continuing the run",
      });
    }

    const outcome =
      run.status === "completed" ? "succeeded" : run.status === "failed" ? "failed" : "cancelled";
    let artifacts: { files: string[] } | { error: string };
    try {
      artifacts = { files: (await this.d.archon.artifacts(run.id)).files.map((f) => f.path) };
    } catch (err) {
      artifacts = { error: (err as Error).message };
    }
    const completion = writeCompletionReport(
      this.d.db,
      { item, run, outcome, nodes, failingNode, error, artifacts },
      this.now(),
    );
    this.d.queue.lifecycle(
      { type: "finished", itemId: item.id, runId: run.id, outcome },
      ORCHESTRATOR,
    );
    await this.postStatusReport(item, completion);
    if (outcome !== "succeeded") {
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "failure",
          itemId: item.id,
          runId: run.id,
          projectId: item.projectId,
          title: workflowScope
            ? `"${item.title}" could not push: the credential lacks GitHub's workflow scope`
            : `"${item.title}" ${outcome === "failed" ? `failed${failingNode ? ` at ${failingNode}` : ""}` : "was cancelled outside Mission Control"}`,
          why: workflowScope
            ? workflowScopeRecovery({
                id: run.id,
                workingPath: run.working_path ?? null,
                branch: item.branch,
              })
            : maybeContinuing
              ? "The last resume of this run was skipped because Archon reported it already continuing in another process, or it was never answered, and the item's automatic resumes are used up. Archon may still be writing to the run's branch, so do not requeue yet: the next launch would adopt that branch as a second writer. Check the run in Archon; once it shows no continuation, resume the run, requeue the item, or drop it."
              : outcome === "failed"
                ? "The failure policy does not cover this failure (or its automatic resumes are used up). Resume the run, requeue the item (the next launch adopts this run's worktree and branch), or drop it."
                : "The run was cancelled without a Mission Control pause. Requeue the item to continue by adopting the run, or drop it.",
          evidence,
          dedupeKey: `failure:${run.id}:${endedAt(run)}`,
        },
        this.now(),
      );
    }
    return undefined;
  }

  /**
   * A run that failed on GitHub's rate limit does not fail its item: the item keeps its run and
   * slot, an open decision shows the hold, and while autonomy is active the run is resumed once
   * this process holds no rate-limit hold and the backoff since the failure or the last attempt
   * has passed (one minute, doubling per attempt, at most an hour). Each attempt, accepted or not, counts against
   * the failure policy's automatic resumes; once those or the item's cost budget are used up, or
   * the run cannot be backed up, the failure is handled like any other. Returns the decision key,
   * or null when the failure goes on to be handled.
   */
  private async resumeAfterRateLimit(
    item: WorkItem,
    run: ArchonRun,
    usedAutoResumes: number,
    evidence: Evidence[],
    report: TickReport,
  ): Promise<string | null> {
    const failedAt = endedAt(run);
    const key = `${RATE_LIMITED_RUN}${run.id}:${failedAt}`;
    const attempts = intents(this.d.db, { runId: run.id }).filter(
      (i) => i.kind === "resume" && i.params.reason === RATE_LIMIT_RESUME,
    );
    const since = Math.max(Date.parse(failedAt), ...attempts.map((i) => Date.parse(i.createdAt)));
    const wait = Math.min(
      RATE_LIMIT_RESUME_BASE_MS * 2 ** attempts.length,
      RATE_LIMIT_RESUME_MAX_MS,
    );
    const due = new Date(since + wait).toISOString();
    raiseDecision(
      this.d.db,
      {
        kind: "operator",
        category: "auto-resume",
        itemId: item.id,
        runId: run.id,
        projectId: item.projectId,
        title: `Run ${run.id} of "${item.title}" stopped at GitHub's rate limit; it is resumed, not failed`,
        why: `A node failed on GitHub's rate limit, a budget everything using the same GitHub identity shares. The item keeps its run and its slot. While autonomy is active, Mission Control resumes the run once it holds no rate-limit hold itself, at ${due} at the earliest; each further attempt waits twice as long, up to an hour. The item has used ${usedAutoResumes} of ${this.d.config.orchestrator.failurePolicy.maxAutoResumes} automatic resumes; once they or its cost budget are used up, the failure goes to an operator. Resume it here to go earlier.`,
        evidence,
        dedupeKey: key,
      },
      this.now(),
    );
    const autonomy = autonomyActive(this.d.db, this.d.config, this.now());
    const hold = this.d.github?.rateLimitHold() ?? null;
    const waitReason = !autonomy.active
      ? autonomy.reason
      : hold
        ? `rate-limit hold until ${hold}`
        : this.now() < Date.parse(due)
          ? `resume due ${due}`
          : null;
    if (waitReason) {
      report.notes.push(`run ${run.id} waits after GitHub's rate limit: ${waitReason}`);
      return key;
    }
    const resumed = await this.resumeAfterBackup(
      { itemId: item.id, runId: run.id },
      { reason: RATE_LIMIT_RESUME, attempt: attempts.length + 1 },
      ORCHESTRATOR,
      run,
    );
    if (!resumed.ok && resumed.unbacked) {
      evidence.push({ label: "automatic resume refused", detail: resumed.error });
      return null;
    }
    if (resumed.ok) {
      this.d.queue.lifecycle({ type: "autoResumed", itemId: item.id, runId: run.id }, ORCHESTRATOR);
      report.notes.push(`resumed ${run.id} after GitHub's rate limit`);
    } else
      report.notes.push(`resuming ${run.id} after GitHub's rate limit failed: ${resumed.error}`);
    return key;
  }

  /** Opt-in (`actions.statusReports`): one audited comment per completion report on the project's `statusIssue`. */
  private async postStatusReport(item: WorkItem, completion: CompletionReport): Promise<void> {
    const project = this.d.config.projects.find((p) => p.codebaseId === item.projectId);
    const github = this.d.github;
    if (!this.d.config.actions.statusReports || !project?.repo || !project.statusIssue) return;
    const target = `${project.repo}#${project.statusIssue}`;
    const refusal = this.d.config.access.readOnly
      ? READ_ONLY_REASON
      : readState(this.d.db).emergencyStop
        ? "emergency stop engaged"
        : !github?.canWrite
          ? "no GitHub write token configured"
          : null;
    const detail = { reportId: completion.id, itemId: item.id };
    if (refusal || !github) {
      audit(this.d.db, ORCHESTRATOR, "github.status-report", target, "refused", {
        ...detail,
        reason: refusal,
      });
      return;
    }
    try {
      await github.commentOnIssue(project.repo, project.statusIssue, statusReportBody(completion));
      audit(this.d.db, ORCHESTRATOR, "github.status-report", target, "ok", detail);
    } catch (err) {
      audit(this.d.db, ORCHESTRATOR, "github.status-report", target, "failed", {
        ...detail,
        error: (err as Error).message,
      });
    }
  }

  /**
   * Every gate becomes an operator decision listing its options, except one: on a run Mission
   * Control launched, while autonomy is active, the gate that would take the pull request out of
   * Draft is answered `finish`, so the pull request stays Draft. No other answer is ever sent.
   */
  private async syncGates(attention: AttentionItem[], report: TickReport): Promise<void> {
    const keep = new Set<string>();
    for (const a of attention) {
      if (a.kind === "usage_limit") continue;
      let key = `gate:${a.runId}:${a.occurrence ?? a.kind}`;
      const itemId =
        this.d.db
          .query<{ item_id: string | null }, [string]>("SELECT item_id FROM runs WHERE id = ?")
          .get(a.runId)?.item_id ?? null;
      const evidence: Evidence[] = [{ label: `Archon run ${a.runId}`, url: this.runUrl(a.runId) }];
      if (a.options?.length) evidence.push({ label: "Options", detail: optionIds(a).join(", ") });
      if (itemId && isDraftExitGate(a)) {
        const answer = await this.answerDraftExitGate(a, itemId, key, report);
        if (answer === null) continue;
        // Its own key: the gate's earlier decision may have been resolved when `finish` was sent.
        if (answer.stuck) key = `gate-stuck:${a.runId}:${a.occurrence}`;
        evidence.push({ label: `Automatic "${DRAFT_EXIT_FINISH}"`, detail: answer.why });
      }
      keep.add(key);
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "gate",
          itemId,
          runId: a.runId,
          title:
            a.kind === "unreadable"
              ? `Run ${a.runId} is paused and unreadable`
              : `${a.workflow} waits for an answer at ${a.node ?? "a gate"}`,
          why:
            a.message ??
            a.detail ??
            `Archon reports this run needs a human answer. Mission Control answers no gate on its own except "${DRAFT_EXIT_FINISH}" where a gate would take a pull request out of Draft.`,
          evidence,
          dedupeKey: key,
        },
        this.now(),
      );
    }
    for (const prefix of ["gate:", "gate-stuck:"])
      resolveByKeyPrefix(this.d.db, prefix, keep, "no longer waiting in Archon", this.now());
  }

  /**
   * Answers the Draft exit gate with `finish`, once per occurrence, and resolves the gate's
   * decision `gateKey` once sent. Returns null while no operator is needed, else why, for the
   * operator decision: the answer was not sent, or Archon still lists the gate
   * `GATE_STILL_LISTED_MS` after accepting it (`stuck`).
   */
  private async answerDraftExitGate(
    a: AttentionItem & { occurrence: string },
    itemId: string,
    gateKey: string,
    report: TickReport,
  ): Promise<{ stuck: boolean; why: string } | null> {
    const key = `gate-finish:${a.runId}:${a.occurrence}`;
    // Archon may still list a gate it has accepted an answer for; it is never answered twice.
    const answered = decisionByKey(this.d.db, key);
    if (answered) {
      if (this.now() - Date.parse(answered.at) < GATE_STILL_LISTED_MS) return null;
      return {
        stuck: true,
        why: `Archon accepted "${DRAFT_EXIT_FINISH}" at ${answered.at} and still lists this gate, so the run has not continued. Mission Control never answers a gate twice: check the run in Archon and answer or stop it there; this decision closes once Archon no longer lists the gate`,
      };
    }
    // Read now, not at the tick's start: an emergency stop engaged meanwhile stops the answer.
    if (!autonomyActive(this.d.db, this.d.config, this.now()).active)
      return {
        stuck: false,
        why: "sent only while autonomy is active and the emergency stop is clear; answer it yourself meanwhile",
      };
    const r = await this.act(
      "answer",
      "answer",
      { itemId, runId: a.runId },
      { occurrence: a.occurrence, choose: [DRAFT_EXIT_FINISH] },
      ORCHESTRATOR,
      () => this.d.archon.answer(a.runId, a.occurrence, undefined, [DRAFT_EXIT_FINISH]),
    );
    if (!r.ok) return { stuck: false, why: `not sent: ${r.error}` };
    raiseDecision(
      this.d.db,
      {
        kind: "autonomous",
        category: "gate",
        itemId,
        runId: a.runId,
        title: `Answered "${DRAFT_EXIT_FINISH}" at ${a.node ?? "the Draft gate"} of run ${a.runId}; its pull request stays Draft`,
        why: `The gate offers ${optionIds(a).join(", ")}. Mission Control answers this gate on its own and only ever with "${DRAFT_EXIT_FINISH}", which keeps the pull request Draft; taking it out of Draft, merging and every other gate stay with an operator.`,
        evidence: [{ label: `Archon run ${a.runId}`, url: this.runUrl(a.runId) }],
        dedupeKey: key,
      },
      this.now(),
    );
    const waiting = openDecisionByKey(this.d.db, gateKey);
    if (waiting)
      resolveDecision(
        this.d.db,
        waiting.id,
        "orchestrator",
        `Mission Control answered "${DRAFT_EXIT_FINISH}"`,
        this.now(),
      );
    report.notes.push(`answered ${DRAFT_EXIT_FINISH} at the Draft gate of ${a.runId}`);
    return null;
  }

  /**
   * One open decision per rate-limit hold of this process's GitHub client; it resolves when the
   * hold ends. The hold lives in memory: after a restart the first refused request sets it again.
   */
  private syncGitHubHold(): void {
    const hold = this.d.github?.rateLimitHold() ?? null;
    const keep = new Set<string>();
    if (hold) {
      const open = openByKeyPrefix(this.d.db, "github-rate-limit:")[0]?.dedupe_key;
      const key = open ?? `github-rate-limit:${new Date(this.now()).toISOString()}`;
      keep.add(key);
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "capacity",
          title: `GitHub rate limit: Mission Control sends no GitHub request until ${hold}`,
          why: "GitHub answered with a rate limit (core or secondary). Every GitHub read and write of Mission Control shares one client, so all of them wait, and launches wait with them; runs that fail on the limit are resumed afterwards, not failed. It resolves on its own. If it recurs, reduce the other users of the same GitHub identity, such as chat sessions and watch scripts.",
          evidence: [{ label: "Hold ends", detail: hold }],
          dedupeKey: key,
        },
        this.now(),
      );
    }
    resolveByKeyPrefix(this.d.db, "github-rate-limit:", keep, "the hold has ended", this.now());
  }

  /**
   * One decision per queued item the mandate refuses or asks to confirm. An operator confirms by
   * resolving the `mandate-confirm:` decision; dismissing a refusal does not lift it. Decisions of
   * items that are clear, paused or no longer queued resolve, and the item asks again when it
   * returns unconfirmed.
   */
  private syncMandates(): void {
    const keep = new Set<string>();
    for (const item of this.d.queue.items({ states: ["queued"] })) {
      if (item.paused) continue;
      const verdict = mandateVerdict(this.d.db, this.d.config, item);
      if (verdict.status === "clear") continue;
      const open = openByKeyPrefix(this.d.db, verdict.keyPrefix)[0]?.dedupe_key;
      if (open) {
        keep.add(open);
        continue;
      }
      const latest = latestByKeyPrefix(this.d.db, verdict.keyPrefix);
      if (latest && latest.resolvedBy !== ORCHESTRATOR.name) continue;
      const key = `${verdict.keyPrefix}${countByKeyPrefix(this.d.db, verdict.keyPrefix) + 1}`;
      keep.add(key);
      const project =
        this.d.config.projects.find((p) => p.codebaseId === item.projectId)?.name ?? item.projectId;
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "mandate",
          itemId: item.id,
          projectId: item.projectId,
          title:
            verdict.status === "refused"
              ? `"${item.title}" is outside ${project}'s mandate and is never launched`
              : `Confirm that "${item.title}" is inside ${project}'s mandate`,
          why:
            verdict.status === "refused"
              ? `${verdict.reason}. Drop the item, or correct projects[].mandate if a keyword is wrong; dismissing this decision does not lift the refusal.`
              : `${verdict.reason}. Dismissing this decision confirms it, and the item then launches like any other.`,
          evidence: verdict.evidence,
          dedupeKey: key,
        },
        this.now(),
      );
    }
    const gone = "the item is clear, paused or no longer queued";
    resolveByKeyPrefix(this.d.db, "mandate-refused:", keep, gone, this.now());
    resolveByKeyPrefix(this.d.db, "mandate-confirm:", keep, gone, this.now());
  }

  /**
   * Records each exhausted window once per reset, naming the work that continues; nothing is
   * cancelled. Without a reset time there is no period to key by, so an exhaustion keeps the key
   * it was first seen under for as long as the window keeps reading exhausted, judged by every
   * reading stored since, including those recorded while ticks were skipped, unless a usage-limit
   * report held it exhausted at both syncs: a dismissed decision stays dismissed, and the next
   * exhaustion raises a new one. The key lives in memory; after a restart an open decision is
   * picked up again, a dismissed one is raised anew. Once the window no longer reads exhausted,
   * admission lifts the hold and launches resume only through the autonomy gate in `tick`.
   */
  private syncCapacity(autonomyActive: boolean): void {
    const ctx = strategyContext(this.d.db, this.d.config, this.now());
    const keep = new Set<string>();
    const inFlight = this.d.queue.items({ states: ["active"] }).length;
    const windows = ctx?.windows ?? [];
    const unknownExhaustions = new Map<string, UnknownExhaustion>();
    for (const w of windows) {
      if (w.status !== "exhausted") continue;
      const key = w.resetAt
        ? `capacity-exhausted:${w.id}:${w.resetAt}`
        : this.unknownExhaustionKey(w);
      if (!w.resetAt)
        unknownExhaustions.set(w.id, {
          key,
          readingId: latestReadingId(this.d.db, w.id),
          heldByLimitReport: w.limitReached !== null,
        });
      keep.add(key);
      // It has no project, so users of every realm read it: the run stays on the Capacity page.
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "capacity",
          title: `${w.label} is exhausted; new work waits ${w.resetAt ? `until ${w.resetAt}` : "for its reset"}`,
          why: `${
            w.limitReached
              ? "Archon reported a run stopped at a provider usage limit; the Capacity page names it to those who may see it."
              : `The latest ${w.source} reading shows ${w.usedPercent}% used.`
          } Running work is not cancelled: its worktree and branch are its checkpoint, and nothing new starts until the reset. ${inFlight} item(s) in flight continue. ${
            w.resetAt
              ? "After the reset launches resume only while autonomy is active; the window then counts as unknown until a fresh reading arrives."
              : UNKNOWN_RESET_ADVICE
          }`,
          evidence: w.limitReached ? [{ label: "Capacity", url: "/capacity" }] : [],
          dedupeKey: key,
        },
        this.now(),
      );
    }
    this.unknownExhaustions = unknownExhaustions;
    const resume = autonomyActive
      ? "launches resume while autonomy is active"
      : "autonomy is not active, nothing starts automatically";
    for (const w of windows)
      resolveByKeyPrefix(
        this.d.db,
        `capacity-exhausted:${w.id}:`,
        keep,
        w.status === "exhausted"
          ? "still exhausted; replaced by the record for its current reset"
          : `no longer exhausted; ${resume}`,
        this.now(),
      );
    resolveByKeyPrefix(
      this.d.db,
      "capacity-exhausted:",
      keep,
      "the window is no longer configured",
      this.now(),
    );
  }

  private unknownExhaustionKey(w: WindowState): string {
    const prefix = `capacity-exhausted:${w.id}:unknown:`;
    const seen = this.unknownExhaustions.get(w.id);
    if (
      seen &&
      ((seen.heldByLimitReport && w.limitReached) ||
        !leftExhaustionSince(this.d.db, w.id, seen.readingId))
    )
      return seen.key;
    return (
      openByKeyPrefix(this.d.db, prefix)[0]?.dedupe_key ??
      `${prefix}${new Date(this.now()).toISOString()}`
    );
  }

  private classify(run: ArchonRun, attention: AttentionItem[] | null): Classification {
    return classifyRun(run, attention, this.now(), this.d.config.orchestrator.staleRunAfterMinutes);
  }

  /**
   * Orphaned runs are offered the documented recovery, and silent ones are named; only
   * `recoverOwnerDiedRuns` acts, and only when enabled. A waiting run is never either.
   */
  private syncRunHealth(runs: ArchonRun[], attention: AttentionItem[] | null): void {
    const stale = this.d.config.orchestrator.staleRunAfterMinutes;
    const ownerDied = new Set<string>();
    const silent = new Set<string>();
    for (const run of runs) {
      if (run.status !== "running") continue;
      const c = this.classify(run, attention);
      const evidence: Evidence[] = [
        { label: `Archon run ${run.id}`, url: this.runUrl(run.id) },
        { label: `class ${c.class}`, detail: c.evidence.join("; ") },
      ];
      if (c.class === "orphaned") {
        const key = `owner-died:${run.id}`;
        ownerDied.add(key);
        const itemId = itemIdFromMessage(run.user_message);
        raiseDecision(
          this.d.db,
          {
            kind: "operator",
            category: "owner-died",
            runId: run.id,
            itemId,
            projectId: run.codebase_id,
            title: `Run ${run.id} (${run.workflow_name}) has no live owner`,
            why: `Archon reports the run's owner as unreachable; its status stays 'running' until someone acts. ${
              itemId
                ? "Recovery: Recover run backs up the run completely, abandons it and releases its item, whose next launch adopts the branch (Recovery runbook)."
                : "No Mission Control item launched it, so nothing adopts its branch: Abandon run backs it up completely and abandons it; continue its work by hand from the kept branch (Recovery runbook)."
            }`,
            evidence,
            dedupeKey: key,
          },
          this.now(),
        );
        continue;
      }
      const quiet =
        c.class === "silent-but-alive" ||
        (c.class === "unknown" && c.idleMinutes !== null && c.idleMinutes > stale);
      if (!quiet) continue;
      const key = `stale:${run.id}`;
      silent.add(key);
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "recovery",
          runId: run.id,
          itemId: itemIdFromMessage(run.user_message),
          projectId: run.codebase_id,
          title: `Run ${run.id} shows no activity for ${c.idleMinutes} min`,
          why:
            c.class === "silent-but-alive"
              ? `Running with no activity beyond ${stale} min, but Archon reports its owner alive, as during a long test suite. This is a warning only; Mission Control does not act on it.`
              : `Running with no activity beyond ${stale} min and owner state "${run.owner_observation ?? "unknown"}". Mission Control does not act while the owner is unknown. Inspect it; if the owner is gone, follow the recovery runbook.`,
          evidence,
          dedupeKey: key,
        },
        this.now(),
      );
    }
    resolveByKeyPrefix(
      this.d.db,
      "owner-died:",
      ownerDied,
      "run no longer running without an owner",
      this.now(),
    );
    resolveByKeyPrefix(this.d.db, "stale:", silent, "run active again or finished", this.now());
  }

  /**
   * Opt-in (`orchestrator.recovery.autoAdopt`): an active item whose orphaned run has had an open
   * owner-died decision for `ownerDeadMinutes` is backed up and abandoned; `handleTerminal` then
   * releases it and the next launch adopts the run. Each run gets one attempt: a failed backup or
   * abandon is added to the owner-died decision and left to the operator.
   */
  private async recoverOwnerDiedRuns(
    runs: Map<string, ArchonRun>,
    attention: AttentionItem[] | null,
    report: TickReport,
  ): Promise<void> {
    const { autoAdopt, ownerDeadMinutes } = this.d.config.orchestrator.recovery;
    if (!autoAdopt) return;
    for (const item of this.d.queue.items({ states: ["active"] })) {
      // The backup is written before the abandon, so autonomy is read again for every run.
      const autonomy = autonomyActive(this.d.db, this.d.config, this.now());
      if (!autonomy.active) {
        report.notes.push(`owner-died recovery stopped: ${autonomy.reason}`);
        return;
      }
      const run = item.currentRunId ? runs.get(item.currentRunId) : undefined;
      if (!run || this.classify(run, attention).class !== "orphaned") continue;
      const decision = openDecisionByKey(this.d.db, `owner-died:${run.id}`);
      if (!decision || this.now() - Date.parse(decision.at) < ownerDeadMinutes * 60_000) continue;
      const attempted =
        decision.evidence.some((e) => e.label === AUTO_RECOVERY_SKIPPED) ||
        this.d.db
          .query<{ id: string }, [string]>(
            "SELECT id FROM action_intents WHERE kind = 'abandon' AND run_id = ? AND actor_kind = 'orchestrator'",
          )
          .get(run.id);
      if (attempted) continue;
      const r = await this.abandonAfterBackup(
        { itemId: item.id, runId: run.id },
        { reason: "owner-died recovery" },
        ORCHESTRATOR,
        `Archon has reported no live owner for run ${run.id} since ${decision.at}, longer than orchestrator.recovery.ownerDeadMinutes (${ownerDeadMinutes}), and orchestrator.recovery.autoAdopt is on. Once Archon reports the run cancelled, the item is released and the next launch adopts its worktree and branch.`,
      );
      if (r.ok) report.notes.push(`abandoned ${run.id} after a backup; its item is adopted next`);
      else if (!r.contested)
        appendEvidence(this.d.db, decision, { label: AUTO_RECOVERY_SKIPPED, detail: r.error });
    }
  }

  /**
   * One decision per project and competing workflow, one per project for merges outside Mission
   * Control, and, while autonomy is active, one per project for any other unmarked launch. Each
   * resolves once the lookback holds no such run; dismissing one does not lift the hold.
   */
  private syncOutsideLaunches(autonomyActive: boolean): void {
    const hours = this.d.config.orchestrator.competingLookbackHours;
    const keep = new Set<string>();
    const evidence = (runs: OutsideRun[]): Evidence[] =>
      runs.map((r) => ({
        label: `Archon run ${r.id}`,
        url: this.runUrl(r.id),
        detail: `${r.workflow}, ${r.status}, started ${r.startedAt}`,
      }));
    /** A resolved key is never raised again, so each new episode is keyed by its newest run. */
    const raise = (prefix: string, runs: OutsideRun[], d: (run: OutsideRun) => NewDecision) => {
      const [run] = runs;
      if (!run) return;
      const open = openByKeyPrefix(this.d.db, prefix)[0]?.dedupe_key;
      if (open) return keep.add(open);
      keep.add(`${prefix}${run.id}`);
      raiseDecision(this.d.db, { ...d(run), dedupeKey: `${prefix}${run.id}` }, this.now());
    };
    for (const [projectId, outside] of outsideLaunches(this.d.db, this.d.config, this.now())) {
      const name =
        this.d.config.projects.find((p) => p.codebaseId === projectId)?.name ?? projectId;
      for (const workflow of new Set(outside.competing.map((r) => r.workflow))) {
        const runs = outside.competing.filter((r) => r.workflow === workflow);
        raise(`competing:${projectId}:${workflow}:`, runs, (run) => ({
          kind: "operator",
          category: "launch",
          projectId,
          runId: run.id,
          title: `${workflow} launches work in ${name} outside Mission Control`,
          why: `Run ${run.id} of ${workflow} started ${run.startedAt}. Two schedulers on one project start duplicate rounds, and ${workflow} can take pull requests out of draft, so Mission Control launches nothing in ${name} while such a run is open or started within ${hours} h. Disable its Archon trigger binding for this project; Mission Control never changes Archon.`,
          evidence: evidence(runs),
        }));
      }
      raise(`merge-outside:${projectId}:`, outside.merges, (run) => ({
        kind: "operator",
        category: "launch",
        projectId,
        runId: run.id,
        title: `Merges happen in ${name} outside Mission Control`,
        why: `Run ${run.id} of ${run.workflow} started ${run.startedAt}. Mission Control never merges and never triggers ${run.workflow}; it only reports that it runs. Disable its trigger binding if merges in ${name} should stay manual.`,
        evidence: evidence(outside.merges),
      }));
      const foreignPrefix = `foreign-launcher:${projectId}:`;
      if (autonomyActive || openByKeyPrefix(this.d.db, foreignPrefix).length > 0)
        raise(foreignPrefix, outside.foreign, (run) => ({
          kind: "operator",
          category: "launch",
          projectId,
          runId: run.id,
          title: `Run ${run.id} (${run.workflow}, started ${run.startedAt}) in ${name} was not launched by Mission Control`,
          why: `The run carries no Mission Control item marker and no launch intent, so another launcher (an Archon trigger binding, the CLI, a chat session or the web UI) is active on ${name}. Autonomous launches in ${name} wait until no such run is open or started within ${hours} h; other projects continue, and an operator may still start items here. Stop the other launcher before relying on Mission Control here.`,
          evidence: evidence(outside.foreign),
        }));
    }
    const gone = `no such run open or started within ${hours} h`;
    resolveByKeyPrefix(this.d.db, "competing:", keep, gone, this.now());
    resolveByKeyPrefix(this.d.db, "merge-outside:", keep, gone, this.now());
    resolveByKeyPrefix(this.d.db, "foreign-launcher:", keep, gone, this.now());
  }

  private storedRun(runId: string): ArchonRun | null {
    const row = this.d.db
      .query<{ data: string }, [string]>("SELECT data FROM runs WHERE id = ?")
      .get(runId);
    return row ? (JSON.parse(row.data) as ArchonRun) : null;
  }

  /**
   * Archon refuses an answer to a gate with options unless `choose` names one of them, and one
   * that chooses from a gate without options. Checked against the gate as the last tick read it.
   */
  private answerChoice(action: Extract<OperatorAction, { type: "answer" }>): string[] | undefined {
    const gate = this.lastAttention()?.find(
      (a) => a.runId === action.runId && a.occurrence === action.occurrence,
    );
    const ids = gate ? optionIds(gate) : [];
    if (action.choose === undefined) {
      if (ids.length > 0)
        throw new ActionError(`choose one of this gate's options: ${ids.join(", ")}`);
      if (!action.text) throw new ActionError("this gate is answered with text");
      return undefined;
    }
    if (!gate)
      throw new ActionError(
        `"${action.choose}" cannot be chosen: run ${action.runId} no longer waits at occurrence ${action.occurrence}, or its options could not be read; reload Decisions after the next tick`,
      );
    if (!ids.includes(action.choose))
      throw new ActionError(
        ids.length > 0
          ? `"${action.choose}" is not one of this gate's options: ${ids.join(", ")}`
          : `"${action.choose}" cannot be chosen: Archon lists no options for this gate`,
      );
    return [action.choose];
  }

  /** The attention list as the last tick read it; null when that read failed. */
  private lastAttention(): AttentionItem[] | null {
    const s = getSnapshot<AttentionItem[]>(this.d.db, "archon:attention");
    return s && !s.error ? s.data : null;
  }

  /**
   * One entry of the recovery log: an audit entry `recovery.<action>` on the run, with the run's
   * class, the backup and its manifest hash, and the outcome.
   */
  private logRecovery(
    actor: Actor,
    action: RecoveryAction,
    runId: string,
    outcome: RecoveryOutcome,
    detail: Record<string, unknown>,
    live?: ArchonRun,
  ): void {
    const run = live ?? this.storedRun(runId);
    const c = run ? this.classify(run, this.lastAttention()) : null;
    audit(this.d.db, actor, `recovery.${action}`, runId, outcome, {
      projectId: run?.codebase_id ?? null,
      class: c?.class ?? "unknown",
      classEvidence: c?.evidence ?? ["run not known to Mission Control"],
      ...detail,
    });
  }

  /**
   * Writes the complete backup of a run into the data volume before an intervention: its
   * uncommitted work, unpushed commits, artifacts and record (`live`, else read from Archon now).
   * Checkouts and artifacts are only read, through the worktree mount.
   */
  private async backupForIntervention(
    runId: string,
    opts: { live?: ArchonRun; worktreeOptional?: boolean; reuseAfterEnd?: boolean } = {},
  ): Promise<StopBackup> {
    try {
      const stored = this.storedRun(runId);
      const record =
        opts.live ??
        (await this.d.archon.runDetail(runId).then(
          (d) => d.run,
          (err: Error) => {
            if (!stored)
              throw new Error(
                `run ${runId} could not be read from Archon (${err.message}) and is not known to Mission Control`,
              );
            return { ...stored, nodes: null, detailError: err.message };
          },
        ));
      const entry = inventoryEntry(
        {
          id: runId,
          status: record.status,
          working_path: record.working_path ?? stored?.working_path ?? null,
          owner_observation: record.owner_observation ?? null,
        },
        this.d.config.archon,
      );
      const earlier = latestBackup(this.d.config.dataDir, runId);
      // A run that has ended changes no more, so a backup taken since still holds all of it.
      const ended = record.completed_at;
      if (
        opts.reuseAfterEnd &&
        ended &&
        earlier &&
        Date.parse(earlier.manifest.createdAt) > Date.parse(ended)
      )
        return { ok: true, ...earlier };
      const backup = backupRun(
        entry,
        this.d.config.dataDir,
        {
          record,
          worktreeOptional: opts.worktreeOptional,
          repository:
            earlier?.manifest.gitDir && earlier.manifest.branch
              ? { gitDir: earlier.manifest.gitDir, branch: earlier.manifest.branch }
              : null,
        },
        new Date(this.now()),
      );
      return { ok: true, ...backup };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  /**
   * Sends an abandon only after the run's complete backup, and records the backup on the intent,
   * the audit entry, the recovery log and an autonomous recovery decision. Archon's own UI stays
   * the way to abandon without a backup. An abandon whose outcome stayed unknown frees its key once
   * Archon still reports the run unfinished.
   */
  private async abandonAfterBackup(
    target: { itemId: string | null; runId: string },
    params: Record<string, unknown>,
    actor: Actor,
    why: string,
    live?: ArchonRun,
  ): Promise<
    (Extract<ActResult, { ok: true }> & { backup: string }) | Extract<ActResult, { ok: false }>
  > {
    const runId = target.runId;
    const key = `abandon:${runId}`;
    const available = this.availability("abandon");
    const current =
      live ??
      (available.ok
        ? await this.d.archon.runDetail(runId).then(
            (d) => d.run,
            () => undefined,
          )
        : undefined);
    if (current && !TERMINAL_STATUSES.has(current.status))
      releaseUnknown(
        this.d.db,
        key,
        `Archon still reports run ${runId} ${current.status}, so the abandon did not take effect`,
        this.now(),
      );
    const backup = available.ok ? await this.backupForIntervention(runId, { live: current }) : null;
    if (!backup?.ok) {
      const reason = backup
        ? `no backup possible: ${backup.reason}; Mission Control abandons only after a backup. Back up by hand and abandon in Archon if you accept the loss`
        : available.reason;
      audit(this.d.db, actor, "archon.abandon", runId, "refused", { ...params, reason });
      this.logRecovery(actor, "abandon", runId, "refused", { ...params, reason }, current);
      return { ok: false, error: reason, status: null };
    }
    const r = await this.act(
      "abandon",
      "abandon",
      target,
      { ...params, ...backupDetail(backup), idempotencyKey: key },
      actor,
      () => this.d.archon.abandon(runId),
    );
    if (!r.ok) return r;
    raiseDecision(
      this.d.db,
      {
        kind: "autonomous",
        category: "recovery",
        itemId: target.itemId,
        runId,
        projectId:
          this.d.db
            .query<{ codebase_id: string | null }, [string]>(
              "SELECT codebase_id FROM runs WHERE id = ?",
            )
            .get(runId)?.codebase_id ?? null,
        title: `Abandoned run ${runId} after backing it up`,
        why,
        evidence: [
          { label: `Archon run ${runId}`, url: this.runUrl(runId) },
          { label: "backup", detail: describeBackup(backup) },
        ],
      },
      this.now(),
    );
    return { ...r, backup: describeBackup(backup) };
  }

  /**
   * A cancel never waits on a backup: it records the backup or why there is none, and goes ahead.
   * Returns the cancel's result and how the backup went, for the operator's message.
   */
  private async cancelAfterBackup(
    itemId: string,
    runId: string,
    params: Record<string, unknown>,
    actor: Actor,
  ): Promise<{ r: ActResult; backup: string }> {
    const backup = await this.backupForIntervention(runId);
    const detail = { ...params, ...backupDetail(backup) };
    const r = await this.act("cancel-for-pause", "cancel", { itemId, runId }, detail, actor, () =>
      this.d.archon.cancel(runId),
    );
    return {
      r,
      backup: backup.ok
        ? `backed up to ${describeBackup(backup)}`
        : `not backed up: ${backup.reason}`,
    };
  }

  /**
   * Every resume: only of a run Archon reports failed, keyed by its live run. A resume whose outcome
   * stayed unknown frees the key once Archon still reports the same failure, since that resume never
   * took effect. The complete backup comes first; without it the resume is refused (`unbacked`).
   */
  private async resumeAfterBackup(
    target: { itemId: string | null; runId: string },
    params: Record<string, unknown>,
    actor: Actor,
    live: ArchonRun,
  ): Promise<
    | (Extract<ActResult, { ok: true }> & { backup: string })
    | (Extract<ActResult, { ok: false }> & { unbacked?: true })
  > {
    const refused = (reason: string) => {
      audit(this.d.db, actor, "archon.resume", live.id, "refused", { ...params, reason });
      this.logRecovery(actor, "resume", live.id, "refused", { ...params, reason }, live);
      return { ok: false, error: reason, status: null } as const;
    };
    const available = this.availability("resume");
    if (!available.ok) return refused(available.reason);
    if (live.status !== "failed")
      return refused(
        `run ${live.id} is ${live.status}; Archon resumes only failed runs, so nothing was sent`,
      );
    const key = resumeKey(live);
    releaseUnknown(
      this.d.db,
      key,
      `Archon still reports run ${live.id} failed at ${live.completed_at}, so the resume did not take effect`,
      this.now(),
    );
    // An operator's resume may follow a hand edit of the worktree, so it gets a fresh backup.
    const backup = await this.backupForIntervention(live.id, {
      live,
      reuseAfterEnd: actor.kind === "orchestrator",
    });
    if (!backup.ok)
      return {
        ...refused(
          `no backup possible: ${backup.reason}; Mission Control resumes a run only after a complete backup`,
        ),
        unbacked: true,
      };
    const r = await this.act(
      "resume",
      "resume",
      target,
      { ...params, ...backupDetail(backup), idempotencyKey: key },
      actor,
      () => this.d.archon.resume(live.id),
    );
    if (!r.ok) return r;
    this.relinkResumed(target.itemId, live.id, actor);
    return { ...r, backup: describeBackup(backup) };
  }

  /** An item waiting on its failed run's decision is running again once Archon accepted a resume. */
  private relinkResumed(itemId: string | null, runId: string, actor: Actor): void {
    if (!itemId) return;
    const item = this.d.queue.item(itemId);
    if (item.state === "needs_decision" && item.currentRunId === runId)
      this.d.queue.lifecycle(
        { type: "started", itemId, runId, conversationId: item.conversationId ?? "" },
        actor,
      );
  }

  private itemOfRun(runId: string): string | null {
    return (
      this.d.db
        .query<{ item_id: string | null }, [string]>("SELECT item_id FROM runs WHERE id = ?")
        .get(runId)?.item_id ?? null
    );
  }

  /**
   * The controlled continuation of an orphaned, failed or cancelled run. Archon is read again
   * first; a run that waits, whose owner is alive or unknown, or that has an intent in flight is
   * left alone. The complete backup comes before the resume, the abandon that precedes an adopt,
   * or the requeue whose launch adopts. Resumes go through Archon's API, so Archon continues the
   * run detached from this process, and never with `--force`.
   */
  private async recover(runId: string, actor: Actor): Promise<string> {
    let run: RunDetail["run"];
    let attention: AttentionItem[];
    try {
      [run, attention] = await Promise.all([
        this.d.archon.runDetail(runId).then((d) => d.run),
        this.d.archon.attention().then((a) => a.items),
      ]);
    } catch (err) {
      const reason = `Archon could not be read, so a live owner or a continuation in flight cannot be ruled out: ${(err as Error).message}`;
      this.logRecovery(actor, "recover", runId, "refused", { reason });
      throw new ActionError(reason);
    }
    const c = this.classify(run, attention);
    const refused = (
      action: RecoveryAction,
      reason: string,
      detail: Record<string, unknown> = {},
    ) => {
      this.logRecovery(actor, action, runId, "refused", { reason, ...detail }, run);
      return new ActionError(reason);
    };
    if (c.class !== "orphaned" && !(c.class === "ended" && run.status !== "completed"))
      throw refused(
        "recover",
        `run ${runId} is ${c.class === "ended" ? "completed" : c.class} (${c.evidence.join("; ")}); only an orphaned, failed or cancelled run is recovered`,
      );
    const inFlight = openIntents(this.d.db).find(
      (i) => i.runId === runId || i.params.adoptRunId === runId,
    );
    if (inFlight)
      throw refused(
        "recover",
        `skipped, in flight: intent ${inFlight.id} (${inFlight.kind}) on run ${runId} has no outcome yet`,
      );
    const itemId = this.itemOfRun(runId);
    const item = itemId ? this.d.queue.item(itemId) : null;
    const check = withAdopter(
      recoveryCheck(
        {
          id: runId,
          status: run.status,
          working_path: run.working_path ?? null,
          owner_observation: run.owner_observation ?? null,
        },
        run.nodes,
        this.d.config.archon,
        this.d.config.dataDir,
      ),
      run,
      item,
    );
    const decided = { verdict: check.verdict, reasons: check.reasons };
    if (check.verdict === "manual")
      throw refused(
        "recover",
        `run ${runId} needs a manual recovery: ${check.reasons.join("; ")}`,
        decided,
      );

    if (check.verdict === "resumable") {
      const r = await this.resumeAfterBackup(
        { itemId, runId },
        { reason: "recovery", ...decided },
        actor,
        run,
      );
      if (!r.ok) throw new ActionError(r.error);
      return `resume sent for run ${runId} after a complete backup to ${r.backup}; Archon continues it detached and skips its completed nodes`;
    }
    if (run.status === "running") {
      const r = await this.abandonAfterBackup(
        { itemId, runId },
        { reason: "recovery", ...decided },
        actor,
        `${actor.name} recovered the orphaned run: it was backed up completely and abandoned. Once Archon reports it cancelled, its item is released and the next launch adopts its branch.`,
        run,
      );
      if (!r.ok) throw new ActionError(r.error);
      return `run ${runId} backed up to ${r.backup} and abandoned; its item is released once Archon reports it cancelled, and the next launch adopts its branch`;
    }
    const backup = await this.backupForIntervention(runId, { live: run, worktreeOptional: true });
    if (!backup.ok)
      throw refused(
        "adopt",
        `no backup possible: ${backup.reason}; Mission Control recovers a run only after a complete backup`,
        decided,
      );
    const detail = { ...decided, ...backupDetail(backup) };
    // withAdopter returned `adopt` only for an item that waits on this run.
    this.d.queue.apply({ type: "requeue", itemId: itemId as string }, actor);
    this.logRecovery(actor, "recover", runId, "ok", { ...detail, requeued: itemId }, run);
    return `requeued ${itemId} after a complete backup to ${describeBackup(backup)}; its next launch adopts run ${runId}`;
  }

  // ---- Operator actions -----------------------------------------------------------------

  async operatorAction(action: OperatorAction, actor: Actor): Promise<string> {
    if (actor.kind !== "operator") throw new ActionError("operator role required");
    switch (action.type) {
      case "start": {
        const entry = this.view(true).entries.find((e) => e.item.id === action.itemId);
        if (!entry) throw new ActionError("item is not queued");
        if (this.launching.has(entry.item.id))
          throw new ActionError("a launch of this item is already in progress");
        // Read by everyone who sees the item, so work of other projects stays unnamed.
        const reasons = texts(
          redact(operatorStartReasons(entry), (p) => p === entry.item.projectId),
        );
        const overridable = strategyOverridable(entry);
        if (reasons.length > 0 && !(overridable && action.overrideStrategy))
          throw new ActionError(
            `cannot start now: ${reasons.join("; ")}${overridable ? "; start with the strategy override to decide otherwise" : ""}`,
          );
        if (overridable)
          audit(this.d.db, actor, "strategy.override", entry.item.id, "ok", {
            mode: readStrategy(this.d.db).mode,
            reasons,
          });
        const started = await this.launch(entry, actor);
        if (!started.launched)
          throw new ActionError(started.refusal ?? "launch failed; see decisions");
        return `launched ${entry.item.id}`;
      }
      case "pauseRunning": {
        if (!action.confirm)
          throw new ActionError(
            "pausing a running item cancels its Archon run and must be confirmed",
          );
        const item = this.d.queue.item(action.itemId);
        this.d.queue.apply(
          { type: "pause", itemId: item.id, paused: true, confirmRunning: true },
          actor,
        );
        if (item.state !== "active" || !item.currentRunId) return "paused";
        const runId = item.currentRunId;
        const { r, backup } = await this.cancelAfterBackup(item.id, runId, {}, actor);
        if (!r.ok) {
          throw new ActionError(
            r.status === 409
              ? `Archon could not stop run ${runId}: ${r.error}. If its owner died, use the recovery runbook (back up, abandon, adopt).`
              : r.error,
          );
        }
        return `paused ${item.id}; run ${runId} cancelled, its worktree and branch stay for the next launch to adopt; ${backup}`;
      }
      case "recover":
        if (!action.confirm) throw new ActionError("recovering a run must be confirmed");
        return this.recover(action.runId, actor);
      case "resume":
      case "abandon":
      case "approve":
      case "reject":
      case "answer":
        return this.runAction(action, actor);
      case "requeue": {
        this.d.queue.apply({ type: "requeue", itemId: action.itemId }, actor);
        if (action.decisionId)
          resolveDecision(this.d.db, action.decisionId, actor.name, "requeued", this.now());
        return `requeued ${action.itemId}`;
      }
      case "dismissDecision":
        resolveDecision(
          this.d.db,
          action.decisionId,
          actor.name,
          action.note || "dismissed",
          this.now(),
        );
        audit(this.d.db, actor, "decision.dismiss", action.decisionId, "ok", { note: action.note });
        return "decision resolved";
      case "cancelLaunchedRuns": {
        if (!action.confirm)
          throw new ActionError("cancelling every Mission Control run must be confirmed");
        const results: string[] = [];
        for (const item of this.d.queue.items({ states: ["active"] })) {
          if (!item.currentRunId) continue;
          const runId = item.currentRunId;
          this.d.queue.apply(
            { type: "pause", itemId: item.id, paused: true, confirmRunning: true },
            actor,
          );
          const { r, backup } = await this.cancelAfterBackup(
            item.id,
            runId,
            { reason: "emergency stop" },
            actor,
          );
          results.push(`${runId}: ${r.ok ? "cancelled" : r.error} (${backup})`);
        }
        return results.length ? results.join("; ") : "no Mission Control runs were active";
      }
    }
  }

  private async runAction(
    action: Exclude<Extract<OperatorAction, { runId: string }>, { type: "recover" }>,
    actor: Actor,
  ): Promise<string> {
    const itemId = this.itemOfRun(action.runId);
    const target = { runId: action.runId, itemId };
    let r: ActResult;
    switch (action.type) {
      case "resume": {
        let live: ArchonRun;
        try {
          live = (await this.d.archon.runDetail(action.runId)).run;
        } catch (err) {
          throw new ActionError(
            `run ${action.runId} could not be read from Archon, so it is neither backed up nor resumed: ${(err as Error).message}`,
          );
        }
        const resumed = await this.resumeAfterBackup(target, {}, actor, live);
        if (resumed.ok)
          return `resume sent for run ${action.runId} after a complete backup to ${resumed.backup}`;
        r = resumed;
        break;
      }
      case "abandon": {
        if (!action.confirm) throw new ActionError("abandoning a run must be confirmed");
        const abandoned = await this.abandonAfterBackup(
          target,
          {},
          actor,
          `${actor.name} abandoned the run after Mission Control backed it up. Its branch stays in Archon; ${itemId ? "requeue the item to adopt it" : "no item owns the run, so nothing adopts it"}.`,
        );
        if (abandoned.ok)
          return `abandon sent for run ${action.runId}; backed up to ${abandoned.backup}`;
        r = abandoned;
        break;
      }
      case "approve":
        r = await this.act(
          "approve",
          "approve",
          target,
          { comment: action.comment ?? null },
          actor,
          () => this.d.archon.approve(action.runId, action.comment),
        );
        break;
      case "reject":
        r = await this.act(
          "reject",
          "reject",
          target,
          { reason: action.reason ?? null },
          actor,
          () => this.d.archon.reject(action.runId, action.reason),
        );
        break;
      case "answer": {
        const choose = this.answerChoice(action);
        r = await this.act(
          "answer",
          "answer",
          target,
          { occurrence: action.occurrence, ...(choose ? { choose } : {}) },
          actor,
          () => this.d.archon.answer(action.runId, action.occurrence, action.text, choose),
        );
        break;
      }
    }
    if (!r.ok) throw new ActionError(r.error);
    return `${action.type} sent for run ${action.runId}`;
  }
}
