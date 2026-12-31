# Security concept

**Operation.** Default is local: no login, loopback only, refused on any other address. On a
server use `token` sign-in or an authenticating reverse proxy (`proxy`), and publish the port on
loopback behind TLS.

**Authentication.** Token mode stores only SHA-256 hashes of sign-in tokens in the configuration
and only SHA-256 hashes of session tokens in the database. The session cookie is `HttpOnly`,
`SameSite=Strict`, and `Secure` over HTTPS. Proxy mode trusts identity headers only from
`auth.proxy.trustedCidrs`.

**Authorisation.** Roles viewer < developer < operator. Every POST needs the operator role and a
CSRF token, and is checked on the server. Instance-wide controls (mode, emergency stop, version
acknowledgement, cancelling launched runs, database backup) need an operator whose realms cover
every configured project.

**Per-project permissions and realm separation.** Each project has a realm (for example `private`
and `business`). Users see only their realms; all reads — pages, JSON, metrics, activity, audit —
are filtered on the server, and actions on items, runs or decisions of another realm are refused.

**GitHub.** Read-only token by default; a separate write token only for explicitly enabled
actions; a write allowlist without merge, ready-for-review, releases, deployments, workflow
dispatch, re-runs or run cancellation ([github-auth](github-auth.md)).

**Never:** merge, mark a PR ready, publish, deploy, answer a gate, bypass a check, or restart or
reconfigure a host. Draft rules keep governed PRs as Drafts and rewrite closing keywords to
"Refs" when enabled.

**Credentials** come only from environment variables or files (`*_FILE`). They are registered at
start and redacted from every log line and audit entry, together with common token patterns.
A test checks that no secret appears in pages, the database or logs.

**Audit.** Every operator action, every Archon action and GitHub write, failed sign-ins and
requests refused for lack of the operator role are written to an append-only audit table (database triggers block updates and deletes).
Queue changes have their own append-only history.

**Web hardening.** Strict Content-Security-Policy (no inline scripts or styles), `X-Frame-Options:
DENY`, `nosniff`, `no-referrer`.

**Container.** Non-root user, read-only root file system, `init: true`, state on a volume.

**Supply chain.** Two runtime dependencies (hono, zod), exact versions and a frozen lockfile, a
license check, CI actions pinned by commit, gitleaks over the full history and a private-marker
check on every pull-request commit and every commit on `main`. A branch without a pull request is
not scanned by CI; run `bun run check:markers` before pushing it.

Report vulnerabilities privately through GitHub's security advisories for this repository.
