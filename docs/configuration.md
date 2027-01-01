# Configuration

Mission Control reads a JSON file (`mission-control.config.json`, or the path in `AMC_CONFIG`),
then applies environment overrides. Everything has a safe default; an empty file is valid. The
schema is `src/config/schema.ts`; every file in `config/examples/` is validated by a test.

## Environment

| Variable                                   | Meaning                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------ |
| `AMC_CONFIG`                               | path of the configuration file                                           |
| `AMC_DATA_DIR`                             | `dataDir`                                                                |
| `AMC_HOST`, `AMC_PORT`                     | `server.host`, `server.port`                                             |
| `AMC_ARCHON_URL`                           | `archon.baseUrl`                                                         |
| `AMC_GITHUB_API_URL`, `AMC_GITHUB_WEB_URL` | `github.apiUrl`, `github.webUrl`                                         |
| `AMC_DEMO=1`                               | shows the synthetic-data banner                                          |
| `AMC_GITHUB_READ_TOKEN[_FILE]`             | read-only GitHub token                                                   |
| `AMC_GITHUB_WRITE_TOKEN[_FILE]`            | optional write token                                                     |
| `AMC_ARCHON_AUTH_VALUE[_FILE]`             | header value or cookie for Archon                                        |
| `AMC_SESSION_SECRET[_FILE]`                | key for CSRF tokens in local and proxy mode (random per start otherwise) |
| `AMC_DEBUG=1`                              | debug logging                                                            |
| `AMC_MCP_TOKEN[_FILE]`                     | read by `amc mcp` only: the token of one stdio AI connection             |

Compose also reads these from `.env` (they are not Mission Control settings):

