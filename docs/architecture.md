# Architecture

Archon Mission Control is one Bun/TypeScript service with an embedded SQLite database. It talks to
Archon only through Archon's versioned HTTP API and to GitHub only through its REST and GraphQL
APIs. It runs no coding agent and no workflow engine of its own: every piece of work is an Archon
workflow run.

```
 browser ──► web (Hono, server-rendered views, forms, /events)
 MCP client ─► ai (/mcp, /api/read/v1, amc mcp) ──► read-only tools ─┐
                │  ReadModel: realm-filtered reads ◄─────────────────┘
                ▼
   queue ◄──► orchestrator ──► ArchonClient ──► Archon HTTP API
     │            │   ▲
     │            │   ├── poller ──► GitHubClient ──► GitHub API
     │            │   └── CI monitor (reads only) ──► GitHubClient
     │            ▼
     │        scheduler (admission) ◄── health monitor ◄── /proc, cgroup
     ▼
   SQLite (dataDir/mission-control.db): queue, events, audit, intents, snapshots, decisions, reports, CI ledger, capacity
```

| Module             | Responsibility                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| `src/config`       | zod schema with safe defaults; secrets only from the environment                                         |
| `src/store`        | SQLite with numbered migrations; append-only `queue_events` and `audit_log`                              |
| `src/archon`       | typed client for the operations in [compatibility](compatibility.md); compatibility probe                |
| `src/github`       | read client plus a write allowlist; Draft rules and the Draft guard loop                                 |
| `src/ci`           | CI usage, blocked-verification ledger, probe and replay plan, efficiency advisor — reads only            |
| `src/queue`        | the single backlog: every change is a command that writes an event and the projection in one transaction |
| `src/scheduler`    | estimates, conflicts, admission (slots, host measurements, budgets), quota windows and strategy          |
| `src/orchestrator` | tick loop with a lease, intents, failure policy, mandates, decisions, completion reports                 |
| `src/health`       | `/proc` and cgroup reader, alert rules, recovery runbook                                                 |
| `src/metrics`      | evidence-based metrics with formula and sample size                                                      |
| `src/web`          | authentication, realm filtering, views, actions, client script                                           |
| `src/ai`           | read API v1 for AI assistants: contract, read-only tools, connections, OAuth, MCP and HTTP transports    |
| `mocks`            | mock Archon and mock GitHub on synthetic data for tests, demo and smoke test                             |

## Design decisions

**D1 — Archon's HTTP API is the only integration.** Archon exposes every needed read and action
over HTTP (`/api/openapi.json`). Its database schema moves between releases and is not a contract,
and Archon's plugin kinds (provider, chat, forge, workflow pack) cannot host a dashboard. A
compatibility probe runs every tick: a missing read path marks that data unavailable, a missing
action path disables that action, and an untested Archon version runs read-only until an operator
acknowledges it. The one database read is the operator-confirmed backup in the runbook, through a
read-only SQLite connection.

**D2 — Archon's own lifecycle.** Invoke = create a conversation and launch a workflow with a marker
line `mission-control-item: <id>`. Resume = Archon's resume of a failed run. Respond = approve,
reject or answer, only by an operator. Abandon = Archon's abandon, sent only after a complete
backup of the run (uncommitted patch, untracked files, a bundle of unpushed commits, its artifacts
and run record, with a SHA-256 manifest) was written to `dataDir/recovery/`; every resume and
every adopting launch needs the same backup, and a cancel tries it and goes ahead without one, so
the emergency path is never blocked. Runs are classified from Archon's facts only (active, waiting,
silent-but-alive, orphaned, unknown); only an orphaned one is ever recovered, and every resume,
abandon and adopt carries an idempotency key claimed with its intent.
Git only reads the worktree, at Archon's own path (a linked worktree's `.git` file holds an
absolute path); nothing runs `reset`, `clean`, `checkout` or `stash`, because `git stash create`
would write into Archon's repository. Adopt = the next launch of the item carries `adopt_run_id`,
so Archon continues in the earlier run's worktree and branch. Archon has no "pause a running run";
pausing a running item therefore cancels its run only after explicit confirmation, and the work is
adopted later. Owner-died runs are changed only by an operator unless
`orchestrator.recovery.autoAdopt` (default off) lets the orchestrator back up, abandon and
release an active item's run after `ownerDeadMinutes`, so the next launch adopts it.

**D3 — Persistence.** SQLite in `dataDir`, never under `/tmp`, `/var/tmp` or `/dev/shm` (refused at
start). State includes the mode, a lease, action intents, snapshots with provenance, decisions and
reports, so a restart resumes where it stopped.

