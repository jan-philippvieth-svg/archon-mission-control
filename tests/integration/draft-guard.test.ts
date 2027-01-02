import { describe, expect, test } from "bun:test";
import { pullSha, type SyntheticPull } from "../../mocks/github.ts";
import { runSchema } from "../../src/archon/types.ts";
import { type PullRequest, WRITE_ALLOWLIST } from "../../src/github/client.ts";
import {
  DraftGuard,
  type GuardState,
  readGuardState,
  repoGuardRows,
} from "../../src/github/guard.ts";
import { listDecisions } from "../../src/orchestrator/decisions.ts";
import { beginIntent, completeIntent } from "../../src/orchestrator/intents.ts";
import { ITEM_MARKER, recordRun } from "../../src/orchestrator/poller.ts";
import { setEmergencyStop } from "../../src/orchestrator/state.ts";
import { type Actor, ORCHESTRATOR, recentAudit } from "../../src/store/audit.ts";
import { MIGRATIONS } from "../../src/store/migrations.ts";
import { putSnapshot } from "../../src/store/snapshots.ts";
import { harness } from "../fixtures/harness.ts";

type H = ReturnType<typeof harness>;
const operator: Actor = { name: "ops", kind: "operator" };
const API = "demo-org/demo-api";
const migration8 = MIGRATIONS.find((m) => m.version === 8)?.sql.replaceAll("''", "'") ?? "";

function guarded(config: Record<string, unknown> = {}, writeToken = true): H {
  return harness({
    writeToken,
    config: { actions: { enforceDraft: true }, ...config },
  });
}

function guardOf(h: H): DraftGuard {
  if (!h.app.guard) throw new Error("no Draft guard");
  return h.app.guard;
}

/** A work item on `branch` that Mission Control launched: positive provenance for that branch. */
function launchedItem(h: H, branch: string, projectId = "cb-demo-api"): string {
  const id = h.app.queue.apply(
    { type: "create", projectId, title: `Synthetic work on ${branch}`, branch },
    operator,
  );
  if (!id) throw new Error("not created");
  const intent = beginIntent(h.app.db, "launch", { itemId: id }, {}, ORCHESTRATOR, h.now());
  completeIntent(h.app.db, intent, "accepted", {}, h.now());
  return id;
}

/** An Archon run recorded in the database whose worktree is named after `branch`. */
function recordedRun(h: H, id: string, branch: string, itemId: string | null) {
  const run = runSchema.parse({
    id,
    workflow_name: "demo-implement",
    conversation_id: null,
    codebase_id: "cb-demo-api",
    status: "running",
    user_message: itemId ? `Synthetic\n\n${ITEM_MARKER} ${itemId}` : "Synthetic",
    started_at: new Date(h.now()).toISOString(),
    completed_at: null,
    last_activity_at: null,
    working_path: `/srv/archon/worktrees/${branch}`,
  });
  recordRun(h.app.db, run, h.now(), itemId ? "autonomous" : undefined);
}

function addPull(
  h: H,
  n: number,
  ref: string,
  opts: { draft?: boolean; body?: string; headRepo?: string; repo?: string } = {},
): SyntheticPull {
  const repo = opts.repo ?? API;
  const pull: SyntheticPull = {
    number: n,
    node_id: `PR_guard_${n}`,
    title: `Synthetic ${ref}`,
    html_url: `https://github.com/${repo}/pull/${n}`,
    draft: opts.draft ?? false,
    state: "open",
    body: opts.body ?? "Synthetic PR body.",
    updated_at: new Date(h.now()).toISOString(),
    head: { ref, sha: pullSha(n), repo: { full_name: opts.headRepo ?? repo } },
    base: { ref: "main" },
    user: { login: "demo-bot" },
  };
  h.github.pulls.get(repo)?.push(pull);
  return pull;
}

const restored = (h: H) =>
  h.github.writes
    .filter((w) => w.path === "/graphql")
    .map((w) => (w.body as { variables: { id: string } }).variables.id);

function expectAllowlisted(h: H) {
  for (const w of h.github.writes)
    expect(
      WRITE_ALLOWLIST.some((r) => r.method === w.method && r.path.test(w.path)),
      `${w.method} ${w.path}`,
    ).toBe(true);
}

const openDraftDecisions = (h: H) =>
  listDecisions(h.app.db, { status: "open" }).filter((d) => d.category === "draft");

/**
 * Holds the guard's first list read until `release`, which may hand it a result of its own;
 * later reads go through.
 */
function hangFirstListRead(github: NonNullable<H["app"]["github"]>) {
  const list = github.openPullsAll.bind(github);
  let release: (result?: PullRequest[]) => void = () => {};
  const gate = new Promise<PullRequest[] | undefined>((resolve) => {
    release = resolve;
  });
  let blocked = true;
  github.openPullsAll = async (repo) => {
    if (blocked) {
      blocked = false;
      const result = await gate;
      return result === undefined ? list(repo) : result;
    }
    return list(repo);
  };
  return { release: (result?: PullRequest[]) => release(result) };
}

