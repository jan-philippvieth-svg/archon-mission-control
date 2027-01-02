// The Draft guard: its own loop, lease and state row, independent of the orchestrator tick and
// of Archon. It reads open pull requests live from GitHub, re-reads each one right before a
// write, and writes only to pull requests whose provenance ties them to Mission Control's own
// workflow (see classifyProvenance).
import type { Config } from "../config/schema.ts";
import { log } from "../log.ts";
import { type Evidence, raiseDecision, resolveByKeyPrefix } from "../orchestrator/decisions.ts";
import { readState } from "../orchestrator/state.ts";
import { audit, ORCHESTRATOR } from "../store/audit.ts";
import { type Db, json } from "../store/db.ts";
import type { GitHubClient, PullRequest } from "./client.ts";
import {
  classifyProvenance,
  type DraftAction,
  type DraftPolicy,
  governedPrefixes,
  planDraftActions,
  readProvenance,
} from "./draft-guard.ts";

export type GuardStatus =
  "active" | "paused: emergency stop" | "inactive: read-only" | "inactive: no write token" | "off";

/** Per repository: governed and ambiguous PRs that were not Draft at its last successful read. */
export type GuardObservation = Record<
  string,
  { governedNotDraft: number; ambiguousNotDraft: number; readAt: string }
>;

/** Per repository whose last read failed: it is not read again before `nextReadAt`. */
export type RepoBackoff = Record<string, { failures: number; nextReadAt: string; error: string }>;

/**
 * Per pull request (`owner/repo#number`) whose last write failed: no write to it before
 * `nextAttemptAt`, unless its head or Draft state changed since.
 */
export type PullBackoff = Record<
  string,
  { failures: number; nextAttemptAt: string; error: string; head: string; draft: boolean }
>;

/** Migration 8 writes this value for an error it found stored. */
export const UNRECORDED = "unrecorded";

export interface GuardState {
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  failingSince: string | null;
  lastError: string | null;
  /**
   * Repositories the last error concerns; null when it is not tied to repositories (a run that
   * failed as a whole); UNRECORDED for an error stored before migration 8 recorded them.
   */
  lastErrorRepos: string[] | typeof UNRECORDED | null;
  nextAttemptAt: string | null;
  lastObserved: GuardObservation;
  repoBackoff: RepoBackoff;
  pullBackoff: PullBackoff;
}

export interface GuardReport {
  lease: boolean;
  status: GuardStatus;
  notes: string[];
}

interface Row {
  lease_owner: string | null;
  lease_expires_at: string | null;
  last_run_at: string | null;
  last_success_at: string | null;
  consecutive_failures: number;
  failing_since: string | null;
  last_error: string | null;
  last_error_repos: string | null;
  next_attempt_at: string | null;
  last_observed: string;
  repo_backoff: string;
  pull_backoff: string;
}

export function readGuardState(db: Db): GuardState {
  const r = db.query<Row, []>("SELECT * FROM draft_guard_state WHERE id = 1").get();
  if (!r) throw new Error("draft_guard_state row missing");
  return {
    leaseOwner: r.lease_owner,
    leaseExpiresAt: r.lease_expires_at,
    lastRunAt: r.last_run_at,
    lastSuccessAt: r.last_success_at,
    consecutiveFailures: r.consecutive_failures,
    failingSince: r.failing_since,
    lastError: r.last_error,
    lastErrorRepos: json<string[] | typeof UNRECORDED | null>(r.last_error_repos, null),
    nextAttemptAt: r.next_attempt_at,
    lastObserved: json<GuardObservation>(r.last_observed, {}),
    repoBackoff: json<RepoBackoff>(r.repo_backoff, {}),
    pullBackoff: json<PullBackoff>(r.pull_backoff, {}),
  };
}

export type RepoGuardState = "never read" | "failing" | "stale" | "ok";

export interface RepoGuardRow {
  repo: string;
  state: RepoGuardState;
  observed: GuardObservation[string] | null;
  /** The observation predates the last run. */
  stale: boolean;
  backoff: RepoBackoff[string] | null;
  /** Its pull requests whose last write failed, by number. */
  pullBackoff: Array<{ number: number } & PullBackoff[string]>;
}

