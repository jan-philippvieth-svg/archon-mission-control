import { describe, expect, test } from "bun:test";
import { parseConfig } from "../../src/config/load.ts";
import {
  type QuotaWindowConfig,
  type StrategyMode,
  strategyModes,
  type TaskClass,
  taskClasses,
} from "../../src/config/schema.ts";
import { assess } from "../../src/health/monitor.ts";
import type { WorkItem } from "../../src/queue/queue.ts";
import { admit, type Candidate, type RunningWork } from "../../src/scheduler/admission.ts";
import type { WindowState } from "../../src/scheduler/capacity.ts";
import { conflicts, globsOverlap } from "../../src/scheduler/conflicts.ts";
import { type CiHistory, estimate } from "../../src/scheduler/estimate.ts";
import { type Reason, redact } from "../../src/scheduler/reason.ts";
import { aiDemand, type StrategyContext } from "../../src/scheduler/strategy.ts";
import { checkCounts } from "../../src/web/views/dashboard.tsx";
import { simulatedSample } from "../fixtures/harness.ts";

const config = parseConfig({});
const NOW = Date.parse("2026-06-01T10:00:00Z");
const healthy = assess(simulatedSample(NOW), [], config.health);
const noClassTokens = { light: [], medium: [], heavy: [] };
const noHistory = { runtimeMin: [], tokens: [], costUsd: [], classTokens: noClassTokens };

function item(id: string, overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    projectId: "p1",
    title: id,
    body: "",
    source: "dashboard",
    issueNumber: null,
    issueUrl: null,
    labels: [],
    taskClass: "medium",
    workflow: null,
    manualScore: null,
    pinned: false,
    paused: false,
    deferredUntil: null,
    state: "queued",
    phase: null,
    branch: null,
    baseBranch: null,
    files: [],
    interfaces: [],
    databases: [],
    ports: [],
    isolated: true,
    conversationId: null,
    currentRunId: null,
    autoResumes: 0,
    createdBy: "test",
    createdAt: new Date(NOW).toISOString(),
    waitingSince: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    dependsOn: [],
    ...overrides,
  };
}

const candidate = (i: WorkItem, agingMaxed = false): Candidate => ({
  item: i,
  estimate: estimate(i.taskClass, noHistory, config),
  blockers: [],
  agingMaxed,
});
/** The reasons a reader who sees only project p1 reads, joined. */
const readInP1 = (reasons: Reason[] | undefined) =>
  redact(reasons ?? [], (p) => p === "p1")
    .map((r) => r.text)
    .join("; ");
const running = (
  id: string,
  taskClass: TaskClass,
  extra: Partial<RunningWork> = {},
): RunningWork => ({
  id,
  label: id,
  taskClass,
  phase: null,
  item: null,
  projectId: null,
  ...extra,
});

describe("slot caps", () => {
  test("two medium tasks fill the medium slots", () => {
    const r = admit(
      [candidate(item("c"))],
      [running("a", "medium"), running("b", "medium")],
      healthy,
      [],
      config,
    );
    expect(r.next).toBeNull();
    expect(r.decisions[0]?.reasons.map((r) => r.text)).toContain("medium slots full (2/2)");
  });

  test("one heavy task excludes medium tasks but admits light background work", () => {
    const r = admit(
      [candidate(item("m")), candidate(item("l", { taskClass: "light" }))],
      [running("h", "heavy")],
      healthy,
      [],
      config,
    );
    expect(r.decisions[0]?.reasons.map((r) => r.text)).toContain(
      "a heavy task is running; medium tasks wait",
    );
    expect(r.next).toBe("l");
  });

  test("a heavy task waits for running medium tasks", () => {
    const r = admit(
      [candidate(item("h", { taskClass: "heavy" }))],
      [running("m", "medium")],
      healthy,
      [],
      config,
    );
    expect(r.decisions[0]?.reasons[0]?.text).toContain("a heavy task waits");
  });

  test("work waiting on external CI only holds a light slot", () => {
    const r = admit(
      [candidate(item("c"))],
      [running("a", "medium"), running("b", "medium", { phase: "waiting_external_ci" })],
      healthy,
      [],
      config,
    );
    expect(r.slots.medium.used).toBe(1);
    expect(r.next).toBe("c");
  });
});