describe("independence from the orchestrator tick", () => {
  test("restores a flipped governed PR while Archon is unreachable", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    addPull(h, 50, "fix/header-parsing");
    h.app.archon.health = () => Promise.reject(new Error("synthetic outage"));
    const tick = await h.app.orchestrator.tick();
    expect(tick.notes.join()).toContain("Archon unreachable");
    await guardOf(h).runOnce();
    expect(restored(h)).toEqual(["PR_guard_50"]);
    expectAllowlisted(h);
  });

  test("restores while an earlier tick step throws", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    addPull(h, 50, "fix/header-parsing");
    (h.app.orchestrator as unknown as { syncGates: () => void }).syncGates = () => {
      throw new Error("synthetic step failure");
    };
    const tick = await h.app.orchestrator.tick();
    expect(tick.notes.join()).toContain("synthetic step failure");
    await guardOf(h).runOnce();
    expect(restored(h)).toEqual(["PR_guard_50"]);
    expectAllowlisted(h);
  });

  test("restores while a tick hangs", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    addPull(h, 50, "fix/header-parsing");
    h.app.poller.refreshGitHub = () => new Promise(() => {});
    void h.app.orchestrator.tick();
    await guardOf(h).runOnce();
    expect(restored(h)).toEqual(["PR_guard_50"]);
    expectAllowlisted(h);
  });

  test("a tick alone writes nothing to GitHub", async () => {
    const h = guarded({ actions: { enforceDraft: true, rewriteClosingKeywords: true } });
    launchedItem(h, "archon/task-dark-mode", "cb-demo-web");
    await h.app.orchestrator.tick();
    expect(h.github.writes).toEqual([]);
  });
});

describe("live reads", () => {
  test("ignores a stale snapshot and reads live", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    const pull = addPull(h, 50, "fix/header-parsing", { draft: true });
    const stale = h.now() - 6 * 3_600_000;
    putSnapshot(
      h.app.db,
      `github:${API}:pulls`,
      "test",
      { data: [{ ...pull, draft: false }] },
      stale,
    );
    await guardOf(h).runOnce();
    expect(restored(h)).toEqual([]);

    putSnapshot(
      h.app.db,
      `github:${API}:pulls`,
      "test",
      { data: [{ ...pull, draft: true }] },
      stale,
    );
    pull.draft = false;
    await guardOf(h).runOnce();
    expect(restored(h)).toEqual(["PR_guard_50"]);
    expectAllowlisted(h);
  });

  test("re-reads the PR before writing", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    const pull = addPull(h, 50, "fix/header-parsing");
    const github = h.app.github;
    if (!github) throw new Error("no GitHub client");
    const read = github.pull.bind(github);
    github.pull = (repo, number) => {
      pull.draft = true;
      return read(repo, number);
    };
    const report = await guardOf(h).runOnce();
    expect(report.notes).toContain(`restore-draft ${API}#50 no longer needed`);
    expect(h.github.writes).toEqual([]);
  });

  test("pages past 50 open PRs", async () => {
    const h = guarded();
    for (let n = 100; n < 160; n++) addPull(h, n, `feat/manual-${n}`, { draft: true });
    launchedItem(h, "fix/oldest");
    addPull(h, 200, "fix/oldest");
    await guardOf(h).runOnce();
    expect(restored(h)).toEqual(["PR_guard_200"]);
  });
});

