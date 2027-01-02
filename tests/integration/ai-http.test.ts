import { afterEach, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { getConnection } from "../../src/ai/connections.ts";
import { CONTRACTS } from "../../src/ai/contract.ts";
import { sha256Hex } from "../../src/web/auth.ts";
import { createServer } from "../../src/web/server.ts";
import { connect, envelopeOf, errorOf, tokenOf } from "../fixtures/ai.ts";
import { harness } from "../fixtures/harness.ts";

const TOKENS = {
  operator: "synthetic-ai-operator-login",
  bizOperator: "synthetic-ai-business-operator-login",
  developer: "synthetic-ai-developer-login",
  viewer: "synthetic-ai-viewer-login",
};

const tokenAuth = {
  mode: "token",
  users: [
    {
      name: "ops",
      role: "operator",
      tokenSha256: sha256Hex(TOKENS.operator),
      realms: ["private", "business"],
    },
    {
      name: "biz-ops",
      role: "operator",
      tokenSha256: sha256Hex(TOKENS.bizOperator),
      realms: ["business"],
    },
    {
      name: "dev",
      role: "developer",
      tokenSha256: sha256Hex(TOKENS.developer),
      realms: ["private", "business"],
    },
    {
      name: "watcher",
      role: "viewer",
      tokenSha256: sha256Hex(TOKENS.viewer),
      realms: ["private", "business"],
    },
  ],
};

const PUBLIC = "http://127.0.0.1:4310";

function setup(config: Record<string, unknown> = {}) {
  const h = harness({ config });
  const web = createServer(h.app, { remoteAddress: () => "127.0.0.1" });
  return { h, web };
}

type Web = ReturnType<typeof setup>["web"];

const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});

function serve(web: Web): URL {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: web.fetch });
  servers.push(server);
  return new URL(`http://127.0.0.1:${server.port}/mcp`);
}

