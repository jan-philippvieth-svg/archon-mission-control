// `amc validate`: a read-only check of an installation against its Archon and GitHub. It sends
// only GET/HEAD requests, opens the database read-only, and reports credentials by presence.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { ArchonClient } from "../archon/client.ts";
import {
  type CompatReport,
  type OperationId,
  probeCompatibility,
  REQUIRED_OPERATIONS,
} from "../archon/compat.ts";
import type { Secrets } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { configIssues } from "../config/semantics.ts";
import { GitHubClient, GitHubError } from "../github/client.ts";
import { assess } from "../health/monitor.ts";
import {
  type HostSample,
  monitoredCgroup,
  pidLimitLabel,
  readHostSample,
  SCOPE_LABELS,
} from "../health/reader.ts";
import { redactValue, registerSecret } from "../log.ts";
import { DB_FILE } from "../store/db.ts";

export type CheckStatus = "pass" | "warn" | "fail";

export interface Check {
  id: string;
  status: CheckStatus;
  summary: string;
  details: string[];
}

export interface SuggestedProject {
  codebaseId: string;
  name: string;
  repo?: string;
  workflow: string;
}

export interface ValidateReport {
  generatedAt: string;
  status: CheckStatus;
  readOnly: boolean;
  archon: {
    url: string;
    version: string | null;
    codebases: Array<{ id: string; name: string }>;
    /** Workflow names by Archon `source`; `installed` are extension packs. */
    workflows: Record<string, string[]>;
    providers: Array<{ id: string; builtIn: boolean | null }>;
    runCounts: Record<string, number> | null;
    openAttention: number | null;
  };
  github: { apiUrl: string; readToken: "set" | "not set"; writeToken: "set" | "not set" };
  checks: Check[];
  suggestedProjects: SuggestedProject[];
}

export interface ValidateOptions {
  config: Config;
  secrets: Secrets;
  fetchArchon?: typeof fetch;
  fetchGitHub?: typeof fetch;
  sampleHost?: () => HostSample;
  now?: () => number;
}

/** Refuses every request that could change something before it reaches the network. */
export function guardedFetch(
  inner: typeof fetch,
  onResponse?: (res: Response) => void,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    if (method !== "GET" && method !== "HEAD")
      throw new Error(`validate is read-only: refused ${method} ${withoutUserinfo(url)}`);
    const res = await inner(input, init);
    onResponse?.(res);
    return res;
  }) as typeof fetch;
}

export function withoutUserinfo(url: string): string {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return url;
  }
}

const WRITE_SCOPES = /^(repo|workflow|admin:.*|write:.*|delete_repo)$/;

function check(id: string, status: CheckStatus, summary: string, details: string[] = []): Check {
  return { id, status, summary, details };
}

/** A quota window's official status-line file, when configured, must exist to give readings. */
function quotaOfficialCheck(config: Config): Check {
  const missing = config.quota.windows.flatMap((w) =>
    w.official && !existsSync(w.official.file)
      ? [
          `quota.windows ${w.id}: official file ${w.official.file} does not exist, so the window gets no official reading`,
        ]
      : [],
  );
  return missing.length > 0
    ? check("quota.official", "warn", "an official quota source is missing", missing)
    : check("quota.official", "pass", "every configured official quota source exists");
}

/**
 * A systemd slice such as `archon.slice` (Archon's compose: `cgroup_parent: archon.slice`) keeps
 * its path when Archon's container is recreated; the container's own `docker-<id>.scope`, or the
 * cgroupfs driver's `docker/<id>`, gets a new one each time.
 */
