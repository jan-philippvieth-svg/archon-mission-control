// HTTP surface: server-rendered views, form actions and a change stream. Every request is
// authenticated (or implicitly the local operator), every POST carries a CSRF token and needs
// the operator role, and every read goes through the realm-filtered ReadModel.
import { readFileSync } from "node:fs";
import { type Context, Hono } from "hono";
import { getConnInfo } from "hono/bun";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  ConnectionError,
  connectionState,
  createConnection,
  getConnection,
  listConnections,
  manageableBy,
  revokeConnection,
} from "../ai/connections.ts";
import { mountAiRoutes } from "../ai/http.ts";
import { authorizeRedirect, issuer, parseAuthorizeRequest } from "../ai/oauth.ts";
import { ReadService, TEST_VIAS, testConnection } from "../ai/service.ts";
import type { App } from "../app.ts";
import { LedgerError, recordConfirmation } from "../ci/ledger.ts";
import { sampleHistory } from "../health/monitor.ts";
import {
  backupArchonDatabase,
  backupRun,
  checkoutInventory,
  type RecoveryRun,
  recoveryCheck,
  verifyAfterRestart,
} from "../health/runbook.ts";
import { log } from "../log.ts";
import { ActionError, type OperatorAction } from "../orchestrator/orchestrator.ts";
import { scoreLookup } from "../orchestrator/planner.ts";
import { withAdopter } from "../orchestrator/recovery.ts";
import {
  acknowledgeArchonVersion,
  type ModeRequest,
  readState,
  setEmergencyStop,
  setMode,
} from "../orchestrator/state.ts";
import { createCommandSchema, type QueueCommand, queueCommandSchema } from "../queue/queue.ts";
import { QuotaError, recordManualReading, setStrategyMode } from "../scheduler/capacity.ts";
import { texts } from "../scheduler/reason.ts";
import { type AuditEntry, audit, recentAudit } from "../store/audit.ts";
import { json } from "../store/db.ts";
import {
  atLeast,
  derivedCsrf,
  LOCAL_OPERATOR,
  login,
  logout,
  operatorActor,
  proxyUser,
  type Role,
  requestIsHttps,
  SESSION_COOKIE,
  sameToken,
  sessionCookieOptions,
  sessionUser,
  type User,
} from "./auth.ts";
import { ReadModel, type StoredRun } from "./data.ts";
import {
  AiPage,
  ConnectionPage,
  type ConnectionRow,
  ConsentPage,
  CreatedPage,
  type CreateValues,
  OAuthErrorPage,
} from "./views/ai.tsx";
import { CapacityPage } from "./views/capacity.tsx";
import { CiPage } from "./views/ci.tsx";
import {
  ActivityPage,
  DeveloperPage,
  ManagementPage,
  OverviewPage,
  ReportPage,
  RunPage,
} from "./views/dashboard.tsx";
import { HealthPage, RunbookPage } from "./views/health.tsx";
import { PrHygienePage } from "./views/hygiene.tsx";
import { ItemPage } from "./views/item.tsx";
import { LoginPage } from "./views/login.tsx";
import { DecisionsPage, OperatorPage } from "./views/operator.tsx";
import { QueuePage } from "./views/queue.tsx";
import { RecoveryPage } from "./views/recovery.tsx";
import { ForbiddenPage, type PageContext } from "./views/ui.tsx";

type Env = { Variables: { user: User; csrf: string } };

export interface ServerOptions {
  /** Address of the connected client; proxy mode trusts identity headers only from configured CIDRs. */
  remoteAddress?: (c: Context) => string | null;
}

const STYLES = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
};

let clientBundle: Promise<string> | null = null;

function buildClient(): Promise<string> {
  clientBundle ??= Bun.build({
    entrypoints: [new URL("./client/main.ts", import.meta.url).pathname],
    target: "browser",
    minify: true,
  }).then(async (out) => {
    const file = out.outputs[0];
    if (!out.success || !file) throw new Error("client bundle failed to build");
    return file.text();
  });
  return clientBundle;
}

function defaultRemoteAddress(c: Context): string | null {
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

/** Only same-site paths are valid return targets. */
function safeBack(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/")) return "/";
  // The WHATWG parser reads `/\host` and `/<tab>/host` as `//host`, as browsers do.
  const base = "http://same.invalid";
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return "/";
  }
  return url.origin === base ? `${url.pathname}${url.search}${url.hash}` : "/";
}

function withFlash(path: string, kind: "ok" | "error", message: string): string {
  const url = new URL(path, "http://local");
  url.searchParams.set(kind, message.slice(0, 500));
  return `${url.pathname}?${url.searchParams.toString()}`;
}

