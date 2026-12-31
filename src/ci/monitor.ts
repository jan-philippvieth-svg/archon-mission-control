// Reads GitHub Actions once per orchestrator tick: verification of blocked SHAs every tick;
// usage, run history, workflow files and advice every `ci.refreshMinutes`. It only reads
// GitHub; what it learns goes to the ledger, snapshots, decisions and the audit log.
import type { Config } from "../config/schema.ts";
import {
  type BillingUsageItem,
  type GitHubClient,
  GitHubError,
  type Job,
  OPEN_PULLS_PAGE,
  type Repository,
  type WorkflowRun,
} from "../github/client.ts";
import { type Evidence, raiseDecision, resolveByKeyPrefix } from "../orchestrator/decisions.ts";
import type { PullWithChecks } from "../orchestrator/poller.ts";
import type { Queue } from "../queue/queue.ts";
import { audit, ORCHESTRATOR } from "../store/audit.ts";
import type { Db } from "../store/db.ts";
import { getSnapshot, putSnapshot } from "../store/snapshots.ts";
import { adviseWorkflow, dispatchInputs, type WorkflowAdvice } from "./advisor.ts";
import {
  actionsUsage,
  billableMinutes,
  billingPeriod,
  periodFigures,
  thresholdCrossings,
} from "./budget.ts";
import { type Block, type BlockReason, jobBlock, NOT_PASSED, ran } from "./detect.ts";
import {
  findEntry,
  type LedgerEntry,
  listLedger,
  localEvidence,
  markFailed,
  markSuperseded,
  markVerified,
  recordBlocked,
  touchEntry,
} from "./ledger.ts";
import { type Probe, probe, type RunObservation } from "./replay.ts";

export interface WorkflowSnapshot {
  id: number;
  name: string;
  path: string;
  state: string;
  yamlText: string | null;
  error: string | null;
}

export interface RunHistory {
  since: string;
  totalCount: number;
  runs: WorkflowRun[];
}

type Outcome =
  | { kind: "passed" }
  | { kind: "failed" }
  | { kind: "running" }
  | { kind: "not-run" }
  | { kind: "blocked"; reason: BlockReason; detail: string; pendingJobs: string[] };

/** Stops the remaining reads of a tick once GitHub rate-limits them. */
class RateLimited extends Error {}

const QUEUED = new Set(["queued", "waiting", "pending", "requested"]);
const MAX_TIMED_RUNS_PER_REFRESH = 20;

export const ciKeys = {
  meta: (repo: string) => `github:${repo}:meta`,
  workflows: (repo: string) => `github:${repo}:workflows`,
  runs: (repo: string) => `github:${repo}:runs`,
  advice: (repo: string) => `ci:${repo}:advice`,
  usage: (owner: string) => `github:billing:${owner}:usage`,
  budgets: (owner: string) => `github:billing:${owner}:budgets`,
  probe: "ci:probe",
  rateLimit: "github:ratelimit",
};

