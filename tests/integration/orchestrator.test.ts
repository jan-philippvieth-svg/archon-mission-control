import { describe, expect, test } from "bun:test";
import { pullSha } from "../../mocks/github.ts";
import { listLedger } from "../../src/ci/ledger.ts";
import { computeMetrics } from "../../src/metrics/metrics.ts";
import { listDecisions } from "../../src/orchestrator/decisions.ts";
import { beginIntent, openIntents } from "../../src/orchestrator/intents.ts";
import { scoreLookup } from "../../src/orchestrator/planner.ts";
import { recordRun } from "../../src/orchestrator/poller.ts";
import { listReports } from "../../src/orchestrator/reports.ts";
import {
  acquireLease,
  autonomyActive,
  readState,
  setEmergencyStop,
  setMode,
} from "../../src/orchestrator/state.ts";
import { recordManualReading, setStrategyMode } from "../../src/scheduler/capacity.ts";
import { type Actor, ORCHESTRATOR, recentAudit } from "../../src/store/audit.ts";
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

describe("read-only instance", () => {
  test("operator actions send nothing to Archon or GitHub and are audited as refused", async () => {
    const h = harness({
      config: { access: { readOnly: true }, actions: { enforceDraft: true } },
      writeToken: true,
    });
    const id = createItem(h, "Synthetic task");
    const report = await h.app.orchestrator.tick();
    expect(report.autonomy).toEqual({
      active: false,
      reason: "read-only instance (access.readOnly)",
    });
    expect(h.app.orchestrator.launchBlockers()).toContain("read-only instance (access.readOnly)");
    await expect(
      h.app.orchestrator.operatorAction({ type: "start", itemId: id }, operator),
    ).rejects.toThrow(/read-only instance/);
    await expect(
      h.app.orchestrator.operatorAction({ type: "resume", runId: "run-web-0003" }, operator),
    ).rejects.toThrow(/read-only instance/);
    expect(h.archonPosts()).toEqual([]);
    expect(h.github.writes).toEqual([]);
    expect(
      recentAudit(h.app.db).find((e) => e.action === "archon.resume" && e.outcome === "refused"),
    ).toBeDefined();
    expect(() => enable(h)).toThrow(/read-only instance/);
  });

  test("the autonomy policy limits modes and the time box", () => {
    const h = harness({
      config: {
        autonomy: { allowedModes: ["timeboxed"], maxTimeboxHours: 2 },
        orchestrator: { operatingHours: [{ days: [1], start: "09:00", end: "17:00" }] },
      },
    });
    expect(() =>
      setMode(h.app.db, { mode: "hours", confirm: true }, operator, h.app.config, h.now()),
    ).toThrow(/autonomy.allowedModes/);
    expect(() => enable(h, 3 * 60)).toThrow(/at most 2 hours/);
    enable(h, 2 * 60);
    expect(readState(h.app.db).mode).toBe("timeboxed");
  });

  test("narrowing the autonomy policy also binds a mode set before", () => {
    const h = harness();
    const narrowed = (autonomy: typeof h.app.config.autonomy) => ({ ...h.app.config, autonomy });
    setMode(h.app.db, { mode: "continuous", confirm: true }, operator, h.app.config, h.now());
    expect(
      autonomyActive(
        h.app.db,
        narrowed({ allowedModes: ["timeboxed"], maxTimeboxHours: 24 }),
        h.now(),
      ),
    ).toEqual({ active: false, reason: "continuous mode is not allowed by autonomy.allowedModes" });

    enable(h, 20 * 60);
    const shorter = narrowed({ allowedModes: ["timeboxed"], maxTimeboxHours: 2 });
    expect(autonomyActive(h.app.db, shorter, h.now())).toEqual({
      active: true,
      reason: "time-boxed until 2026-06-01T12:00:00.000Z",
    });
    h.advance(3 * 3_600_000);
    expect(autonomyActive(h.app.db, shorter, h.now()).active).toBe(false);
    expect(readState(h.app.db).mode).toBe("disabled");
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
    expect(item.conversationId).toBe("conv-mc-1");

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
    expect(() =>
      setMode(h.app.db, { mode: "hours", confirm: true }, operator, h.app.config, h.now()),
    ).toThrow(/operatingHours/);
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
    expect(() =>
      setMode(h.app.db, { mode: "hours", confirm: false }, operator, h.app.config, h.now()),
    ).toThrow(/confirmed/);
    setMode(h.app.db, { mode: "hours", confirm: true }, operator, h.app.config, h.now());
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
    expect((relaunch?.body as { conversationId?: string } | undefined)?.conversationId).toBe(
      "conv-mc-1",
    );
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

  test("a refused Draft restore is escalated to the operator", async () => {
    const h = harness({ writeToken: true, config: { actions: { enforceDraft: true } } });
    const github = h.app.github;
    if (!github) throw new Error("no GitHub client");
    github.convertToDraft = () => Promise.reject(new Error("synthetic 403"));
    const report = await h.app.orchestrator.tick();
    expect(report.notes.join()).toContain("restore-draft demo-org/demo-web#17 failed");
    const open = listDecisions(h.app.db, { status: "open" }).filter(
      (d) => d.title === "Could not restore Draft on demo-org/demo-web#17",
    );
    expect(open).toHaveLength(1);
    expect(open[0]?.why).toContain("synthetic 403");
    await h.app.orchestrator.tick();
    expect(
      listDecisions(h.app.db, { status: "open" }).filter((d) => d.category === "draft"),
    ).toHaveLength(1);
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

describe("duplicate launches", () => {
  test("two concurrent starts of one item launch it once", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const id = createItem(h, "Raced task", "cb-demo-docs", { taskClass: "light" });
    const results = await Promise.allSettled([
      h.app.orchestrator.operatorAction({ type: "start", itemId: id }, operator),
      h.app.orchestrator.operatorAction({ type: "start", itemId: id }, operator),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(
      String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason),
    ).toContain("already in progress");
    expect(h.archonPosts().filter((p) => p.path.endsWith("/run"))).toHaveLength(1);
  });

  test("a launch intent stays open while Archon cannot be searched, so nothing relaunches", async () => {
    const h = harness();
    const id = createItem(h, "Unconfirmed task");
    const created = await h.app.archon.createConversation("cb-demo-api");
    h.app.queue.lifecycle(
      { type: "conversation", itemId: id, conversationId: created.conversationId },
      ORCHESTRATOR,
    );
    const template = structuredClone(h.archon.runs[0]);
    if (!template) throw new Error("fixture missing");
    h.archon.runs.push({
      ...template,
      id: "run-in-conversation",
      conversation_id: created.id,
      status: "failed",
      user_message: `x\n\nmission-control-item: ${id}`,
    });
    h.archon.actions.length = 0;
    beginIntent(h.app.db, "launch", { itemId: id }, {}, ORCHESTRATOR, h.now());
    h.advance(11 * 60_000);
    const search = h.app.archon.dashboardRuns.bind(h.app.archon);
    h.app.archon.dashboardRuns = (opts) =>
      opts?.search ? Promise.reject(new Error("synthetic timeout")) : search(opts);
    enable(h);
    const report = await h.app.orchestrator.tick();
    await h.app.orchestrator.tick();
    expect(report.notes.join()).toContain(`launch of ${id} unconfirmed: Archon search failed`);
    expect(h.archonPosts()).toEqual([]);
    expect(openIntents(h.app.db).map((i) => i.itemId)).toEqual([id]);
    const titles = listDecisions(h.app.db, { status: "open" }).map((d) => d.title);
    expect(titles.filter((t) => t.includes("cannot be confirmed"))).toHaveLength(1);
    expect(titles.some((t) => t.includes("was not confirmed"))).toBe(false);
    const [raised] = listDecisions(h.app.db, { status: "open" }).filter((d) =>
      d.title.includes("cannot be confirmed"),
    );
    expect(raised?.evidence[0]?.url).toEndWith("/workflows/runs/run-in-conversation");
    expect(raised?.why).toContain("Check the linked Archon run.");

    h.app.archon.dashboardRuns = search;
    await h.app.orchestrator.tick();
    const [unconfirmable] = listDecisions(h.app.db).filter((d) =>
      d.title.includes("cannot be confirmed"),
    );
    expect(unconfirmable?.status).toBe("resolved");
    expect(unconfirmable?.resolution).toBe("Archon's search answers again");
    const reopened = listDecisions(h.app.db, { status: "open" }).map((d) => d.title);
    expect(reopened.some((t) => t.includes("was not confirmed"))).toBe(true);
  });

  test("an unconfirmable launch without a conversation names no conversation", async () => {
    const h = harness();
    const id = createItem(h, "Never reached Archon");
    beginIntent(h.app.db, "launch", { itemId: id }, {}, ORCHESTRATOR, h.now());
    h.advance(11 * 60_000);
    const search = h.app.archon.dashboardRuns.bind(h.app.archon);
    h.app.archon.dashboardRuns = (opts) =>
      opts?.search ? Promise.reject(new Error("synthetic timeout")) : search(opts);
    await h.app.orchestrator.tick();
    const [raised] = listDecisions(h.app.db, { status: "open" }).filter((d) =>
      d.title.includes("cannot be confirmed"),
    );
    expect(raised?.why).not.toContain("Archon conversation");
    expect(raised?.evidence).toEqual([]);
  });

  test("a lost launch links the run Archon lists in its conversation", async () => {
    const h = harness();
    const id = createItem(h, "Finished elsewhere");
    const created = await h.app.archon.createConversation("cb-demo-api");
    h.app.queue.lifecycle(
      { type: "conversation", itemId: id, conversationId: created.conversationId },
      ORCHESTRATOR,
    );
    const template = structuredClone(h.archon.runs[0]);
    if (!template) throw new Error("fixture missing");
    h.archon.runs.push({
      ...template,
      id: "run-already-failed",
      conversation_id: created.id,
      status: "failed",
      user_message: `x\n\nmission-control-item: ${id}`,
    });
    beginIntent(h.app.db, "launch", { itemId: id }, {}, ORCHESTRATOR, h.now());
    h.advance(11 * 60_000);
    await h.app.orchestrator.tick();
    const [lost] = listDecisions(h.app.db, { status: "open" }).filter((d) =>
      d.title.includes("was not confirmed"),
    );
    expect(lost?.evidence[0]).toMatchObject({
      label: "Archon run run-already-failed",
      url: expect.stringMatching(/\/workflows\/runs\/run-already-failed$/),
    });
  });
});

describe("slots", () => {
  /** Beside the fixture's live medium run on cb-demo-api, records an active item's running run. */
  async function besideLiveRun(h: ReturnType<typeof harness>, owner: "reachable" | "unreachable") {
    await h.app.orchestrator.tick();
    const [active, waiting] = ["Owned run", "Waiting"].map((t) => createItem(h, t, "cb-demo-api"));
    if (!active || !waiting) throw new Error("not created");
    h.app.queue.lifecycle(
      { type: "started", itemId: active, runId: "run-owned", conversationId: "c" },
      ORCHESTRATOR,
    );
    const template = structuredClone(h.archon.runs[0]);
    if (!template) throw new Error("fixture missing");
    recordRun(
      h.app.db,
      {
        ...template,
        id: "run-owned",
        codebase_id: "cb-demo-api",
        status: "running",
        owner_observation: owner,
        user_message: `x\n\nmission-control-item: ${active}`,
      },
      h.now(),
      "autonomous",
    );
    const view = h.app.orchestrator.view(true);
    return { view, waiting: view.entries.find((e) => e.item.id === waiting) };
  }

  test("a running run whose owner is unreachable holds no slot", async () => {
    const { view, waiting } = await besideLiveRun(harness(), "unreachable");
    expect(view.running.map((w) => w.id)).toEqual(["run-api-0001"]);
    expect(waiting?.admission).toMatchObject({ startable: true, reasons: [] });
  });

  test("a running run whose owner is reachable keeps its slot", async () => {
    const { view, waiting } = await besideLiveRun(harness(), "reachable");
    expect(view.running.map((w) => w.id).sort()).toEqual(["run-api-0001", "run-owned"]);
    expect(waiting?.admission?.reasons.join()).toContain("medium slots full (2/2)");
  });

  test("a run paused at a gate keeps its slot", async () => {
    const h = harness();
    const ids = ["Gated", "Running", "Third"].map((t) => createItem(h, t, "cb-demo-api"));
    for (const [n, id] of ids.slice(0, 2).entries()) {
      h.app.queue.lifecycle(
        { type: "started", itemId: id, runId: `run-slot-${n}`, conversationId: "c" },
        ORCHESTRATOR,
      );
      const template = structuredClone(h.archon.runs[0]);
      if (!template) throw new Error("fixture missing");
      recordRun(
        h.app.db,
        {
          ...template,
          id: `run-slot-${n}`,
          codebase_id: "cb-demo-api",
          status: n === 0 ? "paused" : "running",
          owner_observation: "reachable",
          user_message: `x\n\nmission-control-item: ${id}`,
        },
        h.now(),
        "autonomous",
      );
    }
    const view = h.app.orchestrator.view(true);
    expect(view.running.map((w) => w.id).sort()).toEqual(["run-slot-0", "run-slot-1"]);
    const third = view.entries.find((e) => e.item.id === ids[2]);
    expect(third?.admission?.reasons.join()).toContain("medium slots full (2/2)");
  });
});

describe("queue blockers", () => {
  test("a dependent item waits until its dependency is done", async () => {
    const h = harness();
    const a = createItem(h, "Prerequisite");
    const b = createItem(h, "Dependent", "cb-demo-docs", { taskClass: "light", dependsOn: [a] });
    enable(h, 600);
    expect((await h.app.orchestrator.tick()).launched).toBe(a);
    const blocked = h.app.orchestrator.view().entries.find((e) => e.item.id === b);
    expect(blocked?.blockers.join()).toContain(`waits for ${a}`);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();

    const runId = h.app.queue.item(a).currentRunId as string;
    await h.archon.app.request(`/__mock/runs/${runId}/finish`, { method: "POST", body: "{}" });
    expect((await h.app.orchestrator.tick()).launched).toBe(b);
  });

  test("paused, deferred and project-paused items are not launched; a passed deferral launches", async () => {
    const h = harness();
    const paused = createItem(h, "Paused", "cb-demo-docs", { taskClass: "light" });
    h.app.queue.apply({ type: "pause", itemId: paused, paused: true }, operator);
    const inPausedProject = createItem(h, "In paused project", "cb-demo-web", {
      taskClass: "light",
    });
    h.app.queue.apply({ type: "pauseProject", projectId: "cb-demo-web", paused: true }, operator);
    const deferred = createItem(h, "Deferred", "cb-demo-docs", { taskClass: "light" });
    const until = new Date(h.now() + 60 * 60_000).toISOString();
    h.app.queue.apply({ type: "defer", itemId: deferred, until }, operator);
    enable(h, 600);

    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    const blockers = (id: string) =>
      h.app.orchestrator
        .view()
        .entries.find((e) => e.item.id === id)
        ?.blockers.join();
    expect(blockers(paused)).toContain("paused by operator");
    expect(blockers(inPausedProject)).toContain("project paused by operator");
    expect(blockers(deferred)).toContain(`deferred until ${until}`);

    h.advance(61 * 60_000);
    expect((await h.app.orchestrator.tick()).launched).toBe(deferred);
    expect(h.app.queue.item(paused).state).toBe("queued");
    expect(h.app.queue.item(inPausedProject).state).toBe("queued");
  });

  test("a dependency that would close a cycle is refused", () => {
    const h = harness();
    const a = createItem(h, "A");
    const b = createItem(h, "B");
    h.app.queue.apply({ type: "addDependency", itemId: b, dependsOn: a }, operator);
    expect(() =>
      h.app.queue.apply({ type: "addDependency", itemId: a, dependsOn: b }, operator),
    ).toThrow(/cycle/);
    expect(() =>
      h.app.queue.apply({ type: "addDependency", itemId: a, dependsOn: a }, operator),
    ).toThrow();
    expect(h.app.queue.item(a).dependsOn).toEqual([]);
  });
});

describe("external CI", () => {
  const branch = "archon/task-validate-headers";
  const completed = [
    { name: "lint", status: "completed", conclusion: "success" },
    { name: "e2e", status: "completed", conclusion: "failure" },
  ];

  test("a paused item whose PR head has unverified CI stays in waiting_external_ci after its checks complete", async () => {
    const h = harness();
    h.github.checkRuns.set(pullSha(41), completed);
    const id = createItem(h, "Validate headers", "cb-demo-api", { branch });
    enable(h);
    await h.app.orchestrator.tick();
    const run = h.archon.runs.find((r) => r.id === h.app.queue.item(id).currentRunId);
    if (!run) throw new Error("not launched");
    run.status = "paused";
    await h.app.orchestrator.tick();
    expect(listLedger(h.app.db).map((e) => e.status)).toEqual(["unverified"]);
    expect(h.app.queue.item(id).phase).toBe("waiting_external_ci");

    const blockedRun = listLedger(h.app.db)[0]?.blockedRunId as number;
    h.advance(60_000);
    h.github.ci.rerun(blockedRun, [{ name: "e2e", conclusion: "success" }]);
    await h.app.orchestrator.tick();
    expect(h.app.queue.item(id).phase).toBe("local_dev");
  });

  test("a dependent item waits while its done dependency's CI is unverified", async () => {
    const h = harness();
    const a = createItem(h, "Validate headers", "cb-demo-api", { branch });
    const b = createItem(h, "Document headers", "cb-demo-docs", {
      taskClass: "light",
      dependsOn: [a],
    });
    enable(h, 600);
    expect((await h.app.orchestrator.tick()).launched).toBe(a);
    const runId = h.app.queue.item(a).currentRunId as string;
    await h.archon.app.request(`/__mock/runs/${runId}/finish`, { method: "POST", body: "{}" });
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    expect(h.app.queue.item(a).state).toBe("done");
    const blocked = h.app.orchestrator.view().entries.find((e) => e.item.id === b);
    expect(blocked?.blockers.join()).toContain(`waits for external CI of ${a}`);
  });
});

describe("capacity strategy", () => {
  const quota = {
    quota: {
      windows: [
        { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
      ],
    },
  };
  const at = (h: ReturnType<typeof harness>, minutes: number) =>
    new Date(h.now() + minutes * 60_000).toISOString();

  test("an exhausted window holds launches; after its reset nothing resumes unless autonomy is active", async () => {
    const h = harness({ config: quota });
    setStrategyMode(h.app.db, "maximize-included-usage", operator, h.now());
    const id = createItem(h, "Quota-held task", "cb-demo-docs", { taskClass: "light" });
    recordManualReading(
      h.app.db,
      h.app.config,
      { windowId: "five-hour", used: 100, resetAt: at(h, 60) },
      operator,
      h.now(),
    );
    enable(h, 600);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    const [held] = listDecisions(h.app.db, { status: "open" }).filter(
      (d) => d.category === "capacity",
    );
    expect(held?.title).toContain("5-hour window is exhausted");
    expect(h.app.queue.item(id).state).toBe("queued");

    setMode(h.app.db, { mode: "disabled" }, operator, h.app.config, h.now());
    h.advance(61 * 60_000);
    recordManualReading(
      h.app.db,
      h.app.config,
      { windowId: "five-hour", used: 10, resetAt: at(h, 300) },
      operator,
      h.now(),
    );
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    expect(listDecisions(h.app.db).find((d) => d.id === held?.id)).toMatchObject({
      status: "resolved",
      resolution: "no longer exhausted; autonomy is not active, nothing starts automatically",
    });

    setMode(h.app.db, { mode: "continuous", confirm: true }, operator, h.app.config, h.now());
    h.advance(30_000);
    expect((await h.app.orchestrator.tick()).launched).toBe(id);
  });

  test("without a reset time every new exhaustion raises its own decision", async () => {
    const h = harness({ config: quota });
    const read = (used: number) =>
      recordManualReading(
        h.app.db,
        h.app.config,
        { windowId: "five-hour", used },
        operator,
        h.now(),
      );
    const capacity = () => listDecisions(h.app.db).filter((d) => d.category === "capacity");
    read(100);
    await h.app.orchestrator.tick();
    h.advance(60_000);
    await h.app.orchestrator.tick();
    const [first] = capacity();
    expect(capacity()).toHaveLength(1);
    expect(first).toMatchObject({
      status: "open",
      title: expect.stringContaining("for its reset"),
    });

    h.advance(60_000);
    read(20);
    await h.app.orchestrator.tick();
    expect(capacity()).toEqual([
      expect.objectContaining({
        id: first?.id,
        status: "resolved",
        resolution: "no longer exhausted; autonomy is not active, nothing starts automatically",
      }),
    ]);

    h.advance(60_000);
    read(100);
    await h.app.orchestrator.tick();
    const second = capacity().find((d) => d.status === "open");
    expect(capacity()).toHaveLength(2);

    await h.app.orchestrator.operatorAction(
      { type: "dismissDecision", decisionId: second?.id ?? "", note: "" },
      operator,
    );
    h.advance(60_000);
    await h.app.orchestrator.tick();
    h.advance(60_000);
    read(100);
    await h.app.orchestrator.tick();
    expect(capacity()).toHaveLength(2);
    expect(capacity().find((d) => d.id === second?.id)).toMatchObject({
      status: "resolved",
      resolvedBy: "ops",
    });

    h.advance(60_000);
    read(20);
    await h.app.orchestrator.tick();
    h.advance(60_000);
    read(100);
    await h.app.orchestrator.tick();
    expect(capacity().filter((d) => d.status === "open")).toHaveLength(1);
    expect(capacity()).toHaveLength(3);
  });

  test("an exhaustion that clears and returns between ticks raises a new decision", async () => {
    const h = harness({ config: quota });
    const read = (used: number) =>
      recordManualReading(
        h.app.db,
        h.app.config,
        { windowId: "five-hour", used },
        operator,
        h.now(),
      );
    const capacity = () => listDecisions(h.app.db).filter((d) => d.category === "capacity");
    read(100);
    await h.app.orchestrator.tick();
    const [first] = capacity();
    await h.app.orchestrator.operatorAction(
      { type: "dismissDecision", decisionId: first?.id ?? "", note: "" },
      operator,
    );
    h.advance(60_000);
    read(20);
    h.advance(60_000);
    read(100);
    await h.app.orchestrator.tick();
    expect(capacity()).toHaveLength(2);
    expect(capacity().filter((d) => d.status === "open")).toHaveLength(1);
  });

  test("after a restart an open unknown-reset decision is picked up, not raised again", async () => {
    const h = harness({ config: quota });
    recordManualReading(
      h.app.db,
      h.app.config,
      { windowId: "five-hour", used: 100 },
      operator,
      h.now(),
    );
    await h.app.orchestrator.tick();
    const restarted = harness({ config: quota, db: h.app.db });
    restarted.advance(60_000);
    await restarted.app.orchestrator.tick();
    expect(listDecisions(h.app.db).filter((d) => d.category === "capacity")).toEqual([
      expect.objectContaining({ status: "open" }),
    ]);
  });

  test("an exhaustion re-entered after its reading went stale raises a new decision", async () => {
    const h = harness({ config: quota });
    const read = () =>
      recordManualReading(
        h.app.db,
        h.app.config,
        { windowId: "five-hour", used: 100 },
        operator,
        h.now(),
      );
    const capacity = () => listDecisions(h.app.db).filter((d) => d.category === "capacity");
    read();
    await h.app.orchestrator.tick();
    const [first] = capacity();
    expect(first?.why).toContain(
      "otherwise record a fresh reading on Capacity & strategy once the provider has reset.",
    );
    expect(first?.why).not.toContain("After the reset");

    h.advance(121 * 60_000);
    await h.app.orchestrator.tick();
    expect(capacity()).toEqual([expect.objectContaining({ id: first?.id, status: "resolved" })]);
    h.advance(60_000);
    read();
    await h.app.orchestrator.tick();
    expect(capacity()).toHaveLength(2);
    expect(capacity().filter((d) => d.status === "open")).toHaveLength(1);
  });

  test("a usage-limit report appearing and clearing keeps the exhaustion's one decision", async () => {
    const h = harness({ config: quota });
    const capacity = () => listDecisions(h.app.db).filter((d) => d.category === "capacity");
    const open = () => capacity().filter((d) => d.status === "open");
    recordManualReading(
      h.app.db,
      h.app.config,
      { windowId: "five-hour", used: 100 },
      operator,
      h.now(),
    );
    await h.app.orchestrator.tick();
    const [first] = open();
    for (const runId of ["run-limit-a", "run-limit-b"]) {
      h.advance(60_000);
      h.archon.usageLimits = [{ runId, workflow: "synthetic" }];
      await h.app.orchestrator.tick();
      h.advance(60_000);
      h.archon.usageLimits = [];
      await h.app.orchestrator.tick();
    }
    expect(capacity()).toEqual([expect.objectContaining({ id: first?.id, status: "open" })]);
  });

  test("a usage-limit report without a reset says what lifts its hold, not a reading", async () => {
    const h = harness({ config: quota });
    h.archon.usageLimits = [{ runId: "run-limit-a", workflow: "synthetic" }];
    await h.app.orchestrator.tick();
    const [decision] = listDecisions(h.app.db).filter((d) => d.category === "capacity");
    expect(decision?.why).toContain(
      "While an Archon usage-limit report holds the window, the hold lasts until Archon no longer lists the report (its run is resumed or ends in Archon) and a reading recorded here does not lift it;",
    );
  });

  test("a reading-first exhaustion later held by a usage-limit report says what lifts that hold", async () => {
    const h = harness({ config: quota });
    const read = (used: number) =>
      recordManualReading(
        h.app.db,
        h.app.config,
        { windowId: "five-hour", used },
        operator,
        h.now(),
      );
    read(100);
    await h.app.orchestrator.tick();
    h.advance(60_000);
    h.archon.usageLimits = [{ runId: "run-limit-a", workflow: "synthetic" }];
    await h.app.orchestrator.tick();
    h.advance(60_000);
    read(5);
    await h.app.orchestrator.tick();
    const open = listDecisions(h.app.db).filter(
      (d) => d.category === "capacity" && d.status === "open",
    );
    expect(open).toHaveLength(1);
    expect(open[0]?.why).toContain(
      "While an Archon usage-limit report holds the window, the hold lasts until Archon no longer lists the report",
    );
  });

  test("a dismissed usage-limit exhaustion stays dismissed while readings arrive", async () => {
    const h = harness({ config: quota });
    const capacity = () => listDecisions(h.app.db).filter((d) => d.category === "capacity");
    const read = (used: number) =>
      recordManualReading(
        h.app.db,
        h.app.config,
        { windowId: "five-hour", used, resetAt: at(h, 240) },
        operator,
        h.now(),
      );
    read(50);
    h.archon.usageLimits = [{ runId: "run-limit-a", workflow: "synthetic" }];
    await h.app.orchestrator.tick();
    const [first] = capacity();
    await h.app.orchestrator.operatorAction(
      { type: "dismissDecision", decisionId: first?.id ?? "", note: "" },
      operator,
    );
    for (const used of [55, 60]) {
      h.advance(60_000);
      read(used);
      await h.app.orchestrator.tick();
    }
    expect(capacity()).toEqual([
      expect.objectContaining({ id: first?.id, status: "resolved", resolvedBy: "ops" }),
    ]);
  });

  test("an operator may override the strategy, but never a host refusal", async () => {
    const h = harness({ config: quota });
    const id = createItem(h, "Medium task", "cb-demo-docs");
    await h.app.orchestrator.tick();
    const start = (overrideStrategy?: boolean) =>
      h.app.orchestrator.operatorAction({ type: "start", itemId: id, overrideStrategy }, operator);
    await expect(start()).rejects.toThrow(/start with the strategy override/);
    expect(await start(true)).toBe(`launched ${id}`);
    expect(recentAudit(h.app.db, 20, { prefix: "strategy." })[0]).toMatchObject({
      action: "strategy.override",
      target: id,
    });

    const crowded = harness({
      config: quota,
      sample: (now) =>
        simulatedSample(now, { tasks: { current: 8000, max: 8192, source: "simulated" } }),
    });
    const other = crowded.app.queue.apply(
      { type: "create", projectId: "cb-demo-docs", title: "Host-held task" },
      operator,
    );
    if (!other) throw new Error("not created");
    await crowded.app.orchestrator.tick();
    await expect(
      crowded.app.orchestrator.operatorAction(
        { type: "start", itemId: other, overrideStrategy: true },
        operator,
      ),
    ).rejects.toThrow(/host:/);
    expect(crowded.archonPosts()).toEqual([]);
  });
});
