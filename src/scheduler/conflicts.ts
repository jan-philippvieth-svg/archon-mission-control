import type { WorkItem } from "../queue/queue.ts";

export type ConflictScope = Pick<
  WorkItem,
  | "id"
  | "projectId"
  | "branch"
  | "baseBranch"
  | "files"
  | "interfaces"
  | "databases"
  | "ports"
  | "isolated"
>;

function staticPrefix(glob: string): string {
  const wildcard = glob.search(/[*?[{]/);
  return wildcard < 0 ? glob : glob.slice(0, wildcard);
}

/** Conservative: two globs overlap when one's literal prefix is a prefix of the other's. */
export function globsOverlap(a: string, b: string): boolean {
  const pa = staticPrefix(a);
  const pb = staticPrefix(b);
  return pa.startsWith(pb) || pb.startsWith(pa);
}

/** Reasons two work items must not run at the same time; empty when they may run in parallel. */
export function conflicts(a: ConflictScope, b: ConflictScope): string[] {
  const reasons: string[] = [];
  for (const port of a.ports) if (b.ports.includes(port)) reasons.push(`both use port ${port}`);
  if (a.projectId !== b.projectId) return reasons;
  if (!a.isolated || !b.isolated) reasons.push("same repository without worktree isolation");
  if (a.branch && a.branch === b.branch) reasons.push(`same branch ${a.branch}`);
  if (a.branch && b.baseBranch === a.branch) reasons.push(`${b.id} is stacked on ${a.branch}`);
  if (b.branch && a.baseBranch === b.branch) reasons.push(`${a.id} is stacked on ${b.branch}`);
  const fileOverlap = a.files.find((fa) => b.files.some((fb) => globsOverlap(fa, fb)));
  if (fileOverlap) reasons.push(`overlapping files (${fileOverlap})`);
  for (const i of a.interfaces) if (b.interfaces.includes(i)) reasons.push(`same interface ${i}`);
  for (const d of a.databases) if (b.databases.includes(d)) reasons.push(`same database ${d}`);
  return reasons;
}