describe("provenance", () => {
  test("a manual PR on a feat/ branch marked ready is left untouched", async () => {
    const h = guarded({ actions: { enforceDraft: true, rewriteClosingKeywords: true } });
    addPull(h, 60, "feat/owner-change", { body: "Fixes #8" });
    await guardOf(h).runOnce();
    expect(h.github.writes.filter((w) => w.path.endsWith("/60"))).toEqual([]);
    expect(restored(h)).not.toContain("PR_guard_60");
    expect(openDraftDecisions(h).some((d) => d.title.includes(`${API}#60`))).toBe(false);
    expect(recentAudit(h.app.db).some((e) => e.target === `${API}#60`)).toBe(false);
  });

  test("automated PRs on fix/ and products/ branches marked ready are restored, with the evidence recorded", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    const productsItem = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-api", title: "Synthetic catalog sync" },
      operator,
    );
    recordedRun(h, "run-mc-products", "products/catalog-sync", productsItem);
    addPull(h, 61, "fix/header-parsing");
    addPull(h, 62, "products/catalog-sync");
    await guardOf(h).runOnce();
    expect(restored(h).sort()).toEqual(["PR_guard_61", "PR_guard_62"]);

    const entry = recentAudit(h.app.db).find(
      (e) => e.action === "github.restore-draft" && e.target === `${API}#62`,
    );
    const detail = JSON.parse(entry?.detail ?? "{}") as {
      provenance: { verdict: string; evidence: string[] };
    };
    expect(detail.provenance.verdict).toBe("governed");
    expect(detail.provenance.evidence.join()).toContain("Archon run run-mc-products");
    const decision = listDecisions(h.app.db, { kind: "autonomous" }).find(
      (d) => d.title === `Restored Draft on ${API}#61`,
    );
    expect(decision?.evidence.some((e) => e.label === "Provenance")).toBe(true);
    expectAllowlisted(h);
  });

  test("an ambiguous PR only escalates, naming its evidence", async () => {
    const h = guarded();
    addPull(h, 63, "archon/task-unrecorded");
    recordedRun(h, "run-external", "build/12-retry", null);
    addPull(h, 64, "build/12-retry");
    launchedItem(h, "fix/from-a-fork");
    addPull(h, 65, "fix/from-a-fork", { headRepo: "someone/demo-api" });
    await guardOf(h).runOnce();
    expect(h.github.writes).toEqual([]);
    const titles = openDraftDecisions(h).map((d) => d.title);
    for (const n of [63, 64, 65]) expect(titles).toContain(`Draft rule on ${API}#${n}`);
    const external = openDraftDecisions(h).find((d) => d.title === `Draft rule on ${API}#64`);
    expect(external?.why).toContain("provenance is ambiguous");
    expect(external?.evidence.map((e) => e.detail).join()).toContain(
      "Archon run run-external (demo-implement), not launched by Mission Control",
    );
  });

  test("a manual PR whose branch only ends a launched run's worktree path is left untouched", async () => {
    const h = guarded();
    const item = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-api", title: "Synthetic login" },
      operator,
    );
    recordedRun(h, "run-mc-login", "feat/login", item);
    addPull(h, 68, "login");
    await guardOf(h).runOnce();
    expect(h.github.writes).toEqual([]);
    expect(openDraftDecisions(h).some((d) => d.title.includes(`${API}#68`))).toBe(false);
  });

  test("configured prefixes are only an extra signal", async () => {
    const h = guarded({ github: { governedBranchPrefix: ["archon/", "build/"] } });
    addPull(h, 66, "build/7-unrecorded");
    launchedItem(h, "build/8-recorded");
    addPull(h, 67, "build/8-recorded");
    await guardOf(h).runOnce();
    expect(restored(h)).toEqual(["PR_guard_67"]);
    expect(openDraftDecisions(h).map((d) => d.title)).toContain(`Draft rule on ${API}#66`);
  });
});

describe("escalation", () => {
  test("a refused Draft restore is escalated to the operator", async () => {
    const h = guarded();
    launchedItem(h, "archon/task-dark-mode", "cb-demo-web");
    const github = h.app.github;
    if (!github) throw new Error("no GitHub client");
    github.convertToDraft = () => Promise.reject(new Error("synthetic 403"));
    const report = await guardOf(h).runOnce();
    expect(report.notes.join()).toContain("restore-draft demo-org/demo-web#17 failed");
    const open = openDraftDecisions(h).filter(
      (d) => d.title === "Could not restore Draft on demo-org/demo-web#17",
    );
    expect(open).toHaveLength(1);
    expect(open[0]?.why).toContain("synthetic 403");
    h.advance(60_000);
    await guardOf(h).runOnce();
    expect(openDraftDecisions(h)).toHaveLength(1);
  });

  test("with a write token a flipped governed PR is restored and documented", async () => {
    const h = guarded({ actions: { enforceDraft: true, rewriteClosingKeywords: true } });
    launchedItem(h, "archon/task-dark-mode", "cb-demo-web");
    await guardOf(h).runOnce();
    expect(h.github.writes.map((w) => w.path)).toEqual([
      "/graphql",
      "/repos/demo-org/demo-web/pulls/17",
    ]);
    expect(h.github.writes.every((w) => w.token === "synthetic-write-token")).toBe(true);
    expect(listDecisions(h.app.db, { kind: "autonomous" }).map((d) => d.title)).toContain(
      "Restored Draft on demo-org/demo-web#17",
    );
    expectAllowlisted(h);
  });

  test("without a write token it escalates and writes nothing", async () => {
    const h = guarded({}, false);
    launchedItem(h, "archon/task-dark-mode", "cb-demo-web");
    const report = await guardOf(h).runOnce();
    expect(report.status).toBe("inactive: no write token");
    expect(h.github.writes).toEqual([]);
    expect(openDraftDecisions(h).map((d) => d.why)).toContain(
      "PR was marked ready for review; restoring Draft needs a write token",
    );
  });
});

