# AI integrations

Ask ChatGPT, Claude or any other [Model Context Protocol](https://modelcontextprotocol.io) (MCP)
client what your Archon projects are doing, without copying anything by hand. Mission Control
serves one read-only interface, the [read API v1](ai-read-api.md), in three ways:

- **MCP over stdio** (`amc mcp`) for clients on the same machine, such as Claude Desktop and Claude
  Code;
- **MCP over Streamable HTTP** at `/mcp` on the existing port, for local HTTP clients, for
  clients on your internal network such as [Open WebUI with a local model](ai-openwebui.md) and,
  after a deliberate configuration change, for hosted clients;
- **plain HTTP** at `/api/read/v1` for scripts.

All three call the same fourteen tools, which only read. No tool or route starts, stops, changes,
merges or deploys anything, runs a command, or writes anything except its own audit entry. The
[security guide](ai-security.md) has the threat model and the rules for remote access.

## What the tools return

`list_projects`, `get_project_status`, `list_active_runs`, `get_run_progress`, `get_backlog`,
`get_pending_decisions`, `get_recent_reports`, `get_host_health`, `get_resource_usage`,
`get_ci_status`, `get_capacity` (quota windows, the strategy mode and why each queued item would
start, wait or should be downsized), `get_autonomy_status`, `get_recovery_log` (each recovery
action with the run's class, its backup and outcome) and `get_pr_hygiene` (which open pull
requests are integrated, superseded, duplicates, stack bases, waiting on checks or stale, with
evidence and commands for you to run). Each answer names its sources and when they were
fetched, says whether they are fresh, stale or unavailable, and marks text written by
repositories, runs, reports or users as `untrusted-text`. Billed cost and estimated cost are
separate fields; what is unknown reads `unavailable`. Details: [read API](ai-read-api.md).

## Which client uses which path

Vendor documentation retrieved **2026-12-31**:

| Client                                                | Supported path (vendor documentation)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Mission Control setup                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Claude Desktop (local)                                | Local MCP servers are stdio entries in `claude_desktop_config.json` and use your local network ([connect local servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers), [custom connectors](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp))                                                                                                                                                                                                                                                | stdio connection, `docker compose exec … amc mcp`                                                       |
| Claude Code                                           | stdio (`claude mcp add [--env K=V] <name> -- <command>`) or HTTP (`claude mcp add --transport http <name> <url> --header …`); SSE is deprecated ([Claude Code MCP](https://code.claude.com/docs/en/mcp))                                                                                                                                                                                                                                                                                                                                                                  | stdio connection, or HTTP connection with a bearer token on loopback                                    |
| Claude (claude.ai, Desktop, mobile) remote connectors | Streamable HTTP, reached **from Anthropic's cloud** over the public internet on port 443; sign-in by OAuth (including "your own OAuth client"), an API key sent as `Authorization: Bearer`, or none ([custom connectors](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp), [building connectors](https://claude.com/docs/connectors/building), [authentication](https://claude.com/docs/connectors/building/authentication.md))                                                                                   | HTTP connection with a bearer token or OAuth; needs [external exposure](ai-security.md#remote-exposure) |
| ChatGPT (developer mode, web)                         | SSE and streaming HTTP over a public HTTPS endpoint; OAuth 2.1 with PKCE (`S256`), predefined OAuth clients supported, custom API keys not; tools without `readOnlyHint` are treated as writes; stdio is for local clients only ([developer mode](https://developers.openai.com/api/docs/guides/developer-mode), [connect from ChatGPT](https://developers.openai.com/apps-sdk/deploy/connect-chatgpt), [authentication](https://developers.openai.com/apps-sdk/build/auth), [connectors in ChatGPT](https://help.openai.com/en/articles/11487775-connectors-in-chatgpt)) | HTTP connection with OAuth; needs [external exposure](ai-security.md#remote-exposure)                   |
| Open WebUI with a local model                         | native MCP over Streamable HTTP from the Open WebUI backend, admin-configured, auth None, Bearer, Session, OAuth or OAuth 2.1; Access per user or group ([MCP servers](https://docs.openwebui.com/features/tools/mcp), retrieved 2027-01-02)                                                                                                                                                                                                                                                                                                                              | HTTP token connection per group; [internal exposure](ai-openwebui.md#why-internal-exposure)             |
| Any other MCP client                                  | MCP specification: stdio, or Streamable HTTP with optional OAuth ([transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), [authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization))                                                                                                                                                                                                                                                                                                                 | stdio, or HTTP with a bearer token or OAuth                                                             |

Hosted clients (Claude remote connectors, ChatGPT) connect from the vendor's cloud, not from your
machine. They cannot reach the default loopback-only install; they need an HTTPS address on the
internet, which is an explicit operator decision described in the [security guide](ai-security.md).

### Tested and untested paths

| Path                                                                                                   | Status                                                                                         |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| MCP over stdio with `@modelcontextprotocol/client` 2.6.0 (2025-era `initialize` handshake)             | **tested** in CI (`tests/integration/ai-stdio.test.ts`)                                        |
| MCP over Streamable HTTP with `@modelcontextprotocol/client` 2.6.0, protocol 2025-11-25 and 2026-07-28 | **tested** in CI (`tests/integration/ai-http.test.ts`)                                         |
| Raw JSON-RPC over HTTP (`initialize`, `tools/list`, `tools/call`, `MCP-Protocol-Version: 2025-11-25`)  | **tested** in CI                                                                               |
| OAuth 2.1 authorization code with PKCE S256, refresh, revocation, driven by the test suite             | **tested** in CI                                                                               |
| Claude Desktop over stdio                                                                              | spec-compliant, **untested** with a real client                                                |
| Claude Code over stdio and over loopback HTTP                                                          | spec-compliant, **untested** with a real client                                                |
| Claude remote custom connector (static bearer, own OAuth client)                                       | spec-compliant, **untested** (needs public exposure and an account)                            |
| ChatGPT developer mode (OAuth, predefined client)                                                      | spec-compliant, **untested** (needs public exposure and an account); callback URL unverified   |
| MCP over Streamable HTTP through internal exposure (`mission-control:4310`), all 14 tools, restart     | **tested** in CI (`tests/integration/ai-internal.test.ts`)                                     |
| Open WebUI v0.14.3 with a local model (Bearer connector)                                               | **untested** with a real Open WebUI and model ([matrix](ai-openwebui.md#compatibility-matrix)) |

## Create a connection

Operators open **AI integrations** in the navigation. A connection fixes, when it is created:

- **client type** — `claude-desktop` (stdio), `claude-code`, `claude-remote` (HTTP), `chatgpt`
  (HTTP with OAuth) or `generic`;
- **transport** — `stdio` or Streamable HTTP; a stdio token is refused over HTTP and the other way
  round;
- **sign-in** — a bearer token, or OAuth (HTTP only, needs `ai.http.publicUrl`);
- **projects** — at least one; you can only choose projects you see yourself;
- **expiry** — 1 to `ai.maxConnectionDays` (90) days;
- **OAuth redirect URIs** — for OAuth only, copied from the client.

The token, or the OAuth client secret, is shown **once**. Mission Control stores only its hash.
To change projects or expiry, revoke the connection and create a new one; a live credential never
gains reach silently. Every creation, revocation, test and tool call is in the audit log and in the
view's "Recent calls and changes".

**Test connection** on a connection's page calls `list_projects` and `get_autonomy_status`
through the read API as that connection and reports the outcome. A connection's "Last call" counts
only successful calls its client made, not tests or refused calls, so it shows whether the client
has actually connected. Revoked and expired connections show neither instructions nor the test.

### Without the dashboard

On a headless host the same connections are managed with `amc` next to the service (in the
container: `docker compose exec mission-control amc …`). It works on the configured database with
the dashboard's rules and audit entries:

```sh
amc connection create --name "Claude Code" --client claude-code --transport http \
  --scope cb-demo-api --scope cb-demo-docs --expires 30
amc connection list
amc connection test <id>
amc connection revoke <id>
```

`create` prints the token — or, with `--auth oauth --redirect-uri URI`, the client ID and client
secret — **once** on standard output and nothing else there; Mission Control stores only its hash.
`--scope` takes a codebase id or a project name (case-insensitive); a value that matches no
project you can see, or more than one, is refused. `--expires` defaults to 30 days. In `token` and `proxy` sign-in mode, `--as <operator>` names the
operator the command acts for; in `token` mode it must be a configured operator who sees every
chosen project. `test` makes the same two calls as **Test connection**, audited with path
`cli-test`. Exit codes: 0 ok, 1 refused or failed, 2 usage or configuration error.

## Claude Desktop (local, stdio)

Mission Control runs in Docker next to Claude Desktop. Create a `claude-desktop` connection, then
add this to `claude_desktop_config.json` (Settings → Developer → Edit Config) and restart Claude
Desktop:

```json
{
  "mcpServers": {
    "archon-mission-control": {
      "command": "docker",
      "args": [
        "compose",
        "--project-directory",
        "/path/to/archon-mission-control",
        "exec",
        "-T",
        "-e",
        "AMC_MCP_TOKEN",
        "mission-control",
        "amc",
        "mcp"
      ],
      "env": { "AMC_MCP_TOKEN": "<connection token>" }
    }
  }
}
```

`-e AMC_MCP_TOKEN` passes the token from the environment Claude Desktop sets; it never appears in
the command line. `docker compose run --rm -T -e AMC_MCP_TOKEN mission-control amc mcp` works too
when the service is not running. From a source checkout, use `"command": "bun"`,
`"args": ["/path/to/checkout/src/cli.ts", "mcp"]` and add `AMC_CONFIG` to `env`.

## Claude Code

stdio, with a `claude-code` stdio connection:

```sh
claude mcp add --env AMC_MCP_TOKEN=<connection token> archon-mission-control -- \
  docker compose --project-directory /path/to/archon-mission-control exec -T -e AMC_MCP_TOKEN mission-control amc mcp
```

Streamable HTTP on the loopback port, with a `claude-code` HTTP connection:

```sh
claude mcp add --transport http archon-mission-control http://127.0.0.1:4310/mcp \
  --header "Authorization: Bearer <connection token>"
```

## Claude remote connector

Claude's custom connectors connect from Anthropic's cloud, so Mission Control must first be
[exposed](https-exposure.md) at an `https` address. Then create a `claude-remote`
connection and, in Claude, Customize → Connectors → Add custom connector:

- **URL**: `https://<your public host>/mcp`;
- **API key** (token connection): the connection token, sent as `Authorization: Bearer`;
- **or your own OAuth client** (OAuth connection with redirect URI
  `https://claude.ai/api/mcp/auth_callback`): client ID `amc-<connection id>` and the client
  secret. You approve the request on Mission Control's consent page, signed in as an operator who
  sees every project of the connection.

## ChatGPT

ChatGPT supports OAuth only. After [exposing](https-exposure.md) Mission Control at
an `https` address, create a `chatgpt` connection with OAuth. In ChatGPT on the web, enable
developer mode (Settings → Apps & Connectors → Advanced), create a connector with:

- **MCP server URL**: `https://<your public host>/mcp`;
- **authentication**: OAuth, with the client ID `amc-<connection id>` and the client secret in the
  advanced OAuth settings;
- **redirect URI**: copy the callback ChatGPT shows into the connection's redirect URIs when you
  create it. ChatGPT's exact callback URL was not verified for this release.

Every tool carries `readOnlyHint: true`, so ChatGPT does not treat them as write actions.
Availability of developer mode and connectors depends on your ChatGPT plan, workspace and role.

## Other MCP clients

Any MCP client works: stdio with `docker compose exec -T -e AMC_MCP_TOKEN mission-control amc mcp`
and `AMC_MCP_TOKEN` in its environment, or Streamable HTTP at `http://127.0.0.1:4310/mcp` with
`Authorization: Bearer <token>`. Scripts can use the [read API](ai-read-api.md):

```sh
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4310/api/read/v1/tools/get_backlog?limit=5
```

The server announces itself as `archon-mission-control`, supports the `tools` capability only, and
serves both the 2025 `initialize` handshake (stateless) and protocol revision 2026-07-28. GET on
`/mcp` answers 405: there are no server-initiated streams.

## Revocation and expiry

**Revoke** on a connection's page takes effect with the next request: every request, every tool
call over stdio, and every OAuth token refresh re-reads the connection. An expired connection,
one whose projects were all removed from the configuration, or — in token sign-in mode — one whose
creator is no longer an operator covering its projects stops working the same way.

## Troubleshooting

| Symptom                                          | Cause                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| 401 with `WWW-Authenticate: Bearer`              | no `Authorization: Bearer` header, a token in the query string, or a token that is unknown, revoked, expired or for stdio |
| 403 `host … is not served`                       | not addressed to loopback, to an `ai.http.internalHosts` entry (internal) or to `ai.http.publicUrl`'s host (external)     |
| 403 `internal hosts serve only /mcp and …`       | OAuth or another path was requested on an internal host; OAuth needs `external` exposure                                  |
| 403 `proxied requests are refused`               | a reverse proxy sent `Forwarded` or `X-Forwarded-For` while `ai.http.exposure` is `loopback` or `internal`                |
| 401 on an internal host                          | an OAuth connection's token: internal hosts accept token connections only                                                 |
| 403 `origin … is not allowed`                    | a browser page on another origin called the endpoint; list it in `ai.http.allowedOrigins` only if you trust it            |
| 429 with `Retry-After`                           | more than `ai.rateLimitPerMinute` calls per connection, or repeated failed sign-ins from one address                      |
| `amc mcp` exits 2: "unknown, revoked or expired" | the token is wrong, revoked, expired or belongs to an HTTP connection                                                     |
| `amc mcp` exits 2 naming `AMC_MCP_TOKEN`         | the token is not in the environment; check `-e AMC_MCP_TOKEN` in the client's command                                     |
| 404 at the public address                        | the HTTPS overlay forwards only `/mcp`, the OAuth endpoints and the consent sign-in; use `/mcp`, not `/api/read/v1`       |
| 401 with `WWW-Authenticate: Basic`               | the consent pages sit behind the overlay's extra Basic auth (`AMC_CONSENT_USER`); enter that credential first             |
