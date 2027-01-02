// AI connections: who may read through the read API and MCP, over which transport, for which
// projects and until when. Only hashes of static credentials are stored; OAuth codes and
// tokens are signed with this instance's own key, so another instance's credentials never verify.
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Config } from "../config/schema.ts";
import { LOOPBACK_HOSTNAMES } from "../config/semantics.ts";
import { type Actor, audit } from "../store/audit.ts";
import { type Db, json } from "../store/db.ts";
import { sha256Hex, type User } from "../web/auth.ts";

export const CLIENT_TYPES = [
  "claude-desktop",
  "claude-code",
  "claude-remote",
  "chatgpt",
  "generic",
] as const;
export type ClientType = (typeof CLIENT_TYPES)[number];
// Migration 3's CHECK constraints on ai_connections list the same values.
export const TRANSPORTS = ["stdio", "http"] as const;
export type Transport = (typeof TRANSPORTS)[number];
export const AUTH_KINDS = ["token", "oauth"] as const;
export type AuthKind = (typeof AUTH_KINDS)[number];

export interface Connection {
  id: string;
  name: string;
  clientType: ClientType;
  transport: Transport;
  auth: AuthKind;
  scopes: string[];
  redirectUris: string[];
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
}

export type ConnectionState = "active" | "expired" | "revoked" | "out-of-scope" | "creator-removed";

export type ConnectionSecret =
  { kind: "token"; token: string } | { kind: "oauth"; clientId: string; clientSecret: string };

export class ConnectionError extends Error {}

interface Row {
  id: string;
  name: string;
  client_type: string;
  transport: string;
  auth: string;
  scopes: string;
  redirect_uris: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
}

function toConnection(r: Row): Connection {
  return {
    id: r.id,
    name: r.name,
    clientType: r.client_type as ClientType,
    transport: r.transport as Transport,
    auth: r.auth as AuthKind,
    scopes: json<string[]>(r.scopes, []),
    redirectUris: json<string[]>(r.redirect_uris, []),
    createdBy: r.created_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    revokedBy: r.revoked_by,
  };
}

const COLUMNS =
  "id, name, client_type, transport, auth, scopes, redirect_uris, created_by, created_at, expires_at, revoked_at, revoked_by";

export function listConnections(db: Db): Connection[] {
  return db
    .query<Row, []>(`SELECT ${COLUMNS} FROM ai_connections ORDER BY created_at DESC, id`)
    .all()
    .map(toConnection);
}

export function getConnection(db: Db, id: string): Connection | null {
  const row = db.query<Row, [string]>(`SELECT ${COLUMNS} FROM ai_connections WHERE id = ?`).get(id);
  return row ? toConnection(row) : null;
}

function randomPart(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

function redirectUri(value: string): boolean {
  try {
    const u = new URL(value);
    if (u.hash) return false;
    return (
      u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK_HOSTNAMES.has(u.hostname))
    );
  } catch {
    return false;
  }
}

export const newConnectionSchema = z.object({
  name: z.string().trim().min(1).max(80),
  clientType: z.enum(CLIENT_TYPES),
  transport: z.enum(TRANSPORTS),
  auth: z.enum(AUTH_KINDS),
  scopes: z.array(z.string().min(1)).min(1, "choose at least one project"),
  expiresInDays: z.coerce.number().int().min(1),
  redirectUris: z
    .array(z.string().refine(redirectUri, "redirect URIs must be https (or http on loopback)"))
    .max(5)
    .default([]),
});

/** Which transports and sign-in methods each client type officially supports. */
function combinationError(c: z.output<typeof newConnectionSchema>, config: Config): string | null {
  if (c.transport === "stdio" && c.auth !== "token") return "stdio connections use a token";
  if (c.clientType === "claude-desktop" && c.transport !== "stdio")
    return "Claude Desktop connects to local servers over stdio";
  if (c.clientType === "claude-remote" && c.transport !== "http")
    return "Claude remote connectors use Streamable HTTP";
  if (c.clientType === "chatgpt" && (c.transport !== "http" || c.auth !== "oauth"))
    return "ChatGPT connects over Streamable HTTP with OAuth";
  if (c.auth === "oauth") {
    if (!config.ai.http.publicUrl) return "OAuth needs ai.http.publicUrl in the configuration";
    if (c.redirectUris.length === 0) return "OAuth connections need the client's redirect URI";
  }
  if (c.expiresInDays > config.ai.maxConnectionDays)
    return `connections expire after at most ${config.ai.maxConnectionDays} days (ai.maxConnectionDays)`;
  return null;
}

