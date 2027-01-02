// The operator controls end to end (plan Part G): every step goes through the web forms, against
// the mock Archon and GitHub with the harness clock, and each scenario checks what reached Archon,
// the audit log and the item's trace page. SYNTHETIC DATA only.
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { syntheticRuns } from "../../mocks/archon-fixtures.ts";
import { listDecisions } from "../../src/orchestrator/decisions.ts";
import { readState, setMode } from "../../src/orchestrator/state.ts";
import { type Actor, recentAudit } from "../../src/store/audit.ts";
import { createServer } from "../../src/web/server.ts";
import { Browser, flash } from "../fixtures/browser.ts";
import { type Harness, harness, SYNTHETIC_PROJECTS } from "../fixtures/harness.ts";
import { mockArchonCheckouts } from "../fixtures/worktree.ts";

const REPO = "demo-org/demo-docs";
const operator: Actor = { name: "ops", kind: "operator" };

// The data directory may not live below the system temporary directory.
const DIR = join(import.meta.dir, `../../.amc-tmp/operations-${crypto.randomUUID()}`);
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** Backups of the test's runs, which Mission Control writes before it resumes or adopts one. */
const checkouts = () => mockArchonCheckouts(join(DIR, crypto.randomUUID()));

/** Mission Control behind its web UI; Archon starts with no runs, so only the test's runs exist. */
async function operations(config: Record<string, unknown> = {}, writeToken = false) {
  const h = harness({ config, writeToken });
  h.archon.runs.length = 0;
  const b = new Browser(createServer(h.app, { remoteAddress: () => "127.0.0.1" }));
  const csrf = await b.csrf("/operator");
  const send = (path: string, fields: Record<string, string>) =>
    b.post(path, { ...fields, csrf, back: "/operator" });
  const ok = async (path: string, fields: Record<string, string>) => {
    const res = await send(path, fields);
    expect(flash(res), `${path} ${JSON.stringify(fields)}`).toBe("");
    return flash(res, "ok");
  };
  return {
    h,
    b,
    send,
    ok,
    /** Adds a light item to demo-docs through the New request form. */
    async request(title: string, body = ""): Promise<string> {
      const created = await ok("/actions/request", {
        projectId: "cb-demo-docs",
        title,
        body,
        taskClass: "light",
      });
      const id = created.match(/^created (wi-[\w-]+)$/)?.[1];
      if (!id) throw new Error(`no item in "${created}"`);
      // Items created in the same millisecond tie on priority and age.
      h.advance(1_000);
      return id;
    },
    /** "Refresh and evaluate now"; returns the flash it shows. */
    tick: () => ok("/actions/tick", {}),
    trace: async (id: string) => {
      const res = await b.get(`/items/${id}`);
      expect(res.status).toBe(200);
      return res.text();
    },
    operatorPage: async () => (await b.get("/operator")).text(),
  };
}

const posts = (h: Harness, suffix: string) =>
  h.archonPosts().filter((p) => p.path.endsWith(suffix));
const launchesOf = (h: Harness, id: string) =>
  posts(h, "/run").filter((p) =>
    (p.body as { message?: string }).message?.includes(`mission-control-item: ${id}`),
  );
const audited = (h: Harness, action: string) =>
  recentAudit(h.app.db).filter((e) => e.action === action);

function runOf(h: Harness, itemId: string) {
  const runId = h.app.queue.item(itemId).currentRunId;
  const run = h.archon.runs.find((r) => r.id === runId);
  if (!run) throw new Error(`no run for ${itemId}`);
  return run;
}

/** The trace lists the item's events oldest first; `texts` must appear in this order. */
function expectInOrder(html: string, texts: string[]) {
  let from = 0;
  for (const text of texts) {
    const at = html.indexOf(text, from);
    expect(at, `"${text}" after position ${from}`).toBeGreaterThan(-1);
    from = at + text.length;
  }
}

const traceOf = (html: string) => html.slice(html.indexOf("Trace (oldest first)"));