function cgroupCheck(health: Config["health"]): Check {
  const { procRoot, cgroupRoot, cgroupPath } = health;
  const cgroup = monitoredCgroup(procRoot, cgroupRoot, cgroupPath);
  if (cgroupPath === undefined)
    return check(
      "host.cgroup",
      "pass",
      `health.cgroupPath unset: PID, memory and CPU limits are Mission Control's own (${cgroup.source}), not Archon's`,
    );
  const guide = "see docs/deploy-linux.md, 'Monitoring Archon and the host'";
  if (!existsSync(join(cgroup.dir, "pids.current")))
    return check(
      "host.cgroup",
      "fail",
      `Archon cgroup ${cgroupPath} unreadable under ${cgroupRoot}: no pids.current, so admission refuses new starts`,
      [`Set health.cgroupPath to Archon's current cgroup; ${guide}`],
    );
  if (basename(cgroupPath).endsWith(".slice"))
    return check(
      "host.cgroup",
      "pass",
      `Archon cgroup ${cgroupPath} is a slice and keeps its path when Archon is recreated (${cgroup.source})`,
    );
  return check(
    "host.cgroup",
    "warn",
    `Archon cgroup ${cgroupPath} is fragile: it changes when Archon's container is recreated, and admission then refuses new starts (${cgroup.source})`,
    [
      `Recommended, with the owner's approval: cgroup_parent: archon.slice in Archon's compose; ${guide}`,
    ],
  );
}

function worst(statuses: CheckStatus[]): CheckStatus {
  if (statuses.includes("fail")) return "fail";
  if (statuses.includes("warn")) return "warn";
  return "pass";
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function acknowledgedVersion(dataDir: string): { version: string | null; note: Check } {
  const path = join(dataDir, DB_FILE);
  if (!existsSync(path))
    return {
      version: null,
      note: check("mission-control.state", "warn", `no database at ${path} yet`),
    };
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const row = db
      .query<
        { mode: string; emergency_stop: number; acknowledged_archon_version: string | null },
        []
      >(
        "SELECT mode, emergency_stop, acknowledged_archon_version FROM orchestrator_state WHERE id = 1",
      )
      .get();
    const stop = row?.emergency_stop === 1 ? ", emergency stop engaged" : "";
    return {
      version: row?.acknowledged_archon_version ?? null,
      note: check(
        "mission-control.state",
        "pass",
        `autonomy mode ${row?.mode ?? "unknown"}${stop}`,
      ),
    };
  } catch (err) {
    return {
      version: null,
      note: check("mission-control.state", "warn", `database unreadable: ${message(err)}`),
    };
  } finally {
    db?.close();
  }
}

function compatChecks(compat: CompatReport, url: string): Check[] {
  if (!compat.reachable)
    return [
      check("archon.reachable", "fail", `Archon at ${url} could not be read: ${compat.error}`),
    ];
  const checks = [check("archon.reachable", "pass", `Archon at ${url} answered`)];
  if (compat.versionTested)
    checks.push(check("archon.version", "pass", `Archon ${compat.version} is tested`));
  else if (compat.versionAcknowledged)
    checks.push(
      check(
        "archon.version",
        "warn",
        `Archon ${compat.version} is untested; an operator acknowledged it`,
      ),
    );
  else
    checks.push(
      check(
        "archon.version",
        "warn",
        `Archon ${compat.version ?? "(version not reported)"} is not tested; Mission Control runs read-only until an operator acknowledges it`,
      ),
    );
  const missing = REQUIRED_OPERATIONS.filter((o) => !compat.available[o.id]);
  checks.push(
    missing.length === 0
      ? check("archon.operations", "pass", "every operation Mission Control uses is offered")
      : check(
          "archon.operations",
          "warn",
          `${missing.length} operation(s) missing from Archon's OpenAPI document`,
          missing.map((o) =>
            o.kind === "read"
              ? `${o.id} (${o.method} ${o.path}): ${o.purpose} unavailable`
              : `${o.id} (${o.method} ${o.path}): action disabled`,
          ),
        ),
  );
  return checks;
}

/**
 * Parses every GET Mission Control reads with the schema it reads it with (health and the
 * OpenAPI document already passed the probe) and reports select gates whose options it cannot
 * read: such a gate offers no choices and is never answered. Reads only what the OpenAPI
 * document lists; missing operations, actions included, are named.
 */