/** The repository of a {@link PullBackoff} key. */
export const repoOfPull = (target: string) => target.slice(0, target.lastIndexOf("#"));

/** One row per repository in `repos`, including those the guard has never read. */
export function repoGuardRows(state: GuardState, repos: string[]): RepoGuardRow[] {
  return repos.map((repo) => {
    const observed = state.lastObserved[repo] ?? null;
    const backoff = state.repoBackoff[repo] ?? null;
    const stale =
      observed !== null && state.lastRunAt !== null && observed.readAt < state.lastRunAt;
    const pullBackoff = Object.entries(state.pullBackoff)
      .filter(([target]) => repoOfPull(target) === repo)
      .map(([target, b]) => ({ number: Number(target.slice(repo.length + 1)), ...b }));
    const rowState: RepoGuardState =
      backoff || pullBackoff.length > 0
        ? "failing"
        : !observed
          ? "never read"
          : stale
            ? "stale"
            : "ok";
    return { repo, state: rowState, observed, stale, backoff, pullBackoff };
  });
}

export function guardStatus(db: Db, config: Config, github: GitHubClient | null): GuardStatus {
  const { enforceDraft, rewriteClosingKeywords } = config.actions;
  if (!github || (!enforceDraft && !rewriteClosingKeywords)) return "off";
  if (config.access.readOnly) return "inactive: read-only";
  if (readState(db).emergencyStop) return "paused: emergency stop";
  return github.canWrite ? "active" : "inactive: no write token";
}

/** Statuses in which the guard plans actions and raises decisions; the others only observe. */
const enforcing = (s: GuardStatus) => s === "active" || s === "inactive: no write token";

/** Releases every guard lease this instance's runs hold. */
export function releaseGuardLease(db: Db, instanceId: string): void {
  const prefix = `${instanceId}:`;
  db.query(
    `UPDATE draft_guard_state SET lease_owner = NULL, lease_expires_at = NULL
     WHERE id = 1 AND substr(lease_owner, 1, length(?)) = ?`,
  ).run(prefix, prefix);
}

const MAX_BACKOFF_MS = 15 * 60_000;
const LEASE_LOST = "guard lease lost";
const WATCHDOG_MS = 60_000;

export interface DraftGuardDeps {
  db: Db;
  config: Config;
  github: GitHubClient | null;
  clock: () => number;
  instanceId: string;
}

type BackoffChanges = Map<string, RepoBackoff[string] | null>;
type PullBackoffChanges = Map<string, PullBackoff[string] | null>;

/**
 * What one run saw: read failures in `errors`, repositories skipped for their backoff in
 * `skipped`, and in `failedRepos` the repositories either names.
 */
interface RunOutcome {
  observed: GuardObservation;
  errors: string[];
  skipped: string[];
  failedRepos: Set<string>;
  backoffChanges: BackoffChanges;
  pullBackoffChanges: PullBackoffChanges;
}

