// HTTP routes for assistants: MCP over Streamable HTTP, the read API and the OAuth endpoints
// that need no dashboard session. They are mounted before the dashboard's sign-in, behind a
// guard that answers only loopback hosts unless the configuration exposes them deliberately.
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { Context, Env, Hono } from "hono";
import type { App } from "../app.ts";
import type { Config } from "../config/schema.ts";
import { LOOPBACK_HOSTNAMES } from "../config/semantics.ts";
import { log } from "../log.ts";
import { audit } from "../store/audit.ts";
import { actorOf, authenticateBearer, type Connection, getConnection } from "./connections.ts";
import { type ERROR_CODES, type ErrorCode, READ_API_VERSION } from "./contract.ts";
import { mcpServer, toolDescriptor } from "./mcp.ts";
import {
  authorizationServerMetadata,
  issuer,
  protectedResourceMetadata,
  protectedResourceMetadataUrl,
  tokenGrant,
  UsedCodes,
} from "./oauth.ts";
import { RateLimiter } from "./ratelimit.ts";
import type { ReadService } from "./service.ts";

const ANONYMOUS = { name: "anonymous", kind: "system" as const };
export const FAILED_AUTH_PER_MINUTE = 20;
export const MAX_MCP_BODY_BYTES = 65_536;

export const AI_PATHS = ["/mcp", "/api/read/v1", "/api/read/v1/*", "/oauth/*", "/.well-known/*"];

function errorBody(code: ErrorCode, message: string, now: number) {
  return {
    apiVersion: READ_API_VERSION,
    tool: null,
    generatedAt: new Date(now).toISOString(),
    error: { code, message },
  };
}

/** Which configured audience a request's host belongs to, or null when none is served. */
function audienceOf(config: Config, url: URL): "loopback" | "internal" | "public" | null {
  const { exposure, publicUrl, internalHosts } = config.ai.http;
  if (LOOPBACK_HOSTNAMES.has(url.hostname)) return "loopback";
  if (exposure === "internal" && internalHosts.includes(url.host)) return "internal";
  if (exposure === "external" && publicUrl && url.hostname === new URL(publicUrl).hostname)
    return "public";
  return null;
}

/** Internal hosts serve bearer-token reads only; OAuth and its metadata stay on the public URL. */
const INTERNAL_PATHS = /^\/(mcp|api\/read\/v1)(\/|$)/;

/**
 * Loopback exposure answers only requests addressed to a loopback host and refuses proxied
 * ones; internal exposure also answers the read routes on each `ai.http.internalHosts` entry,
 * unproxied; external exposure also answers `ai.http.publicUrl`'s host. A browser Origin must
 * be this server's own or listed in `ai.http.allowedOrigins`. This defends against DNS
 * rebinding; it is not a network barrier, which the port's publish address and firewall provide.
 */
export function exposureRefusal(app: App, req: Request): string | null {
  const { exposure, publicUrl, allowedOrigins } = app.config.ai.http;
  const url = new URL(req.url);
  const audience = audienceOf(app.config, url);
  if (!audience) return `host ${url.host} is not served`;
  if (
    exposure !== "external" &&
    (req.headers.has("forwarded") || req.headers.has("x-forwarded-for"))
  )
    return `proxied requests are refused while ai.http.exposure is ${exposure}`;
  if (audience === "internal" && !INTERNAL_PATHS.test(url.pathname))
    return "internal hosts serve only /mcp and /api/read/v1";
  const origin = req.headers.get("origin");
  const own = [url.origin, ...(publicUrl ? [new URL(publicUrl).origin] : [])];
  if (origin && !own.includes(origin) && !allowedOrigins.includes(origin))
    return `origin ${origin} is not allowed`;
  return null;
}

