// A stateful mock of the Archon 0.13.2 HTTP API on SYNTHETIC DEMO DATA. It records every
// action it receives so tests can assert exactly what Mission Control asked Archon to do.
import { Hono } from "hono";
import { REQUIRED_OPERATIONS } from "../src/archon/compat.ts";
import { TERMINAL_STATUSES } from "../src/archon/types.ts";
import {
  SYNTHETIC_ARCHON_VERSION,
  type SyntheticRun,
  syntheticCodebases,
  syntheticProviders,
  syntheticRuns,
  syntheticWorkflowSources,
} from "./archon-fixtures.ts";

export interface RecordedAction {
  method: string;
  path: string;
  body: unknown;
}

export interface MockArchonOptions {
  version?: string;
  now?: () => number;
  /** Operations the mock omits from its OpenAPI document and answers with 404. */
  missing?: string[];
}

export interface MockArchon {
  app: Hono;
  actions: RecordedAction[];
  runs: SyntheticRun[];
  /** Runs Archon reports as stopped at a provider usage limit. */
  usageLimits: { runId: string; workflow: string; resetAt?: string }[];
  reset(): void;
}

export function createMockArchon(opts: MockArchonOptions = {}): MockArchon {
  const now = opts.now ?? Date.now;
  const missing = new Set(opts.missing ?? []);
  const state: MockArchon = {
    app: new Hono(),
    actions: [],
    runs: syntheticRuns(now()),
    usageLimits: [],
    reset() {
      state.actions.length = 0;
      state.runs = syntheticRuns(now());
      state.usageLimits = [];
      conversations.clear();
      attentionAnswered.clear();
    },
  };
  const conversations = new Map<string, string>();
  const attentionAnswered = new Set<string>();
  let sequence = 0;
  const app = state.app;

  const find = (id: string) => state.runs.find((r) => r.id === id);
  const record = async (c: {
    req: { method: string; path: string; json: () => Promise<unknown> };
  }) => {
    let body: unknown = null;
    try {
      body = await c.req.json();
    } catch {}
    state.actions.push({ method: c.req.method, path: c.req.path, body });
    return body as Record<string, unknown> | null;
  };

  app.use("*", async (c, next) => {
    const op = REQUIRED_OPERATIONS.find(
      (o) =>
        missing.has(o.id) &&
        o.method === c.req.method &&
        new RegExp(`^${o.path.replace(/\{[^}]+\}/g, "[^/]+")}$`).test(c.req.path),
    );
    if (op) return c.json({ error: "Not found" }, 404);
    await next();
  });

  app.get("/api/health", (c) =>
    c.json({
      status: "ok",
      adapter: "web",
      version: opts.version ?? SYNTHETIC_ARCHON_VERSION,
      runningWorkflows: state.runs.filter((r) => r.status === "running").length,
      is_docker: true,
      is_wsl: false,
    }),
  );

  app.get("/api/openapi.json", (c) => {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const op of REQUIRED_OPERATIONS) {
      if (missing.has(op.id)) continue;
      paths[op.path] = { ...paths[op.path], [op.method.toLowerCase()]: { summary: op.purpose } };
    }
    return c.json({
      openapi: "3.0.0",
      info: { title: "Archon (synthetic mock)", version: opts.version ?? SYNTHETIC_ARCHON_VERSION },
      paths,
    });
  });

  app.get("/api/codebases", (c) => c.json(syntheticCodebases));

  app.get("/api/dashboard/runs", (c) => {
    const q = c.req.query();
    let runs = state.runs.filter((r) => r.parent_run_id === null || r.parent_run_id === undefined);
    if (q.codebaseId) runs = runs.filter((r) => r.codebase_id === q.codebaseId);
    if (q.search) {
      const needle = q.search.toLowerCase();
      runs = runs.filter(
        (r) => r.user_message.toLowerCase().includes(needle) || r.workflow_name.includes(needle),
      );
    }
    const counts: Record<string, number> = { all: runs.length };
    for (const s of ["pending", "running", "completed", "failed", "cancelled", "paused"]) {
      counts[s] = runs.filter((r) => r.status === s).length;
    }
    if (q.status) runs = runs.filter((r) => r.status === q.status);
    runs = [...runs].sort((a, b) => b.started_at.localeCompare(a.started_at));
    const offset = Number(q.offset ?? 0);
    const limit = Number(q.limit ?? 50);
    return c.json({
      runs: runs.slice(offset, offset + limit).map(({ nodes: _nodes, ...r }) => r),
      total: runs.length,
      counts,
    });
  });

  app.get("/api/conversations/:id", (c) => {
    const id = c.req.param("id");
    if (!conversations.has(id)) return c.json({ error: "Conversation not found" }, 404);
    return c.json({ id: `db-${id}`, platform_conversation_id: id });
  });

  app.get("/api/workflows/runs", (c) => {
    const conversationId = c.req.query("conversationId");
    return c.json({
      runs: state.runs
        .filter((r) => !conversationId || r.conversation_id === conversationId)
        .map(({ nodes: _nodes, ...r }) => r),
    });
  });

  app.get("/api/workflows/runs/:runId", (c) => {
    const run = find(c.req.param("runId"));
    if (!run) return c.json({ error: "Workflow run not found" }, 404);
    const failed = run.nodes.find((n) => n.state === "failed");
    return c.json({
      run: {
        ...run,
        terminal_record: TERMINAL_STATUSES.has(run.status)
          ? { error: failed?.error ?? null, first_failed_node: failed?.node_id ?? null }
          : null,
      },
      events: [{ event_type: "workflow_started", created_at: run.started_at }],
    });
  });

  app.get("/api/runs/attention", (c) =>
    c.json({
      runs: [],
      items: [
        ...state.runs
          .filter((r) => r.status === "paused" && !attentionAnswered.has(r.id))
          .map((r) => ({
            kind: r.gate?.options && !r.gate.legacy ? "attention" : "awaiting_response",
            runId: r.id,
            workflow: r.workflow_name,
            node: r.current_step_name ?? "gate",
            occurrence: `${r.id}:1`,
            message:
              r.gate?.message ?? "Approve the synthetic plan before implementation continues?",
            ...(r.gate?.options
              ? r.gate.legacy
                ? { options: r.gate.options }
                : { form: "select", options: r.gate.options.map(selectOption) }
              : {}),
            pausedAt: r.last_activity_at,
          })),
        ...state.usageLimits.map((l) => ({ kind: "usage_limit", ...l })),
      ],
    }),
  );

  app.get("/api/workflows", (c) =>
    c.json({
      workflows: syntheticWorkflowSources.map(({ name, source }) => ({
        workflow: { name, description: "synthetic" },
        source,
      })),
      recommended: [],
    }),
  );

  app.get("/api/providers", (c) => c.json({ providers: syntheticProviders }));

  app.get("/api/runs/:runId/artifacts", (c) => {
    const run = find(c.req.param("runId"));
    if (!run) return c.json({ error: "Not found" }, 404);
    return c.json({
      files: TERMINAL_STATUSES.has(run.status)
        ? [
            { path: "implementation.md", size: 2048 },
            { path: "test-report.txt", size: 512 },
          ]
        : [],
    });
  });

  app.post("/api/conversations", async (c) => {
    const body = await record(c);
    sequence++;
    const id = `conv-mc-${sequence}`;
    conversations.set(id, String(body?.codebaseId ?? ""));
    return c.json({ conversationId: id, id: `db-${id}` });
  });

  app.post("/api/workflows/:name/run", async (c) => {
    const body = (await record(c)) ?? {};
    const conversationId = String(body.conversationId ?? "");
    const codebaseId = conversations.get(conversationId);
    if (codebaseId === undefined) return c.json({ error: "Conversation not found" }, 404);
    // Archon stores its database id on runs, not the platform id the client sends.
    const dbId = `db-${conversationId}`;
    const open = state.runs.find(
      (r) => r.conversation_id === dbId && !TERMINAL_STATUSES.has(r.status),
    );
    if (open) return c.json({ error: `Conversation has an open run ${open.id}` }, 400);
    const adopt = typeof body.adopt_run_id === "string" ? find(body.adopt_run_id) : undefined;
    if (body.adopt_run_id && (!adopt || !TERMINAL_STATUSES.has(adopt.status))) {
      return c.json({ error: "adopt_run_id must name a terminal run" }, 400);
    }
    sequence++;
    const at = new Date(now()).toISOString();
    state.runs.push({
      id: `run-mc-${String(sequence).padStart(4, "0")}`,
      workflow_name: c.req.param("name"),
      conversation_id: dbId,
      codebase_id: codebaseId,
      codebase_name: syntheticCodebases.find((cb) => cb.id === codebaseId)?.name ?? null,
      status: "running",
      outcome: null,
      user_message: String(body.message ?? ""),
      metadata: {},
      started_at: at,
      completed_at: null,
      last_activity_at: at,
      working_path: adopt?.working_path ?? `/srv/archon/worktrees/mc-${sequence}`,
      parent_run_id: null,
      adopted_from_run_id: adopt?.id ?? null,
      current_step_name: "plan",
      current_step_status: "running",
      total_steps: 4,
      active_nodes: ["plan"],
      owner_observation: "reachable",
      nodes: [{ node_id: "plan", state: "running" }],
    });
    return c.json({ accepted: true, status: "queued" });
  });

  const control = (action: string, apply: (run: SyntheticRun) => Response | null) =>
    app.post(`/api/workflows/runs/:runId/${action}`, async (c) => {
      await record(c);
      const run = find(c.req.param("runId"));
      if (!run) return c.json({ error: "Workflow run not found" }, 404);
      const refused = apply(run);
      if (refused) return refused;
      run.last_activity_at = new Date(now()).toISOString();
      return c.json({ success: true, message: `${action} ok` });
    });

  const terminal = (run: SyntheticRun, status: "cancelled") => {
    run.status = status;
    run.completed_at = new Date(now()).toISOString();
    run.owner_observation = null;
  };

  control("resume", (run) => {
    if (run.status !== "failed")
      return Response.json(
        { error: `Cannot resume workflow in '${run.status}' status` },
        { status: 400 },
      );
    run.status = "running";
    run.outcome = null;
    run.completed_at = null;
    run.owner_observation = "reachable";
    return null;
  });
  control("abandon", (run) => {
    if (TERMINAL_STATUSES.has(run.status))
      return Response.json({ error: "Run is already terminal" }, { status: 400 });
    terminal(run, "cancelled");
    return null;
  });
  control("cancel", (run) => {
    if (run.owner_observation === "unreachable") {
      return Response.json(
        { error: "No live owner answered the cancel request; the run was not changed" },
        { status: 409 },
      );
    }
    terminal(run, "cancelled");
    return null;
  });
  for (const gate of ["approve", "reject", "answer"]) {
    control(gate, (run) => {
      if (run.status !== "paused")
        return Response.json({ error: "Run is not waiting" }, { status: 400 });
      const chosen = state.actions.at(-1)?.body as { choose?: unknown } | null;
      if (gate === "answer" && run.gate?.options && !run.gate.legacy && !validChoice(run, chosen))
        return Response.json(
          { error: "choose must name one of the declared options" },
          { status: 400 },
        );
      attentionAnswered.add(run.id);
      if (gate === "reject") terminal(run, "cancelled");
      else run.status = "running";
      return null;
    });
  }

  app.get("/__mock/actions", (c) => c.json(state.actions));
  app.post("/__mock/reset", (c) => {
    state.reset();
    return c.json({ ok: true });
  });
  app.post("/__mock/runs/:runId/finish", async (c) => {
    const run = find(c.req.param("runId"));
    if (!run) return c.json({ error: "not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      outcome?: "succeeded" | "failed";
      failedNode?: string;
    };
    const at = new Date(now()).toISOString();
    run.status = body.outcome === "failed" ? "failed" : "completed";
    run.outcome = body.outcome ?? "succeeded";
    run.completed_at = at;
    run.last_activity_at = at;
    run.owner_observation = null;
    run.metadata = {
      ...run.metadata,
      total_cost_usd: 0.5,
      total_tokens_in: 100000,
      total_tokens_out: 9000,
    };
    if (body.failedNode)
      run.nodes.push({ node_id: body.failedNode, state: "failed", error: "synthetic failure" });
    return c.json(run);
  });

  return state;
}

const SELECT_LABELS: Record<string, { label: string; does: string }> = {
  finish: {
    label: "Finish, leave as draft",
    does: "Ends the run with the pull request left as an open draft.",
  },
  ready: { label: "Mark the pull request ready", does: "Takes the pull request out of draft." },
  rerun: { label: "Rerun delivery", does: "Runs the delivery stage again with a note." },
};

/** One option of Archon 0.13.2's select form, with synthetic wording. */
function selectOption(id: string) {
  const { label, does } = SELECT_LABELS[id] ?? { label: `Synthetic ${id}`, does: "Synthetic." };
  return { id, label, does, value: { id, label, does, effect: id, ruling: "" } };
}

/** Archon accepts a select answer only when `choose` holds one declared option id. */
function validChoice(run: SyntheticRun, body: { choose?: unknown } | null): boolean {
  const choose = body?.choose;
  return (
    Array.isArray(choose) &&
    choose.length === 1 &&
    typeof choose[0] === "string" &&
    (run.gate?.options ?? []).includes(choose[0])
  );
}
