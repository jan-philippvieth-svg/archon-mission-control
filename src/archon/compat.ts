import type { ArchonClient } from "./client.ts";

/** Archon releases this version of Mission Control was tested against. */
export const TESTED_ARCHON_VERSIONS: readonly string[] = ["0.13.2"];

export type OperationId =
  | "health"
  | "codebases"
  | "dashboardRuns"
  | "runDetail"
  | "attention"
  | "workflows"
  | "providers"
  | "artifacts"
  | "conversation"
  | "conversationRuns"
  | "createConversation"
  | "launch"
  | "resume"
  | "abandon"
  | "cancel"
  | "approve"
  | "reject"
  | "answer";

export interface Operation {
  id: OperationId;
  method: "GET" | "POST";
  path: string;
  kind: "read" | "action";
  purpose: string;
}

export const REQUIRED_OPERATIONS: readonly Operation[] = [
  {
    id: "health",
    method: "GET",
    path: "/api/health",
    kind: "read",
    purpose: "version and liveness",
  },
  { id: "codebases", method: "GET", path: "/api/codebases", kind: "read", purpose: "projects" },
  {
    id: "dashboardRuns",
    method: "GET",
    path: "/api/dashboard/runs",
    kind: "read",
    purpose: "runs across projects, current step, counts",
  },
  {
    id: "runDetail",
    method: "GET",
    path: "/api/workflows/runs/{runId}",
    kind: "read",
    purpose: "node states, events, failing node",
  },
  {
    id: "attention",
    method: "GET",
    path: "/api/runs/attention",
    kind: "read",
    purpose: "open operator decisions (gates, questions)",
  },
  {
    id: "workflows",
    method: "GET",
    path: "/api/workflows",
    kind: "read",
    purpose: "available workflows",
  },
  {
    id: "providers",
    method: "GET",
    path: "/api/providers",
    kind: "read",
    purpose: "registered providers, built-in and extensions",
  },
  {
    id: "artifacts",
    method: "GET",
    path: "/api/runs/{runId}/artifacts",
    kind: "read",
    purpose: "run artifacts and reports",
  },
  {
    id: "conversation",
    method: "GET",
    path: "/api/conversations/{id}",
    kind: "read",
    purpose: "conversation database id for the run lookup",
  },
  {
    id: "conversationRuns",
    method: "GET",
    path: "/api/workflows/runs",
    kind: "read",
    purpose: "runs of a conversation, to link a launch",
  },
  {
    id: "createConversation",
    method: "POST",
    path: "/api/conversations",
    kind: "action",
    purpose: "one conversation per work item",
  },
  {
    id: "launch",
    method: "POST",
    path: "/api/workflows/{name}/run",
    kind: "action",
    purpose: "invoke, and adopt with adopt_run_id",
  },
  {
    id: "resume",
    method: "POST",
    path: "/api/workflows/runs/{runId}/resume",
    kind: "action",
    purpose: "resume a failed run",
  },
  {
    id: "abandon",
    method: "POST",
    path: "/api/workflows/runs/{runId}/abandon",
    kind: "action",
    purpose: "abandon a run whose owner died",
  },
  {
    id: "cancel",
    method: "POST",
    path: "/api/workflows/runs/{runId}/cancel",
    kind: "action",
    purpose: "operator-confirmed pause or emergency stop",
  },
  {
    id: "approve",
    method: "POST",
    path: "/api/workflows/runs/{runId}/approve",
    kind: "action",
    purpose: "operator answers an approval gate",
  },
  {
    id: "reject",
    method: "POST",
    path: "/api/workflows/runs/{runId}/reject",
    kind: "action",
    purpose: "operator rejects an approval gate",
  },
  {
    id: "answer",
    method: "POST",
    path: "/api/workflows/runs/{runId}/answer",
    kind: "action",
    purpose: "operator answers an attention wait",
  },
];

export interface CompatReport {
  checkedAt: string;
  reachable: boolean;
  error: string | null;
  version: string | null;
  versionTested: boolean;
  versionAcknowledged: boolean;
  available: Record<OperationId, boolean>;
  /** Archon actions are allowed only on a tested or operator-acknowledged version that offers them. */
  actionsAllowed: boolean;
}

function noneAvailable(): Record<OperationId, boolean> {
  return Object.fromEntries(REQUIRED_OPERATIONS.map((o) => [o.id, false])) as Record<
    OperationId,
    boolean
  >;
}

export async function probeCompatibility(
  client: ArchonClient,
  acknowledgedVersion: string | null,
  now: () => Date = () => new Date(),
): Promise<CompatReport> {
  const checkedAt = now().toISOString();
  try {
    const health = await client.health();
    const ops = await client.openApiPaths();
    const available = noneAvailable();
    for (const op of REQUIRED_OPERATIONS) available[op.id] = ops.has(`${op.method} ${op.path}`);
    const version = health.version ?? null;
    const versionTested = version !== null && TESTED_ARCHON_VERSIONS.includes(version);
    const versionAcknowledged = version !== null && version === acknowledgedVersion;
    return {
      checkedAt,
      reachable: true,
      error: null,
      version,
      versionTested,
      versionAcknowledged,
      available,
      actionsAllowed: versionTested || versionAcknowledged,
    };
  } catch (err) {
    return {
      checkedAt,
      reachable: false,
      error: (err as Error).message,
      version: null,
      versionTested: false,
      versionAcknowledged: false,
      available: noneAvailable(),
      actionsAllowed: false,
    };
  }
}

export function actionAvailable(
  report: CompatReport | null,
  id: OperationId,
): { ok: boolean; reason: string } {
  if (!report?.reachable) return { ok: false, reason: "Archon is unreachable" };
  if (!report.actionsAllowed) {
    return {
      ok: false,
      reason: `Archon ${report.version ?? "(version not reported)"} is untested; acknowledge it in the Operator view to enable actions`,
    };
  }
  if (!report.available[id]) return { ok: false, reason: `this Archon does not offer ${id}` };
  return { ok: true, reason: "" };
}
