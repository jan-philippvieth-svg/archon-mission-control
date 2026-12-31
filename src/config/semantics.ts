import type { Secrets } from "./load.ts";
import type { Config } from "./schema.ts";

export interface ConfigIssues {
  /** The configuration cannot work as written; the server refuses to start. */
  errors: string[];
  /** The configuration works but probably not as intended. */
  warnings: string[];
}

const PLACEHOLDER_HASH = "0".repeat(64);

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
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
