// Mission Control as the only, persistent dispatcher (docs/dispatcher.md): every scenario runs
// against the mock Archon and GitHub with the harness clock, and no chat is involved anywhere.
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { syntheticRuns } from "../../mocks/archon-fixtures.ts";
import { createMockGitHub, fetchInto } from "../../mocks/github.ts";
import { ArchonError } from "../../src/archon/client.ts";
import { GitHubClient, type GitHubError } from "../../src/github/client.ts";
import {
  getDecision,
  listDecisions,
  openByKeyPrefix,
  raiseDecision,
} from "../../src/orchestrator/decisions.ts";
import { intents } from "../../src/orchestrator/intents.ts";
import { Orchestrator } from "../../src/orchestrator/orchestrator.ts";
import { listReports } from "../../src/orchestrator/reports.ts";
import { setEmergencyStop, setMode } from "../../src/orchestrator/state.ts";
import { MANDATE_RULE_LABEL } from "../../src/queue/import-legacy.ts";
import { setStrategyMode } from "../../src/scheduler/capacity.ts";
import { type Actor, recentAudit } from "../../src/store/audit.ts";
import { MIGRATIONS } from "../../src/store/migrations.ts";
import { type Harness, harness, SYNTHETIC_PROJECTS } from "../fixtures/harness.ts";
import { mockArchonCheckouts } from "../fixtures/worktree.ts";

const operator: Actor = { name: "ops", kind: "operator" };

/** Only the runs a test creates exist in Archon. */
function dispatcher(config: Record<string, unknown> = {}, writeToken = false): Harness {
  const h = harness({ config, writeToken });
  h.archon.runs.length = 0;
  return h;
}

// The data directory may not live below the system temporary directory.
const DIR = join(import.meta.dir, `../../.amc-tmp/dispatcher-${crypto.randomUUID()}`);
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** A dispatcher whose runs can be given a checkout Mission Control backs up before a resume. */
function withCheckouts(config: Record<string, unknown> = {}) {
  const mounted = mockArchonCheckouts(join(DIR, crypto.randomUUID()));
  return { h: dispatcher({ ...mounted.config, ...config }), checkout: mounted.checkout };
}

function continuous(h: Harness) {
  setMode(h.app.db, { mode: "continuous", confirm: true }, operator, h.app.config, h.now());
}

function createItem(h: Harness, title: string, projectId = "cb-demo-docs", body = "") {
  const id = h.app.queue.apply(
    { type: "create", projectId, title, body, taskClass: "light" },
    operator,
  );
  if (!id) throw new Error("not created");
  // Items created in the same millisecond tie on priority and age, so keep them apart.
  h.advance(1_000);
  return id;
}

function runOf(h: Harness, itemId: string) {
  const runId = h.app.queue.item(itemId).currentRunId;
  const run = h.archon.runs.find((r) => r.id === runId);
  if (!run) throw new Error(`no run for ${itemId}`);
  return run;
}

async function finish(h: Harness, runId: string, failure?: { node: string; error: string }) {
  await h.archon.app.request(`/__mock/runs/${runId}/finish`, {
    method: "POST",
    body: JSON.stringify(failure ? { outcome: "failed", failedNode: failure.node } : {}),
  });
  const node = h.archon.runs.find((r) => r.id === runId)?.nodes.find((n) => n.state === "failed");
  if (failure && node) node.error = failure.error;
}

const runPosts = (h: Harness) => h.archonPosts().filter((p) => p.path.endsWith("/run"));
const open = (h: Harness, prefix: string) => {
  const ids = new Set(openByKeyPrefix(h.app.db, prefix).map((d) => d.id));
  return listDecisions(h.app.db, { status: "open" }).filter((d) => ids.has(d.id));
};

/** One light slot, so the next item starts only once the running one completes. */
const oneSlot = { resources: { slots: { heavy: 0, medium: 0, light: 1 } } };

describe("restart mid-run", () => {
  test("running and paused runs are re-adopted; the completion is reported and the next item starts", async () => {
    const h = dispatcher(oneSlot);
    const first = createItem(h, "First synthetic task");
    const second = createItem(h, "Second synthetic task");
    continuous(h);
    expect((await h.app.orchestrator.tick()).launched).toBe(first);
    const run = runOf(h, first);
    run.status = "paused";
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    expect(open(h, "gate:")).toHaveLength(1);

    const restarted = harness({ config: oneSlot, restartOf: h });
    h.advance(60_000);
    expect((await restarted.app.orchestrator.tick()).launched).toBeNull();
    expect(runPosts(h)).toHaveLength(1);
    expect(restarted.app.queue.item(first)).toMatchObject({
      state: "active",
      currentRunId: run.id,
    });
    expect(open(restarted, "gate:")).toHaveLength(1);

    run.status = "running";
    h.advance(60_000);
    expect((await restarted.app.orchestrator.tick()).launched).toBeNull();
    await finish(h, run.id);
    h.advance(60_000);
    expect((await restarted.app.orchestrator.tick()).launched).toBe(second);
    expect(restarted.app.queue.item(first).state).toBe("done");
    expect(listReports(h.app.db).map((r) => [r.itemId, r.outcome])).toEqual([[first, "succeeded"]]);
    expect(open(restarted, "gate:")).toHaveLength(0);
    expect(runPosts(h)).toHaveLength(2);
  });
});

