// SYNTHETIC DEMO DATA. Every project, run and number below is invented for tests and demos.
import type { ArchonRun } from "../src/archon/types.ts";

export const SYNTHETIC_ARCHON_VERSION = "0.13.2";

export const syntheticCodebases = [
  {
    id: "cb-demo-api",
    name: "demo-org/demo-api",
    repository_url: "https://github.com/demo-org/demo-api",
    default_branch: "main",
  },
  {
    id: "cb-demo-web",
    name: "demo-org/demo-web",
    repository_url: "https://github.com/demo-org/demo-web",
    default_branch: "main",
  },
  {
    id: "cb-demo-docs",
    name: "demo-org/demo-docs",
    repository_url: "https://github.com/demo-org/demo-docs",
    default_branch: "main",
  },
];

type RunSeed = Partial<ArchonRun> &
  Pick<ArchonRun, "id" | "workflow_name" | "codebase_id" | "status"> & {
    startedMinutesAgo: number;
    durationMinutes?: number;
    idleMinutes?: number;
    nodes?: Array<{ node_id: string; state: string; error?: string }>;
  };

const seeds: RunSeed[] = [
  {
    id: "run-api-0001",
    workflow_name: "demo-implement",
    codebase_id: "cb-demo-api",
    status: "running",
    startedMinutesAgo: 25,
    idleMinutes: 1,
    current_step_name: "implement",
    current_step_status: "running",
    total_steps: 5,
    active_nodes: ["implement"],
    owner_observation: "reachable",
    working_path: "/srv/archon/worktrees/demo-api/run-api-0001",
    user_message: "Add pagination to the list endpoint",
    metadata: { total_cost_usd: 0.42, total_tokens_in: 120000, total_tokens_out: 18000 },
    nodes: [
      { node_id: "plan", state: "completed" },
      { node_id: "implement", state: "running" },
    ],
  },
  {
    id: "run-api-0002",
    workflow_name: "demo-implement",
    codebase_id: "cb-demo-api",
    status: "completed",
    outcome: "succeeded",
    startedMinutesAgo: 300,
    durationMinutes: 48,
    working_path: "/srv/archon/worktrees/demo-api/run-api-0002",
    user_message: "Validate request headers",
    metadata: { total_cost_usd: 1.37, total_tokens_in: 410000, total_tokens_out: 52000 },
    nodes: [
      { node_id: "plan", state: "completed" },
      { node_id: "implement", state: "completed" },
      { node_id: "create-pr", state: "completed" },
    ],
  },
  {
    id: "run-web-0003",
    workflow_name: "demo-implement",
    codebase_id: "cb-demo-web",
    status: "failed",
    outcome: "failed",
    startedMinutesAgo: 140,
    durationMinutes: 35,
    working_path: "/srv/archon/worktrees/demo-web/run-web-0003",
    user_message: "Dark mode toggle",
    metadata: { total_cost_usd: 0.88, total_tokens_in: 260000, total_tokens_out: 31000 },
    nodes: [
      { node_id: "plan", state: "completed" },
      { node_id: "implement", state: "completed" },
      { node_id: "create-pr", state: "failed", error: "push rejected: synthetic network error" },
    ],
  },
  {
    id: "run-web-0004",
    workflow_name: "demo-review",
    codebase_id: "cb-demo-web",
    status: "paused",
    startedMinutesAgo: 90,
    idleMinutes: 70,
    current_step_name: "approve-plan",
    total_steps: 4,
    working_path: "/srv/archon/worktrees/demo-web/run-web-0004",
    user_message: "Refactor the settings page",
    metadata: { total_cost_usd: 0.21, total_tokens_unknown: true },
    nodes: [{ node_id: "approve-plan", state: "running" }],
  },
  {
    id: "run-docs-0005",
    workflow_name: "demo-implement",
    codebase_id: "cb-demo-docs",
    status: "running",
    startedMinutesAgo: 400,
    idleMinutes: 260,
    current_step_name: "implement",
    current_step_status: "running",
    total_steps: 5,
    owner_observation: "unreachable",
    working_path: "/srv/archon/worktrees/demo-docs/run-docs-0005",
    user_message: "Write the install guide",
    metadata: { total_cost_usd: 0.65, total_tokens_in: 150000, total_tokens_out: 22000 },
    nodes: [{ node_id: "implement", state: "running" }],
  },
  {
    id: "run-docs-0006",
    workflow_name: "demo-implement",
    codebase_id: "cb-demo-docs",
    status: "cancelled",
    startedMinutesAgo: 1500,
    durationMinutes: 12,
    working_path: "/srv/archon/worktrees/demo-docs/run-docs-0006",
    user_message: "Fix broken links",
    metadata: {},
    nodes: [],
  },
];

export interface SyntheticRun extends ArchonRun {
  nodes: Array<{ node_id: string; state: string; error?: string }>;
  /**
   * What the run's gate asks while it is paused; a plan approval by default. Options are served
   * as Archon 0.13.2's select form, or as the bare strings of earlier builds when `legacy`.
   */
  gate?: { message: string; options?: string[]; legacy?: boolean };
}

export function syntheticRuns(now: number): SyntheticRun[] {
  const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  return seeds.map(({ startedMinutesAgo, durationMinutes, idleMinutes, nodes, ...seed }) => {
    const codebase = syntheticCodebases.find((c) => c.id === seed.codebase_id);
    const completed =
      durationMinutes === undefined ? null : iso(startedMinutesAgo - durationMinutes);
    return {
      conversation_id: `conv-${seed.id}`,
      codebase_name: codebase?.name ?? null,
      outcome: null,
      user_message: "",
      metadata: {},
      working_path: null,
      parent_run_id: null,
      adopted_from_run_id: null,
      current_step_name: null,
      current_step_status: null,
      total_steps: null,
      active_nodes: [],
      owner_observation: null,
      ...seed,
      started_at: iso(startedMinutesAgo),
      completed_at: completed,
      last_activity_at: completed ?? iso(idleMinutes ?? 0),
      nodes: nodes ?? [],
    };
  });
}

/** Where each synthetic workflow comes from, as Archon's `source`; extension packs are `installed`. */
export const syntheticWorkflowSources: Array<{ name: string; source: string }> = [
  { name: "demo-implement", source: "project" },
  { name: "demo-review", source: "bundled" },
  { name: "demo-fix-ci", source: "global" },
  { name: "demo-extension-workflow", source: "installed" },
];

/** Two built-in providers and one extension provider. */
export const syntheticProviders = [
  { id: "demo-provider-a", displayName: "Demo provider A", capabilities: [], builtIn: true },
  { id: "demo-provider-b", displayName: "Demo provider B", capabilities: [], builtIn: true },
  {
    id: "demo-extension-provider",
    displayName: "Demo extension provider",
    capabilities: [],
    builtIn: false,
  },
];