describe("measured capacity", () => {
  test("PID headroom below the threshold refuses every start", () => {
    const low = assess(
      simulatedSample(NOW, {
        tasks: {
          current: 8000,
          max: 8192,
          source: "simulated",
          scope: "archon-cgroup",
          maxScope: "archon-cgroup",
        },
      }),
      [],
      config.health,
    );
    const r = admit([candidate(item("l", { taskClass: "light" }))], [], low, [], config);
    expect(r.next).toBeNull();
    expect(r.decisions[0]?.reasons.map((r) => r.text).join()).toContain("PID headroom");
  });

  test("too many zombies refuse starts", () => {
    const zombies = assess(
      simulatedSample(NOW, {
        processes: {
          scope: "host",
          total: 200,
          zombies: 40,
          zombieGroups: [{ comm: "git", count: 40, oldestAgeSeconds: 900, parents: [55] }],
          zombieParentIsPid1: 0,
        },
      }),
      [],
      config.health,
    );
    expect(
      admit([candidate(item("a"))], [], zombies, [], config)
        .decisions[0]?.reasons.map((r) => r.text)
        .join(),
    ).toContain("zombie");
  });

  test("memory reserve for the OS and services is respected", () => {
    const tight = assess(
      simulatedSample(NOW, {
        memory: {
          usedMiB: 14000,
          limitMiB: 16384,
          availableMiB: 2384,
          source: "simulated",
          scope: "host",
        },
      }),
      [],
      config.health,
    );
    const r = admit(
      [candidate(item("m")), candidate(item("l", { taskClass: "light" }))],
      [],
      tight,
      [],
      config,
    );
    expect(r.decisions[0]?.reasons[0]?.text).toContain(
      "memory: 2384 MiB available, 1024 MiB reserved, needs 1536 MiB",
    );
    expect(r.next).toBe("l");
  });

  test("no measurement means no start", () => {
    expect(
      admit([candidate(item("a"))], [], null, [], config).decisions[0]?.reasons.map((r) => r.text),
    ).toEqual(["no host measurement yet"]);
  });

  test("an aged item blocked by capacity reserves it against lower-priority backfill", () => {
    const r = admit(
      [candidate(item("old-medium"), true), candidate(item("l", { taskClass: "light" }))],
      [running("h", "heavy")],
      healthy,
      [],
      config,
    );
    expect(r.next).toBeNull();
    expect(r.decisions[1]?.reasons[0]?.text).toContain("capacity reserved for old-medium");
  });

  test("capacity reserved for another realm's item does not name it", () => {
    const r = admit(
      [
        candidate(item("wi-hidden", { projectId: "p2" }), true),
        candidate(item("l", { taskClass: "light" })),
      ],
      [running("h", "heavy")],
      healthy,
      [],
      config,
    );
    expect(readInP1(r.decisions[1]?.reasons)).toBe(
      "capacity reserved for an item you cannot see, which has waited longest at higher priority",
    );
  });
});

describe("conflicts serialise work", () => {
  const base = item("a", { branch: "feature/x", files: ["src/api/**"], ports: [8080] });
  test.each([
    ["same branch", item("b", { branch: "feature/x" }), "same branch feature/x"],
    [
      "stacked branch",
      item("b", { branch: "feature/y", baseBranch: "feature/x" }),
      "b is stacked on feature/x",
    ],
    [
      "overlapping files",
      item("b", { files: ["src/api/users.ts"] }),
      "overlapping files (src/api/**)",
    ],
    [
      "same port across projects",
      item("b", { projectId: "p2", ports: [8080] }),
      "both use port 8080",
    ],
    ["no isolation", item("b", { isolated: false }), "same repository without worktree isolation"],
  ])("%s", (_name, other, reason) => {
    expect(conflicts(base, other)).toContain(reason);
    const r = admit(
      [candidate(other)],
      [running("ra", "medium", { item: base })],
      healthy,
      [],
      config,
    );
    expect(r.next).toBeNull();
  });

  test("a conflict with another realm's running work names neither the work nor its label", () => {
    const hidden = item("wi-hidden", { projectId: "p2", ports: [8080] });
    const r = admit(
      [candidate(item("b", { ports: [8080] }))],
      [running("ra", "light", { item: hidden, label: "Synthetic hidden run", projectId: "p2" })],
      healthy,
      [],
      config,
    );
    expect(r.decisions[0]?.reasons.map((x) => x.text)).toEqual([
      "conflicts with running Synthetic hidden run: both use port 8080",
    ]);
    expect(readInP1(r.decisions[0]?.reasons)).toBe(
      "conflicts with running work you cannot see: both use port 8080",
    );
  });

  test("independent work in other projects runs in parallel", () => {
    expect(conflicts(base, item("b", { projectId: "p2", branch: "feature/x" }))).toEqual([]);
    expect(globsOverlap("docs/**", "src/**")).toBe(false);
  });
});

