import { describe, expect, test } from "bun:test";
import { computeMetrics } from "../../src/metrics/metrics.ts";
import { listDecisions } from "../../src/orchestrator/decisions.ts";
import { beginIntent } from "../../src/orchestrator/intents.ts";
import { scoreLookup } from "../../src/orchestrator/planner.ts";
import { listReports } from "../../src/orchestrator/reports.ts";
import {
  acquireLease,
  readState,
  setEmergencyStop,
  setMode,
} from "../../src/orchestrator/state.ts";
import { type Actor, ORCHESTRATOR } from "../../src/store/audit.ts";
import { harness, simulatedSample } from "../fixtures/harness.ts";

const operator: Actor = { name: "ops", kind: "operator" };

function enable(h: ReturnType<typeof harness>, minutes = 60) {
  setMode(
    h.app.db,
    { mode: "timeboxed", until: new Date(h.now() + minutes * 60_000).toISOString() },
    operator,
    h.app.config,
    h.now(),
  );
}

function createItem(
  h: ReturnType<typeof harness>,
  title: string,
  projectId = "cb-demo-api",
  extra: Record<string, unknown> = {},
) {
  const id = h.app.queue.apply({ type: "create", projectId, title, ...extra }, operator);
  if (!id) throw new Error("not created");
  return id;
}

describe("autonomy disabled (default)", () => {
  test("a tick reads Archon but sends no action, even with queued work and failures", async () => {
    const h = harness();
    createItem(h, "Synthetic task");
    const report = await h.app.orchestrator.tick();
    expect(readState(h.app.db).mode).toBe("disabled");
    expect(report.autonomy.active).toBe(false);
    expect(h.archonPosts()).toEqual([]);
    expect(h.github.writes).toEqual([]);
    const categories = listDecisions(h.app.db, { status: "open" }).map((d) => d.category);
    expect(categories).toContain("gate");
    expect(categories).toContain("owner-died");
  });
});

describe("launching", () => {
  test("launches exactly one admitted item per tick with a marker, then never duplicates it", async () => {
    const h = harness();
    const a = createItem(h, "First synthetic task");
    createItem(h, "Second synthetic task", "cb-demo-docs", { taskClass: "light" });
    enable(h);
    const report = await h.app.orchestrator.tick();
    expect(report.launched).toBe(a);
    const posts = h.archonPosts();
    expect(posts.map((p) => p.path)).toEqual([
      "/api/conversations",
      "/api/workflows/demo-implement/run",
    ]);
    expect(String((posts[1]?.body as { message?: string } | undefined)?.message)).toContain(
      `mission-control-item: ${a}`,
    );
    const item = h.app.queue.item(a);
    expect(item.state).toBe("active");
    expect(item.currentRunId).toMatch(/^run-mc-/);

    await h.app.orchestrator.tick();
    const runPosts = h.archonPosts().filter((p) => p.path.endsWith("/run"));
    expect(runPosts).toHaveLength(2);
    expect(
      runPosts.every(
        (p, i, all) =>
          all.findIndex((q) => JSON.stringify(q.body) === JSON.stringify(p.body)) === i,
      ),
    ).toBe(true);
  });

  test("after a crash between launch and record, the next tick links the run instead of relaunching", async () => {
    const h = harness();
    const id = createItem(h, "Crash-tested task");
    enable(h);
    await h.app.orchestrator.tick();
    const runId = h.app.queue.item(id).currentRunId;
    // Simulate the lost bookkeeping: a pending intent and an item that looks queued again.
    h.app.db
      .query("UPDATE work_items SET state = 'queued', current_run_id = NULL WHERE id = ?")
      .run(id);
    beginIntent(h.app.db, "launch", { itemId: id }, {}, ORCHESTRATOR, h.now());
    const before = h.archonPosts().length;
    h.advance(30_000);
    await h.app.orchestrator.tick();
    expect(h.archonPosts().length).toBe(before);
    expect(h.app.queue.item(id).currentRunId).toBe(runId);
  });

  test("an open run carrying the item marker is linked, not launched again", async () => {
    const h = harness();
    const id = createItem(h, "Already running elsewhere");
    const template = h.archon.runs[0];
    if (!template) throw new Error("fixture missing");
    h.archon.runs.push({
      ...structuredClone(template),
      id: "run-external",
      conversation_id: "conv-x",
      status: "running",
      user_message: `x\nmission-control-item: ${id}`,
    });
    enable(h);
    await h.app.orchestrator.tick();
    expect(h.archonPosts().filter((p) => p.path.endsWith("/run"))).toEqual([]);
    expect(h.app.queue.item(id).currentRunId).toBe("run-external");
    expect(listDecisions(h.app.db, { kind: "autonomous" })[0]?.title).toContain(
      "Linked existing run run-external",
    );
  });

  test("an untested Archon version keeps the orchestrator read-only", async () => {
    const h = harness({ archonVersion: "0.99.0" });
    createItem(h, "Task");
    enable(h);
    await h.app.orchestrator.tick();
    expect(h.archonPosts()).toEqual([]);
    expect(h.app.orchestrator.view().globalBlockers.join()).toContain("untested");
  });

  test("low PID headroom refuses the launch and stops nothing", async () => {
    const h = harness({
      sample: (at) =>
        simulatedSample(at, { tasks: { current: 8100, max: 8192, source: "simulated" } }),
    });
    const id = createItem(h, "Task");
    enable(h);
    await h.app.orchestrator.tick();
    expect(h.archonPosts()).toEqual([]);
    const entry = h.app.orchestrator.view().entries.find((e) => e.item.id === id);
    expect(entry?.admission?.reasons.join()).toContain("PID headroom");
  });
});

