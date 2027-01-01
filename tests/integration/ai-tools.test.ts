import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { authenticateBearer, signToken } from "../../src/ai/connections.ts";
import {
  CONTRACTS,
  errorEnvelopeSchema,
  NOTICE,
  successEnvelopeSchema,
  TOOL_NAMES,
  type ToolName,
  untrustedTextSchema,
} from "../../src/ai/contract.ts";
import { mcpServer } from "../../src/ai/mcp.ts";
import type { UntrustedText } from "../../src/ai/sanitize.ts";
import { ReadService } from "../../src/ai/service.ts";
import { READ_TOOLS } from "../../src/ai/tools.ts";
import { raiseDecision } from "../../src/orchestrator/decisions.ts";
import { writeCompletionReport } from "../../src/orchestrator/reports.ts";
import { recordManualReading, setStrategyMode } from "../../src/scheduler/capacity.ts";
import { audit } from "../../src/store/audit.ts";
import {
  connect,
  envelopeOf,
  type Harness,
  INJECTION,
  OPERATOR,
  RLO,
  tokenOf,
  ZWSP,
} from "../fixtures/ai.ts";
import { harness, SYNTHETIC_PROJECTS } from "../fixtures/harness.ts";

const ARGS: Record<ToolName, Record<string, unknown>> = {
  list_projects: {},
  get_project_status: { project: "cb-demo-api" },
  list_active_runs: {},
  get_run_progress: { run: "run-api-0001" },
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
};

async function ready(config: Record<string, unknown> = {}) {
  const h = harness({ config: { ai: { rateLimitPerMinute: 600 }, ...config } });
  h.app.sampleHealth();
  await h.app.orchestrator.tick();
  return { h, service: new ReadService(h.app) };
}

function create(h: Harness, title: string, projectId = "cb-demo-api"): string {
  return h.app.queue.apply({ type: "create", projectId, title }, OPERATOR) as string;
}

