import type { Config, OperatingWindow } from "../config/schema.ts";
import { type Actor, audit } from "../store/audit.ts";
import type { Db } from "../store/db.ts";

export const modes = ["disabled", "timeboxed", "hours", "continuous"] as const;
export type Mode = (typeof modes)[number];

export interface OrchestratorState {
  mode: Mode;
  modeUntil: string | null;
  modeSetBy: string | null;
  modeSetAt: string | null;
  emergencyStop: boolean;
  stopReason: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  acknowledgedArchonVersion: string | null;
  lastTickAt: string | null;
}

export class StateError extends Error {}

interface Row {
  mode: string;
  mode_until: string | null;
  mode_set_by: string | null;
  mode_set_at: string | null;
  emergency_stop: number;
  stop_reason: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  acknowledged_archon_version: string | null;
  last_tick_at: string | null;
}

export function readState(db: Db): OrchestratorState {
  const r = db.query<Row, []>("SELECT * FROM orchestrator_state WHERE id = 1").get();
  if (!r) throw new StateError("orchestrator_state row missing");
  return {
    mode: r.mode as Mode,
    modeUntil: r.mode_until,
    modeSetBy: r.mode_set_by,
    modeSetAt: r.mode_set_at,
    emergencyStop: r.emergency_stop === 1,
    stopReason: r.stop_reason,
    leaseOwner: r.lease_owner,
    leaseExpiresAt: r.lease_expires_at,
    acknowledgedArchonVersion: r.acknowledged_archon_version,
    lastTickAt: r.last_tick_at,
  };
}

export type ModeRequest =
  | { mode: "disabled" }
  | { mode: "timeboxed"; until: string }
  | { mode: "hours"; confirm: boolean }
  | { mode: "continuous"; confirm: boolean };

export const READ_ONLY_REASON = "read-only instance (access.readOnly)";

export function setMode(db: Db, req: ModeRequest, actor: Actor, config: Config, now: number): void {
  if (req.mode !== "disabled") {
    if (config.access.readOnly)
      throw new StateError(`${READ_ONLY_REASON}: autonomy cannot be enabled`);
    if (!config.autonomy.allowedModes.includes(req.mode))
      throw new StateError(`${req.mode} mode is not allowed by autonomy.allowedModes`);
  }
  if (req.mode === "timeboxed") {
    const until = Date.parse(req.until);
    const maxHours = config.autonomy.maxTimeboxHours;
    if (!Number.isFinite(until) || until <= now)
      throw new StateError("a time-boxed run needs an end time in the future");
    if (until - now > maxHours * 3_600_000)
      throw new StateError(
        `a time-boxed run lasts at most ${maxHours} hours (autonomy.maxTimeboxHours); use operating hours or continuous mode`,
      );
  }
  if (req.mode === "hours" && config.orchestrator.operatingHours.length === 0) {
    throw new StateError(
      "operating-hours mode needs orchestrator.operatingHours in the configuration",
    );
  }
  if (req.mode === "hours" && !req.confirm) {
    throw new StateError("operating-hours mode must be confirmed explicitly");
  }
  if (req.mode === "continuous" && !req.confirm) {
    throw new StateError("continuous mode must be confirmed explicitly");
  }
  const at = new Date(now).toISOString();
  db.query(
    "UPDATE orchestrator_state SET mode = ?, mode_until = ?, mode_set_by = ?, mode_set_at = ? WHERE id = 1",
  ).run(
    req.mode,
    req.mode === "timeboxed" ? new Date(Date.parse(req.until)).toISOString() : null,
    actor.name,
    at,
  );
  audit(db, actor, "mode.set", req.mode, "ok", { ...req }, at);
}

export function setEmergencyStop(
  db: Db,
  stop: boolean,
  reason: string | null,
  actor: Actor,
  now: number,
): void {
  const at = new Date(now).toISOString();
  db.query("UPDATE orchestrator_state SET emergency_stop = ?, stop_reason = ? WHERE id = 1").run(
    stop ? 1 : 0,
    stop ? reason : null,
  );
  audit(
    db,
    actor,
    stop ? "emergency-stop.engage" : "emergency-stop.clear",
    null,
    "ok",
    { reason },
    at,
  );
}

