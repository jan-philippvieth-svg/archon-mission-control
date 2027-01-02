# Changelog

All notable changes to Archon Mission Control are documented in this file. The format is based
on Keep a Changelog 1.1.0, and this project follows Semantic Versioning 2.0.0. Each entry names
the pull requests it came from.

## [Unreleased]

### Added

- **Local AI with Open WebUI** (optional): a locally hosted model in Open WebUI answers questions
  about the projects by calling the fourteen read-only MCP tools; no data goes to an external AI
  provider. `ai.http.exposure: "internal"` with a required `ai.http.internalHosts` allowlist of
  exact Host values answers `/mcp` and `/api/read/v1` to token connections on the internal
  network, unproxied, with OAuth and the dashboard unchanged; `amc validate` warns about it and
  `amc expose-check` reports it as not public. The guide covers per-group connections, the
  system prompt, an optional Docker Compose test stack, egress checks, diagnosis and rollback
  ([Local AI with Open WebUI](docs/ai-openwebui.md)).

## [0.2.0] - 2027-01-01

Autonomous operation, built and left switched off: updating activates nothing. `access.readOnly`
stays `true`, autonomy stays disabled, and every new setting defaults to off or to holding work.
Updating from 0.1.0 (commit `94cde01`):
[backup, restore and updates](docs/backup-restore-update.md#updating-an-installation-built-from-a-source-checkout).

### Added

- **Draft guard as its own loop** with its own timer, lease and state, independent of Archon and
  of the orchestrator tick. It lists open pull requests live, re-reads each one before a write,
  backs off on failure, raises a decision when it keeps failing or goes stale, and has a card on
  the Operator page ([#7]). A failed read backs off only its repository, and that backoff is kept
  in the database across restarts and lease changes ([#18], [#19]). The card lists every
  configured repository the reader may see, as ok, stale, failing or never read ([#18], [#19]).
- **One scheduler**: autonomous actions renew the orchestrator lease right before they send; an
  atomic launch claim lets two processes on one database launch an item once; a tick that outlives
  its lease raises an `orchestrator-hung` decision ([#8]).
- **Other launchers are held, not raced**: a run whose item marker names an unknown item, a run of
  a competing workflow (`archon-build-queue` by default) and, while autonomy is active, an
  unmarked run in a governed project each hold autonomous starts and raise a decision; runs of a
  merge workflow (`archon-merge-queue`) raise a decision only ([#8]).
- **Backups before interventions**: every cancel and abandon first backs up the run's uncommitted
  work into the data volume; `orchestrator.recovery.autoAdopt` (off) recovers runs whose owner
  died; a launch that lost its claim after creating a conversation raises a decision ([#9]).
- **Recovery**: every run is classed as `active`, `waiting`, `silent-but-alive`, `orphaned`,
  `unknown` or `ended`, with evidence, on the new Recovery page, the Developer and run pages and
  in `list_active_runs`. The backup before an intervention is complete: patch, untracked files, a
  git bundle of unpushed commits, the run's artifacts, the run record and a manifest with the
  SHA-256 of every file. Idempotency keys prevent a second continuation of a run. A confirmed
  Recover action resumes, or abandons and adopts, and every recovery action is logged and readable
  through the new read-only tool `get_recovery_log`, the fourteenth ([#21]).
- **Monitoring Archon and the host**: `health.cgroupPath` names Archon's cgroup; CPU, memory, disk,
  PID limits and zombies are shown for Archon's cgroup and the host, each labelled with its source,
  on the Host health page and in `get_host_health`; `amc validate` checks `host.cgroup`; the
  opt-in overlay `compose.host.yaml` (`AMC_HOST_OVERLAY=on`) mounts `/proc`, the cgroup tree and
  Archon's workspaces read-only ([#10]).
- **Holding at the included usage**: the Actions minutes of running items are reserved;
  repositories that ran larger-runner jobs are held; with `quota.holdUntilConfigured` (default
  `true`) autonomous launches wait until included usage is configured; `amc validate` gains a
  `quota.official` check ([#11]).
- **`amc import-legacy`** imports a file-kept backlog listed in a manifest as paused items,
  resolved operator decisions and unverified CI entries, with a dry run; idempotent ([#12]).
- **The only dispatcher**: per-project mandates (`projects[].mandate`) refuse or hold items at
  launch; every gate becomes an operator decision, except the Draft exit gate of a run Mission
  Control launched, which it answers with `finish` while autonomy is active; one GitHub client
  per process with a rate-limit hold and a reserve (`github.apiReserve`, 500); a push refused for
  the `workflow` scope becomes a decision with the manual steps; opt-in status reports to a
  status issue (`actions.statusReports`, off) ([#13]).
- **Item trace page** `/items/:id`: an item's queue events, decisions, Archon intents, runs,
  reports and audit rows in one timeline, and why it does not start now ([#14]).
- **End-to-end tests of the operator controls** (pause, resume, time box, operating hours,
  continuous mode, emergency stop) and the dispatcher ([#14]).
- **`amc sessions list` and `amc sessions revoke`** with a token-rotation runbook ([#16]).
- **Staged activation guide** [docs/activation.md](docs/activation.md): stages, owner approvals,
  drills, acceptance checks and rollbacks; `amc activation approve` records an approval in the
  audit log and changes nothing else ([#17]).
- **Update runbook** for an installation built from a source checkout at `94cde01`, with its
  rollback and a rehearsal on a copy ([#16], [#23]).
- **Known operational limits** in [troubleshooting](docs/troubleshooting.md#known-operational-limits)
  ([#18]).

### Changed

- The Draft rules act only on pull requests Mission Control's database ties to a run or item it
  launched (provenance). A branch prefix alone is a hint: such pull requests get a decision and no
  write, and pull requests without provenance are never touched. `github.governedBranchPrefix`
  also accepts a list ([#7]).
- Launches wait while a GitHub rate-limit hold is active or fewer than `github.apiReserve` core
  requests remain, also under the default configuration ([#13]).
- Operator abandon requires a backup ([#9]); every resume and adopting launch requires the
  complete backup too, so an installation without the read-only worktree mount resumes and adopts
  nothing ([#21]). Backups are kept under `recovery/<run>/<UTC stamp>/` ([#9]).
- Time an item spends paused or deferred no longer counts as aging ([#14]).
- The decision list reads "done by Mission Control" for finished autonomous actions, "resolved
  by" for answered ones and "waiting" only for open operator decisions ([#18]).
- `get_host_health` gains scope labels and host PID figures, and `list_active_runs` gains each
  run's class and evidence; existing fields keep their meaning ([#10], [#21]).
- The database schema moves from version 4 to 10: migrations 5 to 10 add the Draft guard's state,
  the import record and the owner of an Actions budget alert, and rewrite stored decisions that
  named another realm's work ([#7], [#12], [#19], [#20], [#22]).
- The `deploy/` scripts pass the operator's `compose.override.yaml` (or `.yml`) as the last
  compose file and print the files they use; `AMC_COMPOSE_OVERRIDE=off` in `.env` leaves it out.
  Every documented manual recreate names its compose files, the override last ([#18], [#23]).
- Version 0.2.0 ([#16]).

### Fixed

- A stop engaged mid-tick now also stops the automatic abandon: autonomy and the emergency stop
  are re-read before every autonomous Archon action ([#14]).
- A Draft gate Archon still lists five minutes after an accepted `finish` becomes an operator
  decision; a paid-usage hold names its cause and what lifts it; the strategy radios sit beside
  their labels ([#14]).
- The backup's git reads stop after 30 seconds and fail by name; a resumed run that fails again
  raises a new failure decision; the emergency stop shows its own actor and time; the manual quota
  entry fields sit on separate lines ([#17]).
- One failing repository no longer delays the Draft guard's other repositories, and a guard run
  that lost its lease records nothing ([#18]).
- A Draft guard run whose only errors were backoff skips no longer counts as a failure ([#19]).
- The `deploy/` scripts no longer drop `compose.override.yaml`, which could cost an installation
  its network attachment to Archon on update; the defect dated from 0.1.0 ([#23]).
- Documentation: the read-tool count, what `update.sh` does with a healthy current version, and
  bare `docker compose up -d --force-recreate` commands that dropped the host overlay ([#17],
  [#18]).
- Release review findings R1–R4 ([#24]):
  - R1: `amc restore` copies the backup next to the database, syncs and verifies it (SHA-256 and
    SQLite's integrity check) and renames it into place only then. A restore that fails, for
    example on a full disk, leaves the database byte-identical and removes the copy; before, a
    partial copy could stay as the database. `restore.sh` and `rollback.sh` tell the operator to
    start the service only when `amc` reports the database unchanged, and otherwise to check the
    database and `pre-restore/` first; a rollback to 0.1.0 still restores with 0.1.0's unverified
    copy.
  - R2: `update.sh` keeps the rollback target an earlier update recorded until `rollback.sh` or
    `--confirm` on a healthy version resolves it; before, an update after a failed one could
    overwrite it with the failed version.
  - R3: PR hygiene no longer lists a check GitHub never ran (billing or budget) as failing too.
  - R4: the Overview and Management figure "needs decision" is now "backlog items awaiting
    decision": it counts backlog items, not open operator decisions.
- `update.sh --build` could build the new version under the current version's tag when the
  target version did not reach Docker Compose, for example through a `sudo docker` wrapper, so a
  rollback ran the new application. The scripts now build and pull with an explicit tag,
  `update.sh` refuses to build onto the running version's tag and records its image ID in
  `.amc-state/previous-image-id`, and `rollback.sh` points the tag back to that ID, checks that
  the container runs it, and stops before the restore when the image is gone ([#24]).
- The Draft guard recorded a refused `convertPullRequestToDraft` as restored: GitHub answers it
  with HTTP 200 and GraphQL errors, which the client dropped, so the audit said `ok`, Decisions
  said "Restored Draft" and the mutation repeated every interval. A restore now counts only when
  GitHub answers `isDraft: true` and a fresh read shows the pull request Draft; otherwise it is
  audited `failed` with GitHub's error, and the pull request backs off on its own (migration 10)
  ([#24]).
- Archon 0.13.2 sends a select gate's options as objects (`{id, label, does, value: {…}}`), which
  Mission Control read as no options: the automatic `finish` never fired, Decisions offered no
  choices, and a manual answer went out without `choose` and was refused with HTTP 400. Options
  are now read by id from that shape and the earlier ones, an unknown shape is logged; the
  automatic answer stays exactly `choose: ["finish"]` at a gate offering `finish` and `ready`;
  Decisions offers the options and sends the chosen id, checked against the gate; and
  `amc validate` gains the read-only `archon.contract` check ([#24]).

### Security

- Rotating a sign-in token can end the old sessions (`amc sessions revoke`, audited); database
  backups are written `0600` in a `0700` directory, because the database holds the key that signs
  AI OAuth codes and tokens ([#16]).
- Decisions that belong to no project carry only counts, times and a link; they no longer name
  another realm's repositories, errors or runs, and migration 8 rewrites those already stored. The
  Capacity page shows a usage-limit run only to readers who may see it ([#20]).
- Waiting and admission reasons that name another realm's item read "waits for an item you cannot
  see", and the Actions budget alert is shown only to readers of every project of its owner
  (migration 9) ([#22]).
- Tests prove that the AI connectors (MCP over stdio and HTTP, OAuth and static tokens, the read
  API) stay read-only while autonomy is active ([#15]).
- `WRITE_ALLOWLIST` gains one entry, a comment on a status issue, used only when
  `actions.statusReports` is on; merge, ready, release, deployment and dispatch stay absent
  ([#13]).

### Known operational limits

These are documented and not removed by this release.

- **GitHub's secondary rate limit** can fail a step of an Archon run that does not retry it.
  Mission Control holds its own requests and launches while a limit is in force and resumes runs
  that failed on it within `orchestrator.failurePolicy.maxAutoResumes`
  ([troubleshooting](docs/troubleshooting.md#known-operational-limits)).
- **Draft-only deliver override**: if an Archon workflow's deliver step marks its pull request
  ready, keeping it Draft needs a local override of that step, compared with upstream after every
  Archon update; the Draft guard restores Draft on governed pull requests only on its next run
  ([troubleshooting](docs/troubleshooting.md#known-operational-limits)).
- **Deferred chat dispatch**: a workflow invoked from an Archon chat turn that a background
  notification woke starts only with the next user message; Mission Control never uses the chat
  route ([troubleshooting](docs/troubleshooting.md#known-operational-limits)).
- **Archon's `workflow abandon` discards uncommitted work**: it removes the run's worktree and
  keeps only the branch. Mission Control backs up before its own abandon, and needs the read-only
  worktree mount to do so ([operator manual](docs/operator-manual.md#recover-the-resume-check),
  [deploy-linux](docs/deploy-linux.md#reading-archons-worktrees-for-backups)).
- **The deploy scripts now honour `compose.override.yaml`**: an override the 0.1.0 scripts left
  out now applies to every script run, including `uninstall.sh`. `94cde01`'s scripts still drop
  it, so roll back from 0.2.0 with 0.2.0's `rollback.sh`, and check a copy's override before a
  rehearsal ([backup, restore and updates](docs/backup-restore-update.md)).
- **The Draft guard's write token needs Contents: Read and write**: GitHub refused
  `convertPullRequestToDraft` to a fine-grained token with Pull requests: Read and write alone
  (`FORBIDDEN: Resource not accessible by personal access token`); with Contents: Read and write
  added, activation drill 3a restored Draft. Contents: Read and write lets the token push, so use a
  Mission Control-only token, or leave `actions.enforceDraft` off
  ([GitHub authentication](docs/github-auth.md#the-draft-guards-write-path), [#24]).
- The Backlog's ↑/↓ moves an item past all neighbours with the same priority ([#14], [#17],
  [#18]).

## 0.1.0 - 2027-01-01 (never tagged)

The first implementation, pull requests [#1] to [#6]. It was never tagged or released; an owner
may have installed it from a source checkout at commit `94cde01`, where `package.json` says
`0.1.0`.

### Added

- **Dashboard** for all projects with Overview, Management, Developer and Operator views,
  backlog, host health with an operator-confirmed recovery runbook, decisions, activity, run pages
  and completion reports; every block names its source and fetch time ([#1]).
- **One backlog** shared by the UI, the orchestrator and the scheduler, with recommended versus
  manual priority and an append-only history ([#1]).
- **Orchestrator**, disabled by default, with time-boxed, operating-hours and confirmed continuous
  modes and an emergency stop; it invokes, resumes, responds to, abandons and adopts Archon runs
  through Archon's HTTP API ([#1]).
- **Resource-aware admission**: slots per task class, PID headroom, zombies, memory, CPU and disk
  reserves, conflicts and aging; it refuses new starts and never kills running work ([#1]).
- **Governance**: local, token or proxy sign-in, roles, realm separation on the server, CSRF,
  read-only GitHub by default with a write allowlist, opt-in Draft restore and closing-keyword
  rewrite ([#1]).
- **CI & limits view**: GitHub Actions usage and budgets, a ledger of CI that GitHub refused to
  run, kept unverified until a run passes on that exact commit, a replay plan and an efficiency
  advisor; Mission Control never dispatches, re-runs or cancels a run ([#2]).
- **Distribution**: `access.readOnly` (default `true`), configuration validation, Archon detection
  through its API, `amc validate`, `backup`, `restore` and `audit-export`, a hardened image, a
  compose bundle with `install`, `update`, `rollback`, `backup`, `restore` and `uninstall`
  scripts, and release artifacts built in CI and published by nobody ([#3]).
- **AI assistant access**: a versioned read API and MCP server (stdio and Streamable HTTP) with
  per-connection project scopes, expiry, revocation, OAuth 2.1 for remote clients, redaction and
  an audit entry per call; loopback only by default ([#4]).
- **HTTPS readiness**: `server.trustedProxies` for secure session cookies behind a TLS proxy,
  `amc connection create|list|revoke|test`, the prepared and disabled Caddy overlay
  `compose.https.yaml` with `amc expose-check`, and the PR hygiene view and tool ([#5]).
- **Quota windows and strategy**: AI subscription windows, Actions minutes and host headroom in
  admission, with the modes `conservative`, `balanced` and `maximize-included-usage`, a Capacity
  page and the `get_capacity` tool ([#6]).

[0.2.0]: https://github.com/jan-philippvieth-svg/archon-mission-control/releases/tag/v0.2.0
[#1]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/1
[#2]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/2
[#3]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/3
[#4]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/4
[#5]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/5
[#6]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/6
[#7]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/7
[#8]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/8
[#9]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/9
[#10]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/10
[#11]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/11
[#12]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/12
[#13]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/13
[#14]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/14
[#15]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/15
[#16]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/16
[#17]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/17
[#18]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/18
[#19]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/19
[#20]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/20
[#21]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/21
[#22]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/22
[#23]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/23
[#24]: https://github.com/jan-philippvieth-svg/archon-mission-control/pull/24
