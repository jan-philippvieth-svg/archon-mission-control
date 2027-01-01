import { ArchonClient } from "./archon/client.ts";
import { CiMonitor } from "./ci/monitor.ts";
import type { Secrets } from "./config/load.ts";
import type { Config } from "./config/schema.ts";
import { GitHubClient } from "./github/client.ts";
import { DraftGuard } from "./github/guard.ts";
import {
  assess,
  type HealthAssessment,
  recordSample,
  sampleHistory,
  storedAssessment,
} from "./health/monitor.ts";
import { type HostSample, readHostSample } from "./health/reader.ts";
import { log, registerSecret } from "./log.ts";
import { Orchestrator } from "./orchestrator/orchestrator.ts";
import { Poller } from "./orchestrator/poller.ts";
import { releaseLease } from "./orchestrator/state.ts";
import { Queue } from "./queue/queue.ts";
import { audit, SYSTEM } from "./store/audit.ts";
import { type Db, openDatabase } from "./store/db.ts";

export interface AppOptions {
  config: Config;
  secrets: Secrets;
  db?: Db;
  clock?: () => number;
  fetchArchon?: typeof fetch;
  fetchGitHub?: typeof fetch;
  /** Replaces the /proc and cgroup reader; tests pass simulated samples. */
  sampleHost?: () => HostSample;
  instanceId?: string;
  /**
   * A second process next to the service (`amc mcp`): it reads the shared database and never
   * syncs projects, samples the host or starts timers.
   */
  reader?: boolean;
}

export interface App {
  config: Config;
  secrets: Secrets;
  db: Db;
  clock: () => number;
  queue: Queue;
  archon: ArchonClient;
  github: GitHubClient | null;
  /** Read-only GitHub Actions monitoring; null without GitHub or with `ci.enabled: false`. */
  ci: CiMonitor | null;
  poller: Poller;
  orchestrator: Orchestrator;
  /** Null for a reader process, which never writes to GitHub. */
  guard: DraftGuard | null;
  health(): HealthAssessment | null;
  sampleHealth(): HealthAssessment;
  start(): void;
  stop(): void;
}

function archonAuthHeaders(config: Config, secrets: Secrets): Record<string, string> {
  const value = secrets.archonAuthValue;
  if (config.archon.auth === "header" && config.archon.authHeader && value)
    return { [config.archon.authHeader]: value };
  if (config.archon.auth === "cookie" && value) return { cookie: value };
  return {};
}

export function createApp(opts: AppOptions): App {
  const { config, secrets } = opts;
  for (const value of Object.values(secrets)) registerSecret(value);
  const clock = opts.clock ?? Date.now;
  const db = opts.db ?? openDatabase(config.dataDir);
  const queue = new Queue(db, config, clock);
  if (!opts.reader) queue.syncProjects(config.projects);
  const archon = new ArchonClient({
    baseUrl: config.archon.baseUrl,
    timeoutMs: config.archon.timeoutMs,
    authHeaders: archonAuthHeaders(config, secrets),
    fetch: opts.fetchArchon,
  });
  const github =
    secrets.githubReadToken || secrets.githubWriteToken || opts.fetchGitHub
      ? new GitHubClient({
          apiUrl: config.github.apiUrl,
          readToken: secrets.githubReadToken,
          writeToken: secrets.githubWriteToken,
          fetch: opts.fetchGitHub,
          clock,
        })
      : null;
  const poller = new Poller(db, config, archon, github, queue, clock);
  const ci = github && config.ci.enabled ? new CiMonitor(db, config, github, queue, clock) : null;
  let latest: HealthAssessment | null = null;
  const health = opts.reader ? () => storedAssessment(db, config.health) : () => latest;
  const sampleHost =
    opts.sampleHost ??
    (() =>
      readHostSample({
        procRoot: config.health.procRoot,
        cgroupRoot: config.health.cgroupRoot,
        cgroupPath: config.health.cgroupPath,
        diskPaths: config.resources.diskPaths,
        now: clock,
      }));
  const sampleHealth = () => {
    const sample = sampleHost();
    const history = sampleHistory(db, new Date(Date.parse(sample.at) - 10 * 60_000).toISOString());
    recordSample(db, sample, config.health);
    latest = assess(sample, history, config.health);
    return latest;
  };
  const instanceId = opts.instanceId ?? `amc-${crypto.randomUUID().slice(0, 8)}`;
  const orchestrator = new Orchestrator({
    db,
    config,
    archon,
    github,
    ci,
    queue,
    poller,
    health,
    measure: sampleHealth,
    clock,
    instanceId,
  });
  const guard = opts.reader ? null : new DraftGuard({ db, config, github, clock, instanceId });
  const timers: Array<ReturnType<typeof setInterval>> = [];
  return {
    config,
    secrets,
    db,
    clock,
    queue,
    archon,
    github,
    ci,
    poller,
    orchestrator,
    guard,
    health,
    sampleHealth,
    start() {
      audit(db, SYSTEM, "service.start", instanceId, "ok", {
        archon: config.archon.baseUrl,
        readOnly: config.access.readOnly,
      });
      sampleHealth();
      timers.push(setInterval(() => sampleHealth(), config.health.intervalSeconds * 1000));
      const tick = () =>
        orchestrator.tick().then(
          (r) => r.notes.length && log.info("tick", { notes: r.notes, launched: r.launched }),
          (err) => log.error("tick failed", { error: String(err) }),
        );
      void tick();
      timers.push(setInterval(tick, config.orchestrator.tickSeconds * 1000));
      guard?.start();
    },
    stop() {
      for (const t of timers) clearInterval(t);
      guard?.stop();
      releaseLease(db, instanceId);
      audit(db, SYSTEM, "service.stop", instanceId, "ok");
    },
  };
}