**D4 — One queue, one write path.** The backlog UI, the orchestrator and the scheduler use the same
`Queue.apply` and the same queue view. Reordering changes priorities only; it never touches a run.

**D5 — Orchestrator.** One tick at a time per database (lease). Each tick: refresh snapshots,
reconcile intents (an action written before it is sent is resolved by reading Archon, never
re-sent blindly), sync items with their runs, raise decisions for gates, dead owners, stale runs,
other launchers (D19) and mandates (D20), then — only if autonomy is active — launch at most one
admitted item. Draft rules are not part of the tick (D18).
Modes: `disabled` (default), `timeboxed` (≤ `autonomy.maxTimeboxHours`, reverts to disabled),
`hours` and `continuous` (both explicitly confirmed), limited to `autonomy.allowedModes`. The
emergency stop halts launches, automatic resumes, the automatic `finish` answer (D20) and Draft
enforcement; operator actions on Decisions still go through.

**D6 — Admission.** See [resources](resources.md).

**D7 — Security.** See [security](security.md).

**D8 — UI.** Server-rendered Hono JSX, one small script for live-change notices and keyboard
drag-and-drop, no frontend framework. Every action is a plain form, so the UI works without
JavaScript. Charts are inline SVG.

**D9 — Host health.** See [operator manual](operator-manual.md#recovery-runbook).

**D10 — Metrics are derived and labelled.** From recorded events only; each shows its formula and
sample size and reads "no data" when nothing was measured. Reported cost (Archon run metadata
`total_cost_usd`, the provider's API-equivalent figure) is never mixed with billed cost, which comes
only from `billing.monthlyUsd`. No productivity or time-saved claims.

**D12 — CI verification is observed, never triggered.** Mission Control reads GitHub Actions and
never dispatches, re-runs or cancels a run; the write allowlist stays as in D7. A commit counts as
verified only when a run of the same workflow passed on that exact SHA. A job GitHub refused
(billing, quota, rate limit, outage recognised from the annotations of a job that never ran a
step, or under unrecognised wording; of a job that ran, only a lost runner or a storage quota) leaves the SHA UNVERIFIED in
the ledger (migration 2), and blocked CI is never shown or scheduled as passed. Recovery is a
replay plan the operator runs; costly or manual steps need a recorded confirmation first.

**D11 — Public-repository hygiene.** gitleaks over the full history, a private-marker check
(e-mail addresses, workspace and home paths, routable IPs, unknown hosts, hashed denylist), and a
license check that regenerates `THIRD_PARTY_LICENSES.md`.

**D13 — Distribution.** One image, versioned by `package.json`, built reproducibly (base by
digest, Debian snapshot at exact versions, frozen lockfile, `SOURCE_DATE_EPOCH`) with tini as PID
1, and a compose bundle whose POSIX `sh` scripts install, update with a database snapshot, roll
back to the previous image and snapshot, and uninstall without deleting data unless told to. CI
builds the artifacts with checksums, an SBOM and a license report, and publishes nothing
([releasing](releasing.md)). Operator commands (`amc validate`, `backup`, `restore`,
`audit-export`) run inside the image so they see the service's mounts and PID namespace; there is
no validation endpoint to secure. No sidecar: host health reads what the container can see.

**D14 — Read-only access is a configuration switch.** `access.readOnly` (default `true`) is
checked at the single Archon write path (`Orchestrator.act`), in `launchBlockers`, in
`autonomyActive` and `setMode`, before Draft rules and before issue creation. Allowing writes is
therefore a reviewed change to the mounted configuration, and enabling autonomy stays a separate
operator action — two keys. A persisted UI toggle was rejected: it would need a migration, an
expiry loop and a second activation path next to the autonomy controls.

**D15 — AI assistant access is one read-only contract behind standard MCP.** The read API v1
(`src/ai/contract.ts`) and its frozen tool registry are the single source for the HTTP read API,
MCP over Streamable HTTP, MCP over stdio and the dashboard's connection test; each tool reads
through `ReadModel`, so a connection is a viewer whose `projects` narrow the realm filter. The
official MCP TypeScript SDK (server package, Apache-2.0) provides both transports; its low-level
`Server` is used so every call, including invalid ones, passes through `ReadService` for
connection re-check, rate limit and one audit row. Connections live in migration 3 with hashed
static tokens; OAuth 2.1 uses predefined clients and HMAC-signed, unstored codes and tokens, so
reads write only the audit log. AI routes sit on the existing port and refuse non-loopback hosts
unless `ai.http.exposure` is `external`, or `internal` for exact allowlisted hosts, bearer reads
and token connections only, so a chat front end on the internal network needs no public setup
([Open WebUI](ai-openwebui.md)) — like D14, exposure is a reviewed configuration switch.
Rejected: `McpServer.registerTool` (it validates input before our handler, so invalid calls would
skip audit and rate limit), the v1 SDK monolith (about ten more runtime packages, among them
express), a hand-written JSON-RPC server, a second listener or sidecar (contradicts D13), OAuth
state tables (a write path), dynamic client registration and client ID metadata documents (an
anonymous registration surface, and new egress), and editable connections (revoke and recreate
instead, so a live credential never gains reach).

**D16 — Public HTTPS is a prepared, optional overlay; scheme trust is an explicit allowlist.**
Hosted assistants need a public `https` address. `compose.https.yaml` packages the TLS reverse
proxy that remote exposure already required (D15): Caddy, in Mission Control's network namespace,
forwarding only `/mcp` and the OAuth endpoints, with the consent sign-in behind Basic auth. It
serves nothing of its own, so it is not the AI sidecar D15 rejects, and D13's host-health rule is
untouched. The deploy scripts add it only with `AMC_HTTPS_OVERLAY=on`; its ports stay on loopback
until the operator changes `AMC_HTTPS_PUBLISH_ADDRESS`; `amc expose-check` verifies the setup
offline and, with `--url`, by GET probes. Forwarded headers are believed only from
`server.trustedProxies` and decide only the session cookie's `Secure` flag and `__Host-` name, not
addresses, hosts or identity (identity stays with `auth.proxy.trustedCidrs`). Rate limits stay in
the application. Rejected: edge rate limiting through a custom Caddy build (a plugin, a build
pipeline and a supply-chain surface for an off-by-default feature), a separate compose network
with a fixed subnet (an address the private-marker rule forbids, or one that cannot be
allowlisted), and a `server.publicUrl` next to `ai.http.publicUrl` (two keys that could disagree).

**D17 — The quota strategy is one more admission check that can only hold work back.**
`judge` (`src/scheduler/strategy.ts`) runs inside `admit` after every existing check and appends
reasons prefixed `strategy (<mode>)`; it never removes a reason, never launches and never reorders
by priority, except that in maximize mode a later admitted item that finishes before the nearest
reset may go before one that would not. So security, budgets, gates, Draft rules, operator
decisions and host limits keep precedence, launches still pass only through `tick`'s autonomy gate
or an operator's start, and the operator may override a hold that is only the strategy's
(audited), unless it is a GitHub Actions hold other than conservative mode's reserve:
`StrategyVerdict.paid` marks a start that could spend paid minutes, and `strategyOverridable`
(`src/orchestrator/planner.ts`), shared by the server and Backlog, refuses the override for it. Quota readings and the mode live in migration 4 (`quota_readings`, `strategy_state`);
manual entries and mode changes are audited. Only what the operator configured is judged:
without `quota.windows` or Actions enforcement no strategy context exists. Mission Control does
not guess instead: while a window or an owner's included Actions minutes is missing, a reason
prefixed `included usage not configured (` holds autonomous starts (`quota.holdUntilConfigured`,
default on); an operator's start skips it, as it skips a foreign launcher. A configured window
without a fresh reading is unknown and admits only light items. Enforced Actions minutes reserve
`quota.ciMinutesPerItem` for every running item of the owner, and a repository measured on larger
runners (billed outside the included minutes) holds its items. The only official source is the Claude Code status-line JSON, read from a file the
operator's documented status-line hook writes; other providers document no subscriber API, so
they are fed by manual entry. An exhausted window — a reading at 100 % or Archon's `usage_limit`
report, which names no window — holds every start until its reset and raises a `capacity`
decision; running work is never cancelled (D2), its worktree and branch are the checkpoint, and
after the reset the window is unknown until a fresh reading arrives. Rejected: a separate strategy
pass or second scheduler (a parallel engine, and a second queue view against D4), the mode in
configuration (the operator selects it on the dashboard), cancelling runs at exhaustion, an
automatic Archon `resume` after a reset (Archon resumes only failed runs), a separate auto-resume
switch (autonomy already authorises launches), and a plugin interface for sources (one source).

**D18 — The Draft guard is its own loop, and it writes only where provenance proves automation.**
`DraftGuard` (`src/github/guard.ts`) runs in the service process on its own `setTimeout` chain
(`actions.draftGuard.intervalSeconds`), with its own lease and state row (`draft_guard_state`,
migration 5). It needs neither Archon nor the tick: it lists open pull requests live from GitHub
(every page; a repository with more open pull requests than 20 pages hold fails the run), re-reads
each pull request and renews its lease right before a write, backs off
exponentially on failure (at most 15 minutes; a failed repository read backs off only that
repository, with its next read time persisted in the state row (`repo_backoff`, migration 7), the
loop keeps its interval for the others; a failed write backs off only its pull request, persisted
in `pull_backoff`, migration 10, until its head or Draft state changes or the write is no longer
needed), records a Draft restore only when a fresh read confirms it, and raises a `draft` decision from the second
failure without a success in between or when no run succeeded within
`actions.draftGuard.staleAfterMinutes`; both resolve on the next success. A failed read skips only
its repository or pull request; the run still guards the others and then counts as failed. A run
that only skipped backed-off repositories counts as neither failed nor succeeded while it read at
least one other repository; with nothing read it counts as failed. A run that outlives its lease TTL is treated as hung: the next run
takes a new lease token, and the hung run's renewal fails before a write, a decision or its
final record, so it writes nothing more: no failure, no counts, no decision, no per-repository backoff.
Under the emergency stop or `access.readOnly` it keeps reading and records how many governed pull
requests are not Draft, but writes nothing and raises no decision. A pull request is **governed**
only with positive provenance in Mission Control's own database: its head branch is in the
project's repository and is either the recorded `branch` of a work item Mission Control launched
(a launch intent that Archon accepted, or a run Mission Control launched or linked for the item),
or exactly the path below `worktrees/` in such a run's `working_path` (Archon checks a run's branch
out at `<root>/worktrees/<branch>`; a mere suffix match would tie a manual `login` branch to a run
on `feat/login`). It is
**ambiguous** when it only has hints — a `github.governedBranchPrefix` match, the worktree of an
Archon run Mission Control only observed, a work item that records the branch but was never
launched, or governed evidence on a fork head — and then gets a `draft` decision that lists the
evidence instead of a write. Without any of these it is **manual** and never touched. Audit entries
and decisions carry the evidence. Rejected: branch prefixes as the test (Archon also opens `feat/`,
`fix/` and `products/` branches, and the owner's own pull requests use them); the author login
(Archon and the owner may share one token, so it separates nothing); a marker in the pull request
description (no such marker exists in this code base, and anyone who can edit the description can
add or remove it); a sidecar container (D13); keeping the rules in `tick` behind `try/finally`
(still skipped by the Archon early return and the `ticking` flag, and still reading snapshots);
guard state in `snapshots` or `orchestrator_state` (one means polled data, the other would tie the
two leases together).

**D19 — One scheduler.** An autonomous action renews the orchestrator lease right before it is
sent and is refused, audited, when another instance holds it, so a tick that outlived its lease
sends nothing; operator actions stay lease-free. A launch intent is the launch claim: it is
inserted in an immediate transaction only while no other launch of the item is open and the item
is still queued. A tick skipped because the previous one has run longer than the lease raises an
`orchestrator-hung` decision that resolves when that tick finishes; no parallel tick starts. A
non-terminal run whose item marker names an item this database does not know raises
`foreign-item:<run>` and holds autonomous launches until it is dismissed or the run ends; a tick
whose runs list could not be read resolves none of them and launches nothing. Runs
without a marker in a configured project, open or started within
`orchestrator.competingLookbackHours`, come from another launcher (`outsideLaunches` in
`src/orchestrator/planner.ts`, read from the `runs` table): a `competingWorkflows` run is a hard
queue blocker for its project, a `mergeWorkflows` run is only reported, and any other run
(`holdForeignLaunches`) holds autonomous starts in its project only; an operator may still start
there. Their decisions (`competing:`, `merge-outside:`, and, only while autonomy is active,
`foreign-launcher:`) are one per project (and workflow), keyed by the run that opened them because
a key is never raised twice, and resolve once the lookback holds no such run. Mission Control never
launches a listed workflow, never triggers Archon's queues and never reads or writes pack state.
Rejected: a unique partial index for the claim (a migration for what one statement does); binding
operator actions to the lease (it would change shipped behaviour); reading pack state over HTTP
(only the `archon state` CLI exists, and D1 makes the HTTP API the only integration); disabling
trigger bindings from Mission Control (it never changes Archon). Residual: two processes may each
create an Archon conversation before the claim; the launch that loses it points the item back at
the winner's conversation and raises `unused-conversation:<conversation>` (category `recovery`).

**D20 — Mission Control is the only dispatcher, and no chat is part of it.** Before D20 the
autonomy that moved from one approved workstream to the next was a chat agent session: it
launched with the Archon CLI, waited in background shell loops, ran a watch script per run, and
ended with its session, a container restart or a usage limit. Now the tick does all of it from
the database (D3, D5, D19): it launches only queued, unpaused items of its own backlog, detects
completion from Archon's run list and run detail, writes the completion report and starts the
next item in the same tick, and re-reads everything after a restart. Four rules complete it
([dispatcher](dispatcher.md)). _Mandates_: each project's `mandate.restrictedKeywords` refuse an
item and `confirmKeywords` hold it for an operator, found as whole words in its title and body;
rules `amc import-legacy` stored without restricted keywords hold every item of the project; the
reason is a queue blocker for operator starts too, and a `mandate` decision explains it.
_Gates_: every gate is an operator decision with its options, except that on a run Mission
Control launched, while autonomy is active, a gate offering `ready` and `finish` is answered
`finish` once per occurrence — nothing else is ever answered. _GitHub's budget_: one client per
process, so the poller, the CI monitor, the Draft guard and the orchestrator share one
rate-limit hold (a 429, or a 403 with rate-limit headers or wording; until GitHub's reset or
`retry-after`, else a backoff from one to 15 minutes); launches wait during it and below
`github.apiReserve` when the limit exceeds it, and a run that failed on the limit keeps its item active and is resumed
after a doubling backoff instead of failing it. _Publishing_: a push GitHub refused for the
`workflow` scope is never resumed; its decision lists the manual steps, and Mission Control never
pushes. Status reports are an opt-in issue comment through the write allowlist. Rejected: a
semantic or model-based mandate matcher (not explainable, and no model runs here); answering
`ready` or any other option (D7); persisting the rate-limit hold (GitHub re-states it on the
first request after a restart, at no cost); automatic publish recovery with another credential
(a second identity with the `workflow` scope, against D7); a watcher per run (it multiplies
GitHub requests and dies with its session).

**D21 — An instance-wide decision names no project, repository, run or error.** A decision with
no project, item or run (the Draft guard failing or stale, a hung tick, the GitHub rate-limit hold,
an exhausted quota window) is shown to users of every realm and to every AI connection, so its
title, text and evidence carry only what every realm may read: counts, times, window labels and a
link to the page that holds the detail. That page filters the detail per user: the Draft guard
card shows each user the rows of their repositories and withholds the run-level error from a user
who cannot see every project, saying which of their repositories it concerns
(`last_error_repos`, migration 8); Capacity & strategy names the run behind a usage-limit report
only to a user who may see it. Migration 8 rewrites the text of such decisions raised before it
and marks a guard error already stored as `unrecorded`.
Rejected: one decision per project for a guard failure (one failure
of one instance-wide loop would become several decisions that all resolve on the same success,
and a run-level error belongs to no project); filtering a decision's text at render time (it is
free text, so the filter would have to parse errors it did not write).

**D22 — What spans realms is read per reader, from structure, not text.** A reason an item waits
(`src/scheduler/reason.ts`) that names other work — a dependency, its external CI head, a
conflicting running item, the item capacity is reserved for or maximize mode prefers — carries
that work's project and a redacted text ("waits for an item you cannot see"); one that quotes a
GitHub owner's Actions figures carries every project of that owner. `ReadModel.queueView`
redacts per reader, so Backlog, the item page, Capacity, `/api/queue` and every read tool agree,
and the item trace shows such a dependency in a queue command the same way. An operator's refused
start and its override audit are read by everyone who sees the item, so they name only work of
the item's project. The Actions budget alert is a decision of its owner (`owner`, migration 9),
not of a project, and is shown only to a reader who sees every project of that owner, the rule
`get_capacity` reports as `hidden`. Rejected: one budget alert per project (each would still carry
the owner's figures); keeping cross-realm references out of reasons for everyone (a reader of
both realms would lose what the item waits for); filtering reason text at render time (D21).

**PR hygiene is computed from snapshots and never writes.** The poller reads branch tips and
GitHub compare results for open PR heads (cached per SHA pair, refreshed when heads change or
every ten minutes); classification runs at read time for the view and `get_pr_hygiene`. The
suggested `gh`/`git` commands are built only from PR numbers, hex SHAs and the configured
repository; the write allowlist is unchanged.

The recommended priority is computed by Mission Control from traceable Archon, GitHub and operator
inputs and labelled as such; Archon has no priority API.
