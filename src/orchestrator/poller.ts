// Read-only refresh of Archon and GitHub data into snapshots and the runs table. Runs in
// every mode, including disabled autonomy.
import type { ArchonClient } from "../archon/client.ts";
import { type CompatReport, probeCompatibility } from "../archon/compat.ts";
import { type ArchonRun, type AttentionItem, runUsage } from "../archon/types.ts";
import { ciKeys } from "../ci/monitor.ts";
import type { Config } from "../config/schema.ts";
import type {
  CheckRun,
  Commit,
  GitHubClient,
  Issue,
  Milestone,
  PullRequest,
  Repository,
} from "../github/client.ts";
import { refreshHygiene } from "../github/hygiene.ts";
import { log } from "../log.ts";
import type { Queue } from "../queue/queue.ts";
import { SYSTEM } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import { getSnapshot, putSnapshot } from "../store/snapshots.ts";
import { readState } from "./state.ts";

export const ITEM_MARKER = "mission-control-item:";

export function itemIdFromMessage(message: string): string | null {
  const m = message.match(/mission-control-item:\s*(wi-[\w-]+)/);
  return m?.[1] ?? null;
}

/** Upserts a run; `launchedBy` is set once, when Mission Control links the run to an item. */
export function recordRun(
  db: Db,
  r: ArchonRun,
  now: number,
  launchedBy?: "autonomous" | "human",
): void {
  const usage = runUsage(r.metadata);
  db.query(
    `INSERT INTO runs (id, codebase_id, workflow, status, outcome, item_id, launched_by, started_at, completed_at, last_activity_at, cost_usd, tokens_in, tokens_out, data, seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, outcome = excluded.outcome, completed_at = excluded.completed_at,
     last_activity_at = excluded.last_activity_at, cost_usd = excluded.cost_usd, tokens_in = excluded.tokens_in,
     tokens_out = excluded.tokens_out, data = excluded.data, seen_at = excluded.seen_at,
     item_id = COALESCE(runs.item_id, excluded.item_id),
     launched_by = CASE WHEN runs.launched_by = 'external' THEN excluded.launched_by ELSE runs.launched_by END`,
  ).run(
    r.id,
    r.codebase_id,
    r.workflow_name,
    r.status,
    r.outcome ?? null,
    itemIdFromMessage(r.user_message),
    launchedBy ?? "external",
    r.started_at,
    r.completed_at,
    r.last_activity_at,
    usage.costUsd,
    usage.tokensIn,
    usage.tokensOut,
    JSON.stringify(r),
    new Date(now).toISOString(),
  );
}

export interface ArchonView {
  compat: CompatReport;
  runs: ArchonRun[];
  /** False when Archon answered but its runs list could not be read: `runs` is then empty, not known. */
  runsRead: boolean;
  attention: AttentionItem[];
  /** False when the attention list could not be read: no run can then be ruled out as waiting. */
  attentionRead: boolean;
}

export interface PullWithChecks extends PullRequest {
  checks: CheckRun[] | null;
  checksError: string | null;
}

export class Poller {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly archon: ArchonClient,
    private readonly github: GitHubClient | null,
    private readonly queue: Queue,
    private readonly clock: () => number,
  ) {}

  async refreshArchon(): Promise<ArchonView> {
    const now = this.clock();
    const compat = await probeCompatibility(
      this.archon,
      readState(this.db).acknowledgedArchonVersion,
      () => new Date(now),
    );
    putSnapshot(
      this.db,
      "archon:compat",
      "Archon /api/health + /api/openapi.json",
      { data: compat },
      now,
    );
    if (!compat.reachable) {
      const error = compat.error ?? "unreachable";
      for (const key of ["archon:runs", "archon:codebases", "archon:attention"]) {
        putSnapshot(this.db, key, "Archon", { error }, now);
      }
      return { compat, runs: [], runsRead: false, attention: [], attentionRead: false };
    }
    const runs = await this.capture("archon:runs", "Archon /api/dashboard/runs", async () => {
      const result = await this.archon.dashboardRuns({ limit: 200 });
      return { runs: result.runs, total: result.total, counts: result.counts };
    });
    await this.capture("archon:codebases", "Archon /api/codebases", () => this.archon.codebases());
    const attention = compat.available.attention
      ? await this.capture(
          "archon:attention",
          "Archon /api/runs/attention",
          async () => (await this.archon.attention()).items,
        )
      : null;
    const list = runs?.runs ?? [];
    this.recordRuns(list, now);
    return {
      compat,
      runs: list,
      runsRead: runs !== null,
      attention: attention ?? [],
      attentionRead: attention !== null,
    };
  }

  private async capture<T>(key: string, source: string, fn: () => Promise<T>): Promise<T | null> {
    try {
      const data = await fn();
      putSnapshot(this.db, key, source, { data }, this.clock());
      return data;
    } catch (err) {
      const error = (err as Error).message;
      putSnapshot(this.db, key, source, { error }, this.clock());
      log.warn("refresh failed", { key, error });
      return null;
    }
  }

  private recordRuns(runs: ArchonRun[], now: number): void {
    this.db.transaction(() => {
      for (const r of runs) recordRun(this.db, r, now);
    })();
  }

  async refreshGitHub(): Promise<void> {
    if (!this.github) return;
    for (const project of this.config.projects) {
      if (!project.repo) continue;
      const repo = project.repo;
      const source = (what: string) => `GitHub ${what} ${repo}`;
      const pulls = await this.capture(
        `github:${repo}:pulls`,
        source("open pull requests"),
        async () => {
          const list = await (this.github as GitHubClient).openPulls(repo);
          const withChecks: PullWithChecks[] = [];
          for (const p of list) {
            try {
              withChecks.push({
                ...p,
                checks: await (this.github as GitHubClient).checkRuns(repo, p.head.sha),
                checksError: null,
              });
            } catch (err) {
              withChecks.push({ ...p, checks: null, checksError: (err as Error).message });
            }
          }
          return withChecks;
        },
      );
      if (pulls) {
        const defaultBranch =
          getSnapshot<Repository>(this.db, ciKeys.meta(repo))?.data?.default_branch ??
          project.baseBranch;
        await refreshHygiene(this.db, this.github, repo, defaultBranch, pulls, this.clock());
      }
      await this.capture<Commit[]>(`github:${repo}:commits`, source("recent commits"), () =>
        (this.github as GitHubClient).recentCommits(repo),
      );
      const issues = await this.capture<Issue[]>(
        `github:${repo}:issues`,
        source("open issues"),
        () => (this.github as GitHubClient).openIssues(repo),
      );
      await this.capture<Milestone[]>(`github:${repo}:milestones`, source("milestones"), () =>
        (this.github as GitHubClient).milestones(repo),
      );
      if (issues && project.issueLabel)
        this.importIssues(project.codebaseId, project.issueLabel, issues);
    }
  }

  /** Issues with the configured label enter the same queue as dashboard requests. */
  private importIssues(projectId: string, label: string, issues: Issue[]): void {
    const known = new Set(
      this.queue
        .items()
        .filter((i) => i.projectId === projectId && i.issueNumber !== null)
        .map((i) => i.issueNumber),
    );
    for (const issue of issues) {
      const labels = issue.labels
        .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
        .filter(Boolean);
      if (!labels.includes(label) || known.has(issue.number)) continue;
      this.queue.apply(
        {
          type: "create",
          projectId,
          title: issue.title,
          body: issue.body ?? "",
          source: "github",
          issueNumber: issue.number,
          issueUrl: issue.html_url,
          labels,
        },
        SYSTEM,
      );
    }
  }
}
