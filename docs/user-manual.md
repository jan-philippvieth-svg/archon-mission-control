# User manual

Roles decide which views you see: **viewer** (Overview, Management, Activity, reports),
**developer** (plus Developer, Backlog, Host health, Decisions, run pages) and **operator** (plus
the Operator view and every action). You only ever see projects in your realms.

## Reading the data

- Every block ends with its **source** and **fetch time**. "Stale — …" means the last refresh
  failed or is older than three ticks; the last good data is still shown with its time and the
  error. "Unavailable — …" means there is no data at all.
- **"no data"** means nothing was measured. Mission Control never shows zero for an unmeasured
  value and never estimates progress.
- **Reported cost** is what Archon records from the provider (`total_cost_usd`). Under a
  subscription that is an API-equivalent figure, not your bill. **Billed cost** appears only if an
  operator configured it.
- A notice "New data is available" appears when something changed; reload to see it.

## Views

- **Overview** — autonomy mode, Archon version, runs by state (active, blocked, completed,
  failed, cancelled), host health, open decisions, each project with its queue, PRs, failing CI
  and milestones (the roadmap), and recent activity.
- **Management** — status by project, risks (host alerts, launch blockers, failed runs, stale
  sources), open decisions, cost trend, delivered work packages, PR quality (Draft, CI) and the
  metrics table. Each metric shows how it is measured and its sample size `n`.
- **Developer** — all runs with current step, last activity, cost and tokens; failures; PRs with
  CI and recent commits; completion reports with artifacts; each run's recovery class; the
  latest recovery log entries.
- **Recovery** — unfinished runs by class (active, waiting, silent-but-alive, orphaned, unknown)
  with the evidence, the resume check of orphaned and failed runs (resumable, adopt, manual) with
  its reasons and, for operators, Recover; and the recovery log: every resume, abandon, cancel and
  adopt with the backup and its manifest hash.
- **CI & limits** — GitHub Actions usage and budgets against the operator-entered limits, the
  billing period and its reset, measured and billable minutes and forecasts per workflow (public
  repositories run standard runners for free), the blocked verification queue, the replay plan
  with its probe, the CI efficiency advisor, and the CI history. Usage that the token cannot read
  shows as unavailable. See the [operator manual](operator-manual.md#ci-budgets-and-blocked-verification).
- **PR hygiene** — per repository, each open pull request classified as stacked base (another PR
  builds on its branch), duplicate (same head as an older PR), integrated (its head is already in
  the base or default branch, or in another open PR), superseded (contained in a newer PR with the
  same base), unverified (ancestry unavailable), failing, blocked or pending checks, stale (no
  update for 30 days) or active, in that order of precedence. Each shows the evidence — SHAs and
  GitHub compare results — a recommendation such as "close with reference to #N" or "keep: base
  of #M", and `gh`/`git` commands to copy. Mission Control never runs them: it closes, merges and
  deletes nothing.
- **Run page** — steps with progress, events, artifacts and decisions, read live from Archon.
- **Item trace** (`/items/<id>`, linked from Backlog, Decisions, Activity and completion reports) —
  everything recorded about one work item, oldest first: queue changes, decisions with what, why
  and evidence, the actions sent to Archon (intents), its runs, completion reports and audit rows.
  It also shows why the item does not start now (autonomy off or outside its hours, quota,
  mandate, another launcher, GitHub's rate limit, slots, budgets), open decisions about its whole
  project, what waits for an operator, and the backups taken before a cancel, abandon, resume or
  adopt. Only items of projects in your realms are found.
- **Completion report** — outcome, runtime, cost, attempts, interventions, and every decision
  Mission Control took on its own with what, why and evidence.
- **Backlog** — the queue the orchestrator works from; see the [operator manual](operator-manual.md).
- **Host health** — tasks against the cgroup limit, headroom, growth, host threads against the
  kernel limit, zombies by command and age, PID 1, memory, CPU, disk and their history. Each figure
  names its source: the host, Archon's cgroup or the Mission Control container.
- **Decisions** — what waits for an operator, what Mission Control decided by itself, and what was
  resolved recently.
- **Activity** — every queue change, audited action and decision in time order. Reads by AI
  assistants are listed on the AI integrations view instead.
- **AI integrations** (operators) — connections that let ChatGPT, Claude and other MCP clients read
  project state, how to connect each client, a connection test, and recent assistant calls; see
  [AI integrations](ai-integrations.md).
