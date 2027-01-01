// Who is asking, and what they may see and do. Roles are ordered viewer < developer < operator;
// realms decide which projects a user sees, and every query is filtered on the server.
import { timingSafeEqual } from "node:crypto";
import type { Config, UserConfig } from "../config/schema.ts";
import type { Actor } from "../store/audit.ts";
import type { Db } from "../store/db.ts";

export const roles = ["viewer", "developer", "operator"] as const;
export type Role = (typeof roles)[number];

export interface User {
  name: string;
  role: Role;
  /** Realms the user may see; `all` in local mode, where the single user owns the instance. */
  realms: string[] | "all";
  /** Narrows the realm-visible projects further; AI connections carry their project scopes here. */
  projects?: string[];
}

export const SESSION_COOKIE = "amc_session";

export function atLeast(user: User, role: Role): boolean {
  return roles.indexOf(user.role) >= roles.indexOf(role);
}

/** Only operators act; callers check the role before turning a user into an actor. */
export function operatorActor(user: User): Actor {
  return { name: user.name, kind: "operator" };
}

/** Codebase ids of configured projects the user may see; `null` when the user sees every project. */
export function visibleProjectIds(user: User, config: Config): string[] | null {
  const { realms, projects } = user;
  if (realms === "all" && !projects) return null;
  return config.projects
    .filter((p) => realms === "all" || realms.includes(p.realm))
    .filter((p) => !projects || projects.includes(p.codebaseId))
    .map((p) => p.codebaseId);
}

export function sha256Hex(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

function fromConfig(u: UserConfig): User {
  return { name: u.name, role: u.role, realms: u.realms };
}

export const LOCAL_OPERATOR: User = { name: "local-operator", role: "operator", realms: "all" };

export interface Session {
  token: string;
  csrf: string;
  expiresAt: string;
}

/** Only the SHA-256 of the session token is stored, so a copy of the database cannot log anyone in. */
export function login(db: Db, config: Config, token: string, now: number): Session | null {
  const hash = sha256Hex(token);
  const user = config.auth.users.find((u) => sameHex(u.tokenSha256, hash));
  if (!user) return null;
  const session: Session = {
    token: randomToken(),
    csrf: randomToken(),
    expiresAt: new Date(now + config.auth.sessionHours * 3_600_000).toISOString(),
  };
  db.query("DELETE FROM sessions WHERE expires_at < ?").run(new Date(now).toISOString());
  db.query(
    "INSERT INTO sessions (token_sha256, user_name, csrf, expires_at) VALUES (?, ?, ?, ?)",
  ).run(sha256Hex(session.token), user.name, session.csrf, session.expiresAt);
  return session;
}

export function logout(db: Db, token: string): void {
  db.query("DELETE FROM sessions WHERE token_sha256 = ?").run(sha256Hex(token));
}

export interface UserSessions {
  user: string;
  sessions: number;
  nextExpiry: string;
}

/** Unexpired sessions per user, with the one that ends first. */
export function listSessions(db: Db, now: number): UserSessions[] {
  return db
    .query<UserSessions, [string]>(
      `SELECT user_name AS user, COUNT(*) AS sessions, MIN(expires_at) AS nextExpiry
       FROM sessions WHERE expires_at > ? GROUP BY user_name ORDER BY user_name`,
    )
    .all(new Date(now).toISOString());
}

/**
 * Ends every session, or every session of one user, at its next request. Rotating a sign-in token
 * does not do this on its own: a session is bound to the user's name, not to the token's hash.
 */
export function revokeSessions(db: Db, scope: { user?: string }): number {
  return scope.user === undefined
    ? db.query("DELETE FROM sessions").run().changes
    : db.query("DELETE FROM sessions WHERE user_name = ?").run(scope.user).changes;
}

export function sessionUser(
  db: Db,
  config: Config,
  token: string,
  now: number,
): { user: User; csrf: string } | null {
  const row = db
    .query<{ user_name: string; csrf: string; expires_at: string }, [string]>(
      "SELECT user_name, csrf, expires_at FROM sessions WHERE token_sha256 = ?",
    )
    .get(sha256Hex(token));
  if (!row || Date.parse(row.expires_at) <= now) return null;
  // A user removed from the configuration loses access with the next request.
  const user = config.auth.users.find((u) => u.name === row.user_name);
  return user ? { user: fromConfig(user), csrf: row.csrf } : null;
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
}

/** IPv4 CIDR match; an IPv4-mapped IPv6 address counts as its IPv4 address. */
export function inCidr(address: string, cidr: string): boolean {
  const ip = ipv4ToInt(address.replace(/^::ffff:/, ""));
  const [base, bitsText] = cidr.split("/");
  const net = ipv4ToInt(base ?? "");
  const bits = Number(bitsText ?? 32);
  if (ip === null || net === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) >>> 0 === (net & mask) >>> 0;
}

/** Identity from a trusted reverse proxy. Headers from any other address are ignored. */
export function proxyUser(
  config: Config,
  remoteAddress: string | null,
  header: (name: string) => string | undefined,
): User | null {
  const p = config.auth.proxy;
  if (!remoteAddress || !p.trustedCidrs.some((c) => inCidr(remoteAddress, c))) return null;
  const name = header(p.userHeader)?.trim();
  const role = header(p.roleHeader)?.trim() as Role | undefined;
  if (!name || !role || !roles.includes(role)) return null;
  const realms = (header(p.realmsHeader) ?? "")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  return { name, role, realms };
}

/**
 * Whether the browser reached us over HTTPS: directly, or through a peer listed in
 * `server.trustedProxies` that says so in `X-Forwarded-Proto`. Any other peer's header is ignored.
 */
export function requestIsHttps(
  config: Config,
  url: string,
  remoteAddress: string | null,
  forwardedProto: string | undefined,
): boolean {
  if (new URL(url).protocol === "https:") return true;
  if (!remoteAddress || !config.server.trustedProxies.some((c) => inCidr(remoteAddress, c)))
    return false;
  return forwardedProto?.split(",")[0]?.trim().toLowerCase() === "https";
}

export interface SessionCookieOptions {
  secure: boolean;
  /** `__Host-` binds the cookie to this exact origin; browsers accept it only over HTTPS. */
  prefix?: "host";
}

/** Secure whenever the request is HTTPS or the instance has an https public address. */
export function sessionCookieOptions(config: Config, https: boolean): SessionCookieOptions {
  const publicHttps = config.ai.http.publicUrl?.startsWith("https:") ?? false;
  return https ? { secure: true, prefix: "host" } : { secure: publicHttps };
}

/**
 * Local and proxy modes have no session row, so their CSRF token is an HMAC of the user name
 * under a per-process (or configured) key.
 */
export function derivedCsrf(key: string, userName: string): string {
  return new Bun.CryptoHasher("sha256", key).update(userName).digest("base64url");
}

export function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
