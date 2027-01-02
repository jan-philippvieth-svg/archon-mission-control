import { describe, expect, spyOn, test } from "bun:test";
import { BILLING_REFUSAL } from "../../mocks/github.ts";
import { listLedger, recordImportedPending } from "../../src/ci/ledger.ts";
import { UNRECORDED } from "../../src/github/guard.ts";
import { raiseDecision, resolveDecision } from "../../src/orchestrator/decisions.ts";
import { beginIntent } from "../../src/orchestrator/intents.ts";
import { setEmergencyStop, setMode } from "../../src/orchestrator/state.ts";
import { readings } from "../../src/scheduler/capacity.ts";
import { audit, ORCHESTRATOR, recentAudit } from "../../src/store/audit.ts";
import { sha256Hex } from "../../src/web/auth.ts";
import { createServer } from "../../src/web/server.ts";
import { Browser, flash } from "../fixtures/browser.ts";
import { harness, SYNTHETIC_PROJECTS, simulatedSample } from "../fixtures/harness.ts";

const TOKENS = {
  operator: "synthetic-operator-login",
  developer: "synthetic-business-developer-login",
  viewer: "synthetic-viewer-login",
};

const tokenAuth = {
  auth: {
    mode: "token",
    users: [
      {
        name: "ops",
        role: "operator",
        tokenSha256: sha256Hex(TOKENS.operator),
        realms: ["private", "business"],
      },
      {
        name: "biz-dev",
        role: "developer",
        tokenSha256: sha256Hex(TOKENS.developer),
        realms: ["business"],
      },
      {
        name: "watcher",
        role: "viewer",
        tokenSha256: sha256Hex(TOKENS.viewer),
        realms: ["private", "business"],
      },
    ],
  },
};

const operatorActor = { name: "ops", kind: "operator" as const };

const VIEWS = [
  "/",
  "/management",
  "/developer",
  "/ci",
  "/capacity",
  "/pr-hygiene",
  "/operator",
  "/queue",
  "/health",
  "/health/runbook",
  "/decisions",
  "/activity",
  "/runs/run-api-0001",
];

type Web = ReturnType<typeof createServer>;

function setup(config: Record<string, unknown> = {}) {
  const h = harness({ config });
  const web = createServer(h.app, { remoteAddress: () => "127.0.0.1" });
  return { h, web };
}

async function queueIds(b: Browser): Promise<string[]> {
  const body = (await (await b.get("/api/queue")).json()) as { entries: Array<{ id: string }> };
  return body.entries.map((e) => e.id);
}

describe("views", () => {
  test("every view renders for the operator, with security headers", async () => {
    const { h, web } = setup();
    h.app.sampleHealth();
    const item = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-docs", title: "Traced synthetic task" },
      operatorActor,
    );
    await h.app.orchestrator.tick();
    const b = new Browser(web);
    for (const path of [...VIEWS, `/items/${item}`]) {
      const res = await b.get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(await res.text()).toContain("Archon Mission Control");
    }
    expect((await b.get("/healthz")).status).toBe(200);
  });

  test("a run's decision list tells finished autonomous actions from decisions awaiting the operator", async () => {
    const { h, web } = setup();
    await h.app.orchestrator.tick();
    const decision = (kind: "autonomous" | "operator", title: string) =>
      raiseDecision(
        h.app.db,
        { kind, category: "draft", runId: "run-api-0001", title, why: "Synthetic." },
        h.now(),
      );
    decision("autonomous", "Synthetic action taken");
    decision("operator", "Synthetic question open");
    const answered = decision("operator", "Synthetic question answered");
    if (!answered) throw new Error("not raised");
    resolveDecision(h.app.db, answered.id, "ops", "synthetic answer", h.now());
    const page = await (await new Browser(web).get("/runs/run-api-0001")).text();
    const row = (title: string) => page.split("<li>").find((li) => li.includes(title)) ?? "";
    expect(row("Synthetic action taken")).toContain("done by Mission Control");
    expect(row("Synthetic action taken")).not.toContain("waiting since");
    expect(row("Synthetic action taken")).not.toContain("pill blocked");
    expect(row("Synthetic question open")).toContain("waiting since");
    expect(row("Synthetic question open")).toContain("pill blocked");
    expect(row("Synthetic question answered")).toContain("resolved by ops");
    expect(row("Synthetic question answered")).not.toContain("pill blocked");
  });

  test("data never fetched is marked unavailable, old data stale, missing numbers 'no data'", async () => {
    const { h, web } = setup();
    const b = new Browser(web);
    const before = await (await b.get("/")).text();
    expect(before).toContain("Unavailable — Archon /api/dashboard/runs");
    const metrics = await (await b.get("/management")).text();
    expect(metrics).toContain("no data");

    await h.app.orchestrator.tick();
    expect(await (await b.get("/")).text()).toContain("Source: Archon /api/dashboard/runs");
    h.advance(h.app.config.orchestrator.tickSeconds * 4 * 1000);
    const later = await (await b.get("/")).text();
    expect(later).toContain("Stale — Archon /api/dashboard/runs");
    expect(later).toContain("last good data");
  });

  test("the dashboard and Health page say whose host figures each one is", async () => {
    const archon = harness();
    archon.app.sampleHealth();
    const archonWeb = new Browser(createServer(archon.app, { remoteAddress: () => "127.0.0.1" }));
    for (const path of ["/", "/health"]) {
      const html = await (await archonWeb.get(path)).text();
      expect(html, path).toContain("Archon cgroup pids.current");
      expect(html, path).toContain("Archon cgroup pids.max");
      expect(html, path).toContain("zombies (host)");
    }
    const unlimited = harness({
      sample: (at) =>
        simulatedSample(at, {
          tasks: {
            current: 300,
            max: 4_194_304,
            source: "simulated (limit from kernel pid_max)",
            scope: "archon-cgroup",
            maxScope: "host",
          },
        }),
    });
    unlimited.app.sampleHealth();
    const unlimitedWeb = new Browser(
      createServer(unlimited.app, { remoteAddress: () => "127.0.0.1" }),
    );
    for (const path of ["/", "/health"]) {
      const html = await (await unlimitedWeb.get(path)).text();
      expect(html, path).toContain("host kernel pid_max");
      expect(html, path).not.toContain("Archon cgroup pids.max");
    }
  });

  test("the per-project decision figure says it counts backlog items, not open decisions", async () => {
    const { h, web } = setup();
    raiseDecision(
      h.app.db,
      {
        kind: "operator",
        category: "draft",
        projectId: "cb-demo-web",
        title: "Synthetic open decision",
        why: "Synthetic.",
      },
      h.now(),
    );
    const b = new Browser(web);
    const overview = await (await b.get("/")).text();
    expect(overview).toContain("<dt>backlog items awaiting decision</dt>");
    const management = await (await b.get("/management")).text();
    expect(management).toContain("Synthetic open decision");
    expect(management).toContain(">Backlog items awaiting decision</th>");
    for (const page of [overview, management]) expect(page).not.toMatch(/>needs decision</i);
  });

  test("assistant reads do not push other entries out of the activity and CI feeds", async () => {
    const { h, web } = setup();
    audit(h.app.db, ORCHESTRATOR, "ci.ledger.blocked", "synthetic/feed", "refused");
    const assistant = { name: "ai:conn-synthetic", kind: "ai-connection" as const };
    for (let i = 0; i < 500; i++) audit(h.app.db, assistant, "ai.tool.list_projects", null, "ok");
    const b = new Browser(web);
    expect(await (await b.get("/")).text()).toContain("ci.ledger.blocked synthetic/feed");
    expect(await (await b.get("/ci")).text()).toContain("ci.ledger.blocked");
  });
});

