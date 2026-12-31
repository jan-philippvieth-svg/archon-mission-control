// The single entry point every transport calls: the read API, MCP over HTTP and stdio, and the
// dashboard's and the CLI's connection test. Each call re-checks its connection, is rate limited, runs one
// read-only tool and writes exactly one audit row, whatever its outcome.
import type { App } from "../app.ts";
import { log } from "../log.ts";
import { type Actor, audit } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import { ReadModel } from "../web/data.ts";
import {
  actorOf,
  type Connection,
  connectionState,
  getConnection,
  principalOf,
} from "./connections.ts";
import {
  CONTRACTS,
  ERROR_CODES,
  type ErrorCode,
  type ErrorEnvelope,
  NOTICE,
  READ_API_VERSION,
} from "./contract.ts";
import { RateLimiter } from "./ratelimit.ts";
import { findTool, READ_TOOLS, ReadError, type ToolContext } from "./tools.ts";

export type Via = "read-api" | "mcp-http" | "mcp-stdio" | "dashboard-test" | "cli-test";

/** Paths that test a connection on an operator's behalf; their calls do not show the client connected. */
export const TEST_VIAS: readonly Via[] = ["dashboard-test", "cli-test"];

export type CallOutcome =
  | { ok: true; status: 200; envelope: Record<string, unknown> }
  | { ok: false; status: number; envelope: ErrorEnvelope };

const REQUESTED_BUDGET = 100;

export class ReadService {
  private readonly limiter: RateLimiter;

  constructor(private readonly app: App) {
    this.limiter = new RateLimiter(app.config.ai.rateLimitPerMinute);
  }

  get tools() {
    return READ_TOOLS;
  }

  async call(connectionId: string, name: string, raw: unknown, via: Via): Promise<CallOutcome> {
    const { config, db } = this.app;
    const now = this.app.clock();
    const generatedAt = new Date(now).toISOString();
    const tool = findTool(name);
    const subject: { project: string | null; run: string | null; requested: string | null } = {
      project: null,
      run: null,
      requested: null,
    };
    const conn: Connection | null = getConnection(db, connectionId);
    let outcome: CallOutcome;
    try {
      if (!conn) throw new ReadError("unauthenticated", "unknown connection");
      const state = connectionState(conn, config, now);
      if (state !== "active") throw new ReadError("unauthenticated", `connection ${state}`);
      const wait = this.limiter.take(conn.id, now);
      if (wait !== null)
        throw new ReadError(
          "rate_limited",
          `more than ${config.ai.rateLimitPerMinute} calls per minute`,
          wait,
        );
      if (!tool) throw new ReadError("not_found", "unknown tool");
      const model = new ReadModel(this.app, principalOf(conn));
      const notFound = (what: string, id: string) => {
        subject.requested = id.slice(0, REQUESTED_BUDGET);
        return new ReadError("not_found", `unknown ${what}`);
      };
      const ctx: ToolContext = {
        model,
        generatedAt,
        runDetail: (id) => this.app.archon.runDetail(id),
        project(id) {
          if (!model.canSee(id)) throw notFound("project", id);
          subject.project = id;
          return id;
        },
        run(id) {
          const stored = model.storedRun(id);
          if (!stored) throw notFound("run", id);
          subject.run = id;
          return stored;
        },
      };
      const result = await tool.run(ctx, raw);
      outcome = {
        ok: true,
        status: 200,
        envelope: {
          apiVersion: READ_API_VERSION,
          tool: name,
          generatedAt,
          notice: NOTICE,
          sources: result.sources,
          ...(tool.contract.paged ? { page: result.page } : {}),
          data: result.data,
        },
      };
    } catch (err) {
      outcome = this.failure(err, tool ? name : null, generatedAt);
    }
    const resultBytes = Buffer.byteLength(JSON.stringify(outcome.envelope));
    audit(
      db,
      conn ? actorOf(conn) : { name: `ai:${connectionId}`, kind: "ai-connection" },
      `ai.tool.${tool ? tool.contract.name : "unknown"}`,
      subject.project ?? subject.run,
      outcome.ok ? "ok" : outcome.status >= 500 ? "failed" : "refused",
      {
        connection: connectionId,
        clientType: conn?.clientType ?? null,
        transport: conn?.transport ?? null,
        via,
        ...(tool ? {} : { requested: name.slice(0, REQUESTED_BUDGET) }),
        ...(subject.requested ? { requested: subject.requested } : {}),
        resultBytes,
        ...(outcome.ok ? {} : { error: outcome.envelope.error.code }),
      },
      generatedAt,
    );
    return outcome;
  }

  private failure(err: unknown, tool: string | null, generatedAt: string): CallOutcome {
    const known = err instanceof ReadError ? err : null;
    if (!known) log.error("read API tool failed", { tool, error: String(err) });
    const code = known?.code ?? "internal";
    return {
      ok: false,
      status: ERROR_CODES[code],
      envelope: {
        apiVersion: READ_API_VERSION,
        tool,
        generatedAt,
        error: {
          code,
          message: known?.message ?? "internal error; the server log has the detail",
          ...(known?.retryAfterSeconds ? { retryAfterSeconds: known.retryAfterSeconds } : {}),
        },
      },
    };
  }
}

export type TestResult =
  { ok: true; projects: number } | { ok: false; tool: string; code: ErrorCode; message: string };

/** Calls two tools as the connection would and audits the outcome as `ai.connection.test`. */
export async function testConnection(
  service: ReadService,
  db: Db,
  conn: Connection,
  actor: Actor,
  via: Via,
): Promise<TestResult> {
  let projects = 0;
  for (const tool of ["list_projects", "get_autonomy_status"] as const) {
    const out = await service.call(conn.id, tool, {}, via);
    if (!out.ok) {
      const { code, message } = out.envelope.error;
      audit(db, actor, "ai.connection.test", conn.id, "refused", { tool, error: code });
      return { ok: false, tool, code, message };
    }
    if (tool === "list_projects")
      projects = CONTRACTS.list_projects.data.parse(out.envelope.data).projects.length;
  }
  audit(db, actor, "ai.connection.test", conn.id, "ok", { projects });
  return { ok: true, projects };
}
