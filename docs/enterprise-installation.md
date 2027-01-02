# Enterprise installation guide

For teams that run Mission Control next to a shared Archon under change management. Start with
the [Quickstart](quickstart.md); this guide adds what a production installation needs. Every
host name below is a placeholder under `example.com`, every address a documentation address
(`192.0.2.0/24`, `198.51.100.0/24`); replace them with yours.

Mission Control never installs anything into Archon, never changes Archon's configuration, and
reads Archon's database only in the operator-confirmed runbook backup. It is an API client.

## Sizing

| Resource | Default container limit | Set with                                        | Notes                                                                                                  |
| -------- | ----------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Memory   | 512 MiB                 | `AMC_MEM_LIMIT`                                 | one Bun process; raise it if the container is OOM-killed                                               |
| CPU      | 1.0                     | `AMC_CPUS`                                      | work is polling and page rendering                                                                     |
| PIDs     | 512                     | `AMC_PIDS_LIMIT`                                | Bun's threads plus the healthcheck                                                                     |
| Disk     | none                    | volume placement                                | the database grows with runs, audit and health samples (`health.historyHours`); keep backups elsewhere |
| Network  | none                    | `orchestrator.tickSeconds`, `ci.refreshMinutes` | one Archon refresh and the GitHub reads per tick                                                       |

The limits protect Archon from Mission Control, not the other way round: the workflows Mission
Control launches run inside Archon and consume Archon's host. Size that host for the
`resources.slots` you allow and keep `resources.reserve` free; admission refuses starts when PID
headroom, memory or load runs short ([resources](resources.md)).

## Network and egress

At runtime Mission Control opens exactly these outbound connections, and accepts one inbound:

| Direction | Destination                     | Port | Purpose                                           | Configured by                               |
| --------- | ------------------------------- | ---- | ------------------------------------------------- | ------------------------------------------- |
| outbound  | Archon API                      | 3090 | reads, and actions only when enabled              | `AMC_ARCHON_URL`, `archon.baseUrl`          |
| outbound  | GitHub API (github.com or GHES) | 443  | reads, and allowlisted writes when enabled        | `AMC_GITHUB_API_URL`, `github.apiUrl`       |
| inbound   | the UI                          | 4310 | browsers, through your reverse proxy              | `AMC_PUBLISH_ADDRESS`, `AMC_PUBLISH_PORT`   |
| inbound   | AI endpoints on the same port   | 4310 | MCP clients (`/mcp`) and scripts (`/api/read/v1`) | `ai.http.*` ([AI security](ai-security.md)) |