class Browser {
  cookie = "";
  constructor(private readonly web: Web) {}
  get(path: string) {
    return this.web.request(`${PUBLIC}${path}`, {
      headers: this.cookie ? { cookie: this.cookie } : {},
    });
  }
  post(path: string, fields: Record<string, string | string[]>) {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) body.append(k, x);
    return this.web.request(`${PUBLIC}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      body: body.toString(),
    });
  }
  async csrf(path = "/ai"): Promise<string> {
    const html = await (await this.get(path)).text();
    const m = html.match(/name="csrf" value="([^"]+)"/);
    if (!m?.[1]) throw new Error(`no CSRF token on ${path}`);
    return m[1];
  }
  async login(token: string) {
    const res = await this.post("/login", { token });
    expect(res.status).toBe(303);
    this.cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    return this;
  }
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function client(url: URL, token: string, mode: "legacy" | { pin: "2026-07-28" }) {
  const c = new Client(
    { name: "synthetic-client", version: "0.0.1" },
    { versionNegotiation: { mode } },
  );
  await c.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers: bearer(token) } }),
  );
  return c;
}

const rpcResponse = z.object({
  result: z.looseObject({
    serverInfo: z.object({ name: z.string() }).optional(),
    instructions: z.string().optional(),
    tools: z.array(z.object({ name: z.string() })).optional(),
    structuredContent: z.unknown().optional(),
    isError: z.boolean().optional(),
  }),
});

async function rpc(url: URL, token: string, method: string, params: unknown, id = 1) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      ...bearer(token),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await res.text();
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? (text
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? "null")
    : text;
  return { status: res.status, body: rpcResponse.parse(JSON.parse(json)) };
}

describe("MCP over Streamable HTTP", () => {
  test("conformance: initialize, tools/list and tools/call in both protocol eras and raw JSON-RPC", async () => {
    const { h, web } = setup();
    await h.app.orchestrator.tick();
    const token = tokenOf(connect(h).secret);
    const url = serve(web);
    for (const mode of ["legacy", { pin: "2026-07-28" }] as const) {
      const c = await client(url, token, mode);
      expect(c.getServerVersion()?.name).toBe("archon-mission-control");
      const { tools } = await c.listTools();
      expect(tools).toHaveLength(14);
      for (const t of tools) {
        expect(t.annotations?.readOnlyHint, t.name).toBe(true);
        expect(t.annotations?.destructiveHint, t.name).toBe(false);
        expect(t.outputSchema?.type).toBe("object");
      }
      const r = await c.callTool({ name: "list_projects", arguments: {} });
      expect(r.isError).toBeFalsy();
      expect(envelopeOf(CONTRACTS.list_projects, r.structuredContent).data.projects).toHaveLength(
        3,
      );
      await c.close();
    }
    const init = await rpc(url, token, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "raw", version: "1" },
    });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo?.name).toBe("archon-mission-control");
    expect(init.body.result.instructions).toContain("untrusted-text");
    const list = await rpc(url, token, "tools/list", {}, 2);
    expect(list.body.result.tools?.map((t) => t.name)).toContain("get_host_health");
    const call = await rpc(
      url,
      token,
      "tools/call",
      { name: "get_autonomy_status", arguments: {} },
      3,
    );
    expect(
      envelopeOf(CONTRACTS.get_autonomy_status, call.body.result.structuredContent).data.mode,
    ).toBe("disabled");
    const bad = await rpc(url, token, "tools/call", { name: "merge_pr", arguments: {} }, 4);
    expect(bad.body.result.isError).toBe(true);
    expect(errorOf(bad.body.result.structuredContent).code).toBe("not_found");
  });

  test("authentication is required, and refusals are audited without the token", async () => {
    const { h, web } = setup();
    const token = tokenOf(connect(h).secret);
    const revoked = connect(h);
    const stdio = tokenOf(connect(h, { transport: "stdio" }).secret);
    const expiring = connect(h, { expiresInDays: 1 });
    h.app.db
      .query("UPDATE ai_connections SET revoked_at = 'x', revoked_by = 'ops' WHERE id = ?")
      .run(revoked.connection.id);
    h.app.db
      .query("UPDATE ai_connections SET expires_at = ? WHERE id = ?")
      .run(new Date(h.now() - 1).toISOString(), expiring.connection.id);
    const attempts: Array<[string, RequestInit]> = [
      ["/mcp", { method: "POST" }],
      ["/mcp", { method: "POST", headers: bearer(`amc_ct_${"Z".repeat(43)}`) }],
      ["/mcp", { method: "POST", headers: bearer(tokenOf(revoked.secret)) }],
      ["/mcp", { method: "POST", headers: bearer(tokenOf(expiring.secret)) }],
      ["/mcp", { method: "POST", headers: bearer(stdio) }],
      [`/api/read/v1/tools/list_projects?access_token=${token}`, {}],
      ["/api/read/v1", {}],
    ];
    for (const [path, init] of attempts) {
      const res = await web.request(`${PUBLIC}${path}`, init);
      expect(res.status, path).toBe(401);
      expect(res.headers.get("www-authenticate"), path).toContain(
        'Bearer realm="archon-mission-control"',
      );
      expect((await res.json()).error.code).toBe("unauthenticated");
    }
    const refusals = h.app.db
      .query<{ detail: string }, []>("SELECT detail FROM audit_log WHERE action = 'ai.auth'")
      .all();
    expect(refusals).toHaveLength(attempts.length);
    const all = JSON.stringify(refusals);
    for (const secret of [token, stdio, tokenOf(revoked.secret)]) expect(all).not.toContain(secret);
    expect(all).toContain("revoked");
    expect(all).toContain("expired");
    expect(all).toContain("wrong-transport");
    expect(all).toContain("token in the query string");
  });

  test("revocation takes effect on the very next call", async () => {
    const { h, web } = setup();
    const { connection, secret } = connect(h);
    const url = serve(web);
    const c = await client(url, tokenOf(secret), "legacy");
    expect((await c.callTool({ name: "list_projects", arguments: {} })).isError).toBeFalsy();
    const b = new Browser(web);
    const csrf = await b.csrf(`/ai/connections/${connection.id}`);
    const res = await b.post("/actions/ai/revoke", { id: connection.id, confirm: "true", csrf });
    expect(res.status).toBe(303);
    expect(getConnection(h.app.db, connection.id)?.revokedAt).not.toBeNull();
    await expect(c.callTool({ name: "list_projects", arguments: {} })).rejects.toThrow();
    await c.close().catch(() => {});
  });

  test("host, origin and proxy guard: loopback only unless exposure is external", async () => {
    const { h, web } = setup();
    const token = tokenOf(connect(h).secret);
    const get = (url: string, headers: Record<string, string> = {}) =>
      web.request(url, { headers: { ...bearer(token), ...headers } });
    expect((await get(`${PUBLIC}/api/read/v1`)).status).toBe(200);
    expect((await get("http://localhost:4310/api/read/v1")).status).toBe(200);
    expect((await get("http://mission-control.example.com/api/read/v1")).status).toBe(403);
    expect((await get("http://mission-control.example.com/mcp")).status).toBe(403);
    expect(
      (await get(`${PUBLIC}/api/read/v1`, { origin: "https://evil.example.com" })).status,
    ).toBe(403);
    expect((await get(`${PUBLIC}/api/read/v1`, { origin: PUBLIC })).status).toBe(200);
    expect((await get(`${PUBLIC}/api/read/v1`, { "x-forwarded-for": "192.0.2.1" })).status).toBe(
      403,
    );
    expect((await get(`${PUBLIC}/api/read/v1`, { forwarded: "for=192.0.2.1" })).status).toBe(403);

    const ext = setup({
      auth: tokenAuth,
      ai: { http: { exposure: "external", publicUrl: "https://mission-control.example.com" } },
    });
    const extToken = tokenOf(connect(ext.h).secret);
    const extGet = (url: string, headers: Record<string, string> = {}) =>
      ext.web.request(url, { headers: { ...bearer(extToken), ...headers } });
    expect(
      (
        await extGet("https://mission-control.example.com/api/read/v1", {
          "x-forwarded-for": "192.0.2.1",
        })
      ).status,
    ).toBe(200);
    expect((await extGet("https://other.example.com/api/read/v1")).status).toBe(403);
    expect(
      (await ext.web.request("https://mission-control.example.com/mcp", { method: "POST" })).status,
    ).toBe(401);
  });

  test("rate limit: one call over the limit is refused with Retry-After", async () => {
    const { h, web } = setup({ ai: { rateLimitPerMinute: 3 } });
    const token = tokenOf(connect(h).secret);
    const call = () =>
      web.request(`${PUBLIC}/api/read/v1/tools/list_projects`, { headers: bearer(token) });
    for (let i = 0; i < 3; i++) expect((await call()).status).toBe(200);
    const limited = await call();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await limited.json()).error.code).toBe("rate_limited");
    h.advance(60_000);
    expect((await call()).status).toBe(200);
  });

  test("read API: same envelope as MCP, GET only, every call audited with who, tool, project and size", async () => {
    const { h, web } = setup();
    await h.app.orchestrator.tick();
    const { connection, secret } = connect(h);
    const token = tokenOf(secret);
    const index = await (
      await web.request(`${PUBLIC}/api/read/v1`, { headers: bearer(token) })
    ).json();
    expect(index.apiVersion).toBe("1");
    expect(index.tools).toHaveLength(14);
    expect(
      (
        await web.request(`${PUBLIC}/api/read/v1/tools/list_projects`, { headers: bearer(token) })
      ).headers.get("cache-control"),
    ).toBe("no-store");
    const viaApi = await (
      await web.request(`${PUBLIC}/api/read/v1/tools/get_project_status?project=cb-demo-api`, {
        headers: bearer(token),
      })
    ).json();
    const viaMcp = await rpc(serve(web), token, "tools/call", {
      name: "get_project_status",
      arguments: { project: "cb-demo-api" },
    });
    expect(viaMcp.body.result.structuredContent).toEqual(viaApi);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      for (const path of ["/api/read/v1", "/api/read/v1/tools/list_projects"]) {
        const res = await web.request(`${PUBLIC}${path}`, { method, headers: bearer(token) });
        expect(res.status, `${method} ${path}`).toBe(405);
      }
    }
    const missing = await web.request(`${PUBLIC}/api/read/v1/tools/get_project_status`, {
      headers: bearer(token),
    });
    expect(missing.status).toBe(400);
    const row = h.app.db
      .query<
        { actor: string; actor_kind: string; target: string; outcome: string; detail: string },
        []
      >(
        "SELECT * FROM audit_log WHERE action = 'ai.tool.get_project_status' AND outcome = 'ok' ORDER BY id LIMIT 1",
      )
      .get();
    expect(row).toMatchObject({
      actor: `ai:${connection.id}`,
      actor_kind: "ai-connection",
      target: "cb-demo-api",
      outcome: "ok",
    });
    const detail = JSON.parse(row?.detail ?? "{}");
    expect(detail).toMatchObject({
      connection: connection.id,
      via: "read-api",
      clientType: "generic",
    });
    expect(detail.resultBytes).toBeGreaterThan(100);
  });
});

describe("OAuth for remote clients", () => {
  const REDIRECT = "https://client.example.com/callback";
  const VERIFIER = "synthetic-code-verifier-0123456789abcdefghijklmnop";
  const CHALLENGE = new Bun.CryptoHasher("sha256").update(VERIFIER).digest("base64url");

  function oauthSetup() {
    const s = setup({ auth: tokenAuth, ai: { http: { publicUrl: PUBLIC } } });
    const created = connect(s.h, {
      clientType: "chatgpt",
      auth: "oauth",
      redirectUris: [REDIRECT],
    });
    if (created.secret.kind !== "oauth") throw new Error("expected OAuth client");
    return { ...s, ...created.secret, connection: created.connection };
  }

  const authorizeQuery = (clientId: string, extra: Record<string, string> = {}) =>
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      state: "synthetic-state",
      resource: `${PUBLIC}/mcp`,
      ...extra,
    }).toString();

  test("metadata, consent, code exchange, refresh and immediate revocation", async () => {
    const { h, web, clientId, clientSecret, connection } = oauthSetup();
    const prm = await (
      await web.request(`${PUBLIC}/.well-known/oauth-protected-resource/mcp`)
    ).json();
    expect(prm).toEqual({
      resource: `${PUBLIC}/mcp`,
      authorization_servers: [PUBLIC],
      bearer_methods_supported: ["header"],
      scopes_supported: ["read"],
    });
    const asm = await (
      await web.request(`${PUBLIC}/.well-known/oauth-authorization-server`)
    ).json();
    expect(asm.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asm.token_endpoint).toBe(`${PUBLIC}/oauth/token`);
    const unauth = await web.request(`${PUBLIC}/mcp`, { method: "POST" });
    expect(unauth.headers.get("www-authenticate")).toContain(
      `resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`,
    );

    const anonymous = await web.request(`${PUBLIC}/oauth/authorize?${authorizeQuery(clientId)}`);
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("location")).toStartWith("/login?next=%2Foauth%2Fauthorize");
    const viewer = await new Browser(web).login(TOKENS.viewer);
    expect((await viewer.get(`/oauth/authorize?${authorizeQuery(clientId)}`)).status).toBe(403);
    const biz = await new Browser(web).login(TOKENS.bizOperator);
    expect((await biz.get(`/oauth/authorize?${authorizeQuery(clientId)}`)).status).toBe(400);

    const ops = await new Browser(web).login(TOKENS.operator);
    for (const bad of [
      { code_challenge_method: "plain" } as Record<string, string>,
      { redirect_uri: "https://attacker.example.com/callback" },
      { client_id: "amc-conn-unknown" },
      { resource: "https://other.example.com/mcp" },
    ]) {
      const res = await ops.get(`/oauth/authorize?${authorizeQuery(clientId, bad)}`);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
    const consent = await ops.get(`/oauth/authorize?${authorizeQuery(clientId)}`);
    expect(consent.status).toBe(200);
    expect(consent.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://client.example.com",
    );
    const csrf = (await consent.text()).match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
    const fields = Object.fromEntries(new URLSearchParams(authorizeQuery(clientId)));
    const denied = await ops.post("/oauth/authorize", { ...fields, csrf, decision: "deny" });
    expect(new URL(denied.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "access_denied",
    );
    const approved = await ops.post("/oauth/authorize", { ...fields, csrf, decision: "approve" });
    expect(approved.status).toBe(303);
    const redirect = new URL(approved.headers.get("location") ?? "");
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
    expect(redirect.searchParams.get("state")).toBe("synthetic-state");
    expect(redirect.searchParams.get("iss")).toBe(PUBLIC);
    const code = redirect.searchParams.get("code") ?? "";
    expect(code).toStartWith("amc_ac_");

    const changes = () =>
      h.app.db.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;
    const audits = () =>
      h.app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log").get()?.n ?? 0;
    const [changesBefore, auditsBefore] = [changes(), audits()];
    const token = (form: Record<string, string>, headers: Record<string, string> = {}) =>
      web.request(`${PUBLIC}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(form).toString(),
      });
    const exchange = {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      client_id: clientId,
      client_secret: clientSecret,
      resource: `${PUBLIC}/mcp`,
    };
    const refusals: Array<[Record<string, string>, number, string]> = [
      [{ ...exchange, code_verifier: `${VERIFIER}x` }, 400, "invalid_grant"],
      [{ ...exchange, client_secret: "amc_cs_wrong" }, 401, "invalid_client"],
      [{ ...exchange, resource: "https://other.example.com/mcp" }, 400, "invalid_target"],
      [{ ...exchange, redirect_uri: "https://client.example.com/other" }, 400, "invalid_grant"],
    ];
    for (const [form, status, error] of refusals) {
      const res = await token(form);
      expect(res.status, error).toBe(status);
      expect((await res.json()).error).toBe(error);
    }
    const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    const { client_id: _, client_secret: __, ...withoutClient } = exchange;
    const granted = await token(withoutClient, { authorization: basic });
    expect(granted.status).toBe(200);
    const tokens = await granted.json();
    expect(tokens).toMatchObject({ token_type: "Bearer", scope: "read", expires_in: 3600 });
    const reused = await token(exchange);
    expect((await reused.json()).error).toBe("invalid_grant");
    expect(changes() - changesBefore).toBe(audits() - auditsBefore);

    const read = (access: string) =>
      web.request(`${PUBLIC}/api/read/v1/tools/list_projects`, { headers: bearer(access) });
    expect((await read(tokens.access_token)).status).toBe(200);
    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      client_secret: clientSecret,
    });
    expect(refreshed.status).toBe(200);
    const again = await refreshed.json();
    expect((await read(again.access_token)).status).toBe(200);

    const csrfRevoke = await ops.csrf(`/ai/connections/${connection.id}`);
    await ops.post("/actions/ai/revoke", { id: connection.id, confirm: "true", csrf: csrfRevoke });
    expect((await read(again.access_token)).status).toBe(401);
    const dead = await token({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      client_secret: clientSecret,
    });
    expect((await dead.json()).error).toBe("invalid_grant");
    h.advance(61_000);
  });

  test("OAuth connections need a publicUrl and a redirect URI; without a publicUrl there is no OAuth surface", async () => {
    const { h, web } = setup();
    expect(() => connect(h, { auth: "oauth", redirectUris: [REDIRECT] })).toThrow(
      /ai.http.publicUrl/,
    );
    expect((await web.request(`${PUBLIC}/.well-known/oauth-authorization-server`)).status).toBe(
      404,
    );
    expect((await web.request(`${PUBLIC}/oauth/token`, { method: "POST" })).status).not.toBe(200);
    const o = setup({ ai: { http: { publicUrl: PUBLIC } } });
    expect(() => connect(o.h, { auth: "oauth" })).toThrow(/redirect URI/);
    expect(() =>
      connect(o.h, { auth: "oauth", redirectUris: ["http://client.example.com/cb"] }),
    ).toThrow(/https/);
    expect(() => connect(o.h, { clientType: "chatgpt", auth: "token" })).toThrow(/ChatGPT/);
    expect(() => connect(o.h, { clientType: "claude-desktop" })).toThrow(/stdio/);
    expect(() =>
      connect(o.h, { transport: "stdio", auth: "oauth", redirectUris: [REDIRECT] }),
    ).toThrow(/stdio connections use a token/);
    expect(() => connect(o.h, { expiresInDays: 91 })).toThrow(/at most 90 days/);
    expect(() => connect(o.h, { scopes: [] })).toThrow(/at least one project/);
  });

  test("OAuth instructions say the vendor cloud needs external exposure while it is loopback", async () => {
    const { h, web } = setup({ ai: { http: { publicUrl: PUBLIC } } });
    const page = async (clientType: string) => {
      const { connection } = connect(h, { clientType, auth: "oauth", redirectUris: [REDIRECT] });
      return (await web.request(`${PUBLIC}/ai/connections/${connection.id}`)).text();
    };
    expect(await page("chatgpt")).toContain("ChatGPT connects from OpenAI&#39;s cloud");
    expect(await page("claude-remote")).toContain("Claude connects from Anthropic&#39;s cloud");
    expect(await page("generic")).toContain("OAuth sign-in is served only on the public URL");
  });
});