const flag = (v: unknown) => v === "true" || v === "on";

const operatorActionSchema: z.ZodType<OperatorAction> = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    itemId: z.string().min(1),
    overrideStrategy: z.boolean().optional(),
  }),
  z.object({ type: z.literal("pauseRunning"), itemId: z.string().min(1), confirm: z.boolean() }),
  z.object({ type: z.literal("resume"), runId: z.string().min(1) }),
  z.object({ type: z.literal("abandon"), runId: z.string().min(1), confirm: z.boolean() }),
  z.object({ type: z.literal("recover"), runId: z.string().min(1), confirm: z.boolean() }),
  z.object({
    type: z.literal("approve"),
    runId: z.string().min(1),
    comment: z.string().max(2000).optional(),
  }),
  z.object({
    type: z.literal("reject"),
    runId: z.string().min(1),
    reason: z.string().max(2000).optional(),
  }),
  z.object({
    type: z.literal("answer"),
    runId: z.string().min(1),
    occurrence: z.string().min(1),
    choose: z.string().min(1).optional(),
    text: z.string().min(1).max(10_000).optional(),
  }),
  z.object({
    type: z.literal("requeue"),
    itemId: z.string().min(1),
    decisionId: z.string().optional(),
  }),
  z.object({
    type: z.literal("dismissDecision"),
    decisionId: z.string().min(1),
    note: z.string().max(2000),
  }),
  z.object({ type: z.literal("cancelLaunchedRuns"), confirm: z.boolean() }),
]);

type Form = Record<string, string>;

function formToOperatorAction(f: Form): OperatorAction {
  const optional = (v: string | undefined) => (v ? v : undefined);
  return operatorActionSchema.parse({
    type: f.type,
    itemId: optional(f.itemId),
    runId: optional(f.runId),
    confirm: flag(f.confirm),
    comment: optional(f.comment),
    reason: optional(f.reason),
    occurrence: optional(f.occurrence),
    choose: optional(f.choose),
    text: optional(f.text),
    decisionId: optional(f.decisionId),
    note: f.note ?? "",
    overrideStrategy: flag(f.overrideStrategy),
  });
}

function formToQueueCommand(f: Form): QueueCommand {
  const raw: Record<string, unknown> = { ...f };
  delete raw.csrf;
  delete raw.back;
  for (const k of ["pinned", "paused"]) if (k in raw) raw[k] = flag(raw[k]);
  if ("priority" in raw) raw.priority = Number(raw.priority);
  if ("until" in raw) raw.until = f.until ? new Date(`${f.until}Z`).toISOString() : null;
  if ("beforeItemId" in raw) raw.beforeItemId = f.beforeItemId || null;
  return queueCommandSchema.parse(raw);
}

function message(err: unknown): string {
  if (err instanceof z.ZodError)
    return `invalid request: ${err.issues.map((i) => i.message).join("; ")}`;
  return (err as Error).message;
}