The AI endpoints add no outbound connection, and answer only loopback hosts until
`ai.http.exposure` is `internal` (exact internal hosts, [local AI](#optional-local-ai)) or
`external`. There is no telemetry, no update check, no font or script CDN, and no other client in the code.
CI proves it twice: an in-process test fails on any request to another origin, and a container
test runs the image on a Docker network without any route outside
(`tests/distribution/no-egress.sh`).

Only **building** the image reaches further: Docker Hub (base image by digest), the Debian
snapshot archive (`https://snapshot.debian.org`) and the npm registry. Installing from a release
archive needs none of them.

Egress allowlist example for a firewall in front of the Docker host, with Archon at
`192.0.2.20` and GitHub Enterprise Server at `198.51.100.30`:

```text
allow  tcp  from <mission-control host>  to 192.0.2.20     port 3090   # Archon API
allow  tcp  from <mission-control host>  to 198.51.100.30  port 443    # GitHub API
deny   all  from <mission-control host>  to any                        # everything else
```

Inside Docker you get the same effect without a firewall: attach Mission Control only to an
`internal: true` network shared with Archon (and an egress proxy for GitHub if you use
github.com), exactly as `tests/distribution/compose.no-egress.yaml` does.

## Reverse proxy with TLS and SSO

Publish Mission Control on loopback (the default `AMC_PUBLISH_ADDRESS=127.0.0.1`) and terminate
TLS in a reverse proxy. Two authentication options:

- **Token sign-in** (`auth.mode: "token"`): the proxy only terminates TLS. Users sign in with
  their own token; only its SHA-256 is in the configuration. Suits small teams.
- **SSO through the proxy** (`auth.mode: "proxy"`): an authenticating proxy (for example
  oauth2-proxy or your IdP's gateway) signs users in and passes three headers. Mission Control
  trusts them only from `auth.proxy.trustedCidrs`, so list exactly the proxy's address and strip
  the same headers from client requests at the proxy.

```json
"auth": {
  "mode": "proxy",
  "proxy": {
    "userHeader": "x-forwarded-user",
    "roleHeader": "x-forwarded-role",
    "realmsHeader": "x-forwarded-realms",
    "trustedCidrs": ["192.0.2.10/32"]
  }
}
```

A proxy configuration in outline (nginx syntax, oauth2-proxy at `auth.example.com`):

```nginx
server {
  listen 443 ssl;
  server_name mission-control.example.com;
  ssl_certificate     /etc/ssl/mission-control.example.com.pem;
  ssl_certificate_key /etc/ssl/mission-control.example.com.key;

  location /oauth2/ { proxy_pass https://auth.example.com; }
  location / {
    auth_request /oauth2/auth;
    auth_request_set $user   $upstream_http_x_auth_request_user;
    auth_request_set $groups $upstream_http_x_auth_request_groups;
    proxy_set_header x-forwarded-user   $user;
    proxy_set_header x-forwarded-role   $amc_role;     # mapped from $groups, see below
    proxy_set_header x-forwarded-realms $amc_realms;   # mapped from $groups, see below
    proxy_pass http://127.0.0.1:4310;
    proxy_buffering off;                               # the live-change stream
  }
}
```

Server-Sent Events on `/events` need buffering off and a long read timeout. Behind a proxy that
terminates TLS, requests arrive over HTTP: list the proxy's address in `server.trustedProxies`
(for example `["127.0.0.1/32"]` when it runs on the host) and let it send
`X-Forwarded-Proto: https` (nginx: `proxy_set_header X-Forwarded-Proto $scheme;`). The session
cookie is then `__Host-amc_session` with `Secure`. `X-Forwarded-Proto` from any other address is
ignored, and an `https` `ai.http.publicUrl` makes the cookie `Secure` regardless.

## RBAC mapping

Mission Control has three roles — `viewer` < `developer` < `operator` — and realms. Every project
has one realm; a user sees and acts only within their realms, filtered on the server for pages,
JSON, metrics, activity and audit ([security](security.md)).

| IdP group (example)       | Role header | Realms header      |
| ------------------------- | ----------- | ------------------ |
| `amc-operators`           | `operator`  | `private,business` |
| `amc-business-developers` | `developer` | `business`         |
| `amc-observers`           | `viewer`    | `private,business` |

- **Per-project permissions:** give a project its own realm (for example `team-payments`) and grant
  that realm only to its team. A user has one role across all their realms.
- **Private versus business separation:** keep personal projects in `private` and company projects
  in `business`; a business-only user never sees a private project, not even in counts.
- **Instance-wide controls** (autonomy mode, emergency stop, version acknowledgement, cancelling
  launched runs, the runbook backup) need an operator whose realms cover every configured project.

The server warns at start, and `amc validate` lists, a realm no operator covers and a user realm
no project uses.

**AI connections** are created by operators on the AI integrations view and read as a viewer
limited to the projects chosen there, which must all be visible to the creating operator. In
token sign-in mode a connection stops working when its creator is removed from `auth.users` or no
longer covers its projects; in proxy mode remove connections yourself when people leave.

## Token management

| Credential          | Scope                                                                                        | Variable                        |
| ------------------- | -------------------------------------------------------------------------------------------- | ------------------------------- |
| GitHub read token   | fine-grained, read-only: Metadata, Contents, Pull requests, Issues, Actions, Commit statuses | `AMC_GITHUB_READ_TOKEN[_FILE]`  |
| GitHub write token  | separate, only for the `actions.*` you enable, only on the governed repositories             | `AMC_GITHUB_WRITE_TOKEN[_FILE]` |
| Archon identity     | the value of the header Archon trusts (`ARCHON_WEB_AUTH_HEADER`), or a session cookie        | `AMC_ARCHON_AUTH_VALUE[_FILE]`  |
| CSRF key            | random, for local and proxy mode                                                             | `AMC_SESSION_SECRET[_FILE]`     |
| User sign-in tokens | token mode only; configuration holds SHA-256 hashes                                          | `auth.users[].tokenSha256`      |

- Archon 0.13.2 has **no API token**: it authenticates by its trusted identity header or a session
  cookie. Give Mission Control its own identity in that header so Archon's logs attribute its
  requests.
- Prefer `*_FILE` with Docker or orchestrator secrets over plain variables in `.env`; keep `.env`
  mode 0600 (the installer does).
- `amc validate` warns when the GitHub token is a classic token with write scopes.
- Rotate by replacing the value and recreating the container with the overlays `.env` turns on
  ([recreating by hand](deploy-linux.md#recreating-by-hand)). For user
  sign-in tokens, replace the hash and revoke the sessions, as below.
- Credentials are redacted from every log line, audit entry and validate report.

### Rotating a sign-in token

A session is bound to the user's name, not to the token it signed in with, so replacing
`tokenSha256` alone keeps every open session alive until `auth.sessionHours` ends it.
`amc sessions revoke` (0.2.0 and later) ends them at their next request; it is audited as
`sessions.revoke` with the number of sessions. Run the steps as the user that owns the
installation directory, with Mission Control stopped between the edit and the revoke, so nobody
signs in with the old token in between:

```sh
cd /opt/archon-mission-control
deploy/backup.sh --label pre-token-rotation
TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
printf '%s\n' "$TOKEN"            # put it in the password manager now; it is shown once
NEW=$(printf '%s' "$TOKEN" | sha256sum | cut -d ' ' -f 1)
OLD=$(grep -o '"tokenSha256": *"[0-9a-f]\{64\}"' mission-control.config.json | head -n 1 | grep -o '[0-9a-f]\{64\}')
grep -c "$OLD" mission-control.config.json   # expect 1; with several users, set OLD to the one to rotate
docker compose stop mission-control
sed "s/$OLD/$NEW/" mission-control.config.json > mission-control.config.json.tmp
chmod 644 mission-control.config.json.tmp && mv mission-control.config.json.tmp mission-control.config.json
docker compose run --rm --no-deps -T mission-control amc sessions revoke --all
docker compose up -d --wait mission-control
```

`--user NAME` instead of `--all` signs out one user only. Verify: a browser that was signed in
lands on the sign-in page; the old token answers "Unknown token" (audit `login`, `refused`); the
new token signs in; `docker compose exec mission-control amc sessions list` then shows one
session. When `deploy/` scripts run with `AMC_HOST_OVERLAY=on` or `AMC_HTTPS_OVERLAY=on`, pass the
same `-f` files to these `docker compose` calls.

## Operating hours and autonomy policy

Autonomy is disabled by default, and nothing can enable it while `access.readOnly` is `true`.
The policy limits what an operator may switch on:

```json
"access": { "readOnly": false },
"autonomy": { "allowedModes": ["timeboxed", "hours"], "maxTimeboxHours": 8 },
"orchestrator": {
  "timezone": "Europe/Berlin",
  "operatingHours": [{ "days": [1, 2, 3, 4, 5], "start": "08:00", "end": "18:00" }],
  "budgets": { "perDayMaxLaunches": 10, "perDayMaxCostUsd": 25 }
}
```

`allowedModes` omits `continuous` here, so no operator can start it. Operating-hours mode and
continuous mode both need an explicit confirmation; a time box ends by itself. Windows may cross
midnight; a window whose start equals its end is refused at start.

## Backup and disaster recovery

| What                                           | Where                                         | How                                             |
| ---------------------------------------------- | --------------------------------------------- | ----------------------------------------------- |
| State (mode, queue, audit, decisions, history) | `mission-control.db` in the `amc-data` volume | `deploy/backup.sh` → `backups/*.db` + `.sha256` |
| Configuration                                  | `mission-control.config.json`                 | your configuration repository                   |
| Credentials                                    | `.env` or secret files                        | your secret store, never next to backups        |

Schedule backups and copy them off the host, for example:

```cron
15 2 * * *  cd /opt/archon-mission-control && ./deploy/backup.sh --label nightly && rsync -a backups/ backup.example.com:/srv/amc/
```

Restore drill, at least quarterly: on a spare host, install the same version, then
`./deploy/restore.sh backups/<file>.db --yes` and compare the Activity view with production. A
restore keeps the replaced database under `pre-restore/` in the volume. The runbook's own Archon
backups and run backups (`backups/` and `recovery/` inside the volume) are not part of a
Mission Control backup; copy them separately if you rely on them.

## Upgrade policy

- Versions follow semantic versioning: a patch release changes no configuration; a minor release
  may add settings with safe defaults; a major release may change configuration or data and says
  so in its notes.
- Each release is tested against the Archon versions in [compatibility](compatibility.md). When
  Archon is upgraded to a version Mission Control has not been tested with, Mission Control sends
  no action to Archon until an operator acknowledges that version; `amc validate` says so.
- Upgrade with `./deploy/update.sh --version <new> --image-archive <file>`: it verifies the
  archive, snapshots the database, records the previous version and snapshot, and waits until the
  new container is healthy. `./deploy/rollback.sh --yes` returns to the previous image **and** the
  pre-update snapshot. Database migrations run forward only, so a rollback always restores the
  snapshot. The next update to another version keeps that record until a rollback or `--confirm`
  resolves it; `--confirm` is refused while the running version is not healthy. An installation
  built from a source checkout follows [its own runbook](backup-restore-update.md#updating-an-installation-built-from-a-source-checkout).
- Images are not pushed to a registry by CI; publish them to your own registry if you prefer
  pulling ([releasing](releasing.md)), and set `AMC_IMAGE` to its path.

## Audit export

Every operator action, every Archon action and GitHub write, refused actions and failed sign-ins
are in an append-only audit table. Export it as JSON Lines for your SIEM:

```sh
docker compose exec -T mission-control amc audit-export --since 2026-01-01T00:00:00Z > audit.jsonl
```

Each line has `id`, `at`, `actor`, `actor_kind`, `action`, `target`, `outcome` and `detail`. Run it
on a schedule with `--since` set to the last exported time.

AI access adds the actions `ai.tool.<tool>` (actor `ai:<connection id>`, kind `ai-connection`;
detail: connection, client type, transport, path, result bytes, error code), `ai.auth` (refused
bearer sign-ins, never the token), `ai.oauth.token`, `ai.oauth.authorize`, and
`ai.connection.create`, `.revoke` and `.test` by operators — from the dashboard or from
`amc connection`, identical but for the tool calls of a test, whose path is `dashboard-test` or
`cli-test`.

`amc sessions revoke` adds `sessions.revoke` (actor `amc sessions`; target the user, or none for
`--all`; detail: scope and the number of sessions ended).

## Hardening checklist

- [ ] Installed from a release archive whose `SHA256SUMS` verified (and its signature, if you sign
      releases — [releasing](releasing.md)).
- [ ] `AMC_PUBLISH_ADDRESS` is loopback; TLS terminates at the reverse proxy.
- [ ] `auth.mode` is `token` or `proxy`; in proxy mode `trustedCidrs` lists only the proxy and the
      proxy strips client-supplied identity headers.
- [ ] Every operator is named; the placeholder token hash is gone (`amc validate` warns otherwise).
- [ ] GitHub read token is fine-grained and read-only; no write token unless an action needs it.
- [ ] `access.readOnly` is `true` until the change below has been approved.
- [ ] Egress limited to Archon and GitHub (firewall or `internal` network).
- [ ] The container runs as it ships: non-root, read-only root filesystem, all capabilities
      dropped, `no-new-privileges`, PID, memory and CPU limits, no Docker socket, not privileged.
- [ ] To monitor Archon and the host, turn on the read-only overlay (`AMC_HOST_OVERLAY=on`)
      and set `health.cgroupPath` ([deploy-linux](deploy-linux.md#monitoring-archon-and-the-host))
      — never the Docker socket, and never a shared PID namespace.
- [ ] Backups run, leave the host, and a restore drill has passed.
- [ ] `.env` is 0600, `backups/` 0700 and its files 0600 ([security](security.md)); a rotated
      sign-in token had its sessions revoked ([rotation](#rotating-a-sign-in-token)).
- [ ] Audit export feeds your log retention.
- [ ] `ai.http.exposure` stays `loopback` unless remote AI access was approved
      ([AI security](ai-security.md#remote-exposure)) or a local AI front end was approved
      (`internal`, [below](#optional-local-ai)); unused AI connections are revoked and
      expiries are short.
- [ ] `AMC_HTTPS_OVERLAY` stays `off` and `AMC_HTTPS_PUBLISH_ADDRESS` loopback unless public HTTPS
      was approved; when it is on, `amc expose-check --url https://<public host>` passes.
- [ ] `server.trustedProxies` lists only your TLS proxy's address, never a whole network.

## Optional local AI

Users of an Open WebUI instance ask a locally hosted model about the projects; the model reads
through the fourteen read-only tools and no data goes to an external AI provider. Skip this
section if you do not run it. Everything is in [Local AI with Open WebUI](ai-openwebui.md).

**Installation**

- [ ] The projects each Open WebUI group may see are decided and written down; Open WebUI groups
      mirror them ([multi-user isolation](ai-openwebui.md#multi-user-isolation)).
- [ ] Mission Control and Open WebUI share an `internal: true` Docker network, or a firewall lets
      only Open WebUI's backend reach port 4310
      ([network architecture](ai-openwebui.md#network-architecture)).
- [ ] A reviewed change sets `ai.http.exposure: "internal"` with the exact
      `ai.http.internalHosts` Open WebUI uses; `amc validate` shows the internal-exposure warning
      and no error.
- [ ] One `amc connection create --client generic --transport http` per group, scoped to exactly
      that group's projects, with a short `--expires`.
- [ ] One Open WebUI MCP connector per connection: Streamable HTTP, Bearer with the token,
      **Access** Private with a grant to that group only. No global connector unless there is one
      user or all users may see the same projects.
- [ ] Open WebUI admin rights only for people allowed to see every connector's projects.
- [ ] A local model with tool calling; the assistant has the
      [system prompt](ai-openwebui.md#mission-control-assistant-system-prompt).
- [ ] No external model connection, web search, image generation or code execution in Open
      WebUI; telemetry variables set ([no external AI calls](ai-openwebui.md#no-external-ai-calls)).

**Acceptance**

- [ ] `amc connection test <id>` passes for every connection.
- [ ] **Verify Connection** in Open WebUI lists fourteen tools; with a wrong key it fails.
- [ ] A user of each group sees only that group's projects in an answer to "Which projects can
      you see?"; a project outside the scope is "not found".
- [ ] Answers name source and fetch time; stale and unavailable data are marked.
- [ ] The audit shows `ai.tool.*` entries for each connection and `ai.auth` refusals for wrong
      tokens.
- [ ] The egress check finds no outbound connection from Open WebUI.
- [ ] Revoking a connection stops its connector with the next call; the
      [rollback](ai-openwebui.md#compatibility-check-and-rollback) was walked through once.

The operator's end-to-end test with expected results is
[`scripts/openwebui-e2e.md`](../scripts/openwebui-e2e.md).

## Lessons from a first installation

Check these before the first update and before the write token goes live; each links the section
that explains it.

- [ ] **Docker access.** The `deploy/` scripts call `docker` directly. Run them as a user in the
      `docker` group, or put a wrapper that calls `sudo -n docker` first on that user's `PATH`;
      environment variables do not pass through `sudo`
      ([docker that needs sudo](deploy-linux.md#docker-that-needs-sudo)).
- [ ] **The override.** The scripts pass `compose.override.yaml`. Before a rehearsal on the same
      host, check its networks, ports and volumes for names of production's resources
      ([rehearsal](backup-restore-update.md#rehearsal)).
- [ ] **Rollback image.** An update built from a source checkout tags the new image explicitly,
      and the rollback checks the image ID it returns to. Keep the tagged image that runs now and
      test the rollback on the database backup before the first update
      ([source checkout update](backup-restore-update.md#updating-an-installation-built-from-a-source-checkout)).
- [ ] **GitHub's rate limit is shared** with every other user of the same tokens' identity. With
      many open pull requests, raise `orchestrator.tickSeconds` (for example to `300`)
      ([configuration](configuration.md)).
- [ ] **Read token.** A fine-grained read token has every permission
      [listed](github-auth.md#read-only-token-default); the billing usage of a personal account
      also needs the account permission **Plan: read**
      ([billing usage](github-auth.md#billing-usage-optional)).
- [ ] **Write token.** The write token for `actions.enforceDraft` is a fine-grained token with
      **Pull requests: Read and write** and **Contents: Read and write**; with Pull requests
      alone GitHub refused `convertPullRequestToDraft` with `FORBIDDEN: Resource not accessible
      by personal access token`, although the token showed `viewerCanUpdate: true`
      ([write path](github-auth.md#the-draft-guards-write-path)). Contents: Read and write lets
      the token push commits ([what it costs](github-auth.md#what-contents-read-and-write-costs));
      if you do not accept that, leave `actions.enforceDraft` off. The token is used only by
      Mission Control, covers only the governed repositories, expires soon, sits in
      `AMC_GITHUB_WRITE_TOKEN_FILE` with mode 0600, and activation drill 3a leaves its pull
      request Draft on GitHub itself. A refused mutation shows as `github.restore-draft`
      `failed` and "Could not restore Draft on …" with GitHub's error
      ([troubleshooting](troubleshooting.md#the-draft-guard-cannot-restore-draft)).
- [ ] **Archon's contract.** Before stage 4, run `amc validate` and read `archon.contract`: it
      parses every Archon response Mission Control reads, names any select gate whose options
      read as none, and warns about operations missing from Archon's OpenAPI document. A
      `[FAIL]` names the response it could not read; a select gate whose options read as none
      offers no choices and gets no automatic `finish`
      ([compatibility](compatibility.md#attention-and-answers-archon-0132)).
- [ ] **Confirm before the next update.** `update.sh` keeps its record of the last update in
      `.amc-state/` until `rollback.sh` or `--confirm` resolves it. Once an update is healthy and
      accepted, the next update, a patch update of the same release included, needs `--confirm`
      to keep the running version as the new rollback target; without it the update stops with
      "the update from X to Y is not resolved"
      ([Updates](backup-restore-update.md#updates)).

## Change management for writes and autonomy

Two keys, held by different people where possible:

1. **Configuration key — allow writes.** A reviewed change to `mission-control.config.json` sets
   `access.readOnly: false`, the `autonomy` policy, budgets and operating hours, and any
   `actions.*` switches. Deploy it by recreating the container with the overlays `.env` turns on
   ([recreating by hand](deploy-linux.md#recreating-by-hand)); the
   `service.start` audit entry records `readOnly: false`. Before this, `amc validate` must pass
   and the dashboard must match Archon for at least a few days.
2. **Operator key — enable autonomy.** An operator who covers every realm switches a mode on in
   the Operator view, with a confirmation. Begin with a short **time box** (for example two
   hours, at most `autonomy.maxTimeboxHours`), watch the Decisions and Activity views, and only
   then consider operating hours. Every change is audited (`mode.set`, `mode.expired`).

Exposing the AI endpoints to hosted assistants (`ai.http.exposure: "external"` with an `https`
`ai.http.publicUrl`) is the same kind of reviewed configuration change, following the
[go-public runbook](https-exposure.md) — the optional Caddy overlay, `amc expose-check` before and
after publishing, and its rollback — or the proxy rules in
[AI security](ai-security.md#remote-exposure). It grants reading only; it never enables writes.

To back out: the emergency stop halts launches and Draft enforcement immediately (operator
answers on Decisions still go through); setting the mode to
disabled stops new work; reverting the configuration to `access.readOnly: true` removes the
ability altogether. None of these stops runs already in Archon — "Cancel launched runs" is a
separate, confirmed step.