describe("a Draft restore GitHub does not confirm", () => {
  const WEB = "demo-org/demo-web";
  const TARGET = `${WEB}#17`;

  /** The seeded governed pull request demo-web#17, marked ready, with the mutation answering `answer`. */
  function refusing(answer: NonNullable<H["github"]["draftMutation"]>) {
    const h = guarded();
    launchedItem(h, "archon/task-dark-mode", "cb-demo-web");
    h.github.draftMutation = answer;
    return h;
  }

  const restoreAudits = (h: H) =>
    recentAudit(h.app.db).filter((e) => e.action === "github.restore-draft" && e.target === TARGET);
  const pull17 = (h: H) => h.github.pulls.get(WEB)?.find((p) => p.number === 17);
  const mutations = (h: H) => h.github.writes.filter((w) => w.path === "/graphql").length;

  function expectFailed(h: H, errorText: string) {
    expect(restoreAudits(h).map((e) => e.outcome)).toEqual(["failed"]);
    expect(restoreAudits(h)[0]?.detail).toContain(errorText);
    expect(listDecisions(h.app.db).map((d) => d.title)).not.toContain(
      `Restored Draft on ${TARGET}`,
    );
    const failed = openDraftDecisions(h).find(
      (d) => d.title === `Could not restore Draft on ${TARGET}`,
    );
    expect(failed?.why).toContain(errorText);
    expect(pull17(h)?.draft).toBe(false);
  }

  const cases: Array<[string, NonNullable<H["github"]["draftMutation"]>, string]> = [
    [
      "GraphQL errors",
      {
        json: {
          errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
          data: { convertPullRequestToDraft: null },
        },
        converts: false,
      },
      "convertPullRequestToDraft refused: FORBIDDEN: Resource not accessible by integration",
    ],
    ["data null", { json: { data: null }, converts: false }, "without the pull request"],
    ["a missing result", { json: { data: {} }, converts: false }, "without the pull request"],
    [
      "a null pull request",
      { json: { data: { convertPullRequestToDraft: { pullRequest: null } } }, converts: false },
      "without the pull request",
    ],
    [
      "isDraft false",
      {
        json: { data: { convertPullRequestToDraft: { pullRequest: { isDraft: false } } } },
        converts: false,
      },
      "answered isDraft false",
    ],
    ["an answer that is not JSON", { raw: "<html>oops</html>", converts: false }, "not JSON"],
  ];
  for (const [name, answer, errorText] of cases)
    test(`${name}: audit failed, no "Restored" decision, the pull request unchanged`, async () => {
      const h = refusing(answer);
      const report = await guardOf(h).runOnce();
      expect(mutations(h)).toBe(1);
      expect(report.notes.join()).toContain(`restore-draft ${TARGET} failed`);
      expectFailed(h, errorText);
    });

  test("GitHub's error text carries no token and is truncated", async () => {
    const h = refusing({
      json: { errors: [{ type: "FORBIDDEN", message: "x".repeat(1000) }], data: null },
      converts: false,
    });
    await guardOf(h).runOnce();
    const why =
      openDraftDecisions(h).find((d) => d.title === `Could not restore Draft on ${TARGET}`)?.why ??
      "";
    const detail = restoreAudits(h)[0]?.detail ?? "";
    for (const text of [why, detail]) {
      expect(text).toContain("FORBIDDEN: xxx");
      expect(text).not.toContain("x".repeat(300));
      for (const secret of ["synthetic-write-token", "synthetic-read-token", "Bearer"])
        expect(text, secret).not.toContain(secret);
    }
  });

  test("a mutation answering isDraft true while a fresh read shows it ready is a failure", async () => {
    const h = refusing({
      json: { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } },
      converts: false,
    });
    await guardOf(h).runOnce();
    expectFailed(h, "a fresh read shows the pull request still ready for review");
  });

  test("only isDraft true confirmed by a fresh read with the read token records ok", async () => {
    const h = refusing({
      json: { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } },
      converts: true,
    });
    await guardOf(h).runOnce();
    expect(restoreAudits(h).map((e) => e.outcome)).toEqual(["ok"]);
    expect(listDecisions(h.app.db).map((d) => d.title)).toContain(`Restored Draft on ${TARGET}`);
    const mutation = h.github.requests.findIndex((r) => r.path === "/graphql");
    expect(
      h.github.requests.slice(mutation + 1).some((r) => r.path === `/repos/${WEB}/pulls/17`),
    ).toBe(true);
    expect(pull17(h)?.draft).toBe(true);
    expect(readGuardState(h.app.db).pullBackoff).toEqual({});
  });

  test("a failed restore backs off per pull request, persisted; success clears it", async () => {
    const h = refusing({
      json: { errors: [{ type: "FORBIDDEN", message: "no" }] },
      converts: false,
    });
    await guardOf(h).runOnce();
    expect(readGuardState(h.app.db).pullBackoff[TARGET]).toMatchObject({
      failures: 1,
      nextAttemptAt: new Date(h.now() + 2 * 60_000).toISOString(),
      head: pullSha(17),
      draft: false,
    });

    h.advance(60_000);
    const inside = await guardOf(h).runOnce();
    expect(mutations(h)).toBe(1);
    expect(inside.notes.join()).toContain(
      `restore-draft ${TARGET} skipped until its backoff passes`,
    );
    const restarted = harness({
      writeToken: true,
      restartOf: h,
      config: { actions: { enforceDraft: true } },
    });
    const other = await guardOf(restarted).runOnce();
    expect(other.lease).toBe(true);
    expect(other.notes.join()).toContain("skipped until its backoff passes");
    expect(mutations(h)).toBe(1);

    h.advance(61_000);
    await guardOf(h).runOnce();
    expect(mutations(h)).toBe(2);
    expect(readGuardState(h.app.db).pullBackoff[TARGET]?.failures).toBe(2);

    h.advance(60_000);
    await guardOf(h).runOnce();
    expect(mutations(h)).toBe(2);
    h.advance(4 * 60_000);
    h.github.draftMutation = null;
    await guardOf(h).runOnce();
    expect(mutations(h)).toBe(3);
    expect(pull17(h)?.draft).toBe(true);
    expect(readGuardState(h.app.db).pullBackoff).toEqual({});
  });

  test("a new head or a Draft state change ends the backoff", async () => {
    const h = refusing({
      json: { errors: [{ type: "FORBIDDEN", message: "no" }] },
      converts: false,
    });
    await guardOf(h).runOnce();
    const pull = pull17(h);
    if (!pull) throw new Error("no demo-web#17");
    pull.head = { ...pull.head, sha: "f".repeat(40) };
    h.advance(60_000);
    await guardOf(h).runOnce();
    expect(mutations(h)).toBe(2);

    pull.draft = true;
    h.advance(60_000);
    await guardOf(h).runOnce();
    expect(readGuardState(h.app.db).pullBackoff).toEqual({});
    pull.draft = false;
    h.advance(1_000);
    await guardOf(h).runOnce();
    expect(mutations(h)).toBe(3);
  });

  test("a backoff whose write is no longer needed (Draft enforcement off, body fixed by hand) is cleared, and its card row with it", async () => {
    const h = refusing({
      json: { errors: [{ type: "FORBIDDEN", message: "no" }] },
      converts: false,
    });
    await guardOf(h).runOnce();
    expect(repoGuardRows(readGuardState(h.app.db), [WEB])[0]?.state).toBe("failing");

    const rewriteOnly = harness({
      writeToken: true,
      restartOf: h,
      config: { actions: { enforceDraft: false, rewriteClosingKeywords: true } },
    });
    const pull = pull17(rewriteOnly);
    if (!pull) throw new Error("no demo-web#17");
    pull.body = "Refs #3, fixed by hand";
    await guardOf(rewriteOnly).runOnce();
    expect(readGuardState(h.app.db).pullBackoff).toEqual({});
    const [row] = repoGuardRows(readGuardState(h.app.db), [WEB]);
    expect(row?.pullBackoff).toEqual([]);
    expect(row?.state).toBe("ok");
    expect(mutations(h)).toBe(1);
    expect(h.github.writes.filter((w) => w.path === `/repos/${WEB}/pulls/17`)).toEqual([]);
  });
});

