// Quota windows, the readings that feed them and the strategy mode. A reading comes from the
// operator (manual) or from a documented provider source (official); without a fresh one a
// configured window is unknown, and nothing here ever fills a gap with an assumed value.
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import type { AttentionItem } from "../archon/types.ts";
import {
  actionsUsage,
  type BillingPeriod,
  billingPeriod,
  type PeriodFigures,
  periodFigures,
} from "../ci/budget.ts";
import { ciKeys } from "../ci/monitor.ts";
import type { Config, QuotaWindowConfig, StrategyMode } from "../config/schema.ts";
import { strategyModes } from "../config/schema.ts";
import type { BillingUsageItem } from "../github/client.ts";
import { type Actor, audit } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import { getSnapshot } from "../store/snapshots.ts";

export class QuotaError extends Error {}

export const readingSources = ["manual", "official"] as const;
export type ReadingSource = (typeof readingSources)[number];

export interface Reading {
  windowId: string;
  source: ReadingSource;
  used: number;
  limit: number | null;
  resetAt: string | null;
  observedAt: string;
  recordedBy: string;
  note: string | null;
}

/** `none`: no reading yet. `stale`: older than its source's maximum age. `obsolete`: its window has reset since. */
export const freshnessLevels = ["fresh", "stale", "obsolete", "none"] as const;
export type Freshness = (typeof freshnessLevels)[number];
export const windowStatuses = ["available", "near-exhaustion", "exhausted", "unknown"] as const;
export type WindowStatus = (typeof windowStatuses)[number];

export interface WindowState {
  id: string;
  label: string;
  provider: string;
  unit: QuotaWindowConfig["unit"];
  durationHours: number;
  source: ReadingSource | "unknown";
  /** The latest reading, whatever its freshness; only a fresh one is used for admission. */
  reading: Reading | null;
  freshness: Freshness;
  ageMinutes: number | null;
  /** Used share of the window from a fresh reading; null when unknown. */
  usedPercent: number | null;
  resetAt: string | null;
  status: WindowStatus;
  /** Archon reported a run stopped at a provider limit; it does not name the window. */
  limitReached: { runId: string; resetAt: string | null } | null;
}

interface ReadingRow {
  window_id: string;
  source: ReadingSource;
  used: number;
  limit_value: number | null;
  reset_at: string | null;
  observed_at: string;
  recorded_by: string;
  note: string | null;
}

function toReading(r: ReadingRow): Reading {
  return {
    windowId: r.window_id,
    source: r.source,
    used: r.used,
    limit: r.limit_value,
    resetAt: r.reset_at,
    observedAt: r.observed_at,
    recordedBy: r.recorded_by,
    note: r.note,
  };
}

