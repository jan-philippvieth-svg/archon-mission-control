// `amc expose-check`: preflight before AI endpoints go public over HTTPS (docs/https-exposure.md).
// Offline checks read the configuration, the environment the overlay uses and the database
// read-only; route checks run against an in-memory instance; `--url` adds GET-only live probes.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { connectionState, listConnections } from "../ai/connections.ts";
import { FAILED_AUTH_PER_MINUTE, MAX_MCP_BODY_BYTES } from "../ai/http.ts";
import { issuer } from "../ai/oauth.ts";
import { READ_TOOLS } from "../ai/tools.ts";
import { createApp } from "../app.ts";
import type { Config } from "../config/schema.ts";
import { LOOPBACK_HOSTNAMES } from "../config/semantics.ts";
import { DB_FILE, openMemoryDatabase } from "../store/db.ts";
import { requestIsHttps, sessionCookieOptions } from "../web/auth.ts";
import { createServer } from "../web/server.ts";
import { type Check, type CheckStatus, guardedFetch } from "./validate.ts";

/** What deploy/https/Caddyfile forwards without an extra layer; each route checks its own credentials. */
export const HTTPS_PUBLIC_PATHS = [
  "/mcp",
  "/oauth/token",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
] as const;

/** What deploy/https/Caddyfile forwards behind Basic auth, for the OAuth consent sign-in. */
export const HTTPS_CONSENT_PATHS = [
  "/oauth/authorize",
  "/login",
  "/logout",
  "/static/app.css",
  "/static/client.js",
] as const;

/** Exposed paths that answer without credentials by design: metadata, the sign-in form, assets. */
const OPEN_BY_DESIGN = new Set([
  "GET /.well-known/oauth-protected-resource",
  "GET /.well-known/oauth-protected-resource/mcp",
  "GET /.well-known/oauth-authorization-server",
  "GET /login",
  "GET /static/app.css",
  "GET /static/client.js",
]);

/** Must answer 404 at the public address: the dashboard, its APIs, the read API and the health probe. */
const PRIVATE_SAMPLE = [
  "/",
  "/ai",
  "/operator",
  "/queue",
  "/api/queue",
  "/api/read/v1",
  "/healthz",
];

/** Caddy reaches Mission Control from inside its network namespace (compose.https.yaml). */
const OVERLAY_PEER = "127.0.0.1";
const MAX_RATE_PER_MINUTE = 120;

