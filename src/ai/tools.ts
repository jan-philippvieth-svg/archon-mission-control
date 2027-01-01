// The read-only tool registry. Handlers read through the realm- and scope-filtered ReadModel
// and pure helpers only; nothing here writes, launches, or calls anything but Archon reads.
import { z } from "zod";
import type { ArchonRun, RunDetail } from "../archon/types.ts";
import { STALE_AFTER_DAYS } from "../github/hygiene.ts";
import { storedAssessment } from "../health/monitor.ts";
import { billedCost, reportedUsage } from "../metrics/metrics.ts";
import { readState, timeboxEnd } from "../orchestrator/state.ts";
import { autonomySummary, type ReadModel, type Sourced, type StoredRun } from "../web/data.ts";
import {
  CONTRACTS,
  type ErrorCode,
  type Page,
  type Source,
  type ToolContract,
  type ToolName,
} from "./contract.ts";
import { BUDGET, redactForAssistant, untrusted, untrustedOrNull } from "./sanitize.ts";

export class ReadError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export interface ToolContext {
  model: ReadModel;
  generatedAt: string;
  runDetail(runId: string): Promise<RunDetail>;
  /** Accepts a project argument; one outside the connection's scope is reported as not found. */
  project(id: string): string;
  /** Accepts a run argument; one outside the connection's scope is reported as not found. */
  run(id: string): StoredRun;
}

export interface ToolResult<D> {
  data: D;
  sources: Source[];
  page?: Page;
}

/** Advertised to clients; ChatGPT treats tools without `readOnlyHint` as write actions. */
export const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const);

export interface ReadTool {
  contract: ToolContract;
  annotations: typeof READ_ONLY_ANNOTATIONS;
  /** Parses the input, runs the handler and parses the output against the contract. */
  run(ctx: ToolContext, raw: unknown): Promise<ToolResult<unknown>>;
}

