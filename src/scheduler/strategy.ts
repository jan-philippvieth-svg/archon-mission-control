// The quota strategy: one more check inside admission. It only ever holds work back — it never
// launches, never removes another check's reason and never creates work — so security, gates,
// Draft rules, operator decisions and host limits keep precedence by construction.
import {
  type Config,
  type QuotaWindowConfig,
  type StrategyMode,
  type TaskClass,
  taskClasses,
} from "../config/schema.ts";
import type { Candidate, RunningWork } from "./admission.ts";
import type { ActionsState, WindowState } from "./capacity.ts";
import { CI_HISTORY_DAYS, type Estimate, type Figure } from "./estimate.ts";
import type { Reason } from "./reason.ts";

export interface StrategyContext {
  mode: StrategyMode;
  windows: WindowState[];
  actions: ActionsState[];
  /** GitHub owner of each project's repository, by project id. */
  owners: Map<string, string>;
  config: Config;
  now: number;
}

export const verdicts = ["start", "wait", "downsize"] as const;

export interface StrategyVerdict {
  /** `downsize` is advice: the item is held, and only an operator changes its class. */
  verdict: (typeof verdicts)[number];
  reasons: Reason[];
  /** The limit holding the item, when one does. */
  limit: string | null;
  /** When the hold is expected to lift; null when nothing known lifts it by itself. */
  until: string | null;
  /** Starting could spend paid GitHub Actions minutes, so no strategy override lifts the hold. */
  paid: boolean;
}

const DOWNSIZE_HINT = "an operator can change its class in Backlog";

function windowConfig(config: Config, id: string): QuotaWindowConfig | undefined {
  return config.quota.windows.find((w) => w.id === id);
}

/**
 * Share of a window one item of `taskClass` is expected to use. A class's measured tokens scale
 * only that class's configured share; measurements never cross classes. A larger class never
 * needs less than a smaller one: its figure is raised to the smaller class's when that is higher.
 */
export function aiDemand(
  estimate: Pick<Estimate, "taskClass" | "classTokens">,
  window: QuotaWindowConfig,
  config: Config,
  taskClass: TaskClass = estimate.taskClass,
): Figure {
  const demand = (c: TaskClass) => classDemand(c, estimate.classTokens[c], window, config);
  const own = demand(taskClass);
  const smaller = taskClasses.slice(0, taskClasses.indexOf(taskClass));
  const floor = smaller
    .map((c) => ({ taskClass: c, ...demand(c) }))
    .reduce<(Figure & { taskClass: TaskClass }) | null>(
      (max, f) => (max === null || f.value > max.value ? f : max),
      null,
    );
  return floor && floor.value > own.value
    ? { value: floor.value, basis: `raised to the ${floor.taskClass} figure, ${floor.basis}` }
    : own;
}

function classDemand(
  taskClass: TaskClass,
  measured: Figure | undefined,
  window: QuotaWindowConfig,
  config: Config,
): Figure {
  const base = window.demandPercent[taskClass];
  const classTokens = config.resources.classes[taskClass].tokens;
  if (measured && classTokens > 0)
    return {
      value: Math.round(((base * measured.value) / classTokens) * 10) / 10,
      basis: `scaled from measured ${taskClass} tokens ${measured.basis.replace(/^measured /, "")}`,
    };
  return { value: base, basis: `estimate (config, ${taskClass})` };
}

/** Demand held back for work already running, so new starts never eat into what it still needs. */
export function inFlightReserve(running: RunningWork[], window: QuotaWindowConfig): number {
  return running
    .filter((r) => r.phase !== "waiting_external_ci")
    .reduce((sum, r) => sum + window.demandPercent[r.taskClass], 0);
}

/** The share each mode keeps free in a window; balanced paces below the maximize reserve. */
export function modeReservePercent(mode: StrategyMode, config: Config): number {
  const s = config.quota.strategy;
  return mode === "conservative" ? s.conservativeReservePercent : s.maximizeReservePercent;
}

const pct = (v: number) => `${Math.round(v * 10) / 10}%`;

interface Outcome {
  verdict: "wait" | "downsize";
  reason: string;
  restricted?: Reason["restricted"];
  limit: string;
  until: string | null;
  paid?: boolean;
}

