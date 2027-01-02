import type { Config, TaskClass } from "../config/schema.ts";
import type { HealthAssessment } from "../health/monitor.ts";
import type { Phase, WorkItem } from "../queue/queue.ts";
import { conflicts } from "./conflicts.ts";
import type { Estimate } from "./estimate.ts";
import { prefixed, type Reason, reason, restricted } from "./reason.ts";
import {
  judge,
  minutesToNearestReset,
  type StrategyContext,
  type StrategyVerdict,
} from "./strategy.ts";

export interface RunningWork {
  id: string;
  label: string;
  taskClass: TaskClass;
  phase: Phase | null;
  item: WorkItem | null;
  /** Null for an Archon run in a codebase no project governs. */
  projectId: string | null;
}

export interface Candidate {
  item: WorkItem;
  estimate: Estimate;
  /** Queue-level reasons (paused, deferred, dependencies) computed before admission. */
  blockers: Reason[];
  agingMaxed: boolean;
}

export interface SlotUsage {
  used: number;
  cap: number;
}

export interface AdmissionResult {
  slots: Record<TaskClass, SlotUsage>;
  decisions: Array<{
    itemId: string;
    startable: boolean;
    reasons: Reason[];
    /** Null when no quota is configured, so the strategy did not judge. */
    strategy: StrategyVerdict | null;
  }>;
  next: string | null;
}

/** Work waiting on external CI runs nothing locally, so it only holds a light slot. */
export function effectiveClass(work: Pick<RunningWork, "taskClass" | "phase">): TaskClass {
  return work.phase === "waiting_external_ci" ? "light" : work.taskClass;
}

export function slotUsage(running: RunningWork[], config: Config): Record<TaskClass, SlotUsage> {
  const count = (c: TaskClass) => running.filter((r) => effectiveClass(r) === c).length;
  return {
    heavy: { used: count("heavy"), cap: config.resources.slots.heavy },
    medium: { used: count("medium"), cap: config.resources.slots.medium },
    light: { used: count("light"), cap: config.resources.slots.light },
  };
}

function slotReasons(taskClass: TaskClass, slots: Record<TaskClass, SlotUsage>): string[] {
  const reasons: string[] = [];
  if (taskClass === "heavy") {
    if (slots.heavy.used >= slots.heavy.cap)
      reasons.push(`heavy slots full (${slots.heavy.used}/${slots.heavy.cap})`);
    if (slots.medium.used > 0)
      reasons.push(`a heavy task waits until ${slots.medium.used} medium task(s) finish`);
  } else if (taskClass === "medium") {
    if (slots.heavy.used > 0) reasons.push("a heavy task is running; medium tasks wait");
    if (slots.medium.used >= slots.medium.cap)
      reasons.push(`medium slots full (${slots.medium.used}/${slots.medium.cap})`);
  } else if (slots.light.used >= slots.light.cap) {
    reasons.push(`light slots full (${slots.light.used}/${slots.light.cap})`);
  }
  return reasons;
}

function resourceReasons(est: Estimate, health: HealthAssessment | null, config: Config): string[] {
  if (!health) return ["no host measurement yet"];
  const reasons: string[] = [];
  for (const alert of health.alerts)
    if (alert.blocksAdmission) reasons.push(`host: ${alert.message}`);
  if (est.pids && health.headroom !== null && health.requiredHeadroom !== null) {
    if (health.headroom - est.pids.value < health.requiredHeadroom)
      reasons.push(
        `PIDs: headroom ${health.headroom}, required ${health.requiredHeadroom}, needs ${est.pids.value}`,
      );
  }
  const { memory, cpu, disks } = health.sample;
  const reserve = config.resources.reserve;
  if (memory.availableMiB === null) reasons.push("memory unmeasured");
  else if (memory.availableMiB - reserve.memMiB < est.memMiB.value) {
    reasons.push(
      `memory: ${Math.round(memory.availableMiB)} MiB available, ${reserve.memMiB} MiB reserved, needs ${est.memMiB.value} MiB`,
    );
  }
  if (cpu.cores === null || cpu.load1 === null) reasons.push("CPU load unmeasured");
  else {
    const usable = Math.max(0, cpu.cores - reserve.cpuCores);
    const projected = (cpu.load1 + est.cpuCores.value) / cpu.cores;
    if (projected > config.resources.maxLoadRatio || cpu.load1 + est.cpuCores.value > usable) {
      reasons.push(
        `CPU: load ${cpu.load1.toFixed(2)} + ${est.cpuCores.value} on ${cpu.cores} cores exceeds ${config.resources.maxLoadRatio * 100}% or the ${reserve.cpuCores}-core reserve`,
      );
    }
  }
  for (const d of disks) {
    if (d.freeMiB - reserve.diskMiB < est.diskMiB.value) {
      reasons.push(
        `disk ${d.path}: ${Math.round(d.freeMiB)} MiB free, ${reserve.diskMiB} MiB reserved, needs ${est.diskMiB.value} MiB`,
      );
    }
  }
  return reasons;
}