describe("pause", () => {
  test("a paused item is not launched; unpaused it is; pausing it running cancels and the next launch adopts", async () => {
    const mounted = checkouts();
    const o = await operations(mounted.config);
    const id = await o.request("Pausable synthetic task");
    await o.ok("/actions/queue", { type: "pause", itemId: id, paused: "true" });
    await o.ok("/actions/mode", { mode: "continuous", confirm: "true" });
    await o.tick();
    expect(posts(o.h, "/run")).toEqual([]);
    expect(await o.trace(id)).toContain('<li class="waiting">paused by operator</li>');

    await o.ok("/actions/queue", { type: "pause", itemId: id, paused: "false" });
    expect(await o.tick()).toContain(`launched ${id}`);
    expect(launchesOf(o.h, id)).toHaveLength(1);
    const first = runOf(o.h, id);
    mounted.checkout(first.working_path);
    expect(audited(o.h, "archon.launch")[0]).toMatchObject({
      actor: "orchestrator",
      target: id,
      outcome: "ok",
    });

    const refused = await o.send("/actions/orchestrator", { type: "pauseRunning", itemId: id });
    expect(flash(refused)).toContain("must be confirmed");
    expect(
      await o.ok("/actions/orchestrator", {
        type: "pauseRunning",
        itemId: id,
        confirm: "true",
      }),
    ).toContain(`run ${first.id} cancelled`);
    expect(posts(o.h, "/cancel").map((p) => p.path)).toEqual([
      `/api/workflows/runs/${first.id}/cancel`,
    ]);
    expect(audited(o.h, "archon.cancel-for-pause")[0]).toMatchObject({
      actor: "local-operator",
      target: first.id,
      outcome: "ok",
    });
    o.h.advance(30_000);
    await o.tick();
    expect(o.h.app.queue.item(id)).toMatchObject({ state: "queued", paused: true });
    expect(posts(o.h, "/run")).toHaveLength(1);

    await o.ok("/actions/queue", { type: "pause", itemId: id, paused: "false" });
    o.h.advance(30_000);
    expect(await o.tick()).toContain(`launched ${id}`);
    const adopt = launchesOf(o.h, id).at(-1)?.body as { adopt_run_id?: string };
    expect(adopt.adopt_run_id).toBe(first.id);

    const trace = await o.trace(id);
    expect(trace).toContain(`cancel-for-pause ${first.id}`);
    expect(trace).toContain("Backups before cancel, abandon, resume and adopt");
    expectInOrder(traceOf(trace), [
      "create",
      "pause",
      "resume",
      `launch ${first.id}: done`,
      `cancel-for-pause ${first.id}: done`,
      `run ${first.id} (demo-implement) started`,
      "released",
      `adoptRunId: ${first.id}`,
    ]);
  });
});

describe("resume", () => {
  test("an operator resumes a failed run: the resume reaches Archon and the item is active again", async () => {
    const mounted = checkouts();
    const o = await operations(mounted.config);
    const id = await o.request("Resumable synthetic task");
    await o.ok("/actions/mode", { mode: "continuous", confirm: "true" });
    await o.tick();
    const run = runOf(o.h, id);
    mounted.checkout(run.working_path);
    await o.h.archon.app.request(`/__mock/runs/${run.id}/finish`, {
      method: "POST",
      body: JSON.stringify({ outcome: "failed", failedNode: "implement" }),
    });
    o.h.advance(30_000);
    await o.tick();
    expect(o.h.app.queue.item(id).state).toBe("needs_decision");
    const failure = listDecisions(o.h.app.db, { itemId: id }).find((d) => d.category === "failure");
    expect(failure?.status).toBe("open");
    expect(await o.trace(id)).toContain("Waiting for an operator");

    o.h.advance(60_000);
    expect(await o.ok("/actions/orchestrator", { type: "resume", runId: run.id })).toStartWith(
      `resume sent for run ${run.id} after a complete backup to ${join(mounted.config.dataDir, "recovery", run.id)}`,
    );
    expect(posts(o.h, "/resume").map((p) => p.path)).toEqual([
      `/api/workflows/runs/${run.id}/resume`,
    ]);
    expect(o.h.app.queue.item(id)).toMatchObject({ state: "active", currentRunId: run.id });
    expect(audited(o.h, "archon.resume")[0]).toMatchObject({
      actor: "local-operator",
      target: run.id,
      outcome: "ok",
    });
    expectInOrder(traceOf(await o.trace(id)), [
      `run ${run.id} failed`,
      `completion report: failed`,
      `resume ${run.id}: done`,
    ]);
  });
});