describe("operator surfaces say what holds", () => {
  test("risks, autonomy text, gate decisions and refused pages", async () => {
    const { h, web } = setup(tokenAuth);
    await h.app.orchestrator.tick();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);

    const risks = await (await ops.get("/management")).text();
    expect(risks).toContain("CI failing on demo-org/demo-web#17");
    expect(risks).toContain(
      "Pull request demo-org/demo-web#17 is not Draft and its provenance is ambiguous",
    );
    expect(risks).toContain("Archon run run-docs-0005 (demo-implement) has no live owner");

    const offText = "Autonomy is off unless an operator enables it.";
    expect(await (await ops.get("/")).text()).toContain(offText);
    const csrf = await ops.csrf("/operator");
    await ops.post("/actions/mode", { mode: "timeboxed", hours: "1", confirm: "true", csrf });
    expect(await (await ops.get("/")).text()).not.toContain(offText);

    const itemId = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-web", title: "Synthetic web task" },
      { name: "seed", kind: "operator" },
    ) as string;
    raiseDecision(
      h.app.db,
      {
        kind: "operator",
        category: "launch-unconfirmed",
        itemId,
        projectId: "cb-demo-web",
        title: "Launch of synthetic item cannot be confirmed",
        why: "synthetic",
      },
      h.now(),
    );
    const decisions = (await (await ops.get("/decisions")).text()).split("<li>");
    const gate = decisions.find((li) => li.includes("waits for an answer"));
    expect(gate).toContain("Closes on its own once Archon no longer waits");
    expect(gate).not.toContain(">Resolve<");
    expect(decisions.some((li) => li.includes(">Resolve<"))).toBe(true);
    const unconfirmed = decisions.find((li) => li.includes("cannot be confirmed"));
    expect(unconfirmed).toContain("Closes once Archon&#39;s search answers");
    expect(unconfirmed).not.toContain("Requeue item");
    expect(unconfirmed).not.toContain(">Resolve<");

    const viewer = new Browser(web);
    await viewer.login(TOKENS.viewer);
    const refused = await viewer.get("/decisions");
    expect(refused.status).toBe(403);
    const page = await refused.text();
    expect(page).toContain("This page needs the developer role");
    expect(page).toContain('aria-label="Views"');
  });
});

describe("answering a gate on Decisions", () => {
  test("a select gate offers its options with what each does and sends the chosen id", async () => {
    const { h, web } = setup(tokenAuth);
    const run = h.archon.runs.find((r) => r.id === "run-web-0004");
    if (!run) throw new Error("fixture missing");
    run.gate = { message: "Synthetic select gate", options: ["finish", "ready", "rerun"] };
    await h.app.orchestrator.tick();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);

    const gate = (await (await ops.get("/decisions")).text())
      .split("<li>")
      .find((li) => li.includes("Synthetic select gate"));
    expect(gate).toContain('<input type="radio" name="choose" value="rerun" required=""/>');
    expect(gate).toContain("Mark the pull request ready");
    expect(gate).toContain("Takes the pull request out of draft.");
    expect(gate).not.toContain('placeholder="answer"');

    const answer = { type: "answer", runId: run.id, occurrence: `${run.id}:1` };
    const refused = await ops.post("/actions/orchestrator", {
      ...answer,
      choose: "merge",
      csrf: await ops.csrf("/decisions"),
    });
    expect(flash(refused)).toContain('"merge" is not one of this gate\'s options');
    const sent = await ops.post("/actions/orchestrator", {
      ...answer,
      choose: "rerun",
      text: "synthetic note",
      csrf: await ops.csrf("/decisions"),
    });
    expect(flash(sent, "ok")).toBe(`answer sent for run ${run.id}`);
    expect(h.archonPosts().map((p) => p.body)).toEqual([
      { occurrence: `${run.id}:1`, choose: ["rerun"], text: "synthetic note" },
    ]);
  });

  test("an option chosen with the note left empty is sent without text", async () => {
    const { h, web } = setup(tokenAuth);
    const run = h.archon.runs.find((r) => r.id === "run-web-0004");
    if (!run) throw new Error("fixture missing");
    run.gate = { message: "Synthetic select gate", options: ["finish", "ready", "rerun"] };
    await h.app.orchestrator.tick();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);

    const sent = await ops.post("/actions/orchestrator", {
      type: "answer",
      runId: run.id,
      occurrence: `${run.id}:1`,
      choose: "rerun",
      text: "",
      csrf: await ops.csrf("/decisions"),
    });
    expect(flash(sent, "ok")).toBe(`answer sent for run ${run.id}`);
    expect(h.archonPosts().map((p) => p.body)).toEqual([
      { occurrence: `${run.id}:1`, choose: ["rerun"] },
    ]);
  });
});

