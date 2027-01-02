# Go public: HTTPS for hosted AI clients

Hosted assistants — Claude remote connectors and ChatGPT — connect from their vendor's cloud and
need a public HTTPS address. Mission Control ships that path **prepared, not enabled**: an
optional compose overlay with Caddy as the TLS-terminating reverse proxy, `.env` switches that
default to off, a preflight check, and this runbook. Nothing is reachable from outside until you
complete every step below. Local clients (Claude Desktop, Claude Code over stdio or loopback HTTP)
need none of it.

## What the overlay exposes

`compose.https.yaml` adds a `caddy` service that shares Mission Control's network namespace and
proxies to `127.0.0.1:4310`. Its [Caddyfile](../deploy/https/Caddyfile) answers only the host in
`AMC_PUBLIC_HOST`:

| Path                                                                                                                                                    | Public access                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `/mcp`, `/oauth/token`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | forwarded; each checks its own bearer token or client credentials |
| `/oauth/authorize`, `/login`, `/logout`, `/static/app.css`, `/static/client.js`                                                                         | behind an extra Basic auth layer, then the dashboard sign-in      |
| everything else — the dashboard, `/api/read/v1`, `/events`, `/healthz`                                                                                  | `404`                                                             |

Every response carries `Strict-Transport-Security: max-age=31536000` (no `includeSubDomains`, no
`preload`, both of which outlive a rollback), `X-Content-Type-Options: nosniff` and
`Referrer-Policy: no-referrer`; Mission Control's own Content-Security-Policy and
`X-Frame-Options` stay. Caddy obtains and renews the certificate itself, redirects HTTP to
HTTPS, overwrites client-sent `X-Forwarded-*` headers, removes identity headers
(`X-Forwarded-User`, `-Role`, `-Realms`) and limits request bodies to 64 KB. The Basic credential
is removed before the request reaches Mission Control.

**Rate limits** come from Mission Control on every forwarded route: tool calls per connection
(`ai.rateLimitPerMinute`), token requests per client, and 20 failed bearer sign-ins per minute per
peer. Behind the overlay every request comes from `127.0.0.1`, so the failed sign-in limit is one
shared bucket: stricter, and it never blocks a valid token. The standard Caddy image has no rate
limit module; add edge limits at your firewall or load balancer if your policy requires them.

The session cookie behind the overlay is `__Host-amc_session; Secure; HttpOnly; SameSite=Strict`:
`server.trustedProxies: ["127.0.0.1/32"]` lets Mission Control believe Caddy's
`X-Forwarded-Proto: https`, and only Caddy's.

## Prerequisites

- A DNS name for this host (for example `mission-control.example.com`) and inbound ports 80 and
  443 reachable from the internet; port 80 is needed for the certificate challenge.
- `auth.mode: "token"` with at least one named `operator`: the consent page needs a sign-in.
- An approver for the change and for each OAuth consent. Decide which projects remote assistants
  may read; prefer one connection per assistant with a short expiry.
- Optional, recommended: a firewall rule that allows 443 only from the ranges the vendor
  documents for its connectors. Check the vendor's current list when it changes.

## Steps

1. **Configuration**, in a reviewed change to `mission-control.config.json`:

   ```json
   "server": { "trustedProxies": ["127.0.0.1/32"] },
   "auth": { "mode": "token", "users": [ … ] },
   "ai": {
     "http": {
       "exposure": "external",
       "publicUrl": "https://mission-control.example.com"
     }
   }
   ```

2. **`.env`**: switch the overlay on, keep its ports on loopback for now, and set the consent
   credential (`.env.example` has the command that produces the hash; the password never enters
   a file):

   ```sh
   AMC_HTTPS_OVERLAY=on
   AMC_HTTPS_PUBLISH_ADDRESS=127.0.0.1
   AMC_PUBLIC_HOST=mission-control.example.com
   AMC_CONSENT_USER=approver
   AMC_CONSENT_PASSWORD_HASH=<base64 of the bcrypt hash>
   ```

   Keep `AMC_PUBLISH_ADDRESS=127.0.0.1`: the dashboard port stays reachable only through SSH or
   the host itself.

