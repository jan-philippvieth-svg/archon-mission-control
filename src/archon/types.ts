// Subsets of Archon 0.13.2 wire shapes. Objects are loose so fields added by newer Archon
// releases pass through without breaking parsing.
import { z } from "zod";
import { log } from "../log.ts";

export const runStatuses = [
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "paused",
] as const;
export type RunStatus = (typeof runStatuses)[number];
export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export const healthSchema = z.looseObject({
  status: z.string(),
  version: z.string().optional(),
  runningWorkflows: z.number().optional(),
  is_docker: z.boolean().optional(),
});
export type ArchonHealth = z.infer<typeof healthSchema>;

export const codebaseSchema = z.looseObject({
  id: z.string(),
  name: z.string(),
  repository_url: z.string().nullable().optional(),
  default_branch: z.string().nullable().optional(),
});
export type Codebase = z.infer<typeof codebaseSchema>;

export const runSchema = z.looseObject({
  id: z.string(),
  workflow_name: z.string(),
  conversation_id: z.string().nullable(),
  codebase_id: z.string().nullable(),
  codebase_name: z.string().nullable().optional(),
  status: z.enum(runStatuses),
  outcome: z.enum(["succeeded", "failed"]).nullable().optional(),
  user_message: z.string().optional().default(""),
  metadata: z.record(z.string(), z.unknown()).default({}),
  started_at: z.string(),
  completed_at: z.string().nullable(),
  last_activity_at: z.string().nullable(),
  working_path: z.string().nullable().optional(),
  parent_run_id: z.string().nullable().optional(),
  adopted_from_run_id: z.string().nullable().optional(),
  current_step_name: z.string().nullable().optional(),
  current_step_status: z.enum(["running", "completed", "failed"]).nullable().optional(),
  total_steps: z.number().nullable().optional(),
  active_nodes: z.array(z.string()).optional(),
  owner_observation: z.enum(["reachable", "unreachable", "unknown"]).nullable().optional(),
});
export type ArchonRun = z.infer<typeof runSchema>;

export const dashboardRunsSchema = z.looseObject({
  runs: z.array(runSchema),
  total: z.number(),
  counts: z.record(z.string(), z.number()),
});
export type DashboardRuns = z.infer<typeof dashboardRunsSchema>;

const nodeStateSchema = z.looseObject({
  node_id: z.string(),
  state: z.string(),
  error: z.string().optional(),
});

