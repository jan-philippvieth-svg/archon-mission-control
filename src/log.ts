type Level = "debug" | "info" | "warn" | "error";

const TOKEN_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bamc_(?:ct|cs|ac|at|rt)_[A-Za-z0-9._-]{16,}/g,
];

const registeredSecrets = new Set<string>();

/** Every configured credential is registered once at start-up so no log or audit line can carry it. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 4) registeredSecrets.add(value);
}

export function redact(text: string): string {
  let out = text;
  for (const secret of registeredSecrets) out = out.split(secret).join("[redacted]");
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, "[redacted]");
  return out;
}

export function redactValue<T>(value: T): T {
  return JSON.parse(redact(JSON.stringify(value ?? null))) as T;
}

let infoToStderr = false;

/** For `amc mcp`, whose stdout carries the protocol and must hold nothing else. */
export function logToStderr(): void {
  infoToStderr = true;
}

function write(level: Level, message: string, fields?: Record<string, unknown>): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, message, ...fields });
  const out =
    infoToStderr || level === "error" || level === "warn" ? process.stderr : process.stdout;
  out.write(`${redact(line)}\n`);
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => {
    if (process.env.AMC_DEBUG === "1") write("debug", m, f);
  },
  info: (m: string, f?: Record<string, unknown>) => write("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => write("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => write("error", m, f),
};