export function mountAiRoutes<E extends Env>(
  web: Hono<E>,
  app: App,
  service: ReadService,
  remoteAddress: (c: Context<E>) => string | null,
): void {
  const { config, db } = app;
  const failedAuth = new RateLimiter(FAILED_AUTH_PER_MINUTE);
  const tokenRequests = new RateLimiter(config.ai.rateLimitPerMinute);
  const usedCodes = new UsedCodes();
  const base = issuer(config);

  for (const path of AI_PATHS) {
    web.use(path, async (c, next) => {
      const refusal = exposureRefusal(app, c.req.raw);
      if (refusal) return c.json(errorBody("forbidden", refusal, app.clock()), 403);
      await next();
      c.res.headers.set("cache-control", "no-store");
    });
  }

  const challenge = base
    ? `Bearer realm="archon-mission-control", resource_metadata="${protectedResourceMetadataUrl(base)}"`
    : 'Bearer realm="archon-mission-control"';

  /** The connection behind the request's bearer token, or the response refusing it. */
  const authenticate = (c: Context<E>): Connection | Response => {
    const now = app.clock();
    const address = remoteAddress(c) ?? "unknown";
    const refuse = (reason: string) => {
      const wait = failedAuth.take(address, now);
      if (wait !== null)
        return c.json(errorBody("rate_limited", "too many failed sign-ins", now), 429, {
          "retry-after": String(wait),
        });
      audit(db, ANONYMOUS, "ai.auth", null, "refused", { reason, path: c.req.path });
      return c.json(errorBody("unauthenticated", "a valid bearer token is required", now), 401, {
        "www-authenticate": challenge,
      });
    };
    const query = new URL(c.req.url).searchParams;
    if (query.has("access_token") || query.has("token")) return refuse("token in the query string");
    const header = c.req.header("authorization") ?? "";
    if (!/^Bearer \S+$/i.test(header)) return refuse("no bearer token");
    const result = authenticateBearer(db, config, header.slice(7), "http", now);
    if (!result.ok) return refuse(result.reason);
    if (result.connection.auth !== "token" && audienceOf(config, new URL(c.req.url)) === "internal")
      return refuse("OAuth connection on an internal host");
    return result.connection;
  };

  const mcp = createMcpHandler(
    (ctx) => {
      const id = ctx.authInfo?.clientId;
      if (!id) throw new Error("MCP request without a verified connection");
      return mcpServer(service, id, "mcp-http");
    },
    {
      maxRequestBodySize: MAX_MCP_BODY_BYTES,
      logger: {
        debug: (...a) => log.debug("mcp", { detail: a.map(String) }),
        warn: (...a) => log.warn("mcp", { detail: a.map(String) }),
      },
      onerror: (err) => log.debug("mcp request rejected", { error: err.message }),
    },
  );

  web.all("/mcp", async (c) => {
    const conn = authenticate(c);
    if (conn instanceof Response) return conn;
    return mcp.fetch(c.req.raw, {
      authInfo: { token: "[redacted]", clientId: conn.id, scopes: ["read"] },
    });
  });

  web.all("/api/read/v1", (c) => {
    if (c.req.method !== "GET")
      return c.json(
        errorBody("method_not_allowed", "the read API answers GET only", app.clock()),
        405,
      );
    const conn = authenticate(c);
    if (conn instanceof Response) return conn;
    return c.json({
      apiVersion: READ_API_VERSION,
      tools: service.tools.map(toolDescriptor),
    });
  });

  web.all("/api/read/v1/tools/:name", async (c) => {
    if (c.req.method !== "GET")
      return c.json(
        errorBody("method_not_allowed", "the read API answers GET only", app.clock()),
        405,
      );
    const conn = authenticate(c);
    if (conn instanceof Response) return conn;
    const out = await service.call(conn.id, c.req.param("name"), c.req.query(), "read-api");
    const retry = out.ok ? undefined : out.envelope.error.retryAfterSeconds;
    return c.json(out.envelope, out.status as (typeof ERROR_CODES)[ErrorCode] | 200, {
      ...(retry ? { "retry-after": String(retry) } : {}),
    });
  });

  if (!base) return;

  web.get("/.well-known/oauth-protected-resource", (c) => c.json(protectedResourceMetadata(base)));
  web.get("/.well-known/oauth-protected-resource/mcp", (c) =>
    c.json(protectedResourceMetadata(base)),
  );
  web.get("/.well-known/oauth-authorization-server", (c) =>
    c.json(authorizationServerMetadata(base)),
  );

  web.post("/oauth/token", async (c) => {
    const now = app.clock();
    const body = await c.req.parseBody();
    const form = Object.fromEntries(
      Object.entries(body).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
    const authorization = c.req.header("authorization");
    const limitKey = form.client_id ?? authorization ?? remoteAddress(c) ?? "unknown";
    const wait = tokenRequests.take(limitKey, now);
    if (wait !== null)
      return c.json({ error: "slow_down", error_description: "too many token requests" }, 429, {
        "retry-after": String(wait),
      });
    const r = tokenGrant(db, config, form, authorization, usedCodes, now);
    const conn = r.connectionId ? getConnection(db, r.connectionId) : null;
    audit(
      db,
      conn ? actorOf(conn) : ANONYMOUS,
      "ai.oauth.token",
      r.connectionId,
      r.status === 200 ? "ok" : "refused",
      {
        grant: r.grant.slice(0, 40),
        ...(r.status === 200 ? {} : { error: r.body.error }),
      },
    );
    return c.json(r.body, r.status as 200 | 400 | 401, {
      ...(r.status === 401 ? { "www-authenticate": 'Basic realm="archon-mission-control"' } : {}),
      pragma: "no-cache",
    });
  });
}
