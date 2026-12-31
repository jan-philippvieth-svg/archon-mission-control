// OAuth 2.1 for remote MCP clients that cannot send a static bearer (ChatGPT) or prefer OAuth.
// Clients are predefined: one connection is one client, created by an operator. Codes and
// tokens are signed rather than stored, so the token endpoint writes nothing but its audit row.
// No dynamic client registration and no client ID metadata documents: both would let strangers
// register or make this server fetch URLs they choose.
import type { Config } from "../config/schema.ts";
import type { Db } from "../store/db.ts";
import {
  type Connection,
  clientSecretMatches,
  connectionIdOfClient,
  connectionState,
  getConnection,
  signToken,
  verifyToken,
} from "./connections.ts";

export const CODE_TTL_MS = 60_000;
export const ACCESS_TTL_MS = 3_600_000;
export const REFRESH_TTL_MS = 30 * 86_400_000;

export function issuer(config: Config): string | null {
  return config.ai.http.publicUrl ? config.ai.http.publicUrl.replace(/\/+$/, "") : null;
}

export function resourceUrl(base: string): string {
  return `${base}/mcp`;
}

export function protectedResourceMetadataUrl(base: string): string {
  return `${base}/.well-known/oauth-protected-resource/mcp`;
}

export function protectedResourceMetadata(base: string) {
  return {
    resource: resourceUrl(base),
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    scopes_supported: ["read"],
  };
}

export function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    scopes_supported: ["read"],
  };
}

export interface AuthorizeRequest {
  connection: Connection;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string | null;
}

export type Params = Record<string, string | undefined>;

/**
 * Client and redirect URI are checked before anything else; while either is unverified, an
 * error is shown to the operator and never sent to the redirect URI.
 */
export function parseAuthorizeRequest(
  db: Db,
  config: Config,
  p: Params,
  now: number,
): { ok: true; request: AuthorizeRequest } | { ok: false; message: string } {
  const base = issuer(config);
  if (!base) return { ok: false, message: "OAuth is not enabled (ai.http.publicUrl is not set)" };
  const id = connectionIdOfClient(p.client_id ?? "");
  const conn = id ? getConnection(db, id) : null;
  if (conn?.auth !== "oauth") return { ok: false, message: "unknown client_id" };
  if (!p.redirect_uri || !conn.redirectUris.includes(p.redirect_uri))
    return { ok: false, message: "redirect_uri is not registered for this connection" };
  const state = connectionState(conn, config, now);
  if (state !== "active") return { ok: false, message: `this connection is ${state}` };
  if (p.response_type !== "code") return { ok: false, message: "response_type must be code" };
  if (p.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge ?? ""))
    return { ok: false, message: "PKCE with code_challenge_method S256 is required" };
  if (p.resource && p.resource !== resourceUrl(base))
    return { ok: false, message: `resource must be ${resourceUrl(base)}` };
  if (p.scope?.split(" ").some((s) => s !== "read"))
    return { ok: false, message: "the only scope is read" };
  return {
    ok: true,
    request: {
      connection: conn,
      clientId: p.client_id as string,
      redirectUri: p.redirect_uri,
      codeChallenge: p.code_challenge as string,
      state: p.state ?? null,
      resource: p.resource ?? null,
    },
  };
}

export function authorizeRedirect(
  db: Db,
  config: Config,
  req: AuthorizeRequest,
  approved: boolean,
  now: number,
): string {
  const url = new URL(req.redirectUri);
  if (approved) {
    const code = signToken(db, {
      k: "ac",
      c: req.connection.id,
      exp: now + CODE_TTL_MS,
      r: req.redirectUri,
      ch: req.codeChallenge,
      ...(req.resource ? { res: req.resource } : {}),
      n: crypto.randomUUID(),
    });
    url.searchParams.set("code", code);
  } else {
    url.searchParams.set("error", "access_denied");
  }
  if (req.state !== null) url.searchParams.set("state", req.state);
  url.searchParams.set("iss", issuer(config) as string);
  return url.toString();
}

export interface TokenResponse {
  status: number;
  body: Record<string, unknown>;
  connectionId: string | null;
  grant: string;
}