describe("timeboxed", () => {
  test("a one-hour time box launches, then expires: disabled, audited, nothing launched", async () => {
    const o = await operations();
    const first = await o.request("First time-boxed task");
    expect(await o.ok("/actions/mode", { mode: "timeboxed", hours: "1", confirm: "true" })).toBe(
      "mode set to timeboxed",
    );
    expect(await o.tick()).toContain(`launched ${first}`);
    const second = await o.request("Second time-boxed task");

    o.h.advance(61 * 60_000);
    expect(await o.tick()).toContain("time box expired; autonomy disabled");
    expect(readState(o.h.app.db).mode).toBe("disabled");
    expect(audited(o.h, "mode.expired")).toHaveLength(1);
    expect(launchesOf(o.h, second)).toEqual([]);
    expect(posts(o.h, "/run")).toHaveLength(1);
    expect(await o.operatorPage()).toContain("Autonomy disabled");
    const trace = await o.trace(second);
    expect(trace).toContain('<li class="waiting">autonomy disabled</li>');
    expect(trace).not.toContain("Nothing holds it");
  });
});

describe("hours", () => {
  test("inside Monday 09–17 it launches; at 18:00 it does not, and the Operator view says why", async () => {
    const o = await operations({
      orchestrator: { operatingHours: [{ days: [1], start: "09:00", end: "17:00" }] },
    });
    // The harness clock starts on Monday 2026-06-01 at 10:00 UTC.
    const first = await o.request("Inside operating hours");
    expect(flash(await o.send("/actions/mode", { mode: "hours" }))).toBe(
      "operating-hours mode must be confirmed explicitly",
    );
    await o.ok("/actions/mode", { mode: "hours", confirm: "true" });
    expect(await o.tick()).toContain(`launched ${first}`);

    const second = await o.request("Outside operating hours");
    o.h.advance(8 * 3_600_000);
    expect(await o.tick()).toContain("outside operating hours");
    expect(launchesOf(o.h, second)).toEqual([]);
    const page = await o.operatorPage();
    expect(page).toContain("Operating hours — paused");
    expect(page).toContain("Paused: outside operating hours (orchestrator.operatingHours, UTC)");
  });
});

describe("continuous", () => {
  test("refused without confirmation; confirmed, it launches on consecutive ticks up to slots and the daily budget", async () => {
    const o = await operations({
      resources: { slots: { heavy: 0, medium: 0, light: 2 } },
      orchestrator: { budgets: { perDayMaxLaunches: 3 } },
    });
    const ids = [
      await o.request("Continuous A"),
      await o.request("Continuous B"),
      await o.request("Continuous C"),
      await o.request("Continuous D"),
    ];
    const [a, b, c, d] = ids as [string, string, string, string];
    expect(flash(await o.send("/actions/mode", { mode: "continuous" }))).toBe(
      "continuous mode must be confirmed explicitly",
    );
    expect(readState(o.h.app.db).mode).toBe("disabled");
    expect(audited(o.h, "mode.set")).toEqual([]);

    await o.ok("/actions/mode", { mode: "continuous", confirm: "true" });
    expect(audited(o.h, "mode.set")[0]).toMatchObject({
      actor: "local-operator",
      target: "continuous",
    });
    expect(await o.tick()).toContain(`launched ${a}`);
    o.h.advance(30_000);
    expect(await o.tick()).toContain(`launched ${b}`);
    o.h.advance(30_000);
    expect(await o.tick()).not.toContain("launched");
    expect(await o.trace(c)).toContain("light slots full (2/2)");

    await o.h.archon.app.request(`/__mock/runs/${runOf(o.h, a).id}/finish`, { method: "POST" });
    o.h.advance(30_000);
    expect(await o.tick()).toContain(`launched ${c}`);
    await o.h.archon.app.request(`/__mock/runs/${runOf(o.h, b).id}/finish`, { method: "POST" });
    o.h.advance(30_000);
    expect(await o.tick()).not.toContain("launched");
    expect(await o.trace(d)).toContain("daily launch budget used (3/3)");
    expect(posts(o.h, "/run")).toHaveLength(3);
  });
});