describe("read-only instance", () => {
  test("the Operator page shows the Draft guard observing without writing", async () => {
    const { h, web } = setup({
      ...tokenAuth,
      access: { readOnly: true },
      actions: { enforceDraft: true },
    });
    await h.app.guard?.runOnce();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const operator = await (await ops.get("/operator")).text();
    expect(operator).toContain("inactive: read-only");
    expect(operator).toContain("demo-org/demo-web: 0 governed pull request(s) not Draft");
    expect(h.github.writes).toEqual([]);
  });

  test("the Draft guard card says when the guard is off or failing", async () => {
    const off = setup({ ...tokenAuth });
    const offOps = new Browser(off.web);
    await offOps.login(TOKENS.operator);
    const offPage = await (await offOps.get("/operator")).text();
    expect(offPage).toContain("The Draft guard reads and writes nothing");
    expect(offPage).not.toContain("Lease holder:");

    const { h, web } = setup({
      ...tokenAuth,
      access: { readOnly: true },
      actions: { enforceDraft: true },
    });
    h.github.failures.push({ path: /\/pulls$/, status: 503 });
    await h.app.guard?.runOnce();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    expect(await (await ops.get("/operator")).text()).toContain("inactive: read-only, failing");
  });

  test("the Draft guard card marks a repository the last run could not read as stale", async () => {
    const { h, web } = setup({
      ...tokenAuth,
      access: { readOnly: true },
      actions: { enforceDraft: true },
    });
    await h.app.guard?.runOnce();
    h.github.failures.push({ path: /demo-web\/pulls$/, status: 503 });
    h.advance(60_000);
    await h.app.guard?.runOnce();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const page = await (await ops.get("/operator")).text();
    const row = (repo: string) =>
      page.split("<li>").find((li) => li.includes(`${repo}: `) && li.includes("not Draft"));
    expect(row("demo-org/demo-web")).toContain(">failing<");
    expect(row("demo-org/demo-web")).toContain("not read by the last run");
    expect(row("demo-org/demo-api")).toContain(">ok<");
  });

  test("the Draft guard card lists a repository never read, and when a failed one is read next", async () => {
    const { h, web } = setup({
      ...tokenAuth,
      access: { readOnly: true },
      actions: { enforceDraft: true },
    });
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const rowOf = (page: string, repo: string) =>
      page.split("<li>").find((li) => li.includes(`</span> ${repo}: `));
    const before = await (await ops.get("/operator")).text();
    expect(rowOf(before, "demo-org/demo-web")).toContain(">never read<");
    expect(rowOf(before, "demo-org/demo-web")).toContain("never read successfully");

    h.github.failures.push({ path: /demo-web\/pulls$/, status: 503 });
    await h.app.guard?.runOnce();
    const page = await (await ops.get("/operator")).text();
    const web503 = rowOf(page, "demo-org/demo-web");
    const nextRead = new Date(h.now() + 2 * 60_000).toISOString();
    expect(web503).toContain(">failing<");
    expect(web503).toContain("never read successfully");
    expect(web503).toContain("503");
    expect(web503).toContain(
      `next read <time datetime="${nextRead}">${nextRead.replace("T", " ").slice(0, 19)} UTC</time>`,
    );
    expect(rowOf(page, "demo-org/demo-api")).toContain(">ok<");
  });

  test("the Draft guard card shows a pull request's failed write and its next attempt, only to its realm", async () => {
    const bizOps = "synthetic-business-operator-login";
    const { h, web } = setup({
      auth: {
        mode: "token",
        users: [
          ...tokenAuth.auth.users,
          {
            name: "biz-ops",
            role: "operator",
            tokenSha256: sha256Hex(bizOps),
            realms: ["business"],
          },
        ],
      },
      access: { readOnly: true },
      actions: { enforceDraft: true },
    });
    const next = new Date(h.now() + 2 * 60_000).toISOString();
    const backoff = (error: string) => ({
      failures: 1,
      nextAttemptAt: next,
      error,
      head: "a".repeat(40),
      draft: false,
    });
    h.app.db.query("UPDATE draft_guard_state SET pull_backoff = ? WHERE id = 1").run(
      JSON.stringify({
        "demo-org/demo-web#17": backoff("convertPullRequestToDraft refused: FORBIDDEN: web"),
        "demo-org/demo-api#7": backoff("convertPullRequestToDraft refused: FORBIDDEN: api"),
      }),
    );
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const page = await (await ops.get("/operator")).text();
    const when = `<time datetime="${next}">${next.replace("T", " ").slice(0, 19)} UTC</time>`;
    expect(page).toContain(
      `last write to #17 failed: convertPullRequestToDraft refused: FORBIDDEN: web; next attempt ${when}`,
    );
    expect(page).toContain("last write to #7 failed");

    const biz = new Browser(web);
    await biz.login(bizOps);
    const own = await (await biz.get("/operator")).text();
    expect(own).toContain("last write to #17 failed");
    expect(own).not.toContain("FORBIDDEN: api");
  });

  test("the Draft guard card has no row for a repository removed from the configuration", async () => {
    const config = { access: { readOnly: true }, actions: { enforceDraft: true } };
    const before = harness({ config });
    await before.app.guard?.runOnce();
    const kept = SYNTHETIC_PROJECTS.filter((p) => p.repo !== "demo-org/demo-docs");
    const h = harness({ config: { ...config, projects: kept }, restartOf: before });
    h.advance(60_000);
    await h.app.guard?.runOnce();
    const ops = new Browser(createServer(h.app, { remoteAddress: () => "127.0.0.1" }));
    const page = await (await ops.get("/operator")).text();
    expect(page).toContain("</span> demo-org/demo-api: ");
    expect(page).not.toContain("demo-org/demo-docs");
  });

  test("the Draft guard card shows a realm-limited operator only their repositories", async () => {
    const bizOps = "synthetic-business-operator-login";
    const { h, web } = setup({
      auth: {
        mode: "token",
        users: [
          ...tokenAuth.auth.users,
          {
            name: "biz-ops",
            role: "operator",
            tokenSha256: sha256Hex(bizOps),
            realms: ["business"],
          },
        ],
      },
      access: { readOnly: true },
      actions: { enforceDraft: true },
    });
    h.github.failures.push({ path: /demo-api\/pulls$/, status: 503 });
    await h.app.guard?.runOnce();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    expect(await (await ops.get("/operator")).text()).toContain("Last error: demo-org/demo-api: ");

    const biz = new Browser(web);
    await biz.login(bizOps);
    const page = await (await biz.get("/operator")).text();
    expect(page).toContain("</span> demo-org/demo-web: ");
    expect(page).toContain(">ok<");
    expect(page).toContain("Last error: withheld");
    expect(page).toContain("It concerns none of your repositories.");
    for (const leak of ["demo-org/demo-api", "demo-org/demo-docs", "503"])
      expect(page, leak).not.toContain(leak);

    h.github.failures.push({ path: /demo-web\/pulls$/, status: 502 });
    h.advance(121_000);
    await h.app.guard?.runOnce();
    const own = await (await biz.get("/operator")).text();
    expect(own).toContain("Of your repositories it concerns demo-org/demo-web.");
    for (const leak of ["demo-org/demo-api", "demo-org/demo-docs", "503"])
      expect(own, leak).not.toContain(leak);

    h.app.db
      .query("UPDATE draft_guard_state SET last_error_repos = ? WHERE id = 1")
      .run(JSON.stringify(UNRECORDED));
    const legacy = await (await biz.get("/operator")).text();
    expect(legacy).toContain("It was stored before Mission Control recorded which repositories");
  });

  test("every page says why nothing is written, and the operator view offers no activation", async () => {
    const { h, web } = setup({ ...tokenAuth, access: { readOnly: true } });
    await h.app.orchestrator.tick();
    const viewer = new Browser(web);
    await viewer.login(TOKENS.viewer);
    expect(await (await viewer.get("/")).text()).toContain(
      "Read-only: Mission Control sends nothing to Archon or GitHub — read-only instance (access.readOnly)",
    );

    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const operator = await (await ops.get("/operator")).text();
    expect(operator).toContain("autonomy stays disabled until access.readOnly is turned off");
    expect(operator).not.toContain("Start time-boxed run");
    const res = await ops.post("/actions/mode", {
      csrf: await ops.csrf("/operator"),
      mode: "continuous",
      confirm: "true",
      back: "/operator",
    });
    expect(flash(res)).toContain("read-only instance");
    expect(await (await ops.get("/")).text()).not.toContain("unless an operator enables it");

    const gate = (await (await ops.get("/decisions")).text())
      .split("<li>")
      .find((li) => li.includes("waits for an answer"));
    expect(gate).toContain(
      "Mission Control cannot send it there now: read-only instance (access.readOnly)",
    );
    expect(gate).not.toContain(">Approve<");
  });

  test("an emergency stop pauses launches without claiming GitHub writes stop", async () => {
    const { h, web } = setup();
    await h.app.orchestrator.tick();
    setEmergencyStop(h.app.db, true, "synthetic drill", operatorActor, h.now());
    const page = await (await new Browser(web).get("/")).text();
    expect(page).toContain(
      "Mission Control starts no Archon runs — emergency stop: synthetic drill",
    );
    expect(page).not.toContain("sends nothing to Archon or GitHub");
  });

  test("the stop pill names who engaged the stop and when, not who set the mode", async () => {
    const { h, web } = setup();
    await h.app.orchestrator.tick();
    setMode(h.app.db, { mode: "continuous", confirm: true }, operatorActor, h.app.config, h.now());
    const modeSetAt = new Date(h.now()).toISOString();
    h.advance(3_600_000);
    const stopper = { name: "second-operator", kind: "operator" as const };
    setEmergencyStop(h.app.db, true, "synthetic drill", stopper, h.now());
    const stoppedAt = new Date(h.now()).toISOString();
    const page = await (await new Browser(web).get("/operator")).text();
    const pill = page.split('aria-label="Autonomy mode"')[1]?.split("</p>")[0];
    expect(pill).toContain(`set by second-operator <time datetime="${stoppedAt}">`);
    expect(pill).not.toContain(modeSetAt);
  });

  test("an active mode Archon refuses shows as paused, with the reason", async () => {
    const h = harness({ archonVersion: "0.14.0" });
    const web = createServer(h.app, { remoteAddress: () => "127.0.0.1" });
    await h.app.orchestrator.tick();
    setMode(h.app.db, { mode: "continuous", confirm: true }, operatorActor, h.app.config, h.now());
    const page = await (await new Browser(web).get("/")).text();
    expect(page).toContain("Continuous (confirmed by ops) — paused");
    expect(page).toContain(
      "Paused: Archon 0.14.0 is untested; acknowledge it in the Operator view to enable actions",
    );
  });

  test("a used launch budget pauses an active mode in the banner and the Autonomy card", async () => {
    const h = harness({ config: { orchestrator: { budgets: { perDayMaxLaunches: 1 } } } });
    const web = createServer(h.app, { remoteAddress: () => "127.0.0.1" });
    await h.app.orchestrator.tick();
    setMode(h.app.db, { mode: "continuous", confirm: true }, operatorActor, h.app.config, h.now());
    beginIntent(h.app.db, "launch", {}, {}, operatorActor, h.now());
    const page = await (await new Browser(web).get("/")).text();
    expect(page).toContain(
      "Mission Control starts no Archon runs — daily launch budget used (1/1)",
    );
    expect(page).toContain("Continuous (confirmed by ops) — paused");
    expect(page).toContain("Paused: daily launch budget used (1/1)");
  });

  test("modes the policy leaves out are named, not silently missing", async () => {
    const { web } = setup({ ...tokenAuth, autonomy: { allowedModes: ["timeboxed"] } });
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    expect(await (await ops.get("/operator")).text()).toContain(
      "Not offered by this installation&#39;s policy (autonomy.allowedModes): Operating hours, Continuous mode.",
    );
  });

  test("no banner when writes are allowed and Archon is tested", async () => {
    const { h, web } = setup();
    await h.app.orchestrator.tick();
    expect(await (await new Browser(web).get("/")).text()).not.toContain("Read-only:");
  });
});