function s256(verifier: string): string {
  return new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
}

function clientCredentials(
  form: Params,
  authorization: string | undefined,
): { id: string; secret: string } | null {
  if (authorization?.startsWith("Basic ")) {
    const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
    const at = decoded.indexOf(":");
    if (at < 0) return null;
    try {
      return {
        id: decodeURIComponent(decoded.slice(0, at)),
        secret: decodeURIComponent(decoded.slice(at + 1)),
      };
    } catch {
      return null;
    }
  }
  return form.client_id && form.client_secret
    ? { id: form.client_id, secret: form.client_secret }
    : null;
}

/** Remembers authorization-code nonces until the codes expire, so each code works once. */
export class UsedCodes {
  private readonly seen = new Map<string, number>();

  claim(nonce: string, expiresAt: number, now: number): boolean {
    for (const [n, exp] of this.seen) if (exp <= now) this.seen.delete(n);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, expiresAt);
    return true;
  }
}

/** The token endpoint (RFC 6749 §3.2) for the authorization_code and refresh_token grants. */
export function tokenGrant(
  db: Db,
  config: Config,
  form: Params,
  authorization: string | undefined,
  used: UsedCodes,
  now: number,
): TokenResponse {
  const grant = form.grant_type ?? "";
  const fail = (
    status: number,
    error: string,
    description: string,
    connectionId: string | null = null,
  ) => ({
    status,
    body: { error, error_description: description },
    connectionId,
    grant,
  });
  const base = issuer(config);
  if (!base) return fail(400, "invalid_request", "OAuth is not enabled");
  const creds = clientCredentials(form, authorization);
  const id = creds ? connectionIdOfClient(creds.id) : null;
  const conn = id ? getConnection(db, id) : null;
  if (!creds || !conn || conn.auth !== "oauth" || !clientSecretMatches(db, conn.id, creds.secret))
    return fail(401, "invalid_client", "unknown client or wrong client secret");
  if (connectionState(conn, config, now) !== "active")
    return fail(
      400,
      "invalid_grant",
      "the connection is revoked, expired or out of scope",
      conn.id,
    );
  if (form.resource && form.resource !== resourceUrl(base))
    return fail(400, "invalid_target", `resource must be ${resourceUrl(base)}`, conn.id);

  if (grant === "authorization_code") {
    const code = verifyToken(db, form.code ?? "", "ac", now);
    if (!code || code.c !== conn.id || !code.n)
      return fail(400, "invalid_grant", "unknown or expired code", conn.id);
    if (form.redirect_uri !== code.r)
      return fail(
        400,
        "invalid_grant",
        "redirect_uri does not match the authorization request",
        conn.id,
      );
    if (!form.code_verifier || s256(form.code_verifier) !== code.ch)
      return fail(400, "invalid_grant", "code_verifier does not match the code challenge", conn.id);
    if (code.res && form.resource && form.resource !== code.res)
      return fail(
        400,
        "invalid_target",
        "resource differs from the authorization request",
        conn.id,
      );
    if (!used.claim(code.n, code.exp, now))
      return fail(400, "invalid_grant", "the code was already used", conn.id);
  } else if (grant === "refresh_token") {
    const refresh = verifyToken(db, form.refresh_token ?? "", "rt", now);
    if (!refresh || refresh.c !== conn.id)
      return fail(400, "invalid_grant", "unknown or expired refresh token", conn.id);
  } else {
    return fail(400, "unsupported_grant_type", "use authorization_code or refresh_token", conn.id);
  }

  const connectionEnd = Date.parse(conn.expiresAt);
  const accessExp = Math.min(now + ACCESS_TTL_MS, connectionEnd);
  return {
    status: 200,
    body: {
      access_token: signToken(db, { k: "at", c: conn.id, exp: accessExp }),
      token_type: "Bearer",
      expires_in: Math.max(1, Math.floor((accessExp - now) / 1000)),
      refresh_token: signToken(db, {
        k: "rt",
        c: conn.id,
        exp: Math.min(now + REFRESH_TTL_MS, connectionEnd),
      }),
      scope: "read",
    },
    connectionId: conn.id,
    grant,
  };
}