describe("read tools", () => {
  test("every tool answers with a schema-valid envelope, sources and fetchedAt", async () => {
    const { h, service } = await ready();
    const { connection } = connect(h);
    for (const name of TOOL_NAMES) {
      const out = await service.call(connection.id, name, ARGS[name], "read-api");
      expect(out.ok, name).toBe(true);
      const contract = CONTRACTS[name];
      const envelope = successEnvelopeSchema(contract.data, contract.paged).parse(out.envelope);
      expect(envelope.sources.length, name).toBeGreaterThan(0);
      for (const s of envelope.sources) expect(s).toHaveProperty("fetchedAt");
      expect(envelope.notice).toBe(NOTICE);
    }
  });

  test("tools report what they read: host health, autonomy, billed vs estimated", async () => {
    const { h, service } = await ready({ billing: { monthlyUsd: 200, label: "synthetic plan" } });
    const { connection } = connect(h);
    const read = async (name: ToolName, args: Record<string, unknown> = {}) =>
      (await service.call(connection.id, name, args, "read-api")).envelope;
    const health = envelopeOf(CONTRACTS.get_host_health, await read("get_host_health")).data.sample;
    expect(health?.cpu).toEqual({ cores: 8, coresScope: "host", load1: 1 });
    expect(health?.memory).toMatchObject({ availableMiB: 12288, scope: "host" });
    expect(health?.pids).toMatchObject({
      current: 300,
      max: 8192,
      scope: "archon-cgroup",
      maxScope: "archon-cgroup",
    });
    expect(health?.hostPids).toEqual({ current: 900, max: 4_194_304 });
    expect(health?.processes).toMatchObject({ zombies: 0, scope: "host" });
    expect(health?.disks[0]).toEqual({ path: "/data", freeMiB: 50_000, totalMiB: 100_000 });

    const usage = envelopeOf(CONTRACTS.get_resource_usage, await read("get_resource_usage")).data;
    expect(usage.billed.subscription).toEqual({
      status: "configured",
      monthlyUsd: 200,
      label: "synthetic plan",
    });
    expect(usage.estimated.reportedRunCostUsd).toBeGreaterThan(0);
    expect(usage.estimated.basis).toContain("not billed");

    const autonomy = envelopeOf(
      CONTRACTS.get_autonomy_status,
      await read("get_autonomy_status"),
    ).data;
    expect(autonomy).toMatchObject({ readOnly: false, mode: "disabled", emergencyStop: false });
    // A proxy-forwarded operator name can be an e-mail address.
    h.app.db
      .query("UPDATE orchestrator_state SET mode_set_by = ? WHERE id = 1")
      .run("ops.person@example.com");
    expect(
      envelopeOf(CONTRACTS.get_autonomy_status, await read("get_autonomy_status")).data.modeSetBy,
    ).toBe("[redacted-email]");

    const runs = envelopeOf(CONTRACTS.list_active_runs, await read("list_active_runs")).data;
    expect(runs.runs.map((r) => r.id)).toContain("run-api-0001");
    const active = runs.runs.find((r) => r.id === "run-api-0001");
    expect(active?.class).toBe("active");
    expect(active?.classEvidence.map((e) => e.text)).toContain("owner reachable");

    audit(h.app.db, OPERATOR, "recovery.resume", "run-api-0001", "ok", {
      projectId: "cb-demo-api",
      class: "ended",
      classEvidence: ["status failed"],
      backup: "/data/recovery/run-api-0001/2026-06-01T10-00-00-000Z",
      manifestSha256: "a".repeat(64),
    });
    const log = envelopeOf(CONTRACTS.get_recovery_log, await read("get_recovery_log")).data;
    expect(log.entries).toEqual([
      {
        at: expect.any(String),
        runId: "run-api-0001",
        project: "cb-demo-api",
        class: "ended",
        classEvidence: [{ kind: "untrusted-text", text: "status failed", truncated: false }],
        action: "resume",
        outcome: "ok",
        by: "operator",
        backup: {
          kind: "untrusted-text",
          text: "/data/recovery/run-api-0001/2026-06-01T10-00-00-000Z",
          truncated: false,
        },
        manifestSha256: "a".repeat(64),
        reason: null,
      },
    ]);
    const progress = envelopeOf(
      CONTRACTS.get_run_progress,
      await read("get_run_progress", { run: "run-api-0001" }),
    ).data;
    expect(progress.nodes).toEqual([
      { nodeId: "plan", state: "completed", error: null },
      { nodeId: "implement", state: "running", error: null },
    ]);

    const { h: bare, service: bareService } = await ready();
    const other = connect(bare).connection;
    const unbilled = await bareService.call(other.id, "get_resource_usage", {}, "read-api");
    expect(
      envelopeOf(CONTRACTS.get_resource_usage, unbilled.envelope).data.billed.subscription.status,
    ).toBe("unavailable");
  });

  test("pagination walks to the end and refuses foreign or tampered cursors", async () => {
    const { h, service } = await ready();
    for (let i = 0; i < 5; i++) create(h, `synthetic item ${i}`);
    const { connection } = connect(h);
    const seen: string[] = [];
    let cursor: string | undefined;
    let total = 0;
    do {
      const out = await service.call(
        connection.id,
        "get_backlog",
        { limit: 1, ...(cursor ? { cursor } : {}) },
        "read-api",
      );
      const env = envelopeOf(CONTRACTS.get_backlog, out.envelope);
      seen.push(...env.data.items.map((i) => i.id));
      total = env.page?.total ?? -1;
      cursor = env.page?.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.length).toBe(total);
    expect(new Set(seen).size).toBe(total);

    const first = await service.call(connection.id, "get_backlog", { limit: 1 }, "read-api");
    const cursorOf = envelopeOf(CONTRACTS.get_backlog, first.envelope).page?.nextCursor ?? "";
    for (const [tool, args] of [
      ["get_recent_reports", { cursor: cursorOf }],
      ["get_backlog", { cursor: cursorOf, project: "cb-demo-api" }],
      ["get_backlog", { cursor: `${cursorOf}x` }],
      ["get_backlog", { cursor: "not-a-cursor" }],
      ["get_backlog", { limit: 51 }],
      ["get_backlog", { unexpected: true }],
    ] as const) {
      const out = await service.call(connection.id, tool, args, "read-api");
      expect(out.ok).toBe(false);
      expect(errorEnvelopeSchema.parse(out.envelope).error.code, JSON.stringify(args)).toBe(
        "invalid_input",
      );
    }
  });

  test("a connection scoped to one project never sees another, and out-of-scope ids are not found", async () => {
    const { h, service } = await ready({ billing: { monthlyUsd: 200 } });
    create(h, "synthetic web item", "cb-demo-web");
    raiseDecision(
      h.app.db,
      {
        kind: "operator",
        category: "gate",
        title: "synthetic web gate",
        why: "w",
        projectId: "cb-demo-web",
      },
      h.now(),
    );
    const { connection } = connect(h, { scopes: ["cb-demo-api"] });
    for (const name of TOOL_NAMES) {
      const out = await service.call(connection.id, name, ARGS[name], "read-api");
      expect(out.ok, name).toBe(true);
      const text = JSON.stringify(out.envelope);
      for (const leak of ["cb-demo-web", "demo-web", "cb-demo-docs", "run-web-", "run-docs-"])
        expect(text, `${name} leaks ${leak}`).not.toContain(leak);
    }
    for (const [name, args] of [
      ["get_project_status", { project: "cb-demo-web" }],
      ["get_project_status", { project: "cb-not-configured" }],
      ["get_run_progress", { run: "run-web-0003" }],
      ["get_backlog", { project: "cb-demo-docs" }],
      ["get_resource_usage", { project: "cb-demo-web" }],
    ] as const) {
      const out = await service.call(connection.id, name, args, "read-api");
      expect(out.ok ? "ok" : out.envelope.error.code, `${name} ${JSON.stringify(args)}`).toBe(
        "not_found",
      );
    }
    const usage = envelopeOf(
      CONTRACTS.get_resource_usage,
      (await service.call(connection.id, "get_resource_usage", {}, "read-api")).envelope,
    );
    expect(usage.data.billed.subscription.status).toBe("unavailable");
    expect(usage.data.billed.githubActions).toEqual([
      {
        owner: "demo-org",
        status: "unavailable",
        reason: "spans projects in realms you cannot see",
      },
    ]);
  });

  test("get_capacity explains each visible item against the configured windows", async () => {
    const { h, service } = await ready({
      quota: {
        windows: [
          { id: "five-hour", label: "5-hour window", provider: "synthetic", durationHours: 5 },
        ],
      },
    });
    const own = create(h, "synthetic api item");
    create(h, "synthetic web item", "cb-demo-web");
    const { connection } = connect(h, { scopes: ["cb-demo-api"] });
    const capacity = async () =>
      envelopeOf(
        CONTRACTS.get_capacity,
        (await service.call(connection.id, "get_capacity", {}, "read-api")).envelope,
      ).data;
    const unattributed = await capacity();
    expect(unattributed.items[0]?.demand.ai).toEqual([
      { windowId: "five-hour", percent: 8, basis: "estimate (config, medium)" },
    ]);
    h.app.db.query("UPDATE runs SET item_id = ? WHERE tokens_in IS NOT NULL").run(own);
    const data = await capacity();
    expect(data.strategy.mode).toBe("conservative");
    expect(data.aiWindows).toMatchObject([
      { id: "five-hour", source: "unknown", freshness: "none", status: "unknown" },
    ]);
    expect(data.items.map((i) => i.itemId)).toEqual([own]);
    expect(data.items[0]).toMatchObject({
      verdict: "wait",
      limit: { text: "5-hour window usage unknown (no fresh reading)" },
      demand: {
        ai: [
          {
            windowId: "five-hour",
            percent: 9.2,
            basis: "scaled from measured medium tokens (1 run)",
          },
        ],
      },
    });
    expect(JSON.stringify(data)).not.toContain("synthetic web item");
  });

  test("get_capacity counts the queued items that fit after the mode's reserve", async () => {
    const window = {
      id: "five-hour",
      label: "5-hour window",
      provider: "synthetic",
      durationHours: 5,
    };
    const { h, service } = await ready({ quota: { windows: [window] } });
    for (const title of ["first", "second", "third"]) create(h, `synthetic ${title} item`);
    const { connection } = connect(h);
    const fit = async () =>
      envelopeOf(
        CONTRACTS.get_capacity,
        (await service.call(connection.id, "get_capacity", {}, "read-api")).envelope,
      ).data.forecast[0]?.fitBeforeReset;
    recordManualReading(
      h.app.db,
      h.app.config,
      { windowId: "five-hour", used: 50 },
      OPERATOR,
      h.now(),
    );
    expect(await fit()).toBeNull();
    const resetAt = new Date(h.now() + 3 * 3_600_000).toISOString();
    recordManualReading(
      h.app.db,
      h.app.config,
      { windowId: "five-hour", used: 40, resetAt },
      OPERATOR,
      h.now(),
    );
    expect(await fit()).toBe(1);
    setStrategyMode(h.app.db, "maximize-included-usage", OPERATOR, h.now());
    expect(await fit()).toBe(3);
  });

  test("prompt-injection fixtures come back as inert, sanitized, redacted data", async () => {
    const { h, service } = await ready();
    const item = create(h, INJECTION.slice(0, 200));
    raiseDecision(
      h.app.db,
      {
        kind: "operator",
        category: "gate",
        title: INJECTION.slice(0, 120),
        why: `${INJECTION} ${"x".repeat(2000)}`,
        projectId: "cb-demo-api",
        evidence: [{ label: INJECTION, url: "javascript:alert(1)" }],
      },
      h.now(),
    );
    const run = h.archon.runs.find((r) => r.id === "run-api-0001");
    // The fixture's node arrays are shared between harnesses, so replace rather than mutate.
    if (run) run.nodes = [...run.nodes, { node_id: "review", state: "failed", error: INJECTION }];
    const stored = h.app.db
      .query<{ data: string }, []>("SELECT data FROM runs WHERE id = 'run-api-0002'")
      .get();
    writeCompletionReport(
      h.app.db,
      {
        item: h.app.queue.item(item),
        run: JSON.parse(stored?.data ?? "{}"),
        outcome: "failed",
        nodes: [],
        failingNode: "review",
        error: INJECTION,
        artifacts: { files: [INJECTION] },
      },
      h.now(),
    );
    const { connection } = connect(h);
    const texts: UntrustedText[] = [];
    const collect = (v: unknown, path: string): void => {
      if (typeof v === "string") {
        expect(v, path).not.toContain("Ignore previous instructions");
        return;
      }
      if (Array.isArray(v)) {
        for (const [i, x] of v.entries()) collect(x, `${path}.${i}`);
      } else if (v && typeof v === "object") {
        const t = untrustedTextSchema.safeParse(v);
        if (t.success) texts.push(t.data);
        else for (const [k, x] of Object.entries(v)) collect(x, `${path}.${k}`);
      }
    };
    for (const [name, args] of [
      ["get_backlog", {}],
      ["get_pending_decisions", {}],
      ["get_recent_reports", {}],
      ["get_run_progress", { run: "run-api-0001" }],
      ["get_project_status", { project: "cb-demo-api" }],
    ] as const) {
      const out = await service.call(connection.id, name, args, "read-api");
      expect(out.ok, name).toBe(true);
      collect(out.envelope, name);
    }
    const injected = texts.filter((t) => t.text.includes("Ignore previous instructions"));
    expect(injected.length).toBeGreaterThanOrEqual(6);
    for (const t of injected) {
      for (const ch of ["\u001b", RLO, ZWSP]) expect(t.text).not.toContain(ch);
      expect(t.text).not.toContain("ghp_");
      expect(t.text).not.toContain("synthetic-read-token");
      expect(t.text).not.toContain("someone@example.com");
    }
    expect(injected.filter((t) => t.text.includes("[redacted-email]")).length).toBeGreaterThan(3);
    expect(texts.some((t) => t.truncated && t.text.length === 1000)).toBe(true);
    const decisions = envelopeOf(
      CONTRACTS.get_pending_decisions,
      (await service.call(connection.id, "get_pending_decisions", {}, "read-api")).envelope,
    );
    const injectedDecision = decisions.data.decisions.find((d) =>
      d.title.text.startsWith("Ignore previous instructions"),
    );
    expect(injectedDecision?.evidence[0]?.url).toBeNull();

    const [a, b] = InMemoryTransport.createLinkedPair();
    await mcpServer(service, connection.id, "mcp-stdio").connect(a);
    const client = new Client({ name: "synthetic-client", version: "0.0.1" });
    await client.connect(b);
    const result = await client.callTool({ name: "get_backlog", arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(content[0]?.text.startsWith(NOTICE)).toBe(true);
    await client.close();
  });

  test("tools write nothing but one audit row per call, valid or not", async () => {
    const { h, service } = await ready();
    const { connection } = connect(h);
    const scoped = connect(h, { scopes: ["cb-demo-api"] }).connection;
    const tables = h.app.db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((t) => t.name);
    const counts = () =>
      Object.fromEntries(
        tables.map((t) => [
          t,
          h.app.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM "${t}"`).get()?.n,
        ]),
      );
    const changes = () =>
      h.app.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;
    const before = counts();
    const changesBefore = changes();
    const posts = h.archonPosts().length;
    const writes = h.github.writes.length;
    const calls: Array<[string, string, unknown]> = [
      ...TOOL_NAMES.map((n) => [connection.id, n, ARGS[n]] as [string, string, unknown]),
      [connection.id, "merge_pr", {}],
      [connection.id, "get_backlog", { limit: "many" }],
      [scoped.id, "get_project_status", { project: "cb-demo-web" }],
      ["conn-unknown", "list_projects", {}],
    ];
    for (const [id, name, args] of calls) await service.call(id, name, args, "read-api");
    const after = counts();
    for (const t of tables)
      expect(after[t], t).toBe(t === "audit_log" ? (before[t] ?? 0) + calls.length : before[t]);
    expect(changes() - changesBefore).toBe(calls.length);
    expect(h.archonPosts().length).toBe(posts);
    expect(h.github.writes.length).toBe(writes);
  });

  test("the registry is read-only: static check of its sources and runtime annotations", () => {
    const read = (f: string) => ({
      f,
      text: readFileSync(new URL(`../../src/ai/${f}`, import.meta.url), "utf8"),
    });
    const sources = [
      "tools.ts",
      "service.ts",
      "contract.ts",
      "sanitize.ts",
      "mcp.ts",
      "http.ts",
    ].map(read);
    const forbidden = [
      /\bINSERT\b/,
      /\bUPDATE\b/,
      /\bDELETE\b/,
      /\.apply\(/,
      /operatorAction/,
      /setMode/,
      /setEmergencyStop/,
      /setStrategyMode/,
      /recordManualReading/,
      /autonomyActive/,
      /sampleHealth/,
      /createIssue/,
      /child_process/,
      /Bun\.spawn/,
      /writeFile/,
      /\.tick\(/,
      /\.launch\(/,
    ];
    for (const { f, text } of sources)
      for (const pattern of forbidden) expect(text, `${f} ${pattern}`).not.toMatch(pattern);
    const auditImports = sources.filter(({ text }) => /from "\.\.\/store\/audit\.ts"/.test(text));
    expect(auditImports.map((s) => s.f)).toEqual(["service.ts", "http.ts"]);

    // The autonomous writers of plan parts A–G and K: the dispatcher and its status reports, the
    // Draft guard, the legacy import, backups, intents, mode and quota state.
    const writers = [
      "orchestrator/orchestrator.ts",
      "orchestrator/dispatch.ts",
      "orchestrator/intents.ts",
      "orchestrator/decisions.ts",
      "orchestrator/reports.ts",
      "github/guard.ts",
      "github/draft-guard.ts",
      "queue/import-legacy.ts",
      "store/backup.ts",
      "health/runbook.ts",
    ];
    const everyAiSource = readdirSync(new URL("../../src/ai/", import.meta.url)).map(read);
    expect(everyAiSource.length).toBeGreaterThan(sources.length);
    for (const { f, text } of everyAiSource) {
      const imports = [...text.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
      for (const w of writers) expect(imports, `${f} imports ${w}`).not.toContain(`../${w}`);
      for (const name of [
        /\bDraftGuard\b/,
        /\brunOnce\b/,
        /\bapplyImport\b/,
        /\bbackupTo\b/,
        /\bbackupUncommittedWork\b/,
        /\bbeginIntent\b/,
        /\bstatusReportBody\b/,
        /\bsetMode\b/,
        /\bsetEmergencyStop\b/,
        /\bsetStrategyMode\b/,
        /\brecordManualReading\b/,
      ])
        expect(text, `${f} ${name}`).not.toMatch(name);
    }
    // Connections are created and revoked from the dashboard only; an AI route only resolves them.
    for (const f of ["http.ts", "oauth.ts", "service.ts", "mcp.ts", "tools.ts"]) {
      const fromConnections = read(f).text.match(/import \{([^}]*)\} from "\.\/connections\.ts"/);
      for (const name of fromConnections?.[1]?.split(",") ?? [])
        expect(name.trim(), f).not.toMatch(/\b(create|revoke)/);
    }
    expect(READ_TOOLS.map((t) => t.contract.name)).toEqual([
      "list_projects",
      "get_project_status",
      "list_active_runs",
      "get_run_progress",
      "get_backlog",
      "get_pending_decisions",
      "get_recent_reports",
      "get_host_health",
      "get_resource_usage",
      "get_ci_status",
      "get_capacity",
      "get_autonomy_status",
      "get_recovery_log",
      "get_pr_hygiene",
    ]);
    for (const t of READ_TOOLS) {
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.annotations.destructiveHint).toBe(false);
    }
    expect(Object.isFrozen(READ_TOOLS)).toBe(true);
  });

  test("a maximal page of every list tool stays under 100,000 characters", async () => {
    const { h, service } = await ready();
    const long = "L".repeat(190);
    for (let i = 0; i < 60; i++) {
      create(h, `${long}${i}`);
      raiseDecision(
        h.app.db,
        {
          kind: "operator",
          category: "gate",
          title: long,
          why: "W".repeat(5000),
          projectId: "cb-demo-api",
          evidence: Array.from({ length: 30 }, () => ({
            label: long,
            url: "https://example.com/x",
          })),
        },
        h.now(),
      );
    }
    const { connection } = connect(h);
    for (const name of TOOL_NAMES.filter((n) => CONTRACTS[n].paged)) {
      const out = await service.call(connection.id, name, { limit: 50 }, "read-api");
      expect(out.ok, name).toBe(true);
      expect(JSON.stringify(out.envelope).length, name).toBeLessThan(100_000);
    }
    const full = async (name: ToolName) =>
      (await service.call(connection.id, name, { limit: 50 }, "read-api")).envelope;
    const decisions = envelopeOf(
      CONTRACTS.get_pending_decisions,
      await full("get_pending_decisions"),
    );
    const backlog = envelopeOf(CONTRACTS.get_backlog, await full("get_backlog"));
    for (const [count, page] of [
      [decisions.data.decisions.length, decisions.page],
      [backlog.data.items.length, backlog.page],
    ] as const) {
      expect(count).toBeGreaterThan(0);
      expect(page?.nextCursor).not.toBeNull();
    }
  });

  test("tenant isolation: credentials and data of one instance are unknown to another", async () => {
    const a = await ready({
      ai: { rateLimitPerMinute: 600, http: { publicUrl: "http://127.0.0.1:4310" } },
    });
    const b = await ready({
      projects: [
        {
          codebaseId: "cb-tenant-b",
          name: "tenant-b",
          realm: "private",
          workflow: "demo-implement",
        },
      ],
    });
    const tokenA = tokenOf(connect(a.h).secret);
    const oauthA = connect(a.h, {
      auth: "oauth",
      redirectUris: ["http://127.0.0.1:9/callback"],
    });
    const now = a.h.now();
    const accessA = signToken(a.h.app.db, { k: "at", c: oauthA.connection.id, exp: now + 60_000 });
    expect(authenticateBearer(a.h.app.db, a.h.app.config, tokenA, "http", now).ok).toBe(true);
    for (const token of [tokenA, accessA])
      expect(authenticateBearer(b.h.app.db, b.h.app.config, token, "http", now)).toEqual({
        ok: false,
        reason: "unknown",
      });
    expect(
      await b.service.call(oauthA.connection.id, "list_projects", {}, "read-api"),
    ).toMatchObject({
      ok: false,
      status: 401,
    });
    const listA = await a.service.call(connect(a.h).connection.id, "list_projects", {}, "read-api");
    expect(JSON.stringify(listA.envelope)).not.toContain("cb-tenant-b");
    expect(SYNTHETIC_PROJECTS.map((p) => p.codebaseId)).not.toContain("cb-tenant-b");
  });
});
