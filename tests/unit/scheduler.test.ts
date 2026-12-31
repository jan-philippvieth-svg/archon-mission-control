import { describe, expect, test } from "bun:test";
import { parseConfig } from "../../src/config/load.ts";
import type { TaskClass } from "../../src/config/schema.ts";
import { assess } from "../../src/health/monitor.ts";
import type { WorkItem } from "../../src/queue/queue.ts";
import { admit, type Candidate, type RunningWork } from "../../src/scheduler/admission.ts";
import { conflicts, globsOverlap } from "../../src/scheduler/conflicts.ts";
import { estimate } from "../../src/scheduler/estimate.ts";
import { checkCounts } from "../../src/web/views/dashboard.tsx";
import { simulatedSample } from "../fixtures/harness.ts";

const config = parseConfig({});
const NOW = Date.parse("2026-06-01T10:00:00Z");
const healthy = assess(simulatedSample(NOW), [], config.health);
const noHistory = { runtimeMin: [], tokens: [], costUsd: [] };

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
    expect(r.decisions[0]?.reasons).toContain("medium slots full (2/2)");
  });

  test("one heavy task excludes medium tasks but admits light background work", () => {
    const r = admit(
      [candidate(item("m")), candidate(item("l", { taskClass: "light" }))],
      [running("h", "heavy")],
      healthy,
      [],
      config,
    );
    expect(r.decisions[0]?.reasons).toContain("a heavy task is running; medium tasks wait");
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
    expect(r.decisions[0]?.reasons[0]).toContain("a heavy task waits");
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
      simulatedSample(NOW, { tasks: { current: 8000, max: 8192, source: "simulated" } }),
      [],
      config.health,
    );
    const r = admit([candidate(item("l", { taskClass: "light" }))], [], low, [], config);
    expect(r.next).toBeNull();
    expect(r.decisions[0]?.reasons.join()).toContain("PID headroom");
  });

  test("too many zombies refuse starts", () => {
    const zombies = assess(
      simulatedSample(NOW, {
        processes: {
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
      admit([candidate(item("a"))], [], zombies, [], config).decisions[0]?.reasons.join(),
    ).toContain("zombie");
  });

  test("memory reserve for the OS and services is respected", () => {
    const tight = assess(
      simulatedSample(NOW, {
        memory: { usedMiB: 14000, limitMiB: 16384, availableMiB: 2384, source: "simulated" },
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
    expect(r.decisions[0]?.reasons[0]).toContain(
      "memory: 2384 MiB available, 1024 MiB reserved, needs 1536 MiB",
    );
    expect(r.next).toBe("l");
  });

  test("no measurement means no start", () => {
    expect(admit([candidate(item("a"))], [], null, [], config).decisions[0]?.reasons).toEqual([
      "no host measurement yet",
    ]);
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
    expect(r.decisions[1]?.reasons[0]).toContain("capacity reserved for old-medium");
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

  test("independent work in other projects runs in parallel", () => {
    expect(conflicts(base, item("b", { projectId: "p2", branch: "feature/x" }))).toEqual([]);
    expect(globsOverlap("docs/**", "src/**")).toBe(false);
  });
});

describe("estimates", () => {
  test("runtime and tokens are refined from measured history, CPU and memory stay config", () => {
    const e = estimate(
      "medium",
      { runtimeMin: [40, 50], tokens: [300_000], costUsd: [1.2] },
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
