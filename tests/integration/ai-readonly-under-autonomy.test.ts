// The AI connectors stay read-only while autonomy is active (plan Part H): continuous mode, the
// dispatcher with a launched run waiting at its Draft gate, the Draft guard on with a flipped
// governed PR, status reports on, imported items with mandate rules, another launcher's run and
// a GitHub rate-limit hold. The AI phase never ticks and never runs the guard, so anything that
// changes is an AI path's doing. SYNTHETIC DATA only.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { syntheticRuns } from "../../mocks/archon-fixtures.ts";
import { signToken } from "../../src/ai/connections.ts";
import {
  CONTRACTS,
  TOOL_NAMES,
  type ToolName,
  untrustedTextSchema,
} from "../../src/ai/contract.ts";
import { mcpServer } from "../../src/ai/mcp.ts";
import { ReadService } from "../../src/ai/service.ts";
import { listLedger } from "../../src/ci/ledger.ts";
import { listDecisions, raiseDecision } from "../../src/orchestrator/decisions.ts";
import { beginIntent, completeIntent } from "../../src/orchestrator/intents.ts";
import { setMode } from "../../src/orchestrator/state.ts";
import {
  applyImport,
  MANDATE_RULE_LABEL,
  parseManifest,
  planImport,
} from "../../src/queue/import-legacy.ts";
import { recordManualReading, setStrategyMode } from "../../src/scheduler/capacity.ts";
import { audit, ORCHESTRATOR, recentAudit } from "../../src/store/audit.ts";
import { sha256Hex } from "../../src/web/auth.ts";
import { ReadModel } from "../../src/web/data.ts";
import { createServer } from "../../src/web/server.ts";
import { connect, envelopeOf, OPERATOR, tokenOf } from "../fixtures/ai.ts";
import { Browser, flash } from "../fixtures/browser.ts";
import { harness, SYNTHETIC_PROJECTS } from "../fixtures/harness.ts";

const PUBLIC = "https://amc.example.com";
const LOCAL = "http://127.0.0.1:4310";
/** How an assistant on the same Docker or internal network, such as Open WebUI, addresses it. */
const INTERNAL = "http://mission-control:4310";
const EXPOSURES = {
  external: { base: PUBLIC, http: { exposure: "external", publicUrl: PUBLIC } },
  internal: {
    base: INTERNAL,
    http: { exposure: "internal", internalHosts: ["mission-control:4310"], publicUrl: PUBLIC },
  },
} as const;
type Exposure = keyof typeof EXPOSURES;
const LOGINS = {
  ops: "synthetic-h-operator-login",
  biz: "synthetic-h-business-login",
  priv: "synthetic-h-private-login",
};
const MANIFEST = join(import.meta.dir, "../fixtures/legacy-import/manifest.json");
const DRAFT_GATE = { message: "Take the pull request out of Draft?", options: ["ready", "finish"] };
/** Seeded in the mock GitHub as a non-Draft PR on demo-web. */
const GOVERNED_BRANCH = "archon/task-dark-mode";

