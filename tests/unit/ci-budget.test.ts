import { describe, expect, test } from "bun:test";
import {
  actionsUsage,
  billableMinutes,
  billingPeriod,
  forecast,
  thresholdCrossings,
} from "../../src/ci/budget.ts";

const at = (iso: string) => Date.parse(iso);

describe("CI budget", () => {
  test("a period resetting on the 28th spans the month end", () => {
    expect(billingPeriod(at("2026-07-03T12:00:00Z"), 28)).toMatchObject({
      start: "2026-06-28T00:00:00.000Z",
      end: "2026-07-28T00:00:00.000Z",
      totalDays: 30,
    });
    expect(billingPeriod(at("2026-07-28T00:00:00Z"), 28).start).toBe("2026-07-28T00:00:00.000Z");
    expect(billingPeriod(at("2026-01-10T00:00:00Z"), 15).start).toBe("2025-12-15T00:00:00.000Z");
  });

  test("standard runners are free on public repositories; jobs round up to whole minutes", () => {
    const job = {
      started_at: "2026-06-01T10:00:00Z",
      completed_at: "2026-06-01T10:01:01Z",
      labels: ["ubuntu-latest"],
    };
    expect(billableMinutes(job, true).billable).toBe(0);
    expect(billableMinutes(job, false).billable).toBe(2);
    expect(billableMinutes({ ...job, labels: ["ubuntu-latest-16-cores"] }, true).billable).toBe(2);
    expect(billableMinutes({ ...job, labels: ["self-hosted"] }, false).billable).toBe(0);
    expect(billableMinutes({ ...job, started_at: null }, false).billable).toBe(0);
  });

  test("a forecast needs a full elapsed day and a measured job", () => {
    const young = billingPeriod(at("2026-06-01T10:00:00Z"), 1);
    expect(forecast(30, 5, young)).toBeNull();
    const tenDays = billingPeriod(at("2026-06-11T00:00:00Z"), 1);
    expect(forecast(100, 5, tenDays)).toBe(300);
    expect(forecast(0, 0, tenDays)).toBeNull();
  });

  test("only the highest reached alert percentage is reported per kind", () => {
    const limits = { includedMinutes: 3000, budgetUsd: 10 };
    expect(
      thresholdCrossings(
        { reportedMinutes: 2760, reportedNetUsd: 1, forecastMinutes: 3300 },
        limits,
        [75, 90, 100],
      ),
    ).toEqual([
      { kind: "used-minutes", percent: 90, value: 2760, limit: 3000 },
      { kind: "forecast-minutes", percent: 100, value: 3300, limit: 3000 },
    ]);
    expect(
      thresholdCrossings(
        { reportedMinutes: 2760, reportedNetUsd: null, forecastMinutes: null },
        {},
        [90],
      ),
    ).toEqual([]);
  });

  test("usage sums Actions minutes and amounts only", () => {
    const item = {
      date: "2026-06-01",
      sku: "Actions Linux",
      unitType: "Minutes",
      grossAmount: 1,
      discountAmount: 0.5,
      netAmount: 0.5,
    };
    expect(
      actionsUsage([
        { ...item, product: "Actions", quantity: 120 },
        { ...item, product: "Packages", quantity: 99, unitType: "GigabyteHours" },
      ]),
    ).toEqual({ minutes: 120, grossUsd: 1, discountUsd: 0.5, netUsd: 0.5 });
  });
});