async function contractCheck(archon: ArchonClient, compat: CompatReport): Promise<Check> {
  const parsed = ["health", "openapi"];
  const problems: string[] = [];
  const read = async <T>(id: OperationId, call: () => Promise<T>): Promise<T | null> => {
    if (!compat.available[id]) return null;
    try {
      const value = await call();
      parsed.push(id);
      return value;
    } catch (err) {
      problems.push(`${id}: ${message(err)}`);
      return null;
    }
  };
  await read("codebases", () => archon.codebases());
  await read("workflows", () => archon.workflows());
  await read("providers", () => archon.providers());
  const runId = (await read("dashboardRuns", () => archon.dashboardRuns({ limit: 1 })))?.runs[0]
    ?.id;
  if (runId) {
    await read("runDetail", () => archon.runDetail(runId));
    await read("artifacts", () => archon.artifacts(runId));
  }
  const attention = await read("attention", () => archon.attention());
  for (const a of attention?.items ?? [])
    if (a.form === "select" && !a.options?.length)
      problems.push(
        `attention: run ${a.runId} waits at a select gate (occurrence ${a.occurrence ?? "unknown"}) whose options read as none, so Mission Control offers no choices and never answers it`,
      );
  const missing = REQUIRED_OPERATIONS.filter((o) => !compat.available[o.id]).map(
    (o) => `${o.method} ${o.path}: missing from Archon's OpenAPI document`,
  );
  const notes = [
    ...(parsed.includes("dashboardRuns") && !runId
      ? ["runDetail, artifacts: not checked, Archon lists no run"]
      : []),
    ...missing,
  ];
  if (problems.length > 0)
    return check(
      "archon.contract",
      "fail",
      `${problems.length} response(s) unreadable or not what Mission Control reads`,
      [...problems, ...notes],
    );
  return check(
    "archon.contract",
    missing.length > 0 ? "warn" : "pass",
    `parsed ${parsed.join(", ")}`,
    notes,
  );
}