describe("authentication and roles", () => {
  test("token mode sends anonymous visitors to the login page and refuses unknown tokens", async () => {
    const { web } = setup(tokenAuth);
    const b = new Browser(web);
    const res = await b.get("/");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/login");
    expect((await b.post("/login", { token: "wrong" })).status).toBe(401);
    expect((await b.post("/actions/tick", { csrf: "x" })).status).toBe(401);
  });

  test("sign-in returns only to same-site paths", async () => {
    const { web } = setup(tokenAuth);
    const target = async (next: string) =>
      (await new Browser(web).post("/login", { token: TOKENS.operator, next })).headers.get(
        "location",
      );
    expect(await target("/ai?tab=calls#recent")).toBe("/ai?tab=calls#recent");
    for (const next of [
      "//evil.example.com",
      "/\\evil.example.com",
      "/\t/evil.example.com",
      "/\n/evil.example.com",
      "https://evil.example.com",
      "evil",
      "//[",
      "//:99999",
    ]) {
      expect(await target(next), JSON.stringify(next)).toBe("/");
    }
  });

  test("the session cookie is HttpOnly and SameSite=Strict, and only its hash is stored", async () => {
    const { h, web } = setup(tokenAuth);
    const b = new Browser(web);
    const res = await b.login(TOKENS.operator);
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    const session = b.cookie.split("=")[1] ?? "";
    const rows = h.app.db
      .query<{ token_sha256: string }, []>("SELECT token_sha256 FROM sessions")
      .all();
    expect(rows.map((r) => r.token_sha256)).toEqual([sha256Hex(session)]);
  });

  describe("the session cookie is Secure exactly when the browser uses HTTPS", () => {
    const PUBLIC_URL = "https://mission-control.example.com";
    const PROXY = "198.51.100.7";

    function server(config: Record<string, unknown>, peer: string) {
      const h = harness({ config: { ...tokenAuth, ...config } });
      return createServer(h.app, { remoteAddress: () => peer });
    }

    async function signIn(web: Web, url: string, headers: Record<string, string> = {}) {
      const res = await web.request(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams({ token: TOKENS.operator }).toString(),
      });
      expect(res.status).toBe(303);
      const header = res.headers.get("set-cookie") ?? "";
      return { header, pair: header.split(";")[0] ?? "", attrs: header.split("; ").slice(1) };
    }

    const signedIn = async (web: Web, url: string, cookie: string, headers = {}) =>
      (await web.request(url, { headers: { cookie, ...headers } })).status === 200;

    test("loopback HTTP: plain cookie, not Secure", async () => {
      const web = server({}, "127.0.0.1");
      const c = await signIn(web, "http://localhost/login");
      expect(c.pair.startsWith("amc_session=")).toBe(true);
      expect(c.attrs).toEqual(expect.arrayContaining(["HttpOnly", "SameSite=Strict", "Path=/"]));
      expect(c.attrs).not.toContain("Secure");
      expect(await signedIn(web, "http://localhost/", c.pair)).toBe(true);
    });

    test("loopback HTTP with an https public URL: Secure", async () => {
      const web = server({ ai: { http: { publicUrl: PUBLIC_URL } } }, "127.0.0.1");
      const c = await signIn(web, "http://localhost/login");
      expect(c.pair.startsWith("amc_session=")).toBe(true);
      expect(c.attrs).toContain("Secure");
    });

    test("direct HTTPS: __Host- cookie that plain HTTP does not accept", async () => {
      const web = server({}, "127.0.0.1");
      const c = await signIn(web, "https://localhost/login");
      expect(c.pair.startsWith("__Host-amc_session=")).toBe(true);
      expect(c.attrs).toEqual(expect.arrayContaining(["Secure", "Path=/", "HttpOnly"]));
      expect(c.header).not.toContain("Domain=");
      expect(await signedIn(web, "https://localhost/", c.pair)).toBe(true);
      expect(await signedIn(web, "http://localhost/", c.pair)).toBe(false);
    });

    test("a trusted proxy's X-Forwarded-Proto: https counts as HTTPS", async () => {
      const web = server({ server: { trustedProxies: [`${PROXY}/32`] } }, PROXY);
      const xfp = { "x-forwarded-proto": "https" };
      const c = await signIn(web, "http://localhost/login", xfp);
      expect(c.pair.startsWith("__Host-amc_session=")).toBe(true);
      expect(c.attrs).toContain("Secure");
      expect(await signedIn(web, "http://localhost/", c.pair, xfp)).toBe(true);

      const csrf = (
        await (
          await web.request("http://localhost/", { headers: { cookie: c.pair, ...xfp } })
        ).text()
      ).match(/name="csrf" value="([^"]+)"/)?.[1];
      const out = await web.request("http://localhost/logout", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: c.pair, ...xfp },
        body: new URLSearchParams({ csrf: csrf ?? "" }).toString(),
      });
      expect(out.headers.get("set-cookie")).toContain("__Host-amc_session=;");
      expect(await signedIn(web, "http://localhost/", c.pair, xfp)).toBe(false);
    });

    test("a spoofed X-Forwarded-Proto from an untrusted peer is ignored", async () => {
      const web = server({ server: { trustedProxies: [`${PROXY}/32`] } }, "192.0.2.10");
      const c = await signIn(web, "http://localhost/login", { "x-forwarded-proto": "https" });
      expect(c.pair.startsWith("amc_session=")).toBe(true);
      expect(c.attrs).not.toContain("Secure");
    });
  });

  test("viewers and developers cannot change the queue; operators can; CSRF is required", async () => {
    const { h, web } = setup(tokenAuth);
    const itemId = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-web", title: "Synthetic web task" },
      { name: "seed", kind: "operator" },
    ) as string;
    const pin = { type: "pin", itemId, pinned: "true" };

    const viewer = new Browser(web);
    await viewer.login(TOKENS.viewer);
    expect((await viewer.get("/queue")).status).toBe(403);
    expect(
      (await viewer.post("/actions/queue", { ...pin, csrf: await viewer.csrf() })).status,
    ).toBe(403);

    const dev = new Browser(web);
    await dev.login(TOKENS.developer);
    expect((await dev.get("/operator")).status).toBe(403);
    expect((await dev.post("/actions/queue", { ...pin, csrf: await dev.csrf() })).status).toBe(403);
    expect(h.app.queue.item(itemId).pinned).toBe(false);

    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    expect((await ops.post("/actions/queue", pin)).status).toBe(403);
    expect((await ops.post("/actions/queue", { ...pin, csrf: "forged" })).status).toBe(403);
    const ok = await ops.post("/actions/queue", { ...pin, csrf: await ops.csrf(), back: "/queue" });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toStartWith("/queue?ok=");
    expect(h.app.queue.item(itemId).pinned).toBe(true);
  });

  test("proxy mode trusts identity headers only from trusted addresses", async () => {
    const h = harness({
      config: { auth: { mode: "proxy", proxy: { trustedCidrs: ["198.51.100.0/24"] } } },
    });
    const headers = {
      "x-forwarded-user": "ops",
      "x-forwarded-role": "operator",
      "x-forwarded-realms": "private",
    };
    const trusted = createServer(h.app, { remoteAddress: () => "198.51.100.7" });
    const untrusted = createServer(h.app, { remoteAddress: () => "192.0.2.10" });
    expect((await trusted.request("/operator", { headers })).status).toBe(200);
    expect((await untrusted.request("/operator", { headers })).status).toBe(401);
  });
});