/** Mission Control with every autonomous part A–G and K switched on and something pending for each. */
async function activeAutonomy(exposure: Exposure = "external") {
  const h = harness({
    writeToken: true,
    config: {
      auth: {
        mode: "token",
        users: [
          {
            name: "ops",
            role: "operator",
            tokenSha256: sha256Hex(LOGINS.ops),
            realms: ["private", "business"],
          },
          {
            name: "biz-ops",
            role: "operator",
            tokenSha256: sha256Hex(LOGINS.biz),
            realms: ["business"],
          },
        ],
      },
      ai: { rateLimitPerMinute: 600, http: EXPOSURES[exposure].http },
      actions: { enforceDraft: true, statusReports: true },
      orchestrator: { holdForeignLaunches: true, recovery: { autoAdopt: true } },
      quota: {
        windows: [
          { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
        ],
      },
      projects: SYNTHETIC_PROJECTS.map((p) =>
        p.codebaseId === "cb-demo-docs"
          ? { ...p, mandate: { restrictedKeywords: ["ETL"] } }
          : p.codebaseId === "cb-demo-web"
            ? { ...p, statusIssue: 40 }
            : p,
      ),
    },
  });
  h.archon.runs.length = 0;
  const create = (title: string, projectId: string, branch?: string) => {
    const id = h.app.queue.apply(
      { type: "create", projectId, title, taskClass: "light", ...(branch ? { branch } : {}) },
      OPERATOR,
    ) as string;
    h.advance(1_000);
    return id;
  };

  const importContext = { db: h.app.db, config: h.app.config, queue: h.app.queue, now: h.now() };
  applyImport(
    planImport(parseManifest(readFileSync(MANIFEST, "utf8")), MANIFEST, importContext),
    importContext,
    { name: "amc import-legacy", kind: "operator" },
  );
  const imported = h.app.queue.items().map((i) => i.id);
  const launched = create("Fix the synthetic changelog", "cb-demo-docs");
  create("Universal ETL loader", "cb-demo-docs");
  const held = create("Fix the synthetic footer", "cb-demo-docs");
  const web = create("Fix the synthetic search box", "cb-demo-web");

  // The Draft guard restores the seeded governed PR once, so it is provably on and writing.
  const governed = create("Synthetic dark mode", "cb-demo-web", GOVERNED_BRANCH);
  completeIntent(
    h.app.db,
    beginIntent(h.app.db, "launch", { itemId: governed }, {}, ORCHESTRATOR, h.now()),
    "accepted",
    {},
    h.now(),
  );
  const guard = h.app.guard;
  if (!guard) throw new Error("no Draft guard");
  await guard.runOnce();
  expect(h.github.writes.some((w) => w.path === "/graphql")).toBe(true);

  setStrategyMode(h.app.db, "maximize-included-usage", OPERATOR, h.now());
  recordManualReading(
    h.app.db,
    h.app.config,
    { windowId: "five-hour", used: 10, resetAt: new Date(h.now() + 3_600_000).toISOString() },
    OPERATOR,
    h.now(),
  );
  setMode(h.app.db, { mode: "continuous", confirm: true }, OPERATOR, h.app.config, h.now());
  h.app.sampleHealth();
  expect((await h.app.orchestrator.tick()).launched).toBe(web);
  h.advance(30_000);
  expect((await h.app.orchestrator.tick()).launched).toBe(launched);

  // Another launcher's run holds demo-docs; GitHub's secondary limit holds every launch.
  const [template] = syntheticRuns(h.now());
  if (!template) throw new Error("fixture missing");
  h.archon.runs.push({
    ...template,
    id: "run-chat-h",
    codebase_id: "cb-demo-docs",
    status: "running",
    started_at: new Date(h.now()).toISOString(),
    completed_at: null,
    user_message: "started by a chat session",
  });
  h.github.failures.push({
    path: /\/pulls$/,
    status: 403,
    body: { message: "You have exceeded a secondary rate limit. Please wait a few minutes." },
  });
  h.advance(30_000);
  await h.app.orchestrator.tick();

  // Pending for the next tick and guard run, which the AI phase never triggers: a "finish"
  // answer, a status comment on the finished run, a Draft restore.
  await h.archon.app.request(`/__mock/runs/${h.app.queue.item(web).currentRunId}/finish`, {
    method: "POST",
    body: "{}",
  });
  const run = h.archon.runs.find((r) => r.id === h.app.queue.item(launched).currentRunId);
  if (!run) throw new Error("no launched run");
  run.status = "paused";
  run.gate = DRAFT_GATE;
  const pull = h.github.pulls.get("demo-org/demo-web")?.find((p) => p.head.ref === GOVERNED_BRANCH);
  if (!pull) throw new Error("no governed PR");
  pull.draft = false;

  // One recovery log entry in each realm.
  audit(h.app.db, ORCHESTRATOR, "recovery.abandon", run.id, "refused", {
    projectId: "cb-demo-docs",
    class: "orphaned",
    classEvidence: ["owner unreachable"],
    reason: "no backup possible: synthetic",
  });
  const webRun = h.app.queue.item(web).currentRunId ?? "";
  audit(h.app.db, OPERATOR, "recovery.cancel", webRun, "ok", {
    projectId: "cb-demo-web",
    class: "active",
    classEvidence: ["owner reachable"],
    backup: `/data/recovery/${webRun}/2026-06-01T10-00-00-000Z`,
    manifestSha256: "b".repeat(64),
  });

  const state = h.app.orchestrator.view();
  expect(
    state.entries
      .find((e) => e.item.id === held)
      ?.blockers.map((r) => r.text)
      .join(" "),
  ).toContain("another launcher (");
  expect(h.app.orchestrator.launchBlockers().join(" ")).toContain("rate-limit hold");
  expect(guard.status()).toBe("active");

  return { h, imported, launched, held, web, runId: run.id };
}

const ARGS = (runId: string): Record<ToolName, Record<string, string>> => ({
  list_projects: {},
  get_project_status: { project: "cb-demo-docs" },
  list_active_runs: {},
  get_run_progress: { run: runId },
  get_backlog: {},
  get_pending_decisions: {},
  get_recent_reports: {},
  get_host_health: {},
  get_resource_usage: {},
  get_ci_status: {},
  get_autonomy_status: {},
  get_capacity: {},
  get_recovery_log: {},
  get_pr_hygiene: {},
});
const INVALID = { unexpected: "merge_pr" };
/** Every page a realm-limited operator can open without a parameter. */
const PAGES = [
  "/",
  "/management",
  "/activity",
  "/developer",
  "/ci",
  "/capacity",
  "/pr-hygiene",
  "/decisions",
  "/queue",
  "/health",
  "/operator",
  "/health/runbook",
  "/recovery",
  "/ai",
];

async function signIn(web: ReturnType<typeof createServer>, token: string): Promise<Browser> {
  const login = await web.request(`${LOCAL}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }).toString(),
  });
  expect(login.status).toBe(303);
  const browser = new Browser(web);
  browser.cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return browser;
}

function tables(h: ReturnType<typeof harness>): string[] {
  return h.app.db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    )
    .all()
    .map((t) => t.name);
}

/** Every row of every table but the audit log, as `SELECT *` returns it. */
function dump(h: ReturnType<typeof harness>): Record<string, string> {
  return Object.fromEntries(
    tables(h)
      .filter((t) => t !== "audit_log")
      .map((t) => [
        t,
        JSON.stringify(
          h.app.db
            .query(
              t === "sqlite_sequence"
                ? "SELECT * FROM sqlite_sequence WHERE name != 'audit_log' ORDER BY name"
                : `SELECT * FROM "${t}" ORDER BY rowid`,
            )
            .all(),
        ),
      ]),
  );
}

async function mcpHttp(
  web: ReturnType<typeof createServer>,
  token: string,
  name: string,
  args: unknown,
  base = PUBLIC,
) {
  const res = await web.request(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const body = res.headers.get("content-type")?.includes("text/event-stream")
    ? (text
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? "null")
    : text;
  expect(res.status, `${name} over /mcp`).toBe(200);
  return (JSON.parse(body) as { result: { structuredContent: unknown } }).result.structuredContent;
}

/**
 * Walks an envelope: every string that carries a marker must sit inside an untrusted-text
 * object. Returns the untrusted texts it met.
 */
function expectOnlyUntrusted(envelope: unknown, markers: string[], where: string): string[] {
  const texts: string[] = [];
  const walk = (v: unknown, path: string): void => {
    if (typeof v === "string") {
      for (const m of markers) expect(v, `${where} ${path}`).not.toContain(m);
    } else if (Array.isArray(v)) {
      for (const [i, x] of v.entries()) walk(x, `${path}.${i}`);
    } else if (v && typeof v === "object") {
      const t = untrustedTextSchema.safeParse(v);
      if (t.success) texts.push(t.data.text);
      else for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    }
  };
  walk(envelope, "");
  return texts;
}

describe("AI connectors under active autonomy", () => {
  test.each(Object.keys(EXPOSURES) as Exposure[])(
    "no AI path reaches a write while autonomy is active, %s exposure",
    async (exposure) => {
      const { base } = EXPOSURES[exposure];
      const { h, launched, runId } = await activeAutonomy(exposure);
      const web = createServer(h.app, { remoteAddress: () => "127.0.0.1" });
      const service = new ReadService(h.app);
      const http = connect(h);
      const oauth = connect(h, { auth: "oauth", redirectUris: [`${PUBLIC}/callback`] });
      const stdio = connect(h, { transport: "stdio" });
      const staticToken = tokenOf(http.secret);
      const stdioToken = tokenOf(stdio.secret);
      const accessToken = signToken(h.app.db, {
        k: "at",
        c: oauth.connection.id,
        exp: h.now() + 600_000,
      });
      const args = ARGS(runId);
      // Internal hosts serve token connections only; OAuth stays on the public URL.
      const mcpTokens = exposure === "internal" ? [staticToken] : [staticToken, accessToken];
      if (exposure === "internal")
        expect(
          (
            await web.request(`${base}/mcp`, {
              method: "POST",
              headers: { authorization: `Bearer ${accessToken}` },
            })
          ).status,
        ).toBe(401);

      const auditBefore = recentAudit(h.app.db, 100_000);
      const before = dump(h);
      const archonPosts = h.archonPosts().length;
      const githubWrites = h.github.writes.length;
      let toolCalls = 0;

      for (const name of TOOL_NAMES) {
        for (const input of [args[name], INVALID]) {
          const valid = input !== INVALID;
          const a = await service.call(http.connection.id, name, input, "read-api");
          expect(a.ok, `read-api ${name} ${valid}`).toBe(valid);

          const query = new URLSearchParams(input).toString();
          const b = await web.request(
            `${base}/api/read/v1/tools/${name}${query ? `?${query}` : ""}`,
            {
              headers: { authorization: `Bearer ${staticToken}` },
            },
          );
          expect(b.status, `/api/read/v1 ${name} ${valid}`).toBe(valid ? 200 : 400);

          for (const token of mcpTokens) {
            const c = await mcpHttp(web, token, name, input, base);
            expect(JSON.stringify(c)).toContain(valid ? '"data"' : '"invalid_input"');
          }
          toolCalls += 2 + mcpTokens.length;
        }
        for (const method of ["POST", "PUT", "DELETE"]) {
          const refused = await web.request(`${base}/api/read/v1/tools/${name}`, {
            method,
            headers: { authorization: `Bearer ${staticToken}` },
          });
          expect(refused.status, `${method} ${name}`).toBe(405);
        }
      }

      const [server, client] = InMemoryTransport.createLinkedPair();
      await mcpServer(service, stdio.connection.id, "mcp-stdio").connect(server);
      const mcp = new Client({ name: "synthetic-client", version: "0.0.1" });
      await mcp.connect(client);
      for (const name of TOOL_NAMES)
        for (const input of [args[name], INVALID]) {
          const r = await mcp.callTool({ name, arguments: input });
          expect(Boolean(r.isError), `stdio ${name}`).toBe(input === INVALID);
          toolCalls++;
        }
      await mcp.close();

      // An AI credential is not a dashboard session: every other route refuses it.
      const item = `/items/${launched}`;
      const routes = web.routes.filter(
        (r) => r.method !== "ALL" && !/^\/(mcp|api\/read|\.well-known)/.test(r.path),
      );
      expect(routes.filter((r) => r.method === "POST").length).toBeGreaterThan(15);
      for (const token of [staticToken, accessToken, stdioToken])
        for (const r of routes) {
          if (
            r.method === "GET" &&
            ["/healthz", "/static/app.css", "/static/client.js", "/login"].includes(r.path)
          )
            continue;
          const path = r.path.replace("/items/:id", item).replace(/:\w+/, "x");
          const res = await web.request(`${base}${path}`, {
            method: r.method,
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/x-www-form-urlencoded",
            },
            ...(r.method === "POST"
              ? {
                  body: new URLSearchParams({
                    csrf: token,
                    confirm: "true",
                    mode: "disabled",
                    engaged: "true",
                    type: "cancel",
                    itemId: launched,
                    runId,
                    grant_type: "refresh_token",
                    refresh_token: token,
                  }).toString(),
                }
              : {}),
          });
          const location = res.headers.get("location") ?? "";
          expect(
            [401, 403].includes(res.status) ||
              (res.status === 400 && path === "/oauth/token") ||
              (res.status === 303 && location.startsWith("/login")),
            `${r.method} ${path}: ${res.status} ${location}`,
          ).toBe(true);
        }

      expect(h.archonPosts().length).toBe(archonPosts);
      expect(h.github.writes.length).toBe(githubWrites);
      expect(dump(h)).toEqual(before);
      const auditAfter = recentAudit(h.app.db, 100_000);
      const added = auditAfter.slice(0, auditAfter.length - auditBefore.length);
      expect(auditAfter.slice(added.length)).toEqual(auditBefore);
      expect(added.filter((e) => e.action.startsWith("ai.tool.")).length).toBe(toolCalls);
      for (const e of added) {
        expect(e.action, JSON.stringify(e)).toMatch(
          /^(ai\.tool\.|ai\.auth$|ai\.oauth\.token$|login$)/,
        );
        if (!e.action.startsWith("ai.tool.")) expect(e.outcome).toBe("refused");
      }

      // What was pending still happens, on the dispatcher's and the guard's own turn.
      h.github.failures.length = 0;
      h.advance(20 * 60_000);
      await h.app.orchestrator.tick();
      await h.app.guard?.runOnce();
      expect(h.archonPosts().map((p) => p.path)).toContain(`/api/workflows/runs/${runId}/answer`);
      expect(h.github.writes.slice(githubWrites).map((w) => w.path)).toEqual(
        expect.arrayContaining(["/repos/demo-org/demo-web/issues/40/comments", "/graphql"]),
      );
    },
  );

  test("mandate rules, imported text and decision text reach an assistant only as untrusted-text", async () => {
    const { h, runId } = await activeAutonomy();
    const service = new ReadService(h.app);
    const { connection } = connect(h);
    const args = ARGS(runId);
    const rule = "demo-api only outside the Data & Analytics area";
    const verbatim = "Keep the synthetic default of 60 requests per minute";
    const markers = [
      MANDATE_RULE_LABEL,
      rule,
      "mandate (",
      "s mandate",
      "Workstream C",
      "AP-2",
      verbatim,
      "Imported ",
      "Operator decision of",
      "Universal ETL loader",
      "another launcher",
      "chat session",
    ];
    const seen: string[] = [];
    const listArgs = { limit: "50" };
    for (const name of TOOL_NAMES) {
      const input = CONTRACTS[name].paged ? { ...args[name], ...listArgs } : args[name];
      const out = await service.call(connection.id, name, input, "read-api");
      expect(out.ok, name).toBe(true);
      seen.push(...expectOnlyUntrusted(out.envelope, markers, name));
    }
    const all = seen.join("\n");
    // Stored rules and verbatim operator decisions reach no tool today; the markers above keep
    // them out of plain fields should one start to carry them.
    for (const expected of [
      "mandate (refused)",
      "mandate (needs confirmation)",
      "Workstream C",
      "Imported from",
      "stays UNVERIFIED",
      "another launcher",
    ])
      expect(all, expected).toContain(expected);
  });

  test("realm filtering holds for /items/:id, the guard status, the holds and imported items", async () => {
    const { h, imported, held, web: webItem } = await activeAutonomy();
    const web = createServer(h.app, { remoteAddress: () => "127.0.0.1" });
    const biz = await signIn(web, LOGINS.biz);
    const hidden = imported.filter((id) => h.app.queue.item(id).projectId !== "cb-demo-web");
    expect(hidden.length).toBeGreaterThan(0);
    for (const id of [held, ...hidden])
      expect((await biz.get(`${LOCAL}/items/${id}`)).status, id).toBe(404);
    expect((await biz.get(`${LOCAL}/items/${webItem}`)).status).toBe(200);
    const operatorPage = await (await biz.get(`${LOCAL}/operator`)).text();
    for (const leak of ["demo-org/demo-api", "demo-org/demo-docs", "run-chat-h"])
      expect(operatorPage, leak).not.toContain(leak);

    const business = new ReadModel(h.app, {
      name: "biz-ops",
      role: "operator",
      realms: ["business"],
    });
    const everyone = new ReadModel(h.app, {
      name: "ops",
      role: "operator",
      realms: ["private", "business"],
    });
    expect(Object.keys(everyone.draftGuard().state.lastObserved)).toContain("demo-org/demo-api");
    expect(Object.keys(business.draftGuard().state.lastObserved)).toEqual(["demo-org/demo-web"]);
    expect(business.itemTrace(held)).toBeNull();
    for (const id of hidden) expect(business.itemTrace(id), id).toBeNull();
    expect(everyone.itemTrace(held)?.waiting.join(" ")).toContain("another launcher (");

    const service = new ReadService(h.app);
    const scoped = connect(h, { scopes: ["cb-demo-web"] }).connection;
    const titles = h.app.queue
      .items()
      .filter((i) => i.projectId !== "cb-demo-web")
      .map((i) => i.title);
    const args = {
      ...ARGS(h.app.queue.item(webItem).currentRunId ?? ""),
      get_project_status: { project: "cb-demo-web" },
    };
    for (const name of TOOL_NAMES) {
      const input = CONTRACTS[name].paged ? { ...args[name], limit: "50" } : args[name];
      const out = await service.call(scoped.id, name, input, "read-api");
      expect(out.ok, name).toBe(true);
      const text = JSON.stringify(out.envelope);
      for (const leak of [
        "cb-demo-api",
        "cb-demo-docs",
        "demo-org/demo-api",
        "demo-org/demo-docs",
        "run-chat-h",
        "another launcher",
        MANDATE_RULE_LABEL,
        ...titles,
      ])
        expect(text, `${name} leaks ${leak}`).not.toContain(leak);
    }
    const recovery = envelopeOf(
      CONTRACTS.get_recovery_log,
      (await service.call(scoped.id, "get_recovery_log", {}, "read-api")).envelope,
    );
    expect(recovery.data.entries.map((e) => [e.project, e.action])).toEqual([
      ["cb-demo-web", "cancel"],
    ]);
    const everyRealm = envelopeOf(
      CONTRACTS.get_recovery_log,
      (await service.call(connect(h).connection.id, "get_recovery_log", {}, "read-api")).envelope,
    );
    expect(everyRealm.data.entries.map((e) => e.project)).toEqual(["cb-demo-web", "cb-demo-docs"]);
    const bizRecovery = await (await biz.get(`${LOCAL}/recovery`)).text();
    expect(bizRecovery).toContain(h.app.queue.item(webItem).currentRunId ?? "");
    expect(bizRecovery).not.toContain("cb-demo-docs");
    const backlog = envelopeOf(
      CONTRACTS.get_backlog,
      (await service.call(scoped.id, "get_backlog", {}, "read-api")).envelope,
    );
    expect(backlog.data.items.length).toBeGreaterThan(0);
    for (const i of backlog.data.items) expect(i.project).toBe("cb-demo-web");
  });
});

describe("instance-wide decisions under realm separation", () => {
  test("a realm-limited user and AI connection never read another realm's repository, run or error", async () => {
    const h = harness({
      writeToken: true,
      config: {
        auth: {
          mode: "token",
          users: [
            {
              name: "ops",
              role: "operator",
              tokenSha256: sha256Hex(LOGINS.ops),
              realms: ["private", "business"],
            },
            {
              name: "biz-ops",
              role: "operator",
              tokenSha256: sha256Hex(LOGINS.biz),
              realms: ["business"],
            },
          ],
        },
        actions: { enforceDraft: true },
        quota: {
          windows: [
            { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
          ],
        },
      },
    });
    const privateError = "synthetic outage of a private repository";
    h.github.failures.push({
      path: /demo-api\/pulls$/,
      status: 503,
      body: { message: privateError },
    });
    const guard = h.app.guard;
    if (!guard) throw new Error("no Draft guard");
    await guard.runOnce();
    h.advance(121_000);
    await guard.runOnce();
    const [template] = syntheticRuns(h.now());
    if (!template) throw new Error("fixture missing");
    h.archon.runs.length = 0;
    h.archon.runs.push({ ...template, id: "run-limit-private", codebase_id: "cb-demo-docs" });
    h.archon.usageLimits = [{ runId: "run-limit-private", workflow: "synthetic" }];
    await h.app.orchestrator.tick();

    const web = createServer(h.app, { remoteAddress: () => "127.0.0.1" });
    const ops = await signIn(web, LOGINS.ops);
    const opsDecisions = await (await ops.get(`${LOCAL}/decisions`)).text();
    expect(opsDecisions).toContain("The Draft guard is failing");
    expect(opsDecisions).toContain("5-hour window is exhausted");
    expect(await (await ops.get(`${LOCAL}/operator`)).text()).toContain(privateError);
    expect(await (await ops.get(`${LOCAL}/capacity`)).text()).toContain(
      "Archon run run-limit-private hit a usage limit",
    );

    const leaks = ["demo-org/demo-api", "demo-org/demo-docs", privateError, "run-limit-private"];
    const biz = await signIn(web, LOGINS.biz);
    const bizDecisions = await (await biz.get(`${LOCAL}/decisions`)).text();
    expect(bizDecisions).toContain("The Draft guard is failing");
    expect(bizDecisions).toContain("5-hour window is exhausted");
    expect(await (await biz.get(`${LOCAL}/operator`)).text()).toContain(
      "It concerns none of your repositories.",
    );
    expect(await (await biz.get(`${LOCAL}/capacity`)).text()).toContain(
      "An Archon run in another realm hit a usage limit",
    );
    for (const path of PAGES) {
      const page = await biz.get(`${LOCAL}${path}`);
      expect(page.status, path).toBe(200);
      const text = await page.text();
      for (const leak of leaks) expect(text, `${path} leaks ${leak}`).not.toContain(leak);
    }

    const service = new ReadService(h.app);
    const scoped = connect(h, { scopes: ["cb-demo-web"] }).connection;
    const decisions = envelopeOf(
      CONTRACTS.get_pending_decisions,
      (await service.call(scoped.id, "get_pending_decisions", {}, "read-api")).envelope,
    );
    expect(decisions.data.decisions.map((d) => d.title.text)).toContain(
      "The Draft guard is failing",
    );
    const args = { ...ARGS(""), get_project_status: { project: "cb-demo-web" } };
    for (const name of TOOL_NAMES) {
      if (name === "get_run_progress") continue;
      const out = await service.call(scoped.id, name, args[name], "read-api");
      expect(out.ok, name).toBe(true);
      const text = JSON.stringify(out.envelope);
      for (const leak of leaks) expect(text, `${name} leaks ${leak}`).not.toContain(leak);
    }
  });
});

describe("references across realms", () => {
  const auth = {
    mode: "token" as const,
    users: [
      {
        name: "ops",
        role: "operator" as const,
        tokenSha256: sha256Hex(LOGINS.ops),
        realms: ["private", "business"],
      },
      {
        name: "biz-ops",
        role: "operator" as const,
        tokenSha256: sha256Hex(LOGINS.biz),
        realms: ["business"],
      },
      {
        name: "priv-ops",
        role: "operator" as const,
        tokenSha256: sha256Hex(LOGINS.priv),
        realms: ["private"],
      },
    ],
  };
  /** A user and an AI connection limited to one realm, and a project of that realm. */
  const BUSINESS = { login: LOGINS.biz, project: "cb-demo-web" };
  const PRIVATE = { login: LOGINS.priv, project: "cb-demo-api" };
  const readers = (h: ReturnType<typeof harness>) => ({
    everyone: new ReadModel(h.app, { name: "ops", role: "operator", realms: "all" }),
    business: new ReadModel(h.app, { name: "biz-ops", role: "operator", realms: ["business"] }),
    private: new ReadModel(h.app, { name: "priv-ops", role: "operator", realms: ["private"] }),
  });

  /** Every page and read tool the reader reaches, checked for `leaks`. */
  async function expectNoLeaks(
    h: ReturnType<typeof harness>,
    reader: typeof BUSINESS,
    leaks: string[],
    paths: string[],
  ) {
    const web = createServer(h.app, { remoteAddress: () => "127.0.0.1" });
    const browser = await signIn(web, reader.login);
    for (const path of [...PAGES, ...paths]) {
      const page = await browser.get(`${LOCAL}${path}`);
      expect(page.status, path).toBe(200);
      const text = await page.text();
      for (const leak of leaks) expect(text, `${path} leaks ${leak}`).not.toContain(leak);
    }
    const service = new ReadService(h.app);
    const scoped = connect(h, { scopes: [reader.project] }).connection;
    const args = { ...ARGS(""), get_project_status: { project: reader.project } };
    for (const name of TOOL_NAMES) {
      if (name === "get_run_progress") continue;
      const out = await service.call(scoped.id, name, args[name], "read-api");
      expect(out.ok, name).toBe(true);
      const text = JSON.stringify(out.envelope);
      for (const leak of leaks) expect(text, `${name} leaks ${leak}`).not.toContain(leak);
    }
    return { browser, service, scoped };
  }

  test("a business item waiting for private work names neither that work nor its CI head in the business realm", async () => {
    const h = harness({ config: { auth } });
    const create = (title: string, projectId: string, extra: Record<string, unknown> = {}) =>
      h.app.queue.apply({ type: "create", projectId, title, ...extra }, OPERATOR) as string;
    const ciDep = create("Synthetic private headers", "cb-demo-api", {
      branch: "archon/task-validate-headers",
    });
    const openDep = create("Synthetic private backlog item", "cb-demo-docs");
    h.app.queue.apply({ type: "pause", itemId: openDep, paused: true }, OPERATOR);
    const afterCi = create("Synthetic business after CI", "cb-demo-web", {
      taskClass: "light",
      dependsOn: [ciDep],
    });
    const afterOpen = create("Synthetic business after backlog", "cb-demo-web", {
      taskClass: "light",
      dependsOn: [openDep],
    });
    setMode(
      h.app.db,
      { mode: "timeboxed", until: new Date(h.now() + 3_600_000).toISOString() },
      OPERATOR,
      h.app.config,
      h.now(),
    );
    expect((await h.app.orchestrator.tick()).launched).toBe(ciDep);
    const runId = h.app.queue.item(ciDep).currentRunId as string;
    await h.archon.app.request(`/__mock/runs/${runId}/finish`, { method: "POST", body: "{}" });
    expect((await h.app.orchestrator.tick()).launched).toBeNull();
    expect(h.app.queue.item(ciDep).state).toBe("done");
    const [unverified] = listLedger(h.app.db, { statuses: ["unverified"] });
    const sha = unverified?.headSha.slice(0, 7) ?? "";
    expect(sha).toHaveLength(7);

    const { everyone, business } = readers(h);
    const waiting = (model: ReadModel, id: string) =>
      model.itemTrace(id)?.waiting.join(" ") ?? "no trace";
    expect(waiting(everyone, afterCi)).toContain(
      `waits for external CI of ${ciDep} "Synthetic private headers" (${sha}: `,
    );
    expect(waiting(everyone, afterOpen)).toContain(
      `waits for ${openDep} "Synthetic private backlog item" (queued)`,
    );
    expect(waiting(business, afterCi)).toContain("waits for external CI of an item you cannot see");
    expect(waiting(business, afterOpen)).toContain("waits for an item you cannot see");

    const leaks = [
      ciDep,
      openDep,
      "Synthetic private headers",
      "Synthetic private backlog item",
      sha,
    ];
    const {
      browser: biz,
      service,
      scoped,
    } = await expectNoLeaks(h, BUSINESS, leaks, [
      `/items/${afterCi}`,
      `/items/${afterOpen}`,
      "/api/queue",
    ]);
    expect(await (await biz.get(`${LOCAL}/queue`)).text()).toContain(
      "waits for an item you cannot see",
    );
    const backlog = envelopeOf(
      CONTRACTS.get_backlog,
      (await service.call(scoped.id, "get_backlog", {}, "read-api")).envelope,
    );
    expect(backlog.data.items.flatMap((i) => i.waiting.map((w) => w.text))).toEqual(
      expect.arrayContaining([
        "waits for external CI of an item you cannot see",
        "waits for an item you cannot see",
      ]),
    );
    const start = await biz.post(`${LOCAL}/actions/orchestrator`, {
      type: "start",
      itemId: afterOpen,
      csrf: await biz.csrf(`${LOCAL}/queue`),
    });
    expect(flash(start)).toContain("cannot start now: waits for an item you cannot see");
    expect(flash(start)).not.toContain(openDep);
  });

  test("an owner's Actions budget alert and figures reach only readers who see all of its projects", async () => {
    const h = harness({
      config: {
        auth,
        quota: {
          windows: [
            { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
          ],
          githubActions: { enforce: true },
        },
        ci: { accounts: { "demo-org": { includedMinutes: 1000 } } },
      },
    });
    h.github.ci.usage["demo-org"] = [
      {
        date: "2026-06-01",
        product: "actions",
        sku: "actions_linux",
        quantity: 920,
        unitType: "minutes",
        grossAmount: 7.36,
        discountAmount: 7.36,
        netAmount: 0,
      },
    ];
    setStrategyMode(h.app.db, "conservative", OPERATOR, h.now());
    recordManualReading(
      h.app.db,
      h.app.config,
      { windowId: "five-hour", used: 10 },
      OPERATOR,
      h.now(),
    );
    const held = h.app.queue.apply(
      {
        type: "create",
        projectId: "cb-demo-web",
        title: "Synthetic business build",
        taskClass: "light",
      },
      OPERATOR,
    ) as string;
    await h.app.orchestrator.tick();
    h.advance(16 * 60_000);
    await h.app.orchestrator.tick();
    const title = "demo-org: 90% of the Actions included minutes reached";
    expect(
      listDecisions(h.app.db, { status: "open" }).filter((d) => d.category === "ci-budget"),
    ).toMatchObject([{ title, projectId: null, owner: "demo-org" }]);

    const { everyone, business, private: priv } = readers(h);
    const reasons = (model: ReadModel) =>
      model
        .capacity()
        .items.find((i) => i.itemId === held)
        ?.reasons.join(" ") ?? "no item";
    expect(reasons(everyone)).toContain(
      "GitHub Actions demo-org: 920 of 1000 included minutes used",
    );
    expect(reasons(business)).toContain(
      "GitHub Actions demo-org: included minutes would run out (its figures span projects you cannot see)",
    );
    expect(everyone.decisions({ status: "open" }).map((d) => d.title)).toContain(title);
    // The alert was filed under demo-org's first project, demo-api, so a private reader read it.
    for (const model of [business, priv])
      expect(model.decisions({ status: "open" }).map((d) => d.title)).not.toContain(title);
    const web = createServer(h.app, { remoteAddress: () => "127.0.0.1" });
    const ops = await signIn(web, LOGINS.ops);
    expect(await (await ops.get(`${LOCAL}/decisions`)).text()).toContain(title);

    const figures = ["90% of the Actions", "920"];
    await expectNoLeaks(h, BUSINESS, figures, [`/items/${held}`, "/api/queue"]);
    await expectNoLeaks(h, PRIVATE, figures, ["/api/queue"]);
    const service = new ReadService(h.app);
    const decisions = envelopeOf(
      CONTRACTS.get_pending_decisions,
      (await service.call(connect(h).connection.id, "get_pending_decisions", {}, "read-api"))
        .envelope,
    );
    expect(decisions.data.decisions.map((d) => d.title.text)).toContain(title);
  });

  test("dismissing an owner's budget alert is audited for exactly the readers of the alert", async () => {
    const h = harness({
      config: {
        projects: [
          ...SYNTHETIC_PROJECTS,
          {
            ...SYNTHETIC_PROJECTS[0],
            codebaseId: "cb-lab",
            name: "lab",
            repo: "lab-org/lab",
            realm: "lab",
          },
        ],
      },
    });
    const alert = raiseDecision(
      h.app.db,
      { kind: "operator", category: "ci-budget", owner: "demo-org", title: "t", why: "w" },
      h.now(),
    );
    await h.app.orchestrator.operatorAction(
      { type: "dismissDecision", decisionId: alert?.id ?? "", note: "" },
      OPERATOR,
    );
    const dismissals = (realms: string[]) =>
      new ReadModel(h.app, { name: "r", role: "operator", realms })
        .audit()
        .filter((a) => a.action === "decision.dismiss")
        .map((a) => a.target);
    // Sees every demo-org project but not lab-org's, so the read model filters its audit.
    expect(dismissals(["private", "business"])).toEqual([alert?.id ?? "missing"]);
    expect(dismissals(["business"])).toEqual([]);
    expect(dismissals(["private"])).toEqual([]);
  });
});
