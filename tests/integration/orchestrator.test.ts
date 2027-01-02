import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { syntheticRuns } from "../../mocks/archon-fixtures.ts";
import { pullSha } from "../../mocks/github.ts";
import { ArchonError } from "../../src/archon/client.ts";
import { listLedger } from "../../src/ci/ledger.ts";
import { computeMetrics } from "../../src/metrics/metrics.ts";
import { listDecisions } from "../../src/orchestrator/decisions.ts";
import { beginIntent, openIntents } from "../../src/orchestrator/intents.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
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
import { ReadModel } from "../../src/web/data.ts";
import { harness, simulatedSample } from "../fixtures/harness.ts";
import { mockArchonCheckouts } from "../fixtures/worktree.ts";

const operator: Actor = { name: "ops", kind: "operator" };

// The data directory may not live below the system temporary directory.
const DIR = join(import.meta.dir, `../../.amc-tmp/orchestrator-${crypto.randomUUID()}`);
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** A harness whose runs can be given a checkout Mission Control backs up before it intervenes. */
function withCheckouts() {
  const mounted = mockArchonCheckouts(join(DIR, crypto.randomUUID()));
  return { h: harness({ config: mounted.config }), checkout: mounted.checkout };
}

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
        simulatedSample(at, {
          tasks: {
            current: 8100,
            max: 8192,
            source: "simulated",
            scope: "archon-cgroup",
            maxScope: "archon-cgroup",
          },
        }),
    });
    const id = createItem(h, "Task");
    enable(h);
    await h.app.orchestrator.tick();
    expect(h.archonPosts()).toEqual([]);
    const entry = h.app.orchestrator.view().entries.find((e) => e.item.id === id);
    expect(entry?.admission?.reasons.map((r) => r.text).join()).toContain("PID headroom");
  });
});

/** A second process on the same database: the same Archon and queue, its own instance id. */
function secondInstance(h: ReturnType<typeof harness>): Orchestrator {
  return new Orchestrator({
    db: h.app.db,
    config: h.app.config,
    archon: h.app.archon,
    github: h.app.github,
    ci: h.app.ci,
    queue: h.app.queue,
    poller: h.app.poller,
    health: h.app.health,
    measure: h.app.sampleHealth,
    clock: h.now,
    instanceId: "instance-b",
  });
}

/** Archon's first search for an item marker hangs until `release` is called. */
function hangSearch(h: ReturnType<typeof harness>) {
  let release = () => {};
  let searching = false;
  const search = h.app.archon.dashboardRuns.bind(h.app.archon);
  h.app.archon.dashboardRuns = (opts) => {
    if (!opts?.search || searching) return search(opts);
    searching = true;
    return new Promise<void>((resolve) => {
      release = resolve;
    }).then(() => search(opts));
  };
  return {
    release: () => release(),
    searching: () => searching,
  };
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 100 && !condition(); i++) await Bun.sleep(1);
  if (!condition()) throw new Error("condition never held");
}

function pushRun(
  h: ReturnType<typeof harness>,
  run: { id: string; codebase_id: string; workflow_name?: string; user_message?: string },
) {
  const [template] = syntheticRuns(h.now());
  if (!template) throw new Error("fixture missing");
  h.archon.runs.push({
    ...template,
    workflow_name: "demo-implement",
    status: "running",
    owner_observation: "reachable",
    started_at: new Date(h.now() - 5 * 60_000).toISOString(),
    completed_at: null,
    user_message: "started outside Mission Control",
    ...run,
  });
}

const runPosts = (h: ReturnType<typeof harness>) =>
  h.archonPosts().filter((p) => p.path.endsWith("/run"));

const openKeys = (h: ReturnType<typeof harness>, prefix: string) =>
  h.app.db
    .query<{ dedupe_key: string }, [string]>(
      "SELECT dedupe_key FROM decisions WHERE status = 'open' AND dedupe_key LIKE ?",
    )
    .all(`${prefix}%`)
    .map((r) => r.dedupe_key);