function judgeWindow(
  c: Candidate,
  w: WindowState,
  running: RunningWork[],
  ctx: StrategyContext,
): Outcome | null {
  const cfg = windowConfig(ctx.config, w.id);
  if (!cfg) return null;
  const s = ctx.config.quota.strategy;
  const taskClass: TaskClass = c.estimate.taskClass;
  if (w.status === "exhausted") {
    const reset = w.resetAt ? `until the reset at ${w.resetAt}` : "until it resets (time unknown)";
    return {
      verdict: "wait",
      reason: `${w.label} is exhausted ${reset}; running work continues, nothing new starts`,
      limit: `${w.label} exhausted`,
      until: w.resetAt,
    };
  }
  const lightOnly = (reason: string, limit: string): Outcome | null =>
    taskClass === "light" ? null : { verdict: "wait", reason, limit, until: null };
  if (w.usedPercent === null)
    return lightOnly(
      `${w.label} ${w.freshness === "none" ? "has no reading" : `has no fresh reading (latest is ${w.freshness})`}; only light items start until a fresh reading arrives`,
      `${w.label} usage unknown (no fresh reading)`,
    );
  const u = w.usedPercent;
  const reserve = inFlightReserve(running, cfg);
  const d = aiDemand(c.estimate, cfg, ctx.config).value;
  const avail = 100 - u - reserve;
  const holdToReset = (reason: string, limit: string): Outcome => ({
    verdict: "wait",
    reason,
    limit,
    until: w.resetAt,
  });
  const room = `${w.label}: ${pct(u)} used, ${pct(reserve)} reserved for running work, needs ${pct(d)}`;
  switch (ctx.mode) {
    case "conservative":
      if (taskClass !== "light")
        return {
          verdict: "downsize",
          reason: `only light items start in conservative mode; ${DOWNSIZE_HINT}`,
          limit: "conservative mode",
          until: null,
        };
      if (d > avail - s.conservativeReservePercent)
        return holdToReset(
          `${room}, keeps a ${s.conservativeReservePercent}% reserve`,
          `${w.label} reserve`,
        );
      return null;
    case "balanced": {
      if (!w.resetAt)
        return lightOnly(
          `${w.label} has no known reset time, so balanced mode cannot pace it; only light items start until a reading with a reset time arrives`,
          `${w.label} reset unknown`,
        );
      const hoursLeft = (Date.parse(w.resetAt) - ctx.now) / 3_600_000;
      const pace = Math.min(100, Math.max(0, 100 * (1 - hoursLeft / cfg.durationHours)));
      const target = u + reserve + d;
      const cap = Math.min(100 - s.maximizeReservePercent, pace + s.balancedSlackPercent);
      if (target <= cap) return null;
      const reachAt =
        target > 100 - s.maximizeReservePercent
          ? Date.parse(w.resetAt)
          : Math.min(
              Date.parse(w.resetAt),
              Date.parse(w.resetAt) -
                cfg.durationHours * (1 - (target - s.balancedSlackPercent) / 100) * 3_600_000,
            );
      return {
        verdict: "wait",
        reason: `${room}; even pacing allows ${pct(cap)} by now`,
        limit: `${w.label} pacing`,
        until: new Date(Math.max(ctx.now, reachAt)).toISOString(),
      };
    }
    case "maximize-included-usage": {
      if (d > avail - s.maximizeReservePercent) {
        if (
          taskClass !== "light" &&
          aiDemand(c.estimate, cfg, ctx.config, "light").value <= avail - s.maximizeReservePercent
        )
          return {
            verdict: "downsize",
            reason: `${room}; it would fit as a light item; ${DOWNSIZE_HINT}`,
            limit: `${w.label} remaining`,
            until: null,
          };
        return holdToReset(
          `${room}, keeps a ${s.maximizeReservePercent}% reserve`,
          `${w.label} remaining`,
        );
      }
      if (taskClass !== "light" && avail < s.nearExhaustionPercent)
        return {
          verdict: "downsize",
          reason: `${w.label} is near exhaustion (${pct(avail)} left after running work); only small completable items start; ${DOWNSIZE_HINT}`,
          limit: `${w.label} near exhaustion`,
          until: null,
        };
      return null;
    }
  }
}