export class DraftGuard {
  private seq = 0;
  private inFlight: { token: string; startedAt: number } | null = null;
  private readonly createdAt: number;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly d: DraftGuardDeps) {
    this.createdAt = d.clock();
  }

  private now(): number {
    return this.d.clock();
  }

  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  private intervalMs(): number {
    return this.d.config.actions.draftGuard.intervalSeconds * 1000;
  }

  /** A run still in flight after this long is treated as hung. */
  leaseTtlMs(): number {
    return 2 * this.intervalMs() + 30_000;
  }

  status(): GuardStatus {
    return guardStatus(this.d.db, this.d.config, this.d.github);
  }

  /**
   * Takes or renews the lease for one run. The same instance may replace a token of its own,
   * which happens only after that run outlived its lease TTL.
   */
  private acquire(token: string): boolean {
    const now = this.now();
    const prefix = `${this.d.instanceId}:`;
    return (
      this.d.db
        .query(
          `UPDATE draft_guard_state SET lease_owner = ?, lease_expires_at = ?
           WHERE id = 1 AND (lease_owner IS NULL OR lease_expires_at < ?
             OR substr(lease_owner, 1, length(?)) = ?)`,
        )
        .run(token, this.iso(now + this.leaseTtlMs()), this.iso(now), prefix, prefix).changes === 1
    );
  }

  /** Renews the lease if this run still holds it. */
  private renew(token: string): boolean {
    const now = this.now();
    return (
      this.d.db
        .query(
          `UPDATE draft_guard_state SET lease_expires_at = ?
           WHERE id = 1 AND lease_owner = ? AND lease_expires_at >= ?`,
        )
        .run(this.iso(now + this.leaseTtlMs()), token, this.iso(now)).changes === 1
    );
  }

  /** Why this run may not write now, or null. Renews the lease when it may. */
  private writeBlocker(token: string): string | null {
    if (readState(this.d.db).emergencyStop) return "emergency stop engaged";
    return this.renew(token) ? null : LEASE_LOST;
  }

  async runOnce(): Promise<GuardReport> {
    const status = this.status();
    const report: GuardReport = { lease: false, status, notes: [] };
    const now = this.now();
    if (this.inFlight && now < this.inFlight.startedAt + this.leaseTtlMs()) {
      report.notes.push("previous guard run still in flight");
      return report;
    }
    const token = `${this.d.instanceId}:${++this.seq}`;
    if (!this.acquire(token)) {
      report.notes.push("another instance holds the Draft guard lease");
      return report;
    }
    report.lease = true;
    const run = { token, startedAt: now };
    this.inFlight = run;
    const outcome: RunOutcome = {
      observed: {},
      errors: [],
      skipped: [],
      failedRepos: new Set(),
      backoffChanges: new Map(),
      pullBackoffChanges: new Map(),
    };
    try {
      this.d.db
        .query("UPDATE draft_guard_state SET last_run_at = ? WHERE id = 1")
        .run(this.iso(now));
      if (status === "off") return report;
      const completed = await this.guardRepos(token, status, outcome, report);
      const { observed, errors, skipped, failedRepos } = outcome;
      report.notes.push(...errors.map((e) => `guard run failed: ${e}`));
      report.notes.push(...skipped.map((e) => `read skipped until its backoff passes: ${e}`));
      if (!this.renew(token)) report.notes.push(`${LEASE_LOST}: this run records nothing`);
      else {
        this.applyBackoff(outcome);
        const guardedAny = Object.keys(observed).length > 0;
        if (errors.length > 0 || (skipped.length > 0 && !guardedAny))
          this.recordFailure(
            [...errors, ...skipped].join("; "),
            [...failedRepos],
            status,
            observed,
          );
        else if (skipped.length > 0) this.recordObserved(observed);
        else if (completed) this.recordSuccess(observed);
      }
    } catch (err) {
      report.notes.push(`guard run failed: ${(err as Error).message}`);
      if (!this.renew(token)) report.notes.push(`${LEASE_LOST}: this run records nothing`);
      else {
        this.applyBackoff(outcome);
        this.recordFailure((err as Error).message, null, status, {}, true);
      }
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
    return report;
  }

  /** Backoff changes take effect only for a run that still holds its lease at the end. */
  private applyBackoff({ backoffChanges, pullBackoffChanges }: RunOutcome): void {
    if (backoffChanges.size === 0 && pullBackoffChanges.size === 0) return;
    const { repoBackoff, pullBackoff } = readGuardState(this.d.db);
    const apply = <T>(backoff: Record<string, T>, changes: Map<string, T | null>) => {
      for (const [key, change] of changes)
        if (change) backoff[key] = change;
        else delete backoff[key];
      return JSON.stringify(backoff);
    };
    this.d.db
      .query("UPDATE draft_guard_state SET repo_backoff = ?, pull_backoff = ? WHERE id = 1")
      .run(apply(repoBackoff, backoffChanges), apply(pullBackoff, pullBackoffChanges));
  }

  /**
   * False when the run had to stop writing part-way (lease lost or emergency stop). A failed read
   * lands in `errors` and skips only its repository or pull request; a repository whose read
   * failed lands in `skipped`, with its last error, until its own backoff has passed. Backoff
   * changes are collected in `backoffChanges` and `pullBackoffChanges` (null clears a backoff).
   */
  private async guardRepos(
    token: string,
    status: GuardStatus,
    { observed, errors, skipped, failedRepos, backoffChanges, pullBackoffChanges }: RunOutcome,
    report: GuardReport,
  ): Promise<boolean> {
    const github = this.d.github;
    if (!github) return true;
    const { actions } = this.d.config;
    const policy: DraftPolicy = {
      enforceDraft: actions.enforceDraft,
      rewriteClosingKeywords: actions.rewriteClosingKeywords,
      canWrite: github.canWrite,
    };
    const prefixes = governedPrefixes(this.d.config);
    const { repoBackoff: backoffs, pullBackoff } = readGuardState(this.d.db);
    for (const project of this.d.config.projects) {
      const repo = project.repo;
      if (!repo) continue;
      const records = readProvenance(this.d.db, project.codebaseId);
      const provenanceOf = (pull: PullRequest) => classifyProvenance(pull, repo, records, prefixes);
      const backoff = backoffs[repo];
      if (backoff && this.now() < Date.parse(backoff.nextReadAt)) {
        skipped.push(`${repo}: ${backoff.error}`);
        failedRepos.add(repo);
        continue;
      }
      let pulls: PullRequest[];
      try {
        pulls = await github.openPullsAll(repo);
      } catch (err) {
        const error = (err as Error).message;
        const failures = (backoff?.failures ?? 0) + 1;
        const nextReadAt = this.iso(this.now() + this.backoffMs(failures));
        backoffChanges.set(repo, { failures, nextReadAt, error });
        errors.push(`${repo}: ${error}`);
        failedRepos.add(repo);
        continue;
      }
      backoffChanges.set(repo, null);
      const plan = planDraftActions(pulls, policy, provenanceOf);
      const writeTargets = new Set(
        plan.filter((a) => a.kind !== "escalate").map((a) => `${repo}#${a.pull.number}`),
      );
      for (const [target, held] of Object.entries(pullBackoff)) {
        if (repoOfPull(target) !== repo) continue;
        const pull = pulls.find((p) => `${repo}#${p.number}` === target);
        if (
          !pull ||
          pull.head.sha !== held.head ||
          pull.draft !== held.draft ||
          !writeTargets.has(target)
        )
          pullBackoffChanges.set(target, null);
      }
      const notDraft = pulls.filter((p) => !p.draft).map((p) => provenanceOf(p).verdict);
      observed[repo] = {
        governedNotDraft: notDraft.filter((v) => v === "governed").length,
        ambiguousNotDraft: notDraft.filter((v) => v === "ambiguous").length,
        readAt: this.iso(),
      };
      if (!enforcing(status)) continue;
      for (const planned of plan) {
        const target = `${repo}#${planned.pull.number}`;
        if (planned.kind === "escalate") {
          if (!this.renew(token)) {
            report.notes.push(`stopped before escalating ${target}: ${LEASE_LOST}`);
            return false;
          }
          this.escalate(project.codebaseId, target, planned);
          continue;
        }
        const held = pullBackoffChanges.has(target)
          ? pullBackoffChanges.get(target)
          : pullBackoff[target];
        if (held && this.now() < Date.parse(held.nextAttemptAt)) {
          report.notes.push(
            `${planned.kind} ${target} skipped until its backoff passes: ${held.error}`,
          );
          continue;
        }
        let fresh: PullRequest;
        try {
          fresh = await github.pull(repo, planned.pull.number);
        } catch (err) {
          errors.push(`${target}: ${(err as Error).message}`);
          failedRepos.add(repo);
          continue;
        }
        const action = planDraftActions([fresh], policy, provenanceOf).find(
          (a) => a.kind === planned.kind,
        );
        if (!action || action.kind === "escalate") {
          report.notes.push(`${planned.kind} ${target} no longer needed`);
          if (!pullBackoffChanges.get(target)) pullBackoffChanges.set(target, null);
          continue;
        }
        const blocker = this.writeBlocker(token);
        if (blocker) {
          report.notes.push(`stopped before ${action.kind} ${target}: ${blocker}`);
          return false;
        }
        const error = await this.write(project.codebaseId, repo, target, action, report);
        if (error === null) {
          if (!pullBackoffChanges.get(target)) pullBackoffChanges.set(target, null);
        } else {
          const failures = (held?.failures ?? 0) + 1;
          pullBackoffChanges.set(target, {
            failures,
            nextAttemptAt: this.iso(this.now() + this.backoffMs(failures)),
            error,
            head: fresh.head.sha,
            draft: fresh.draft,
          });
        }
      }
    }
    return true;
  }

  private evidence(target: string, a: DraftAction): Evidence[] {
    return [
      { label: `PR ${target}`, url: a.pull.html_url },
      ...a.provenance.evidence.map((detail) => ({ label: "Provenance", detail })),
    ];
  }

  private escalate(
    projectId: string,
    target: string,
    a: Extract<DraftAction, { kind: "escalate" }>,
  ) {
    raiseDecision(
      this.d.db,
      {
        kind: "operator",
        category: "draft",
        projectId,
        title: `Draft rule on ${target}`,
        why:
          a.provenance.verdict === "ambiguous"
            ? `${a.reason}. Mission Control writes only to pull requests its own workflow produced; decide whether this one is automated and act on GitHub yourself.`
            : a.reason,
        evidence: this.evidence(target, a),
        dedupeKey: `draft:${target}:${a.reason}`,
      },
      this.now(),
    );
  }

  /** The error of a failed write, or null when it took effect. */
  private async write(
    projectId: string,
    repo: string,
    target: string,
    a: Exclude<DraftAction, { kind: "escalate" }>,
    report: GuardReport,
  ): Promise<string | null> {
    const github = this.d.github;
    if (!github) return null;
    const { provenance } = a;
    try {
      if (a.kind === "restore-draft") {
        await github.convertToDraft(a.pull.node_id);
        if (!(await github.pull(repo, a.pull.number)).draft)
          throw new Error(
            "GitHub confirmed the conversion to Draft, but a fresh read shows the pull request still ready for review",
          );
      } else await github.updatePullBody(repo, a.pull.number, a.body);
      audit(this.d.db, ORCHESTRATOR, `github.${a.kind}`, target, "ok", { provenance }, this.iso());
      raiseDecision(
        this.d.db,
        {
          kind: "autonomous",
          category: "draft",
          projectId,
          title:
            a.kind === "restore-draft"
              ? `Restored Draft on ${target}`
              : `Rewrote closing keywords on ${target} to "Refs"`,
          why:
            a.kind === "restore-draft"
              ? "Governed pull requests stay Draft; it had been marked ready for review."
              : "Configured to keep merges from closing issues implicitly.",
          evidence: this.evidence(target, a),
        },
        this.now(),
      );
      report.notes.push(`${a.kind} ${target}`);
      return null;
    } catch (err) {
      const error = (err as Error).message;
      audit(
        this.d.db,
        ORCHESTRATOR,
        `github.${a.kind}`,
        target,
        "failed",
        { error, provenance },
        this.iso(),
      );
      raiseDecision(
        this.d.db,
        {
          kind: "operator",
          category: "draft",
          projectId,
          title:
            a.kind === "restore-draft"
              ? `Could not restore Draft on ${target}`
              : `Could not rewrite closing keywords on ${target}`,
          why: `The write did not take effect: ${error}. The pull request stays as it is until the write succeeds on a later guard run, tried again after a backoff, or someone fixes it by hand.`,
          evidence: this.evidence(target, a),
          dedupeKey: `draft-failed:${target}:${a.kind}`,
        },
        this.now(),
      );
      report.notes.push(`${a.kind} ${target} failed: ${error}`);
      return error;
    }
  }

  private recordSuccess(observed: GuardObservation): void {
    this.d.db
      .query(
        `UPDATE draft_guard_state SET last_success_at = ?, consecutive_failures = 0, failing_since = NULL,
         last_error = NULL, last_error_repos = NULL, next_attempt_at = NULL, last_observed = ? WHERE id = 1`,
      )
      .run(this.iso(), JSON.stringify(observed));
    resolveByKeyPrefix(
      this.d.db,
      "draft-guard:",
      new Set(),
      "the Draft guard ran successfully again",
      this.now(),
    );
  }

  /**
   * A run whose only errors are backoff skips, while it read other repositories: neither a
   * failure nor a success, so the counters stay until a backoff-free run settles them.
   */
  private recordObserved(observed: GuardObservation): void {
    const before = readGuardState(this.d.db);
    this.d.db
      .query("UPDATE draft_guard_state SET next_attempt_at = NULL, last_observed = ? WHERE id = 1")
      .run(JSON.stringify({ ...before.lastObserved, ...observed }));
  }

  private backoffMs(failures: number): number {
    return Math.min(this.intervalMs() * 2 ** failures, MAX_BACKOFF_MS);
  }

  /**
   * `observed` holds the repositories this run still read; the others keep their last reading.
   * Failed reads back off per repository, so only a run that failed as a whole delays the loop.
   */
  private recordFailure(
    error: string,
    errorRepos: string[] | null,
    status: GuardStatus,
    observed: GuardObservation,
    wholeRun = false,
  ): void {
    const before = readGuardState(this.d.db);
    const failures = before.consecutiveFailures + 1;
    const since = before.failingSince ?? this.iso();
    const nextAttempt = wholeRun ? this.iso(this.now() + this.backoffMs(failures)) : null;
    this.d.db
      .query(
        `UPDATE draft_guard_state SET consecutive_failures = ?, failing_since = ?, last_error = ?,
         last_error_repos = ?, next_attempt_at = ?, last_observed = ? WHERE id = 1`,
      )
      .run(
        failures,
        since,
        error,
        errorRepos && JSON.stringify(errorRepos),
        nextAttempt,
        JSON.stringify({ ...before.lastObserved, ...observed }),
      );
    if (failures < 2 || !enforcing(status)) return;
    // It has no project, so users of every realm read it: it names no repository and no error.
    raiseDecision(
      this.d.db,
      {
        kind: "operator",
        category: "draft",
        title: "The Draft guard is failing",
        why: `${failures} guard runs failed since ${since} without a success in between. Last success: ${before.lastSuccessAt ?? "never"}. Until a run succeeds, pull requests marked ready are not restored to Draft. The guard keeps retrying with backoff. Operators find the error and each repository's state on the Draft guard card of the Operator page, limited to their realms.`,
        evidence: [{ label: "Draft guard card", url: "/operator" }],
        dedupeKey: `draft-guard:failing:${since}`,
      },
      this.now(),
    );
  }

  /** Raises a decision when an enforcing guard has not succeeded within `staleAfterMinutes`. */
  checkStale(): void {
    if (!enforcing(this.status())) return;
    const staleMs = this.d.config.actions.draftGuard.staleAfterMinutes * 60_000;
    const last = readGuardState(this.d.db).lastSuccessAt;
    const since = last ? Date.parse(last) : this.createdAt;
    if (this.now() - since < staleMs) return;
    raiseDecision(
      this.d.db,
      {
        kind: "operator",
        category: "draft",
        title: "The Draft guard has not succeeded recently",
        why: `No successful Draft guard run since ${last ?? "it started"} (limit: ${this.d.config.actions.draftGuard.staleAfterMinutes} minutes). Pull requests marked ready may stay ready until it runs again; the Operator page shows its last error.`,
        dedupeKey: `draft-guard:stale:${last ?? "never"}`,
      },
      this.now(),
    );
  }

  private delayMs(): number {
    const next = readGuardState(this.d.db).nextAttemptAt;
    return next ? Math.max(0, Date.parse(next) - this.now()) : this.intervalMs();
  }

  /** Waits for a run at most its lease TTL, so a hung run never stops the loop. */
  private async loop(): Promise<void> {
    const run = this.runOnce().then(
      (r) => r.notes.length && log.info("draft guard", { notes: r.notes }),
      (err) => log.error("draft guard run failed", { error: String(err) }),
    );
    let hang: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      run,
      new Promise<void>((resolve) => {
        hang = setTimeout(resolve, this.leaseTtlMs());
      }),
    ]);
    clearTimeout(hang);
    if (this.running) this.timer = setTimeout(() => void this.loop(), this.delayMs());
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
    this.watchdog = setInterval(() => {
      try {
        this.checkStale();
      } catch (err) {
        log.error("draft guard watchdog failed", { error: String(err) });
      }
    }, WATCHDOG_MS);
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    clearInterval(this.watchdog);
    releaseGuardLease(this.d.db, this.d.instanceId);
  }
}