3. **Apply**, in the installation directory:
   `docker compose -f compose.yaml -f compose.https.yaml [-f compose.override.yaml] up -d` (the
   override while you have one). Compose refuses to start the
   overlay while `AMC_PUBLIC_HOST`, `AMC_CONSENT_USER` or `AMC_CONSENT_PASSWORD_HASH` is empty.
   From now on pass both files to every manual `docker compose` command: Caddy lives in Mission
   Control's network namespace and must be recreated with it. The deploy scripts (`update.sh`,
   `rollback.sh`, …) add the overlay themselves while `AMC_HTTPS_OVERLAY=on`.
4. **Preflight**: `docker compose -f compose.yaml -f compose.https.yaml exec mission-control amc expose-check`.
   It must report no `FAIL`; it checks the configuration, TLS settings, the session cookie, that
   every forwarded route refuses a request without credentials, the active HTTP connections and
   their scopes, the rate limits, and that the dashboard port is published on loopback only.
5. **Publish**: set `AMC_HTTPS_PUBLISH_ADDRESS=0.0.0.0` (or the public interface's address) and
   apply again as in step 3. Caddy obtains the certificate within a minute; `docker compose … logs caddy`
   shows it.
6. **Live check** from the host: `amc expose-check --url https://mission-control.example.com`
   (inside the container as in step 4). It sends GET requests only and verifies the certificate,
   HSTS, the Bearer challenge on `/mcp`, the OAuth metadata issuer, the Basic layer on the consent
   paths, and `404` for the dashboard, the read API and `/healthz`.
7. **Connect**: create one connection per assistant, test it, and add it in the client:

   ```sh
   amc connection create --name "ChatGPT" --client chatgpt --transport http --auth oauth \
     --redirect-uri <the callback URL ChatGPT shows> \
     --scope cb-demo-api --expires 30 --as ops
   amc connection test <id> --as ops
   ```

   The client's consent window asks for the Basic credential, then the dashboard sign-in, then the
   approval. Watch **AI integrations → Recent calls and changes** and the audit export.

## Rollback

- **Fast — nothing public, in seconds**: set `AMC_HTTPS_PUBLISH_ADDRESS=127.0.0.1` and apply as in
  step 3; then
  revoke every remote connection (`amc connection list`, `amc connection revoke <id>`). Revocation
  takes effect with the next call.
- **Full**: `AMC_HTTPS_OVERLAY=off`;
  `docker compose -f compose.yaml -f compose.https.yaml rm -sf caddy`; set `ai.http.exposure`
  back to `"loopback"` and remove `server.trustedProxies` in a reviewed change;
  `docker compose -f compose.yaml [-f compose.host.yaml] [-f compose.override.yaml] up -d` (the
  host overlay while `AMC_HOST_OVERLAY=on`, the override while you have one). Remove the
  certificate volumes if you will not come back:
  `docker volume rm archon-mission-control_amc-caddy-data archon-mission-control_amc-caddy-config`.
- Browsers that visited the public address remember HSTS for a year; that only matters if you
  later serve plain HTTP on the same name.

## Your own reverse proxy instead

Any TLS proxy works if it keeps the same rules: forward only the paths in the table above (the
consent paths behind your own authentication), preserve `Host`, set `X-Forwarded-Proto: https`,
overwrite client-sent `X-Forwarded-*` headers, strip identity headers, and list its address in
`server.trustedProxies`. Leave `AMC_HTTPS_OVERLAY=off`; `amc expose-check` then warns that TLS
comes from your proxy and still checks everything else. [AI security](ai-security.md#remote-exposure)
has an nginx example.