describe("failure handling", () => {
  test("backs off and raises a visible decision on repeated failure, resolves on recovery", async () => {
    const h = guarded();
    const guard = guardOf(h);
    const listReads = () => h.github.requests.filter((r) => /\/pulls$/.test(r.path)).length;
    h.github.failures.push({ path: /\/pulls$/, status: 503 });
    await guard.runOnce();
    let state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(1);
    expect(state.lastError).toContain("503");
    expect(state.lastErrorRepos).toContain(API);
    expect(state.repoBackoff[API]).toMatchObject({
      failures: 1,
      nextReadAt: new Date(h.now() + 2 * 60_000).toISOString(),
    });
    expect(state.repoBackoff[API]?.error).toContain("503");
    expect(state.nextAttemptAt).toBeNull();
    expect(openDraftDecisions(h)).toEqual([]);
    const reads = listReads();

    h.advance(60_000);
    await guard.runOnce();
    expect(listReads()).toBe(reads);
    state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(2);
    expect(state.lastError).toContain("503");
    // Every repository was only skipped for its backoff; the skips are what the error concerns.
    expect(state.lastErrorRepos).toEqual([API, "demo-org/demo-web", "demo-org/demo-docs"]);

    h.advance(60_000);
    await guard.runOnce();
    expect(listReads()).toBe(2 * reads);
    state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(3);
    const failing = openDraftDecisions(h).filter((d) =>
      d.title.includes("The Draft guard is failing"),
    );
    expect(failing).toHaveLength(1);
    // Users of every realm read it, so the error and the repositories stay on the card.
    for (const leak of ["503", API, "demo-org/demo-web"])
      expect(JSON.stringify(failing[0]), leak).not.toContain(leak);
    const why = failing[0]?.why ?? "";
    expect(migration8, "migration 8 rewrites stored decisions to today's text").toContain(
      why.slice(why.indexOf("Until a run succeeds")),
    );
    expect(migration8).toContain(`evidence = '${JSON.stringify(failing[0]?.evidence)}'`);

    h.github.failures.length = 0;
    h.advance(240_000);
    await guard.runOnce();
    state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(0);
    expect(state.lastSuccessAt).toBe(new Date(h.now()).toISOString());
    expect(state.repoBackoff).toEqual({});
    expect(state.lastErrorRepos).toBeNull();
    expect(openDraftDecisions(h).filter((d) => d.title.includes("Draft guard"))).toEqual([]);
  });

  test("a run that only skips a backed-off repository while guarding the others is no failure; its next real failure is", async () => {
    const h = guarded();
    const guard = guardOf(h);
    launchedItem(h, "fix/header-parsing");
    addPull(h, 50, "fix/header-parsing");
    h.github.failures.push({ path: /demo-web\/pulls$/, status: 503 });
    await guard.runOnce();
    expect(readGuardState(h.app.db).consecutiveFailures).toBe(1);

    for (const _ of [1, 2, 3]) {
      h.advance(30_000);
      const report = await guard.runOnce();
      expect(report.notes.join()).toContain("read skipped until its backoff passes");
    }
    let state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(1);
    expect(state.lastObserved[API]?.readAt).toBe(new Date(h.now()).toISOString());
    expect(openDraftDecisions(h).filter((d) => d.title.includes("Draft guard"))).toEqual([]);

    h.advance(30_000);
    await guard.runOnce();
    state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(2);
    expect(state.repoBackoff["demo-org/demo-web"]?.failures).toBe(2);
    expect(openDraftDecisions(h).map((d) => d.title)).toContain("The Draft guard is failing");
  });

  test("a repository's backoff is persisted: another guard on the database skips it until then", async () => {
    const h = guarded();
    h.github.failures.push({ path: /demo-web\/pulls$/, status: 503 });
    await guardOf(h).runOnce();
    h.github.failures.length = 0;
    guardOf(h).stop();
    const webReads = () =>
      h.github.requests.filter((r) => r.path.includes("demo-web/pulls")).length;
    const reads = webReads();
    const next = new DraftGuard({
      db: h.app.db,
      config: h.app.config,
      github: h.app.github,
      clock: h.now,
      instanceId: "restarted-instance",
    });
    h.advance(60_000);
    await next.runOnce();
    expect(webReads()).toBe(reads);
    h.advance(60_000);
    await next.runOnce();
    expect(webReads()).toBeGreaterThan(reads);
    expect(readGuardState(h.app.db).repoBackoff).toEqual({});
  });

  test("one repository's failed read fails the run but the others are still guarded", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    addPull(h, 50, "fix/header-parsing");
    h.github.failures.push({ path: /demo-web\/pulls$/, status: 503 });
    const report = await guardOf(h).runOnce();
    expect(restored(h)).toEqual(["PR_guard_50"]);
    const state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(1);
    expect(state.lastError).toContain("demo-org/demo-web");
    expect(state.lastObserved[API]?.governedNotDraft).toBe(1);
    expect(report.notes.join()).toContain("guard run failed: demo-org/demo-web");
  });

  test("a failing repository backs off alone: the others keep the normal interval", async () => {
    const h = guarded();
    const guard = guardOf(h);
    launchedItem(h, "fix/header-parsing");
    const pull = addPull(h, 50, "fix/header-parsing");
    h.github.failures.push({ path: /demo-web\/pulls$/, status: 503 });
    await guard.runOnce();
    expect(readGuardState(h.app.db).nextAttemptAt).toBeNull();
    const webReads = () =>
      h.github.requests.filter((r) => r.path.includes("demo-web/pulls")).length;
    const failedReads = webReads();

    pull.draft = false;
    h.advance(60_000);
    await guard.runOnce();
    expect(restored(h)).toEqual(["PR_guard_50", "PR_guard_50"]);
    expect(webReads()).toBe(failedReads);
    expect(readGuardState(h.app.db).lastError).toContain("demo-org/demo-web");

    h.github.failures.length = 0;
    h.advance(60_000);
    await guard.runOnce();
    expect(webReads()).toBeGreaterThan(failedReads);
    const state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(0);
    expect(state.lastObserved["demo-org/demo-web"]).toBeDefined();
  });

  test("a run that fails as a whole backs off the loop", async () => {
    const h = guarded();
    const github = h.app.github;
    if (!github) throw new Error("no GitHub client");
    github.openPullsAll = async () => null as unknown as PullRequest[];
    const report = await guardOf(h).runOnce();
    expect(report.notes.join()).toContain("guard run failed");
    const state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(1);
    expect(state.lastErrorRepos).toBeNull();
    const interval = h.app.config.actions.draftGuard.intervalSeconds * 1000;
    expect(state.nextAttemptAt).toBe(new Date(h.now() + 2 * interval).toISOString());
  });

  test("a failed re-read skips only that pull request", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    launchedItem(h, "fix/footer");
    addPull(h, 50, "fix/header-parsing");
    addPull(h, 51, "fix/footer");
    h.github.failures.push({ path: /\/pulls\/50$/, status: 502 });
    await guardOf(h).runOnce();
    expect(restored(h)).toEqual(["PR_guard_51"]);
    const state = readGuardState(h.app.db);
    expect(state.lastError).toContain(`${API}#50`);
    expect(state.lastErrorRepos).toEqual([API]);
  });

  test("more open PRs than the guard reads fails the run instead of succeeding", async () => {
    const h = guarded();
    for (let n = 1000; n < 2000; n++) addPull(h, n, `feat/manual-${n}`, { draft: true });
    await guardOf(h).runOnce();
    const state = readGuardState(h.app.db);
    expect(state.lastSuccessAt).toBeNull();
    expect(state.lastError).toContain("1000 or more open pull requests");
  });

  test("a stale guard raises a decision", async () => {
    const h = guarded();
    const guard = guardOf(h);
    guard.checkStale();
    expect(openDraftDecisions(h)).toEqual([]);
    h.advance(11 * 60_000);
    guard.checkStale();
    expect(openDraftDecisions(h).map((d) => d.title)).toContain(
      "The Draft guard has not succeeded recently",
    );
    await guard.runOnce();
    expect(openDraftDecisions(h).filter((d) => d.title.includes("Draft guard"))).toEqual([]);
  });
});