describe("estimates", () => {
  test("runtime and tokens are refined from measured history, CPU and memory stay config", () => {
    const e = estimate(
      "medium",
      { runtimeMin: [40, 50], tokens: [300_000], costUsd: [1.2], classTokens: noClassTokens },
      config,
    );
    expect(e.runtimeMin).toEqual({ value: 43, basis: "measured (2 runs)" });
    expect(e.tokens.basis).toBe("measured (1 run)");
    expect(e.memMiB.basis).toBe("estimate (config, medium)");
  });
});

describe("CI check counts", () => {
  test("cancelled, startup_failure, action_required, stale or blocked checks never count as passed", () => {
    const check = (name: string, conclusion: string | null, status = "completed") => ({
      name,
      status,
      conclusion,
    });
    expect(
      checkCounts(
        [
          check("lint", "success"),
          check("test", "failure"),
          check("e2e", "failure"),
          check("a", "cancelled"),
          check("b", "startup_failure"),
          check("c", "action_required"),
          check("d", "stale"),
          check("docs", "skipped"),
          check("build", null, "queued"),
        ],
        ["e2e"],
      ),
    ).toEqual({ passed: 1, failed: 1, notRun: 4, blocked: 1, skipped: 1, pending: 1 });
  });
});

describe("quota strategy", () => {
  const quota = (extra: Record<string, unknown> = {}) =>
    parseConfig({
      quota: {
        windows: [
          { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
        ],
        ...extra,
      },
    });
  const qconfig = quota();
  const minutes = (n: number) => new Date(NOW + n * 60_000).toISOString();
  const win = (overrides: Partial<WindowState> = {}): WindowState => ({
    id: "five-hour",
    label: "5-hour window",
    provider: "synthetic",
    unit: "percent",
    durationHours: 5,
    source: "manual",
    reading: null,
    freshness: "fresh",
    ageMinutes: 1,
    usedPercent: 10,
    resetAt: minutes(240),
    status: "available",
    limitReached: null,
    ...overrides,
  });
  const ctx = (
    mode: StrategyMode,
    windows: WindowState[],
    extra: Partial<StrategyContext> = {},
  ): StrategyContext => ({
    mode,
    windows,
    actions: [],
    owners: new Map(),
    config: qconfig,
    now: NOW,
    ...extra,
  });
  const qcandidate = (
    i: WorkItem,
    cfg = qconfig,
    ci: { repo: boolean; history: CiHistory | null } = { repo: false, history: null },
  ) => ({
    item: i,
    estimate: estimate(i.taskClass, noHistory, cfg, ci),
    blockers: [],
    agingMaxed: false,
  });
  const light = () => qcandidate(item("l", { taskClass: "light" }));
  const medium = () => qcandidate(item("m"));
  const verdict = (r: ReturnType<typeof admit>, id: string) =>
    r.decisions.find((d) => d.itemId === id)?.strategy;

  const measured = (classTokens: Partial<Record<TaskClass, number[]>>) => ({
    ...noHistory,
    tokens: Object.values(classTokens).flat(),
    classTokens: { ...noClassTokens, ...classTokens },
  });
  const demands = (history: ReturnType<typeof measured>) =>
    taskClasses.map((c) => {
      const window = qconfig.quota.windows[0] as QuotaWindowConfig;
      return aiDemand(estimate(c, history, qconfig), window, qconfig);
    });

  test("measured tokens scale only their own class's demand, so light never outranks heavier classes", () => {
    expect(demands(measured({ medium: [100_000] }))).toEqual([
      { value: 2, basis: "estimate (config, light)" },
      { value: 2, basis: "scaled from measured medium tokens (1 run)" },
      { value: 20, basis: "estimate (config, heavy)" },
    ]);
  });

  test("a larger class never needs less than a smaller class measured", () => {
    expect(demands(measured({ light: [300_000] }))).toEqual([
      { value: 12, basis: "scaled from measured light tokens (1 run)" },
      {
        value: 12,
        basis: "raised to the light figure, scaled from measured light tokens (1 run)",
      },
      { value: 20, basis: "estimate (config, heavy)" },
    ]);
  });

  test("maximize suggests downsizing only when the measured light figure fits", () => {
    const heavy = (history: ReturnType<typeof measured>) => ({
      item: item("h", { taskClass: "heavy" }),
      estimate: estimate("heavy", history, qconfig),
      blockers: [],
      agingMaxed: false,
    });
    const run = (history: ReturnType<typeof measured>) =>
      verdict(
        admit(
          [heavy(history)],
          [],
          healthy,
          [],
          qconfig,
          ctx("maximize-included-usage", [win({ usedPercent: 80 })]),
        ),
        "h",
      );
    expect(run(measured({}))?.verdict).toBe("downsize");
    const held = run(measured({ light: [400_000] }));
    expect(held?.verdict).toBe("wait");
    expect(held?.limit).toBe("5-hour window remaining");
  });

  test("without quota inputs the strategy adds nothing", () => {
    const cs = [medium(), light()];
    const without = admit(cs, [], healthy, [], qconfig);
    const withCtx = admit(cs, [], healthy, [], qconfig, ctx("conservative", []));
    expect(withCtx.next).toBe(without.next);
    expect(withCtx.decisions.map((d) => [d.itemId, d.startable, d.reasons])).toEqual(
      without.decisions.map((d) => [d.itemId, d.startable, d.reasons]),
    );
  });

  test("near a reset, maximize prefers an item that finishes before it", () => {
    const r = admit(
      [medium(), light()],
      [],
      healthy,
      [],
      qconfig,
      ctx("maximize-included-usage", [win({ usedPercent: 50, resetAt: minutes(30) })]),
    );
    expect(r.next).toBe("l");
    const m = r.decisions.find((d) => d.itemId === "m");
    expect(m?.startable).toBe(false);
    expect(m?.reasons.map((r) => r.text).join()).toContain(
      `strategy (maximize-included-usage): prefers l, which can finish before the reset at ${minutes(30)}`,
    );
    expect(verdict(r, "m")?.until).toBe(minutes(30));
  });

  test("maximize does not name a preferred item of another realm", () => {
    const r = admit(
      [medium(), qcandidate(item("wi-hidden", { taskClass: "light", projectId: "p2" }))],
      [],
      healthy,
      [],
      qconfig,
      ctx("maximize-included-usage", [win({ usedPercent: 50, resetAt: minutes(30) })]),
    );
    expect(r.next).toBe("wi-hidden");
    const m = r.decisions.find((d) => d.itemId === "m");
    expect(readInP1(m?.reasons)).toBe(
      `strategy (maximize-included-usage): prefers an item you cannot see, which can finish before the reset at ${minutes(30)}`,
    );
    expect(readInP1(verdict(r, "m")?.reasons)).not.toContain("wi-hidden");
  });

  test("near exhaustion, maximize starts only small items and asks to downsize the rest", () => {
    const r = admit(
      [medium(), light()],
      [],
      healthy,
      [],
      qconfig,
      ctx("maximize-included-usage", [win({ usedPercent: 86 })]),
    );
    expect(verdict(r, "m")?.verdict).toBe("downsize");
    expect(
      verdict(r, "m")
        ?.reasons.map((r) => r.text)
        .join(),
    ).toContain("near exhaustion");
    expect(verdict(r, "l")?.verdict).toBe("start");
    expect(r.next).toBe("l");
  });

  test("balanced paces usage evenly until the reset", () => {
    const halfway = minutes(150);
    const ahead = admit(
      [medium()],
      [],
      healthy,
      [],
      qconfig,
      ctx("balanced", [win({ usedPercent: 55, resetAt: halfway })]),
    );
    const v = verdict(ahead, "m");
    expect(v?.verdict).toBe("wait");
    expect(v?.limit).toBe("5-hour window pacing");
    expect(Date.parse(v?.until ?? "")).toBeGreaterThan(NOW);
    expect(Date.parse(v?.until ?? "")).toBeLessThan(Date.parse(halfway));
    const behind = admit(
      [medium()],
      [],
      healthy,
      [],
      qconfig,
      ctx("balanced", [win({ usedPercent: 40, resetAt: halfway })]),
    );
    expect(behind.next).toBe("m");
  });

  test("an exhausted window holds every item until its reset in every mode", () => {
    for (const mode of strategyModes) {
      const r = admit(
        [medium(), light()],
        [],
        healthy,
        [],
        qconfig,
        ctx(mode, [win({ usedPercent: 100, status: "exhausted", resetAt: minutes(90) })]),
      );
      expect(r.next).toBeNull();
      for (const id of ["m", "l"]) {
        expect(verdict(r, id)).toMatchObject({
          verdict: "wait",
          until: minutes(90),
          limit: "5-hour window exhausted",
        });
      }
    }
  });

  test("an unknown window admits only light items, even in maximize mode", () => {
    for (const w of [
      win({ usedPercent: null, freshness: "none", status: "unknown" }),
      win({ usedPercent: null, freshness: "stale", status: "unknown" }),
    ]) {
      const r = admit(
        [medium(), light()],
        [],
        healthy,
        [],
        qconfig,
        ctx("maximize-included-usage", [w]),
      );
      expect(verdict(r, "m")).toMatchObject({
        verdict: "wait",
        limit: "5-hour window usage unknown (no fresh reading)",
        until: null,
      });
      expect(r.next).toBe("l");
    }
  });

  test("balanced without a known reset names the missing reset, not a missing reading", () => {
    const r = admit(
      [medium(), light()],
      [],
      healthy,
      [],
      qconfig,
      ctx("balanced", [win({ usedPercent: 10, resetAt: null })]),
    );
    expect(verdict(r, "m")).toMatchObject({
      verdict: "wait",
      limit: "5-hour window reset unknown",
      reasons: [
        expect.objectContaining({
          text: expect.stringContaining("until a reading with a reset time arrives"),
        }),
      ],
    });
    expect(r.next).toBe("l");
  });

  test("the same reason from several windows is listed once", () => {
    const two = quota({
      windows: [
        { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
        { id: "weekly", label: "Weekly window", provider: "synthetic", durationHours: 168 },
      ],
    });
    const r = admit(
      [medium()],
      [],
      healthy,
      [],
      two,
      ctx("conservative", [win(), win({ id: "weekly", label: "Weekly window" })], { config: two }),
    );
    expect(verdict(r, "m")).toMatchObject({
      verdict: "downsize",
      reasons: [
        expect.objectContaining({
          text: expect.stringContaining("only light items start in conservative mode"),
        }),
      ],
      limit: "conservative mode",
    });
  });

  test("conservative keeps a large reserve and starts only light items", () => {
    const r = admit(
      [medium(), light()],
      [],
      healthy,
      [],
      qconfig,
      ctx("conservative", [win({ usedPercent: 50 })]),
    );
    expect(verdict(r, "m")?.verdict).toBe("downsize");
    expect(r.next).toBe("l");
    const tight = admit(
      [light()],
      [],
      healthy,
      [],
      qconfig,
      ctx("conservative", [win({ usedPercent: 60 })]),
    );
    expect(verdict(tight, "l")).toMatchObject({ verdict: "wait", limit: "5-hour window reserve" });
  });

  test("work in flight reserves its demand before anything new starts", () => {
    const w = [win({ usedPercent: 80 })];
    expect(
      admit([medium()], [], healthy, [], qconfig, ctx("maximize-included-usage", w)).next,
    ).toBe("m");
    const r = admit(
      [medium()],
      [running("a", "medium")],
      healthy,
      [],
      qconfig,
      ctx("maximize-included-usage", w),
    );
    expect(r.next).toBeNull();
    expect(
      verdict(r, "m")
        ?.reasons.map((r) => r.text)
        .join(),
    ).toContain("8% reserved for running work");
  });

  test("security, operator and host refusals stand whatever the strategy says", () => {
    const ample = ctx("maximize-included-usage", [win({ usedPercent: 0 })]);
    const crowded = assess(
      simulatedSample(NOW, {
        tasks: {
          current: 8000,
          max: 8192,
          source: "simulated",
          scope: "archon-cgroup",
          maxScope: "archon-cgroup",
        },
      }),
      [],
      config.health,
    );
    const host = admit([light()], [], crowded, [], qconfig, ample);
    const stop = admit([light()], [], healthy, ["emergency stop: drill"], qconfig, ample);
    const paused = admit(
      [{ ...light(), blockers: [{ text: "paused by operator", restricted: null }] }],
      [],
      healthy,
      [],
      qconfig,
      ample,
    );
    for (const [r, reason] of [
      [host, "host:"],
      [stop, "emergency stop: drill"],
      [paused, "paused by operator"],
    ] as const) {
      expect(r.next).toBeNull();
      expect(r.decisions[0]?.reasons.some((x) => x.text.startsWith(reason))).toBe(true);
      expect(r.decisions[0]?.strategy?.verdict).toBe("start");
    }
  });

  test("GitHub Actions minutes hold work only when enforced, never into paid overage", () => {
    const cfg = quota({ githubActions: { enforce: true } });
    const period = { start: minutes(-1000), end: minutes(1000), elapsedDays: 10, totalDays: 30 };
    const state = (enforced: boolean) => ({
      owner: "demo-org",
      includedMinutes: 100,
      period,
      figures: { reportedMinutes: 95, reportedNetUsd: 0, forecastMinutes: null },
      enforced,
      usageGap: null,
    });
    const c = qcandidate(item("m"), cfg, { repo: true, history: null });
    const run = (enforced: boolean) =>
      admit(
        [c],
        [],
        healthy,
        [],
        cfg,
        ctx("maximize-included-usage", [], {
          config: cfg,
          actions: [state(enforced)],
          owners: new Map([["p1", "demo-org"]]),
        }),
      );
    expect(verdict(run(true), "m")).toMatchObject({
      verdict: "wait",
      until: period.end,
      limit: "GitHub Actions minutes (demo-org)",
    });
    expect(
      verdict(run(true), "m")
        ?.reasons.map((r) => r.text)
        .join(),
    ).toContain("no paid overage");
    expect(run(false).next).toBe("m");
  });

  test("a configured PID demand is checked against the host's PID headroom", () => {
    const classes = structuredClone(config.resources.classes);
    const cfg = parseConfig({
      resources: { classes: { ...classes, medium: { ...classes.medium, pids: 7000 } } },
    });
    const r = admit([qcandidate(item("m"), cfg)], [], healthy, [], cfg);
    expect(r.decisions[0]?.reasons.map((r) => r.text)).toContain(
      "PIDs: headroom 7892, required 1639, needs 7000",
    );
    expect(admit([medium()], [], healthy, [], config).decisions[0]?.reasons).toEqual([]);
  });

  describe("maximize-included-usage: no paid overage", () => {
    const cfg = quota({ githubActions: { enforce: true } });
    const period = { start: minutes(-1000), end: minutes(1000), elapsedDays: 10, totalDays: 30 };
    const actions = (reportedMinutes: number | null) => ({
      owner: "demo-org",
      includedMinutes: 100,
      period,
      figures: { reportedMinutes, reportedNetUsd: 0, forecastMinutes: null },
      enforced: true,
      usageGap: reportedMinutes === null ? "GitHub's billing usage report is unavailable" : null,
    });
    const owners = new Map([
      ["p1", "demo-org"],
      ["p2", "other-org"],
    ]);
    const ci = (largerRunners = false) => ({
      repo: true,
      history: { minutesPerCommit: 15, commits: 4, largerRunners },
    });
    const judged = (
      c: Candidate,
      reported: number | null,
      opts: { running?: RunningWork[]; mode?: StrategyMode } = {},
    ) =>
      verdict(
        admit(
          [c],
          opts.running ?? [],
          healthy,
          [],
          cfg,
          ctx(opts.mode ?? "maximize-included-usage", [], {
            config: cfg,
            actions: [actions(reported)],
            owners,
          }),
        ),
        c.item.id,
      );

    test("an item that reaches the included limit exactly starts; one minute more waits", () => {
      const c = qcandidate(item("m"), cfg, ci());
      expect(judged(c, 85)?.verdict).toBe("start");
      expect(judged(c, 86)).toMatchObject({
        verdict: "wait",
        until: period.end,
        paid: true,
        limit: "GitHub Actions minutes (demo-org)",
        reasons: [
          expect.objectContaining({
            text: "GitHub Actions demo-org: 86 of 100 included minutes used, 0 reserved for running work, needs 15 (measured per commit (4 commits, last 30 days)); no paid overage",
          }),
        ],
      });
    });

    test("two items that each fit but not together: the second waits", () => {
      const first = qcandidate(item("m1"), cfg, ci());
      const second = qcandidate(item("m2"), cfg, ci());
      expect(judged(first, 71)?.verdict).toBe("start");
      expect(judged(second, 71)?.verdict).toBe("start");
      const inFlight = running("m1", "medium", { projectId: "p1" });
      expect(judged(second, 71, { running: [inFlight] })).toMatchObject({
        verdict: "wait",
        reasons: [
          expect.objectContaining({
            text: expect.stringContaining("71 of 100 included minutes used, 15 reserved"),
          }),
        ],
      });
      const waitingOnCi = running("m1", "medium", {
        projectId: "p1",
        phase: "waiting_external_ci",
      });
      expect(judged(second, 71, { running: [waitingOnCi] })?.verdict).toBe("wait");
      const otherOwner = running("x", "heavy", { projectId: "p2" });
      const unmanaged = running("y", "heavy");
      expect(judged(second, 71, { running: [otherOwner, unmanaged] })?.verdict).toBe("start");
    });

    test("larger-runner repository held", () => {
      expect(judged(qcandidate(item("m"), cfg, ci(true)), 0)).toMatchObject({
        verdict: "wait",
        until: null,
        limit: "GitHub Actions minutes (demo-org): larger runners",
        reasons: [
          expect.objectContaining({
            text: "its repository runs on larger runners, which GitHub bills outside the included minutes; no paid overage; the hold lifts once none of its CI runs in the last 30 days used larger runners",
          }),
        ],
      });
    });

    test("reported usage unknown holds", () => {
      expect(judged(qcandidate(item("l", { taskClass: "light" }), cfg, ci()), null)).toMatchObject({
        verdict: "wait",
        until: null,
        paid: true,
        reasons: [
          expect.objectContaining({
            text: expect.stringContaining("GitHub Actions usage for demo-org is unknown"),
          }),
        ],
      });
    });

    test("unknown usage names its gap only to a reader who sees every project of the owner", () => {
      const held = judged(qcandidate(item("l", { taskClass: "light" }), cfg, ci()), null);
      expect(held?.reasons.map((r) => r.text).join()).toContain(
        "GitHub's billing usage report is unavailable",
      );
      expect(redact(held?.reasons ?? [], () => false).map((r) => r.text)).toEqual([
        "GitHub Actions usage for demo-org is unknown this period; needs 15 min (measured per commit (4 commits, last 30 days)); no paid overage",
      ]);
    });

    test("an owner's figures are restricted to its projects whatever the case of its login", () => {
      const c = qcandidate(item("m"), cfg, ci());
      const r = admit(
        [c],
        [],
        healthy,
        [],
        cfg,
        ctx("maximize-included-usage", [], {
          config: cfg,
          actions: [actions(86)],
          owners: new Map([...owners, ["p3", "Demo-Org"]]),
        }),
      );
      expect(readInP1(verdict(r, "m")?.reasons)).not.toContain("86 of 100");
    });

    test("maximize: an item needing more than what remains minus the reserve waits until the reset; light downsize advice", () => {
      const run = (usedPercent: number) =>
        verdict(
          admit(
            [medium()],
            [],
            healthy,
            [],
            qconfig,
            ctx("maximize-included-usage", [win({ usedPercent })]),
          ),
          "m",
        );
      expect(run(88)).toMatchObject({
        verdict: "downsize",
        until: null,
        reasons: [
          expect.objectContaining({
            text: expect.stringContaining("it would fit as a light item"),
          }),
        ],
      });
      expect(run(94)).toMatchObject({
        verdict: "wait",
        until: minutes(240),
        limit: "5-hour window remaining",
        reasons: [expect.objectContaining({ text: expect.stringContaining("keeps a 5% reserve") })],
      });
    });

    test("conservative keeps 20 % Actions margin, which an operator may override", () => {
      const c = qcandidate(item("l", { taskClass: "light" }), cfg, { repo: true, history: null });
      expect(judged(c, 76)?.verdict).toBe("start");
      expect(judged(c, 76, { mode: "conservative" })).toMatchObject({
        verdict: "wait",
        paid: false,
        reasons: [
          expect.objectContaining({
            text: expect.stringContaining("keeps a 20% reserve; no paid overage"),
          }),
        ],
      });
      expect(judged(c, 96, { mode: "conservative" })?.paid).toBe(true);
    });
  });
});