function judgeActions(c: Candidate, running: RunningWork[], ctx: StrategyContext): Outcome | null {
  const owner = ctx.owners.get(c.item.projectId);
  const state = ctx.actions.find((a) => a.owner === owner && a.enforced);
  const need = c.estimate.ciMinutes;
  if (!state || state.includedMinutes === null || !need) return null;
  const limit = `GitHub Actions minutes (${state.owner})`;
  // The owner's figures span its projects, so only a reader who sees all of them reads them.
  // GitHub logins are case-insensitive.
  const login = state.owner.toLowerCase();
  const projects = [...ctx.owners].flatMap(([id, o]) => (o.toLowerCase() === login ? [id] : []));
  const needs = `needs ${need.value} min (${need.basis}); no paid overage`;
  if (c.estimate.ciLargerRunners)
    return {
      verdict: "wait",
      reason: `its repository runs on larger runners, which GitHub bills outside the included minutes; no paid overage; the hold lifts once none of its CI runs in the last ${CI_HISTORY_DAYS} days used larger runners`,
      limit: `${limit}: larger runners`,
      until: null,
      paid: true,
    };
  const reported = state.figures.reportedMinutes;
  if (reported === null)
    return need.value === 0
      ? null
      : {
          verdict: "wait",
          reason: `GitHub Actions usage for ${state.owner} is unknown this period: ${state.usageGap ?? "GitHub's report gives no minutes"}; ${needs}`,
          restricted: {
            projects,
            redacted: `GitHub Actions usage for ${state.owner} is unknown this period; ${needs}`,
          },
          limit,
          until: null,
          paid: true,
        };
  const reserved = running
    .filter((r) => r.projectId !== null && ctx.owners.get(r.projectId) === state.owner)
    .reduce((sum, r) => sum + ctx.config.quota.ciMinutesPerItem[r.taskClass], 0);
  const margin = ctx.mode === "conservative" ? 0.2 * state.includedMinutes : 0;
  if (reported + reserved + need.value <= state.includedMinutes - margin) return null;
  return {
    verdict: "wait",
    reason: `GitHub Actions ${state.owner}: ${reported} of ${state.includedMinutes} included minutes used, ${reserved} reserved for running work, needs ${need.value} (${need.basis})${margin ? ", keeps a 20% reserve" : ""}; no paid overage`,
    restricted: {
      projects,
      redacted: `GitHub Actions ${state.owner}: included minutes would run out (its figures span projects you cannot see); ${needs}`,
    },
    limit,
    until: state.period.end,
    paid: reported + reserved + need.value > state.includedMinutes,
  };
}

/** The strategy's verdict on one candidate; it can hold the candidate back but never admit it. */
export function judge(c: Candidate, running: RunningWork[], ctx: StrategyContext): StrategyVerdict {
  const outcomes = [
    ...ctx.windows.map((w) => judgeWindow(c, w, running, ctx)),
    judgeActions(c, running, ctx),
  ].filter((o): o is Outcome => o !== null);
  if (outcomes.length === 0)
    return { verdict: "start", reasons: [], limit: null, until: null, paid: false };
  const waits = outcomes.filter((o) => o.verdict === "wait");
  const binding = waits.length > 0 ? waits : outcomes;
  const known = binding.flatMap((o) => (o.until ? [Date.parse(o.until)] : []));
  const until = known.length === binding.length ? new Date(Math.max(...known)).toISOString() : null;
  return {
    verdict: waits.length > 0 ? "wait" : "downsize",
    reasons: [...new Map(outcomes.map((o) => [o.reason, o])).values()].map((o) => ({
      text: o.reason,
      restricted: o.restricted ?? null,
    })),
    limit: [...new Set(binding.map((o) => o.limit))].join(", "),
    until,
    paid: outcomes.some((o) => o.paid),
  };
}

/**
 * The shortest time left among windows the strategy can read; work that outlasts it may stall
 * at the limit, so maximize prefers work that finishes before.
 */
export function minutesToNearestReset(ctx: StrategyContext): number | null {
  const resets = ctx.windows
    .filter((w) => w.usedPercent !== null && w.resetAt)
    .map((w) => (Date.parse(w.resetAt as string) - ctx.now) / 60_000);
  return resets.length ? Math.min(...resets) : null;
}