export const runDetailSchema = z.looseObject({
  run: runSchema.extend({
    nodes: z.array(nodeStateSchema).default([]),
    terminal_record: z
      .looseObject({
        error: z.string().nullable().optional(),
        first_failed_node: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
  events: z
    .array(z.looseObject({ event_type: z.string().optional(), created_at: z.string() }))
    .default([]),
});
export type RunDetail = z.infer<typeof runDetailSchema>;

/** One answer a gate offers; `choose` in Archon's answer body carries its `id`. */
export interface AttentionOption {
  id: string;
  label: string;
  does?: string;
  effect?: string;
}

const optionValueSchema = z.looseObject({
  id: z.string().min(1).optional(),
  label: z.string().optional(),
  does: z.string().optional(),
  effect: z.string().optional(),
});

/**
 * Archon 0.13.2 sends `{id, label, does, value: {id, label, does, effect, ruling}}`; earlier
 * builds sent a bare string or `{value: string}`.
 */
const attentionOptionSchema = z
  .union([
    z.string().min(1),
    z.looseObject({
      id: z.string().min(1).optional(),
      label: z.string().optional(),
      does: z.string().optional(),
      value: z
        .union([z.string().min(1), optionValueSchema])
        .nullable()
        .optional(),
    }),
  ])
  .transform((o, ctx): AttentionOption => {
    if (typeof o === "string") return { id: o, label: o };
    const value: z.infer<typeof optionValueSchema> =
      typeof o.value === "string" ? { id: o.value } : (o.value ?? {});
    const id = o.id ?? value.id;
    if (!id) {
      ctx.addIssue({ code: "custom", message: "option without an id" });
      return z.NEVER;
    }
    const does = o.does || value.does;
    return {
      id,
      label: o.label || value.label || id,
      ...(does ? { does } : {}),
      ...(value.effect ? { effect: value.effect } : {}),
    };
  });

const unknownOptionShapesLogged = new Set<string>();

/** A shape this client does not know reads as no options, logged once per occurrence. */
function attentionOptions(
  item: { runId: string; occurrence?: string },
  raw: unknown,
): AttentionOption[] | undefined {
  if (raw === undefined) return undefined;
  const parsed = attentionOptionSchema.array().safeParse(raw);
  if (parsed.success) return parsed.data;
  const key = `${item.runId}:${item.occurrence ?? ""}`;
  if (!unknownOptionShapesLogged.has(key)) {
    unknownOptionShapesLogged.add(key);
    log.warn("attention options in an unknown shape read as none", {
      runId: item.runId,
      occurrence: item.occurrence ?? null,
      issue: parsed.error.issues[0]?.message ?? null,
    });
  }
  return undefined;
}

const attentionItemFields = z.object({
  kind: z.enum(["attention", "awaiting_response", "usage_limit", "unreadable"]),
  runId: z.string(),
  workflow: z.string(),
  node: z.string().optional(),
  occurrence: z.string().optional(),
  message: z.string().optional(),
  pausedAt: z.string().nullable().optional(),
  resetAt: z.string().optional(),
  detail: z.string().optional(),
  /** `select` for a gate that is answered with `choose`, `message` for free text. */
  form: z.string().optional(),
});

export const attentionItemSchema = z
  .looseObject({ ...attentionItemFields.shape, options: z.unknown().optional() })
  .transform(
    ({
      options,
      ...item
    }): z.infer<typeof attentionItemFields> & {
      options?: AttentionOption[];
    } => {
      const parsed = attentionOptions(item, options);
      return parsed ? { ...item, options: parsed } : item;
    },
  );
export type AttentionItem = z.infer<typeof attentionItemSchema>;

export const attentionSchema = z.looseObject({
  items: z.array(attentionItemSchema),
});

export const workflowListSchema = z.looseObject({
  workflows: z.array(
    z.looseObject({
      workflow: z.looseObject({ name: z.string() }),
      /** `project`, `global`, `bundled`, or `installed` for extension packs. */
      source: z.string().optional(),
    }),
  ),
});

export const providerListSchema = z.looseObject({
  providers: z.array(
    z.looseObject({
      id: z.string(),
      displayName: z.string().optional(),
      /** false for providers that extensions register. */
      builtIn: z.boolean().optional(),
    }),
  ),
});

export const artifactsSchema = z.looseObject({
  files: z.array(z.looseObject({ path: z.string(), size: z.number().optional() })),
});

export const createConversationSchema = z.looseObject({
  conversationId: z.string(),
  id: z.string(),
});

export const conversationSchema = z.looseObject({ id: z.string() });

export const conversationRunsSchema = z.looseObject({
  runs: z.array(
    z.looseObject({
      id: z.string(),
      status: z.string(),
      user_message: z.string().nullable().optional(),
      started_at: z.string().nullable().optional(),
    }),
  ),
});

export const actionResultSchema = z.looseObject({
  success: z.boolean().optional(),
  accepted: z.boolean().optional(),
  message: z.string().optional(),
  status: z.string().optional(),
});
export type ActionResult = z.infer<typeof actionResultSchema>;

export interface RunUsage {
  costUsd: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  /** Archon marks token totals unknown when a provider did not report them. */
  tokensUnknown: boolean;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Reads Archon's provider-reported usage (`total_cost_usd`, `total_tokens_in/out`) from run metadata. */
export function runUsage(metadata: Record<string, unknown>): RunUsage {
  const unknownFlag =
    Object.hasOwn(metadata, "total_tokens_unknown") && metadata.total_tokens_unknown !== false;
  const tokensIn = num(metadata.total_tokens_in);
  const tokensOut = num(metadata.total_tokens_out);
  const hasTokenFields =
    Object.hasOwn(metadata, "total_tokens_in") || Object.hasOwn(metadata, "total_tokens_out");
  return {
    costUsd: num(metadata.total_cost_usd),
    tokensIn: unknownFlag ? null : tokensIn,
    tokensOut: unknownFlag ? null : tokensOut,
    tokensUnknown: unknownFlag || (hasTokenFields && (tokensIn === null || tokensOut === null)),
  };
}

export const openApiSchema = z.looseObject({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
});