describe("quota reset", () => {
  const quota = {
    quota: {
      windows: [
        { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
      ],
    },
  };
  const at = (h: Harness, minutes: number) => new Date(h.now() + minutes * 60_000).toISOString();

  test("a held item starts on its own after the reset, with no operator", async () => {
    const h = dispatcher(quota);
    setStrategyMode(h.app.db, "maximize-included-usage", operator, h.now());
    const id = createItem(h, "Waits for the reset");
    h.archon.usageLimits = [{ runId: "run-limit-a", workflow: "synthetic", resetAt: at(h, 60) }];
    continuous(h);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    expect(open(h, "capacity-exhausted:")[0]?.title).toBe(
      `5-hour window is exhausted; new work waits until ${at(h, 60)}`,
    );

    h.advance(61 * 60_000);
    expect((await h.app.orchestrator.tick()).launched).toBe(id);
    expect(open(h, "capacity-exhausted:")).toHaveLength(0);
  });

  test("a hold without a reset time raises a decision and never guesses one", async () => {
    const h = dispatcher(quota);
    setStrategyMode(h.app.db, "maximize-included-usage", operator, h.now());
    createItem(h, "Waits for an unknown reset");
    h.archon.usageLimits = [{ runId: "run-limit-b", workflow: "synthetic" }];
    continuous(h);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    const [held] = open(h, "capacity-exhausted:");
    expect(held?.title).toBe("5-hour window is exhausted; new work waits for its reset");
    const why = held?.why ?? "";
    const migration8 = MIGRATIONS.find((m) => m.version === 8)?.sql;
    expect(migration8, "migration 8 writes today's text").toContain(
      why.slice(0, why.indexOf(" Running work")),
    );
    expect(migration8).toContain(`evidence = '${JSON.stringify(held?.evidence)}'`);

    for (const hours of [5, 24, 72]) {
      h.advance(hours * 3_600_000);
      expect((await h.app.orchestrator.tick()).launched).toBeNull();
    }
    expect(open(h, "capacity-exhausted:").map((d) => d.id)).toEqual([held?.id ?? ""]);
    expect(runPosts(h)).toHaveLength(0);
  });
});

describe("two instances", () => {
  test("only the lease holder dispatches; the other takes over after the lease expires and never relaunches", async () => {
    const h = dispatcher(oneSlot);
    const other = new Orchestrator({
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
    const first = createItem(h, "Launched by the first instance");
    const second = createItem(h, "Launched by the second instance");
    continuous(h);
    expect((await h.app.orchestrator.tick()).launched).toBe(first);
    const blocked = await other.tick();
    expect(blocked).toMatchObject({ lease: false, launched: null });
    expect(blocked.notes).toContain("another instance holds the orchestrator lease");

    h.advance(91_000);
    const takeover = await other.tick();
    expect(takeover).toMatchObject({ lease: true, launched: null });
    expect(runPosts(h)).toHaveLength(1);

    await finish(h, runOf(h, first).id);
    h.advance(30_000);
    expect((await other.tick()).launched).toBe(second);
    expect((await h.app.orchestrator.tick()).lease).toBe(false);
    expect(runPosts(h)).toHaveLength(2);
    expect(listReports(h.app.db)).toHaveLength(1);
  });
});

describe("chat launcher during cutover", () => {
  test("a run a chat session launched holds the project with a visible decision and no duplicate start", async () => {
    const h = dispatcher({ orchestrator: { holdForeignLaunches: true } });
    const [template] = syntheticRuns(h.now());
    if (!template) throw new Error("fixture missing");
    const chatRun = {
      ...template,
      id: "run-chat-session",
      codebase_id: "cb-demo-docs",
      workflow_name: "demo-implement",
      status: "running" as const,
      owner_observation: "reachable" as const,
      started_at: new Date(h.now() - 5 * 60_000).toISOString(),
      completed_at: null,
      user_message: "Implement the synthetic task (launched from a chat session)",
    };
    h.archon.runs.push(chatRun);
    const id = createItem(h, "The same synthetic task");
    continuous(h);
    for (let i = 0; i < 3; i++) {
      expect((await h.app.orchestrator.tick()).launched).toBeNull();
      h.advance(30_000);
    }
    expect(runPosts(h)).toHaveLength(0);
    const held = open(h, "foreign-launcher:");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ projectId: "cb-demo-docs", runId: "run-chat-session" });
    expect(held[0]?.why).toContain("a chat session");

    await finish(h, chatRun.id);
    h.advance(25 * 3_600_000);
    expect((await h.app.orchestrator.tick()).launched).toBe(id);
    expect(open(h, "foreign-launcher:")).toHaveLength(0);
    expect(runPosts(h)).toHaveLength(1);
  });
});

describe("mandate", () => {
  const mandate = {
    restrictedKeywords: ["ETL", "data warehouse", "publish"],
    confirmKeywords: ["analytics"],
  };
  const withMandate = {
    projects: SYNTHETIC_PROJECTS.map((p) =>
      p.codebaseId === "cb-demo-docs" ? { ...p, mandate } : p,
    ),
  };

  test("a work order in the restricted area is refused with a visible decision and never launched", async () => {
    const h = dispatcher(withMandate);
    const refused = createItem(
      h,
      "Universal data-warehouse loader",
      "cb-demo-docs",
      "Build a reusable ETL for standalone marketing",
    );
    const clear = createItem(h, "Fix the synthetic changelog");
    continuous(h);
    expect((await h.app.orchestrator.tick()).launched).toBe(clear);
    expect(h.app.queue.item(refused).state).toBe("queued");
    const [decision] = open(h, "mandate-refused:");
    expect(decision).toMatchObject({
      category: "mandate",
      itemId: refused,
      title: `"Universal data-warehouse loader" is outside demo-docs's mandate and is never launched`,
    });
    expect(decision?.why).toContain('names "ETL", "data warehouse"');
    await expect(
      h.app.orchestrator.operatorAction({ type: "start", itemId: refused }, operator),
    ).rejects.toThrow(/mandate \(refused\)/);

    await h.app.orchestrator.operatorAction(
      { type: "dismissDecision", decisionId: decision?.id ?? "", note: "seen" },
      operator,
    );
    for (let i = 0; i < 3; i++) {
      h.advance(30_000);
      await h.app.orchestrator.tick();
    }
    expect(h.app.queue.item(refused).state).toBe("queued");
    expect(open(h, "mandate-refused:")).toHaveLength(0);
    expect(runPosts(h)).toHaveLength(1);
  });

  test("an ambiguous work order launches only after an operator confirms it", async () => {
    const h = dispatcher(withMandate);
    const id = createItem(h, "Analytics export for the synthetic docs");
    continuous(h);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    const [ask] = open(h, "mandate-confirm:");
    expect(ask?.title).toBe(
      `Confirm that "Analytics export for the synthetic docs" is inside demo-docs's mandate`,
    );
    h.app.queue.apply({ type: "pause", itemId: id, paused: true }, operator);
    h.advance(30_000);
    await h.app.orchestrator.tick();
    expect(open(h, "mandate-confirm:")).toHaveLength(0);
    h.app.queue.apply({ type: "pause", itemId: id, paused: false }, operator);
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    const [again] = open(h, "mandate-confirm:");
    expect(again?.id).not.toBe(ask?.id);

    await h.app.orchestrator.operatorAction(
      { type: "dismissDecision", decisionId: again?.id ?? "", note: "inside the mandate" },
      operator,
    );
    h.advance(30_000);
    expect((await h.app.orchestrator.tick()).launched).toBe(id);
  });

  test("rules imported without keywords to check them by hold every item for confirmation", async () => {
    const h = dispatcher();
    raiseDecision(
      h.app.db,
      {
        kind: "autonomous",
        category: "import",
        projectId: "cb-demo-docs",
        title: "Imported an earlier item paused",
        why: "synthetic import",
        evidence: [{ label: MANDATE_RULE_LABEL, detail: "No publishing" }],
      },
      h.now(),
    );
    createItem(h, "Fix the synthetic changelog");
    const elsewhere = createItem(h, "Fix the synthetic API", "cb-demo-api");
    continuous(h);
    expect((await h.app.orchestrator.tick()).launched).toBe(elsewhere);
    const [ask] = open(h, "mandate-confirm:");
    expect(ask?.why).toContain("no projects[].mandate.restrictedKeywords");
    expect(ask?.evidence).toEqual([{ label: MANDATE_RULE_LABEL, detail: "No publishing" }]);
  });
});

describe("attention gates", () => {
  const draftGate = {
    message: "Take the pull request out of Draft?",
    options: ["ready", "finish"],
  };

  async function pausedAtGate(
    h: Harness,
    gate: { message: string; options?: string[]; legacy?: boolean },
  ) {
    const id = createItem(h, `Gate task ${h.archon.runs.length}`);
    await h.app.orchestrator.tick();
    await h.app.orchestrator.operatorAction({ type: "start", itemId: id }, operator);
    const run = runOf(h, id);
    run.status = "paused";
    run.gate = gate;
    return run;
  }
  const answers = (h: Harness) =>
    h.archonPosts().filter((p) => /\/(answer|approve|reject)$/.test(p.path));

  test('the Draft gate is answered "finish" only; every other gate stays with the operator', async () => {
    const h = dispatcher();
    const draft = await pausedAtGate(h, draftGate);
    const plan = await pausedAtGate(h, { message: "Approve the plan?", options: ["approve"] });
    continuous(h);
    await h.app.orchestrator.tick();
    expect(answers(h)).toEqual([
      {
        method: "POST",
        path: `/api/workflows/runs/${draft.id}/answer`,
        body: { occurrence: `${draft.id}:1`, choose: ["finish"] },
      },
    ]);
    const answered = listDecisions(h.app.db).find((d) => d.title.startsWith('Answered "finish"'));
    expect(answered).toMatchObject({ kind: "autonomous", runId: draft.id });
    const gates = open(h, "gate:");
    expect(gates.map((d) => d.runId)).toEqual([plan.id]);
    expect(gates[0]?.evidence).toContainEqual({ label: "Options", detail: "approve" });

    h.advance(30_000);
    await h.app.orchestrator.tick();
    expect(answers(h)).toHaveLength(1);
  });

  test.each([
    [["finish", "ready", "rerun"]],
    [["ready", "finish", "rerun"]],
    [["rerun", "ready", "finish"]],
  ])('the Draft gate offering %p is answered exactly "finish"', async (options) => {
    const h = dispatcher();
    const run = await pausedAtGate(h, { ...draftGate, options });
    continuous(h);
    await h.app.orchestrator.tick();
    expect(answers(h)).toEqual([
      {
        method: "POST",
        path: `/api/workflows/runs/${run.id}/answer`,
        body: { occurrence: `${run.id}:1`, choose: ["finish"] },
      },
    ]);
  });

  test('a gate without "finish" is never answered, not even with "ready" or "rerun"', async () => {
    const h = dispatcher();
    await pausedAtGate(h, { ...draftGate, options: ["ready", "rerun"] });
    continuous(h);
    await h.app.orchestrator.tick();
    expect(answers(h)).toEqual([]);
    const [gate] = open(h, "gate:");
    expect(gate?.evidence).toContainEqual({ label: "Options", detail: "ready, rerun" });
  });

  test('a Draft gate in the earlier string shape is still answered "finish"', async () => {
    const h = dispatcher();
    const run = await pausedAtGate(h, { ...draftGate, legacy: true });
    continuous(h);
    await h.app.orchestrator.tick();
    expect(answers(h).map((p) => p.body)).toEqual([
      { occurrence: `${run.id}:1`, choose: ["finish"] },
    ]);
  });

  test("an operator answers a select gate with one of its option ids, a message gate with text", async () => {
    const h = dispatcher();
    const select = await pausedAtGate(h, { ...draftGate, options: ["finish", "ready", "rerun"] });
    const question = await pausedAtGate(h, { message: "Which synthetic path?" });
    await h.app.orchestrator.tick();
    const answer = (runId: string, rest: { choose?: string; text?: string }) =>
      h.app.orchestrator.operatorAction(
        { type: "answer", runId, occurrence: `${runId}:1`, ...rest },
        operator,
      );

    await expect(answer(select.id, { choose: "merge" })).rejects.toThrow(
      '"merge" is not one of this gate\'s options: finish, ready, rerun',
    );
    await expect(answer(select.id, { text: "synthetic note" })).rejects.toThrow(
      "choose one of this gate's options: finish, ready, rerun",
    );
    await expect(answer(question.id, { choose: "finish" })).rejects.toThrow(
      "Archon lists no options for this gate",
    );
    await expect(
      h.app.orchestrator.operatorAction(
        { type: "answer", runId: select.id, occurrence: `${select.id}:2`, choose: "finish" },
        operator,
      ),
    ).rejects.toThrow(
      `run ${select.id} no longer waits at occurrence ${select.id}:2, or its options could not be read`,
    );
    expect(answers(h)).toEqual([]);

    await answer(select.id, { choose: "ready", text: "synthetic note" });
    await answer(question.id, { text: "the synthetic one" });
    expect(answers(h).map((p) => p.body)).toEqual([
      { occurrence: `${select.id}:1`, choose: ["ready"], text: "synthetic note" },
      { occurrence: `${question.id}:1`, text: "the synthetic one" },
    ]);
  });

  test("with autonomy off, under the emergency stop or on a run Mission Control did not launch, nothing is answered", async () => {
    const h = dispatcher();
    const run = await pausedAtGate(h, draftGate);
    await h.app.orchestrator.tick();
    const [gate] = open(h, "gate:");
    expect(gate?.evidence).toContainEqual({ label: "Options", detail: "ready, finish" });
    expect(gate?.evidence).toContainEqual({
      label: 'Automatic "finish"',
      detail:
        "sent only while autonomy is active and the emergency stop is clear; answer it yourself meanwhile",
    });

    continuous(h);
    setEmergencyStop(h.app.db, true, "drill", operator, h.now());
    await h.app.orchestrator.tick();
    expect(answers(h)).toHaveLength(0);

    setEmergencyStop(h.app.db, false, null, operator, h.now());
    const [template] = syntheticRuns(h.now());
    if (!template) throw new Error("fixture missing");
    h.archon.runs.push({
      ...template,
      id: "run-outside",
      codebase_id: "cb-demo-api",
      status: "paused",
      user_message: "launched elsewhere",
      gate: draftGate,
    });
    await h.app.orchestrator.tick();
    expect(answers(h).map((p) => p.path)).toEqual([`/api/workflows/runs/${run.id}/answer`]);
    expect(open(h, "gate:").map((d) => d.runId)).toEqual(["run-outside"]);
  });

  test("a Draft gate Archon keeps listing after an accepted finish goes to the operator, unanswered, even when it waited for one before", async () => {
    const h = dispatcher();
    const run = await pausedAtGate(h, draftGate);
    const listed = await h.app.archon.attention();
    const attention = h.app.archon.attention.bind(h.app.archon);
    h.app.archon.attention = () => Promise.resolve(listed);
    await h.app.orchestrator.tick();
    const [waiting] = open(h, "gate:");
    expect(waiting?.runId).toBe(run.id);

    continuous(h);
    await h.app.orchestrator.tick();
    expect(answers(h)).toHaveLength(1);
    expect(getDecision(h.app.db, waiting?.id ?? "")?.resolution).toBe(
      'Mission Control answered "finish"',
    );
    h.advance(60_000);
    await h.app.orchestrator.tick();
    expect(open(h, "gate")).toEqual([]);

    h.advance(5 * 60_000);
    await h.app.orchestrator.tick();
    expect(answers(h)).toHaveLength(1);
    const [stuck] = open(h, "gate-stuck:");
    expect(stuck).toMatchObject({ kind: "operator", runId: run.id });
    expect(stuck?.evidence.find((e) => e.label === 'Automatic "finish"')?.detail).toContain(
      'Archon accepted "finish" at',
    );

    h.app.archon.attention = attention;
    await h.app.orchestrator.tick();
    expect(open(h, "gate")).toEqual([]);
    expect(getDecision(h.app.db, stuck?.id ?? "")?.resolution).toBe("no longer waiting in Archon");
    expect(answers(h)).toHaveLength(1);
  });

  test("an emergency stop engaged during the tick stops the answer", async () => {
    const h = dispatcher();
    await pausedAtGate(h, draftGate);
    continuous(h);
    // The tick reads GitHub after it has checked autonomy and before it reaches the gates.
    const requests = h.github.requests;
    const record = requests.push.bind(requests);
    requests.push = (...r) => {
      setEmergencyStop(h.app.db, true, "drill", operator, h.now());
      return record(...r);
    };
    await h.app.orchestrator.tick();
    expect(requests.length).toBeGreaterThan(0);
    expect(answers(h)).toHaveLength(0);
    expect(open(h, "gate:")).toHaveLength(1);
  });
});

describe("GitHub rate limit", () => {
  const secondary = {
    path: /\/pulls$/,
    status: 403,
    body: { message: "You have exceeded a secondary rate limit. Please wait a few minutes." },
  };

  function sharedClient() {
    const clock = { now: Date.parse("2026-06-01T10:00:00.000Z") };
    const mock = createMockGitHub(() => clock.now);
    const client = new GitHubClient({
      apiUrl: "https://api.github.com",
      readToken: "synthetic-read",
      writeToken: "synthetic-write",
      fetch: fetchInto(mock.app),
      clock: () => clock.now,
    });
    return { clock, mock, client };
  }

  test("a secondary limit holds every request of the shared client, then it sends again", async () => {
    const { clock, mock, client } = sharedClient();
    mock.failures.push(secondary);
    const limited = (await client.openPulls("demo-org/demo-api").catch((e) => e)) as GitHubError;
    expect(limited.rateLimited).toBe(true);
    expect(client.rateLimitHold()).toBe("2026-06-01T10:01:00.000Z");

    mock.failures.length = 0;
    const sent = mock.requests.length;
    const held = await client.openIssues("demo-org/demo-api").catch((e) => e as GitHubError);
    expect(held).toMatchObject({ held: true, rateLimited: true });
    await expect(client.commentOnIssue("demo-org/demo-api", 40, "status")).rejects.toThrow(
      /rate-limit hold/,
    );
    expect(mock.requests.length).toBe(sent);
    expect(mock.writes).toEqual([]);

    clock.now += 61_000;
    expect(await client.openIssues("demo-org/demo-api")).toHaveLength(3);
    expect(client.rateLimitHold()).toBeNull();
  });

  test("the hold lasts as long as GitHub names, else doubles to 15 min until a request succeeds", async () => {
    const { clock, mock, client } = sharedClient();
    const limitedFor = async (failure: (typeof mock.failures)[number]) => {
      mock.failures.splice(0, mock.failures.length, failure);
      const start = clock.now;
      await client.openPulls("demo-org/demo-api").catch((e) => e);
      const hold = client.rateLimitHold();
      if (!hold) throw new Error("no hold");
      clock.now = Date.parse(hold);
      return (clock.now - start) / 1000;
    };

    expect(await limitedFor({ ...secondary, status: 429, headers: { "retry-after": "120" } })).toBe(
      120,
    );
    mock.rateLimit.remaining = 0;
    mock.rateLimit.reset = clock.now / 1000 + 1_800;
    expect(await limitedFor({ path: /\/pulls$/, status: 403 })).toBe(1_800);
    mock.rateLimit.remaining = 4_000;

    mock.failures.length = 0;
    await client.openPulls("demo-org/demo-api");
    const backoff: number[] = [];
    for (let i = 0; i < 6; i++) backoff.push(await limitedFor(secondary));
    expect(backoff).toEqual([60, 120, 240, 480, 900, 900]);
    mock.failures.length = 0;
    await client.openPulls("demo-org/demo-api");
    expect(await limitedFor(secondary)).toBe(60);
  });

  test("the hold is visible, launches wait, and they resume on their own once it ends", async () => {
    const h = dispatcher();
    const id = createItem(h, "Waits for GitHub");
    continuous(h);
    h.github.failures.push(secondary);
    const until = new Date(h.now() + 60_000).toISOString();
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    const [hold] = open(h, "github-rate-limit:");
    expect(hold?.title).toBe(
      `GitHub rate limit: Mission Control sends no GitHub request until ${until}`,
    );
    const entry = h.app.orchestrator.view().entries.find((e) => e.item.id === id);
    expect(entry?.admission?.reasons.map((r) => r.text)).toContain(
      `GitHub API budget: rate-limit hold until ${until}`,
    );
    expect(h.app.queue.item(id).state).toBe("queued");

    h.github.failures.length = 0;
    h.advance(61_000);
    expect((await h.app.orchestrator.tick()).launched).toBe(id);
    expect(open(h, "github-rate-limit:")).toHaveLength(0);
  });

  test("admission counts the remaining core budget against github.apiReserve", async () => {
    const h = dispatcher();
    const id = createItem(h, "Waits for budget");
    continuous(h);
    h.github.rateLimit.remaining = 120;
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    const entry = h.app.orchestrator.view().entries.find((e) => e.item.id === id);
    expect(entry?.admission?.reasons.map((r) => r.text).join()).toContain(
      "GitHub API budget low: 120 of 5000 core requests left",
    );
    h.github.rateLimit.remaining = 4000;
    h.advance(30_000);
    expect((await h.app.orchestrator.tick()).launched).toBe(id);
  });

  test("a limit no higher than github.apiReserve, as without a read token, does not hold launches", async () => {
    const h = dispatcher();
    const id = createItem(h, "Reads GitHub without a token");
    continuous(h);
    h.github.rateLimit.limit = 60;
    h.github.rateLimit.remaining = 12;
    expect((await h.app.orchestrator.tick()).launched).toBe(id);
  });

  test("a run that fails on the rate limit is resumed after a backoff, never a failed item", async () => {
    const { h, checkout } = withCheckouts();
    const id = createItem(h, "Publishes into a rate limit");
    continuous(h);
    await h.app.orchestrator.tick();
    const run = runOf(h, id);
    checkout(run.working_path);
    await finish(h, run.id, {
      node: "review__publish",
      error: "gh: HTTP 403: API rate limit exceeded for user",
    });
    const failedAt = run.completed_at;
    const resumes = () => h.archonPosts().filter((p) => p.path.endsWith("/resume"));

    h.advance(10_000);
    await h.app.orchestrator.tick();
    expect(h.app.queue.item(id)).toMatchObject({ state: "active", currentRunId: run.id });
    expect(resumes()).toHaveLength(0);
    expect(listDecisions(h.app.db).filter((d) => d.category === "failure")).toHaveLength(0);
    expect(listReports(h.app.db)).toHaveLength(0);
    const [held] = open(h, "github-rate-limit-run:");
    expect(held?.title).toBe(
      `Run ${run.id} of "Publishes into a rate limit" stopped at GitHub's rate limit; it is resumed, not failed`,
    );

    h.advance(60_000);
    await h.app.orchestrator.tick();
    expect(resumes()).toHaveLength(1);
    expect(
      intents(h.app.db, { runId: run.id }).find((i) => i.kind === "resume")?.params,
    ).toMatchObject({
      reason: "GitHub rate limit",
      attempt: 1,
      idempotencyKey: `resume:${run.id}:${failedAt}`,
      backup: expect.stringContaining(`recovery/${run.id}/`),
      manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    h.advance(30_000);
    await h.app.orchestrator.tick();
    expect(open(h, "github-rate-limit-run:")).toHaveLength(0);
    await finish(h, run.id);
    h.advance(30_000);
    await h.app.orchestrator.tick();
    expect(h.app.queue.item(id).state).toBe("done");
    expect(listReports(h.app.db).map((r) => r.outcome)).toEqual(["succeeded"]);
  });

  test("rate-limit resumes use the failure policy's automatic resumes and stop at the cost budget", async () => {
    const limited = {
      node: "review__publish",
      error: "gh: HTTP 403: API rate limit exceeded for user",
    };
    // The mock run costs 0.5 USD; the default policy allows one automatic resume.
    for (const budget of [undefined, 0.4]) {
      const { h, checkout } = withCheckouts({
        orchestrator: { budgets: { perItemMaxCostUsd: budget } },
      });
      const id = createItem(h, "Keeps meeting the limit");
      continuous(h);
      await h.app.orchestrator.tick();
      const run = runOf(h, id);
      checkout(run.working_path);
      const resumes = () => h.archonPosts().filter((p) => p.path.endsWith("/resume"));
      await finish(h, run.id, limited);
      h.advance(70_000);
      await h.app.orchestrator.tick();
      if (budget === undefined) {
        expect(resumes()).toHaveLength(1);
        expect(h.app.queue.item(id).autoResumes).toBe(1);
        await finish(h, run.id, limited);
        h.advance(70 * 60_000);
        await h.app.orchestrator.tick();
      }
      expect(resumes()).toHaveLength(budget === undefined ? 1 : 0);
      expect(h.app.queue.item(id).state).toBe("needs_decision");
      expect(open(h, "failure:")).toHaveLength(1);
      expect(open(h, "github-rate-limit-run:")).toHaveLength(0);
    }
  });

  test("a rate-limit resume Archon refuses counts against the automatic resumes", async () => {
    const { h, checkout } = withCheckouts({
      orchestrator: { failurePolicy: { maxAutoResumes: 2 } },
    });
    const id = createItem(h, "Cannot be resumed");
    continuous(h);
    await h.app.orchestrator.tick();
    const run = runOf(h, id);
    checkout(run.working_path);
    await finish(h, run.id, {
      node: "review__publish",
      error: "gh: HTTP 403: API rate limit exceeded for user",
    });
    h.app.archon.resume = () =>
      Promise.reject(new ArchonError("run is not resumable", 400, `/runs/${run.id}/resume`));

    h.advance(70_000);
    await h.app.orchestrator.tick();
    h.advance(3 * 60_000);
    await h.app.orchestrator.tick();
    const attempts = intents(h.app.db, { runId: run.id }).filter((i) => i.kind === "resume");
    expect(attempts.map((i) => i.outcome)).toEqual(["failed", "failed"]);
    h.advance(10_000);
    await h.app.orchestrator.tick();
    expect(h.app.queue.item(id)).toMatchObject({ state: "needs_decision", autoResumes: 0 });
    expect(open(h, "failure:")).toHaveLength(1);
    expect(open(h, "github-rate-limit-run:")).toHaveLength(0);

    h.advance(70 * 60_000);
    await h.app.orchestrator.tick();
    expect(intents(h.app.db, { runId: run.id }).filter((i) => i.kind === "resume")).toHaveLength(2);
  });
  test("a rate-limited run that cannot be backed up is not resumed; its failure goes to an operator", async () => {
    const h = dispatcher();
    const id = createItem(h, "Has no readable checkout");
    continuous(h);
    await h.app.orchestrator.tick();
    const run = runOf(h, id);
    await finish(h, run.id, {
      node: "review__publish",
      error: "gh: HTTP 403: API rate limit exceeded for user",
    });
    h.advance(70_000);
    await h.app.orchestrator.tick();
    expect(h.archonPosts().filter((p) => p.path.endsWith("/resume"))).toHaveLength(0);
    expect(h.app.queue.item(id).state).toBe("needs_decision");
    expect(open(h, "github-rate-limit-run:")).toHaveLength(0);
    const [failure] = open(h, "failure:");
    expect(failure?.evidence.find((e) => e.label === "automatic resume refused")?.detail).toMatch(
      /^no backup possible: .*Mission Control resumes a run only after a complete backup$/,
    );
  });
});

describe("failure decisions", () => {
  test("a resumed run that fails again raises a new failure decision after the first was resolved", async () => {
    const { h, checkout } = withCheckouts();
    const id = createItem(h, "Fails twice");
    continuous(h);
    await h.app.orchestrator.tick();
    const run = runOf(h, id);
    checkout(run.working_path);
    await finish(h, run.id, { node: "implement", error: "synthetic failure" });
    await h.app.orchestrator.tick();
    const [first] = open(h, "failure:");
    if (!first) throw new Error("no failure decision");

    await h.app.orchestrator.operatorAction(
      { type: "dismissDecision", decisionId: first.id, note: "resuming" },
      operator,
    );
    await h.app.orchestrator.operatorAction({ type: "resume", runId: run.id }, operator);
    await h.app.orchestrator.tick();
    h.advance(60_000);
    await finish(h, run.id, { node: "implement", error: "synthetic failure" });
    await h.app.orchestrator.tick();

    const reopened = open(h, "failure:");
    expect(reopened).toHaveLength(1);
    expect(reopened[0]?.id).not.toBe(first.id);
    expect(h.app.queue.item(id).state).toBe("needs_decision");
  });
});

describe("publish recovery and status reports", () => {
  test("a push refused for the workflow scope is never resumed; the decision names the recovery steps", async () => {
    const h = dispatcher();
    const id = createItem(h, "Adds a workflow file");
    continuous(h);
    await h.app.orchestrator.tick();
    const run = runOf(h, id);
    await finish(h, run.id, {
      node: "create-pr",
      error:
        "! [remote rejected] HEAD -> feat/x (refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)",
    });
    await h.app.orchestrator.tick();
    expect(h.archonPosts().filter((p) => p.path.endsWith("/resume"))).toHaveLength(0);
    expect(h.app.queue.item(id).state).toBe("needs_decision");
    const [decision] = open(h, "failure:");
    expect(decision?.title).toBe(
      `"Adds a workflow file" could not push: the credential lacks GitHub's workflow scope`,
    );
    expect(decision?.why).toContain(`git -C ${run.working_path} push origin HEAD:<branch>`);
    expect(decision?.why).toContain("private-marker check");
    expect(h.github.writes).toEqual([]);
  });

  const reporting = (statusReports: boolean) => ({
    actions: { statusReports },
    projects: SYNTHETIC_PROJECTS.map((p) =>
      p.codebaseId === "cb-demo-docs" ? { ...p, statusIssue: 40 } : p,
    ),
  });

  test("status reports are off by default and, when enabled, one audited allowlisted comment each", async () => {
    for (const enabled of [false, true]) {
      const h = dispatcher(reporting(enabled), true);
      const id = createItem(h, "Reported task");
      continuous(h);
      await h.app.orchestrator.tick();
      await finish(h, runOf(h, id).id);
      await h.app.orchestrator.tick();
      const comments = h.github.writes.filter((w) => w.path.endsWith("/comments"));
      if (!enabled) {
        expect(comments).toEqual([]);
        continue;
      }
      expect(comments.map((w) => w.path)).toEqual(["/repos/demo-org/demo-docs/issues/40/comments"]);
      const body = String((comments[0]?.body as { body?: string } | undefined)?.body);
      expect(body).toContain(`Mission Control completion report for ${id}: succeeded`);
      expect(body).not.toContain("http");
      expect(recentAudit(h.app.db).find((e) => e.action === "github.status-report")).toMatchObject({
        target: "demo-org/demo-docs#40",
        outcome: "ok",
      });
    }
  });

  test("an enabled status report is refused and audited under read-only, the emergency stop or without a write token", async () => {
    const cases = [
      { reason: "read-only", writeToken: true, stop: false, readOnly: true },
      { reason: "emergency stop engaged", writeToken: true, stop: true, readOnly: false },
      {
        reason: "no GitHub write token configured",
        writeToken: false,
        stop: false,
        readOnly: false,
      },
    ];
    for (const c of cases) {
      const h = dispatcher(reporting(true), c.writeToken);
      const id = createItem(h, "Reported task");
      continuous(h);
      await h.app.orchestrator.tick();
      await finish(h, runOf(h, id).id);
      if (c.stop) setEmergencyStop(h.app.db, true, "drill", operator, h.now());
      h.app.config.access.readOnly = c.readOnly;
      await h.app.orchestrator.tick();
      expect(listReports(h.app.db)).toHaveLength(1);
      expect(h.github.writes).toEqual([]);
      const entry = recentAudit(h.app.db).find((e) => e.action === "github.status-report");
      expect(entry).toMatchObject({ target: "demo-org/demo-docs#40", outcome: "refused" });
      expect(JSON.stringify(entry)).toContain(c.reason);
    }
  });
});