describe("CI & limits", () => {
  test("a check GitHub refused on a pull request's head is unverified, not failing", async () => {
    const { h, web } = setup(tokenAuth);
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const failingCi = async () => {
      const html = await (await ops.get("/")).text();
      const web17 = html.split('aria-label="demo-web"')[1] ?? "";
      return web17.match(/PRs with failing CI<\/dt><dd><span>(\d+)/)?.[1];
    };
    await h.app.orchestrator.tick();
    expect(await failingCi()).toBe("1");

    const pull = h.github.pulls.get("demo-org/demo-web")?.find((p) => p.number === 17);
    if (!pull) throw new Error("fixture missing");
    h.github.ci.addRun({
      repo: "demo-org/demo-web",
      sha: pull.head.sha,
      branch: pull.head.ref,
      jobs: [
        { name: "lint", conclusion: "success" },
        { name: "test", conclusion: "failure", annotations: [BILLING_REFUSAL] },
      ],
    });
    await h.app.orchestrator.tick();
    const risks = await (await ops.get("/management")).text();
    expect(risks).toContain(`CI unverified on demo-org/demo-web#17 (${pull.head.sha.slice(0, 7)})`);
    expect(risks).not.toContain("CI failing on demo-org/demo-web#17");
    expect(await failingCi()).toBe("0");
  });

  test("confirming a replay step needs the operator role, CSRF and the checkbox, and is audited", async () => {
    const { h, web } = setup(tokenAuth);
    await h.app.orchestrator.tick();
    const [entry] = listLedger(h.app.db);
    if (!entry) throw new Error("no ledger entry");
    const fields = { entryId: entry.id, confirm: "true", back: "/ci" };

    const dev = new Browser(web);
    await dev.login(TOKENS.developer);
    expect(
      (await dev.post("/actions/ci/confirm", { ...fields, csrf: await dev.csrf() })).status,
    ).toBe(403);

    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const page = await (await ops.get("/ci")).text();
    expect(page).toContain("Confirm this step");
    expect(page).not.toContain("gh run rerun");
    expect((await ops.post("/actions/ci/confirm", fields)).status).toBe(403);
    const unchecked = await ops.post("/actions/ci/confirm", {
      ...fields,
      confirm: "",
      csrf: await ops.csrf(),
    });
    expect(flash(unchecked)).toBe("a replay step must be confirmed");
    const unknown = await ops.post("/actions/ci/confirm", {
      ...fields,
      entryId: "ci-unknown",
      csrf: await ops.csrf(),
    });
    expect(flash(unknown)).toBe("unknown entry ci-unknown");

    const ok = await ops.post("/actions/ci/confirm", { ...fields, csrf: await ops.csrf() });
    expect(flash(ok, "ok")).toContain("step confirmed");
    expect(listLedger(h.app.db)[0]?.confirmedBy).toBe("ops");
    const confirmed = recentAudit(h.app.db).find((a) => a.action === "ci.replay.confirm");
    expect(confirmed).toMatchObject({ actor: "ops", target: "demo-org/demo-api#41" });
    expect(await (await ops.get("/ci")).text()).toContain(
      `gh run rerun ${entry.blockedRunId} --failed --repo demo-org/demo-api`,
    );
    const again = await ops.post("/actions/ci/confirm", { ...fields, csrf: await ops.csrf() });
    expect(flash(again)).toBe("already confirmed by ops");
    expect(h.github.writes).toEqual([]);
  });

  test("an imported CI entry's replay step offers nothing to confirm, and a confirmation is refused", async () => {
    const { h, web } = setup(tokenAuth);
    const entry = recordImportedPending(
      h.app.db,
      {
        projectId: "cb-demo-api",
        repo: "demo-org/demo-api",
        prNumber: 7,
        branch: "synthetic/rate-limits",
        headSha: "0123456789abcdef0123456789abcdef01234567",
        pendingJobs: ["test matrix"],
        reasonDetail: "imported from a synthetic pending-ci file",
        firstBlockedAt: "2026-06-01T00:00:00.000Z",
      },
      { name: "test", kind: "operator" },
      h.now(),
    );
    if (!entry) throw new Error("no imported entry");
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const page = await (await ops.get("/ci")).text();
    expect(page).toContain("Nothing to confirm: no run exists to re-run.");
    expect(page).toContain("none (imported)");
    expect(page).not.toContain("Confirm this step");
    expect(page).not.toContain(">billed<");
    const refused = await ops.post("/actions/ci/confirm", {
      entryId: entry.id,
      confirm: "true",
      back: "/ci",
      csrf: await ops.csrf(),
    });
    expect(flash(refused)).toBe("an imported entry has no run to re-run; check its pull request");
    expect(listLedger(h.app.db)[0]?.confirmedBy).toBeNull();
  });
});