export interface ExposeOptions {
  config: Config;
  env: NodeJS.ProcessEnv;
  /** Public base URL to probe live, e.g. https://mission-control.example.com. */
  url?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface ExposeReport {
  generatedAt: string;
  status: CheckStatus;
  checks: Check[];
}

const check = (
  id: string,
  status: CheckStatus,
  summary: string,
  details: string[] = [],
): Check => ({
  id,
  status,
  summary,
  details,
});

function worst(statuses: CheckStatus[]): CheckStatus {
  if (statuses.includes("fail")) return "fail";
  return statuses.includes("warn") ? "warn" : "pass";
}

function publicHost(config: Config): string | null {
  try {
    return config.ai.http.publicUrl ? new URL(config.ai.http.publicUrl).hostname : null;
  } catch {
    return null;
  }
}

function configCheck(config: Config): Check {
  const { exposure, internalHosts } = config.ai.http;
  const problems = [
    ...(exposure === "external"
      ? []
      : [`ai.http.exposure is "${exposure}"; set "external" in a reviewed change`]),
    ...(exposure === "internal"
      ? [
          `internal exposure serves bearer tokens to ${internalHosts.join(", ")} only; it needs no public address (docs/ai-openwebui.md)`,
        ]
      : []),
    ...(config.auth.mode === "token"
      ? []
      : [`auth.mode is "${config.auth.mode}"; public consent needs "token" with a named operator`]),
  ];
  return problems.length
    ? check("expose.config", "fail", "the configuration does not allow public exposure", problems)
    : check("expose.config", "pass", "external exposure with token sign-in");
}

function tlsCheck(config: Config, env: NodeJS.ProcessEnv): Check {
  const url = config.ai.http.publicUrl;
  const host = publicHost(config);
  if (!url || !host) return check("expose.tls", "fail", "ai.http.publicUrl is not set");
  if (!url.startsWith("https:"))
    return check("expose.tls", "fail", `ai.http.publicUrl ${url} is not https`);
  if (LOOPBACK_HOSTNAMES.has(host))
    return check("expose.tls", "fail", `ai.http.publicUrl points at loopback (${host})`);
  const overlay = env.AMC_HTTPS_OVERLAY === "on";
  const envHost = env.AMC_PUBLIC_HOST?.trim();
  if (envHost && envHost !== host)
    return check(
      "expose.tls",
      "fail",
      `AMC_PUBLIC_HOST ${envHost} differs from ai.http.publicUrl's host ${host}`,
    );
  if (overlay && !envHost)
    return check("expose.tls", "fail", "AMC_HTTPS_OVERLAY is on but AMC_PUBLIC_HOST is empty");
  const details = [`public URL ${url}`];
  if (/^[\d.]+$|:/.test(host))
    return check(
      "expose.tls",
      "warn",
      "an IP address gets no publicly trusted certificate; use a DNS name",
      details,
    );
  if (!overlay)
    return check(
      "expose.tls",
      "warn",
      "AMC_HTTPS_OVERLAY is off: your own reverse proxy must terminate TLS and follow docs/https-exposure.md",
      details,
    );
  return check(
    "expose.tls",
    "pass",
    `Caddy terminates TLS for ${host} with an automatic certificate`,
    details,
  );
}

function cookieCheck(config: Config, env: NodeJS.ProcessEnv): Check {
  const host = publicHost(config) ?? "localhost";
  const viaOverlay = sessionCookieOptions(
    config,
    requestIsHttps(config, `http://${host}/login`, OVERLAY_PEER, "https"),
  );
  if (viaOverlay.prefix === "host")
    return check(
      "expose.cookie",
      "pass",
      "the session cookie is __Host-amc_session; Secure; HttpOnly; SameSite=Strict",
    );
  if (viaOverlay.secure)
    return check(
      "expose.cookie",
      "warn",
      env.AMC_HTTPS_OVERLAY === "on"
        ? `the session cookie is Secure, but without the __Host- prefix: server.trustedProxies does not include ${OVERLAY_PEER} (the overlay's Caddy)`
        : "the session cookie is Secure; it gets the __Host- prefix only when your proxy's address is in server.trustedProxies and the proxy sends X-Forwarded-Proto: https",
    );
  return check(
    "expose.cookie",
    "fail",
    "the session cookie would not be Secure: set an https ai.http.publicUrl and server.trustedProxies",
  );
}

/** Every exposed path, asked without credentials as Caddy would forward it, must refuse. */
async function routesCheck(config: Config): Promise<Check> {
  const app = createApp({ config, secrets: {}, db: openMemoryDatabase(), reader: true });
  try {
    const web = createServer(app, { remoteAddress: () => OVERLAY_PEER });
    const host = publicHost(config) ?? "localhost";
    const open: string[] = [];
    const details: string[] = [];
    for (const path of [...HTTPS_PUBLIC_PATHS, ...HTTPS_CONSENT_PATHS]) {
      for (const method of ["GET", "POST"]) {
        const res = await web.request(`http://${host}${path}`, {
          method,
          redirect: "manual",
          headers: {
            "x-forwarded-proto": "https",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: method === "POST" ? "" : undefined,
        });
        const label = `${method} ${path}`;
        if (OPEN_BY_DESIGN.has(label)) continue;
        details.push(`${label} → ${res.status}`);
        if (res.ok) open.push(label);
      }
    }
    return open.length
      ? check(
          "expose.routes",
          "fail",
          `exposed routes answer without credentials: ${open.join(", ")}`,
          details,
        )
      : check(
          "expose.routes",
          "pass",
          "every exposed route refuses a request without credentials",
          details,
        );
  } finally {
    app.db.close();
  }
}

function scopesCheck(config: Config, now: number): Check {
  const tools = READ_TOOLS.filter((t) => t.annotations.readOnlyHint).length;
  const details = [
    `${tools} of ${READ_TOOLS.length} tools are read-only; OAuth grants only the "read" scope`,
  ];
  const path = join(config.dataDir, DB_FILE);
  if (!existsSync(path))
    return check(
      "expose.scopes",
      "warn",
      `no database at ${path} yet; no connection to expose`,
      details,
    );
  const db = new Database(path, { readonly: true });
  try {
    const remote = listConnections(db).filter(
      (c) => c.transport === "http" && connectionState(c, config, now) === "active",
    );
    for (const c of remote)
      details.push(
        `${c.id} ${c.name} (${c.clientType}, ${c.auth}): ${c.scopes.join(", ")}; expires ${c.expiresAt}`,
      );
    return remote.length
      ? check(
          "expose.scopes",
          "pass",
          `${remote.length} active HTTP connection(s), each limited to its projects`,
          details,
        )
      : check("expose.scopes", "warn", "no active HTTP connection yet", details);
  } finally {
    db.close();
  }
}

function rateLimitsCheck(config: Config, env: NodeJS.ProcessEnv): Check {
  const perMinute = config.ai.rateLimitPerMinute;
  const overlay = env.AMC_HTTPS_OVERLAY === "on";
  const bodyKb = MAX_MCP_BODY_BYTES / 1024;
  const details = [
    `tool calls: ${perMinute} per connection and minute (ai.rateLimitPerMinute)`,
    `token endpoint: ${perMinute} requests per client and minute`,
    overlay
      ? `failed bearer sign-ins: ${FAILED_AUTH_PER_MINUTE} per minute per peer; behind the overlay every request comes from ${OVERLAY_PEER}, so this is one shared limit`
      : `failed bearer sign-ins: ${FAILED_AUTH_PER_MINUTE} per minute per peer`,
    overlay
      ? `request bodies: at most ${bodyKb} KB at Caddy and at /mcp`
      : `request bodies: at most ${bodyKb} KB at /mcp; set a body limit at your proxy`,
  ];
  return perMinute > MAX_RATE_PER_MINUTE
    ? check(
        "expose.rate-limits",
        "warn",
        `ai.rateLimitPerMinute ${perMinute} is above ${MAX_RATE_PER_MINUTE}`,
        details,
      )
    : check("expose.rate-limits", "pass", "every exposed route is rate limited", details);
}

function dashboardCheck(env: NodeJS.ProcessEnv): Check {
  const address = env.AMC_PUBLISH_ADDRESS?.trim() || "127.0.0.1";
  const loopback = address.startsWith("127.") || address === "localhost" || address === "::1";
  return loopback
    ? check("expose.dashboard", "pass", `the dashboard port is published on ${address} only`)
    : check(
        "expose.dashboard",
        "fail",
        `AMC_PUBLISH_ADDRESS ${address} publishes the dashboard beyond this host; keep it on 127.0.0.1`,
      );
}

async function liveCheck(config: Config, url: string, inner: typeof fetch): Promise<Check> {
  const fetchGet = guardedFetch(inner);
  let base: URL;
  try {
    base = new URL(url);
  } catch {
    return check("expose.live", "fail", `--url ${url} is not a URL`);
  }
  if (base.protocol !== "https:") return check("expose.live", "fail", `--url ${url} is not https`);
  if (base.hostname !== publicHost(config))
    return check(
      "expose.live",
      "fail",
      `--url host ${base.hostname} is not ai.http.publicUrl's host`,
    );
  const problems: string[] = [];
  const details: string[] = [];
  const get = async (path: string) => {
    const res = await fetchGet(new URL(path, base), { redirect: "manual" });
    details.push(`GET ${path} → ${res.status}`);
    return res;
  };
  try {
    const mcp = await get("/mcp");
    if (mcp.status !== 401 || !mcp.headers.get("www-authenticate")?.startsWith("Bearer"))
      problems.push(`/mcp answered ${mcp.status} instead of 401 with a Bearer challenge`);
    if (!mcp.headers.get("strict-transport-security"))
      problems.push("no Strict-Transport-Security header");
    const meta = await get("/.well-known/oauth-authorization-server");
    const metaIssuer = meta.ok ? ((await meta.json()) as { issuer?: unknown }).issuer : null;
    if (metaIssuer !== issuer(config))
      problems.push(`OAuth metadata issuer is ${String(metaIssuer)}, not ${issuer(config)}`);
    for (const path of ["/login", "/oauth/authorize"]) {
      const res = await get(path);
      if (res.status !== 401 || !res.headers.get("www-authenticate")?.startsWith("Basic"))
        problems.push(`${path} answered ${res.status} without the Basic auth layer`);
    }
    for (const path of PRIVATE_SAMPLE) {
      const res = await get(path);
      if (res.status !== 404)
        problems.push(`${path} answered ${res.status}; it must not be reachable`);
    }
  } catch (err) {
    return check(
      "expose.live",
      "fail",
      `${base.origin} is unreachable: ${(err as Error).message}`,
      details,
    );
  }
  return problems.length
    ? check("expose.live", "fail", problems.join("; "), details)
    : check(
        "expose.live",
        "pass",
        `${base.origin}: valid certificate, HSTS, only MCP and OAuth reachable`,
        details,
      );
}

export async function runExposeCheck(opts: ExposeOptions): Promise<ExposeReport> {
  const { config, env } = opts;
  const now = (opts.now ?? Date.now)();
  const run = async (id: string, f: () => Check | Promise<Check>): Promise<Check> => {
    try {
      return await f();
    } catch (err) {
      return check(id, "fail", `check could not run: ${(err as Error).message}`);
    }
  };
  const checks = [
    await run("expose.config", () => configCheck(config)),
    await run("expose.tls", () => tlsCheck(config, env)),
    await run("expose.cookie", () => cookieCheck(config, env)),
    await run("expose.routes", () => routesCheck(config)),
    await run("expose.scopes", () => scopesCheck(config, now)),
    await run("expose.rate-limits", () => rateLimitsCheck(config, env)),
    await run("expose.dashboard", () => dashboardCheck(env)),
  ];
  const url = opts.url;
  if (url) checks.push(await run("expose.live", () => liveCheck(config, url, opts.fetch ?? fetch)));
  return {
    generatedAt: new Date(now).toISOString(),
    status: worst(checks.map((c) => c.status)),
    checks,
  };
}

export function formatExposeHuman(report: ExposeReport): string {
  const lines = [
    `Archon Mission Control expose-check: ${report.status.toUpperCase()} (${report.generatedAt})`,
    "",
  ];
  for (const c of report.checks) {
    lines.push(`[${c.status.toUpperCase()}] ${c.id}: ${c.summary}`);
    for (const d of c.details) lines.push(`       ${d}`);
  }
  return `${lines.join("\n")}\n`;
}
