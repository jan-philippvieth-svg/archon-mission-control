// The single queue shared by the backlog UI, the orchestrator and the scheduler. Every
// mutation goes through applyQueueCommand, which appends a queue_events row and updates the
// work_items projection in one transaction.
import { z } from "zod";
import { type Config, type ProjectConfig, taskClasses } from "../config/schema.ts";
import type { Actor } from "../store/audit.ts";
import { type Db, json } from "../store/db.ts";

export const itemStates = ["queued", "active", "needs_decision", "done", "dropped"] as const;
export type ItemState = (typeof itemStates)[number];
export type Phase = "local_dev" | "waiting_external_ci" | "heavy_local";

export interface WorkItem {
  id: string;
  projectId: string;
  title: string;
  body: string;
  source: "dashboard" | "github";
  issueNumber: number | null;
  issueUrl: string | null;
  labels: string[];
  taskClass: (typeof taskClasses)[number];
  workflow: string | null;
  manualScore: number | null;
  pinned: boolean;
  paused: boolean;
  deferredUntil: string | null;
  state: ItemState;
  phase: Phase | null;
  branch: string | null;
  baseBranch: string | null;
  files: string[];
  interfaces: string[];
  databases: string[];
  ports: number[];
  isolated: boolean;
  conversationId: string | null;
  currentRunId: string | null;
  autoResumes: number;
  createdBy: string;
  createdAt: string;
  waitingSince: string;
  updatedAt: string;
  dependsOn: string[];
}

interface ItemRow {
  id: string;
  project_id: string;
  title: string;
  body: string;
  source: string;
  issue_number: number | null;
  issue_url: string | null;
  labels: string;
  task_class: string;
  workflow: string | null;
  manual_rank: number | null;
  pinned: number;
  paused: number;
  deferred_until: string | null;
  state: string;
  phase: string | null;
  branch: string | null;
  base_branch: string | null;
  files: string;
  interfaces: string;
  databases: string;
  ports: string;
  isolated: number;
  conversation_id: string | null;
  current_run_id: string | null;
  auto_resumes: number;
  created_by: string;
  created_at: string;
  waiting_since: string;
  updated_at: string;
}

export interface Project {
  id: string;
  name: string;
  realm: string;
  repo: string | null;
  workflow: string;
  baseBranch: string;
  priority: number;
  configuredPriority: number;
  paused: boolean;
}

const slug = z.string().min(1).max(200);
const isoDate = z.string().datetime();

const scopeFields = {
  branch: z.string().max(200).optional(),
  baseBranch: z.string().max(200).optional(),
  files: z.array(z.string().max(300)).max(50).optional(),
  interfaces: z.array(z.string().max(100)).max(20).optional(),
  databases: z.array(z.string().max(100)).max(20).optional(),
  ports: z.array(z.number().int().min(1).max(65535)).max(20).optional(),
  isolated: z.boolean().optional(),
};

export const createCommandSchema = z.object({
  type: z.literal("create"),
  projectId: slug,
  title: z.string().trim().min(1).max(200),
  body: z.string().max(10_000).default(""),
  taskClass: z.enum(taskClasses).optional(),
  workflow: slug.optional(),
  dependsOn: z.array(slug).max(20).optional(),
  source: z.enum(["dashboard", "github"]).default("dashboard"),
  issueNumber: z.number().int().positive().optional(),
  issueUrl: z.string().url().optional(),
  labels: z.array(z.string()).optional(),
  manualScore: z.number().optional(),
  ...scopeFields,
});