describe("AI integrations view", () => {
  test("creating a connection needs an operator and CSRF; the secret appears once, in the body only", async () => {
    const { h, web } = setup({ auth: tokenAuth });
    const viewer = await new Browser(web).login(TOKENS.viewer);
    const viewerCsrf = await viewer.csrf("/");
    const form = {
      name: "synthetic desktop",
      clientType: "claude-desktop",
      transport: "stdio",
      auth: "token",
      scopes: ["cb-demo-api", "cb-demo-docs"],
      expiresInDays: "30",
    };
    expect((await viewer.post("/ai/connections", { ...form, csrf: viewerCsrf })).status).toBe(403);
    expect((await viewer.get("/ai")).status).toBe(403);
    expect((await (await new Browser(web).login(TOKENS.developer)).get("/ai")).status).toBe(403);

    const ops = await new Browser(web).login(TOKENS.operator);
    expect((await ops.post("/ai/connections", { ...form, csrf: "wrong" })).status).toBe(403);
    expect(h.app.db.query("SELECT COUNT(*) AS n FROM ai_connections").get()).toEqual({ n: 0 });
    const failed = await ops.post("/ai/connections", {
      ...form,
      expiresInDays: "999",
      csrf: await ops.csrf(),
    });
    expect(failed.status).toBe(400);
    const retry = await failed.text();
    expect(retry).toContain('value="synthetic desktop"');
    expect(retry).toContain('<option value="claude-desktop" selected="">');
    expect(retry).toContain('<option value="stdio" selected="">');
    expect(retry).toContain('value="cb-demo-docs" checked=""');
    const res = await ops.post("/ai/connections", { ...form, csrf: await ops.csrf() });
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    const secret = html.match(/amc_ct_[A-Za-z0-9_-]{43}/)?.[0] ?? "";
    expect(secret).not.toBe("");
    expect(html).toContain("claude_desktop_config.json");
    const dump = JSON.stringify([
      h.app.db.query("SELECT * FROM ai_connections").all(),
      h.app.db.query("SELECT * FROM audit_log").all(),
    ]);
    expect(dump).not.toContain(secret);
    const created = h.app.db
      .query<{ actor: string; target: string }, []>(
        "SELECT actor, target FROM audit_log WHERE action = 'ai.connection.create'",
      )
      .get();
    expect(created?.actor).toBe("ops");
    const page = await (await ops.get("/ai")).text();
    expect(page).toContain("synthetic desktop");
    const id = created?.target ?? "";
    expect(await (await ops.get(`/ai/connections/${id}`)).text()).toContain("mcpServers");
    expect(html).not.toContain(" -e AMC_MCP_TOKEN=amc_");
  });

  test("the exposure table names the internal hosts and no unserved public endpoint", async () => {
    const { web } = setup({
      auth: tokenAuth,
      ai: {
        http: {
          exposure: "internal",
          internalHosts: ["mission-control:4310"],
          publicUrl: "https://mission-control.example.com",
        },
      },
    });
    const ops = await new Browser(web).login(TOKENS.operator);
    const page = await (await ops.get("/ai")).text();
    expect(page).toContain("also answers mission-control:4310 at /mcp and /api/read/v1");
    expect(page).toContain("http://127.0.0.1:4310/mcp");
    expect(page).not.toContain("https://mission-control.example.com/mcp");
  });

  test("a realm-limited operator cannot scope, see, test or revoke connections beyond their realms", async () => {
    const { h, web } = setup({ auth: tokenAuth });
    const privateConn = connect(h, { scopes: ["cb-demo-api"] }).connection;
    const biz = await new Browser(web).login(TOKENS.bizOperator);
    const csrf = await biz.csrf();
    const refused = await biz.post("/ai/connections", {
      name: "x",
      clientType: "generic",
      transport: "http",
      auth: "token",
      scopes: ["cb-demo-api"],
      expiresInDays: "5",
      csrf,
    });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("unknown project cb-demo-api");
    const page = await (await biz.get("/ai")).text();
    expect(page).not.toContain(privateConn.id);
    expect(page).toContain("1 connection(s) include projects in realms you cannot see");
    expect((await biz.get(`/ai/connections/${privateConn.id}`)).status).toBe(404);
    for (const path of ["/actions/ai/revoke", "/actions/ai/test"]) {
      const res = await biz.post(path, { id: privateConn.id, confirm: "true", csrf, back: "/ai" });
      expect(
        new URL(res.headers.get("location") ?? "", PUBLIC).searchParams.get("error"),
      ).toContain("unknown connection");
    }
    expect(getConnection(h.app.db, privateConn.id)?.revokedAt).toBeNull();
  });

  test("test connection calls the read API and reports refusal once revoked", async () => {
    const { h, web } = setup({ auth: tokenAuth });
    const { connection, secret } = connect(h, { scopes: ["cb-demo-web"] });
    const ops = await new Browser(web).login(TOKENS.operator);
    const csrf = await ops.csrf();
    const flash = (res: Response, kind: string) =>
      new URL(res.headers.get("location") ?? "", PUBLIC).searchParams.get(kind) ?? "";
    const ok = await ops.post("/actions/ai/test", { id: connection.id, csrf, back: "/ai" });
    expect(flash(ok, "ok")).toContain("test passed");
    expect(flash(ok, "ok")).toContain("1 project(s)");
    // Only the client's own successful calls count as its last call.
    const lastCall = async () =>
      (await (await ops.get("/ai")).text()).match(/<td><span class="muted">never<\/span><\/td>/);
    expect(await lastCall()).not.toBeNull();
    const refused = await web.request(`${PUBLIC}/api/read/v1/tools/get_project_status`, {
      headers: bearer(tokenOf(secret)),
    });
    expect(refused.status).toBe(400);
    expect(await lastCall()).not.toBeNull();
    const own = await web.request(`${PUBLIC}/api/read/v1/tools/list_projects`, {
      headers: bearer(tokenOf(secret)),
    });
    expect(own.status).toBe(200);
    expect(await lastCall()).toBeNull();
    await ops.post("/actions/ai/revoke", { id: connection.id, confirm: "true", csrf, back: "/ai" });
    const after = await ops.post("/actions/ai/test", { id: connection.id, csrf, back: "/ai" });
    expect(flash(after, "error")).toContain("unauthenticated");
    const calls = h.app.db
      .query<{ action: string; actor: string }, []>(
        "SELECT action, actor FROM audit_log WHERE action LIKE 'ai.%' ORDER BY id",
      )
      .all();
    expect(calls.filter((c) => c.action === "ai.connection.test").map((c) => c.actor)).toEqual([
      "ops",
      "ops",
    ]);
    expect(
      calls.some((c) => c.action === "ai.tool.list_projects" && c.actor === `ai:${connection.id}`),
    ).toBe(true);
    const view = await (await ops.get("/ai")).text();
    expect(view).toContain("ai.tool.list_projects");
    expect(view).toContain("dashboard-test");
    expect(view).not.toContain(`ai:${connection.id}`);
    const link = `<a href="/ai/connections/${encodeURIComponent(connection.id)}">${connection.name}</a>`;
    expect(view).toContain(link);
    expect(view).toContain(`<td>${link}</td><td><code>ai.tool.list_projects</code>`);
    expect(view).not.toContain(`<td>${connection.id}</td>`);
    const revoked = await (await ops.get(`/ai/connections/${connection.id}`)).text();
    expect(revoked).not.toContain("Test connection");
    expect(revoked).toContain("this connection is revoked");
  });
});
