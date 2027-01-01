import type { Config } from "../config/schema.ts";
import { type Reason, reason, restricted } from "../scheduler/reason.ts";
import type { Project, WorkItem } from "./queue.ts";

export interface ScoreComponent {
  label: string;
  value: number;
  source: string;
}

export interface Priority {
  /** Mission Control's recommendation from traceable Archon, GitHub and operator inputs. */
  recommended: number;
  components: ScoreComponent[];
  manual: number | null;
  aging: number;
  /** (manual ?? recommended) + aging; pinned items sort above all others. */
  effective: number;
  winner: "pinned" | "manual" | "recommended";
  explanation: string;
}

/** Aging counts time an item could have started: a deferred item ages from its deferral's end. */
export function agingBonus(item: WorkItem, cfg: Config["resources"], now: number): number {
  const deferredTo = item.deferredUntil ? Date.parse(item.deferredUntil) : 0;
  const from = Math.max(Date.parse(item.waitingSince), deferredTo);
  const hours = Math.max(0, (now - from) / 3_600_000);
  return Math.round(Math.min(cfg.agingMax, hours * cfg.agingPerHour) * 100) / 100;
}

export function computePriority(
  item: WorkItem,
  project: Project | undefined,
  dependents: number,
  config: Config,
  now: number,
): Priority {
  const components: ScoreComponent[] = [];
  if (project) {
    components.push({
      label: `project priority ${project.priority}`,
      value: project.priority,
      source: project.priority === project.configuredPriority ? "configuration" : "operator",
    });
  }
  for (const label of item.labels) {
    const value = config.github.priorityLabels[label];
    if (value !== undefined)
      components.push({ label: `label ${label}`, value, source: "GitHub issue label" });
  }
  if (dependents > 0) {
    components.push({
      label: `unblocks ${dependents} item(s)`,
      value: 5 * dependents,
      source: "queue dependencies",
    });
  }
  if (item.autoResumes > 0) {
    components.push({ label: "earlier attempt failed", value: -5, source: "Archon run history" });
  }
  const recommended = components.reduce((sum, c) => sum + c.value, 0);
  const aging = agingBonus(item, config.resources, now);
  const base = item.manualScore ?? recommended;
  const effective = Math.round((base + aging) * 100) / 100;
  const reasons = components
    .map((c) => `${c.label} (${c.value >= 0 ? "+" : ""}${c.value}, ${c.source})`)
    .join("; ");
  const agingText = aging > 0 ? ` + aging ${aging}` : "";
  let winner: Priority["winner"];
  let explanation: string;
  if (item.pinned) {
    winner = "pinned";
    explanation = `Pinned by the operator: sorts above unpinned items. Recommended ${recommended}: ${reasons || "no inputs"}`;
  } else if (item.manualScore !== null) {
    winner = "manual";
    explanation = `Manual override ${item.manualScore}${agingText} wins over recommended ${recommended} (${reasons || "no inputs"})`;
  } else {
    winner = "recommended";
    explanation = `Recommended ${recommended}${agingText}: ${reasons || "no inputs"}`;
  }
  return {
    recommended,
    components,
    manual: item.manualScore,
    aging,
    effective,
    winner,
    explanation,
  };
}

/** Why an item cannot start regardless of capacity; empty when only the scheduler decides. */
export function queueBlockers(
  item: WorkItem,
  project: Project | undefined,
  byId: Map<string, WorkItem>,
  now: number,
): Reason[] {
  const reasons: Reason[] = [];
  if (!project) reasons.push(reason("project is no longer configured"));
  if (project?.paused) reasons.push(reason("project paused by operator"));
  if (item.paused) reasons.push(reason("paused by operator"));
  if (item.deferredUntil && Date.parse(item.deferredUntil) > now)
    reasons.push(reason(`deferred until ${item.deferredUntil}`));
  for (const dep of item.dependsOn) {
    const d = byId.get(dep);
    if (!d) reasons.push(reason(`depends on unknown item ${dep}`));
    else if (d.state !== "done")
      reasons.push(
        restricted(
          `waits for ${d.id} "${d.title}" (${d.state})`,
          [d.projectId],
          "waits for an item you cannot see",
        ),
      );
  }
  return reasons;
}
