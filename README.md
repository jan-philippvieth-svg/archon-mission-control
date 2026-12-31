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
  errors, CI, artifacts, recovery history) and operators (mode, limits, priorities, permissions,
  emergency stop, audit history).
- **One backlog** shared by the UI and the orchestrator: ↑/↓ buttons and keyboard drag-and-drop,
  pin, pause, defer, dependencies, Mission Control's recommended priority with its reasons versus
  the manual priority, and an append-only change history.
- **Resource-aware admission**: slots per task class, PID headroom, zombies, memory, load,
  conflicts between work items, aging so nothing starves. It refuses new starts; it never kills
  running work.
- **Host process health**: cgroup `pids.current`/`pids.max`, zombies by command and age, a check
  that PID 1 is an init that reaps, growth rate, history, and an operator-confirmed recovery
  runbook.
- **Autonomy is disabled by default.** It never merges, marks a PR ready, publishes, deploys,
  answers gates, or restarts a host.

| Overview                                                      | Backlog                                                        |
| ------------------------------------------------------------- | -------------------------------------------------------------- |
| ![Overview](docs/screenshots/overview-desktop-1920x1080.png)  | ![Backlog](docs/screenshots/backlog-desktop-1920x1080.png)     |
| **Host health**                                               | **Operator**                                                   |
| ![Host health](docs/screenshots/health-desktop-1920x1080.png) | ![Operator](docs/screenshots/operator-desktop-1920x1080.png)   |
| **CI & limits**                                               | **CI & limits (mobile)**                                       |
| ![CI & limits](docs/screenshots/ci-desktop-1920x1080.png)     | ![CI & limits, mobile](docs/screenshots/ci-mobile-390x844.png) |

Screenshots show the built-in demo on **synthetic data** (mock Archon, mock GitHub, simulated host
metrics). CI captures every view at 1920×1080 and 390×844 as the `screenshots` artifact.

## Try the demo

```sh
git clone https://github.com/jan-philippvieth-svg/archon-mission-control.git
cd archon-mission-control
bun install --frozen-lockfile
bun run demo          # open http://127.0.0.1:4310
```

Requires [Bun](https://bun.sh) 1.4.2 or newer. The demo never contacts a real Archon or GitHub.

## Connect your own Archon

```sh
cp config/examples/local.json mission-control.config.json   # set codebase ids and workflows
cp .env.example .env                                         # add a read-only GitHub token
bun run start                                                # Bun loads .env itself
```

With Docker, start from `config/examples/server-token.json` (or `server-proxy.json`) instead:
local sign-in only accepts a loopback bind, and the container binds `0.0.0.0`. Then run
`docker compose up -d --build` (see [deploy-linux](docs/deploy-linux.md)).
Start read-only: autonomy stays off until you enable it in the Operator view.

## Documentation

| Topic                                                     |                                                                                              |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Architecture](docs/architecture.md)                      | components, data flow, design decisions                                                      |
| [Requirements](docs/requirements.md)                      | what is covered and how it is verified                                                       |
| [Compatibility](docs/compatibility.md)                    | Archon versions, interfaces used, GitHub                                                     |
| [Local install](docs/install-local.md)                    | Bun on the Archon host                                                                       |
| [Linux server deployment](docs/deploy-linux.md)           | Docker Compose and systemd                                                                   |
| [Connecting Archon](docs/connect-archon.md)               | URLs, authentication, projects                                                               |
| [GitHub authentication](docs/github-auth.md)              | least privilege, fine-grained tokens, the `workflow` scope                                   |
| [Configuration](docs/configuration.md)                    | every setting and environment variable                                                       |
| [User manual](docs/user-manual.md)                        | reading the views                                                                            |
| [Operator manual](docs/operator-manual.md)                | modes, backlog, decisions, CI budgets and blocked verification, emergency stop, runbook      |
| [Resources](docs/resources.md)                            | admission control, enforced vs advisory limits                                               |
| [Backup, restore, updates](docs/backup-restore-update.md) |                                                                                              |
| [Security](docs/security.md)                              | security concept                                                                             |
| [Troubleshooting](docs/troubleshooting.md)                | zombies and PID exhaustion, `workflow` scope, `/tmp`, jobs refused for billing, quota resets |
| [Licenses](docs/licenses.md)                              | dependencies, image and CI tools                                                             |

## Development

```sh
bun run lint && bun run format:check && bun run typecheck
bun run test            # unit and integration tests against mocks
bun run test:e2e        # Playwright: the UI drives the orchestrator
bun run check:licenses && bun run check:markers
```

Everything in this repository is public. Tests and examples use only synthetic data; the
private-marker check and gitleaks run in CI.

## License

MIT — see [LICENSE](LICENSE). Third-party licenses: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)
and [docs/licenses.md](docs/licenses.md).