export function createServer(app: App, opts: ServerOptions = {}): Hono<Env> {
  const { config, db } = app;
  const remoteAddress = opts.remoteAddress ?? defaultRemoteAddress;
  const csrfKey = app.secrets.sessionSecret ?? crypto.randomUUID();
  const web = new Hono<Env>();
  const cookieOptions = (c: Context) =>
    sessionCookieOptions(
      config,
      requestIsHttps(config, c.req.url, remoteAddress(c), c.req.header("x-forwarded-proto")),
    );

  web.use("*", async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS))
      if (!c.res.headers.has(k)) c.res.headers.set(k, v);
  });

  web.get("/healthz", (c) => c.json({ status: "ok" }));
  web.get("/static/app.css", (c) =>
    c.body(STYLES, 200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache" }),
  );
  web.get("/static/client.js", async (c) =>
    c.body(await buildClient(), 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
    }),
  );

  const service = new ReadService(app);
  mountAiRoutes(web, app, service, remoteAddress);

  if (config.auth.mode === "token") {
    web.get("/login", (c) =>
      c.html(LoginPage({ demo: config.server.demoBanner, next: safeBack(c.req.query("next")) })),
    );
    web.post("/login", async (c) => {
      const body = await c.req.parseBody();
      const token = typeof body.token === "string" ? body.token : "";
      const session = token ? login(db, config, token, app.clock()) : null;
      if (!session) {
        audit(db, { name: "anonymous", kind: "system" }, "login", null, "refused");
        return c.html(
          LoginPage({
            error: "Unknown token",
            demo: config.server.demoBanner,
            next: safeBack(body.next),
          }),
          401,
        );
      }
      setCookie(c, SESSION_COOKIE, session.token, {
        ...cookieOptions(c),
        httpOnly: true,
        sameSite: "Strict",
        path: "/",
        expires: new Date(session.expiresAt),
      });
      return c.redirect(safeBack(body.next), 303);
    });
  }

  web.use("*", async (c, next) => {
    let user: User | null = null;
    let csrf = "";
    if (config.auth.mode === "local") {
      user = LOCAL_OPERATOR;
    } else if (config.auth.mode === "proxy") {
      user = proxyUser(config, remoteAddress(c), (h) => c.req.header(h));
    } else {
      const token = getCookie(c, SESSION_COOKIE, cookieOptions(c).prefix);
      const s = token ? sessionUser(db, config, token, app.clock()) : null;
      if (s) {
        user = s.user;
        csrf = s.csrf;
      }
    }
    if (!user) {
      if (config.auth.mode === "token" && c.req.method === "GET") {
        const url = new URL(c.req.url);
        const next = url.pathname + url.search;
        return c.redirect(next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`, 303);
      }
      return c.text("authentication required", 401);
    }
    c.set("user", user);
    c.set("csrf", csrf || derivedCsrf(csrfKey, user.name));
    return next();
  });

  web.use("*", async (c, next) => {
    if (c.req.method !== "POST") return next();
    const body = await c.req.parseBody();
    const sent = typeof body.csrf === "string" ? body.csrf : "";
    if (!sent || !sameToken(sent, c.get("csrf"))) return c.text("invalid CSRF token", 403);
    if (c.req.path !== "/logout" && !atLeast(c.get("user"), "operator")) {
      audit(
        db,
        { name: c.get("user").name, kind: "system" },
        `http.${c.req.path}`,
        null,
        "refused",
        {
          reason: "operator role required",
        },
      );
      return c.text("operator role required", 403);
    }
    return next();
  });

  web.post("/logout", (c) => {
    const { prefix, secure } = cookieOptions(c);
    const token = getCookie(c, SESSION_COOKIE, prefix);
    if (token) logout(db, token);
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure, prefix });
    return c.redirect(config.auth.mode === "token" ? "/login" : "/", 303);
  });

  const ctxOf = (c: Context<Env>): PageContext => {
    const user = c.get("user");
    return {
      model: new ReadModel(app, user),
      user,
      csrf: c.get("csrf"),
      path: c.req.path,
      flash: { ok: c.req.query("ok"), error: c.req.query("error") },
      demo: config.server.demoBanner,
      sessions: config.auth.mode === "token",
    };
  };

  const page = (path: string, role: Role, render: (c: Context<Env>, ctx: PageContext) => unknown) =>
    web.get(path, async (c) => {
      if (!atLeast(c.get("user"), role)) return c.html(ForbiddenPage({ ctx: ctxOf(c), role }), 403);
      const out = await render(c, ctxOf(c));
      return out instanceof Response ? out : c.html(out as string);
    });

  page("/", "viewer", (_c, ctx) => OverviewPage({ ctx }));
  page("/management", "viewer", (_c, ctx) => ManagementPage({ ctx }));
  page("/activity", "viewer", (_c, ctx) => ActivityPage({ ctx }));
  page("/reports/:id", "viewer", (c, ctx) => {
    const report = ctx.model.report(c.req.param("id") ?? "");
    return report ? ReportPage({ ctx, report }) : c.text("not found", 404);
  });
  page("/developer", "developer", (_c, ctx) => DeveloperPage({ ctx }));
  page("/ci", "developer", (_c, ctx) => CiPage({ ctx }));
  page("/capacity", "developer", (_c, ctx) => CapacityPage({ ctx }));
  page("/pr-hygiene", "developer", (_c, ctx) => PrHygienePage({ ctx }));
  page("/decisions", "developer", (_c, ctx) => DecisionsPage({ ctx }));
  page("/queue", "developer", (_c, ctx) => QueuePage({ ctx, issuesAllowed: issuesAllowed() }));
  page("/health", "developer", (_c, ctx) =>
    HealthPage({
      ctx,
      history: sampleHistory(
        db,
        new Date(app.clock() - config.health.historyHours * 3_600_000).toISOString(),
      ),
    }),
  );
  page("/items/:id", "developer", (c, ctx) => {
    const trace = ctx.model.itemTrace(c.req.param("id") ?? "");
    return trace ? ItemPage({ ctx, trace }) : c.text("not found", 404);
  });
  page("/runs/:id", "developer", async (c, ctx) => {
    const stored = ctx.model.storedRun(c.req.param("id") ?? "");
    if (!stored) return c.text("not found", 404);
    const at = new Date(app.clock()).toISOString();
    const [detail, artifacts] = await Promise.all([
      app.archon.runDetail(stored.run.id).then(
        (data) => ({ data }),
        (err: Error) => ({ error: err.message, at }),
      ),
      app.archon.artifacts(stored.run.id).then(
        (a) => ({ files: a.files.map((f) => f.path) }),
        (err: Error) => ({ error: err.message }),
      ),
    ]);
    return RunPage({ ctx, stored, detail, artifacts });
  });
  page("/operator", "operator", (_c, ctx) =>
    OperatorPage({
      ctx,
      githubRead: Boolean(app.secrets.githubReadToken),
      githubWrite: Boolean(app.github?.canWrite),
    }),
  );
  page("/recovery", "developer", async (_c, ctx) => {
    const { model } = ctx;
    const stored = model.storedRuns(500);
    const classified = stored.map((r) => ({ stored: r, class: model.runClass(r.run) }));
    const itemOf = (r: StoredRun) => (r.itemId ? safeItem(r.itemId) : null);
    const candidates = await Promise.all(
      classified
        .filter(({ class: c, stored }) => {
          const { run } = stored;
          if (c.class === "orphaned" || (run.status === "failed" && run.working_path)) return true;
          const item = itemOf(stored);
          return (
            run.status === "cancelled" &&
            item?.state === "needs_decision" &&
            item.currentRunId === run.id
          );
        })
        .slice(0, 20)
        .map(async (r) => {
          const nodes = await app.archon.runDetail(r.stored.run.id).then(
            (d) => d.run.nodes,
            () => null,
          );
          const run = r.stored.run;
          return {
            ...r,
            check: withAdopter(
              recoveryCheck(
                {
                  id: run.id,
                  status: run.status,
                  working_path: run.working_path ?? null,
                  owner_observation: run.owner_observation ?? null,
                },
                nodes,
                config.archon,
                config.dataDir,
              ),
              run,
              itemOf(r.stored),
            ),
          };
        }),
    );
    return RecoveryPage({
      ctx,
      runs: classified.filter((r) => r.class.class !== "ended"),
      candidates,
    });
  });
  page("/health/runbook", "operator", (_c, ctx) => {
    const runs = recoveryRuns(ctx.model);
    const compat = ctx.model.compat().data;
    return RunbookPage({
      ctx,
      sqlitePath: config.archon.sqlitePath ?? null,
      inventory: checkoutInventory(runs, config.archon),
      checks: verifyAfterRestart(
        {
          reachable: compat?.reachable ?? false,
          version: compat?.version ?? null,
          error: compat?.error ?? "not probed yet",
        },
        app.health(),
        runs,
      ),
      adoptable: ctx.model
        .storedRuns()
        .filter((r) => r.itemId && ["cancelled", "failed"].includes(r.run.status))
        .filter((r) => {
          const item = r.itemId ? safeItem(r.itemId) : null;
          return item?.state === "needs_decision" && item.currentRunId === r.run.id;
        })
        .map((r) => ({ runId: r.run.id, itemId: r.itemId as string })),
    });
  });

  web.get("/api/queue", (c) => {
    if (!atLeast(c.get("user"), "developer"))
      return c.json({ error: "developer role required" }, 403);
    const view = new ReadModel(app, c.get("user")).queueView();
    return c.json({
      next: view.admission.next,
      slots: view.admission.slots,
      entries: view.entries.map((e) => ({
        id: e.item.id,
        projectId: e.item.projectId,
        title: e.item.title,
        state: e.item.state,
        pinned: e.item.pinned,
        paused: e.item.paused,
        priority: e.priority,
        waiting: texts(e.admission?.reasons ?? e.blockers),
      })),
      active: view.active.map((e) => ({
        id: e.item.id,
        projectId: e.item.projectId,
        title: e.item.title,
        state: e.item.state,
        runId: e.item.currentRunId,
      })),
    });
  });

  web.get("/api/ci", (c) => {
    if (!atLeast(c.get("user"), "developer"))
      return c.json({ error: "developer role required" }, 403);
    const model = new ReadModel(app, c.get("user"));
    const repos = model.ciRepos();
    return c.json({
      accounts: model.ciAccounts(),
      repos: repos.map((r) => ({
        repo: r.repo,
        visibility: r.meta.data ? (r.meta.data.private ? "private" : "public") : null,
        meta: { ...r.meta, data: undefined },
        consumption: r.consumption,
      })),
      ledger: model.ciLedger(),
      replay: model.ciReplay(),
      advice: repos.flatMap((r) => r.advice.data ?? []),
      history: model.ciHistory(100),
      rateLimit: model.rateLimit(),
    });
  });

  web.get("/api/runs", (c) => {
    if (!atLeast(c.get("user"), "developer"))
      return c.json({ error: "developer role required" }, 403);
    return c.json(new ReadModel(app, c.get("user")).storedRuns(200).map((r) => r.run));
  });

  web.get("/events", (c) =>
    streamSSE(c, async (stream) => {
      let last = "";
      while (!stream.aborted) {
        const version = changeVersion();
        if (version !== last) {
          await stream.writeSSE({ event: "change", data: version });
          last = version;
        }
        await stream.sleep(5000);
      }
    }),
  );

  function changeVersion(): string {
    const max = (sql: string) => db.query<{ v: string | number | null }, []>(sql).get()?.v ?? "";
    return [
      max("SELECT MAX(id) AS v FROM queue_events"),
      // Assistant reads are audited too, but they change nothing a view shows.
      max("SELECT MAX(id) AS v FROM audit_log WHERE action NOT LIKE 'ai.tool.%'"),
      max("SELECT MAX(attempted_at) AS v FROM snapshots"),
      readState(db).mode,
    ].join(":");
  }

  function issuesAllowed(): boolean {
    return !config.access.readOnly && config.actions.createIssues && Boolean(app.github?.canWrite);
  }

  function safeItem(id: string) {
    try {
      return app.queue.item(id);
    } catch {
      return null;
    }
  }

  function recoveryRuns(model: ReadModel): RecoveryRun[] {
    return model.storedRuns(500).map((r) => ({
      id: r.run.id,
      status: r.run.status,
      working_path: r.run.working_path ?? null,
      owner_observation: r.run.owner_observation ?? null,
    }));
  }

  /** Runs an operator action and redirects back with its outcome. */
  const action = (
    path: string,
    run: (c: Context<Env>, form: Form, model: ReadModel) => Promise<string> | string,
  ) =>
    web.post(path, async (c) => {
      const body = await c.req.parseBody();
      const form: Form = Object.fromEntries(
        Object.entries(body).filter((e): e is [string, string] => typeof e[1] === "string"),
      );
      const back = safeBack(form.back);
      const model = new ReadModel(app, c.get("user"));
      try {
        const ok = await run(c, form, model);
        return c.redirect(withFlash(back, "ok", ok), 303);
      } catch (err) {
        const known = err instanceof ActionError || err instanceof ScopeError;
        if (!known) log.warn("action failed", { path, error: message(err) });
        return c.redirect(withFlash(back, "error", message(err)), 303);
      }
    });

  class ScopeError extends Error {}

  const requireItem = (model: ReadModel, itemId: string | undefined | null) => {
    if (!itemId) return;
    const item = safeItem(itemId);
    if (!item || !model.canSee(item.projectId)) throw new ScopeError(`unknown item ${itemId}`);
  };
  const requireProject = (model: ReadModel, projectId: string | undefined) => {
    if (projectId && !model.canSee(projectId)) throw new ScopeError(`unknown project ${projectId}`);
  };
  const requireRun = (model: ReadModel, runId: string | undefined) => {
    if (runId && !model.storedRun(runId)) throw new ScopeError(`unknown run ${runId}`);
  };
  const requireGlobal = (model: ReadModel) => {
    if (!model.seesEveryProject)
      throw new ScopeError(
        "this control affects every realm; it needs an operator with access to all of them",
      );
  };

  action("/actions/queue", (c, form, model) => {
    const cmd = formToQueueCommand(form);
    const fields = cmd as Record<string, unknown>;
    requireItem(model, fields.itemId as string | undefined);
    requireItem(model, fields.beforeItemId as string | null | undefined);
    requireItem(model, fields.dependsOn as string | undefined);
    requireProject(model, fields.projectId as string | undefined);
    app.queue.apply(cmd, operatorActor(c.get("user")), scoreLookup(app.orchestrator.view()));
    return `${cmd.type} applied`;
  });

  action("/actions/request", async (c, form, model) => {
    requireProject(model, form.projectId);
    const actor = operatorActor(c.get("user"));
    // Validated before any GitHub write, so a rejected request leaves no orphan issue behind.
    const request = createCommandSchema.parse({
      type: "create",
      projectId: form.projectId ?? "",
      title: form.title ?? "",
      body: form.body ?? "",
      ...(form.taskClass ? { taskClass: form.taskClass } : {}),
    });
    const project = config.projects.find((p) => p.codebaseId === request.projectId);
    if (!project) throw new ActionError(`unknown project ${request.projectId}`);
    let issue: { number: number; html_url: string } | null = null;
    if (flag(form.createIssue)) {
      if (!issuesAllowed() || !app.github)
        throw new ActionError("creating GitHub issues is not enabled");
      if (!project.repo) throw new ActionError("this project has no GitHub repository configured");
      try {
        issue = await app.github.createIssue(project.repo, request.title, request.body, []);
        audit(db, actor, "github.createIssue", project.repo, "ok", { number: issue.number });
      } catch (err) {
        audit(db, actor, "github.createIssue", project.repo, "failed", { error: message(err) });
        throw err;
      }
    }
    const id = app.queue.apply(
      { ...request, ...(issue ? { issueNumber: issue.number, issueUrl: issue.html_url } : {}) },
      actor,
    );
    return issue ? `created ${id} and issue #${issue.number}` : `created ${id}`;
  });

  action("/actions/orchestrator", (c, form, model) => {
    const a = formToOperatorAction(form);
    if ("itemId" in a) requireItem(model, a.itemId);
    if ("runId" in a) requireRun(model, a.runId);
    if (a.type === "cancelLaunchedRuns") requireGlobal(model);
    if ("decisionId" in a && a.decisionId) {
      const visible = model.decisions({ limit: 10_000 }).some((d) => d.id === a.decisionId);
      if (!visible) throw new ScopeError(`unknown decision ${a.decisionId}`);
    }
    return app.orchestrator.operatorAction(a, operatorActor(c.get("user")));
  });

  action("/actions/mode", (c, form, model) => {
    requireGlobal(model);
    const now = app.clock();
    let req: ModeRequest;
    switch (form.mode) {
      case "timeboxed": {
        if (!flag(form.confirm)) throw new ActionError("a time-boxed run must be confirmed");
        const hours = Number(form.hours);
        if (!Number.isFinite(hours) || hours <= 0) throw new ActionError("hours must be positive");
        req = { mode: "timeboxed", until: new Date(now + hours * 3_600_000).toISOString() };
        break;
      }
      case "continuous":
        req = { mode: "continuous", confirm: flag(form.confirm) };
        break;
      case "hours":
        req = { mode: "hours", confirm: flag(form.confirm) };
        break;
      case "disabled":
        req = { mode: "disabled" };
        break;
      default:
        throw new ActionError(`unknown mode ${form.mode}`);
    }
    setMode(db, req, operatorActor(c.get("user")), config, now);
    return `mode set to ${req.mode}`;
  });

  action("/actions/strategy", (c, form, model) => {
    requireGlobal(model);
    try {
      setStrategyMode(db, form.mode ?? "", operatorActor(c.get("user")), app.clock());
    } catch (err) {
      if (err instanceof QuotaError) throw new ActionError(err.message);
      throw err;
    }
    return `strategy set to ${form.mode}`;
  });

  action("/actions/quota", (c, form, model) => {
    requireGlobal(model);
    const number = (v: string | undefined) => (v?.trim() ? Number(v) : undefined);
    const used = number(form.used);
    if (used === undefined)
      throw new ActionError("used: enter the used share; without one the window stays unknown");
    try {
      const r = recordManualReading(
        db,
        config,
        {
          windowId: form.windowId ?? "",
          used,
          limit: number(form.limit),
          resetAt: form.resetAt ? `${form.resetAt}Z` : undefined,
          note: form.note || undefined,
        },
        operatorActor(c.get("user")),
        app.clock(),
      );
      return `recorded ${r.used}${r.limit === null ? "%" : ` of ${r.limit}`} for ${r.windowId}`;
    } catch (err) {
      if (err instanceof QuotaError) throw new ActionError(err.message);
      throw err;
    }
  });

  action("/actions/emergency-stop", (c, form, model) => {
    requireGlobal(model);
    const stop = flag(form.stop);
    if (stop && !form.reason?.trim()) throw new ActionError("an emergency stop needs a reason");
    setEmergencyStop(
      db,
      stop,
      stop ? (form.reason ?? null) : null,
      operatorActor(c.get("user")),
      app.clock(),
    );
    return stop ? "emergency stop engaged" : "emergency stop cleared";
  });

  action("/actions/acknowledge-version", (c, form, model) => {
    requireGlobal(model);
    if (!flag(form.confirm) || !form.version)
      throw new ActionError("acknowledging a version must be confirmed");
    acknowledgeArchonVersion(db, form.version, operatorActor(c.get("user")), app.clock());
    return `Archon ${form.version} acknowledged; actions are enabled after the next refresh`;
  });

  action("/actions/ci/confirm", (c, form, model) => {
    if (!flag(form.confirm)) throw new ActionError("a replay step must be confirmed");
    if (!model.ciLedger().some((e) => e.id === form.entryId))
      throw new ScopeError(`unknown entry ${form.entryId ?? ""}`);
    try {
      recordConfirmation(db, form.entryId as string, operatorActor(c.get("user")), app.clock());
    } catch (err) {
      if (err instanceof LedgerError) throw new ActionError(err.message);
      throw err;
    }
    return "step confirmed; run the command shown in the replay plan";
  });

  action("/actions/tick", async () => {
    const r = await app.orchestrator.tick();
    const parts = [
      r.lease ? "refreshed" : "not refreshed",
      r.autonomy.reason,
      r.launched ? `launched ${r.launched}` : "",
      ...r.notes,
    ].filter(Boolean);
    return parts.join("; ");
  });

  action("/actions/runbook/backup", (c, form, model) => {
    requireGlobal(model);
    if (!flag(form.confirm)) throw new ActionError("the backup must be confirmed");
    if (!config.archon.sqlitePath) throw new ActionError("archon.sqlitePath is not configured");
    const actor = operatorActor(c.get("user"));
    try {
      const r = backupArchonDatabase(
        config.archon.sqlitePath,
        config.dataDir,
        new Date(app.clock()),
      );
      audit(db, actor, "runbook.backup", r.file, r.integrity === "ok" ? "ok" : "failed", { ...r });
      return `backup written to ${r.file} (${r.bytes} bytes), integrity: ${r.integrity}`;
    } catch (err) {
      audit(db, actor, "runbook.backup", null, "failed", { error: message(err) });
      throw err;
    }
  });

  action("/actions/runbook/patch", (c, form, model) => {
    if (!flag(form.confirm)) throw new ActionError("the backup must be confirmed");
    requireRun(model, form.runId);
    const entry = checkoutInventory(recoveryRuns(model), config.archon).find(
      (e) => e.runId === form.runId,
    );
    if (!entry) throw new ActionError(`run ${form.runId} has no unfinished checkout`);
    const actor = operatorActor(c.get("user"));
    try {
      const { dir, manifest, manifestSha256 } = backupRun(
        entry,
        config.dataDir,
        { record: model.storedRun(entry.runId)?.run },
        new Date(app.clock()),
      );
      audit(db, actor, "runbook.patch-backup", entry.runId, "ok", {
        dir,
        manifestSha256,
        files: manifest.files.length,
        skipped: manifest.skipped.length,
      });
      return `backup of ${entry.runId} written to ${dir} (${manifest.files.length} files, ${manifest.skipped.length} skipped; manifest.json sha256 ${manifestSha256})`;
    } catch (err) {
      audit(db, actor, "runbook.patch-backup", entry.runId, "failed", { error: message(err) });
      throw err;
    }
  });

  /** Connections and AI audit entries an operator may see: every scoped project must be theirs. */
  function aiOverview(model: ReadModel) {
    const all = listConnections(db);
    const visible = all.filter((conn) => manageableBy(model, conn));
    const ids = new Set(visible.map((conn) => conn.id));
    const calls = recentAudit(db, 500, { prefix: "ai." }).filter((e) =>
      e.actor.startsWith("ai:")
        ? ids.has(e.actor.slice(3))
        : e.target !== null && ids.has(e.target),
    );
    const now = app.clock();
    const rows: ConnectionRow[] = visible.map((connection) => ({
      connection,
      state: connectionState(connection, config, now),
      lastCall: calls.find((e) => isClientCall(e, connection.id))?.at ?? null,
    }));
    return { rows, hidden: all.length - visible.length, calls };
  }

  /** A tool call the client itself made and that succeeded: dashboard tests and refusals do not show the client connected. */
  const isClientCall = (e: AuditEntry, id: string) =>
    e.actor === `ai:${id}` &&
    e.action.startsWith("ai.tool.") &&
    e.outcome === "ok" &&
    !TEST_VIAS.some((via) => via === json<{ via?: unknown }>(e.detail, {}).via);

  const callsOf = (calls: AuditEntry[], id: string) =>
    calls.filter((e) => e.actor === `ai:${id}` || e.target === id).slice(0, 100);

  page("/ai", "operator", (_c, ctx) => {
    const o = aiOverview(ctx.model);
    return AiPage({ ctx, ...o, calls: o.calls.slice(0, 100) });
  });

  page("/ai/connections/:id", "operator", (c, ctx) => {
    const o = aiOverview(ctx.model);
    const row = o.rows.find((r) => r.connection.id === c.req.param("id"));
    if (!row) return c.text("not found", 404);
    return ConnectionPage({ ctx, row, calls: callsOf(o.calls, row.connection.id) });
  });

  // Not an `action`: the new credential must never travel in a redirect URL.
  web.post("/ai/connections", async (c) => {
    const body = await c.req.parseBody({ all: true });
    const text = (k: string) => (typeof body[k] === "string" ? body[k] : "");
    const ctx = ctxOf(c);
    const values: CreateValues = {
      name: text("name"),
      clientType: text("clientType"),
      transport: text("transport"),
      auth: text("auth"),
      scopes: [body.scopes ?? []].flat().filter((v): v is string => typeof v === "string"),
      expiresInDays: text("expiresInDays"),
      redirectUris: text("redirectUris"),
    };
    try {
      const created = createConnection(
        db,
        config,
        { ...values, redirectUris: values.redirectUris.split(/\s+/).filter(Boolean) },
        {
          actor: operatorActor(c.get("user")),
          visibleProjects: config.projects
            .map((p) => p.codebaseId)
            .filter((id) => ctx.model.canSee(id)),
        },
        app.clock(),
      );
      return c.html(CreatedPage({ ctx, ...created }), 200, { "cache-control": "no-store" });
    } catch (err) {
      if (!(err instanceof ConnectionError)) throw err;
      const o = aiOverview(ctx.model);
      return c.html(
        AiPage({ ctx, ...o, calls: o.calls.slice(0, 100), error: err.message, values }),
        400,
      );
    }
  });

  const manageable = (model: ReadModel, id: string | undefined) => {
    const conn = id ? getConnection(db, id) : null;
    if (!conn || !manageableBy(model, conn)) throw new ScopeError(`unknown connection ${id ?? ""}`);
    return conn;
  };

  action("/actions/ai/revoke", (c, form, model) => {
    if (!flag(form.confirm)) throw new ActionError("revoking a connection must be confirmed");
    const conn = manageable(model, form.id);
    try {
      revokeConnection(db, conn.id, operatorActor(c.get("user")), app.clock());
    } catch (err) {
      if (err instanceof ConnectionError) throw new ActionError(err.message);
      throw err;
    }
    return `${conn.name} revoked; its next call is refused`;
  });

  action("/actions/ai/test", async (c, form, model) => {
    const conn = manageable(model, form.id);
    const out = await testConnection(
      service,
      db,
      conn,
      operatorActor(c.get("user")),
      "dashboard-test",
    );
    if (!out.ok)
      throw new ActionError(`test failed: ${out.tool} answered ${out.code} — ${out.message}`);
    return `test passed: the read API answered; ${out.projects} project(s) visible to ${conn.name}`;
  });

  if (issuer(config)) {
    const AUTHORIZE_PARAMS = [
      "client_id",
      "redirect_uri",
      "response_type",
      "code_challenge",
      "code_challenge_method",
      "state",
      "resource",
      "scope",
    ];
    const authorizeParams = (source: Record<string, unknown>) =>
      Object.fromEntries(
        AUTHORIZE_PARAMS.flatMap((k) => (typeof source[k] === "string" ? [[k, source[k]]] : [])),
      ) as Record<string, string>;
    const authorizeRequest = (model: ReadModel, params: Record<string, string>) => {
      const parsed = parseAuthorizeRequest(db, config, params, app.clock());
      if (parsed.ok && !manageableBy(model, parsed.request.connection))
        return { ok: false as const, message: "this connection includes projects you cannot see" };
      return parsed;
    };

    page("/oauth/authorize", "operator", (c, ctx) => {
      const params = authorizeParams(c.req.query());
      const parsed = authorizeRequest(ctx.model, params);
      if (!parsed.ok) return c.html(OAuthErrorPage({ ctx, message: parsed.message }), 400);
      // The approval form redirects to the client, which form-action must allow.
      const csp = SECURITY_HEADERS["content-security-policy"]?.replace(
        "form-action 'self'",
        `form-action 'self' ${new URL(parsed.request.redirectUri).origin}`,
      );
      return c.html(ConsentPage({ ctx, connection: parsed.request.connection, params }), 200, {
        ...(csp ? { "content-security-policy": csp } : {}),
      });
    });

    web.post("/oauth/authorize", async (c) => {
      const body = await c.req.parseBody();
      const ctx = ctxOf(c);
      const parsed = authorizeRequest(ctx.model, authorizeParams(body));
      if (!parsed.ok) return c.html(OAuthErrorPage({ ctx, message: parsed.message }), 400);
      const approved = body.decision === "approve";
      audit(
        db,
        operatorActor(c.get("user")),
        "ai.oauth.authorize",
        parsed.request.connection.id,
        approved ? "ok" : "refused",
      );
      return c.redirect(authorizeRedirect(db, config, parsed.request, approved, app.clock()), 303);
    });
  }

  return web;
}
