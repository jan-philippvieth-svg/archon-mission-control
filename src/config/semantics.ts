import { resolve } from "node:path";
import type { Secrets } from "./load.ts";
import type { Config } from "./schema.ts";

export interface ConfigIssues {
  /** The configuration cannot work as written; the server refuses to start. */
  errors: string[];
  /** The configuration works but probably not as intended. */
  warnings: string[];
}

const PLACEHOLDER_HASH = "0".repeat(64);

/** Host names as `URL.hostname` reports them; IPv6 keeps its brackets. */
export const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** Whether autonomous work could launch at all once an operator switches autonomy on. */
function autonomyPossible(config: Config): boolean {
  return !config.access.readOnly && config.autonomy.allowedModes.length > 0;
}

export const repoOwner = (repo: string): string => repo.split("/")[0] ?? "";

/** The GitHub owners of the configured repositories; their Actions minutes are what work spends. */
export function repoOwners(config: Config): string[] {
  return [...new Set(config.projects.flatMap((p) => (p.repo ? [repoOwner(p.repo)] : [])))];
}

/** Only an enforced owner with included minutes can hold work on its Actions minutes. */
export function actionsEnforced(config: Config, owner: string): boolean {
  return (
    config.quota.githubActions.enforce && config.ci.accounts[owner]?.includedMinutes !== undefined
  );
}

/**
 * What keeps Mission Control from holding autonomous work at every included limit; empty when
 * nothing does. Actions minutes matter only for owners of a configured repository.
 */
function includedUsageGaps(config: Config): string[] {
  const gaps: string[] = [];
  if (config.quota.windows.length === 0)
    gaps.push("quota.windows is empty, so no AI subscription window is measured");
  const owners = repoOwners(config);
  if (owners.length > 0 && !config.quota.githubActions.enforce)
    gaps.push("quota.githubActions.enforce is off, so GitHub Actions minutes are not checked");
  else
    for (const owner of owners)
      if (config.ci.accounts[owner]?.includedMinutes === undefined)
        gaps.push(`ci.accounts.${owner}.includedMinutes is not set`);
  return gaps;
}

/** The gaps that hold autonomous work until included usage is configured; empty when none do. */
export function unconfiguredHoldGaps(config: Config): string[] {
  return config.quota.holdUntilConfigured ? includedUsageGaps(config) : [];
}