export const queueCommandSchema = z.discriminatedUnion("type", [
  createCommandSchema,
  z.object({ type: z.literal("move"), itemId: slug, direction: z.enum(["up", "down"]) }),
  z.object({ type: z.literal("moveBefore"), itemId: slug, beforeItemId: slug.nullable() }),
  z.object({ type: z.literal("pin"), itemId: slug, pinned: z.boolean() }),
  z.object({
    type: z.literal("pause"),
    itemId: slug,
    paused: z.boolean(),
    /** Pausing an active item cancels its Archon run, so it must be confirmed. */
    confirmRunning: z.boolean().optional(),
  }),
  z.object({ type: z.literal("defer"), itemId: slug, until: isoDate.nullable() }),
  z.object({ type: z.literal("clearOverride"), itemId: slug }),
  z.object({ type: z.literal("setClass"), itemId: slug, taskClass: z.enum(taskClasses) }),
  z.object({ type: z.literal("setScope"), itemId: slug, ...scopeFields }),
  z.object({ type: z.literal("addDependency"), itemId: slug, dependsOn: slug }),
  z.object({ type: z.literal("removeDependency"), itemId: slug, dependsOn: slug }),
  z.object({ type: z.literal("drop"), itemId: slug }),
  z.object({ type: z.literal("requeue"), itemId: slug }),
  z.object({
    type: z.literal("setProjectPriority"),
    projectId: slug,
    priority: z.number().int().min(0).max(100),
  }),
  z.object({ type: z.literal("pauseProject"), projectId: slug, paused: z.boolean() }),
  z.object({ type: z.literal("moveProject"), projectId: slug, direction: z.enum(["up", "down"]) }),
]);
export type QueueCommand = z.input<typeof queueCommandSchema>;

/** State transitions owned by the orchestrator; they share the same event log. */
export type LifecycleCommand =
  | { type: "started"; itemId: string; runId: string; conversationId: string }
  | { type: "conversation"; itemId: string; conversationId: string }
  | { type: "phase"; itemId: string; phase: Phase }
  | { type: "autoResumed"; itemId: string; runId: string }
  | { type: "needsDecision"; itemId: string; reason: string }
  | {
      type: "finished";
      itemId: string;
      runId: string;
      outcome: "succeeded" | "failed" | "cancelled";
    }
  | { type: "released"; itemId: string; reason: string }
  | { type: "labels"; itemId: string; labels: string[] };

export class QueueError extends Error {}

function toItem(row: ItemRow, deps: string[]): WorkItem {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    body: row.body,
    source: row.source as WorkItem["source"],
    issueNumber: row.issue_number,
    issueUrl: row.issue_url,
    labels: json<string[]>(row.labels, []),
    taskClass: row.task_class as WorkItem["taskClass"],
    workflow: row.workflow,
    manualScore: row.manual_rank,
    pinned: row.pinned === 1,
    paused: row.paused === 1,
    deferredUntil: row.deferred_until,
    state: row.state as ItemState,
    phase: row.phase as Phase | null,
    branch: row.branch,
    baseBranch: row.base_branch,
    files: json<string[]>(row.files, []),
    interfaces: json<string[]>(row.interfaces, []),
    databases: json<string[]>(row.databases, []),
    ports: json<number[]>(row.ports, []),
    isolated: row.isolated === 1,
    conversationId: row.conversation_id,
    currentRunId: row.current_run_id,
    autoResumes: row.auto_resumes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    waitingSince: row.waiting_since,
    updatedAt: row.updated_at,
    dependsOn: deps,
  };
}

