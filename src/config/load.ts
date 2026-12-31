import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { type Config, configSchema } from "./schema.ts";
import { configIssues } from "./semantics.ts";

/** Credentials are read from the environment or from `<NAME>_FILE`; they never enter config or state. */
export interface Secrets {
  archonAuthValue?: string;
  githubReadToken?: string;
  githubWriteToken?: string;
  sessionSecret?: string;
}

export class ConfigError extends Error {}

const SECRET_ENV = {
  archonAuthValue: "AMC_ARCHON_AUTH_VALUE",
  githubReadToken: "AMC_GITHUB_READ_TOKEN",
  githubWriteToken: "AMC_GITHUB_WRITE_TOKEN",
  sessionSecret: "AMC_SESSION_SECRET",
} as const satisfies Record<keyof Secrets, string>;

export function readSecret(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").trim() || undefined;
  return env[name] || undefined;
}

export function loadSecrets(env: NodeJS.ProcessEnv = process.env): Secrets {
  const secrets: Secrets = {};
  for (const [key, name] of Object.entries(SECRET_ENV) as Array<[keyof Secrets, string]>) {
    const value = readSecret(env, name);
    if (value) secrets[key] = value;
  }
  return secrets;
}

const VOLATILE_ROOTS = ["/tmp", "/var/tmp", "/dev/shm", "/run/shm"];

function canonical(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  while (!existsSync(current) && dirname(current) !== current) {
    tail.unshift(current.slice(dirname(current).length + 1));
    current = dirname(current);
  }
  return [realpathSync(current), ...tail].join(sep);
}

/** State must survive restarts and container recreation, so volatile directories are refused. */
export function assertPersistentDataDir(dataDir: string): void {
  const path = canonical(dataDir);
  const roots = [...VOLATILE_ROOTS, tmpdir()].map((root) =>
    existsSync(root) ? realpathSync(root) : root,
  );
  for (const root of roots) {
    if (path === root || path.startsWith(root + sep)) {
      throw new ConfigError(
        `dataDir ${path} is inside ${root}, which does not survive restarts or container recreation; choose a persistent directory`,
      );
    }
  }
}

const ENV_OVERRIDES: Array<[string, (raw: Record<string, unknown>, v: string) => void]> = [
  ["AMC_DATA_DIR", (raw, v) => (raw.dataDir = v)],
  ["AMC_HOST", (raw, v) => (section(raw, "server").host = v)],
  ["AMC_PORT", (raw, v) => (section(raw, "server").port = Number(v))],
  ["AMC_ARCHON_URL", (raw, v) => (section(raw, "archon").baseUrl = v)],
  ["AMC_GITHUB_API_URL", (raw, v) => (section(raw, "github").apiUrl = v)],
  ["AMC_GITHUB_WEB_URL", (raw, v) => (section(raw, "github").webUrl = v)],
  ["AMC_DEMO", (raw, v) => (section(raw, "server").demoBanner = v === "1")],
];

function section(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const current = raw[key];
  if (current && typeof current === "object") return current as Record<string, unknown>;
  const created: Record<string, unknown> = {};
  raw[key] = created;
  return created;
}

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = {}): Config {
  const merged: Record<string, unknown> =
    raw && typeof raw === "object" ? structuredClone(raw as Record<string, unknown>) : {};
  for (const [name, apply] of ENV_OVERRIDES) {
    const value = env[name];
    if (value !== undefined && value !== "") apply(merged, value);
  }
  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new ConfigError(`invalid configuration: ${detail}`);
  }
  const config = parsed.data;
  const { errors } = configIssues(config);
  if (errors.length > 0) throw new ConfigError(`invalid configuration: ${errors.join("; ")}`);
  assertPersistentDataDir(config.dataDir);
  if (config.auth.mode === "local" && !isLoopback(config.server.host)) {
    throw new ConfigError(
      `auth.mode "local" has no login, so server.host must be a loopback address (got ${config.server.host}); use "token" or "proxy" auth to listen elsewhere`,
    );
  }
  if (config.auth.mode === "token" && config.auth.users.length === 0) {
    throw new ConfigError('auth.mode "token" needs at least one entry in auth.users');
  }
  return config;
}

export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const path = env.AMC_CONFIG ?? "mission-control.config.json";
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  return parseConfig(raw, env);
}