/** Prefix of every reason the strategy adds; anything else is a hard reason no override lifts. */
export const STRATEGY_PREFIX = "strategy (";

/**
 * Decides which candidates could start now. It never stops running work: overload only
 * refuses new starts. Candidates arrive in priority order; the first startable one is `next`.
 * The strategy, when given, runs after every other check and can only add reasons.
 */
export function admit(
  candidates: Candidate[],
  running: RunningWork[],
  health: HealthAssessment | null,
  globalBlockers: string[],
  config: Config,
  strategy?: StrategyContext,
): AdmissionResult {
  const slots = slotUsage(running, config);
  const decisions: AdmissionResult["decisions"] = [];
  let next: string | null = null;
  let reservedFor: Candidate | null = null;
  for (const c of candidates) {
    const reasons = [...globalBlockers.map(reason), ...c.blockers];
    for (const r of running) {
      if (!r.item) continue;
      const found = conflicts(c.item, r.item).join(", ");
      if (found)
        reasons.push(
          restricted(
            `conflicts with running ${r.label}: ${found}`,
            [r.item.projectId],
            `conflicts with running work you cannot see: ${found}`,
          ),
        );
    }
    const capacity = [
      ...slotReasons(c.estimate.taskClass, slots),
      ...resourceReasons(c.estimate, health, config),
    ];
    reasons.push(...capacity.map(reason));
    if (reasons.length === 0 && reservedFor) {
      const why = "which has waited longest at higher priority";
      reasons.push(
        restricted(
          `capacity reserved for ${reservedFor.item.id}, ${why}`,
          [reservedFor.item.projectId],
          `capacity reserved for an item you cannot see, ${why}`,
        ),
      );
    }
    const verdict = strategy ? judge(c, running, strategy) : null;
    for (const r of verdict?.reasons ?? [])
      reasons.push(prefixed(`${STRATEGY_PREFIX}${strategy?.mode}): `, r));
    const startable = reasons.length === 0;
    if (startable && next === null) next = c.item.id;
    if (
      !startable &&
      !reservedFor &&
      c.blockers.length === 0 &&
      capacity.length > 0 &&
      c.agingMaxed
    )
      reservedFor = c;
    decisions.push({ itemId: c.item.id, startable, reasons, strategy: verdict });
  }
  if (strategy?.mode === "maximize-included-usage")
    next = preferCompletable(candidates, decisions, next, strategy);
  return { slots, decisions, next };
}

/**
 * In maximize mode, a `next` that would outlast the nearest reset yields to the first later
 * startable candidate that can finish before it.
 */
function preferCompletable(
  candidates: Candidate[],
  decisions: AdmissionResult["decisions"],
  next: string | null,
  strategy: StrategyContext,
): string | null {
  const left = minutesToNearestReset(strategy);
  const candidate = (id: string) => candidates.find((c) => c.item.id === id);
  const runtime = (id: string) => candidate(id)?.estimate.runtimeMin.value ?? 0;
  if (next === null || left === null || runtime(next) <= left) return next;
  const from = decisions.findIndex((d) => d.itemId === next);
  const better = decisions.slice(from + 1).find((d) => d.startable && runtime(d.itemId) <= left);
  const preferred = better && candidate(better.itemId);
  const skipped = decisions[from];
  if (!preferred || !skipped) return next;
  const resetAt = new Date(strategy.now + left * 60_000).toISOString();
  const why = `which can finish before the reset at ${resetAt}`;
  const prefers = restricted(
    `prefers ${preferred.item.id}, ${why}`,
    [preferred.item.projectId],
    `prefers an item you cannot see, ${why}`,
  );
  skipped.startable = false;
  skipped.reasons.push(prefixed(`${STRATEGY_PREFIX}${strategy.mode}): `, prefers));
  skipped.strategy = {
    verdict: "wait",
    reasons: [...(skipped.strategy?.reasons ?? []), prefers],
    limit: "nearest reset",
    until: resetAt,
    paid: false,
  };
  return preferred.item.id;
}