function githubRepo(repositoryUrl: string | null | undefined, webUrl: string): string | undefined {
  if (!repositoryUrl) return undefined;
  const hosts = new Set(["github.com", new URL(webUrl).host]);
  const m = repositoryUrl.match(
    /^(?:https?:\/\/|git@)([^/:]+)[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/,
  );
  if (!m?.[1] || !hosts.has(m[1])) return undefined;
  return `${m[2]}/${m[3]}`;
}

export async function runValidate(opts: ValidateOptions): Promise<ValidateReport> {
  const { config, secrets } = opts;
  for (const value of Object.values(secrets)) registerSecret(value);
  const now = opts.now ?? Date.now;
  const archonUrl = withoutUserinfo(config.archon.baseUrl);
  const checks: Check[] = [];

  const issues = configIssues(config, secrets);
  checks.push(
    issues.warnings.length === 0
      ? check("config", "pass", `configuration is valid (read-only: ${config.access.readOnly})`)
      : check("config", "warn", "configuration is valid, with warnings", issues.warnings),
  );

  const state = acknowledgedVersion(config.dataDir);
  const archon = new ArchonClient({
    baseUrl: config.archon.baseUrl,
    timeoutMs: config.archon.timeoutMs,
    authHeaders:
      config.archon.auth === "header" && config.archon.authHeader && secrets.archonAuthValue
        ? { [config.archon.authHeader]: secrets.archonAuthValue }
        : config.archon.auth === "cookie" && secrets.archonAuthValue
          ? { cookie: secrets.archonAuthValue }
          : {},
    fetch: guardedFetch(opts.fetchArchon ?? fetch),
  });
  const compat = await probeCompatibility(archon, state.version, () => new Date(now()));
  checks.push(...compatChecks(compat, archonUrl));

  const inventory: ValidateReport["archon"] = {
    url: archonUrl,
    version: compat.version,
    codebases: [],
    workflows: {},
    providers: [],
    runCounts: null,
    openAttention: null,
  };
  let codebases: Awaited<ReturnType<ArchonClient["codebases"]>> | null = null;
  let workflowNames: Set<string> | null = null;
  if (compat.reachable) {
    const unread: string[] = [];
    const read = async <T>(what: string, call: () => Promise<T>): Promise<T | null> => {
      try {
        return await call();
      } catch (err) {
        unread.push(`${what}: ${message(err)}`);
        return null;
      }
    };
    codebases = await read("codebases", () => archon.codebases());
    inventory.codebases = (codebases ?? []).map((c) => ({ id: c.id, name: c.name }));
    const workflows = await read("workflows", () => archon.workflows());
    if (workflows) {
      workflowNames = new Set(workflows.workflows.map((w) => w.workflow.name));
      for (const w of workflows.workflows) {
        const source = w.source ?? "unknown";
        inventory.workflows[source] = [...(inventory.workflows[source] ?? []), w.workflow.name];
      }
    }
    const providers = await read("providers", () => archon.providers());
    inventory.providers = (providers?.providers ?? []).map((p) => ({
      id: p.id,
      builtIn: p.builtIn ?? null,
    }));
    inventory.runCounts =
      (await read("runs", () => archon.dashboardRuns({ limit: 1 })))?.counts ?? null;
    inventory.openAttention =
      (await read("attention", () => archon.attention()))?.items.length ?? null;
    const extensions = [
      ...(inventory.workflows.installed ?? []).map((w) => `workflow ${w}`),
      ...inventory.providers.filter((p) => p.builtIn === false).map((p) => `provider ${p.id}`),
    ];
    checks.push(
      unread.length === 0
        ? check(
            "archon.inventory",
            "pass",
            `${inventory.codebases.length} codebase(s), ${workflowNames?.size ?? 0} workflow(s), ${inventory.providers.length} provider(s)`,
            extensions.length > 0 ? [`extensions: ${extensions.join(", ")}`] : [],
          )
        : check("archon.inventory", "warn", "part of Archon's inventory could not be read", unread),
    );
    checks.push(await contractCheck(archon, compat));
  }

  if (config.projects.length === 0) {
    checks.push(
      check(
        "projects",
        "warn",
        codebases === null
          ? "no projects configured; once Archon can be read, validate lists its codebases to add"
          : codebases.length === 0
            ? "no projects configured, and Archon has no codebases yet"
            : "no projects configured; see 'Archon codebases not configured yet' below (suggestedProjects in --json)",
      ),
    );
  } else if (codebases && workflowNames) {
    const ids = new Set(codebases.map((c) => c.id));
    const problems: string[] = [];
    for (const p of config.projects) {
      if (!ids.has(p.codebaseId))
        problems.push(`${p.name}: Archon has no codebase ${p.codebaseId}`);
      if (!workflowNames.has(p.workflow))
        problems.push(`${p.name}: Archon has no workflow ${p.workflow}`);
    }
    checks.push(
      problems.length === 0
        ? check("projects", "pass", `${config.projects.length} project(s) match Archon`)
        : check("projects", "fail", "configured projects do not match Archon", problems),
    );
  } else {
    checks.push(
      check("projects", "warn", "not checked: Archon's codebases or workflows are unreadable"),
    );
  }

  const githubApi = withoutUserinfo(config.github.apiUrl);
  let scopes: string | null = null;
  const github = secrets.githubReadToken
    ? new GitHubClient({
        apiUrl: config.github.apiUrl,
        readToken: secrets.githubReadToken,
        fetch: guardedFetch(opts.fetchGitHub ?? fetch, (res) => {
          scopes = res.headers.get("x-oauth-scopes") ?? scopes;
        }),
      })
    : null;
  if (!github) {
    checks.push(
      check(
        "github.token",
        "warn",
        "AMC_GITHUB_READ_TOKEN is not set; GitHub data stays unavailable",
      ),
    );
  } else {
    try {
      const rate = await github.rateLimit();
      const write = (scopes ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => WRITE_SCOPES.test(s));
      checks.push(
        write.length > 0
          ? check(
              "github.token",
              "warn",
              `classic token with write scopes (${write.join(", ")}); use a fine-grained read-only token`,
            )
          : check(
              "github.token",
              "pass",
              `read token accepted by ${githubApi} (${rate.remaining}/${rate.limit} requests left)`,
            ),
      );
    } catch (err) {
      const status = err instanceof GitHubError ? err.status : null;
      checks.push(
        check(
          "github.token",
          "fail",
          status === 401 ? `${githubApi} rejected the read token` : `${githubApi}: ${message(err)}`,
        ),
      );
    }
    const repos = config.projects.flatMap((p) => (p.repo ? [p.repo] : []));
    if (repos.length > 0) {
      const problems: string[] = [];
      for (const repo of repos) {
        try {
          await github.repository(repo);
        } catch (err) {
          problems.push(`${repo}: ${message(err)}`);
        }
      }
      checks.push(
        problems.length === 0
          ? check("github.repos", "pass", `${repos.length} repository(ies) readable`)
          : check(
              "github.repos",
              "fail",
              "repositories not readable with the read token",
              problems,
            ),
      );
    }
  }

  try {
    const sample = (
      opts.sampleHost ??
      (() =>
        readHostSample({
          procRoot: config.health.procRoot,
          cgroupRoot: config.health.cgroupRoot,
          cgroupPath: config.health.cgroupPath,
          diskPaths: config.resources.diskPaths,
          now,
        }))
    )();
    const alerts = assess(sample, [], config.health).alerts;
    const failing = alerts.filter(
      (a) => a.severity === "critical" && a.rule !== "tasks-unreadable",
    );
    const tasks = `tasks ${sample.tasks.current ?? "?"} (${SCOPE_LABELS[sample.tasks.scope]} pids.current) / ${sample.tasks.max ?? "?"} (${pidLimitLabel(sample.tasks)}), PID 1 ${sample.pid1.comm ?? "?"}, ${sample.processes.zombies} zombie(s)`;
    checks.push(
      check(
        "host.health",
        failing.length > 0 ? "fail" : alerts.length > 0 ? "warn" : "pass",
        tasks,
        [...alerts.map((a) => a.message), ...sample.errors],
      ),
    );
  } catch (err) {
    checks.push(check("host.health", "warn", `host health unreadable: ${message(err)}`));
  }
  checks.push(cgroupCheck(config.health));
  checks.push(quotaOfficialCheck(config));
  checks.push(state.note);

  const configured = new Set(config.projects.map((p) => p.codebaseId));
  const choices = [...(workflowNames ?? [])].join(", ");
  const suggestedProjects = (codebases ?? [])
    .filter((c) => !configured.has(c.id))
    .map((c) => {
      const repo = githubRepo(c.repository_url, config.github.webUrl);
      return {
        codebaseId: c.id,
        name: c.name,
        ...(repo ? { repo } : {}),
        workflow: `<choose one of: ${choices}>`,
      };
    });

  return redactValue({
    generatedAt: new Date(now()).toISOString(),
    status: worst(checks.map((c) => c.status)),
    readOnly: config.access.readOnly,
    archon: inventory,
    github: {
      apiUrl: githubApi,
      readToken: secrets.githubReadToken ? "set" : "not set",
      writeToken: secrets.githubWriteToken ? "set" : "not set",
    },
    checks,
    suggestedProjects,
  });
}

export function exitCodeFor(report: ValidateReport): number {
  return report.status === "fail" ? 1 : 0;
}

export function formatHuman(report: ValidateReport): string {
  const lines = [
    `Archon Mission Control validate: ${report.status.toUpperCase()} (${report.generatedAt})`,
    `Read-only: ${report.readOnly ? "yes" : "no"}; GitHub read token ${report.github.readToken}, write token ${report.github.writeToken}`,
    "",
  ];
  for (const c of report.checks) {
    lines.push(`[${c.status.toUpperCase()}] ${c.id}: ${c.summary}`);
    for (const d of c.details) lines.push(`       ${d}`);
  }
  const a = report.archon;
  if (a.codebases.length > 0 || Object.keys(a.workflows).length > 0) {
    lines.push("", `Archon ${a.version ?? "(version unknown)"} at ${a.url}`);
    lines.push(
      `  codebases: ${a.codebases.map((c) => `${c.name} (${c.id})`).join(", ") || "none"}`,
    );
    for (const [source, names] of Object.entries(a.workflows))
      lines.push(`  workflows (${source}): ${names.join(", ")}`);
    if (a.providers.length > 0)
      lines.push(
        `  providers: ${a.providers.map((p) => (p.builtIn === false ? `${p.id} (extension)` : p.id)).join(", ")}`,
      );
    if (a.runCounts)
      lines.push(
        `  runs: ${Object.entries(a.runCounts)
          .map(([k, v]) => `${k} ${v}`)
          .join(", ")}`,
      );
    if (a.openAttention !== null) lines.push(`  open attention items: ${a.openAttention}`);
  }
  if (report.suggestedProjects.length > 0) {
    lines.push(
      "",
      "Archon codebases not configured yet (add to `projects` after choosing a workflow):",
    );
    lines.push(JSON.stringify(report.suggestedProjects, null, 2));
  }
  return `${lines.join("\n")}\n`;
}