describe("single orchestrator", () => {
  test("a second instance does not act while the lease is held", () => {
    const h = harness();
    expect(acquireLease(h.app.db, "instance-a", 90_000, h.now())).toBe(true);
    expect(acquireLease(h.app.db, "instance-b", 90_000, h.now())).toBe(false);
    expect(acquireLease(h.app.db, "instance-b", 90_000, h.now() + 91_000)).toBe(true);
  });

  test("two processes on one database launch an item once", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    createItem(h, "Contested task", "cb-demo-docs", { taskClass: "light" });
    enable(h);
    const launched = await Promise.all([
      h.app.orchestrator.launchNext(ORCHESTRATOR),
      secondInstance(h).launchNext(ORCHESTRATOR),
    ]);
    expect(launched.filter(Boolean)).toHaveLength(1);
    expect(runPosts(h)).toHaveLength(1);
    expect(
      recentAudit(h.app.db).find(
        (e) =>
          e.outcome === "refused" &&
          e.detail.includes("another instance holds the orchestrator lease"),
      ),
    ).toBeDefined();
    expect(listDecisions(h.app.db, { status: "open" }).map((d) => d.category)).not.toContain(
      "launch",
    );
  });

  test("an operator start racing another instance's launch leaves its unused conversation as a recovery decision", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const id = createItem(h, "Contested task", "cb-demo-docs", { taskClass: "light" });
    enable(h);
    await Promise.allSettled([
      h.app.orchestrator.launchNext(ORCHESTRATOR),
      secondInstance(h).operatorAction({ type: "start", itemId: id }, operator),
    ]);
    expect(h.archonPosts().filter((p) => p.path === "/api/conversations")).toHaveLength(2);
    const [run] = runPosts(h);
    expect(runPosts(h)).toHaveLength(1);
    const used = (run?.body as { conversationId?: string } | undefined)?.conversationId ?? null;
    const unused = used === "conv-mc-1" ? "conv-mc-2" : "conv-mc-1";
    expect(h.app.queue.item(id).conversationId).toBe(used);
    const [decision] = listDecisions(h.app.db, { status: "open" }).filter(
      (d) => d.category === "recovery",
    );
    expect(decision).toMatchObject({
      itemId: id,
      title: `Archon conversation ${unused} of "Contested task" was created but never used`,
    });
    expect(openKeys(h, "unused-conversation:")).toEqual([`unused-conversation:${unused}`]);
  });

  test("a tick that lost its lease sends nothing", async () => {
    const h = harness();
    createItem(h, "Task behind a hung search", "cb-demo-docs", { taskClass: "light" });
    enable(h);
    const hung = hangSearch(h);
    const tick = h.app.orchestrator.tick();
    await until(hung.searching);
    h.advance(91_000);
    expect(acquireLease(h.app.db, "instance-b", 90_000, h.now())).toBe(true);
    hung.release();
    const report = await tick;
    expect(report.launched).toBeNull();
    expect(h.archonPosts()).toEqual([]);
    expect(readState(h.app.db).leaseOwner).toBe("instance-b");
  });

  test("a hung tick raises a visible decision and resolves when it finishes", async () => {
    const h = harness();
    createItem(h, "Task behind a hung search", "cb-demo-docs", { taskClass: "light" });
    enable(h);
    const hung = hangSearch(h);
    const tick = h.app.orchestrator.tick();
    await until(hung.searching);
    h.advance(30_000);
    await h.app.orchestrator.tick();
    expect(openKeys(h, "orchestrator-hung:")).toEqual([]);
    h.advance(61_000);
    const skipped = await h.app.orchestrator.tick();
    expect(skipped.notes).toEqual(["previous tick still running"]);
    const [hungDecision] = listDecisions(h.app.db, { status: "open" }).filter((d) =>
      d.title.startsWith("An orchestrator tick has been running since"),
    );
    expect(hungDecision?.category).toBe("recovery");
    expect(openKeys(h, "orchestrator-hung:")).toEqual([
      "orchestrator-hung:2026-06-01T10:00:00.000Z",
    ]);
    hung.release();
    await tick;
    expect(openKeys(h, "orchestrator-hung:")).toEqual([]);
  });

  test("a run with an unknown item marker holds autonomous launches until dismissed", async () => {
    const h = harness();
    pushRun(h, {
      id: "run-other-instance",
      codebase_id: "cb-demo-web",
      user_message: "x\n\nmission-control-item: wi-unknown-1",
    });
    const id = createItem(h, "Held task", "cb-demo-docs", { taskClass: "light" });
    enable(h);
    const held = await h.app.orchestrator.tick();
    expect(held.launched).toBeNull();
    expect(held.notes.join()).toContain("autonomous launches held");
    expect(runPosts(h)).toEqual([]);
    const [decision] = listDecisions(h.app.db, { status: "open" }).filter((d) =>
      d.title.includes("wi-unknown-1"),
    );
    expect(decision?.evidence[0]?.url).toEndWith("/workflows/runs/run-other-instance");
    await h.app.orchestrator.tick();
    expect(openKeys(h, "foreign-item:")).toEqual(["foreign-item:run-other-instance"]);

    await h.app.orchestrator.operatorAction(
      { type: "dismissDecision", decisionId: decision?.id ?? "", note: "our staging instance" },
      operator,
    );
    expect((await h.app.orchestrator.tick()).launched).toBe(id);
  });

  test("a failed runs fetch keeps the foreign-item hold", async () => {
    const h = harness();
    pushRun(h, {
      id: "run-other-instance",
      codebase_id: "cb-demo-web",
      user_message: "x\n\nmission-control-item: wi-unknown-1",
    });
    createItem(h, "Held task", "cb-demo-docs", { taskClass: "light" });
    enable(h);
    await h.app.orchestrator.tick();
    const list = h.app.archon.dashboardRuns.bind(h.app.archon);
    h.app.archon.dashboardRuns = (opts) =>
      opts?.search ? list(opts) : Promise.reject(new Error("synthetic 502"));
    const blip = await h.app.orchestrator.tick();
    expect(blip.launched).toBeNull();
    expect(blip.notes.join()).toContain("runs list could not be read");
    expect(openKeys(h, "foreign-item:")).toEqual(["foreign-item:run-other-instance"]);

    h.app.archon.dashboardRuns = list;
    const after = await h.app.orchestrator.tick();
    expect(after.launched).toBeNull();
    expect(openKeys(h, "foreign-item:")).toEqual(["foreign-item:run-other-instance"]);
    expect(runPosts(h)).toEqual([]);
  });

  test("an archon-build-queue run in a project blocks its items; another project still launches", async () => {
    const h = harness();
    pushRun(h, {
      id: "run-build-queue",
      codebase_id: "cb-demo-api",
      workflow_name: "archon-build-queue",
    });
    const api = createItem(h, "Blocked task", "cb-demo-api", { taskClass: "light" });
    const docs = createItem(h, "Free task", "cb-demo-docs", { taskClass: "light" });
    enable(h);
    expect((await h.app.orchestrator.tick()).launched).toBe(docs);
    await h.app.orchestrator.tick();
    const entry = h.app.orchestrator.view().entries.find((e) => e.item.id === api);
    expect(entry?.blockers.map((r) => r.text).join()).toContain(
      "archon-build-queue active on this project: run run-build-queue",
    );
    await expect(
      h.app.orchestrator.operatorAction({ type: "start", itemId: api }, operator),
    ).rejects.toThrow(/archon-build-queue active on this project/);
    expect(openKeys(h, "competing:")).toEqual([
      "competing:cb-demo-api:archon-build-queue:run-build-queue",
    ]);
    expect(runPosts(h)).toHaveLength(1);

    const run = h.archon.runs.find((r) => r.id === "run-build-queue");
    if (!run) throw new Error("run missing");
    run.status = "completed";
    run.completed_at = new Date(h.now()).toISOString();
    await h.app.orchestrator.tick();
    expect(openKeys(h, "competing:")).toHaveLength(1);
    h.advance(25 * 3_600_000);
    await h.app.orchestrator.tick();
    expect(openKeys(h, "competing:")).toEqual([]);
  });

  test("an archon-merge-queue run raises one visible decision", async () => {
    const h = harness();
    pushRun(h, {
      id: "run-merge-queue",
      codebase_id: "cb-demo-api",
      workflow_name: "archon-merge-queue",
    });
    const api = createItem(h, "Unaffected task", "cb-demo-api", { taskClass: "light" });
    await h.app.orchestrator.tick();
    await h.app.orchestrator.tick();
    const merges = listDecisions(h.app.db, { status: "open" }).filter((d) =>
      d.title.startsWith("Merges happen in demo-api outside Mission Control"),
    );
    expect(merges).toHaveLength(1);
    expect(merges[0]?.why).toContain("never triggers archon-merge-queue");
    enable(h);
    expect((await h.app.orchestrator.tick()).launched).toBe(api);
    expect(h.archonPosts().some((p) => p.path.includes("archon-merge-queue"))).toBe(false);
  });
});