describe("card rows", () => {
  test("a repository is stale when read before the last run, failing while a read or a write is backed off, ok when read by it", () => {
    const run = "2026-06-01T10:01:00.000Z";
    const read = (readAt: string) => ({ governedNotDraft: 0, ambiguousNotDraft: 0, readAt });
    const state: GuardState = {
      leaseOwner: null,
      leaseExpiresAt: null,
      lastRunAt: run,
      lastSuccessAt: null,
      consecutiveFailures: 0,
      failingSince: null,
      lastError: null,
      lastErrorRepos: null,
      nextAttemptAt: null,
      lastObserved: {
        "demo-org/earlier": read("2026-06-01T10:00:00.000Z"),
        "demo-org/same": read(run),
        "demo-org/backed-off": read("2026-06-01T10:00:00.000Z"),
      },
      repoBackoff: {
        "demo-org/backed-off": { failures: 1, nextReadAt: run, error: "synthetic 503" },
      },
      pullBackoff: {
        "demo-org/same#4": {
          failures: 1,
          nextAttemptAt: run,
          error: "synthetic refusal",
          head: pullSha(4),
          draft: false,
        },
      },
    };
    const rows = repoGuardRows(state, [
      "demo-org/earlier",
      "demo-org/same",
      "demo-org/backed-off",
      "demo-org/unread",
    ]);
    expect(rows.map((r) => [r.repo, r.state, r.stale])).toEqual([
      ["demo-org/earlier", "stale", true],
      ["demo-org/same", "failing", false],
      ["demo-org/backed-off", "failing", true],
      ["demo-org/unread", "never read", false],
    ]);
    expect(rows.map((r) => r.pullBackoff.map((b) => [b.number, b.error]))).toEqual([
      [],
      [[4, "synthetic refusal"]],
      [],
      [],
    ]);
  });
});