function insertReading(db: Db, config: Config, r: Reading, now: number): void {
  db.query(
    `INSERT INTO quota_readings (window_id, source, used, limit_value, reset_at, observed_at, recorded_at, recorded_by, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    r.windowId,
    r.source,
    r.used,
    r.limit,
    r.resetAt,
    r.observedAt,
    new Date(now).toISOString(),
    r.recordedBy,
    r.note,
  );
  const cutoff = new Date(now - config.quota.historyDays * 86_400_000).toISOString();
  db.query("DELETE FROM quota_readings WHERE observed_at < ?").run(cutoff);
}

/** Newest first. */
export function readings(db: Db, windowId: string, limit = 50): Reading[] {
  return db
    .query<ReadingRow, [string, number]>(
      "SELECT * FROM quota_readings WHERE window_id = ? ORDER BY observed_at DESC, id DESC LIMIT ?",
    )
    .all(windowId, limit)
    .map(toReading);
}

const manualSchema = z.object({
  windowId: z.string().min(1),
  used: z.number().finite().nonnegative(),
  limit: z.number().finite().positive().optional(),
  resetAt: z.string().optional(),
  note: z.string().max(200).optional(),
});
export type ManualEntry = z.input<typeof manualSchema>;

/** Stores an operator-entered reading, observed now, and audits it. */
export function recordManualReading(
  db: Db,
  config: Config,
  raw: ManualEntry,
  actor: Actor,
  now: number,
): Reading {
  const parsed = manualSchema.safeParse(raw);
  if (!parsed.success)
    throw new QuotaError(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  const e = parsed.data;
  const window = config.quota.windows.find((w) => w.id === e.windowId);
  if (!window) throw new QuotaError(`unknown quota window ${e.windowId}`);
  if (window.unit === "percent" && e.used > 100)
    throw new QuotaError("a percent window takes a used share between 0 and 100");
  const limit = window.unit === "units" ? (e.limit ?? window.limit ?? null) : null;
  if (window.unit === "units" && limit === null)
    throw new QuotaError(`window ${window.id} counts units and needs a limit`);
  let resetAt: string | null = null;
  if (e.resetAt) {
    const at = Date.parse(e.resetAt);
    if (!Number.isFinite(at)) throw new QuotaError("reset time is not a valid date");
    if (at <= now) throw new QuotaError("reset time must be in the future");
    resetAt = new Date(at).toISOString();
  }
  const reading: Reading = {
    windowId: window.id,
    source: "manual",
    used: e.used,
    limit,
    resetAt,
    observedAt: new Date(now).toISOString(),
    recordedBy: actor.name,
    note: e.note || null,
  };
  insertReading(db, config, reading, now);
  audit(
    db,
    actor,
    "quota.manual-entry",
    window.id,
    "ok",
    {
      used: e.used,
      limit,
      resetAt,
      note: reading.note,
    },
    reading.observedAt,
  );
  return reading;
}

const statusLineSchema = z.looseObject({
  rate_limits: z
    .looseObject({
      five_hour: z.looseObject({ used_percentage: z.number(), resets_at: z.number() }).optional(),
      seven_day: z.looseObject({ used_percentage: z.number(), resets_at: z.number() }).optional(),
    })
    .optional(),
});

/**
 * Reads each window's documented provider source and stores a reading when it changed. A file
 * that is missing, unreadable, lacks the window or reports a past reset adds nothing, so the
 * window ages into unknown instead of keeping an assumed value.
 */
export function refreshOfficialReadings(db: Db, config: Config, now: number): void {
  for (const w of config.quota.windows) {
    if (!w.official) continue;
    let text: string;
    let mtime: number;
    try {
      text = readFileSync(w.official.file, "utf8");
      mtime = statSync(w.official.file).mtimeMs;
    } catch {
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      continue;
    }
    const parsed = statusLineSchema.safeParse(raw);
    const limits = parsed.success ? parsed.data.rate_limits?.[w.official.window] : undefined;
    if (!limits) continue;
    const resetMs = limits.resets_at * 1000;
    if (!Number.isFinite(resetMs) || resetMs <= now) continue;
    const reading: Reading = {
      windowId: w.id,
      source: "official",
      used: Math.min(100, Math.max(0, limits.used_percentage)),
      limit: null,
      resetAt: new Date(resetMs).toISOString(),
      observedAt: new Date(Math.min(mtime, now)).toISOString(),
      recordedBy: "claude-code-statusline",
      note: null,
    };
    const last = readings(db, w.id, 10).find((r) => r.source === "official");
    if (
      last &&
      last.used === reading.used &&
      last.resetAt === reading.resetAt &&
      last.observedAt === reading.observedAt
    )
      continue;
    insertReading(db, config, reading, now);
  }
}

export function freshnessOf(reading: Reading | null, config: Config, now: number): Freshness {
  if (!reading) return "none";
  if (reading.resetAt && Date.parse(reading.resetAt) <= now) return "obsolete";
  const maxAge =
    reading.source === "manual"
      ? config.quota.manualMaxAgeMinutes
      : config.quota.officialMaxAgeMinutes;
  return now - Date.parse(reading.observedAt) > maxAge * 60_000 ? "stale" : "fresh";
}

function percentOf(r: Reading): number | null {
  if (r.limit === null) return r.used;
  return r.limit > 0 ? (r.used / r.limit) * 100 : null;
}

/** An open Archon usage-limit report whose reset (when given) is still ahead. */
function openLimit(attention: AttentionItem[], now: number): AttentionItem | null {
  return (
    attention.find(
      (a) => a.kind === "usage_limit" && (!a.resetAt || Date.parse(a.resetAt) > now),
    ) ?? null
  );
}

export function windowStates(
  db: Db,
  config: Config,
  attention: AttentionItem[],
  now: number,
): WindowState[] {
  const hit = openLimit(attention, now);
  return config.quota.windows.map((w) => {
    const reading = readings(db, w.id, 1)[0] ?? null;
    const freshness = freshnessOf(reading, config, now);
    const fresh = freshness === "fresh" && reading ? reading : null;
    const usedPercent = fresh ? percentOf(fresh) : null;
    const limitReached = hit
      ? {
          runId: hit.runId,
          resetAt: hit.resetAt ? new Date(Date.parse(hit.resetAt)).toISOString() : null,
        }
      : null;
    let status: WindowStatus;
    if (limitReached || (usedPercent !== null && usedPercent >= 100)) status = "exhausted";
    else if (usedPercent === null) status = "unknown";
    else if (100 - usedPercent < config.quota.strategy.nearExhaustionPercent)
      status = "near-exhaustion";
    else status = "available";
    return {
      id: w.id,
      label: w.label,
      provider: w.provider,
      unit: w.unit,
      durationHours: w.durationHours,
      source: reading?.source ?? "unknown",
      reading,
      freshness,
      ageMinutes: reading ? Math.round((now - Date.parse(reading.observedAt)) / 60_000) : null,
      usedPercent: usedPercent === null ? null : Math.round(usedPercent * 10) / 10,
      resetAt: limitReached ? limitReached.resetAt : (fresh?.resetAt ?? null),
      status,
      limitReached,
    };
  });
}

export interface ActionsState {
  owner: string;
  includedMinutes: number | null;
  period: BillingPeriod;
  figures: PeriodFigures;
  /** Only an enforced account with included minutes can hold work. */
  enforced: boolean;
}

/** GitHub Actions minutes per owner of a configured repository, from round 2's billing snapshots. */
export function actionsStates(db: Db, config: Config, now: number): ActionsState[] {
  const owners = [
    ...new Set(config.projects.flatMap((p) => (p.repo ? [p.repo.split("/")[0] as string] : []))),
  ];
  return owners.map((owner) => {
    const limits = config.ci.accounts[owner];
    const period = billingPeriod(now, limits?.resetDay ?? 1);
    const usage = getSnapshot<BillingUsageItem[]>(db, ciKeys.usage(owner));
    const figures = periodFigures(
      usage?.data ? actionsUsage(usage.data) : null,
      usage?.fetchedAt ?? null,
      period,
    );
    const includedMinutes = limits?.includedMinutes ?? null;
    return {
      owner,
      includedMinutes,
      period,
      figures,
      enforced: config.quota.githubActions.enforce && includedMinutes !== null,
    };
  });
}

export interface StrategyState {
  mode: StrategyMode;
  setBy: string | null;
  setAt: string | null;
}

export function readStrategy(db: Db): StrategyState {
  const r = db
    .query<{ mode: string; set_by: string | null; set_at: string | null }, []>(
      "SELECT mode, set_by, set_at FROM strategy_state WHERE id = 1",
    )
    .get();
  const mode = strategyModes.find((m) => m === r?.mode) ?? "conservative";
  return { mode, setBy: r?.set_by ?? null, setAt: r?.set_at ?? null };
}

export function setStrategyMode(db: Db, raw: string, actor: Actor, now: number): void {
  const mode = strategyModes.find((m) => m === raw);
  if (!mode) throw new QuotaError(`unknown strategy mode ${raw}`);
  const at = new Date(now).toISOString();
  const previous = readStrategy(db).mode;
  db.query("UPDATE strategy_state SET mode = ?, set_by = ?, set_at = ? WHERE id = 1").run(
    mode,
    actor.name,
    at,
  );
  audit(db, actor, "strategy.set", mode, "ok", { previous }, at);
}

export interface WindowForecast {
  windowId: string;
  usedPercent: number | null;
  resetAt: string | null;
  /** Percent per hour between the two latest readings of the current period; null without two. */
  burnPerHour: number | null;
  burnBasis: string;
  projectedAtReset: number | null;
  exhaustsAt: string | null;
  reservedPercent: number;
  queuedPercent: number;
  /** Queued items, in priority order, whose demand fits before the reset after the reserve. */
  fitBeforeReset: number;
}

/** Projects each window to its reset from measured readings; nothing is projected from one. */
export function forecastWindow(
  db: Db,
  config: Config,
  w: WindowState,
  reservedPercent: number,
  queuedDemands: number[],
  now: number,
): WindowForecast {
  const recent = readings(db, w.id, 20).filter(
    (r) => freshnessOf(r, config, now) !== "obsolete" && r.resetAt === w.reading?.resetAt,
  );
  const [latest, previous] = recent;
  let burnPerHour: number | null = null;
  if (latest && previous) {
    const hours = (Date.parse(latest.observedAt) - Date.parse(previous.observedAt)) / 3_600_000;
    const a = percentOf(latest);
    const b = percentOf(previous);
    if (hours > 0 && a !== null && b !== null) burnPerHour = Math.max(0, (a - b) / hours);
  }
  const hoursLeft = w.resetAt ? Math.max(0, (Date.parse(w.resetAt) - now) / 3_600_000) : null;
  const projected =
    w.usedPercent !== null && burnPerHour !== null && hoursLeft !== null
      ? Math.round((w.usedPercent + burnPerHour * hoursLeft) * 10) / 10
      : null;
  const exhaustsAt =
    w.usedPercent !== null && burnPerHour && hoursLeft !== null
      ? (() => {
          const at = now + ((100 - w.usedPercent) / burnPerHour) * 3_600_000;
          return w.resetAt && at < Date.parse(w.resetAt) ? new Date(at).toISOString() : null;
        })()
      : null;
  let room = w.usedPercent === null ? 0 : 100 - w.usedPercent - reservedPercent;
  let fit = 0;
  for (const d of queuedDemands) {
    if (d > room) break;
    room -= d;
    fit += 1;
  }
  return {
    windowId: w.id,
    usedPercent: w.usedPercent,
    resetAt: w.resetAt,
    burnPerHour: burnPerHour === null ? null : Math.round(burnPerHour * 10) / 10,
    burnBasis:
      burnPerHour === null
        ? "no data (needs two readings of this period)"
        : "measured from 2 readings",
    projectedAtReset: projected,
    exhaustsAt,
    reservedPercent: Math.round(reservedPercent * 10) / 10,
    queuedPercent: Math.round(queuedDemands.reduce((a, b) => a + b, 0) * 10) / 10,
    fitBeforeReset: fit,
  };
}