describe("emergency stop", () => {
  const guarded = {
    actions: { enforceDraft: true },
    orchestrator: { budgets: { perDayMaxLaunches: 10 } },
  };

  test("no launch, no finish answer and no guard write; Approve goes through; Cancel launched runs cancels only Mission Control's; clear resumes", async () => {
    const o = await operations(guarded, true);
    const draft = await o.request("Reaches the Draft gate");
    await o.ok("/actions/queue", { type: "setScope", itemId: draft, branch: "archon/e2e-stop" });
    const plan = await o.request("Waits for plan approval");
    await o.ok("/actions/mode", { mode: "continuous", confirm: "true" });
    await o.tick();
    o.h.advance(30_000);
    await o.tick();
    const draftRun = runOf(o.h, draft);
    const planRun = runOf(o.h, plan);
    draftRun.status = "paused";
    draftRun.gate = {
      message: "Take the pull request out of Draft?",
      options: ["ready", "finish"],
    };
    planRun.status = "paused";
    planRun.gate = { message: "Approve the plan?", options: ["approve"] };
    const [template] = syntheticRuns(o.h.now());
    if (!template) throw new Error("fixture missing");
    o.h.archon.runs.push({
      ...template,
      id: "run-outside-e2e",
      codebase_id: "cb-demo-docs",
      status: "running",
      user_message: "started in Archon's UI",
    });
    o.h.github.pulls.get(REPO)?.push({
      number: 90,
      node_id: "PR_e2e_stop_90",
      title: "Synthetic e2e stop",
      html_url: `https://github.com/${REPO}/pull/90`,
      draft: false,
      state: "open",
      body: "Synthetic PR body.",
      updated_at: new Date(o.h.now()).toISOString(),
      head: { ref: "archon/e2e-stop", sha: "9".repeat(40), repo: { full_name: REPO } },
      base: { ref: "main" },
      user: { login: "demo-bot" },
    });

    expect(await o.ok("/actions/emergency-stop", { stop: "true", reason: "e2e drill" })).toBe(
      "emergency stop engaged",
    );
    expect(audited(o.h, "emergency-stop.engage")[0]).toMatchObject({ actor: "local-operator" });
    const held = await o.request("Held by the stop");
    o.h.advance(30_000);
    await o.tick();
    expect(launchesOf(o.h, held)).toEqual([]);
    expect(posts(o.h, "/answer")).toEqual([]);
    const gate = listDecisions(o.h.app.db, { status: "open" }).find(
      (d) => d.category === "gate" && d.runId === draftRun.id,
    );
    expect(gate?.evidence).toContainEqual({
      label: 'Automatic "finish"',
      detail:
        "sent only while autonomy is active and the emergency stop is clear; answer it yourself meanwhile",
    });
    const guard = o.h.app.guard;
    if (!guard) throw new Error("no Draft guard");
    expect((await guard.runOnce()).status).toBe("paused: emergency stop");
    expect(o.h.github.writes).toEqual([]);
    expect(await o.trace(held)).toContain("emergency stop: e2e drill");
    expect(await o.operatorPage()).toContain("EMERGENCY STOP — e2e drill");

    expect(await o.ok("/actions/orchestrator", { type: "approve", runId: planRun.id })).toBe(
      `approve sent for run ${planRun.id}`,
    );
    expect(posts(o.h, "/approve").map((p) => p.path)).toEqual([
      `/api/workflows/runs/${planRun.id}/approve`,
    ]);

    expect(flash(await o.send("/actions/orchestrator", { type: "cancelLaunchedRuns" }))).toContain(
      "must be confirmed",
    );
    await o.ok("/actions/orchestrator", { type: "cancelLaunchedRuns", confirm: "true" });
    expect(
      posts(o.h, "/cancel")
        .map((p) => p.path)
        .sort(),
    ).toEqual([draftRun.id, planRun.id].map((r) => `/api/workflows/runs/${r}/cancel`).sort());
    expect(o.h.archon.runs.find((r) => r.id === "run-outside-e2e")?.status).toBe("running");
    expect(o.h.app.queue.item(draft).paused).toBe(true);
    expect(o.h.app.queue.item(plan).paused).toBe(true);
    expect(await o.trace(plan)).toContain(`cancel-for-pause ${planRun.id}`);

    expect(await o.ok("/actions/emergency-stop", { stop: "false" })).toBe("emergency stop cleared");
    o.h.advance(30_000);
    expect(await o.tick()).toContain(`launched ${held}`);
    expect(posts(o.h, "/run")).toHaveLength(3);
    await guard.runOnce();
    expect(o.h.github.writes.map((w) => w.path)).toContain("/graphql");
  });

  test("a mode disabled while a tick runs stops its launch", async () => {
    const o = await operations();
    const id = await o.request("Launched only while allowed");
    await o.ok("/actions/mode", { mode: "continuous", confirm: "true" });
    // The tick reads GitHub after it has checked autonomy and before it launches.
    const requests = o.h.github.requests;
    const record = requests.push.bind(requests);
    requests.push = (...r) => {
      if (readState(o.h.app.db).mode !== "disabled")
        setMode(o.h.app.db, { mode: "disabled" }, operator, o.h.app.config, o.h.now());
      return record(...r);
    };
    expect(await o.tick()).not.toContain("launched");
    expect(readState(o.h.app.db).mode).toBe("disabled");
    expect(launchesOf(o.h, id)).toEqual([]);
    expect(
      audited(o.h, "archon.conversation").find((e) => e.outcome === "refused")?.detail,
    ).toContain("autonomy disabled");
  });
});

