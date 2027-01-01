import type { Config } from "../config/schema.ts";
import type { Db } from "../store/db.ts";
import type { HostSample } from "./reader.ts";

export type HealthConfig = Config["health"];

export interface Alert {
  rule:
    | "pid-headroom"
    | "tasks-unreadable"
    | "zombies"
    | "pid1-not-init"
    | "pid1-not-reaping"
    | "task-growth";
  severity: "warning" | "critical";
  message: string;
  /** Critical health alerts refuse new starts; nothing running is ever stopped. */
  blocksAdmission: boolean;
}

export interface HealthAssessment {
  sample: HostSample;
  headroom: number | null;
  requiredHeadroom: number | null;
  growthPerMinute: number | null;
  alerts: Alert[];
}

const GROWTH_WINDOW_MS = 5 * 60_000;

export function requiredHeadroom(max: number, cfg: HealthConfig): number {
  return Math.max(
    Math.ceil(max * cfg.minPidHeadroomRatio),
    Math.min(cfg.minPidHeadroomAbsolute, max),
  );
}

/**
 * Task growth per minute between the oldest sample inside the window and the current one. Only
 * samples of the same cgroup compare: setting `health.cgroupPath` or a slice's tightest child
 * changing switches what `pids.current` counts.
 */
export function growthRate(current: HostSample, history: HostSample[]): number | null {
  const now = Date.parse(current.at);
  const base = history
    .filter(
      (s) =>
        s.tasks.current !== null &&
        s.tasks.source === current.tasks.source &&
        now - Date.parse(s.at) <= GROWTH_WINDOW_MS,
    )
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
  if (!base || current.tasks.current === null || base.tasks.current === null) return null;
  const minutes = (now - Date.parse(base.at)) / 60_000;
  if (minutes < 0.5) return null;
  return (current.tasks.current - base.tasks.current) / minutes;
}

export function assess(
  sample: HostSample,
  history: HostSample[],
  cfg: HealthConfig,
): HealthAssessment {
  const alerts: Alert[] = [];
  const { current, max } = sample.tasks;
  let headroom: number | null = null;
  let required: number | null = null;
  if (current === null || max === null) {
    alerts.push({
      rule: "tasks-unreadable",
      severity: "critical",
      message: `Task count or limit unreadable (${sample.tasks.source}); PID headroom cannot be verified`,
      blocksAdmission: true,
    });
  } else {
    headroom = max - current;
    required = requiredHeadroom(max, cfg);
    if (headroom < required) {
      alerts.push({
        rule: "pid-headroom",
        severity: "critical",
        message: `PID headroom ${headroom} below required ${required} (tasks ${current}/${max})`,
        blocksAdmission: true,
      });
    }
  }
  if (sample.processes.zombies > cfg.maxZombies) {
    const top = sample.processes.zombieGroups
      .slice(0, 3)
      .map((g) => `${g.comm}×${g.count}`)
      .join(", ");
    alerts.push({
      rule: "zombies",
      severity: "critical",
      message: `${sample.processes.zombies} zombie processes exceed the limit ${cfg.maxZombies} (${top})`,
      blocksAdmission: true,
    });
  }
  if (sample.pid1.comm !== null && !sample.pid1.knownInit) {
    if (sample.processes.zombieParentIsPid1 > 0) {
      alerts.push({
        rule: "pid1-not-reaping",
        severity: "critical",
        message: `PID 1 is "${sample.pid1.comm}", not an init, and ${sample.processes.zombieParentIsPid1} zombies wait for it to reap them; run the container with init: true`,
        blocksAdmission: true,
      });
    } else {
      alerts.push({
        rule: "pid1-not-init",
        severity: "warning",
        message: `PID 1 is "${sample.pid1.comm}", not a known init; orphaned children will not be reaped`,
        blocksAdmission: false,
      });
    }
  }
  const growth = growthRate(sample, history);
  if (growth !== null && growth > cfg.maxGrowthPerMinute) {
    alerts.push({
      rule: "task-growth",
      severity: "warning",
      message: `Tasks growing by ${Math.round(growth)}/min (limit ${cfg.maxGrowthPerMinute}/min)`,
      blocksAdmission: false,
    });
  }
  return { sample, headroom, requiredHeadroom: required, growthPerMinute: growth, alerts };
}

export function recordSample(db: Db, sample: HostSample, cfg: HealthConfig): void {
  db.query("INSERT INTO health_samples (at, data) VALUES (?, ?)").run(
    sample.at,
    JSON.stringify(sample),
  );
  const cutoff = new Date(Date.parse(sample.at) - cfg.historyHours * 3_600_000).toISOString();
  db.query("DELETE FROM health_samples WHERE at < ?").run(cutoff);
}

/** Samples recorded before source labels existed read as none; the next interval replaces them. */
function labelled(data: string): HostSample | null {
  const sample = JSON.parse(data) as HostSample;
  return sample.hostTasks && sample.tasks?.maxScope ? sample : null;
}

export function sampleHistory(db: Db, sinceIso: string): HostSample[] {
  return db
    .query<{ data: string }, [string]>("SELECT data FROM health_samples WHERE at >= ? ORDER BY at")
    .all(sinceIso)
    .map((r) => labelled(r.data))
    .filter((s): s is HostSample => s !== null);
}

export function latestSample(db: Db): HostSample | null {
  const row = db
    .query<{ data: string }, []>("SELECT data FROM health_samples ORDER BY id DESC LIMIT 1")
    .get();
  return row ? labelled(row.data) : null;
}

/** The assessment of the newest recorded sample, read without taking a new one. */
export function storedAssessment(db: Db, cfg: HealthConfig): HealthAssessment | null {
  const sample = latestSample(db);
  if (!sample) return null;
  const since = new Date(Date.parse(sample.at) - 10 * 60_000).toISOString();
  return assess(
    sample,
    sampleHistory(db, since).filter((s) => s.at < sample.at),
    cfg,
  );
}