export class CiMonitor {
  /**
   * What Mission Control saw of each run, per repository, by run id. `classifiedAt` is the run's
   * `updated_at` when verification last classified it; timing reads only observe.
   */
  private readonly seen = new Map<
    string,
    Map<number, { classifiedAt: string | null; observation: RunObservation }>
  >();
  /** Runs whose jobs were read for timings, including runs without any job to record. */
  private readonly timed = new Map<string, Set<number>>();

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly github: GitHubClient,
    private readonly queue: Queue,
    private readonly clock: () => number,
  ) {}

  /** The first configured project of each repository owns its ledger entries and decisions. */
  private repos(): Array<{ repo: string; projectId: string }> {
    const byRepo = new Map<string, string>();
    for (const p of this.config.projects)
      if (p.repo && !byRepo.has(p.repo)) byRepo.set(p.repo, p.codebaseId);
    return [...byRepo].map(([repo, projectId]) => ({ repo, projectId }));
  }

  private due(key: string): boolean {
    const s = getSnapshot(this.db, key);
    return !s || this.clock() - Date.parse(s.attemptedAt) >= this.config.ci.refreshMinutes * 60_000;
  }

  private rateLimitLow(): string | null {
    const rl = this.github.lastRateLimit;
    if (!rl || rl.remaining === null || rl.limit === null) return null;
    return rl.remaining < Math.max(50, rl.limit * 0.05)
      ? `GitHub rate limit low (${rl.remaining}/${rl.limit}) until ${rl.resetAt ?? "its reset"}`
      : null;
  }

  private async read<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof GitHubError && err.rateLimited) throw new RateLimited(err.message);
      throw err;
    }
  }

  /** Never throws: every failure ends up in a snapshot or a report note. */
  async refresh(report: { notes: string[] }): Promise<void> {
    const errors = new Map<string, string>();
    try {
      const low = this.rateLimitLow();
      if (low) report.notes.push(`CI reads deferred: ${low}`);
      else await this.refreshPeriodic(report);
      for (const { repo, projectId } of this.repos()) {
        try {
          await this.verify(repo, projectId, report, errors);
        } catch (err) {
          if (err instanceof RateLimited) throw err;
          errors.set(repo, (err as Error).message);
          report.notes.push(`CI verification of ${repo} failed: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      if (!(err instanceof RateLimited)) {
        report.notes.push(`CI refresh failed: ${(err as Error).message}`);
        return;
      }
      const rl = this.github.lastRateLimit;
      report.notes.push(
        `CI reads deferred: GitHub rate limit reached until ${rl?.resetAt ?? "its reset"}`,
      );
      for (const { repo } of this.repos()) if (!errors.has(repo)) errors.set(repo, err.message);
    }
    await this.storeRateLimit();
    this.updateProbes(errors);
    this.syncDecisions();
  }

  private async storeRateLimit(): Promise<void> {
    try {
      const data = this.github.lastRateLimit ?? (await this.github.rateLimit());
      putSnapshot(this.db, ciKeys.rateLimit, "GitHub rate-limit headers", { data }, this.clock());
    } catch (err) {
      putSnapshot(
        this.db,
        ciKeys.rateLimit,
        "GitHub /rate_limit",
        { error: (err as Error).message },
        this.clock(),
      );
    }
  }

  // ---- Verification (every tick) ----------------------------------------------------------

  private async verify(
    repo: string,
    projectId: string,
    report: { notes: string[] },
    errors: Map<string, string>,
  ): Promise<void> {
    const snapshot = getSnapshot<PullWithChecks[]>(this.db, `github:${repo}:pulls`);
    const pulls = snapshot?.data ?? [];
    const now = this.clock();
    if (snapshot && !snapshot.error) {
      const complete = pulls.length < OPEN_PULLS_PAGE;
      for (const e of listLedger(this.db, { statuses: ["unverified"], repo })) {
        const prNumber = e.prNumber;
        if (prNumber === null) continue;
        await this.isolated(report, `${repo}#${prNumber}`, async () => {
          const pull =
            pulls.find((p) => p.number === prNumber) ??
            (complete ? null : await this.read(() => this.github.pull(repo, prNumber)));
          if (pull?.state !== "open")
            markSuperseded(this.db, e, `pull request #${prNumber} is no longer open`, now);
          else if (pull.head.sha !== e.headSha)
            markSuperseded(this.db, e, `its head moved to ${pull.head.sha.slice(0, 7)}`, now);
        });
      }
    }
    const outageMs = this.config.ci.queuedOutageMinutes * 60_000;
    const candidates = new Set<string>();
    for (const p of pulls) {
      const stuck = p.checks?.some(
        (c) =>
          (c.conclusion !== null && NOT_PASSED.has(c.conclusion)) ||
          (c.status !== "completed" && c.started_at && now - Date.parse(c.started_at) > outageMs),
      );
      if (stuck) candidates.add(p.head.sha);
    }
    for (const e of listLedger(this.db, { statuses: ["unverified"], repo }))
      candidates.add(e.headSha);
    // An unread run leaves the probe without evidence, so it reports unknown.
    const unread = (message: string | null) => {
      if (message && !errors.has(repo)) errors.set(repo, message);
    };
    for (const sha of candidates) {
      const at = `${repo} at ${sha.slice(0, 7)}`;
      let runs: WorkflowRun[] = [];
      unread(
        await this.isolated(report, at, async () => {
          runs = (
            await this.read(() => this.github.workflowRuns(repo, { headSha: sha, perPage: 50 }))
          ).workflow_runs;
        }),
      );
      const latest = new Map<string, WorkflowRun>();
      for (const run of runs) {
        const current = latest.get(run.path);
        if (!current || run.created_at > current.created_at) latest.set(run.path, run);
      }
      const pull = pulls.find((p) => p.head.sha === sha) ?? null;
      for (const run of latest.values())
        unread(
          await this.isolated(report, `${at}, run ${run.id}`, async () => {
            const outcome = await this.classify(repo, run);
            if (outcome) this.apply(repo, projectId, pull, run, outcome);
          }),
        );
    }
  }

  /**
   * A failed read skips only its own pull request, SHA or run and returns its message;
   * a rate limit stops the tick.
   */
  private async isolated(
    report: { notes: string[] },
    what: string,
    fn: () => Promise<void>,
  ): Promise<string | null> {
    try {
      await fn();
      return null;
    } catch (err) {
      if (err instanceof RateLimited) throw err;
      const message = (err as Error).message;
      report.notes.push(`CI verification of ${what} failed: ${message}`);
      return message;
    }
  }

  /** Null when this run was already classified in its current state. */
  private async classify(repo: string, run: WorkflowRun): Promise<Outcome | null> {
    const seen = this.seenIn(repo);
    if (seen.get(run.id)?.classifiedAt === run.updated_at) return null;
    const observe = (started: boolean, blocked: BlockReason | null) =>
      seen.set(run.id, {
        classifiedAt: run.updated_at,
        observation: {
          runId: run.id,
          createdAt: run.created_at,
          url: run.html_url,
          started,
          blocked,
        },
      });
    if (run.status === "completed" && run.conclusion === "success") {
      observe(true, null);
      return { kind: "passed" };
    }
    const queuedFor = this.clock() - Date.parse(run.created_at);
    if (run.status !== "completed") {
      if (!QUEUED.has(run.status ?? "") || queuedFor <= this.config.ci.queuedOutageMinutes * 60_000)
        return { kind: "running" };
      const jobs = await this.read(() => this.github.runJobs(repo, run.id));
      observe(false, "outage");
      return {
        kind: "blocked",
        reason: "outage",
        detail: `queued for ${Math.round(queuedFor / 60_000)} min without a runner`,
        pendingJobs: jobs.filter((j) => j.status !== "completed").map((j) => j.name),
      };
    }
    const jobs = await this.read(() => this.github.runJobs(repo, run.id));
    const notPassed = jobs.filter((j) => j.conclusion !== null && NOT_PASSED.has(j.conclusion));
    let block: Block | null = null;
    let refusal: Block | null = null;
    for (const job of notPassed) {
      const annotations = await this.read(() => this.github.checkRunAnnotations(repo, job.id));
      const found = jobBlock(job, annotations);
      if (found?.reason === "unrecognised") refusal ??= found;
      else if (found) {
        block = found;
        break;
      }
    }
    block ??= refusal;
    observe(started(jobs), block?.reason ?? null);
    if (!block) return notPassed.some(ran) ? { kind: "failed" } : { kind: "not-run" };
    return { ...block, kind: "blocked", pendingJobs: notPassed.map((j) => j.name) };
  }

  private seenIn(repo: string) {
    let seen = this.seen.get(repo);
    if (!seen) {
      seen = new Map();
      this.seen.set(repo, seen);
    }
    return seen;
  }

  private apply(
    repo: string,
    projectId: string,
    pull: PullWithChecks | null,
    run: WorkflowRun,
    outcome: Outcome,
  ): void {
    const now = this.clock();
    const entry = findEntry(this.db, repo, run.head_sha, run.path);
    const open = entry && (entry.status === "unverified" || entry.status === "failed");
    switch (outcome.kind) {
      case "passed":
        if (open) markVerified(this.db, entry, run, now);
        return;
      case "failed":
        if (entry?.status === "unverified") markFailed(this.db, entry, run, now);
        return;
      case "running":
      case "not-run":
        if (entry?.status === "unverified") touchEntry(this.db, entry, now);
        return;
      case "blocked": {
        const branch = pull?.head.ref ?? entry?.branch ?? run.head_branch;
        const workflow = getSnapshot<WorkflowSnapshot[]>(
          this.db,
          ciKeys.workflows(repo),
        )?.data?.find((w) => w.path === run.path);
        recordBlocked(
          this.db,
          {
            projectId,
            repo,
            prNumber: pull?.number ?? entry?.prNumber ?? null,
            branch,
            baseBranch: pull?.base.ref ?? entry?.baseBranch ?? null,
            headSha: run.head_sha,
            workflowId: run.workflow_id,
            workflowName: run.name ?? workflow?.name ?? run.path,
            workflowPath: run.path,
            event: run.event,
            runId: run.id,
            runUrl: run.html_url,
            runCreatedAt: run.created_at,
            runUpdatedAt: run.updated_at,
            pendingJobs: outcome.pendingJobs,
            dispatchInputs: workflow?.yamlText ? dispatchInputs(workflow.yamlText) : null,
            reason: outcome.reason,
            reasonDetail: outcome.detail,
            localEvidence: localEvidence(this.db, this.queue.items(), projectId, branch),
          },
          now,
        );
        return;
      }
    }
  }

  // ---- Usage, history, workflow files and advice (every ci.refreshMinutes) ---------------

  private async refreshPeriodic(report: { notes: string[] }): Promise<void> {
    const owners = new Map<string, string>();
    for (const { repo } of this.repos()) {
      if (!this.due(ciKeys.meta(repo))) {
        const meta = getSnapshot<Repository>(this.db, ciKeys.meta(repo))?.data;
        if (meta) owners.set(meta.owner.login, meta.owner.type);
        continue;
      }
      const meta = await this.capture(ciKeys.meta(repo), `GitHub repository ${repo}`, () =>
        this.github.repository(repo),
      );
      if (!meta) continue;
      owners.set(meta.owner.login, meta.owner.type);
      const workflows = await this.capture(
        ciKeys.workflows(repo),
        `GitHub workflows ${repo}`,
        async () => {
          const list: WorkflowSnapshot[] = [];
          for (const w of await this.github.workflows(repo)) {
            if (w.state !== "active") continue;
            try {
              const yamlText = await this.github.workflowFile(repo, w.path, meta.default_branch);
              list.push({ ...w, yamlText, error: null });
            } catch (err) {
              if (err instanceof GitHubError && err.rateLimited) throw err;
              list.push({ ...w, yamlText: null, error: (err as Error).message });
            }
          }
          return list;
        },
      );
      const since = this.period(meta.owner.login).start;
      const history = await this.capture(
        ciKeys.runs(repo),
        `GitHub workflow runs ${repo}`,
        async () => {
          const r = await this.github.workflowRuns(repo, { createdSince: since, perPage: 100 });
          return { since, totalCount: r.total_count, runs: r.workflow_runs } satisfies RunHistory;
        },
      );
      if (history)
        await this.recordTimings(repo, !meta.private, history.runs).catch((err: Error) => {
          if (err instanceof RateLimited) throw err;
          report.notes.push(`CI job timings of ${repo} not read: ${err.message}`);
        });
      if (workflows)
        putSnapshot(
          this.db,
          ciKeys.advice(repo),
          "Mission Control CI advisor (workflow files and run history)",
          { data: this.advise(repo, workflows, history?.runs ?? []) },
          this.clock(),
        );
    }
    for (const [owner, type] of owners) {
      if (!this.due(ciKeys.usage(owner))) continue;
      const d = new Date(this.clock());
      await this.capture(
        ciKeys.usage(owner),
        `GitHub billing usage ${owner} ${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`,
        () => this.github.billingUsage(owner, type, d.getUTCFullYear(), d.getUTCMonth() + 1),
      );
      if (type === "Organization")
        await this.capture(ciKeys.budgets(owner), `GitHub budgets ${owner}`, () =>
          this.github.orgBudgets(owner),
        );
      else
        putSnapshot(
          this.db,
          ciKeys.budgets(owner),
          `GitHub budgets ${owner}`,
          { error: "GitHub offers no budget read for personal accounts" },
          this.clock(),
        );
    }
    if (owners.size === 0 && this.repos().length > 0)
      report.notes.push("CI usage unavailable: no repository metadata could be read");
  }

  /** Stores data or the error; a rate limit aborts the tick's remaining reads. */
  private async capture<T>(key: string, source: string, fn: () => Promise<T>): Promise<T | null> {
    try {
      const data = await this.read(fn);
      putSnapshot(this.db, key, source, { data }, this.clock());
      return data;
    } catch (err) {
      if (err instanceof RateLimited) throw err;
      putSnapshot(this.db, key, source, { error: (err as Error).message }, this.clock());
      return null;
    }
  }

  period(owner: string) {
    return billingPeriod(this.clock(), this.config.ci.accounts[owner]?.resetDay ?? 1);
  }

  /**
   * Each completed run's jobs are read once, oldest first, a bounded number per refresh. A run
   * without jobs leaves no row, so it is remembered in memory and read again only after a restart.
   */
  private async recordTimings(repo: string, isPublic: boolean, runs: WorkflowRun[]): Promise<void> {
    const known =
      this.timed.get(repo) ??
      new Set(
        this.db
          .query<{ run_id: number }, [string]>(
            "SELECT DISTINCT run_id FROM ci_job_timings WHERE repo = ?",
          )
          .all(repo)
          .map((r) => r.run_id),
      );
    this.timed.set(repo, known);
    const todo = runs
      .filter((r) => r.status === "completed" && !known.has(r.id))
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .slice(0, MAX_TIMED_RUNS_PER_REFRESH);
    const insert = this.db.query(
      `INSERT OR REPLACE INTO ci_job_timings (repo, job_id, run_id, job_name, workflow_path, workflow_name, head_sha,
         event, conclusion, started_at, completed_at, runner_class, billable_minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const run of todo) {
      const jobs = await this.read(() => this.github.runJobs(repo, run.id));
      const seen = this.seenIn(repo);
      if (!seen.has(run.id))
        seen.set(run.id, {
          classifiedAt: null,
          observation: {
            runId: run.id,
            createdAt: run.created_at,
            url: run.html_url,
            started: started(jobs),
            blocked: null,
          },
        });
      this.db.transaction(() => {
        for (const job of jobs) {
          const cost = billableMinutes(job, isPublic);
          insert.run(
            repo,
            job.id,
            run.id,
            job.name,
            run.path,
            run.name ?? run.path,
            run.head_sha,
            run.event,
            job.conclusion,
            job.started_at,
            job.completed_at,
            cost.runner,
            cost.billable,
          );
        }
      })();
      known.add(run.id);
    }
  }

  private advise(
    repo: string,
    workflows: WorkflowSnapshot[],
    runs: WorkflowRun[],
  ): WorkflowAdvice[] {
    return workflows.map((w) => {
      if (w.yamlText === null)
        return {
          repo,
          path: w.path,
          recommendations: [],
          note: `workflow file unreadable: ${w.error}`,
        };
      const jobMinutes: Record<string, number[]> = {};
      for (const row of this.db
        .query<{ job_name: string; minutes: number }, [string, string]>(
          `SELECT job_name, (julianday(completed_at) - julianday(started_at)) * 1440 AS minutes
           FROM ci_job_timings WHERE repo = ? AND workflow_path = ? AND started_at IS NOT NULL AND completed_at IS NOT NULL`,
        )
        .all(repo, w.path))
        jobMinutes[row.job_name] = [...(jobMinutes[row.job_name] ?? []), row.minutes];
      return adviseWorkflow({
        repo,
        path: w.path,
        yamlText: w.yamlText,
        runs: runs.filter((r) => r.path === w.path && r.run_attempt === 1),
        jobMinutes,
      });
    });
  }

  // ---- Probe and decisions -----------------------------------------------------------------

  private updateProbes(errors: Map<string, string>): void {
    const previous = getSnapshot<Record<string, Probe>>(this.db, ciKeys.probe)?.data ?? {};
    const probes: Record<string, Probe> = {};
    for (const { repo } of this.repos()) {
      const unverified = listLedger(this.db, { statuses: ["unverified"], repo });
      if (unverified.length === 0) continue;
      const owner = getSnapshot<Repository>(this.db, ciKeys.meta(repo))?.data?.owner.login;
      const result = probe({
        repo,
        unverified,
        observed: [...this.seenIn(repo).values()].map((s) => s.observation),
        githubError: errors.get(repo) ?? null,
        periodStart: owner ? this.period(owner).start : null,
      });
      probes[repo] = result;
      if (previous[repo]?.state !== result.state)
        audit(
          this.db,
          ORCHESTRATOR,
          "ci.probe",
          repo,
          "ok",
          { state: result.state, evidence: result.evidence },
          new Date(this.clock()).toISOString(),
        );
    }
    putSnapshot(
      this.db,
      ciKeys.probe,
      "Mission Control CI availability probe",
      { data: probes },
      this.clock(),
    );
  }

  private syncDecisions(): void {
    const now = this.clock();
    const keep = new Set<string>();
    const unverified = listLedger(this.db, { statuses: ["unverified"] });
    const byRepoReason = new Map<string, LedgerEntry[]>();
    for (const e of unverified) {
      const key = `${e.repo}:${e.reason}`;
      byRepoReason.set(key, [...(byRepoReason.get(key) ?? []), e]);
    }
    for (const entries of byRepoReason.values()) {
      const first = entries[0] as LedgerEntry;
      const key = `ci-blocked:${first.repo}:${first.reason}:${first.firstBlockedAt}`;
      keep.add(key);
      const evidence: Evidence[] = entries.slice(0, 5).map((e) => ({
        label: `${e.workflowName} on ${e.repo}${e.prNumber === null ? "" : `#${e.prNumber}`} at ${e.headSha.slice(0, 7)}`,
        url: e.blockedRunUrl ?? undefined,
        detail: e.reasonDetail,
      }));
      evidence.push({ label: "Blocked verification queue and replay plan", url: "/ci" });
      raiseDecision(
        this.db,
        {
          kind: "operator",
          category: "ci-blocked",
          projectId: first.projectId,
          title: `GitHub Actions did not run CI on ${first.repo}: ${first.reason.replace("_", " ")}`,
          why: `${entries.length} workflow run(s) stay UNVERIFIED since ${first.firstBlockedAt}. Mission Control does not count them as passed and never starts runs itself; fix the cause, then follow the replay plan.`,
          evidence,
          dedupeKey: key,
        },
        now,
      );
    }
    resolveByKeyPrefix(
      this.db,
      "ci-blocked:",
      keep,
      "no unverified entry with this reason remains",
      now,
    );
    this.syncBudgetAlerts();
  }

  private syncBudgetAlerts(): void {
    const projectByOwner = new Map<string, string>();
    for (const { repo, projectId } of this.repos()) {
      const owner = getSnapshot<Repository>(this.db, ciKeys.meta(repo))?.data?.owner.login;
      if (owner && !projectByOwner.has(owner)) projectByOwner.set(owner, projectId);
    }
    for (const [owner, projectId] of projectByOwner) {
      const limits = this.config.ci.accounts[owner];
      if (!limits) continue;
      const period = this.period(owner);
      const usage = getSnapshot<BillingUsageItem[]>(this.db, ciKeys.usage(owner));
      const figures = periodFigures(
        usage?.data ? actionsUsage(usage.data) : null,
        usage?.fetchedAt ?? null,
        period,
      );
      for (const c of thresholdCrossings(figures, limits, this.config.ci.alertPercent)) {
        const what =
          c.kind === "used-minutes"
            ? `GitHub reports ${c.value} Actions minutes used`
            : c.kind === "used-usd"
              ? `GitHub reports $${c.value.toFixed(2)} net Actions spend`
              : `Extrapolating GitHub-reported minutes forecasts ${c.value} minutes`;
        raiseDecision(
          this.db,
          {
            kind: "operator",
            category: "ci-budget",
            projectId,
            title: `${owner}: ${c.percent}% of the Actions ${c.kind === "used-usd" ? "budget" : "included minutes"} ${c.kind === "forecast-minutes" ? "forecast" : "reached"}`,
            why: `${what} this period (since ${period.start.slice(0, 10)}, resets ${period.end.slice(0, 10)}); the operator-entered limit is ${c.kind === "used-usd" ? `$${c.limit}` : `${c.limit} minutes`}.`,
            evidence: [{ label: "CI & limits", url: "/ci" }],
            dedupeKey: `ci-budget:${owner}:${period.start}:${c.kind}:${c.percent}`,
          },
          this.clock(),
        );
      }
    }
  }
}

/** Runners took the run's jobs: one ran, and none failed without running. */
function started(jobs: readonly Job[]): boolean {
  return (
    jobs.some(ran) &&
    !jobs.some((j) => !ran(j) && j.conclusion !== null && NOT_PASSED.has(j.conclusion))
  );
}