describe("capacity & strategy", () => {
  const quota = {
    ...tokenAuth,
    quota: {
      windows: [
        { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
      ],
    },
  };

  test("developers read the panel; only an operator sets the mode or enters a reading, audited", async () => {
    const { h, web } = setup(quota);
    const itemId = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-web", title: "Synthetic web task" },
      operatorActor,
    ) as string;
    h.app.sampleHealth();
    await h.app.orchestrator.tick();
    const dev = new Browser(web);
    await dev.login(TOKENS.developer);
    const page = await (await dev.get("/capacity")).text();
    expect(page).toContain("5-hour window");
    expect(page).toContain("usage unknown (no fresh reading)");
    expect(page).toContain(`href="/queue#${itemId}"`);
    expect(await (await dev.get("/queue")).text()).toContain(`id="${itemId}"`);
    expect(page).not.toContain('action="/actions/strategy"');
    const csrf = await dev.csrf("/capacity");
    expect((await dev.post("/actions/strategy", { mode: "balanced", csrf })).status).toBe(403);
    expect(
      (await dev.post("/actions/quota", { windowId: "five-hour", used: "5", csrf })).status,
    ).toBe(403);

    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const opsCsrf = await ops.csrf("/capacity");
    expect(await (await ops.get("/queue")).text()).toContain("Start (override strategy)");
    const start = { type: "start", itemId, csrf: opsCsrf };
    expect(flash(await ops.post("/actions/orchestrator", start))).toContain(
      "start with the strategy override",
    );
    const overridden = await ops.post("/actions/orchestrator", {
      ...start,
      overrideStrategy: "true",
    });
    expect(flash(overridden, "ok")).toBe(`launched ${itemId}`);
    const set = await ops.post("/actions/strategy", {
      mode: "maximize-included-usage",
      csrf: opsCsrf,
    });
    expect(flash(set, "ok")).toBe("strategy set to maximize-included-usage");
    const entered = await ops.post("/actions/quota", {
      windowId: "five-hour",
      used: "42",
      resetAt: "2026-06-01T14:00",
      csrf: opsCsrf,
    });
    expect(flash(entered, "ok")).toBe("recorded 42% for five-hour");
    const refused = await ops.post("/actions/quota", {
      windowId: "five-hour",
      used: "142",
      csrf: opsCsrf,
    });
    expect(flash(refused)).toContain("between 0 and 100");
    for (const used of ["", " "]) {
      const empty = await ops.post("/actions/quota", {
        windowId: "five-hour",
        used,
        csrf: opsCsrf,
      });
      expect(flash(empty)).toContain("used:");
    }
    expect(readings(h.app.db, "five-hour").map((r) => r.used)).toEqual([42]);
    expect(recentAudit(h.app.db, 10).map((e) => e.action)).toEqual(
      expect.arrayContaining(["strategy.override", "strategy.set", "quota.manual-entry"]),
    );
    const after = await (await ops.get("/capacity")).text();
    expect(after).toContain("42 %");
    expect(after).toContain("in 4h 0m");
    expect(after).toContain("quota.manual-entry five-hour (ok) — used 42, resetAt");
    expect(after).toContain("insufficient data (needs two readings");
    expect(after).not.toContain("no data (");

    expect(after).toContain("ignores pacing and class rules");
    await ops.post("/actions/quota", { windowId: "five-hour", used: "100", csrf: opsCsrf });
    const exhausted = await (await ops.get("/capacity")).text();
    expect(exhausted).toContain("<td>exhausted now</td>");
    h.advance(5 * 3_600_000);
    await ops.post("/actions/quota", { windowId: "five-hour", used: "30", csrf: opsCsrf });
    const noReset = await (await ops.get("/capacity")).text();
    const forecast = noReset.slice(noReset.indexOf("Queued items that fit"));
    expect(forecast).toContain('<td><span class="muted">reset unknown</span></td>');
  });

  test("a usage-limit report without a reset says a reading does not lift its hold", async () => {
    const { h, web } = setup(quota);
    h.archon.usageLimits = [{ runId: "run-limit-a", workflow: "synthetic" }];
    await h.app.orchestrator.tick();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    expect(await (await ops.get("/capacity")).text()).toContain(
      "Archon run run-limit-a hit a usage limit; held until Archon no longer lists the report, a reading does not lift it",
    );
  });

  test("an item held only until included usage is configured stays startable by an operator", async () => {
    const { h, web } = setup({ ...tokenAuth, quota: { holdUntilConfigured: true } });
    const itemId = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-docs", title: "Unmetered task", taskClass: "light" },
      operatorActor,
    ) as string;
    h.app.sampleHealth();
    await h.app.orchestrator.tick();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const page = await (await ops.get("/queue")).text();
    expect(page).toContain("included usage not configured (no paid overage)");
    const capacity = await (await ops.get("/capacity")).text();
    expect(capacity).toContain("Included usage is not fully configured, so every autonomous");
    expect(capacity).not.toContain("holds no AI work");
    const row = page.slice(page.indexOf(`id="${itemId}"`));
    expect(row.slice(0, row.indexOf("Start now") + 9)).toContain('<button type="submit">Start now');
    const start = { type: "start", itemId, csrf: await ops.csrf("/queue") };
    expect(flash(await ops.post("/actions/orchestrator", start), "ok")).toBe(`launched ${itemId}`);
  });

  test("an item held for paid larger-runner minutes offers no strategy override", async () => {
    const { h, web } = setup({
      ...quota,
      quota: { ...quota.quota, githubActions: { enforce: true } },
      ci: { accounts: { "demo-org": { includedMinutes: 3000 } } },
    });
    h.github.ci.usage["demo-org"] = [];
    h.github.ci.addRun({
      repo: "demo-org/demo-docs",
      sha: "e".repeat(40),
      branch: "main",
      jobs: [{ name: "build", conclusion: "success", minutes: 3, labels: ["ubuntu-24.04-16core"] }],
    });
    const itemId = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-docs", title: "Docs task", taskClass: "light" },
      operatorActor,
    ) as string;
    h.app.sampleHealth();
    await h.app.orchestrator.tick();
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const page = await (await ops.get("/queue")).text();
    expect(page).toContain("runs on larger runners");
    expect(page).not.toContain("Start (override strategy)");
    expect(page).toContain("no override: this start could spend paid GitHub Actions minutes");
    const row = page.slice(page.indexOf(`id="${itemId}"`));
    expect(row.slice(0, row.indexOf("Start now") + 9)).toContain(
      '<button type="submit" disabled="">Start now',
    );
    const refused = await ops.post("/actions/orchestrator", {
      type: "start",
      itemId,
      overrideStrategy: "true",
      csrf: await ops.csrf("/queue"),
    });
    expect(flash(refused)).toContain("runs on larger runners");
    expect(flash(refused)).not.toContain("strategy override");
    expect(h.archonPosts()).toEqual([]);
  });

  test("without quota windows the panel says the mode holds no AI work", async () => {
    const { web } = setup(tokenAuth);
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    expect(await (await ops.get("/capacity")).text()).toContain(
      "No quota windows are configured, so the mode holds no AI work",
    );
  });
});

