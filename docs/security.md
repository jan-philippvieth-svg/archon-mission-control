# Security concept

**Read-only by default.** `access.readOnly` defaults to `true`: Mission Control then sends no
write to Archon or GitHub — operator actions are refused and audited, Draft rules are skipped,
issue creation is off, and autonomy cannot be enabled. Every page names why the instance is
read-only. Allowing writes is a reviewed configuration change; enabling autonomy is a separate,
audited operator action with a confirmation and, for a first test, a time box
([change management](enterprise-installation.md#change-management-for-writes-and-autonomy)).

**Operation.** Default is local: no login, loopback only, refused on any other address. On a
server use `token` sign-in or an authenticating reverse proxy (`proxy`), and publish the port on
loopback behind TLS.

**Authentication.** Token mode stores only SHA-256 hashes of sign-in tokens in the configuration
and only SHA-256 hashes of session tokens in the database. Rotating a sign-in token ends its
sessions only with `amc sessions revoke`
([rotation](enterprise-installation.md#rotating-a-sign-in-token)). The session cookie is
`HttpOnly`, `SameSite=Strict`, and `Secure` whenever the browser uses HTTPS — directly, or through a reverse
proxy listed in `server.trustedProxies` that sends `X-Forwarded-Proto: https` — and always once an
`https` `ai.http.publicUrl` is configured. Over HTTPS it is named `__Host-amc_session`, which binds
it to the exact origin. `X-Forwarded-Proto` from any other peer is ignored, and forwarded headers
decide nothing else. Proxy mode trusts identity headers only from `auth.proxy.trustedCidrs`.

**Authorisation.** Roles viewer < developer < operator. Every POST needs the operator role and a
CSRF token, and is checked on the server. Instance-wide controls (mode, emergency stop, version
acknowledgement, cancelling launched runs, database backup) need an operator whose realms cover
every configured project.

**Per-project permissions and realm separation.** Each project has a realm (for example `private`
and `business`). Users see only their realms; all reads — pages, JSON, metrics, activity, audit —
are filtered on the server, and actions on items, runs or decisions of another realm are refused.
Decisions that belong to no project are shown in every realm, so they name no repository, run or
error; the page they link to shows that detail filtered by realm ([architecture D21](architecture.md)).
Why an item waits names a dependency, conflicting work or another item of a realm the reader cannot
see as "an item you cannot see", and a GitHub owner's Actions figures and budget alerts reach only a
reader who sees every project of that owner ([architecture D22](architecture.md)).

**AI assistant access.** ChatGPT, Claude and other MCP clients read through fourteen read-only
tools, over stdio or `/mcp` and `/api/read/v1` on the same port. Each connection is created by an
operator with explicit projects and an expiry, authenticates with a hashed bearer token or OAuth
2.1 with PKCE, is re-checked on every request (revocation is immediate), rate limited and audited
per call. Text from repositories, runs and reports comes back redacted and marked as untrusted
data. The endpoints answer only loopback hosts unless `ai.http.exposure` is set to `internal`
(exact hosts on your network, bearer reads only — [Open WebUI](ai-openwebui.md)) or `external` in
a reviewed configuration change. Connections can also be managed headless with `amc connection`
(same rules, same audit entries; the secret is printed once). Threat model and remote exposure:
[AI security](ai-security.md).

**Public HTTPS (prepared, off).** An optional compose overlay puts Caddy in front for hosted
assistants: automatic certificates, HSTS, only `/mcp` and the OAuth endpoints public, the consent
sign-in behind an extra Basic auth layer, everything else `404`. It is off until an operator
follows the [go-public runbook](https-exposure.md); `amc expose-check` verifies the setup before
and after publishing.

**PR hygiene** is read-only: Mission Control classifies open pull requests and shows `gh`/`git`
commands for a human, but never closes, merges, comments on or deletes anything. Commands are
built only from PR numbers, commit SHAs and the configured repository name.

**GitHub.** Read-only token by default; a separate write token only for explicitly enabled
actions; a write allowlist without merge, ready-for-review, releases, deployments, workflow
dispatch, re-runs or run cancellation ([github-auth](github-auth.md)).

**Never:** merge, mark a PR ready, publish, deploy, answer a gate (except `finish` at the gate that
would take its own run's PR out of Draft, which keeps it Draft), bypass a check, push, or restart or
reconfigure a host. Draft rules keep governed PRs as Drafts and rewrite closing keywords to
"Refs" when enabled. A PR is governed only with provenance evidence in Mission Control's database
(a launched work item records its branch, or a launched run's worktree is named after it); a PR
with only hints such as a branch prefix gets a decision, and a PR without evidence is never
written to. The Draft guard writes only through the allowlist, and nothing under the emergency
stop or `access.readOnly` ([architecture D18](architecture.md)).

**Credentials** come only from environment variables or files (`*_FILE`). They are registered at
start and redacted from every log line and audit entry, together with common token patterns.
A test checks that no secret appears in pages, the database or logs.

**Audit.** Every operator action, every Archon action and GitHub write, failed sign-ins and
requests refused for lack of the operator role are written to an append-only audit table (database triggers block updates and deletes).
Queue changes have their own append-only history.

**Web hardening.** Strict Content-Security-Policy (no inline scripts or styles), `X-Frame-Options:
DENY`, `nosniff`, `no-referrer`.

**Network.** No telemetry and no update checks. At runtime Mission Control connects only to the
configured Archon API and GitHub API (the AI endpoints add inbound paths on the same port and no
outbound connection); tests fail on any other destination, in process and on a
Docker network without egress. Every connection and an egress allowlist example are in the
[enterprise guide](enterprise-installation.md#network-and-egress). `amc validate` sends only
GET and HEAD requests; `amc expose-check --url` sends only GET requests, to the public address
an operator names.

**Container.** Non-root user, read-only root file system, tini as PID 1, all capabilities
dropped, `no-new-privileges`, PID, memory and CPU limits, state on a volume. No privileged mode
and no Docker socket: host health reads the `/proc` and cgroup files the container can see. With
the optional overlay `compose.host.yaml` (`AMC_HOST_OVERLAY=on`) it reads the host's `/proc`,
the cgroup tree and Archon's workspaces, all mounted read-only, and Archon's cgroup through
`health.cgroupPath`. Sharing Archon's or the host's PID namespace stays rejected
([deploy-linux](deploy-linux.md#monitoring-archon-and-the-host)).

**Files on the host.** The deploy scripts keep these modes in the installation directory:

| File                          | Mode | Why                                                                                                                                                                                                 |
| ----------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.env`                        | 0600 | it may hold the GitHub tokens and Archon's identity value; the installer creates it so and every edit by the scripts keeps it                                                                       |
| `mission-control.config.json` | 0644 | it holds only SHA-256 hashes of 256-bit random sign-in tokens, and the container's non-root user must read the bind mount whatever user owns the file on the host                                   |
| `backups/`                    | 0700 | `deploy/backup.sh`, `update.sh` and `uninstall.sh` narrow it on every backup, also one an earlier version created                                                                                   |
| `backups/*.db`, `*.db.sha256` | 0600 | the database holds `ai_signing_key`, the key that signs AI OAuth codes and tokens; backups written before 0.2.0 keep their mode, so run `chmod 600 backups/*` once after updating from an older one |

The container itself is unchanged by the host overlay: it adds read-only mounts only.

**Supply chain.** Three direct runtime dependencies (hono, zod and the official MCP SDK server
package, which brings @modelcontextprotocol/core and the OpenTelemetry API), exact versions and a frozen lockfile, a
license check, the base image and CI tool images pinned by digest, Debian packages at exact
versions from a dated snapshot, release artifacts with SHA-256 checksums, an SBOM and a license
report (optional cosign signing: [releasing](releasing.md)), CI actions pinned by commit, gitleaks over the full history and a private-marker
check on every pull-request commit and every commit on `main`. A branch without a pull request is
not scanned by CI; run `bun run check:markers` before pushing it.

Report vulnerabilities privately through GitHub's security advisories for this repository.
