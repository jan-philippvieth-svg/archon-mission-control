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

## Settings

| Key                                                                | Default                                                          | Meaning                                                                                                                                              |
| ------------------------------------------------------------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server.host` / `server.port`                                      | `127.0.0.1` / `4310`                                             | listen address                                                                                                                                       |
| `dataDir`                                                          | `./data`                                                         | SQLite state; temporary directories are refused                                                                                                      |
| `auth.mode`                                                        | `local`                                                          | `local` (no login, loopback only), `token`, `proxy`                                                                                                  |
| `auth.users[]`                                                     | `[]`                                                             | token mode: `name`, `role` (`viewer`, `developer`, `operator`), `tokenSha256`, `realms`                                                              |
| `auth.proxy.*`                                                     |                                                                  | header names and `trustedCidrs` for proxy mode                                                                                                       |
| `auth.sessionHours`                                                | `12`                                                             | session lifetime                                                                                                                                     |
| `archon.baseUrl` / `webUrl`                                        | `http://localhost:3090`                                          | API and link address                                                                                                                                 |
| `archon.auth` / `authHeader`                                       | `none`                                                           | `none`, `header`, `cookie`                                                                                                                           |
| `archon.timeoutMs`                                                 | `10000`                                                          | per request                                                                                                                                          |
| `archon.sqlitePath`                                                |                                                                  | read-only path for the runbook backup                                                                                                                |
| `archon.worktreesMount` / `worktreesPrefix`                        |                                                                  | read-only worktree mount for the patch backup, and the Archon path prefix it replaces                                                                |
| `github.apiUrl` / `webUrl`                                         | github.com                                                       | GitHub or GHES                                                                                                                                       |
| `github.governedBranchPrefix`                                      | `archon/`                                                        | PRs governed by the Draft rules                                                                                                                      |
| `github.priorityLabels`                                            | `priority:critical` +40, `priority:high` +20, `priority:low` −10 | label → priority component                                                                                                                           |
| `actions.enforceDraft` / `rewriteClosingKeywords` / `createIssues` | `false`                                                          | write actions, see [github-auth](github-auth.md)                                                                                                     |
| `projects[]`                                                       | `[]`                                                             | `codebaseId`, `name`, `realm` (`private`), `repo`, `priority` (50), `workflow` (required), `baseBranch`, `issueLabel`, `defaultTaskClass` (`medium`) |
| `orchestrator.tickSeconds`                                         | `30`                                                             | refresh and decision interval                                                                                                                        |
| `orchestrator.staleRunAfterMinutes`                                | `60`                                                             | a running run without activity for this long becomes a decision                                                                                      |
| `orchestrator.timezone` / `operatingHours[]`                       | `UTC` / `[]`                                                     | windows `{ days: [0-6], start: "HH:MM", end: "HH:MM" }` for `hours` mode                                                                             |
| `orchestrator.failurePolicy`                                       | `publish, push, pr, create-pr`; `maxAutoResumes: 1`              | which failed steps are resumed automatically, and how often                                                                                          |
| `orchestrator.budgets`                                             | 240 min/item, 20 launches/day                                    | plus optional `perItemMaxCostUsd`, `perDayMaxCostUsd` (reported cost)                                                                                |
| `resources.classes`                                                | light/medium/heavy estimates                                     | CPU, memory, disk, runtime, tokens per class                                                                                                         |
| `resources.slots`                                                  | heavy 1, medium 2, light 2                                       | caps; one heavy excludes medium                                                                                                                      |
| `resources.reserve`                                                | 1024 MiB, 1 core, 2048 MiB disk                                  | kept free for the OS and services                                                                                                                    |
| `resources.maxLoadRatio`                                           | `0.85`                                                           | load average / cores above which starts wait                                                                                                         |
| `resources.agingPerHour` / `agingMax`                              | `2` / `30`                                                       | priority bonus while waiting                                                                                                                         |
| `resources.diskPaths`                                              | `["."]`                                                          | free space measured                                                                                                                                  |
| `health.procRoot` / `cgroupRoot`                                   | `/proc` / `/sys/fs/cgroup`                                       | where to read                                                                                                                                        |
| `health.intervalSeconds`                                           | `15`                                                             | sampling                                                                                                                                             |
| `health.minPidHeadroomRatio` / `minPidHeadroomAbsolute`            | `0.2` / `500`                                                    | admission refuses below                                                                                                                              |
| `health.maxZombies`                                                | `20`                                                             | admission refuses above                                                                                                                              |
| `health.maxGrowthPerMinute`                                        | `200`                                                            | growth alert                                                                                                                                         |
| `health.historyHours`                                              | `48`                                                             | sample retention                                                                                                                                     |
| `billing.monthlyUsd` / `label`                                     |                                                                  | billed cost, shown separately from reported cost                                                                                                     |
| `ci.enabled`                                                       | `true`                                                           | read-only GitHub Actions monitoring (needs a GitHub token); `false` turns the CI monitor off                                                         |
| `ci.refreshMinutes`                                                | `15`                                                             | how often usage, run history, workflow files and advice are read; blocked SHAs are re-checked every tick                                             |
| `ci.queuedOutageMinutes`                                           | `60`                                                             | a run or check queued longer than this counts as blocked by an outage                                                                                |
| `ci.alertPercent`                                                  | `[75, 90, 100]`                                                  | percentages of the operator-entered limits that raise a `ci-budget` decision, once per period                                                        |
| `ci.accounts.<owner>.includedMinutes` / `budgetUsd` / `resetDay`   | none / none / `1`                                                | operator-entered limits per GitHub owner, shown labelled as such; `resetDay` (1–28) starts the billing period                                        |

To create a token-mode user: generate a long random token (`openssl rand -base64 32`), give it to
the user, and store only its hash: `printf %s "<token>" | sha256sum`.

## Examples

| File                                  | Scenario                                                               |
| ------------------------------------- | ---------------------------------------------------------------------- |
| `config/examples/local.json`          | single operator on the Archon host                                     |
| `config/examples/server-token.json`   | server with private and business realms, token sign-in, runbook mounts |
| `config/examples/server-proxy.json`   | behind an authenticating reverse proxy, GitHub Enterprise              |
| `config/examples/autonomy-hours.json` | operating hours, Draft rules, budgets                                  |
| `config/examples/synthetic-demo.json` | compose smoke test on synthetic data                                   |