describe("realm separation", () => {
  test("a business-only user never sees private projects in HTML or JSON, and cannot act on them", async () => {
    const { h, web } = setup(tokenAuth);
    h.app.sampleHealth();
    const privateItem = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-api", title: "Private synthetic secret plan" },
      { name: "seed", kind: "operator" },
    ) as string;
    await h.app.orchestrator.tick();
    audit(h.app.db, ORCHESTRATOR, "github.restore-draft", "demo-org/demo-api#7", "ok", {});
    audit(h.app.db, operatorActor, "github.createIssue", "demo-org/demo-docs", "ok", {});
    const dev = new Browser(web);
    await dev.login(TOKENS.developer);
    for (const path of [
      "/",
      "/management",
      "/developer",
      "/queue",
      "/decisions",
      "/activity",
      "/api/queue",
      "/api/runs",
      "/ci",
      "/api/ci",
      "/capacity",
    ]) {
      const text = await (await dev.get(path)).text();
      for (const leak of [
        "demo-api",
        "demo-docs",
        "cb-demo-api",
        "run-api-0001",
        "run-docs-",
        privateItem,
        "Private synthetic secret plan",
      ]) {
        expect(text.includes(leak), `${path} leaks ${leak}`).toBe(false);
      }
    }
    expect((await dev.get("/runs/run-api-0001")).status).toBe(404);
    expect((await dev.get(`/items/${privateItem}`)).status).toBe(404);
    const businessItem = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-web", title: "Business synthetic task" },
      { name: "seed", kind: "operator" },
    ) as string;
    const trace = await dev.get(`/items/${businessItem}`);
    expect(trace.status).toBe(200);
    expect(await trace.text()).toContain("Business synthetic task");
    const ci = (await (await dev.get("/api/ci")).json()) as {
      accounts: Array<{ owner: string; hidden: string | null }>;
      ledger: unknown[];
    };
    expect(ci.accounts).toMatchObject([
      { owner: "demo-org", hidden: "spans projects in realms you cannot see" },
    ]);
    expect(ci.ledger).toEqual([]);

    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    expect(await (await ops.get("/queue")).text()).toContain("Private synthetic secret plan");
  });

  test("an operator limited to one realm cannot touch another realm's items or global switches", async () => {
    const config = structuredClone(tokenAuth);
    config.auth.users[0] = {
      ...config.auth.users[0],
      realms: ["business"],
    } as (typeof config.auth.users)[0];
    const { h, web } = setup(config);
    const privateItem = h.app.queue.apply(
      { type: "create", projectId: "cb-demo-api", title: "Private synthetic task" },
      { name: "seed", kind: "operator" },
    ) as string;
    const ops = new Browser(web);
    await ops.login(TOKENS.operator);
    const csrf = await ops.csrf();
    const res = await ops.post("/actions/queue", {
      type: "pin",
      itemId: privateItem,
      pinned: "true",
      csrf,
    });
    expect(flash(res)).toContain(`unknown item ${privateItem}`);
    expect(h.app.queue.item(privateItem).pinned).toBe(false);
    const mode = await ops.post("/actions/mode", { mode: "continuous", confirm: "true", csrf });
    expect(flash(mode)).toContain("every realm");
  });
});