describe("single orchestrator", () => {
  test("a second instance does not act while the lease is held", () => {
    const h = harness();
    expect(acquireLease(h.app.db, "instance-a", 90_000, h.now())).toBe(true);
    expect(acquireLease(h.app.db, "instance-b", 90_000, h.now())).toBe(false);
    expect(acquireLease(h.app.db, "instance-b", 90_000, h.now() + 91_000)).toBe(true);
  });
});

describe("modes", () => {
  test("a time box expires back to disabled; continuous needs confirmation; emergency stop blocks launches", async () => {
    const h = harness();
    enable(h, 5);
    h.advance(6 * 60_000);
    const r = await h.app.orchestrator.tick();
    expect(r.autonomy.reason).toContain("expired");
    expect(readState(h.app.db).mode).toBe("disabled");
    expect(() =>
      setMode(h.app.db, { mode: "continuous", confirm: false }, operator, h.app.config, h.now()),
    ).toThrow(/confirmed/);
    expect(() => setMode(h.app.db, { mode: "hours" }, operator, h.app.config, h.now())).toThrow(
      /operatingHours/,
    );
    setMode(h.app.db, { mode: "continuous", confirm: true }, operator, h.app.config, h.now());
    setEmergencyStop(h.app.db, true, "synthetic drill", operator, h.now());
    createItem(h, "Task");
    await h.app.orchestrator.tick();
    expect(h.archonPosts()).toEqual([]);
  });

  test("operating hours follow the configured windows", async () => {
    const h = harness({
      config: {
        orchestrator: {
          operatingHours: [{ days: [1], start: "09:00", end: "17:00" }],
          timezone: "UTC",
        },
      },
    });
    setMode(h.app.db, { mode: "hours" }, operator, h.app.config, h.now());
    // 2026-06-01 is a Monday, 10:00 UTC.
    expect((await h.app.orchestrator.tick()).autonomy.active).toBe(true);
    h.advance(8 * 3_600_000);
    expect((await h.app.orchestrator.tick()).autonomy.active).toBe(false);
  });
});

describe("failure handling", () => {
  async function failedPublish(h: ReturnType<typeof harness>) {
    const id = createItem(h, "Publishing task");
    enable(h);
    await h.app.orchestrator.tick();
    const runId = h.app.queue.item(id).currentRunId as string;
    await h.archon.app.request(`/__mock/runs/${runId}/finish`, {
      method: "POST",
      body: JSON.stringify({ outcome: "failed", failedNode: "create-pr" }),
    });
    return { id, runId };
  }

  test("a publish-step failure is resumed once and documented; a second failure escalates", async () => {
    const h = harness();
    const { id, runId } = await failedPublish(h);
    await h.app.orchestrator.tick();
    expect(
      h
        .archonPosts()
        .filter((p) => p.path.endsWith("/resume"))
        .map((p) => p.path),
    ).toEqual([`/api/workflows/runs/${runId}/resume`]);
    const auto = listDecisions(h.app.db, { kind: "autonomous" }).find(
      (d) => d.category === "auto-resume",
    );
    expect(auto?.why).toContain('"create-pr"');
    expect(auto?.evidence[0]?.label).toBe(`Archon run ${runId}`);

    await h.archon.app.request(`/__mock/runs/${runId}/finish`, {
      method: "POST",
      body: JSON.stringify({ outcome: "failed", failedNode: "create-pr" }),
    });
    await h.app.orchestrator.tick();
    expect(h.archonPosts().filter((p) => p.path.endsWith("/resume"))).toHaveLength(1);
    expect(h.app.queue.item(id).state).toBe("needs_decision");
    expect(
      listDecisions(h.app.db, { status: "open" }).some(
        (d) => d.category === "failure" && d.runId === runId,
      ),
    ).toBe(true);
    expect(listReports(h.app.db)[0]?.outcome).toBe("failed");
  });

  test("success writes a completion report and counts in the metrics", async () => {
    const h = harness();
    const id = createItem(h, "Succeeding task");
    enable(h);
    await h.app.orchestrator.tick();
    const runId = h.app.queue.item(id).currentRunId as string;
    h.advance(30 * 60_000);
    await h.archon.app.request(`/__mock/runs/${runId}/finish`, { method: "POST", body: "{}" });
    await h.app.orchestrator.tick();
    const report = listReports(h.app.db)[0];
    expect(report).toMatchObject({
      itemId: id,
      outcome: "succeeded",
      runtimeMinutes: 30,
      reportedCostUsd: 0.5,
      artifacts: ["implementation.md", "test-report.txt"],
    });
    const metrics = Object.fromEntries(
      computeMetrics(h.app.db, "2026-01-01T00:00:00Z").map((m) => [m.id, m]),
    );
    expect(metrics.completed?.value).toBe(1);
    expect(metrics["autonomy-ratio"]?.value).toBe(1);
  });

  test("metrics without samples show no data rather than zero", () => {
    const h = harness();
    for (const m of computeMetrics(h.app.db, "2026-01-01T00:00:00Z")) {
      expect(m.value).toBeNull();
      expect(m.n).toBe(0);
    }
  });
});

