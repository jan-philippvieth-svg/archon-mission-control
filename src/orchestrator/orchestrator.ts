// Coordinates existing Archon workflows for the queue. It never runs agents itself: every
// action is one Archon API call, written as an intent first, audited, and limited by mode,
// emergency stop, compatibility, budgets and admission.
import type { ArchonClient } from "../archon/client.ts";
import { ArchonError } from "../archon/client.ts";
import { actionAvailable, type CompatReport, type OperationId } from "../archon/compat.ts";
import type { ArchonRun, AttentionItem } from "../archon/types.ts";
import { unverifiedForSha } from "../ci/ledger.ts";
import type { CiMonitor } from "../ci/monitor.ts";
import type { Config } from "../config/schema.ts";
import type { GitHubClient } from "../github/client.ts";
import { planDraftActions } from "../github/draft-guard.ts";
import type { HealthAssessment } from "../health/monitor.ts";
import { log } from "../log.ts";
import type { Queue, WorkItem } from "../queue/queue.ts";
import { STRATEGY_PREFIX } from "../scheduler/admission.ts";
import {
  latestReadingId,
  leftExhaustionSince,
  readStrategy,
  refreshOfficialReadings,
  type WindowState,
} from "../scheduler/capacity.ts";
import { type Actor, audit, ORCHESTRATOR } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import { getSnapshot } from "../store/snapshots.ts";
import {
  type Evidence,
  hasDecision,
  openByKeyPrefix,
  raiseDecision,
  resolveByKeyPrefix,
  resolveDecision,
} from "./decisions.ts";
import {
  beginIntent,
  completeIntent,
  getIntent,
  type Intent,
  type IntentKind,
  openIntents,
} from "./intents.ts";
import {
  buildQueueView,
  isTerminal,
  type QueueEntry,
  type QueueView,
  strategyContext,
} from "./planner.ts";
import {
  ITEM_MARKER,
  itemIdFromMessage,
  type Poller,
  type PullWithChecks,
  recordRun,
} from "./poller.ts";
import { writeCompletionReport } from "./reports.ts";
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
  | { type: "approve"; runId: string; comment?: string }
  | { type: "reject"; runId: string; reason?: string }
  | { type: "answer"; runId: string; occurrence: string; text: string }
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
  private readonly launching = new Set<string>();
  /** The decision key of each window's ongoing exhaustion without a reset time. */
  private unknownExhaustions = new Map<string, UnknownExhaustion>();

  constructor(private readonly d: OrchestratorDeps) {}

  private now(): number {
    return this.d.clock();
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
    return [...new Set(reasons)];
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
          e.admission.reasons.push(`item cost budget used ($${spent.toFixed(2)} of $${maxCost})`);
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
      return report;
    }
    this.ticking = true;
    try {
      const ttl = this.d.config.orchestrator.tickSeconds * 3 * 1000;
      if (!acquireLease(this.d.db, this.d.instanceId, ttl, this.now())) {
        report.notes.push("another instance holds the orchestrator lease");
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
      const runs = new Map(archon.runs.map((r) => [r.id, r]));
      await this.reconcileIntents(runs, report);
      await this.syncItems(runs, report);
      this.syncGates(archon.attention);
      this.syncCapacity(report.autonomy.active);
      this.syncRunHealth(archon.runs);
      if (!this.d.config.access.readOnly && !readState(this.d.db).emergencyStop)
        await this.enforceDrafts(report);
      if (report.autonomy.active) {
        const launched = await this.launchNext(ORCHESTRATOR);
        report.launched = launched;
      }
      return report;
    } catch (err) {
      log.error("orchestrator tick failed", { error: (err as Error).message });
      report.notes.push(`tick failed: ${(err as Error).message}`);
      return report;
    } finally {
      this.ticking = false;
    }
  }

  // ---- Archon actions -------------------------------------------------------------------

  private async act(
    kind: IntentKind,
    op: OperationId,
    target: { itemId?: string | null; runId?: string | null },
    params: Record<string, unknown>,
    actor: Actor,
    call: () => Promise<unknown>,
  ): Promise<
    | { ok: true; result: unknown; intentId: string }
    | { ok: false; error: string; status: number | null }
  > {
    const available = this.d.config.access.readOnly
      ? { ok: false, reason: READ_ONLY_REASON }
      : actionAvailable(
          this.compat ?? getSnapshot<CompatReport>(this.d.db, "archon:compat")?.data ?? null,
          op,
        );
    if (!available.ok) {
      audit(this.d.db, actor, `archon.${kind}`, target.runId ?? target.itemId ?? null, "refused", {
        reason: available.reason,
      });
      return { ok: false, error: available.reason, status: null };
    }
    const intentId = beginIntent(this.d.db, kind, target, params, actor, this.now());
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
      return { ok: true, result, intentId };
    } catch (err) {
      const error = (err as Error).message;
      const status = err instanceof ArchonError ? err.status : null;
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
      return { ok: false, error, status };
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
    return (await this.launch(next, actor)) ? next.item.id : null;
  }

  /** Claimed synchronously, before the first await, so two concurrent starts cannot both launch. */
  private async launch(entry: QueueEntry, actor: Actor): Promise<boolean> {
    const id = entry.item.id;
    if (this.launching.has(id)) return false;
    this.launching.add(id);
    try {
      return await this.launchClaimed(entry, actor);
    } finally {
      this.launching.delete(id);
    }
  }

  private async launchClaimed(entry: QueueEntry, actor: Actor): Promise<boolean> {
    const { item, project } = entry;
    if (!project) return false;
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
      return true;
    }
    const workflow = item.workflow ?? project.workflow;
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
    let conversationId = item.conversationId;
    if (!conversationId) {
      const created = await this.act(
        "conversation",
        "createConversation",
        { itemId: item.id },
        { step: "conversation" },
        actor,
        () => this.d.archon.createConversation(project.id),
      );
      if (!created.ok) return this.launchFailed(item, created.error);
      conversationId = (created.result as { conversationId: string }).conversationId;
      this.d.queue.lifecycle({ type: "conversation", itemId: item.id, conversationId }, actor);
    }
    const conv = conversationId;
    const launched = await this.act(
      "launch",
      "launch",
      { itemId: item.id },
      { workflow, conversationId: conv, adoptRunId: adoptRunId ?? null },
      actor,
      () =>
        this.d.archon.launch(workflow, {
          conversationId: conv,
          message: this.launchMessage(item),
          adoptRunId,
        }),
    );
    if (!launched.ok) return this.launchFailed(item, launched.error);
    const intent = getIntent(this.d.db, launched.intentId);
    if (intent) await this.reconcileLaunch(intent);
    return true;
  }

  private launchFailed(item: WorkItem, error: string): boolean {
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
    return false;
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

  /** An open Archon run carrying a queued item's marker belongs to that item; link it rather than launch a competitor. */
  private linkMarkedRuns(runs: Map<string, ArchonRun>): void {
    for (const run of runs.values()) {
      if (isTerminal(run)) continue;
      const itemId = itemIdFromMessage(run.user_message);
      if (!itemId) continue;
      let item: WorkItem;
      try {
        item = this.d.queue.item(itemId);
      } catch {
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
  }

  private async syncItems(runs: Map<string, ArchonRun>, report: TickReport): Promise<void> {
    this.linkMarkedRuns(runs);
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
          continue;
        }
      }
      if (!isTerminal(run)) {
        this.updatePhase(item, run);
        this.checkRuntime(item, run);
        continue;
      }
      await this.handleTerminal(item, run, detail, report);
    }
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

  private async handleTerminal(
    item: WorkItem,
    run: ArchonRun,
    detail: Awaited<ReturnType<ArchonClient["runDetail"]>> | null,
    report: TickReport,
  ): Promise<void> {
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
      const pausedByOperator = this.d.db
        .query<{ id: string }, [string]>(
          "SELECT id FROM action_intents WHERE kind = 'cancel-for-pause' AND run_id = ? AND outcome = 'done'",
        )
        .get(run.id);
      if (pausedByOperator) {
        this.d.queue.lifecycle(
          {
            type: "released",
            itemId: item.id,
            reason: "paused by operator; run cancelled, work kept for adopt",
          },
          ORCHESTRATOR,
        );
        return;
      }
    }

    if (run.status === "failed") {
      const policy = this.d.config.orchestrator.failurePolicy;
      const autonomy = autonomyActive(this.d.db, this.d.config, this.now());
      const maxCost = this.d.config.orchestrator.budgets.perItemMaxCostUsd;
      const withinCost = maxCost === undefined || this.itemCost(item.id) < maxCost;
      if (
        autonomy.active &&
        this.isPublishFailure(failingNode) &&
        item.autoResumes < policy.maxAutoResumes &&
        withinCost
      ) {
        const resumed = await this.act(
          "resume",
          "resume",
          { itemId: item.id, runId: run.id },
          { reason: "publish-step failure" },
          ORCHESTRATOR,
          () => this.d.archon.resume(run.id),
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
              why: `Node "${failingNode}" matches the publish-step policy and the item has used ${item.autoResumes} of ${policy.maxAutoResumes} automatic resumes; Archon keeps the completed nodes and resumes from the failed one.`,
              evidence,
            },
            this.now(),
          );
          report.notes.push(`auto-resumed ${run.id}`);
          return;
        }
        evidence.push({ label: "automatic resume refused", detail: resumed.error });
      }
    }

    const outcome =
      run.status === "completed" ? "succeeded" : run.status === "failed" ? "failed" : "cancelled";
    let artifacts: { files: string[] } | { error: string };
    try {
      artifacts = { files: (await this.d.archon.artifacts(run.id)).files.map((f) => f.path) };
    } catch (err) {
      artifacts = { error: (err as Error).message };
    }
    writeCompletionReport(
      this.d.db,
      { item, run, outcome, nodes, failingNode, error, artifacts },
      this.now(),
    );
    this.d.queue.lifecycle(
      { type: "finished", itemId: item.id, runId: run.id, outcome },
      ORCHESTRATOR,
    );
    if (outcome !== "succeeded") {
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "failure",
          itemId: item.id,
          runId: run.id,
          projectId: item.projectId,
          title: `"${item.title}" ${outcome === "failed" ? `failed${failingNode ? ` at ${failingNode}` : ""}` : "was cancelled outside Mission Control"}`,
          why:
            outcome === "failed"
              ? "The failure policy does not cover this failure (or its automatic resumes are used up). Resume the run, requeue the item (the next launch adopts this run's worktree and branch), or drop it."
              : "The run was cancelled without a Mission Control pause. Requeue the item to continue by adopting the run, or drop it.",
          evidence,
          dedupeKey: `failure:${run.id}`,
        },
        this.now(),
      );
    }
  }

  private syncGates(attention: AttentionItem[]): void {
    const keep = new Set<string>();
    for (const a of attention) {
      if (a.kind === "usage_limit") continue;
      const key = `gate:${a.runId}:${a.occurrence ?? a.kind}`;
      keep.add(key);
      const itemId =
        this.d.db
          .query<{ item_id: string | null }, [string]>("SELECT item_id FROM runs WHERE id = ?")
          .get(a.runId)?.item_id ?? null;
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
            "Archon reports this run needs a human answer. Mission Control never answers gates on its own.",
          evidence: [{ label: `Archon run ${a.runId}`, url: this.runUrl(a.runId) }],
          dedupeKey: key,
        },
        this.now(),
      );
    }
    resolveByKeyPrefix(this.d.db, "gate:", keep, "no longer waiting in Archon", this.now());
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
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "capacity",
          title: `${w.label} is exhausted; new work waits ${w.resetAt ? `until ${w.resetAt}` : "for its reset"}`,
          why: `${
            w.limitReached
              ? `Archon reported run ${w.limitReached.runId} stopped at a provider usage limit.`
              : `The latest ${w.source} reading shows ${w.usedPercent}% used.`
          } Running work is not cancelled: its worktree and branch are its checkpoint, and nothing new starts until the reset. ${inFlight} item(s) in flight continue. ${
            w.resetAt
              ? "After the reset launches resume only while autonomy is active; the window then counts as unknown until a fresh reading arrives."
              : UNKNOWN_RESET_ADVICE
          }`,
          evidence: w.limitReached
            ? [
                {
                  label: `Archon run ${w.limitReached.runId}`,
                  url: this.runUrl(w.limitReached.runId),
                },
              ]
            : [],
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

  /** Runs whose owner died or that went silent are offered the documented recovery; nothing is changed automatically. */
  private syncRunHealth(runs: ArchonRun[]): void {
    const staleMs = this.d.config.orchestrator.staleRunAfterMinutes * 60_000;
    const ownerDied = new Set<string>();
    const stale = new Set<string>();
    for (const run of runs) {
      if (run.status !== "running") continue;
      const evidence: Evidence[] = [{ label: `Archon run ${run.id}`, url: this.runUrl(run.id) }];
      if (run.owner_observation === "unreachable") {
        const key = `owner-died:${run.id}`;
        ownerDied.add(key);
        raiseDecision(
          this.d.db,
          {
            kind: "operator",
            category: "owner-died",
            runId: run.id,
            itemId: itemIdFromMessage(run.user_message),
            projectId: run.codebase_id,
            title: `Run ${run.id} (${run.workflow_name}) has no live owner`,
            why: "Archon reports the run's owner as unreachable; its status stays 'running' until someone acts. Recovery: back up uncommitted work, abandon the run, then adopt it in a new run (Health → Recovery runbook).",
            evidence,
            dedupeKey: key,
          },
          this.now(),
        );
        continue;
      }
      const idle = run.last_activity_at ? this.now() - Date.parse(run.last_activity_at) : null;
      if (idle !== null && idle > staleMs && run.owner_observation !== "reachable") {
        const key = `stale:${run.id}`;
        stale.add(key);
        raiseDecision(
          this.d.db,
          {
            kind: "operator",
            category: "recovery",
            runId: run.id,
            itemId: itemIdFromMessage(run.user_message),
            projectId: run.codebase_id,
            title: `Run ${run.id} shows no activity for ${Math.round(idle / 60_000)} min`,
            why: `Running with no activity beyond ${this.d.config.orchestrator.staleRunAfterMinutes} min and owner state "${run.owner_observation ?? "unknown"}". Inspect it; if the owner is gone, follow the recovery runbook.`,
            evidence,
            dedupeKey: key,
          },
          this.now(),
        );
      }
    }
    resolveByKeyPrefix(
      this.d.db,
      "owner-died:",
      ownerDied,
      "run no longer running without an owner",
      this.now(),
    );
    resolveByKeyPrefix(this.d.db, "stale:", stale, "run active again or finished", this.now());
  }

  private async enforceDrafts(report: TickReport): Promise<void> {
    const { actions, github } = this.d.config;
    if (!this.d.github || (!actions.enforceDraft && !actions.rewriteClosingKeywords)) return;
    for (const project of this.d.config.projects) {
      if (!project.repo) continue;
      const pulls = getSnapshot<PullWithChecks[]>(this.d.db, `github:${project.repo}:pulls`)?.data;
      if (!pulls) continue;
      const planned = planDraftActions(pulls, {
        governedBranchPrefix: github.governedBranchPrefix,
        enforceDraft: actions.enforceDraft,
        rewriteClosingKeywords: actions.rewriteClosingKeywords,
        canWrite: this.d.github.canWrite,
      });
      for (const a of planned) {
        const target = `${project.repo}#${a.pull.number}`;
        const evidence: Evidence[] = [{ label: `PR ${target}`, url: a.pull.html_url }];
        if (a.kind === "escalate") {
          raiseDecision(
            this.d.db,
            {
              kind: "operator",
              category: "draft",
              projectId: project.codebaseId,
              title: `Draft rule on ${target}`,
              why: a.reason,
              evidence,
              dedupeKey: `draft:${target}:${a.reason}`,
            },
            this.now(),
          );
          continue;
        }
        try {
          if (a.kind === "restore-draft") await this.d.github.convertToDraft(a.pull.node_id);
          else await this.d.github.updatePullBody(project.repo, a.pull.number, a.body);
          audit(this.d.db, ORCHESTRATOR, `github.${a.kind}`, target, "ok", {});
          raiseDecision(
            this.d.db,
            {
              kind: "autonomous",
              category: "draft",
              projectId: project.codebaseId,
              title:
                a.kind === "restore-draft"
                  ? `Restored Draft on ${target}`
                  : `Rewrote closing keywords on ${target} to "Refs"`,
              why:
                a.kind === "restore-draft"
                  ? "Governed pull requests stay Draft; it had been marked ready for review."
                  : "Configured to keep merges from closing issues implicitly.",
              evidence,
            },
            this.now(),
          );
          report.notes.push(`${a.kind} ${target}`);
        } catch (err) {
          const error = (err as Error).message;
          audit(this.d.db, ORCHESTRATOR, `github.${a.kind}`, target, "failed", { error });
          raiseDecision(
            this.d.db,
            {
              kind: "operator",
              category: "draft",
              projectId: project.codebaseId,
              title:
                a.kind === "restore-draft"
                  ? `Could not restore Draft on ${target}`
                  : `Could not rewrite closing keywords on ${target}`,
              why: `GitHub refused the change (${error}). The pull request stays as it is until the write succeeds on a later tick or someone fixes it by hand.`,
              evidence,
              dedupeKey: `draft-failed:${target}:${a.kind}`,
            },
            this.now(),
          );
          report.notes.push(`${a.kind} ${target} failed: ${error}`);
        }
      }
    }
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
        const reasons = entry.admission?.reasons ?? ["not admitted"];
        const hard = reasons.filter((r) => !r.startsWith(STRATEGY_PREFIX));
        const strategyOnly = reasons.length > 0 && hard.length === 0;
        if (hard.length > 0 || (strategyOnly && !action.overrideStrategy))
          throw new ActionError(
            `cannot start now: ${reasons.join("; ")}${hard.length === 0 ? "; start with the strategy override to decide otherwise" : ""}`,
          );
        if (strategyOnly)
          audit(this.d.db, actor, "strategy.override", entry.item.id, "ok", {
            mode: readStrategy(this.d.db).mode,
            reasons,
          });
        if (!(await this.launch(entry, actor)))
          throw new ActionError("launch failed; see decisions");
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
        const r = await this.act(
          "cancel-for-pause",
          "cancel",
          { itemId: item.id, runId },
          {},
          actor,
          () => this.d.archon.cancel(runId),
        );
        if (!r.ok) {
          throw new ActionError(
            r.status === 409
              ? `Archon could not stop run ${runId}: ${r.error}. If its owner died, use the recovery runbook (back up, abandon, adopt).`
              : r.error,
          );
        }
        return `paused ${item.id}; run ${runId} cancelled, its worktree and branch stay for the next launch to adopt`;
      }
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
          const r = await this.act(
            "cancel-for-pause",
            "cancel",
            { itemId: item.id, runId },
            { reason: "emergency stop" },
            actor,
            () => this.d.archon.cancel(runId),
          );
          results.push(`${runId}: ${r.ok ? "cancelled" : r.error}`);
        }
        return results.length ? results.join("; ") : "no Mission Control runs were active";
      }
    }
  }

  private async runAction(
    action: Extract<OperatorAction, { runId: string }>,
    actor: Actor,
  ): Promise<string> {
    const itemId =
      this.d.db
        .query<{ item_id: string | null }, [string]>("SELECT item_id FROM runs WHERE id = ?")
        .get(action.runId)?.item_id ?? null;
    const target = { runId: action.runId, itemId };
    let r: Awaited<ReturnType<Orchestrator["act"]>>;
    switch (action.type) {
      case "resume":
        r = await this.act("resume", "resume", target, {}, actor, () =>
          this.d.archon.resume(action.runId),
        );
        if (r.ok && itemId) {
          const item = this.d.queue.item(itemId);
          if (item.state === "needs_decision" && item.currentRunId === action.runId) {
            this.d.queue.lifecycle(
              {
                type: "started",
                itemId,
                runId: action.runId,
                conversationId: item.conversationId ?? "",
              },
              actor,
            );
          }
        }
        break;
      case "abandon":
        if (!action.confirm)
          throw new ActionError(
            "abandoning a run must be confirmed; back up uncommitted work first",
          );
        r = await this.act("abandon", "abandon", target, {}, actor, () =>
          this.d.archon.abandon(action.runId),
        );
        break;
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
      case "answer":
        r = await this.act(
          "answer",
          "answer",
          target,
          { occurrence: action.occurrence },
          actor,
          () => this.d.archon.answer(action.runId, action.occurrence, action.text),
        );
        break;
    }
    if (!r.ok) throw new ActionError(r.error);
    return `${action.type} sent for run ${action.runId}`;
  }
}