export class Queue {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly clock: () => number = Date.now,
  ) {}

  private now(): string {
    return new Date(this.clock()).toISOString();
  }

  /** Mirrors configured projects; operator priority and pause survive restarts. */
  syncProjects(projects: ProjectConfig[]): void {
    const at = this.now();
    this.db.transaction(() => {
      for (const p of projects) {
        const existing = this.db
          .query<{ configured_priority: number }, [string]>(
            "SELECT configured_priority FROM projects WHERE id = ?",
          )
          .get(p.codebaseId);
        if (!existing) {
          this.db
            .query(
              "INSERT INTO projects (id, name, realm, repo, workflow, base_branch, priority, configured_priority, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              p.codebaseId,
              p.name,
              p.realm,
              p.repo ?? null,
              p.workflow,
              p.baseBranch,
              p.priority,
              p.priority,
              at,
            );
        } else {
          this.db
            .query(
              `UPDATE projects SET name = ?, realm = ?, repo = ?, workflow = ?, base_branch = ?, configured_priority = ?,
               priority = CASE WHEN configured_priority = priority THEN ? ELSE priority END, updated_at = ? WHERE id = ?`,
            )
            .run(
              p.name,
              p.realm,
              p.repo ?? null,
              p.workflow,
              p.baseBranch,
              p.priority,
              p.priority,
              at,
              p.codebaseId,
            );
        }
      }
    })();
  }

  projects(): Project[] {
    return this.db
      .query<
        {
          id: string;
          name: string;
          realm: string;
          repo: string | null;
          workflow: string;
          base_branch: string;
          priority: number;
          configured_priority: number;
          paused: number;
        },
        []
      >("SELECT * FROM projects ORDER BY priority DESC, name")
      .all()
      .map((r) => ({
        id: r.id,
        name: r.name,
        realm: r.realm,
        repo: r.repo,
        workflow: r.workflow,
        baseBranch: r.base_branch,
        priority: r.priority,
        configuredPriority: r.configured_priority,
        paused: r.paused === 1,
      }));
  }

  project(id: string): Project | undefined {
    return this.projects().find((p) => p.id === id);
  }

  items(filter?: { states?: ItemState[] }): WorkItem[] {
    const deps = new Map<string, string[]>();
    for (const d of this.db
      .query<{ item_id: string; depends_on: string }, []>(
        "SELECT item_id, depends_on FROM work_item_deps",
      )
      .all()) {
      deps.set(d.item_id, [...(deps.get(d.item_id) ?? []), d.depends_on]);
    }
    const rows = this.db
      .query<ItemRow, []>("SELECT * FROM work_items ORDER BY created_at, id")
      .all();
    return rows
      .map((r) => toItem(r, deps.get(r.id) ?? []))
      .filter((i) => !filter?.states || filter.states.includes(i.state));
  }

  item(id: string): WorkItem {
    const row = this.db.query<ItemRow, [string]>("SELECT * FROM work_items WHERE id = ?").get(id);
    if (!row) throw new QueueError(`unknown work item ${id}`);
    const deps = this.db
      .query<{ depends_on: string }, [string]>(
        "SELECT depends_on FROM work_item_deps WHERE item_id = ?",
      )
      .all(id)
      .map((d) => d.depends_on);
    return toItem(row, deps);
  }

  history(itemId?: string, limit = 200) {
    const sql = itemId
      ? "SELECT * FROM queue_events WHERE item_id = ? ORDER BY id DESC LIMIT ?"
      : "SELECT * FROM queue_events ORDER BY id DESC LIMIT ?";
    const args = itemId ? [itemId, limit] : [limit];
    return this.db
      .query<
        {
          id: number;
          at: string;
          actor: string;
          actor_kind: string;
          command: string;
          item_id: string | null;
          project_id: string | null;
          payload: string;
        },
        (string | number)[]
      >(sql)
      .all(...args);
  }

  private event(
    actor: Actor,
    command: string,
    itemId: string | null,
    projectId: string | null,
    payload: unknown,
  ): void {
    this.db
      .query(
        "INSERT INTO queue_events (at, actor, actor_kind, command, item_id, project_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(this.now(), actor.name, actor.kind, command, itemId, projectId, JSON.stringify(payload));
  }

  private set(itemId: string, fields: Record<string, string | number | null>): void {
    const keys = Object.keys(fields);
    this.db
      .query(
        `UPDATE work_items SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`,
      )
      .run(...keys.map((k) => fields[k] ?? null), this.now(), itemId);
  }

  /**
   * Applies an operator command. Ordering commands never touch a running item's Archon run;
   * `pause` on an active item only stops new launches, and cancelling its run is a separate
   * operator-confirmed action.
   * @param scoreOf effective score of each queued item in display order, used to place moved items
   */
  apply(
    input: QueueCommand,
    actor: Actor,
    scoreOf?: (itemId: string) => { score: number; aging: number },
  ): string | null {
    const cmd = queueCommandSchema.parse(input);
    let createdId: string | null = null;
    this.db.transaction(() => {
      switch (cmd.type) {
        case "create": {
          const project = this.project(cmd.projectId);
          if (!project) throw new QueueError(`unknown project ${cmd.projectId}`);
          const projectConfig = this.config.projects.find((p) => p.codebaseId === cmd.projectId);
          const id = `wi-${crypto.randomUUID().slice(0, 8)}`;
          const at = this.now();
          this.db
            .query(
              `INSERT INTO work_items (id, project_id, title, body, source, issue_number, issue_url, labels, task_class, workflow,
               manual_rank, state, branch, base_branch, files, interfaces, databases, ports, isolated, created_by, created_at, waiting_since, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              id,
              cmd.projectId,
              cmd.title,
              cmd.body,
              cmd.source,
              cmd.issueNumber ?? null,
              cmd.issueUrl ?? null,
              JSON.stringify(cmd.labels ?? []),
              cmd.taskClass ?? projectConfig?.defaultTaskClass ?? "medium",
              cmd.workflow ?? null,
              cmd.manualScore ?? null,
              cmd.branch ?? null,
              cmd.baseBranch ?? null,
              JSON.stringify(cmd.files ?? []),
              JSON.stringify(cmd.interfaces ?? []),
              JSON.stringify(cmd.databases ?? []),
              JSON.stringify(cmd.ports ?? []),
              cmd.isolated === false ? 0 : 1,
              actor.name,
              at,
              at,
              at,
            );
          for (const dep of cmd.dependsOn ?? []) this.addDependency(id, dep);
          this.event(actor, "create", id, cmd.projectId, cmd);
          createdId = id;
          return;
        }
        case "move":
        case "moveBefore": {
          const item = this.item(cmd.itemId);
          if (item.state !== "queued") throw new QueueError("only queued items can be reordered");
          if (!scoreOf) throw new QueueError("reordering needs the current queue order");
          const manual = this.placement(cmd, item, scoreOf);
          if (manual === null) return;
          this.set(item.id, { manual_rank: manual });
          this.event(actor, cmd.type, item.id, item.projectId, { ...cmd, manualScore: manual });
          return;
        }
        case "pin":
          this.requireOpen(cmd.itemId);
          this.set(cmd.itemId, { pinned: cmd.pinned ? 1 : 0 });
          break;
        case "pause": {
          this.requireOpen(cmd.itemId);
          const item = this.item(cmd.itemId);
          if (cmd.paused && item.state === "active" && !cmd.confirmRunning) {
            throw new QueueError(
              "item is running: pausing it cancels its Archon run (the worktree and branch are kept for a later adopt) and needs confirmation",
            );
          }
          this.set(cmd.itemId, { paused: cmd.paused ? 1 : 0 });
          if (item.paused && !cmd.paused && !this.project(item.projectId)?.paused)
            this.resumeWaiting(item);
          break;
        }
        case "defer":
          this.requireOpen(cmd.itemId);
          this.set(cmd.itemId, { deferred_until: cmd.until });
          break;
        case "clearOverride":
          this.set(cmd.itemId, { manual_rank: null, pinned: 0 });
          break;
        case "setClass":
          this.set(cmd.itemId, { task_class: cmd.taskClass });
          break;
        case "setScope": {
          const fields: Record<string, string | number | null> = {};
          if (cmd.branch !== undefined) fields.branch = cmd.branch || null;
          if (cmd.baseBranch !== undefined) fields.base_branch = cmd.baseBranch || null;
          for (const k of ["files", "interfaces", "databases", "ports"] as const) {
            if (cmd[k] !== undefined) fields[k] = JSON.stringify(cmd[k]);
          }
          if (cmd.isolated !== undefined) fields.isolated = cmd.isolated ? 1 : 0;
          if (Object.keys(fields).length > 0) this.set(cmd.itemId, fields);
          break;
        }
        case "addDependency":
          this.addDependency(cmd.itemId, cmd.dependsOn);
          break;
        case "removeDependency":
          this.db
            .query("DELETE FROM work_item_deps WHERE item_id = ? AND depends_on = ?")
            .run(cmd.itemId, cmd.dependsOn);
          break;
        case "drop": {
          const item = this.item(cmd.itemId);
          if (item.state === "active")
            throw new QueueError(
              "an active item cannot be dropped; pause it and stop its run first",
            );
          this.set(cmd.itemId, { state: "dropped" });
          break;
        }
        case "requeue": {
          const item = this.item(cmd.itemId);
          if (item.state === "active") throw new QueueError("item is already active");
          this.set(cmd.itemId, { state: "queued", waiting_since: this.now() });
          break;
        }
        case "setProjectPriority":
          this.requireProject(cmd.projectId);
          this.db
            .query("UPDATE projects SET priority = ?, updated_at = ? WHERE id = ?")
            .run(cmd.priority, this.now(), cmd.projectId);
          this.event(actor, cmd.type, null, cmd.projectId, cmd);
          return;
        case "pauseProject": {
          const project = this.project(cmd.projectId);
          if (!project) throw new QueueError(`unknown project ${cmd.projectId}`);
          if (project.paused && !cmd.paused)
            for (const item of this.items({ states: ["queued"] }))
              if (item.projectId === project.id && !item.paused) this.resumeWaiting(item);
          this.db
            .query("UPDATE projects SET paused = ?, updated_at = ? WHERE id = ?")
            .run(cmd.paused ? 1 : 0, this.now(), cmd.projectId);
          this.event(actor, cmd.type, null, cmd.projectId, cmd);
          return;
        }
        case "moveProject": {
          const projects = this.projects();
          const index = projects.findIndex((p) => p.id === cmd.projectId);
          if (index < 0) throw new QueueError(`unknown project ${cmd.projectId}`);
          const neighbour = projects[cmd.direction === "up" ? index - 1 : index + 1];
          const current = projects[index];
          if (!neighbour || !current) return;
          const priority = Math.max(
            0,
            Math.min(100, neighbour.priority + (cmd.direction === "up" ? 1 : -1)),
          );
          this.db
            .query("UPDATE projects SET priority = ?, updated_at = ? WHERE id = ?")
            .run(priority, this.now(), current.id);
          this.event(actor, cmd.type, null, current.id, { ...cmd, priority });
          return;
        }
      }
      const item = this.item(cmd.itemId);
      this.event(actor, cmd.type, cmd.itemId, item.projectId, cmd);
    })();
    return createdId;
  }

  /** Records an orchestrator transition in the same event log. */
  lifecycle(cmd: LifecycleCommand, actor: Actor): void {
    this.db.transaction(() => {
      const item = this.item(cmd.itemId);
      switch (cmd.type) {
        case "conversation":
          this.set(item.id, { conversation_id: cmd.conversationId });
          break;
        case "started":
          this.set(item.id, {
            state: "active",
            phase: item.taskClass === "heavy" ? "heavy_local" : "local_dev",
            current_run_id: cmd.runId,
            conversation_id: cmd.conversationId,
          });
          break;
        case "phase":
          this.set(item.id, { phase: cmd.phase });
          break;
        case "autoResumed":
          this.set(item.id, { state: "active", auto_resumes: item.autoResumes + 1 });
          break;
        case "needsDecision":
          this.set(item.id, { state: "needs_decision" });
          break;
        case "finished":
          this.set(
            item.id,
            cmd.outcome === "succeeded"
              ? { state: "done", phase: null }
              : { state: "needs_decision", phase: null },
          );
          break;
        case "labels":
          this.set(item.id, { labels: JSON.stringify(cmd.labels) });
          break;
        case "released":
          this.set(item.id, { state: "queued", phase: null, waiting_since: this.now() });
          break;
      }
      this.event(actor, cmd.type, item.id, item.projectId, cmd);
    })();
  }

  /** Start of the item's current hold; overlapping item and project pauses are one hold. */
  private heldSince(item: WorkItem): string | null {
    const events = this.db
      .query<{ at: string; command: string; paused: number }, [string, string]>(
        `SELECT at, command, json_extract(payload, '$.paused') AS paused FROM queue_events
         WHERE (command = 'pause' AND item_id = ?) OR (command = 'pauseProject' AND project_id = ?)
         ORDER BY id`,
      )
      .all(item.id, item.projectId);
    let itemPaused = false;
    let projectPaused = false;
    let since: string | null = null;
    for (const e of events) {
      const held = itemPaused || projectPaused;
      if (e.command === "pause") itemPaused = e.paused === 1;
      else projectPaused = e.paused === 1;
      if (!held && (itemPaused || projectPaused)) since = e.at;
    }
    return since;
  }

  /** Time paused is not time waiting: aging continues from where the hold stopped it. */
  private resumeWaiting(item: WorkItem): void {
    const heldAt = this.heldSince(item);
    if (!heldAt) return;
    const waiting = Date.parse(item.waitingSince);
    const paused = Date.parse(this.now()) - Math.max(waiting, Date.parse(heldAt));
    this.set(item.id, { waiting_since: new Date(waiting + paused).toISOString() });
  }

  private requireOpen(itemId: string): void {
    const item = this.item(itemId);
    if (item.state === "done" || item.state === "dropped")
      throw new QueueError(`item ${itemId} is ${item.state}`);
  }

  private requireProject(projectId: string): void {
    if (!this.project(projectId)) throw new QueueError(`unknown project ${projectId}`);
  }

  private addDependency(itemId: string, dependsOn: string): void {
    if (itemId === dependsOn) throw new QueueError("an item cannot depend on itself");
    this.item(dependsOn);
    const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
      if (from === target) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      return this.db
        .query<{ depends_on: string }, [string]>(
          "SELECT depends_on FROM work_item_deps WHERE item_id = ?",
        )
        .all(from)
        .some((d) => reaches(d.depends_on, target, seen));
    };
    if (reaches(dependsOn, itemId)) throw new QueueError("dependency would create a cycle");
    this.db
      .query("INSERT OR IGNORE INTO work_item_deps (item_id, depends_on) VALUES (?, ?)")
      .run(itemId, dependsOn);
  }

  /** The manual score that places the item just past its neighbour, or null when no move is needed. */
  private placement(
    cmd:
      | { type: "move"; direction: "up" | "down" }
      | { type: "moveBefore"; beforeItemId: string | null },
    item: WorkItem,
    scoreOf: (itemId: string) => { score: number; aging: number },
  ): number | null {
    const order = this.queuedOrder(scoreOf).filter((i) => i.pinned === item.pinned);
    const index = order.findIndex((i) => i.id === item.id);
    if (index < 0) throw new QueueError("item is not in the queue order");
    const mine = scoreOf(item.id);
    let target: number;
    if (cmd.type === "move") {
      const neighbour = order[cmd.direction === "up" ? index - 1 : index + 1];
      if (!neighbour) return null;
      target = scoreOf(neighbour.id).score + (cmd.direction === "up" ? 0.5 : -0.5);
    } else {
      const without = order.filter((i) => i.id !== item.id);
      const beforeIndex =
        cmd.beforeItemId === null
          ? without.length
          : without.findIndex((i) => i.id === cmd.beforeItemId);
      if (beforeIndex < 0) throw new QueueError(`unknown target ${cmd.beforeItemId}`);
      const above = without[beforeIndex - 1];
      const below = without[beforeIndex];
      if (above && below) target = (scoreOf(above.id).score + scoreOf(below.id).score) / 2;
      else if (below) target = scoreOf(below.id).score + 0.5;
      else if (above) target = scoreOf(above.id).score - 0.5;
      else return null;
    }
    return Math.round((target - mine.aging) * 100) / 100;
  }

  private queuedOrder(scoreOf: (itemId: string) => { score: number }): WorkItem[] {
    return this.items({ states: ["queued"] }).sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        scoreOf(b.id).score - scoreOf(a.id).score ||
        a.createdAt.localeCompare(b.createdAt),
    );
  }
}