describe("its own loop", () => {
  test("a started service restores a flipped PR without a tick or a manual run, and stopping it releases the lease", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    const pull = addPull(h, 50, "fix/header-parsing");
    h.app.start();
    try {
      for (let i = 0; i < 100 && restored(h).length === 0; i++) await Bun.sleep(5);
      expect(restored(h)).toEqual(["PR_guard_50"]);
    } finally {
      h.app.stop();
    }
    expect(readGuardState(h.app.db).leaseOwner).toBeNull();
    pull.draft = false;
    h.advance(60 * 60_000);
    await Bun.sleep(20);
    expect(restored(h)).toHaveLength(1);
    expectAllowlisted(h);
  });
});

describe("lease", () => {
  test("two guards on one database: only the lease holder writes; a guard that lost its lease mid-run writes nothing more", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    const pull = addPull(h, 50, "fix/header-parsing");
    const first = guardOf(h);
    const second = new DraftGuard({
      db: h.app.db,
      config: h.app.config,
      github: h.app.github,
      clock: h.now,
      instanceId: "other-instance",
    });
    await first.runOnce();
    expect(restored(h)).toEqual(["PR_guard_50"]);
    pull.draft = false;
    expect((await second.runOnce()).lease).toBe(false);
    expect(restored(h)).toHaveLength(1);

    const github = h.app.github;
    if (!github) throw new Error("no GitHub client");
    const read = github.pull.bind(github);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = true;
    github.pull = async (repo, number) => {
      if (blocked) {
        blocked = false;
        await gate;
      }
      return read(repo, number);
    };
    const hung = first.runOnce();
    await Bun.sleep(10);
    h.advance(first.leaseTtlMs() + 1_000);
    expect((await second.runOnce()).lease).toBe(true);
    expect(restored(h)).toHaveLength(2);

    pull.draft = false;
    release();
    const report = await hung;
    expect(report.notes.join()).toContain("guard lease lost");
    expect(restored(h)).toHaveLength(2);
    expectAllowlisted(h);
  });
  test("a run that lost its lease records no failure, no counts and no decision", async () => {
    const h = guarded();
    const first = guardOf(h);
    const second = new DraftGuard({
      db: h.app.db,
      config: h.app.config,
      github: h.app.github,
      clock: h.now,
      instanceId: "other-instance",
    });
    const github = h.app.github;
    if (!github) throw new Error("no GitHub client");
    const gate = hangFirstListRead(github);
    const hung = first.runOnce();
    await Bun.sleep(10);
    h.advance(first.leaseTtlMs() + 1_000);
    expect((await second.runOnce()).lease).toBe(true);
    const after = readGuardState(h.app.db);
    expect(after.consecutiveFailures).toBe(0);
    const decisions = openDraftDecisions(h);

    h.github.failures.push({ path: /demo-api\/pulls$/, status: 503 });
    addPull(h, 66, "archon/task-unrecorded", { repo: "demo-org/demo-web" });
    gate.release();
    const report = await hung;
    expect(report.notes.join()).toContain("guard lease lost");
    expect(readGuardState(h.app.db)).toEqual(after);
    expect(openDraftDecisions(h)).toEqual(decisions);
    expect(h.github.writes).toEqual([]);
  });

  test("a run of the same instance that lost its lease leaves no backoff behind", async () => {
    const h = guarded();
    const guard = guardOf(h);
    const github = h.app.github;
    if (!github) throw new Error("no GitHub client");
    const hung = hangFirstListRead(github);
    const run = guard.runOnce();
    await Bun.sleep(10);
    h.advance(guard.leaseTtlMs() + 1_000);
    expect((await guard.runOnce()).lease).toBe(true);

    h.github.failures.push({ path: /\/pulls$/, status: 503 });
    hung.release();
    expect((await run).notes.join()).toContain("guard lease lost");
    h.github.failures.length = 0;
    h.advance(60_000);
    await guard.runOnce();
    const state = readGuardState(h.app.db);
    expect(state.consecutiveFailures).toBe(0);
    expect(state.lastError).toBeNull();
  });

  test("a run that fails as a whole after losing its lease records nothing", async () => {
    const h = guarded();
    const first = guardOf(h);
    const second = new DraftGuard({
      db: h.app.db,
      config: h.app.config,
      github: h.app.github,
      clock: h.now,
      instanceId: "other-instance",
    });
    const github = h.app.github;
    if (!github) throw new Error("no GitHub client");
    const hung = hangFirstListRead(github);
    const run = first.runOnce();
    await Bun.sleep(10);
    h.advance(first.leaseTtlMs() + 1_000);
    expect((await second.runOnce()).lease).toBe(true);
    const after = readGuardState(h.app.db);

    hung.release(null as unknown as PullRequest[]);
    const report = await run;
    expect(report.notes.join()).toContain("guard run failed");
    expect(report.notes.join()).toContain("guard lease lost");
    expect(readGuardState(h.app.db)).toEqual(after);
  });
});