export function acknowledgeArchonVersion(db: Db, version: string, actor: Actor, now: number): void {
  db.query("UPDATE orchestrator_state SET acknowledged_archon_version = ? WHERE id = 1").run(
    version,
  );
  audit(db, actor, "archon-version.acknowledge", version, "ok", {}, new Date(now).toISOString());
}

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export function withinWindows(windows: OperatingWindow[], timezone: string, now: number): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  const current = Number(get("hour")) * 60 + Number(get("minute"));
  return windows.some((w) => {
    if (!w.days.includes(day)) return false;
    const start = minutes(w.start);
    const end = minutes(w.end);
    return start <= end ? current >= start && current < end : current >= start || current < end;
  });
}

/**
 * Whether autonomous actions may run now, and why not when they may not. Reads and writes
 * nothing, so views can show it; `autonomyActive` is what the orchestrator acts on.
 * The autonomy policy binds the persisted mode too, so narrowing it in the config takes effect on restart.
 */
export function autonomyStatus(
  s: OrchestratorState,
  config: Config,
  now: number,
): { active: boolean; reason: string; timeboxEnded?: true } {
  if (config.access.readOnly) return { active: false, reason: READ_ONLY_REASON };
  if (s.emergencyStop)
    return { active: false, reason: `emergency stop: ${s.stopReason ?? "engaged"}` };
  if (s.mode !== "disabled" && !config.autonomy.allowedModes.includes(s.mode))
    return { active: false, reason: `${s.mode} mode is not allowed by autonomy.allowedModes` };
  switch (s.mode) {
    case "disabled":
      return { active: false, reason: "autonomy disabled" };
    case "timeboxed": {
      const until = timeboxEnd(s, config.autonomy.maxTimeboxHours);
      return until !== null && until > now
        ? { active: true, reason: `time-boxed until ${new Date(until).toISOString()}` }
        : {
            active: false,
            reason: "time box ended; the next tick disables autonomy",
            timeboxEnded: true,
          };
    }
    case "hours": {
      const { operatingHours, timezone } = config.orchestrator;
      return withinWindows(operatingHours, timezone, now)
        ? { active: true, reason: "inside operating hours" }
        : {
            active: false,
            reason: `outside operating hours (orchestrator.operatingHours, ${timezone})`,
          };
    }
    case "continuous":
      return {
        active: true,
        reason: `continuous (confirmed by ${s.modeSetBy ?? "operator"} at ${s.modeSetAt})`,
      };
  }
}

/** `autonomyStatus` of the persisted state; an ended time box reverts to disabled here. */
export function autonomyActive(
  db: Db,
  config: Config,
  now: number,
): { active: boolean; reason: string } {
  const s = readState(db);
  const status = autonomyStatus(s, config, now);
  if (!status.timeboxEnded) return { active: status.active, reason: status.reason };
  db.query("UPDATE orchestrator_state SET mode = 'disabled', mode_until = NULL WHERE id = 1").run();
  audit(
    db,
    { name: "orchestrator", kind: "orchestrator" },
    "mode.expired",
    "timeboxed",
    "ok",
    { until: s.modeUntil },
    new Date(now).toISOString(),
  );
  return { active: false, reason: "time box expired; autonomy disabled" };
}

/** A time box ends at its recorded end, or earlier when autonomy.maxTimeboxHours has since been lowered. */
export function timeboxEnd(s: OrchestratorState, maxHours: number): number | null {
  if (!s.modeUntil) return null;
  const until = Date.parse(s.modeUntil);
  const setAt = s.modeSetAt ? Date.parse(s.modeSetAt) : Number.NaN;
  return Number.isFinite(setAt) ? Math.min(until, setAt + maxHours * 3_600_000) : until;
}

/** Only one instance acts at a time; the lease expires if its holder stops renewing it. */
export function acquireLease(db: Db, owner: string, ttlMs: number, now: number): boolean {
  const expires = new Date(now + ttlMs).toISOString();
  const nowIso = new Date(now).toISOString();
  const result = db
    .query(
      `UPDATE orchestrator_state SET lease_owner = ?, lease_expires_at = ?, last_tick_at = ?
       WHERE id = 1 AND (lease_owner IS NULL OR lease_owner = ? OR lease_expires_at < ?)`,
    )
    .run(owner, expires, nowIso, owner, nowIso);
  return result.changes === 1;
}

export function releaseLease(db: Db, owner: string): void {
  db.query(
    "UPDATE orchestrator_state SET lease_owner = NULL, lease_expires_at = NULL WHERE id = 1 AND lease_owner = ?",
  ).run(owner);
}