describe("foreign launchers", () => {
  /** Only the runs a test adds exist in Archon, and unmarked ones hold launches. */
  function governed() {
    const h = harness({ config: { orchestrator: { holdForeignLaunches: true } } });
    h.archon.runs.length = 0;
    return h;
  }

  test("a run without a marker in a governed project holds autonomous launches there only", async () => {
    const h = governed();
    pushRun(h, { id: "run-chat-launched", codebase_id: "cb-demo-api" });
    const api = createItem(h, "Held task", "cb-demo-api", { taskClass: "light" });
    const docs = createItem(h, "Free task", "cb-demo-docs", { taskClass: "light" });
    enable(h);
    expect((await h.app.orchestrator.tick()).launched).toBe(docs);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    expect(runPosts(h)).toHaveLength(1);
    const entry = h.app.orchestrator.view().entries.find((e) => e.item.id === api);
    expect(entry?.admission?.reasons.map((r) => r.text).join()).toContain(
      "another launcher (no Mission Control marker): run run-chat-launched of demo-implement",
    );
    const decisions = listDecisions(h.app.db, { status: "open" }).filter((d) =>
      d.title.includes("was not launched by Mission Control"),
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ projectId: "cb-demo-api", runId: "run-chat-launched" });
    expect(decisions[0]?.title).toBe(
      "Run run-chat-launched (demo-implement, started 2026-06-01T09:55:00.000Z) in demo-api was not launched by Mission Control",
    );
    expect(decisions[0]?.evidence[0]?.url).toEndWith("/workflows/runs/run-chat-launched");
    expect(openKeys(h, "foreign-launcher:")).toEqual([
      "foreign-launcher:cb-demo-api:run-chat-launched",
    ]);

    expect(await h.app.orchestrator.operatorAction({ type: "start", itemId: api }, operator)).toBe(
      `launched ${api}`,
    );
  });

  test("with holdForeignLaunches off an unmarked run neither holds nor raises", async () => {
    const h = harness({ config: { orchestrator: { holdForeignLaunches: false } } });
    h.archon.runs.length = 0;
    pushRun(h, { id: "run-chat-launched", codebase_id: "cb-demo-api" });
    const api = createItem(h, "Free task", "cb-demo-api", { taskClass: "light" });
    enable(h);
    expect((await h.app.orchestrator.tick()).launched).toBe(api);
    expect(openKeys(h, "foreign-launcher:")).toEqual([]);
  });

  test("while autonomy is off it is only shown; the decision resolves after the lookback", async () => {
    const h = governed();
    pushRun(h, { id: "run-chat-launched", codebase_id: "cb-demo-api" });
    const api = createItem(h, "Held task", "cb-demo-api", { taskClass: "light" });
    await h.app.orchestrator.tick();
    await h.app.orchestrator.tick();
    expect(openKeys(h, "foreign-launcher:")).toEqual([]);
    const entry = h.app.orchestrator.view().entries.find((e) => e.item.id === api);
    expect(entry?.admission?.reasons.map((r) => r.text).join()).toContain("another launcher (");

    setMode(h.app.db, { mode: "continuous", confirm: true }, operator, h.app.config, h.now());
    await h.app.orchestrator.tick();
    expect(openKeys(h, "foreign-launcher:")).toHaveLength(1);
    const run = h.archon.runs.find((r) => r.id === "run-chat-launched");
    if (!run) throw new Error("run missing");
    run.status = "completed";
    run.completed_at = new Date(h.now()).toISOString();
    h.advance(23 * 3_600_000);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    expect(openKeys(h, "foreign-launcher:")).toHaveLength(1);
    h.advance(2 * 3_600_000);
    expect((await h.app.orchestrator.tick()).launched).toBe(api);
    expect(openKeys(h, "foreign-launcher:")).toEqual([]);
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
  async function failedPublish(
    h: ReturnType<typeof harness>,
    checkout: (workingPath: string | null | undefined) => void,
  ) {
    const id = createItem(h, "Publishing task");
    enable(h);
    await h.app.orchestrator.tick();
    const runId = h.app.queue.item(id).currentRunId as string;
    checkout(h.archon.runs.find((r) => r.id === runId)?.working_path);
    await h.archon.app.request(`/__mock/runs/${runId}/finish`, {
      method: "POST",
      body: JSON.stringify({ outcome: "failed", failedNode: "create-pr" }),
    });
    return { id, runId };
  }

  test("a publish-step failure is resumed once and documented; a second failure escalates", async () => {
    const { h, checkout } = withCheckouts();
    const { id, runId } = await failedPublish(h, checkout);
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

  test("a publish-step resume that is in flight elsewhere, or never answered, keeps the item on its run", async () => {
    for (const [error, status] of [
      ["Workflow run is already continuing in another process", 409],
      ["The operation timed out", null],
    ] as const) {
      const { h, checkout } = withCheckouts();
      const { id, runId } = await failedPublish(h, checkout);
      const path = `/api/workflows/runs/${runId}/resume`;
      h.app.archon.resume = () =>
        Promise.reject(new ArchonError(`POST ${path} → ${status}: ${error}`, status, path));
      await h.app.orchestrator.tick();
      const item = h.app.queue.item(id);
      expect(item.state).toBe("active");
      expect(item.currentRunId).toBe(runId);
      expect(
        listDecisions(h.app.db, { status: "open" }).some((d) => d.category === "failure"),
      ).toBe(false);
      expect(listReports(h.app.db)).toHaveLength(0);
    }
  });

  test("a publish-step resume that stays in flight or unanswered uses up the automatic resumes on one backup, then escalates", async () => {
    for (const [error, status] of [
      ["Workflow run is already continuing in another process", 409],
      ["The operation timed out", null],
    ] as const) {
      const { h, checkout } = withCheckouts();
      h.app.config.orchestrator.failurePolicy.maxAutoResumes = 2;
      const { id, runId } = await failedPublish(h, checkout);
      const path = `/api/workflows/runs/${runId}/resume`;
      let resumes = 0;
      h.app.archon.resume = () => {
        resumes++;
        return Promise.reject(new ArchonError(`POST ${path} → ${status}: ${error}`, status, path));
      };
      for (let tick = 0; tick < 4; tick++) {
        h.advance(30_000);
        await h.app.orchestrator.tick();
      }
      expect(resumes).toBe(2);
      expect(readdirSync(join(h.app.config.dataDir, "recovery", runId))).toHaveLength(1);
      expect(h.app.queue.item(id).state).toBe("needs_decision");
      const failure = listDecisions(h.app.db, { status: "open" }).find(
        (d) => d.category === "failure" && d.runId === runId,
      );
      expect(failure?.evidence.find((e) => e.label === "last resume")?.detail).toStartWith(
        status === 409 ? "skipped:" : "unanswered:",
      );
      expect(failure?.why).toContain("do not requeue yet");
      expect(failure?.why).not.toContain("the next launch adopts");
    }
  });

  test("a resume skipped for an earlier failure does not mark a later failure as still continuing", async () => {
    const { h, checkout } = withCheckouts();
    const { id, runId } = await failedPublish(h, checkout);
    const path = `/api/workflows/runs/${runId}/resume`;
    h.app.archon.resume = () =>
      Promise.reject(
        new ArchonError(
          `POST ${path} → 409: Workflow run is already continuing in another process`,
          409,
          path,
        ),
      );
    await h.app.orchestrator.tick();
    expect(h.app.queue.item(id).state).toBe("active");
    // The other process's continuation runs, then fails again at another node.
    const run = h.archon.runs.find((r) => r.id === runId);
    if (!run) throw new Error("run missing");
    run.status = "running";
    run.completed_at = null as never;
    h.advance(60_000);
    await h.app.orchestrator.tick();
    h.advance(600_000);
    await h.archon.app.request(`/__mock/runs/${runId}/finish`, {
      method: "POST",
      body: JSON.stringify({ outcome: "failed", failedNode: "implement" }),
    });
    await h.app.orchestrator.tick();
    expect(h.app.queue.item(id).state).toBe("needs_decision");
    const failure = listDecisions(h.app.db, { status: "open" }).find(
      (d) => d.category === "failure" && d.runId === runId,
    );
    expect(failure?.evidence.some((e) => e.label === "last resume")).toBe(false);
    expect(failure?.why).not.toContain("do not requeue yet");
    expect(failure?.why).toContain("the next launch adopts");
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
    const { h, checkout } = withCheckouts();
    const running = createItem(h, "Running task");
    enable(h);
    await h.app.orchestrator.tick();
    const runId = h.app.queue.item(running).currentRunId as string;
    checkout(h.archon.runs.find((r) => r.id === runId)?.working_path);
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

  test("concurrent starts in two processes claim the launch once", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const id = createItem(h, "Raced task", "cb-demo-docs", { taskClass: "light" });
    const results = await Promise.allSettled([
      h.app.orchestrator.operatorAction({ type: "start", itemId: id }, operator),
      secondInstance(h).operatorAction({ type: "start", itemId: id }, operator),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(
      String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason),
    ).toContain("another launch of this item is in progress");
    expect(runPosts(h)).toHaveLength(1);
    expect(
      recentAudit(h.app.db)
        .filter((e) => e.action === "archon.launch")
        .map((e) => e.outcome)
        .sort(),
    ).toEqual(["ok", "refused"]);
  });

  test("an item whose workflow merges is never launched", async () => {
    const h = harness();
    await h.app.orchestrator.tick();
    const id = createItem(h, "Merge everything", "cb-demo-docs", {
      taskClass: "light",
      workflow: "archon-merge-queue",
    });
    await expect(
      h.app.orchestrator.operatorAction({ type: "start", itemId: id }, operator),
    ).rejects.toThrow("launch failed; see decisions");
    expect(h.archonPosts()).toEqual([]);
    expect(listDecisions(h.app.db, { status: "open" }).map((d) => d.why)).toContain(
      "archon-merge-queue is listed in orchestrator.competingWorkflows or mergeWorkflows; Mission Control never launches it",
    );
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
    expect(waiting?.admission?.reasons.map((r) => r.text).join()).toContain(
      "medium slots full (2/2)",
    );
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
    expect(third?.admission?.reasons.map((r) => r.text).join()).toContain(
      "medium slots full (2/2)",
    );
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
    expect(blocked?.blockers.map((r) => r.text).join()).toContain(`waits for ${a}`);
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
        ?.blockers.map((r) => r.text)
        .join();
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
    expect(blocked?.blockers.map((r) => r.text).join()).toContain(`waits for external CI of ${a}`);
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
    const restarted = harness({ config: quota, restartOf: h });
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

  test("a usage-limit hold with a reset time releases at the reset, without an operator", async () => {
    const h = harness({ config: quota });
    setStrategyMode(h.app.db, "maximize-included-usage", operator, h.now());
    const id = createItem(h, "Resumes after the reset", "cb-demo-docs", { taskClass: "light" });
    h.archon.usageLimits = [{ runId: "run-limit-a", workflow: "synthetic", resetAt: at(h, 60) }];
    enable(h, 600);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    const [held] = listDecisions(h.app.db, { status: "open" }).filter(
      (d) => d.category === "capacity",
    );
    expect(held?.title).toBe(`5-hour window is exhausted; new work waits until ${at(h, 60)}`);

    h.advance(61 * 60_000);
    expect((await h.app.orchestrator.tick()).launched).toBe(id);
    expect(listDecisions(h.app.db).find((d) => d.id === held?.id)?.status).toBe("resolved");
  });

  test("a repository measured on larger runners holds its items, never into paid minutes", async () => {
    const h = harness({
      config: {
        ...quota,
        quota: { ...quota.quota, githubActions: { enforce: true } },
        ci: { accounts: { "demo-org": { includedMinutes: 3000 } } },
      },
    });
    h.github.ci.usage["demo-org"] = [];
    h.github.ci.addRun({
      repo: "demo-org/demo-docs",
      sha: "e".repeat(40),
      branch: "main",
      jobs: [{ name: "build", conclusion: "success", minutes: 3, labels: ["ubuntu-24.04-16core"] }],
    });
    const id = createItem(h, "Docs task", "cb-demo-docs", { taskClass: "light" });
    await h.app.orchestrator.tick();
    const entry = h.app.orchestrator.view().entries.find((e) => e.item.id === id);
    expect(entry?.admission?.strategy).toMatchObject({
      verdict: "wait",
      limit: "GitHub Actions minutes (demo-org): larger runners",
      paid: true,
    });
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "start", itemId: id, overrideStrategy: true },
        operator,
      ),
    ).rejects.toThrow(
      /^cannot start now: .*runs on larger runners[^;]*; no paid overage; the hold lifts once none of its CI runs in the last 30 days used larger runners$/,
    );
    expect(h.archonPosts()).toEqual([]);
  });

  describe("GitHub Actions holds and the strategy override", () => {
    function enforced(reportedMinutes: number | null, resetDay?: number) {
      const h = harness({
        config: {
          ...quota,
          quota: { ...quota.quota, githubActions: { enforce: true } },
          ci: { accounts: { "demo-org": { includedMinutes: 100, resetDay } } },
        },
      });
      recordManualReading(
        h.app.db,
        h.app.config,
        { windowId: "five-hour", used: 10 },
        operator,
        h.now(),
      );
      if (reportedMinutes !== null)
        h.github.ci.usage["demo-org"] = [
          {
            date: "2026-06-01",
            product: "actions",
            sku: "actions_linux",
            quantity: reportedMinutes,
            unitType: "minutes",
            grossAmount: 0,
            discountAmount: 0,
            netAmount: 0,
          },
        ];
      const id = createItem(h, "Docs task", "cb-demo-docs", { taskClass: "light" });
      const strategy = () =>
        h.app.orchestrator.view().entries.find((e) => e.item.id === id)?.admission?.strategy;
      const start = () =>
        h.app.orchestrator.operatorAction(
          { type: "start", itemId: id, overrideStrategy: true },
          operator,
        );
      return { h, strategy, start };
    }

    test("usage unknown this period refuses the override", async () => {
      const { h, strategy, start } = enforced(null);
      await h.app.orchestrator.tick();
      expect(strategy()).toMatchObject({ verdict: "wait", paid: true });
      await expect(start()).rejects.toThrow(/GitHub Actions usage for demo-org is unknown/);
      expect(h.archonPosts()).toEqual([]);
    });

    test("a hold on unknown usage names the cause and what lifts it", async () => {
      const { h, strategy } = enforced(null);
      await h.app.orchestrator.tick();
      const reason = strategy()?.reasons[0]?.text;
      expect(reason).toContain("GitHub's billing usage report is unavailable (");
      expect(reason).toContain(
        "the hold lifts once Mission Control reads it, every 15 min (ci.refreshMinutes), which needs a GitHub read token allowed to read demo-org's billing usage",
      );
      expect(reason).toEndWith("; no paid overage");
      const [account] = new ReadModel(h.app, {
        name: "ops",
        role: "operator",
        realms: "all",
      }).capacity().actions;
      expect(account?.usageGap).toStartWith("GitHub's billing usage report is unavailable (");
    });

    test("a billing period GitHub's calendar-month report cannot measure names resetDay, not the report", async () => {
      const { h, strategy } = enforced(5, 15);
      await h.app.orchestrator.tick();
      const reason = strategy()?.reasons[0]?.text;
      expect(reason).toContain(
        "ci.accounts.demo-org.resetDay starts this billing period on 2026-05-15T00:00:00.000Z, so no report measures it; the hold lasts until resetDay is 1 or quota.githubActions.enforce is off",
      );
      expect(reason).not.toContain("unavailable");
    });

    test("a report read last period, and failing since, names its date and the next read", async () => {
      const { h, strategy } = enforced(5);
      await h.app.orchestrator.tick();
      expect(strategy()?.reasons.map((r) => r.text) ?? []).not.toContainEqual(
        expect.stringContaining("GitHub Actions usage"),
      );
      delete h.github.ci.usage["demo-org"];
      h.advance(31 * 24 * 3_600_000);
      await h.app.orchestrator.tick();
      const reason = strategy()?.reasons[0]?.text;
      expect(reason).toContain(
        "the last billing usage read (2026-06-01T10:00:00.000Z) predates this period, which began 2026-07-01T00:00:00.000Z, and reading it again fails (",
      );
      expect(reason).toContain(
        "the hold lifts at the next successful read, every 15 min (ci.refreshMinutes)",
      );
      expect(reason).not.toContain("unavailable");
    });

    /** 66 used + 15 reserved for the harness's running work + 15 needed fits 100, not 80. */
    test("only the conservative reserve holds it: an operator may override", async () => {
      const { h, strategy, start } = enforced(66);
      setStrategyMode(h.app.db, "conservative", operator, h.now());
      await h.app.orchestrator.tick();
      expect(strategy()).toMatchObject({
        verdict: "wait",
        paid: false,
        reasons: [
          expect.objectContaining({ text: expect.stringContaining("keeps a 20% reserve") }),
        ],
      });
      await start();
      expect(runPosts(h)).toHaveLength(1);
    });
  });

  describe("in-flight Actions reservation", () => {
    const held =
      "strategy (maximize-included-usage): GitHub Actions demo-org: 80 of 110 included minutes used, 20 reserved for running work, needs 15 (measured per commit (2 commits, last 30 days)); no paid overage";

    /** Each item fits the included minutes alone (80 used + 15 reserved + 15 needed), not both. */
    function twoItems(first: { projectId: string; branch?: string }) {
      const h = harness({
        config: {
          ...quota,
          quota: { ...quota.quota, githubActions: { enforce: true } },
          ci: { accounts: { "demo-org": { includedMinutes: 110 } } },
        },
      });
      setStrategyMode(h.app.db, "maximize-included-usage", operator, h.now());
      recordManualReading(
        h.app.db,
        h.app.config,
        { windowId: "five-hour", used: 10 },
        operator,
        h.now(),
      );
      h.github.ci.usage["demo-org"] = [
        {
          date: "2026-06-01",
          product: "actions",
          sku: "actions_linux",
          quantity: 80,
          unitType: "minutes",
          grossAmount: 0,
          discountAmount: 0,
          netAmount: 0,
        },
      ];
      const a = createItem(h, "First", first.projectId, {
        taskClass: "light",
        ...(first.branch ? { branch: first.branch } : {}),
      });
      h.advance(1_000);
      const b = createItem(h, "Second", "cb-demo-docs", { taskClass: "light" });
      enable(h, 600);
      const reasons = () =>
        h.app.orchestrator
          .view()
          .entries.find((e) => e.item.id === b)
          ?.admission?.reasons.map((r) => r.text);
      return { h, a, b, reasons };
    }

    test("a running item's minutes stay reserved, so a second item waits until it finishes", async () => {
      const { h, a, b, reasons } = twoItems({ projectId: "cb-demo-docs" });
      expect((await h.app.orchestrator.tick()).launched).toBe(a);
      expect(reasons()).toEqual([held]);
      expect((await h.app.orchestrator.tick()).launched).toBeNull();
      const posts = h.archonPosts().length;
      await expect(
        h.app.orchestrator.operatorAction(
          { type: "start", itemId: b, overrideStrategy: true },
          operator,
        ),
      ).rejects.toThrow(/; no paid overage$/);
      expect(h.archonPosts().length).toBe(posts);

      const runId = h.app.queue.item(a).currentRunId as string;
      await h.archon.app.request(`/__mock/runs/${runId}/finish`, { method: "POST", body: "{}" });
      expect((await h.app.orchestrator.tick()).launched).toBe(b);
      expect(h.app.queue.item(a).state).toBe("done");
    });

    test("an item waiting on external CI keeps its minutes reserved", async () => {
      const { h, a, reasons } = twoItems({
        projectId: "cb-demo-api",
        branch: "archon/task-validate-headers",
      });
      h.github.checkRuns.set(pullSha(41), [
        { name: "lint", status: "completed", conclusion: "success" },
        { name: "e2e", status: "completed", conclusion: "failure" },
      ]);
      expect((await h.app.orchestrator.tick()).launched).toBe(a);
      const run = h.archon.runs.find((r) => r.id === h.app.queue.item(a).currentRunId);
      if (!run) throw new Error("not launched");
      run.status = "paused";
      expect((await h.app.orchestrator.tick()).launched).toBeNull();
      expect(h.app.queue.item(a).phase).toBe("waiting_external_ci");
      expect(reasons()).toEqual([held]);
    });
  });

  test("unconfigured included usage holds autonomous launches and says why; an operator may still start", async () => {
    const h = harness({ config: { quota: { holdUntilConfigured: true } } });
    const id = createItem(h, "Unmetered task", "cb-demo-docs", { taskClass: "light" });
    enable(h, 600);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    const entry = h.app.orchestrator.view().entries.find((e) => e.item.id === id);
    expect(entry?.admission?.reasons.map((r) => r.text)).toEqual([
      "included usage not configured (no paid overage): quota.windows is empty, so no AI subscription window is measured; quota.githubActions.enforce is off, so GitHub Actions minutes are not checked; autonomous launches wait until it is configured",
    ]);
    expect(h.archonPosts()).toEqual([]);
    expect(await h.app.orchestrator.operatorAction({ type: "start", itemId: id }, operator)).toBe(
      `launched ${id}`,
    );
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
        simulatedSample(now, {
          tasks: {
            current: 8000,
            max: 8192,
            source: "simulated",
            scope: "archon-cgroup",
            maxScope: "archon-cgroup",
          },
        }),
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