/** Checks the schema cannot express. Secret-dependent warnings run only when `secrets` is given. */
export function configIssues(config: Config, secrets?: Secrets): ConfigIssues {
  const errors: string[] = [];
  const warnings: string[] = [];

  const seen = new Set<string>();
  config.projects.forEach((p, i) => {
    if (seen.has(p.codebaseId))
      errors.push(`projects.${i}.codebaseId: "${p.codebaseId}" is configured more than once`);
    seen.add(p.codebaseId);
  });
  if (!validTimezone(config.orchestrator.timezone))
    errors.push(
      `orchestrator.timezone: "${config.orchestrator.timezone}" is not an IANA time zone such as "Europe/Berlin" or "UTC"`,
    );
  config.orchestrator.operatingHours.forEach((w, i) => {
    if (w.start === w.end)
      errors.push(
        `orchestrator.operatingHours.${i}: start and end are both ${w.start}, so the window is empty`,
      );
  });
  const { competingWorkflows, mergeWorkflows } = config.orchestrator;
  config.projects.forEach((p, i) => {
    const list = competingWorkflows.includes(p.workflow)
      ? "competingWorkflows"
      : mergeWorkflows.includes(p.workflow)
        ? "mergeWorkflows"
        : null;
    if (list)
      errors.push(
        `projects.${i}.workflow: "${p.workflow}" is listed in orchestrator.${list}; Mission Control never launches a competing or merging workflow`,
      );
  });
  if (config.archon.auth === "header" && !config.archon.authHeader)
    errors.push('archon.authHeader: archon.auth "header" needs the header name Archon trusts');

  const projectRealms = new Set(config.projects.map((p) => p.realm));
  if (config.projects.length > 0) {
    config.auth.users.forEach((u, i) => {
      for (const realm of u.realms)
        if (!projectRealms.has(realm))
          warnings.push(`auth.users.${i}.realms: no project uses realm "${realm}"`);
    });
  }
  if (config.auth.mode === "token") {
    for (const realm of projectRealms) {
      const covered = config.auth.users.some(
        (u) => u.role === "operator" && u.realms.includes(realm),
      );
      if (!covered) warnings.push(`projects: no operator in auth.users covers realm "${realm}"`);
    }
    config.auth.users.forEach((u, i) => {
      if (u.tokenSha256 === PLACEHOLDER_HASH)
        warnings.push(
          `auth.users.${i}.tokenSha256: still the all-zero placeholder, so "${u.name}" cannot sign in`,
        );
    });
  }

  const ai = config.ai.http;
  const publicUrl = ai.publicUrl ? new URL(ai.publicUrl) : null;
  if (publicUrl && publicUrl.protocol === "http:" && !LOOPBACK_HOSTNAMES.has(publicUrl.hostname))
    errors.push(
      `ai.http.publicUrl: "${ai.publicUrl}" uses http on a non-loopback host; assistants outside this machine need https`,
    );
  if (ai.exposure === "internal") {
    if (ai.internalHosts.length === 0)
      errors.push('ai.http.exposure: "internal" needs at least one ai.http.internalHosts entry');
    else
      warnings.push(
        `ai.http.exposure: "internal" — /mcp and /api/read/v1 answer bearer tokens for ${ai.internalHosts.join(", ")}; keep that network private and firewalled`,
      );
  } else if (ai.internalHosts.length > 0)
    warnings.push(
      `ai.http.internalHosts: ignored while ai.http.exposure is "${ai.exposure}"; set "internal" to serve them`,
    );
  if (ai.exposure === "external") {
    if (publicUrl?.protocol !== "https:")
      errors.push('ai.http.exposure: "external" needs an https ai.http.publicUrl');
    if (config.auth.mode === "local")
      errors.push(
        'ai.http.exposure: "external" needs auth.mode "token" or "proxy"; local mode has no sign-in to protect the OAuth consent page',
      );
    warnings.push(
      `ai.http.exposure: "external" — AI endpoints answer requests for ${ai.publicUrl ?? "(no publicUrl)"}; keep the reverse proxy and TLS in front of them`,
    );
  }

  const { worktreesMount, worktreesPrefix } = config.archon;
  if (worktreesMount && (!worktreesPrefix || resolve(worktreesMount) !== resolve(worktreesPrefix)))
    warnings.push(
      `archon.worktreesMount: "${worktreesMount}" must equal archon.worktreesPrefix ("${worktreesPrefix ?? "not set"}"); Archon's worktrees are linked worktrees whose .git file names an absolute path, so git cannot read them under another path, recovery backups fail and Mission Control refuses to abandon`,
    );

  const gaps = includedUsageGaps(config);
  if (autonomyPossible(config) && gaps.length > 0)
    warnings.push(
      `quota: ${
        config.quota.holdUntilConfigured
          ? "autonomous launches hold until included usage is configured"
          : "nothing holds autonomous work back at the included limit"
      }: ${gaps.join("; ")}`,
    );

  if (secrets) {
    if (config.archon.auth !== "none" && !secrets.archonAuthValue)
      warnings.push(
        `archon.auth: "${config.archon.auth}" is configured but AMC_ARCHON_AUTH_VALUE is not set`,
      );
    const { enforceDraft, rewriteClosingKeywords, createIssues } = config.actions;
    if (
      !config.access.readOnly &&
      (enforceDraft || rewriteClosingKeywords || createIssues) &&
      !secrets.githubWriteToken
    )
      warnings.push(
        "actions: GitHub write actions are enabled but AMC_GITHUB_WRITE_TOKEN is not set",
      );
  }
  return { errors, warnings };
}