describe("the dispatcher in each mode: a quota reset resumes launches only while autonomy is active", () => {
  const quota = {
    quota: {
      windows: [
        { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
      ],
    },
    orchestrator: { operatingHours: [{ days: [1], start: "09:00", end: "12:00" }] },
  };

  for (const [mode, fields, launchesAfterReset] of [
    ["continuous", { mode: "continuous", confirm: "true" }, true],
    ["hours", { mode: "hours", confirm: "true" }, false],
    ["timeboxed", { mode: "timeboxed", hours: "1", confirm: "true" }, false],
  ] as const) {
    test(`${mode}: ${launchesAfterReset ? "launches after the reset" : "the reset falls outside the mode, so nothing launches"}`, async () => {
      const o = await operations(quota);
      await o.ok("/actions/strategy", { mode: "maximize-included-usage" });
      const id = await o.request(`Waits for the reset (${mode})`);
      const resetAt = new Date(o.h.now() + 2 * 3_600_000).toISOString();
      o.h.archon.usageLimits = [{ runId: "run-limit-e2e", workflow: "synthetic", resetAt }];
      await o.ok("/actions/mode", fields);
      expect(await o.tick()).not.toContain("launched");
      expect(await o.trace(id)).toContain("5-hour window");

      o.h.advance(2 * 3_600_000 + 60_000);
      const after = await o.tick();
      expect(launchesOf(o.h, id)).toHaveLength(launchesAfterReset ? 1 : 0);
      if (launchesAfterReset) expect(after).toContain(`launched ${id}`);
      else expect(await o.trace(id)).not.toContain("5-hour window is exhausted");
    });
  }
});

describe("the trace names what holds an item", () => {
  test("mandate, another launcher and GitHub's rate limit, each with its decision", async () => {
    const o = await operations({
      projects: SYNTHETIC_PROJECTS.map((p) =>
        p.codebaseId === "cb-demo-docs" ? { ...p, mandate: { restrictedKeywords: ["ETL"] } } : p,
      ),
      orchestrator: { holdForeignLaunches: true },
    });
    const refused = await o.request("Universal ETL loader");
    const waiting = await o.request("Fix the synthetic changelog");
    await o.ok("/actions/mode", { mode: "continuous", confirm: "true" });
    const [template] = syntheticRuns(o.h.now());
    if (!template) throw new Error("fixture missing");
    o.h.archon.runs.push({
      ...template,
      id: "run-chat-e2e",
      codebase_id: "cb-demo-docs",
      status: "running",
      started_at: new Date(o.h.now()).toISOString(),
      user_message: "started by a chat session",
    });
    o.h.github.failures.push({
      path: /\/pulls$/,
      status: 403,
      body: { message: "You have exceeded a secondary rate limit. Please wait a few minutes." },
    });
    await o.tick();
    expect(posts(o.h, "/run")).toEqual([]);

    const refusedTrace = await o.trace(refused);
    expect(refusedTrace).toContain("mandate (refused)");
    expect(refusedTrace).toContain("is outside demo-docs&#39;s mandate and is never launched");
    const trace = await o.trace(waiting);
    expect(trace).toContain("another launcher (");
    expect(trace).toContain("GitHub API budget: rate-limit hold until");
    expect(trace).toContain("Open decisions about the whole project");
    expect(trace).toContain("Run run-chat-e2e");
  });

  test("an item in no realm the user sees, or none at all, is not found", async () => {
    const o = await operations();
    expect((await o.b.get("/items/wi-missing")).status).toBe(404);
  });
});

describe("prioritisation", () => {
  test("time paused or deferred does not age an item; imported items age from their unpause", async () => {
    const o = await operations({ resources: { agingPerHour: 1, agingMax: 50 } });
    const id = await o.request("Aging synthetic task");
    const aging = () =>
      o.h.app.orchestrator.view().entries.find((e) => e.item.id === id)?.priority.aging;
    o.h.advance(2 * 3_600_000);
    expect(aging()).toBeCloseTo(2, 1);

    await o.ok("/actions/queue", { type: "pause", itemId: id, paused: "true" });
    o.h.advance(10 * 3_600_000);
    await o.ok("/actions/queue", { type: "pause", itemId: id, paused: "false" });
    expect(aging()).toBeCloseTo(2, 1);

    await o.ok("/actions/queue", {
      type: "pauseProject",
      projectId: "cb-demo-docs",
      paused: "true",
    });
    o.h.advance(5 * 3_600_000);
    await o.ok("/actions/queue", {
      type: "pauseProject",
      projectId: "cb-demo-docs",
      paused: "false",
    });
    expect(aging()).toBeCloseTo(2, 1);

    const until = new Date(o.h.now() + 3 * 3_600_000).toISOString().slice(0, 16);
    await o.ok("/actions/queue", { type: "defer", itemId: id, until });
    o.h.advance(4 * 3_600_000);
    expect(aging()).toBeCloseTo(1, 1);
  });

  test("overlapping item and project pauses hold aging once, whichever ends first", async () => {
    const o = await operations({ resources: { agingPerHour: 1, agingMax: 50 } });
    const id = await o.request("Overlap synthetic task");
    const aging = () =>
      o.h.app.orchestrator.view().entries.find((e) => e.item.id === id)?.priority.aging;
    const pauseItem = (paused: boolean) =>
      o.ok("/actions/queue", { type: "pause", itemId: id, paused: String(paused) });
    const pauseProject = (paused: boolean) =>
      o.ok("/actions/queue", {
        type: "pauseProject",
        projectId: "cb-demo-docs",
        paused: String(paused),
      });
    o.h.advance(2 * 3_600_000);

    await pauseItem(true);
    o.h.advance(3_600_000);
    await pauseProject(true);
    o.h.advance(3_600_000);
    await pauseItem(false);
    o.h.advance(3_600_000);
    await pauseProject(false);
    expect(aging()).toBeCloseTo(2, 1);

    await pauseProject(true);
    o.h.advance(3_600_000);
    await pauseItem(true);
    o.h.advance(3_600_000);
    await pauseProject(false);
    o.h.advance(3_600_000);
    await pauseItem(false);
    expect(aging()).toBeCloseTo(2, 1);

    o.h.advance(3_600_000);
    expect(aging()).toBeCloseTo(3, 1);
  });
});