function readTool<I extends z.ZodType, D extends z.ZodType>(
  contract: ToolContract<I, D>,
  handler: (
    ctx: ToolContext,
    input: z.output<I>,
  ) => ToolResult<z.input<D>> | Promise<ToolResult<z.input<D>>>,
): ReadTool {
  return {
    contract,
    annotations: READ_ONLY_ANNOTATIONS,
    async run(ctx, raw) {
      const input = contract.input.safeParse(raw ?? {});
      if (!input.success)
        throw new ReadError(
          "invalid_input",
          input.error.issues
            .map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`)
            .join("; "),
        );
      const result = await handler(ctx, input.data);
      return { ...result, data: contract.data.parse(result.data) };
    },
  };
}

const DATABASE = "Mission Control database";

function database(ctx: ToolContext): Source {
  return { name: DATABASE, fetchedAt: ctx.generatedAt, freshness: "fresh", error: null };
}

function source(s: Sourced<unknown>): Source {
  return {
    name: s.source,
    fetchedAt: s.fetchedAt,
    freshness: s.freshness,
    error: untrustedOrNull(s.error, BUDGET.text),
  };
}

const cursorSchema = z.strictObject({ t: z.string(), o: z.number().int().min(0), f: z.string() });

/** Items of one page stop before this many characters, so an answer stays well inside client limits. */
const PAGE_BUDGET = 80_000;

/**
 * One page of `items`, mapped. The cursor binds the tool and filter it was issued for; a page
 * ends early when its mapped items would exceed PAGE_BUDGET.
 */
function paginate<T, U>(
  tool: ToolName,
  items: T[],
  input: { cursor?: string; limit?: number },
  filter: string,
  map: (item: T) => U,
): { taken: T[]; mapped: U[]; page: Page } {
  const limit = input.limit ?? 20;
  let offset = 0;
  if (input.cursor) {
    let raw: unknown = null;
    try {
      raw = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
    } catch {}
    const c = cursorSchema.safeParse(raw);
    if (!c.success || c.data.t !== tool || c.data.f !== filter)
      throw new ReadError("invalid_input", "cursor: not a cursor of this tool and filter");
    offset = c.data.o;
  }
  const taken: T[] = [];
  const mapped: U[] = [];
  let size = 0;
  for (const item of items.slice(offset, offset + limit)) {
    const m = map(item);
    size += JSON.stringify(m).length;
    if (mapped.length > 0 && size > PAGE_BUDGET) break;
    taken.push(item);
    mapped.push(m);
  }
  const end = offset + taken.length;
  const next = { t: tool, o: end, f: filter };
  return {
    taken,
    mapped,
    page: {
      limit,
      total: items.length,
      nextCursor:
        end < items.length ? Buffer.from(JSON.stringify(next)).toString("base64url") : null,
    },
  };
}

function scoped(ctx: ToolContext, project: string | undefined): (id: string | null) => boolean {
  if (project === undefined) return () => true;
  const id = ctx.project(project);
  return (candidate) => candidate === id;
}

const ACTIVE_RUN_STATUSES = new Set(["pending", "running", "paused"]);

function runClass(ctx: ToolContext, run: ArchonRun) {
  const c = ctx.model.runClass(run);
  return { class: c.class, classEvidence: c.evidence.map((e) => untrusted(e, BUDGET.text)) };
}

export const READ_TOOLS: readonly ReadTool[] = Object.freeze([
  readTool(CONTRACTS.list_projects, (ctx) => {
    const items = ctx.model.app.queue.items({ states: ["queued", "active"] });
    const count = (project: string, state: string) =>
      items.filter((i) => i.projectId === project && i.state === state).length;
    return {
      data: {
        projects: ctx.model.projects().map((p) => ({
          id: p.id,
          name: p.name,
          realm: p.realm,
          repo: p.repo,
          workflow: p.workflow,
          priority: p.priority,
          paused: p.paused,
          queued: count(p.id, "queued"),
          active: count(p.id, "active"),
        })),
      },
      sources: [database(ctx)],
    };
  }),

  readTool(CONTRACTS.get_project_status, (ctx, input) => {
    const id = ctx.project(input.project);
    const { model } = ctx;
    const project = model.projects().find((p) => p.id === id);
    if (!project) throw new ReadError("not_found", `unknown project ${input.project}`);
    const items = model.app.queue.items().filter((i) => i.projectId === id);
    const byState: Record<string, number> = {};
    for (const i of items) byState[i.state] = (byState[i.state] ?? 0) + 1;
    const runs = model
      .storedRuns(200)
      .filter((r) => r.run.codebase_id === id)
      .slice(0, 5);
    const repo = model.repoData().find((r) => r.project.id === id);
    return {
      data: {
        id: project.id,
        name: project.name,
        realm: project.realm,
        repo: project.repo,
        paused: project.paused,
        items: byState,
        activeItems: items
          .filter((i) => i.state === "active")
          .map((i) => ({
            id: i.id,
            title: untrusted(i.title, BUDGET.title),
            state: i.state,
            runId: i.currentRunId,
          })),
        recentRuns: runs.map((r) => ({
          id: r.run.id,
          workflow: r.run.workflow_name,
          status: r.run.status,
          startedAt: r.run.started_at,
          completedAt: r.run.completed_at,
        })),
        openPullRequests: repo?.pulls.data ? repo.pulls.data.length : null,
        unverifiedCi: model.ciLedger(["unverified"]).filter((e) => e.projectId === id).length,
        openDecisions: model
          .decisions({ status: "open", limit: 10_000 })
          .filter((d) => d.projectId === id).length,
      },
      sources: [database(ctx), ...(repo ? [source(repo.pulls)] : [])],
    };
  }),

  readTool(CONTRACTS.list_active_runs, (ctx, input) => {
    const inProject = scoped(ctx, input.project);
    const snapshot = ctx.model.runsSnapshot();
    const runs = (snapshot.data ?? []).filter(
      (r) => ACTIVE_RUN_STATUSES.has(r.status) && inProject(r.codebase_id),
    );
    const { mapped, page } = paginate(
      "list_active_runs",
      runs,
      input,
      input.project ?? "",
      (r) => ({
        id: r.id,
        project: r.codebase_id,
        workflow: r.workflow_name,
        status: r.status,
        currentStep: untrustedOrNull(r.current_step_name, BUDGET.label),
        totalSteps: r.total_steps ?? null,
        startedAt: r.started_at,
        lastActivityAt: r.last_activity_at,
        ownerObservation: r.owner_observation ?? null,
        ...runClass(ctx, r),
        itemId: ctx.model.storedRun(r.id)?.itemId ?? null,
      }),
    );
    return {
      data: {
        runs: mapped,
      },
      sources: [source(snapshot)],
      page,
    };
  }),

  readTool(CONTRACTS.get_run_progress, async (ctx, input) => {
    const stored = ctx.run(input.run);
    const live = await ctx.runDetail(stored.run.id).then(
      (detail) => ({ detail, error: null }),
      (err: Error) => ({ detail: null, error: err.message }),
    );
    const run = live.detail?.run ?? stored.run;
    const nodes = live.detail?.run.nodes ?? null;
    return {
      data: {
        id: stored.run.id,
        project: stored.run.codebase_id,
        workflow: run.workflow_name,
        status: run.status,
        startedAt: run.started_at,
        completedAt: run.completed_at,
        lastActivityAt: run.last_activity_at,
        currentStep: untrustedOrNull(run.current_step_name, BUDGET.label),
        totalSteps: run.total_steps ?? null,
        itemId: stored.itemId,
        reportedCostUsd: stored.costUsd,
        tokensIn: stored.tokensIn,
        tokensOut: stored.tokensOut,
        nodes: nodes
          ? nodes.map((n) => ({
              nodeId: n.node_id,
              state: n.state,
              error: untrustedOrNull(n.error, BUDGET.text),
            }))
          : null,
      },
      sources: [
        {
          name: DATABASE,
          fetchedAt: stored.seenAt,
          freshness: live.detail ? "fresh" : "stale",
          error: null,
        },
        {
          name: "Archon /api/workflows/runs/{id}",
          fetchedAt: live.detail ? ctx.generatedAt : null,
          freshness: live.detail ? "fresh" : "unavailable",
          error: untrustedOrNull(live.error, BUDGET.text),
        },
      ],
    };
  }),

  readTool(CONTRACTS.get_backlog, (ctx, input) => {
    const inProject = scoped(ctx, input.project);
    const entries = ctx.model.queueView().entries.filter((e) => inProject(e.item.projectId));
    const { mapped, page } = paginate("get_backlog", entries, input, input.project ?? "", (e) => ({
      id: e.item.id,
      project: e.item.projectId,
      title: untrusted(e.item.title, BUDGET.title),
      state: e.item.state,
      priority: e.priority.effective,
      pinned: e.item.pinned,
      paused: e.item.paused,
      isNext: e.isNext,
      waiting: (e.admission?.reasons ?? e.blockers).map((w) => untrusted(w.text, BUDGET.text)),
    }));
    return {
      data: {
        items: mapped,
      },
      sources: [database(ctx)],
      page,
    };
  }),

  readTool(CONTRACTS.get_pending_decisions, (ctx, input) => {
    const inProject = scoped(ctx, input.project);
    const decisions = ctx.model
      .decisions({ status: "open", limit: 10_000 })
      .filter((d) => inProject(d.projectId));
    const { mapped, page } = paginate(
      "get_pending_decisions",
      decisions,
      input,
      input.project ?? "",
      (d) => ({
        id: d.id,
        at: d.at,
        kind: d.kind,
        category: d.category,
        project: d.projectId,
        itemId: d.itemId,
        runId: d.runId,
        title: untrusted(d.title, BUDGET.title),
        why: untrusted(d.why, BUDGET.text),
        evidence: d.evidence.slice(0, 20).map((e) => ({
          label: untrusted(e.label, BUDGET.label),
          url: e.url && e.url.length <= 500 && /^https?:\/\//.test(e.url) ? e.url : null,
        })),
      }),
    );
    return {
      data: {
        decisions: mapped,
      },
      sources: [database(ctx)],
      page,
    };
  }),

  readTool(CONTRACTS.get_recent_reports, (ctx, input) => {
    const inProject = scoped(ctx, input.project);
    const reports = ctx.model.reports(500).filter((r) => inProject(r.projectId));
    const { mapped, page } = paginate(
      "get_recent_reports",
      reports,
      input,
      input.project ?? "",
      (r) => ({
        id: r.id,
        at: r.at,
        project: r.projectId,
        itemTitle: untrusted(r.itemTitle, BUDGET.title),
        runId: r.runId,
        workflow: r.workflow,
        outcome: r.outcome,
        startedAt: r.startedAt,
        completedAt: r.completedAt,
        runtimeMinutes: r.runtimeMinutes,
        reportedCostUsd: r.reportedCostUsd,
        tokensIn: r.tokensIn,
        tokensOut: r.tokensOut,
        failingNode: untrustedOrNull(r.failingNode, BUDGET.label),
        error: untrustedOrNull(r.error, BUDGET.text),
        attempts: r.attempts,
        artifacts: r.artifacts
          ? r.artifacts.slice(0, 20).map((a) => untrusted(a, BUDGET.label))
          : null,
        operatorInterventions: r.operatorInterventions,
      }),
    );
    return {
      data: {
        reports: mapped,
      },
      sources: [database(ctx)],
      page,
    };
  }),

  readTool(CONTRACTS.get_host_health, (ctx) => {
    const { config, db } = ctx.model.app;
    const h = storedAssessment(db, config.health);
    const staleAfterMs = config.health.intervalSeconds * 3 * 1000;
    const name = "host sample (/proc and cgroup)";
    if (!h)
      return {
        data: { sample: null },
        sources: [{ name, fetchedAt: null, freshness: "unavailable", error: null }],
      };
    const s = h.sample;
    const age = Date.parse(ctx.generatedAt) - Date.parse(s.at);
    return {
      data: {
        sample: {
          at: s.at,
          cpu: s.cpu,
          memory: {
            usedMiB: s.memory.usedMiB,
            limitMiB: s.memory.limitMiB,
            availableMiB: s.memory.availableMiB,
            scope: s.memory.scope,
          },
          disks: s.disks.map((d) => ({ path: d.path, freeMiB: d.freeMiB, totalMiB: d.totalMiB })),
          pids: {
            current: s.tasks.current,
            max: s.tasks.max,
            headroom: h.headroom,
            requiredHeadroom: h.requiredHeadroom,
            scope: s.tasks.scope,
            maxScope: s.tasks.maxScope,
          },
          hostPids: { current: s.hostTasks.current, max: s.hostTasks.max },
          processes: {
            scope: s.processes.scope,
            total: s.processes.total,
            zombies: s.processes.zombies,
            zombieGroups: s.processes.zombieGroups.slice(0, 20).map((g) => ({
              comm: untrusted(g.comm, BUDGET.label),
              count: g.count,
              oldestAgeSeconds: g.oldestAgeSeconds,
            })),
          },
          pid1: { comm: untrustedOrNull(s.pid1.comm, BUDGET.label), knownInit: s.pid1.knownInit },
          alerts: h.alerts.map((a) => ({
            rule: a.rule,
            severity: a.severity,
            message: untrusted(a.message, BUDGET.text),
          })),
        },
      },
      sources: [
        {
          name,
          fetchedAt: s.at,
          freshness: age <= staleAfterMs ? "fresh" : "stale",
          error: s.errors.length ? untrusted(s.errors.join("; "), BUDGET.text) : null,
        },
      ],
    };
  }),

  readTool(CONTRACTS.get_resource_usage, (ctx, input) => {
    const { model } = ctx;
    const projects = input.project === undefined ? model.projectIds : [ctx.project(input.project)];
    const days = input.days ?? 30;
    const since = new Date(Date.parse(ctx.generatedAt) - days * 86_400_000).toISOString();
    const billed = billedCost(model.app.config);
    const accounts = model
      .ciAccounts()
      .filter(
        (a) =>
          input.project === undefined ||
          model.app.config.projects.some(
            (p) => p.codebaseId === input.project && p.repo?.startsWith(`${a.owner}/`),
          ),
      );
    const usage = reportedUsage(model.app.db, since, projects);
    return {
      data: {
        billed: {
          subscription: !billed
            ? { status: "unavailable" as const, reason: "no billing.monthlyUsd configured" }
            : !model.seesEveryProject
              ? {
                  status: "unavailable" as const,
                  reason:
                    "the subscription covers every project; this connection does not see all of them",
                }
              : {
                  status: "configured" as const,
                  monthlyUsd: billed.monthlyUsd,
                  label: billed.label,
                },
          githubActions: accounts.map((a) =>
            a.hidden !== null
              ? { owner: a.owner, status: "unavailable" as const, reason: a.hidden }
              : a.usage.freshness === "unavailable"
                ? {
                    owner: a.owner,
                    status: "unavailable" as const,
                    reason: a.usage.error ?? "GitHub billing usage not fetched",
                  }
                : {
                    owner: a.owner,
                    status: a.usage.freshness,
                    periodStart: a.period.start,
                    periodEnd: a.period.end,
                    reportedMinutes: a.figures.reportedMinutes,
                    reportedNetUsd: a.figures.reportedNetUsd,
                    forecastMinutes: a.figures.forecastMinutes,
                  },
          ),
        },
        estimated: {
          since,
          runs: usage.runs,
          runsWithCost: usage.runsWithCost,
          reportedRunCostUsd: usage.reportedCostUsd,
          tokensIn: usage.tokensIn,
          tokensOut: usage.tokensOut,
          basis:
            "provider-reported API-equivalent cost and tokens from Archon run metadata; an estimate, not billed",
        },
      },
      sources: [
        database(ctx),
        ...accounts.flatMap((a) => (a.hidden === null ? [source(a.usage)] : [])),
      ],
    };
  }),

  readTool(CONTRACTS.get_ci_status, (ctx, input) => {
    const inProject = scoped(ctx, input.project);
    const repos = ctx.model.ciRepos().filter((r) => inProject(r.project.id));
    const ledger = ctx.model.ciLedger(["unverified"]);
    const { taken, mapped, page } = paginate(
      "get_ci_status",
      repos,
      input,
      input.project ?? "",
      (r) => ({
        repo: r.repo,
        project: r.project.id,
        visibility: r.meta.data
          ? r.meta.data.private
            ? ("private" as const)
            : ("public" as const)
          : null,
        latestRuns: (r.runs.data?.runs ?? []).slice(0, 10).map((w) => ({
          workflowName: untrustedOrNull(w.name, BUDGET.label),
          status: w.status,
          conclusion: w.conclusion,
          headSha: w.head_sha,
          event: w.event,
          createdAt: w.created_at,
        })),
        unverified: ledger
          .filter((e) => e.repo === r.repo)
          .slice(0, 20)
          .map((e) => ({
            headSha: e.headSha,
            workflow: untrusted(e.workflowName, BUDGET.label),
            reason: untrusted(`${e.reason}: ${e.reasonDetail}`, BUDGET.text),
            pendingJobs: e.pendingJobs.slice(0, 10).map((j) => untrusted(j, BUDGET.label)),
            firstBlockedAt: e.firstBlockedAt,
          })),
        consumption: r.consumption.map((w) => ({
          workflowPath: w.workflowPath,
          billableMinutes: w.billableMinutes,
          measuredMinutes: w.measuredMinutes,
          forecastBillable: w.forecastBillable,
        })),
      }),
    );
    return {
      data: {
        repos: mapped,
      },
      sources: [database(ctx), ...taken.flatMap((r) => [source(r.meta), source(r.runs)])],
      page,
    };
  }),

  readTool(CONTRACTS.get_capacity, (ctx) => {
    const { model } = ctx;
    const c = model.capacity();
    const attention = model.attention();
    return {
      data: {
        strategy: {
          mode: c.strategy.mode,
          setBy: c.strategy.setBy === null ? null : redactForAssistant(c.strategy.setBy),
          setAt: c.strategy.setAt,
          autonomy: untrusted(
            c.autonomy.pausedBy ? `${c.autonomy.label}: ${c.autonomy.pausedBy}` : c.autonomy.label,
            BUDGET.text,
          ),
        },
        aiWindows: c.windows.map((w) => ({
          id: w.id,
          label: untrusted(w.label, BUDGET.label),
          provider: untrusted(w.provider, BUDGET.label),
          unit: w.unit,
          source: w.source,
          freshness: w.freshness,
          observedAt: w.reading?.observedAt ?? null,
          ageMinutes: w.ageMinutes,
          usedPercent: w.usedPercent,
          used: w.reading?.used ?? null,
          limit: w.reading?.limit ?? null,
          resetAt: w.resetAt,
          status: w.status,
          note: untrustedOrNull(w.reading?.note ?? null, BUDGET.text),
        })),
        actions: c.actions.map((a) =>
          a.hidden !== null
            ? { status: "hidden" as const, owner: a.owner }
            : {
                status: a.enforced ? ("enforced" as const) : ("not-enforced" as const),
                owner: a.owner,
                reportedMinutes: a.figures.reportedMinutes,
                includedMinutes: a.limits?.includedMinutes ?? null,
                periodEnd: a.period.end,
              },
        ),
        host: c.host && {
          at: c.host.sample.at,
          memoryAvailableMiB: c.host.sample.memory.availableMiB,
          load1: c.host.sample.cpu.load1,
          cores: c.host.sample.cpu.cores,
          pidHeadroom: c.host.headroom,
          requiredPidHeadroom: c.host.requiredHeadroom,
          blockingAlerts: c.host.alerts
            .filter((a) => a.blocksAdmission)
            .map((a) => untrusted(a.message, BUDGET.text)),
        },
        forecast: c.forecast,
        items: c.items.map((i) => ({
          itemId: i.itemId,
          project: i.projectId,
          title: untrusted(i.title, BUDGET.label),
          taskClass: i.taskClass,
          verdict: i.verdict,
          isNext: i.isNext,
          reasons: i.reasons.map((r) => untrusted(r, BUDGET.text)),
          limit: untrustedOrNull(i.limit, BUDGET.label),
          until: i.until,
          demand: {
            ai: i.demand.ai.map((d) => ({
              windowId: d.windowId,
              percent: d.value,
              basis: d.basis,
            })),
            ciMinutes: i.demand.ciMinutes,
            cpuCores: i.demand.cpuCores.value,
            memMiB: i.demand.memMiB.value,
            pids: i.demand.pids?.value ?? null,
            runtimeMin: i.demand.runtimeMin,
          },
        })),
      },
      sources: [database(ctx), source(attention)],
    };
  }),
  readTool(CONTRACTS.get_autonomy_status, (ctx) => {
    const { model } = ctx;
    const { config, db, orchestrator } = model.app;
    const s = readState(db);
    const until = timeboxEnd(s, config.autonomy.maxTimeboxHours);
    const summary = autonomySummary(model);
    return {
      data: {
        readOnly: config.access.readOnly,
        mode: s.mode,
        modeUntil: until === null ? null : new Date(until).toISOString(),
        modeSetBy: s.modeSetBy === null ? null : redactForAssistant(s.modeSetBy),
        emergencyStop: s.emergencyStop,
        stopReason: untrustedOrNull(s.stopReason, BUDGET.text),
        allowedModes: [...config.autonomy.allowedModes],
        launchBlockers: orchestrator.launchBlockers().map((b) => untrusted(b, BUDGET.text)),
        summary: untrusted(
          summary.pausedBy ? `${summary.label}: ${summary.pausedBy}` : summary.label,
          BUDGET.text,
        ),
        operatingHours: {
          timezone: config.orchestrator.timezone,
          windows: config.orchestrator.operatingHours.map((w) => ({
            days: [...w.days],
            start: w.start,
            end: w.end,
          })),
        },
        lastTickAt: s.lastTickAt,
      },
      sources: [database(ctx)],
    };
  }),

  readTool(CONTRACTS.get_recovery_log, (ctx, input) => {
    const inProject = scoped(ctx, input.project);
    const entries = ctx.model.recoveryLog(500).filter((e) => inProject(e.projectId));
    const { mapped, page } = paginate(
      "get_recovery_log",
      entries,
      input,
      input.project ?? "",
      (e) => ({
        at: e.at,
        runId: e.runId,
        project: e.projectId,
        class: e.class,
        classEvidence: e.classEvidence.map((t) => untrusted(t, BUDGET.text)),
        action: e.action,
        outcome: e.outcome,
        by:
          e.actorKind === "orchestrator"
            ? ("autonomous" as const)
            : e.actorKind === "operator"
              ? ("operator" as const)
              : ("system" as const),
        backup: untrustedOrNull(e.backup, BUDGET.text),
        manifestSha256: e.manifestSha256,
        reason: untrustedOrNull(e.reason, BUDGET.text),
      }),
    );
    return { data: { entries: mapped }, sources: [database(ctx)], page };
  }),

  readTool(CONTRACTS.get_pr_hygiene, (ctx, input) => {
    const inProject = scoped(ctx, input.project);
    const repos = ctx.model.prHygiene().filter((r) => inProject(r.project.id));
    const { taken, mapped, page } = paginate(
      "get_pr_hygiene",
      repos,
      input,
      input.project ?? "",
      (r) => ({
        repo: r.repo,
        project: r.project.id,
        defaultBranch: untrustedOrNull(r.hygiene?.defaultBranch || null, BUDGET.label),
        staleAfterDays: STALE_AFTER_DAYS,
        listTruncated: r.hygiene?.listTruncated ?? false,
        pulls: (r.hygiene?.pulls ?? []).map((p) => ({
          number: p.number,
          title: untrusted(p.title, BUDGET.title),
          url: p.url,
          headRef: untrusted(p.headRef, BUDGET.label),
          headSha: p.headSha,
          baseRef: untrusted(p.baseRef, BUDGET.label),
          updatedAt: p.updatedAt,
          classification: p.classification,
          action: p.action,
          recommendation: untrusted(p.recommendation, BUDGET.label),
          evidence: p.evidence.map((e) => ({
            check: untrusted(e.check, BUDGET.label),
            result: untrusted(e.result, BUDGET.text),
          })),
          commands: p.commands,
        })),
      }),
    );
    return {
      data: { repos: mapped },
      sources: [database(ctx), ...taken.flatMap((r) => [source(r.pulls), source(r.ancestry)])],
      page,
    };
  }),
]);

export function findTool(name: string): ReadTool | undefined {
  return READ_TOOLS.find((t) => t.contract.name === name);
}
