import type { z } from "zod";
import {
  type ActionResult,
  actionResultSchema,
  artifactsSchema,
  attentionSchema,
  codebaseSchema,
  conversationRunsSchema,
  conversationSchema,
  createConversationSchema,
  dashboardRunsSchema,
  healthSchema,
  openApiSchema,
  providerListSchema,
  runDetailSchema,
  workflowListSchema,
} from "./types.ts";

export class ArchonError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly path: string,
  ) {
    super(message);
  }
}

export interface ArchonClientOptions {
  baseUrl: string;
  timeoutMs: number;
  /** Extra request headers for Archon's identity header or session cookie; never logged. */
  authHeaders?: Record<string, string>;
  fetch?: typeof fetch;
}

export interface DashboardRunsQuery {
  status?: string;
  codebaseId?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface LaunchRequest {
  conversationId: string;
  message: string;
  adoptRunId?: string;
}

/** Typed access to the Archon HTTP API. Actions are POSTed once and never retried. */
export class ArchonClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: ArchonClientOptions) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  get baseUrl(): string {
    return this.opts.baseUrl.replace(/\/$/, "");
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: "application/json",
      ...this.opts.authHeaders,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (err) {
      throw new ArchonError(`Archon unreachable: ${(err as Error).message}`, null, path);
    }
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 500);
      try {
        const parsed = JSON.parse(text) as { error?: string; message?: string };
        message = parsed.error ?? parsed.message ?? message;
      } catch {}
      throw new ArchonError(`${method} ${path} → ${res.status}: ${message}`, res.status, path);
    }
    const parsed = schema.safeParse(text ? JSON.parse(text) : {});
    if (!parsed.success) {
      throw new ArchonError(
        `${method} ${path}: unexpected response shape (${parsed.error.issues[0]?.message})`,
        res.status,
        path,
      );
    }
    return parsed.data;
  }

  health() {
    return this.request("GET", "/api/health", healthSchema);
  }

  async openApiPaths(): Promise<Set<string>> {
    const doc = await this.request("GET", "/api/openapi.json", openApiSchema);
    const ops = new Set<string>();
    for (const [path, methods] of Object.entries(doc.paths)) {
      for (const method of Object.keys(methods)) ops.add(`${method.toUpperCase()} ${path}`);
    }
    return ops;
  }

  codebases() {
    return this.request("GET", "/api/codebases", codebaseSchema.array());
  }

  dashboardRuns(query: DashboardRunsQuery = {}) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
    const qs = params.toString();
    return this.request("GET", `/api/dashboard/runs${qs ? `?${qs}` : ""}`, dashboardRunsSchema);
  }

  runDetail(runId: string) {
    return this.request("GET", `/api/workflows/runs/${encodeURIComponent(runId)}`, runDetailSchema);
  }

  attention() {
    return this.request("GET", "/api/runs/attention?all=true", attentionSchema);
  }

  workflows() {
    return this.request("GET", "/api/workflows", workflowListSchema);
  }

  providers() {
    return this.request("GET", "/api/providers", providerListSchema);
  }

  artifacts(runId: string) {
    return this.request("GET", `/api/runs/${encodeURIComponent(runId)}/artifacts`, artifactsSchema);
  }

  /** Takes the platform conversation id; the answer carries Archon's database id. */
  conversation(platformId: string) {
    return this.request(
      "GET",
      `/api/conversations/${encodeURIComponent(platformId)}`,
      conversationSchema,
    );
  }

  /** Runs whose `conversation_id` is this database id. */
  conversationRuns(conversationDbId: string) {
    return this.request(
      "GET",
      `/api/workflows/runs?conversationId=${encodeURIComponent(conversationDbId)}&limit=50`,
      conversationRunsSchema,
    );
  }

  createConversation(codebaseId: string) {
    return this.request("POST", "/api/conversations", createConversationSchema, { codebaseId });
  }

  launch(workflow: string, req: LaunchRequest): Promise<ActionResult> {
    return this.request(
      "POST",
      `/api/workflows/${encodeURIComponent(workflow)}/run`,
      actionResultSchema,
      {
        conversationId: req.conversationId,
        message: req.message,
        ...(req.adoptRunId ? { adopt_run_id: req.adoptRunId } : {}),
      },
    );
  }

  private runAction(runId: string, action: string, body: unknown = {}): Promise<ActionResult> {
    return this.request(
      "POST",
      `/api/workflows/runs/${encodeURIComponent(runId)}/${action}`,
      actionResultSchema,
      body,
    );
  }

  resume(runId: string) {
    return this.runAction(runId, "resume");
  }

  abandon(runId: string) {
    return this.runAction(runId, "abandon");
  }

  cancel(runId: string) {
    return this.runAction(runId, "cancel");
  }

  approve(runId: string, comment?: string) {
    return this.runAction(runId, "approve", comment ? { comment } : {});
  }

  reject(runId: string, reason?: string) {
    return this.runAction(runId, "reject", reason ? { reason } : {});
  }

  answer(runId: string, occurrence: string, text?: string, choose?: string[]) {
    return this.runAction(runId, "answer", { occurrence, text, choose });
  }
}