describe("emergency stop and read-only", () => {
  test("emergency stop: no GitHub write, no decision, status shown", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    addPull(h, 50, "fix/header-parsing");
    setEmergencyStop(h.app.db, true, "synthetic stop", operator, h.now());
    const report = await guardOf(h).runOnce();
    expect(report.status).toBe("paused: emergency stop");
    expect(h.github.writes).toEqual([]);
    expect(openDraftDecisions(h)).toEqual([]);
    expect(readGuardState(h.app.db).lastObserved[API]?.governedNotDraft).toBe(1);
    h.advance(11 * 60_000);
    guardOf(h).checkStale();
    expect(openDraftDecisions(h)).toEqual([]);
  });

  test("read-only: no GitHub write, no decision, status shown", async () => {
    const h = guarded({ access: { readOnly: true } });
    launchedItem(h, "fix/header-parsing");
    addPull(h, 50, "fix/header-parsing");
    const report = await guardOf(h).runOnce();
    expect(report.status).toBe("inactive: read-only");
    expect(h.github.writes).toEqual([]);
    expect(openDraftDecisions(h)).toEqual([]);
    expect(readGuardState(h.app.db).lastObserved[API]?.governedNotDraft).toBe(1);
  });

  test("an emergency stop engaged mid-run stops the writes", async () => {
    const h = guarded();
    launchedItem(h, "fix/header-parsing");
    addPull(h, 50, "fix/header-parsing");
    const github = h.app.github;
    if (!github) throw new Error("no GitHub client");
    const read = github.pull.bind(github);
    github.pull = (repo, number) => {
      setEmergencyStop(h.app.db, true, "synthetic stop", operator, h.now());
      return read(repo, number);
    };
    const report = await guardOf(h).runOnce();
    expect(report.notes.join()).toContain("emergency stop engaged");
    expect(h.github.writes).toEqual([]);
  });
});