describe("backlog without JavaScript", () => {
  test("↑ posts a move that reorders the shared queue and leaves running Archon runs alone", async () => {
    const { h, web } = setup();
    await h.app.orchestrator.tick();
    const b = new Browser(web);
    const csrf = await b.csrf("/operator");
    for (const title of ["Synthetic first", "Synthetic second"]) {
      await b.post("/actions/request", { projectId: "cb-demo-docs", title, csrf });
    }
    const [first, second] = await queueIds(b);
    expect(first && second).toBeTruthy();
    const res = await b.post("/actions/queue", {
      type: "move",
      itemId: second as string,
      direction: "up",
      csrf,
    });
    expect(res.status).toBe(303);
    expect((await queueIds(b))[0]).toBe(second as string);
    expect(h.archonPosts()).toEqual([]);
    const history = h.app.queue.history().map((e) => e.command);
    expect(history).toContain("move");
  });

  test("↑ past a neighbour of equal priority passes every item tied with it, the documented limit", async () => {
    const { h, web } = setup();
    await h.app.orchestrator.tick();
    const b = new Browser(web);
    const csrf = await b.csrf("/operator");
    for (const title of ["Synthetic tied first", "Synthetic tied second", "Synthetic tied third"])
      await b.post("/actions/request", { projectId: "cb-demo-docs", title, csrf });
    const [first, second, third] = await queueIds(b);
    await b.post("/actions/queue", {
      type: "move",
      itemId: third as string,
      direction: "up",
      csrf,
    });
    expect(await queueIds(b)).toEqual([third, first, second] as string[]);
    const queue = await (await b.get("/queue")).text();
    for (const direction of ["up", "down"])
      expect(queue).toMatch(
        new RegExp(
          `aria-label="Move Synthetic tied first ${direction}" title="[^"]*every item that shares its priority`,
        ),
      );
  });

  test("a dropped request is named in the change history and the activity feed", async () => {
    const { h, web } = setup();
    const b = new Browser(web);
    const csrf = await b.csrf("/operator");
    await b.post("/actions/request", { projectId: "cb-demo-docs", title: "Synthetic drop", csrf });
    const [id] = await queueIds(b);
    await b.post("/actions/queue", { type: "drop", itemId: id as string, csrf });
    expect(h.app.queue.item(id as string).state).toBe("dropped");
    for (const page of ["/queue", "/activity"]) {
      expect(await (await b.get(page)).text()).toMatch(
        /drop (<a href="\/items\/[^"]+">)?[^<]*(<\/a>)?[^<]*(&quot;|")Synthetic drop(&quot;|")/,
      );
    }
  });

  test("pausing a running item without confirmation is refused and cancels nothing", async () => {
    const { h, web } = setup();
    await h.app.orchestrator.tick();
    const b = new Browser(web);
    const csrf = await b.csrf("/operator");
    await b.post("/actions/request", {
      projectId: "cb-demo-docs",
      title: "Synthetic running",
      csrf,
    });
    const [itemId] = await queueIds(b);
    await b.post("/actions/mode", { mode: "timeboxed", hours: "1", confirm: "true", csrf });
    await b.post("/actions/tick", { csrf });
    expect(h.app.queue.item(itemId as string).state).toBe("active");
    const res = await b.post("/actions/orchestrator", {
      type: "pauseRunning",
      itemId: itemId as string,
      csrf,
    });
    expect(flash(res)).toContain("must be confirmed");
    expect(h.archonPosts().some((a) => a.path.endsWith("/cancel"))).toBe(false);
  });

  test("a GitHub issue is created only when the write permission is granted", async () => {
    const { h, web } = setup();
    const b = new Browser(web);
    const csrf = await b.csrf("/queue");
    const res = await b.post("/actions/request", {
      projectId: "cb-demo-docs",
      title: "Synthetic with issue",
      createIssue: "true",
      csrf,
    });
    expect(flash(res)).toContain("not enabled");
    expect(h.github.writes).toEqual([]);
    expect(await queueIds(b)).toEqual([]);
  });

  test("an invalid request is refused before any GitHub issue is created", async () => {
    const h = harness({ writeToken: true, config: { actions: { createIssues: true } } });
    const b = new Browser(createServer(h.app, { remoteAddress: () => "127.0.0.1" }));
    const csrf = await b.csrf("/queue");
    const invalid: Record<string, string>[] = [
      { projectId: "cb-demo-docs", title: "   " },
      { projectId: "cb-demo-docs", title: "Synthetic", taskClass: "enormous" },
      { projectId: "cb-unknown", title: "Synthetic" },
    ];
    for (const fields of invalid) {
      const res = await b.post("/actions/request", { ...fields, createIssue: "true", csrf });
      expect(flash(res)).not.toBe("");
    }
    expect(h.github.writes).toEqual([]);
    expect(await queueIds(b)).toEqual([]);

    await b.post("/actions/request", {
      projectId: "cb-demo-docs",
      title: "Synthetic with issue",
      createIssue: "true",
      csrf,
    });
    expect(h.github.writes.map((w) => w.path)).toEqual(["/repos/demo-org/demo-docs/issues"]);
    expect(await queueIds(b)).toHaveLength(1);
  });
});

describe("credentials", () => {
  test("no configured secret appears in pages, the database or logs", async () => {
    const out = spyOn(process.stdout, "write");
    const err = spyOn(process.stderr, "write");
    try {
      const { h, web } = setup();
      h.app.sampleHealth();
      await h.app.orchestrator.tick();
      const b = new Browser(web);
      const secret = "synthetic-read-token";
      for (const path of VIEWS) expect(await (await b.get(path)).text()).not.toContain(secret);
      const tables = h.app.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all();
      for (const { name } of tables) {
        const rows = h.app.db.query(`SELECT * FROM ${name}`).all();
        expect(JSON.stringify(rows)).not.toContain(secret);
      }
      const logged = [...out.mock.calls, ...err.mock.calls].map((c) => String(c[0])).join("");
      expect(logged).not.toContain(secret);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});