describe("queue control never interrupts running work implicitly", () => {
  test("reordering leaves the running item's run alone; pausing it needs confirmation and later adopts its estate", async () => {
    const h = harness();
    const running = createItem(h, "Running task");
    enable(h);
    await h.app.orchestrator.tick();
    const runId = h.app.queue.item(running).currentRunId as string;
    const a = createItem(h, "Queued A", "cb-demo-docs", { taskClass: "light" });
    const b = createItem(h, "Queued B", "cb-demo-docs", { taskClass: "light" });
    h.app.queue.apply(
      { type: "move", itemId: b, direction: "up" },
      operator,
      scoreLookup(h.app.orchestrator.view()),
    );
    h.app.queue.apply({ type: "pin", itemId: a, pinned: true }, operator);
    expect(h.archonPosts().filter((p) => p.path.includes(runId))).toEqual([]);

    expect(() =>
      h.app.queue.apply({ type: "pause", itemId: running, paused: true }, operator),
    ).toThrow(/confirmation/);
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "pauseRunning", itemId: running, confirm: false },
        operator,
      ),
    ).rejects.toThrow(/confirmed/);
    await h.app.orchestrator.operatorAction(
      { type: "pauseRunning", itemId: running, confirm: true },
      operator,
    );
    expect(h.archonPosts().at(-1)?.path).toBe(`/api/workflows/runs/${runId}/cancel`);
    await h.app.orchestrator.tick();
    expect(h.app.queue.item(running)).toMatchObject({
      state: "queued",
      paused: true,
      currentRunId: runId,
    });

    setEmergencyStop(h.app.db, true, "hold", operator, h.now());
    h.app.queue.apply({ type: "pause", itemId: running, paused: false }, operator);
    h.app.queue.apply({ type: "pin", itemId: running, pinned: true }, operator);
    setEmergencyStop(h.app.db, false, null, operator, h.now());
    await h.app.orchestrator.operatorAction({ type: "start", itemId: running }, operator);
    const relaunch = h.archonPosts().at(-1);
    expect(relaunch?.path).toBe("/api/workflows/demo-implement/run");
    expect((relaunch?.body as { adopt_run_id?: string } | undefined)?.adopt_run_id).toBe(runId);
  });

  test("the queue event history is append-only and records actors", () => {
    const h = harness();
    const id = createItem(h, "Task");
    h.app.queue.apply({ type: "defer", itemId: id, until: "2026-06-02T00:00:00.000Z" }, operator);
    const history = h.app.queue.history(id);
    expect(history.map((e) => [e.command, e.actor])).toEqual([
      ["defer", "ops"],
      ["create", "ops"],
    ]);
    expect(() => h.app.db.query("DELETE FROM queue_events").run()).toThrow(/append-only/);
  });
});

describe("Draft governance", () => {
  test("with a write token a flipped governed PR is restored and documented", async () => {
    const h = harness({
      writeToken: true,
      config: { actions: { enforceDraft: true, rewriteClosingKeywords: true } },
    });
    await h.app.orchestrator.tick();
    expect(h.github.writes.map((w) => w.path)).toEqual([
      "/graphql",
      "/repos/demo-org/demo-web/pulls/17",
    ]);
    expect(h.github.writes.every((w) => w.token === "synthetic-write-token")).toBe(true);
    expect(listDecisions(h.app.db, { kind: "autonomous" }).map((d) => d.title)).toContain(
      "Restored Draft on demo-org/demo-web#17",
    );
  });

  test("without a write token it escalates and writes nothing", async () => {
    const h = harness({ config: { actions: { enforceDraft: true } } });
    await h.app.orchestrator.tick();
    expect(h.github.writes).toEqual([]);
    expect(listDecisions(h.app.db, { status: "open" }).some((d) => d.category === "draft")).toBe(
      true,
    );
  });
});
