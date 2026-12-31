import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttentionItem } from "../../src/archon/types.ts";
import { parseConfig } from "../../src/config/load.ts";
import { strategyContext } from "../../src/orchestrator/planner.ts";
import {
  exhaustedSince,
  forecastWindow,
  QuotaError,
  readings,
  readStrategy,
  recordManualReading,
  refreshOfficialReadings,
  setStrategyMode,
  windowStates,
} from "../../src/scheduler/capacity.ts";
import { recentAudit } from "../../src/store/audit.ts";
import { openMemoryDatabase } from "../../src/store/db.ts";

const DIR = join(import.meta.dir, `../../.amc-tmp/capacity-${crypto.randomUUID()}`);
mkdirSync(DIR, { recursive: true });
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const NOW = Date.parse("2026-06-01T10:00:00Z");
const OPERATOR = { name: "synthetic-operator", kind: "operator" as const };
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const STATUS_FILE = join(DIR, "statusline.json");

const config = parseConfig({
  quota: {
    windows: [
      { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
      {
        id: "daily",
        label: "Daily requests",
        provider: "synthetic",
        unit: "units",
        limit: 1500,
        durationHours: 24,
      },
      {
        id: "official",
        label: "Official 5-hour",
        provider: "synthetic",
        durationHours: 5,
        official: { kind: "claude-code-statusline", file: STATUS_FILE, window: "five_hour" },
      },
    ],
  },
});

const known = (db: ReturnType<typeof openMemoryDatabase>, id: string, now: number) => {
  const w = state(db, id, now);
  if (!w) throw new Error(`window ${id} missing`);
  return w;
};

const state = (
  db: ReturnType<typeof openMemoryDatabase>,
  id: string,
  now: number,
  attention: AttentionItem[] = [],
) => windowStates(db, config, attention, now).find((w) => w.id === id);

describe("manual quota entry", () => {
  test("a reading is fresh, then stale after its maximum age, then obsolete after its reset", () => {
    const db = openMemoryDatabase();
    recordManualReading(
      db,
      config,
      { windowId: "five-hour", used: 40, resetAt: at(240) },
      OPERATOR,
      NOW,
    );
    expect(state(db, "five-hour", NOW)).toMatchObject({
      source: "manual",
      freshness: "fresh",
      usedPercent: 40,
      status: "available",
      resetAt: at(240),
    });
    expect(state(db, "five-hour", NOW + 121 * 60_000)).toMatchObject({
      freshness: "stale",
      usedPercent: null,
      status: "unknown",
      ageMinutes: 121,
    });
    expect(state(db, "five-hour", NOW + 241 * 60_000)).toMatchObject({
      freshness: "obsolete",
      status: "unknown",
    });
    const [entry] = recentAudit(db, 5, { prefix: "quota." });
    expect(entry).toMatchObject({
      actor: "synthetic-operator",
      action: "quota.manual-entry",
      target: "five-hour",
    });
  });

  test("an update without a reset time keeps the known reset while it is ahead", () => {
    const db = openMemoryDatabase();
    const read = (used: number, minutes: number, resetAt?: string) =>
      recordManualReading(
        db,
        config,
        { windowId: "five-hour", used, resetAt },
        OPERATOR,
        NOW + minutes * 60_000,
      );
    read(40, 0, at(60));
    expect(read(50, 30).resetAt).toBe(at(60));
    expect(read(5, 90).resetAt).toBeNull();
  });

  test("units are converted against the configured limit", () => {
    const db = openMemoryDatabase();
    recordManualReading(db, config, { windowId: "daily", used: 1425 }, OPERATOR, NOW);
    expect(state(db, "daily", NOW)).toMatchObject({ usedPercent: 95, status: "near-exhaustion" });
  });

  test("invalid entries are refused", () => {
    const db = openMemoryDatabase();
    const bad = [
      { windowId: "nope", used: 1 },
      { windowId: "five-hour", used: 101 },
      { windowId: "five-hour", used: -1 },
      { windowId: "five-hour", used: 1, resetAt: at(-1) },
    ];
    for (const entry of bad)
      expect(() => recordManualReading(db, config, entry, OPERATOR, NOW)).toThrow(QuotaError);
    const noLimit = parseConfig({
      quota: {
        windows: [{ id: "u", label: "u", provider: "p", unit: "units", durationHours: 24 }],
      },
    });
    expect(() =>
      recordManualReading(db, noLimit, { windowId: "u", used: 3 }, OPERATOR, NOW),
    ).toThrow("needs a limit");
    expect(readings(db, "five-hour")).toEqual([]);
  });

  test("an open Archon usage limit exhausts every configured window until its reset", () => {
    const db = openMemoryDatabase();
    recordManualReading(db, config, { windowId: "five-hour", used: 10 }, OPERATOR, NOW);
    const limit: AttentionItem[] = [
      { kind: "usage_limit", runId: "run-synthetic", workflow: "demo", resetAt: at(60) },
    ];
    const held = state(db, "five-hour", NOW, limit);
    expect(held).toMatchObject({
      status: "exhausted",
      resetAt: at(60),
      limitReached: { runId: "run-synthetic" },
    });
    expect(state(db, "five-hour", NOW + 61 * 60_000, limit)?.limitReached).toBeNull();
  });
});

describe("official status-line readings", () => {
  const write = (body: string, mtime = NOW) => {
    writeFileSync(STATUS_FILE, body);
    utimesSync(STATUS_FILE, mtime / 1000, mtime / 1000);
  };
  const statusLine = (used: number, resetsAt: number) =>
    JSON.stringify({
      rate_limits: { five_hour: { used_percentage: used, resets_at: resetsAt / 1000 } },
    });

  test("the documented status-line JSON becomes an official reading, once per change", () => {
    const db = openMemoryDatabase();
    write(statusLine(23.5, NOW + 3_600_000));
    refreshOfficialReadings(db, config, NOW);
    refreshOfficialReadings(db, config, NOW + 60_000);
    expect(readings(db, "official")).toHaveLength(1);
    expect(state(db, "official", NOW)).toMatchObject({
      source: "official",
      usedPercent: 23.5,
      resetAt: at(60),
      freshness: "fresh",
    });
    expect(state(db, "official", NOW + 31 * 60_000)?.freshness).toBe("stale");
  });

  test("a missing window, invalid JSON or a past reset adds no reading", () => {
    const db = openMemoryDatabase();
    for (const body of [
      "{not json",
      JSON.stringify({
        rate_limits: { seven_day: { used_percentage: 5, resets_at: (NOW + 3_600_000) / 1000 } },
      }),
      statusLine(40, NOW - 1000),
    ]) {
      write(body);
      refreshOfficialReadings(db, config, NOW);
    }
    rmSync(STATUS_FILE);
    refreshOfficialReadings(db, config, NOW);
    expect(readings(db, "official")).toEqual([]);
    expect(state(db, "official", NOW)).toMatchObject({
      source: "unknown",
      freshness: "none",
      status: "unknown",
    });
  });

  test("the latest reading wins whichever source it came from", () => {
    const db = openMemoryDatabase();
    write(statusLine(30, NOW + 3_600_000), NOW - 60_000);
    refreshOfficialReadings(db, config, NOW);
    recordManualReading(db, config, { windowId: "official", used: 45 }, OPERATOR, NOW);
    expect(state(db, "official", NOW)).toMatchObject({ source: "manual", usedPercent: 45 });
  });
});

describe("forecast", () => {
  test("a burn rate needs two readings of the same period", () => {
    const db = openMemoryDatabase();
    recordManualReading(
      db,
      config,
      { windowId: "five-hour", used: 20, resetAt: at(240) },
      OPERATOR,
      NOW,
    );
    const one = forecastWindow(db, config, known(db, "five-hour", NOW), 0, 0, [8, 8], NOW);
    expect(one).toMatchObject({ burnPerHour: null, projectedAtReset: null, fitBeforeReset: 2 });
    const keep70 = forecastWindow(db, config, known(db, "five-hour", NOW), 0, 70, [8, 8], NOW);
    expect(keep70.fitBeforeReset).toBe(1);
    expect(one.burnBasis).toContain("insufficient data");
    const later = NOW + 60 * 60_000;
    recordManualReading(
      db,
      config,
      { windowId: "five-hour", used: 50, resetAt: at(240) },
      OPERATOR,
      later,
    );
    const two = forecastWindow(db, config, known(db, "five-hour", later), 8, 0, [42, 8], later);
    expect(two).toMatchObject({
      burnPerHour: 30,
      burnBasis: "measured over 1h 0m (2 readings)",
      projectedAtReset: 100,
      exhaustsAt: at(160),
      reservedPercent: 8,
      fitBeforeReset: 1,
    });
  });

  test("no fit count while the used share is unknown", () => {
    const db = openMemoryDatabase();
    const unknown = forecastWindow(db, config, known(db, "five-hour", NOW), 0, 0, [8], NOW);
    expect(unknown).toMatchObject({ usedPercent: null, fitBeforeReset: null });
  });

  test("an exhaustion without a reset time starts at its first exhausted reading", () => {
    const db = openMemoryDatabase();
    const read = (used: number, minutes: number, resetAt?: string) =>
      recordManualReading(
        db,
        config,
        { windowId: "five-hour", used, resetAt },
        OPERATOR,
        NOW + minutes * 60_000,
      );
    expect(exhaustedSince(db, "five-hour")).toBeNull();
    read(100, 0);
    read(100, 10);
    expect(exhaustedSince(db, "five-hour")).toBe(at(0));
    read(40, 20);
    expect(exhaustedSince(db, "five-hour")).toBeNull();
    read(100, 30);
    expect(exhaustedSince(db, "five-hour")).toBe(at(30));
    read(100, 40, at(300));
    expect(exhaustedSince(db, "five-hour")).toBeNull();
  });

  test("readings too close together give no burn rate, projection or exhaustion time", () => {
    const db = openMemoryDatabase();
    const read = (used: number, minutes: number) =>
      recordManualReading(
        db,
        config,
        { windowId: "five-hour", used, resetAt: at(240) },
        OPERATOR,
        NOW + minutes * 60_000,
      );
    read(20, 0);
    read(30, 2);
    const close = forecastWindow(
      db,
      config,
      known(db, "five-hour", NOW + 2 * 60_000),
      0,
      0,
      [],
      NOW,
    );
    expect(close).toMatchObject({ burnPerHour: null, projectedAtReset: null, exhaustsAt: null });
    expect(close.burnBasis).toBe(
      "insufficient data (needs two readings of this period at least 30 min apart)",
    );
    read(35, 40);
    const spread = forecastWindow(
      db,
      config,
      known(db, "five-hour", NOW + 40 * 60_000),
      0,
      0,
      [],
      NOW + 40 * 60_000,
    );
    expect(spread).toMatchObject({
      burnPerHour: 22.5,
      burnBasis: "measured over 0h 40m (3 readings)",
      projectedAtReset: 100,
    });
  });
});

describe("strategy mode", () => {
  test("defaults to conservative and every change is audited", () => {
    const db = openMemoryDatabase();
    expect(readStrategy(db).mode).toBe("conservative");
    setStrategyMode(db, "maximize-included-usage", OPERATOR, NOW);
    expect(readStrategy(db)).toEqual({
      mode: "maximize-included-usage",
      setBy: "synthetic-operator",
      setAt: at(0),
    });
    expect(recentAudit(db, 5, { prefix: "strategy." })[0]).toMatchObject({
      action: "strategy.set",
      target: "maximize-included-usage",
    });
    expect(() => setStrategyMode(db, "burn-it-all", OPERATOR, NOW)).toThrow(QuotaError);
  });

  test("without configured quota no strategy context exists, so admission is unchanged", () => {
    expect(strategyContext(openMemoryDatabase(), parseConfig({}), NOW)).toBeNull();
    expect(strategyContext(openMemoryDatabase(), config, NOW)?.mode).toBe("conservative");
  });
});
