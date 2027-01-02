# Archon Mission Control

A cross-project dashboard and governed orchestrator for [Archon](https://github.com/coleam00/Archon).
It attaches to an existing Archon and GitHub through their public HTTP APIs, shows what every
workflow, pull request and CI run is doing, and — only when an operator switches it on — starts,
resumes and recovers Archon's own workflows from one prioritised backlog.

- **Dashboard** for all projects: runs by state, current step, PRs, commits, issues, CI, milestones,
  operator decisions, reported cost and tokens, an activity feed and completion reports. Every
  block names its source and fetch time; stale or unavailable data is marked, and numbers that were
  never measured read "no data".
- **Views** for management (status, delivered work, cost trend, risks, metrics), developers (runs,
  errors, CI, artifacts, run classes and the recovery log, PR hygiene: which open PRs are integrated, superseded,
  duplicates or stack bases, with evidence and commands it never runs itself) and operators (mode, limits, priorities, permissions,
  emergency stop, audit history).
- **One backlog** shared by the UI and the orchestrator: ↑/↓ buttons and keyboard drag-and-drop,
  pin, pause, defer, dependencies, Mission Control's recommended priority with its reasons versus
  the manual priority, and an append-only change history.
- **Resource-aware admission**: slots per task class, PID headroom, zombies, memory, load,
  conflicts between work items, aging so nothing starves. It refuses new starts; it never kills
  running work.
- **Host process health**: PID headroom (`pids.current`/`pids.max`), zombies by command and age, a
  check that PID 1 is an init that reaps, memory, CPU and disk, history, and an operator-confirmed
  recovery runbook. By default it measures Mission Control's own container; the optional host
  overlay lets it watch Archon's cgroup and the host, each figure labelled with its source.
- **Recovery**: every run is classed (active, waiting, silent-but-alive, orphaned, unknown).
  Abandon, resume and adopt are refused without a complete, hashed backup of the run's work; a
  cancel is never blocked and records its backup or why there is none.
- **Capacity**: AI quota windows, GitHub Actions minutes and host headroom, with a selectable
  strategy that holds autonomous work at the included usage rather than paying for more.
- **AI assistant access**: ChatGPT, Claude and any MCP client can read project state through
  fourteen read-only tools over MCP (stdio or Streamable HTTP) or a plain read API:
  `list_projects`, `get_project_status`, `list_active_runs`, `get_run_progress`, `get_backlog`,
  `get_pending_decisions`, `get_recent_reports`, `get_host_health`, `get_resource_usage`,
  `get_ci_status`, `get_capacity`, `get_autonomy_status`, `get_recovery_log` and
  `get_pr_hygiene`. Connections have project scopes, an expiry and immediate revocation; text is
  redacted and every call is audited ([AI integrations](docs/ai-integrations.md)). A local model
  in Open WebUI can use them too, over your internal network, with no external AI provider
  ([Open WebUI](docs/ai-openwebui.md)).

## Safety defaults

- **Read-only.** `access.readOnly` is `true` unless you set it to `false`: no write to Archon or
  GitHub, and a banner says so.
- **Autonomy off.** The orchestrator starts nothing until an operator enables a mode in the
  Operator view, and only once writes are allowed. Switch it on stage by stage with the owner's
  approval: [staged activation](docs/activation.md).
- **Never merges.** Mission Control never merges, marks a pull request ready, publishes, deploys or
  restarts a host. The only gate it answers itself is the Draft exit gate of a run it launched,
  always with `finish`, so the pull request stays Draft; every other gate goes to an operator.
- **AI access is read-only** and local by default; public HTTPS is a prepared overlay that stays
  off ([go public over HTTPS](docs/https-exposure.md)).

| Overview                                                      | Backlog                                                        |
| ------------------------------------------------------------- | -------------------------------------------------------------- |
| ![Overview](docs/screenshots/overview-desktop-1920x1080.png)  | ![Backlog](docs/screenshots/backlog-desktop-1920x1080.png)     |
| **Host health**                                               | **Operator**                                                   |
| ![Host health](docs/screenshots/health-desktop-1920x1080.png) | ![Operator](docs/screenshots/operator-desktop-1920x1080.png)   |
| **CI & limits**                                               | **CI & limits (mobile)**                                       |
| ![CI & limits](docs/screenshots/ci-desktop-1920x1080.png)     | ![CI & limits, mobile](docs/screenshots/ci-mobile-390x844.png) |

Screenshots show the built-in demo on **synthetic data** (mock Archon, mock GitHub, simulated host
metrics). CI captures every view at 1920×1080 and 390×844 as the `screenshots` artifact.

## Install next to your Archon

Mission Control runs in Docker next to an Archon that already runs, or with Bun on the Archon host
([local install](docs/install-local.md)). The `deploy/` scripts call `docker`: run them as a user
in the `docker` group, or through a `docker` wrapper around `sudo docker`
([docker that needs sudo](docs/deploy-linux.md#docker-that-needs-sudo)).

- **From a release bundle** (`archon-mission-control-0.2.0.tar.gz`, the image archive and
  `SHA256SUMS`): verify the checksums, unpack, and run
  `./deploy/install.sh --image-archive ../archon-mission-control-0.2.0-image.tar --no-start`. The
  [Quickstart](docs/quickstart.md) walks through it.
- **From a source checkout**: `git clone` this repository and run
  `./deploy/install.sh --build --no-start` ([Linux server deployment](docs/deploy-linux.md)).

Then set the Archon URL and a read-only GitHub token in `.env`, start it with `docker compose up -d`,
sign in with the printed operator token at `http://127.0.0.1:4310`, and run
`docker compose exec mission-control amc validate`. Nothing is installed into Archon. Teams
running it under change management: [Enterprise installation guide](docs/enterprise-installation.md).

### Updating an earlier installation

`./deploy/update.sh --version 0.2.0` with `--image-archive FILE` (release bundle) or `--build`
(source checkout) backs up the database, records the previous version and runs the new one;
`./deploy/rollback.sh --yes` returns to both. The update activates nothing. An installation built
from a source checkout at commit `94cde01` (0.1.0, never tagged) follows its own runbook, with a
rehearsal on a copy first: [backup, restore and updates](docs/backup-restore-update.md#updating-an-installation-built-from-a-source-checkout).
What changed is in the [changelog](CHANGELOG.md).

## Try the demo

```sh
git clone https://github.com/jan-philippvieth-svg/archon-mission-control.git
cd archon-mission-control
bun install --frozen-lockfile
bun run demo          # open http://127.0.0.1:4310
```

Requires [Bun](https://bun.sh) 1.4.2 or newer. The demo never contacts a real Archon or GitHub.

## Documentation

| Topic                                                      |                                                                                                     |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| [Quickstart](docs/quickstart.md)                           | release → `.env` → `docker compose up -d` → UI → `amc validate`                                     |
| [Enterprise installation](docs/enterprise-installation.md) | sizing, egress, TLS and SSO, RBAC, tokens, backup/DR, upgrades, audit, hardening, change management |
| [Changelog](CHANGELOG.md)                                  | what each release added, changed and fixed, and its known operational limits                        |
| [Releasing](docs/releasing.md)                             | artifacts, reproducibility, checksums, tagging, optional signing and GHCR publishing                |
| [Architecture](docs/architecture.md)                       | components, data flow, design decisions                                                             |
| [Requirements](docs/requirements.md)                       | what is covered and how it is verified                                                              |
| [Compatibility](docs/compatibility.md)                     | Archon versions, interfaces used, GitHub                                                            |
| [Local install](docs/install-local.md)                     | Bun on the Archon host                                                                              |
| [Linux server deployment](docs/deploy-linux.md)            | Docker Compose and systemd                                                                          |
| [Connecting Archon](docs/connect-archon.md)                | URLs, authentication, projects                                                                      |
| [GitHub authentication](docs/github-auth.md)               | least privilege, fine-grained tokens, the `workflow` scope                                          |
| [Configuration](docs/configuration.md)                     | every setting and environment variable                                                              |
| [User manual](docs/user-manual.md)                         | reading the views                                                                                   |
| [Operator manual](docs/operator-manual.md)                 | modes, backlog, decisions, capacity, CI budgets, blocked verification, emergency stop, runbook      |
| [Importing a file-kept backlog](docs/import-legacy.md)     | `amc import-legacy`: manifest, dry run, what is created, idempotency                                |
| [The only dispatcher](docs/dispatcher.md)                  | mandates, the `finish` gate, GitHub rate limits, watch.sh replacement, cutover from chat sessions   |
| [Staged activation](docs/activation.md)                    | from read-only to continuous: stages, owner approvals, drills, acceptance checks, rollbacks, tests  |
| [Resources](docs/resources.md)                             | admission control, enforced vs advisory limits                                                      |
| [Capacity and strategy](docs/capacity.md)                  | quota windows and sources, demand, strategy modes, exhaustion and resume                            |
| [Backup, restore, updates](docs/backup-restore-update.md)  | deploy scripts, rollback, what a backup contains                                                    |
| [Security](docs/security.md)                               | security concept                                                                                    |
| [AI integrations](docs/ai-integrations.md)                 | connecting Claude, ChatGPT and other MCP clients; tested and untested paths                         |
| [Local AI with Open WebUI](docs/ai-openwebui.md)           | optional: Open WebUI and a local model, internal exposure, per-group connections, system prompt     |
| [Read API](docs/ai-read-api.md)                            | the fourteen read-only tools, envelope, pagination, errors, versioning                              |
| [AI security](docs/ai-security.md)                         | threat model, prompt-injection hardening, remote exposure behind TLS                                |
| [Go public over HTTPS](docs/https-exposure.md)             | optional Caddy overlay for hosted AI clients, `amc expose-check`, rollback                          |
| [Troubleshooting](docs/troubleshooting.md)                 | zombies, `workflow` scope, `/tmp`, billing, quota resets, cookies behind a proxy, `expose-check`    |
| [Licenses](docs/licenses.md)                               | dependencies, image and CI tools                                                                    |

## Development

```sh
bun run lint && bun run format:check && bun run typecheck
bun run test            # unit and integration tests against mocks
bun run test:e2e        # Playwright: the UI drives the orchestrator
bun run check:licenses && bun run check:markers
sh tests/deploy/run.sh  # deploy scripts against a stub docker
bun run release -- --bundle-only   # the compose bundle into dist/release/
```

Everything in this repository is public. Tests and examples use only synthetic data; the
private-marker check and gitleaks run in CI.

## License

MIT — see [LICENSE](LICENSE). Third-party licenses: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)
and [docs/licenses.md](docs/licenses.md).