| Variable                                         | Default                         | Meaning                                                                                                                                      |
| ------------------------------------------------ | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `AMC_VERSION`                                    | `local`                         | image tag to run; `deploy/install.sh` and `deploy/update.sh` set it                                                                          |
| `AMC_IMAGE`                                      | `archon-mission-control`        | image name without tag, for example a registry path                                                                                          |
| `AMC_PUBLISH_ADDRESS` / `AMC_PUBLISH_PORT`       | `127.0.0.1` / `4310`            | host address and port of the UI                                                                                                              |
| `AMC_CONFIG_FILE`                                | `./mission-control.config.json` | configuration file mounted read-only                                                                                                         |
| `AMC_MEM_LIMIT` / `AMC_CPUS` / `AMC_PIDS_LIMIT`  | `512m` / `1.0` / `512`          | container limits                                                                                                                             |
| `AMC_HTTPS_OVERLAY`                              | `off`                           | `on` adds `compose.https.yaml` (Caddy, public HTTPS); see [HTTPS exposure](https-exposure.md)                                                |
| `AMC_HOST_OVERLAY`                               | `off`                           | `on` adds `compose.host.yaml` (read-only host and Archon monitoring); see [Linux deployment](deploy-linux.md#monitoring-archon-and-the-host) |
| `AMC_ARCHON_WORKSPACES`                          | empty                           | Archon's workspaces root, mounted read-only at the same path by `compose.host.yaml`                                                          |
| `AMC_HTTPS_PUBLISH_ADDRESS`                      | `127.0.0.1`                     | host address Caddy's ports 80 and 443 are published on                                                                                       |
| `AMC_PUBLIC_HOST`                                | empty                           | DNS name hosted clients reach; must equal the host of `ai.http.publicUrl`                                                                    |
| `AMC_CONSENT_USER` / `AMC_CONSENT_PASSWORD_HASH` | empty                           | Basic auth in front of the OAuth consent sign-in (base64 of a bcrypt hash)                                                                   |

## Settings

| Key                                                                | Default                                                          | Meaning                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `access.readOnly`                                                  | `true`                                                           | no write to Archon or GitHub, no autonomy; see [security](security.md)                                                                                                                                                                       |
| `autonomy.allowedModes`                                            | `timeboxed`, `hours`, `continuous`                               | modes an operator may enable; `disabled` is always allowed                                                                                                                                                                                   |
| `autonomy.maxTimeboxHours`                                         | `24`                                                             | longest time box (1–24)                                                                                                                                                                                                                      |
| `server.host` / `server.port`                                      | `127.0.0.1` / `4310`                                             | listen address                                                                                                                                                                                                                               |
| `server.trustedProxies`                                            | `[]`                                                             | IPv4 addresses or CIDRs of TLS proxies whose `X-Forwarded-Proto: https` marks a request HTTPS (session cookie `Secure`, `__Host-` name); `/0` is refused                                                                                     |
| `dataDir`                                                          | `./data`                                                         | SQLite state; temporary directories are refused                                                                                                                                                                                              |
| `auth.mode`                                                        | `local`                                                          | `local` (no login, loopback only), `token`, `proxy`                                                                                                                                                                                          |
| `auth.users[]`                                                     | `[]`                                                             | token mode: `name`, `role` (`viewer`, `developer`, `operator`), `tokenSha256`, `realms`                                                                                                                                                      |
| `auth.proxy.*`                                                     |                                                                  | header names and `trustedCidrs` for proxy mode                                                                                                                                                                                               |
| `auth.sessionHours`                                                | `12`                                                             | session lifetime                                                                                                                                                                                                                             |
| `archon.baseUrl` / `webUrl`                                        | `http://localhost:3090`                                          | API and link address                                                                                                                                                                                                                         |
| `archon.auth` / `authHeader`                                       | `none`                                                           | `none`, `header`, `cookie`                                                                                                                                                                                                                   |
| `archon.timeoutMs`                                                 | `10000`                                                          | per request                                                                                                                                                                                                                                  |
| `archon.sqlitePath`                                                |                                                                  | read-only path for the runbook backup                                                                                                                                                                                                        |
| `archon.worktreesMount` / `worktreesPrefix`                        |                                                                  | read-only mount of Archon's workspaces for recovery backups, and the Archon path it covers; both must be the **same absolute path** and cover the repositories too (see below)                                                               |
| `github.apiUrl` / `webUrl`                                         | github.com                                                       | GitHub or GHES                                                                                                                                                                                                                               |
| `github.governedBranchPrefix`                                      | `archon/`                                                        | a prefix or list of prefixes that only hint at automation: without provenance a matching PR is ambiguous and gets a decision, never a write; `[]` drops the hint                                                                             |
| `github.priorityLabels`                                            | `priority:critical` +40, `priority:high` +20, `priority:low` −10 | label → priority component                                                                                                                                                                                                                   |
| `actions.enforceDraft` / `rewriteClosingKeywords` / `createIssues` | `false`                                                          | write actions, see [github-auth](github-auth.md)                                                                                                                                                                                             |
| `actions.draftGuard.intervalSeconds`                               | `60`                                                             | how often the Draft guard reads open PRs (≥ 15); its own loop, independent of the tick and of Archon                                                                                                                                         |
| `actions.draftGuard.staleAfterMinutes`                             | `10`                                                             | no successful Draft guard run for this long raises a `draft` decision                                                                                                                                                                        |
| `projects[]`                                                       | `[]`                                                             | `codebaseId`, `name`, `realm` (`private`), `repo`, `priority` (50), `workflow` (required), `baseBranch`, `issueLabel`, `defaultTaskClass` (`medium`)                                                                                         |
| `orchestrator.tickSeconds`                                         | `30`                                                             | refresh and decision interval                                                                                                                                                                                                                |
| `orchestrator.staleRunAfterMinutes`                                | `60`                                                             | a running run without activity for this long becomes a decision                                                                                                                                                                              |
| `orchestrator.timezone` / `operatingHours[]`                       | `UTC` / `[]`                                                     | windows `{ days: [0-6], start: "HH:MM", end: "HH:MM" }` for `hours` mode                                                                                                                                                                     |
| `orchestrator.failurePolicy`                                       | `publish, push, pr, create-pr`; `maxAutoResumes: 1`              | which failed steps are resumed automatically, and how often                                                                                                                                                                                  |
| `orchestrator.budgets`                                             | 240 min/item, 20 launches/day                                    | plus optional `perItemMaxCostUsd`, `perDayMaxCostUsd` (reported cost)                                                                                                                                                                        |
| `orchestrator.competingWorkflows`                                  | `["archon-build-queue"]`                                         | Archon workflows that launch work themselves: a run of one in a project, open or started within the lookback, holds every start there and raises a `competing` decision; `[]` turns the hold off                                             |
| `orchestrator.mergeWorkflows`                                      | `["archon-merge-queue"]`                                         | Archon workflows that merge: their runs raise one `merge-outside` decision per project; Mission Control never triggers them                                                                                                                  |
| `orchestrator.competingLookbackHours`                              | `24`                                                             | how long a finished run of another launcher still counts                                                                                                                                                                                     |
| `orchestrator.holdForeignLaunches`                                 | `true`                                                           | any other run without a Mission Control item marker holds autonomous starts in its project; while autonomy is active it raises a `foreign-launcher` decision                                                                                 |
| `orchestrator.recovery.autoAdopt`                                  | `false`                                                          | while autonomy is active, back up and abandon the run of an active item whose owner died, then release the item so the next launch adopts the run; off leaves owner-died runs to the operator                                                |
| `orchestrator.recovery.ownerDeadMinutes`                           | `15`                                                             | how long the `owner-died` decision stays open before automatic recovery acts                                                                                                                                                                 |
| `resources.classes`                                                | light/medium/heavy estimates                                     | CPU, memory, disk, runtime, tokens per class                                                                                                                                                                                                 |
| `resources.slots`                                                  | heavy 1, medium 2, light 2                                       | caps; one heavy excludes medium                                                                                                                                                                                                              |
| `resources.reserve`                                                | 1024 MiB, 1 core, 2048 MiB disk                                  | kept free for the OS and services                                                                                                                                                                                                            |
| `resources.maxLoadRatio`                                           | `0.85`                                                           | load average / cores above which starts wait                                                                                                                                                                                                 |
| `resources.agingPerHour` / `agingMax`                              | `2` / `30`                                                       | priority bonus while waiting                                                                                                                                                                                                                 |
| `resources.diskPaths`                                              | `["."]`                                                          | free space measured                                                                                                                                                                                                                          |
| `resources.classes.<class>.pids`                                   | none                                                             | processes a run of this class adds; when set, a start waits unless PID headroom minus it stays above the required headroom                                                                                                                   |
| `health.procRoot` / `cgroupRoot`                                   | `/proc` / `/sys/fs/cgroup`                                       | where to read                                                                                                                                                                                                                                |
| `health.cgroupPath`                                                | unset                                                            | Archon's cgroup relative to `cgroupRoot` (e.g. `archon.slice`); PID, memory and CPU limits then come from it, and a slice without its own PID limit is judged by its child with the least headroom. Unset reads Mission Control's own cgroup |
| `health.intervalSeconds`                                           | `15`                                                             | sampling                                                                                                                                                                                                                                     |
| `health.minPidHeadroomRatio` / `minPidHeadroomAbsolute`            | `0.2` / `500`                                                    | admission refuses below                                                                                                                                                                                                                      |
| `health.maxZombies`                                                | `20`                                                             | admission refuses above                                                                                                                                                                                                                      |
| `health.maxGrowthPerMinute`                                        | `200`                                                            | growth alert                                                                                                                                                                                                                                 |
| `health.historyHours`                                              | `48`                                                             | sample retention                                                                                                                                                                                                                             |
| `billing.monthlyUsd` / `label`                                     |                                                                  | billed cost, shown separately from reported cost                                                                                                                                                                                             |
| `ci.enabled`                                                       | `true`                                                           | read-only GitHub Actions monitoring (needs a GitHub token); `false` turns the CI monitor off                                                                                                                                                 |
| `ci.refreshMinutes`                                                | `15`                                                             | how often usage, run history, workflow files and advice are read; blocked SHAs are re-checked every tick                                                                                                                                     |
| `ci.queuedOutageMinutes`                                           | `60`                                                             | a run or check queued longer than this counts as blocked by an outage                                                                                                                                                                        |
| `ci.alertPercent`                                                  | `[75, 90, 100]`                                                  | percentages of the operator-entered limits that raise a `ci-budget` decision, once per period                                                                                                                                                |
| `ci.accounts.<owner>.includedMinutes` / `budgetUsd` / `resetDay`   | none / none / `1`                                                | operator-entered limits per GitHub owner, shown labelled as such; `resetDay` (1–28) starts the billing period                                                                                                                                |
| `quota.windows[]`                                                  | `[]`                                                             | AI subscription windows: `id`, `label`, `provider`, `unit` (`percent` or `units` with `limit`), `durationHours`, `demandPercent` per class (2/8/20), optional `official` — see [capacity](capacity.md)                                       |
| `quota.manualMaxAgeMinutes` / `officialMaxAgeMinutes`              | `120` / `30`                                                     | a reading older than this is stale, so its window counts as unknown                                                                                                                                                                          |
| `quota.historyDays`                                                | `14`                                                             | retention of quota readings                                                                                                                                                                                                                  |
| `quota.strategy.*`                                                 | reserve 40 / slack 10 / reserve 5 / near 15                      | `conservativeReservePercent`, `balancedSlackPercent`, `maximizeReservePercent`, `nearExhaustionPercent` of a window                                                                                                                          |
| `quota.ciMinutesPerItem.<class>`                                   | 5 / 15 / 30                                                      | CI minutes per item when the repository has no measured history                                                                                                                                                                              |
| `quota.githubActions.enforce`                                      | `false`                                                          | hold work that would exceed `ci.accounts.<owner>.includedMinutes`                                                                                                                                                                            |
| `quota.holdUntilConfigured`                                        | `true`                                                           | autonomous launches hold while `quota.windows` is empty or an owner of a configured repository lacks `quota.githubActions.enforce` and `ci.accounts.<owner>.includedMinutes`; an operator may still start an item                            |
| `ai.http.exposure`                                                 | `loopback`                                                       | `loopback`: the AI endpoints answer only requests addressed to `127.0.0.1`, `localhost` or `[::1]` and refuse proxied ones; `external` also answers `ai.http.publicUrl`'s host — see [AI security](ai-security.md)                           |
| `ai.http.publicUrl`                                                |                                                                  | address assistants reach Mission Control at; enables OAuth for remote connections; must be `https` unless its host is loopback                                                                                                               |
| `ai.http.allowedOrigins`                                           | `[]`                                                             | browser origins allowed on the AI endpoints besides Mission Control's own; any other `Origin` is refused                                                                                                                                     |
| `ai.maxConnectionDays`                                             | `90`                                                             | longest expiry of an AI connection (1–365)                                                                                                                                                                                                   |
| `ai.rateLimitPerMinute`                                            | `60`                                                             | tool calls per AI connection and minute (1–600)                                                                                                                                                                                              |

A quota window fed by manual entry, sized in requests (synthetic values):

```json
{
  "quota": {
    "windows": [
      {
        "id": "gemini-daily",
        "label": "Gemini daily requests",
        "provider": "Google",
        "unit": "units",
        "limit": 1500,
        "durationHours": 24
      }
    ],
    "githubActions": { "enforce": true }
  }
}
```

The strategy mode is not configuration: an operator sets it on **Capacity & strategy**. See
[capacity](capacity.md) for sources, modes and the official status-line window.

## Validation

The server refuses to start, and `amc validate` exits 2, on a schema error or when: a
`codebaseId` is configured twice, `orchestrator.timezone` is not an IANA time zone, an operating
window starts when it ends, a project's `workflow` is listed in `orchestrator.competingWorkflows`
or `mergeWorkflows`, `archon.auth` is `header` without `archon.authHeader`,
`ai.http.exposure` is `external` without an `https` `ai.http.publicUrl` or with `auth.mode`
`local`, or `ai.http.publicUrl` is `http` on a non-loopback host. Each message
names the key, for example `orchestrator.timezone: "Mars/Olympus" is not an IANA time zone`.
Warnings are logged at start and listed by `amc validate`: a realm no operator covers, a user
realm no project uses, the all-zero placeholder token hash, Archon auth without
`AMC_ARCHON_AUTH_VALUE`, GitHub write actions without a write token, `ai.http.exposure`
`external`, and `archon.worktreesMount` differing from `archon.worktreesPrefix`.

### Worktree mount for recovery backups

Archon's worktrees are linked worktrees: their `.git` file names the absolute path of
`<repository>/.git/worktrees/<name>`. Git reads a worktree only where that path resolves, so
mount Archon's workspaces root (the repositories and their `worktrees/` directory) read-only at
the **identical** path in the Mission Control container and set `archon.worktreesMount` and
`archon.worktreesPrefix` to that path. Under any other path git answers `fatal: not a git
repository`, no backup can be written, and Mission Control refuses to abandon.

## Commands

`amc` runs in the image (`docker compose exec mission-control amc …`); from source use
`bun src/cli.ts …` (`bun run validate` for the first).

| Command                                         | Does                                                                                                                                                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `amc validate [--json] [--out FILE]`            | read-only check of configuration, Archon, GitHub and host; exit 0 pass or warnings, 1 failed, 2 configuration error                                                                                                    |
| `amc backup --stdout` / `--out FILE`            | consistent copy of the database                                                                                                                                                                                        |
| `amc restore --stdin` / `--file FILE`           | replace the database (service stopped); the old one moves to `pre-restore/`                                                                                                                                            |
| `amc audit-export [--since ISO] [--out FILE]`   | audit log as JSON Lines                                                                                                                                                                                                |
| `amc import-legacy --manifest FILE [--dry-run]` | read the file-kept backlog a manifest lists into the queue, every item paused ([Importing a file-kept backlog](import-legacy.md))                                                                                      |
| `amc mcp`                                       | read-only MCP server on stdin/stdout for the AI connection whose token is in `AMC_MCP_TOKEN`; exit 2 when the token is missing, unknown, revoked, expired or not a stdio token ([AI integrations](ai-integrations.md)) |

To create a token-mode user: generate a long random token (`openssl rand -base64 32`), give it to
the user, and store only its hash: `printf %s "<token>" | sha256sum`.

## Examples

| File                                  | Scenario                                                               |
| ------------------------------------- | ---------------------------------------------------------------------- |
| `config/examples/quickstart.json`     | read-only start used by `deploy/install.sh`                            |
| `config/examples/local.json`          | single operator on the Archon host                                     |
| `config/examples/server-token.json`   | server with private and business realms, token sign-in, runbook mounts |
| `config/examples/server-proxy.json`   | behind an authenticating reverse proxy, GitHub Enterprise              |
| `config/examples/autonomy-hours.json` | writes allowed, autonomy policy, operating hours, Draft rules, budgets |
| `config/examples/synthetic-demo.json` | compose smoke test on synthetic data                                   |