/**
 * Resolves each `--scope` value to a codebase id: an exact codebase id, or a project name
 * compared case-insensitively. A value matching no project, or more than one, is refused.
 */
export function resolveScopes(
  values: string[],
  projects: { codebaseId: string; name: string }[],
): string[] {
  const ids = values.map((value) => {
    const matches = [
      ...new Set(
        projects
          .filter((p) => p.codebaseId === value || p.name.toLowerCase() === value.toLowerCase())
          .map((p) => p.codebaseId),
      ),
    ];
    if (matches.length === 0)
      throw new ConnectionError(
        `unknown project ${value}; pass a codebase id or project name you can see`,
      );
    if (matches.length > 1)
      throw new ConnectionError(
        `ambiguous project ${value}: matches ${matches.join(", ")}; pass the codebase id`,
      );
    return matches[0] as string;
  });
  return [...new Set(ids)];
}

/**
 * Creates a connection for projects the creating operator sees; the secret is returned once and
 * never stored.
 */
export function createConnection(
  db: Db,
  config: Config,
  raw: unknown,
  creator: { actor: Actor; visibleProjects: string[] },
  now: number,
): { connection: Connection; secret: ConnectionSecret } {
  const parsed = newConnectionSchema.safeParse(raw);
  if (!parsed.success)
    throw new ConnectionError(parsed.error.issues.map((i) => i.message).join("; "));
  const c = parsed.data;
  const combination = combinationError(c, config);
  if (combination) throw new ConnectionError(combination);
  const scopes = [...new Set(c.scopes)];
  const foreign = scopes.filter((s) => !creator.visibleProjects.includes(s));
  if (foreign.length) throw new ConnectionError(`unknown project ${foreign.join(", ")}`);

  const id = `conn-${Buffer.from(crypto.getRandomValues(new Uint8Array(6))).toString("hex")}`;
  const secret: ConnectionSecret =
    c.auth === "token"
      ? { kind: "token", token: `amc_ct_${randomPart()}` }
      : { kind: "oauth", clientId: clientIdOf(id), clientSecret: `amc_cs_${randomPart()}` };
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + c.expiresInDays * 86_400_000).toISOString();
  db.query(
    `INSERT INTO ai_connections (id, name, client_type, transport, auth, scopes, token_sha256, client_secret_sha256, redirect_uris, created_by, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    c.name,
    c.clientType,
    c.transport,
    c.auth,
    JSON.stringify(scopes),
    secret.kind === "token" ? sha256Hex(secret.token) : null,
    secret.kind === "oauth" ? sha256Hex(secret.clientSecret) : null,
    JSON.stringify(c.auth === "oauth" ? c.redirectUris : []),
    creator.actor.name,
    createdAt,
    expiresAt,
  );
  audit(
    db,
    creator.actor,
    "ai.connection.create",
    id,
    "ok",
    {
      name: c.name,
      clientType: c.clientType,
      transport: c.transport,
      auth: c.auth,
      scopes,
      expiresAt,
    },
    createdAt,
  );
  return { connection: getConnection(db, id) as Connection, secret };
}

export function revokeConnection(db: Db, id: string, actor: Actor, now: number): Connection {
  const at = new Date(now).toISOString();
  const changed = db
    .query(
      "UPDATE ai_connections SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL",
    )
    .run(at, actor.name, id).changes;
  if (changed !== 1) throw new ConnectionError(`connection ${id} is unknown or already revoked`);
  audit(db, actor, "ai.connection.revoke", id, "ok", {}, at);
  return getConnection(db, id) as Connection;
}

/**
 * Checked on every request, so revocation, expiry and configuration changes take effect at once.
 * In token auth mode the creator must still be an operator who sees every scoped project.
 */
export function connectionState(conn: Connection, config: Config, now: number): ConnectionState {
  if (conn.revokedAt) return "revoked";
  if (Date.parse(conn.expiresAt) <= now) return "expired";
  const configured = config.projects.filter((p) => conn.scopes.includes(p.codebaseId));
  if (configured.length === 0) return "out-of-scope";
  if (config.auth.mode === "token") {
    const creator = config.auth.users.find((u) => u.name === conn.createdBy);
    if (creator?.role !== "operator" || !configured.every((p) => creator.realms.includes(p.realm)))
      return "creator-removed";
  }
  return "active";
}

/** The principal a connection reads as: a viewer limited to its scoped projects. */
export function principalOf(conn: Connection): User {
  return { name: `ai:${conn.id}`, role: "viewer", realms: "all", projects: conn.scopes };
}

export function actorOf(conn: Connection): Actor {
  return { name: `ai:${conn.id}`, kind: "ai-connection" };
}

export function clientIdOf(connectionId: string): string {
  return `amc-${connectionId}`;
}

export function connectionIdOfClient(clientId: string): string | null {
  return clientId.startsWith("amc-conn-") ? clientId.slice(4) : null;
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function clientSecretMatches(db: Db, connectionId: string, secret: string): boolean {
  const row = db
    .query<{ h: string | null }, [string]>(
      "SELECT client_secret_sha256 AS h FROM ai_connections WHERE id = ?",
    )
    .get(connectionId);
  return Boolean(row?.h && sameText(row.h, sha256Hex(secret)));
}

// Signed credentials: `amc_<kind>_<base64url payload>.<base64url HMAC-SHA256>`.

export type SignedKind = "ac" | "at" | "rt";

export interface SignedPayload {
  v: 1;
  k: SignedKind;
  /** Connection id. */
  c: string;
  /** Expiry, epoch milliseconds. */
  exp: number;
  /** Authorization codes only: redirect URI, PKCE challenge, resource and single-use nonce. */
  r?: string;
  ch?: string;
  res?: string;
  n?: string;
}

function signingKey(db: Db): string {
  const row = db.query<{ key: string }, []>("SELECT key FROM ai_signing_key WHERE id = 1").get();
  if (!row) throw new Error("ai_signing_key row missing");
  return row.key;
}

function mac(key: string, text: string): string {
  return createHmac("sha256", key).update(text).digest("base64url");
}

export function signToken(db: Db, payload: Omit<SignedPayload, "v">): string {
  const body = Buffer.from(JSON.stringify({ v: 1, ...payload })).toString("base64url");
  const prefix = `amc_${payload.k}_`;
  return `${prefix}${body}.${mac(signingKey(db), `${prefix}${body}`)}`;
}

export function verifyToken(
  db: Db,
  token: string,
  kind: SignedKind,
  now: number,
): SignedPayload | null {
  const prefix = `amc_${kind}_`;
  if (!token.startsWith(prefix)) return null;
  const [body, sig, extra] = token.slice(prefix.length).split(".");
  if (!body || !sig || extra !== undefined) return null;
  if (!sameText(sig, mac(signingKey(db), `${prefix}${body}`))) return null;
  let payload: SignedPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SignedPayload;
  } catch {
    return null;
  }
  if (payload.v !== 1 || payload.k !== kind || typeof payload.c !== "string") return null;
  return typeof payload.exp === "number" && payload.exp > now ? payload : null;
}

export type BearerResult =
  | { ok: true; connection: Connection }
  | { ok: false; reason: "unknown" | "wrong-transport" | Exclude<ConnectionState, "active"> };

/** Resolves a presented credential to an active connection of the given transport. */
export function authenticateBearer(
  db: Db,
  config: Config,
  token: string,
  transport: Transport,
  now: number,
): BearerResult {
  let conn: Connection | null = null;
  if (token.startsWith("amc_ct_")) {
    const row = db
      .query<{ id: string }, [string]>("SELECT id FROM ai_connections WHERE token_sha256 = ?")
      .get(sha256Hex(token));
    conn = row ? getConnection(db, row.id) : null;
    if (conn && conn.auth !== "token") conn = null;
  } else if (token.startsWith("amc_at_")) {
    const payload = verifyToken(db, token, "at", now);
    conn = payload ? getConnection(db, payload.c) : null;
    if (conn && conn.auth !== "oauth") conn = null;
  }
  if (!conn) return { ok: false, reason: "unknown" };
  if (conn.transport !== transport) return { ok: false, reason: "wrong-transport" };
  const state = connectionState(conn, config, now);
  return state === "active" ? { ok: true, connection: conn } : { ok: false, reason: state };
}

/** Operators manage only connections whose every scoped project they see. */
export function manageableBy(
  model: { canSee(projectId: string): boolean },
  conn: Connection,
): boolean {
  return conn.scopes.every((s) => model.canSee(s));
}
