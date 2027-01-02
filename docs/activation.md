# Staged activation

This guide takes an installation from read-only monitoring to Mission Control as the only,
autonomous dispatcher of the projects it governs, in stages. **Nothing here activates by
itself.** Every switch is a reviewed configuration change or an operator action in the
dashboard, the update and the commands below change nothing else, and the defaults stay as they
are: `access.readOnly: true`, autonomy disabled, no write token, no overlay.

Whatever the stage, Mission Control never merges, never marks a pull request ready, never
releases, tags or deploys, and pull requests stay Draft ([GitHub authentication](github-auth.md)).

## Rules for every stage

1. **The owner approves the stage in writing first.** Record the approval in the audit before the
   first step:

   ```sh
   docker compose exec mission-control amc activation approve --stage 2 \
     --note "Owner approval of stage 2 in writing, <date>, <where the approval is kept>" --as <operator>
   ```

   `--as` names the operator in `token` and `proxy` sign-in mode and is left out in `local` mode.
   `--stage` takes the stage ids of this guide (`0`, `1-import`, `2`, `3`, `4`, `1-cutover`, `5`,
   `6`, `7`, `archon-slice`). The command only writes the audit entry `activation.approve` with
   the note; it switches nothing. Operator → Audit history shows it as
   `activation.approve stage-<id>`, and `amc audit-export --since <date>` lists it with the note.
2. **Run the stage's steps, then its acceptance checks, and the checks below.** Keep what they
   show (command output, the Decisions and Audit history entries, screenshots) with the approval.
3. **A failed check means the rollback.** Each stage names it. Go back one stage at a time.
4. **Take a backup before every stage** that changes the configuration:
   `./deploy/backup.sh --label pre-stage-<id>` ([backups](backup-restore-update.md#backup)).
5. **Recreate with the overlay.** Once stage 0 turned `AMC_HOST_OVERLAY` on, a configuration
   change takes effect with
   `docker compose -f compose.yaml -f compose.host.yaml [-f compose.https.yaml] [-f compose.override.yaml] up -d --force-recreate mission-control`:
   `-f compose.https.yaml` while `AMC_HTTPS_OVERLAY=on`, and `-f compose.override.yaml` last while
   the installation has one. Without the second file the container loses its host mounts, without
   the override what it adds, such as the Archon network
   ([recreating by hand](deploy-linux.md#recreating-by-hand)). "Recreate" below means this.

Stages run in this order. Stage 1's cutover waits until the Draft guard (stage 3) and the
dispatcher (stage 4) are verified; the stable cgroup for Archon is a stage of its own that can
run at any point after stage 0:

| Order | Stage                                                                                       | Autonomy                     |
| ----- | ------------------------------------------------------------------------------------------- | ---------------------------- |
| 1     | [0 — preconditions, still read-only](#stage-0-preconditions-still-read-only)                | off, read-only               |
| 2     | [1-import — the file-kept backlog](#stage-1-import-the-file-kept-backlog)                   | off, read-only               |
| 3     | [2 — allow writes](#stage-2-allow-writes)                                                   | off                          |
| 4     | [3 — write token and Draft guard](#stage-3-write-token-and-draft-guard)                     | off                          |
| 5     | [4 — dispatcher drills](#stage-4-dispatcher-drills)                                         | time box, drill project only |
| 6     | [1-cutover — from the chat sessions](#stage-1-cutover-from-the-chat-sessions)               | off                          |
| 7     | [5 — time box on real work](#stage-5-time-box-on-real-work)                                 | time box                     |
| 8     | [6 — operating hours](#stage-6-operating-hours)                                             | operating hours, one week    |
| 9     | [7 — continuous](#stage-7-continuous)                                                       | continuous                   |
| any   | [archon-slice — a stable cgroup for Archon](#stage-archon-slice-a-stable-cgroup-for-archon) | off, in a maintenance window |

## Checks at every stage

Run these before a stage starts and again once its acceptance checks pass. Commands run in the
installation's directory (`/opt/archon-mission-control` for a source checkout).

1. **`docker compose exec mission-control amc validate`** exits 0 and shows no `[FAIL]`
   ([validation](configuration.md#validation)). Warnings explain themselves; the stages below say
   which ones to expect. `archon.contract` parses every Archon response Mission Control reads and
   names select gates whose options read as none; before stage 4 it shows no `[FAIL]` and names
   no missing operation.
2. **`docker compose exec mission-control amc expose-check`.** On a loopback installation the
   AI endpoints are not public, so it exits 1 with these results: `[FAIL]` for `expose.config`,
   `expose.tls` and `expose.cookie` (nothing is exposed), `[PASS]` for `expose.routes`,
   `expose.rate-limits` and `expose.dashboard` ("the dashboard port is published on 127.0.0.1
   only"), and `expose.scopes` (`[PASS]` or `[WARN]`, depending on HTTP connections) lists
   "14 of 14 tools are read-only". Any other result means the exposure changed: stop and read [go public over HTTPS](https-exposure.md). An
   installation the owner exposed on purpose must pass `amc expose-check --url https://<host>`
   instead.
3. **The owner's local MCP acceptance** from the update runbook,
   [Repeat the AI read-tool acceptance test](backup-restore-update.md#repeat-the-ai-read-tool-acceptance-test),
   with the same client and connection each time: `amc connection test <ID>` passes; `tools/list`
   shows the 14 tools, each `readOnlyHint: true`; each tool answers once with the `apiVersion: "1"`
   envelope, and `get_run_progress` is called with a real run id, taken from `list_active_runs`
   or from a run link on the Overview. From stage 4 on, use a run of the drill project or of a
   Mission Control item.
4. **The connectors stay read-only** ([AI security](ai-security.md)): on AI integrations, each
   connection's "Recent calls and changes" shows nothing by the connection but tool calls, and

   ```sh
   docker compose exec mission-control amc audit-export --since <stage start, ISO> \
     | grep '"actor":"ai:' | grep -v '"action":"ai.tool.'
   ```

   prints nothing: no AI connection did anything but call a read tool. This holds while autonomy
   is active too; `tests/integration/ai-readonly-under-autonomy.test.ts` proves it in CI.

## Stage 0: preconditions, still read-only

The owner's answers this stage rests on:

- **Data & Analytics.** The projects under this rule may not build universal ETL, data-quality,
  data-warehouse or comparable components for standalone marketing, and publish nothing. One of
  them works only outside the Data & Analytics area. Mission Control enforces this per project
  at launch ([mandate boundaries](dispatcher.md#mandate-boundaries)).
- **Merges.** No automatic merges, ever.
- **Version.** 0.2.0.
- **Archon's cgroup.** A stable mapping is preferred. `cgroup_parent: archon.slice` restarts
  Archon, so it is [its own stage](#stage-archon-slice-a-stable-cgroup-for-archon).

Steps:

Go through [lessons from a first installation](enterprise-installation.md#lessons-from-a-first-installation)
first.

1. **Update to 0.2.0** with the runbook
   [Updating an installation built from a source checkout](backup-restore-update.md#updating-an-installation-built-from-a-source-checkout):
   rehearse the update and the rollback on a copy first ([rehearsal](backup-restore-update.md#rehearsal)),
   then update. `access.readOnly` stays `true`.
2. **Monitor Archon and the host** ([deploy-linux](deploy-linux.md#monitoring-archon-and-the-host)):
   in `.env` `AMC_HOST_OVERLAY=on` and `AMC_ARCHON_WORKSPACES=<Archon's workspaces root>`; in the
   configuration `health.procRoot: "/host/proc"`, `health.cgroupRoot: "/host/sys/fs/cgroup"`,
   `health.cgroupPath` (Archon's scope path for now,
   [finding Archon's cgroup](deploy-linux.md#finding-archons-cgroup)), `resources.diskPaths`, and
   `archon.worktreesMount` equal to `archon.worktreesPrefix`. Then
   `docker compose -f compose.yaml -f compose.host.yaml [-f compose.override.yaml] up -d`
   recreates Mission Control only.
3. **Included usage only** ([capacity](capacity.md)): `quota.windows` for every AI subscription
   window Archon's workflows use, `quota.githubActions.enforce: true`, and
   `ci.accounts.<owner>.includedMinutes` for every owner of a configured repository. On Capacity
   & strategy → Set strategy, choose `maximize-included-usage` (audited as `strategy.set`).
4. **No paid overage outside Mission Control**: the owner turns extra usage off with each AI
   provider and sets the GitHub Actions spending limit to 0 for each owner. Mission Control
   cannot change either; keep a screenshot with the approval.
5. **Mandates.** For each project under the Data & Analytics rule, set `projects[].mandate`: a
   `restrictedKeywords` entry for each thing the rule forbids (for example `ETL`, `data quality`,
   `data warehouse`, `publish`, `release`) and broader words in `confirmKeywords`; for the
   project that works only outside the area, also the area's own words.
6. **Merges.** Keep `orchestrator.mergeWorkflows` at `["archon-merge-queue"]`; a project whose
   `workflow` is a merge workflow is refused at start. On GitHub, the owner keeps "Allow
   auto-merge" off and no merge queue in the branch rules of the governed repositories.

Accept:

- `amc validate`: `config` has no error; `host.cgroup` reads Archon's cgroup
  (`[WARN] … is fragile` for a scope path until the archon-slice stage, never `[FAIL]`);
  `host.health` names the Archon cgroup's `pids.current`.
- Host health shows "tasks (Archon cgroup pids.current)" with Archon's numbers and Archon's
  processes in the process table.
- Capacity & strategy shows every window with a fresh reading (manual entries: "Manual quota
  entry", with their reset time), the strategy `maximize-included-usage`, and each owner's
  included Actions minutes; CI & limits shows their usage.
- The mandate is configured: on Backlog → New request, add a synthetic request to each project
  under the rule whose title names a restricted keyword (for example "Synthetic check: universal
  ETL component"). Within a tick the Backlog lists it with `mandate (refused)` and Decisions shows
  "… is outside <project>'s mandate and is never launched". Drop the request afterwards.
- Decisions has no open "Merges happen in … outside Mission Control" (`merge-outside`).
- The banner still reads "Read-only: Mission Control sends nothing to Archon or GitHub".

Rollback: `AMC_HOST_OVERLAY=off` and the previous configuration, then
`docker compose -f compose.yaml [-f compose.https.yaml] [-f compose.override.yaml] up -d --force-recreate mission-control`,
which leaves the host mounts out. To undo the update itself, follow its
[rollback](backup-restore-update.md#rollback).

## Stage 1-import: the file-kept backlog

There are no Archon trigger bindings to disable: the existing control is chat agent sessions that
launch with the Archon CLI, plus one `watch.sh` script per run
([dispatcher](dispatcher.md#what-replaces-watchsh)). This part brings their backlog in; the
[cutover](#stage-1-cutover-from-the-chat-sessions) comes after stage 4.

1. Write the manifest ([importing a file-kept backlog](import-legacy.md#the-manifest)); list
   each project's mandate rules under `projects.<p>.rules`, one sentence each.
2. Dry run, review the plan, then import:

   ```sh
   docker compose exec -T mission-control amc import-legacy --manifest /path/to/manifest.json --dry-run
   docker compose exec -T mission-control amc import-legacy --manifest /path/to/manifest.json
   ```

Accept:

- The dry run wrote nothing, and the import created the plan's items, decisions and CI records.
- Backlog lists every imported item **paused**; its trace (`/items/<id>`) has its `import`
  decision, and on the projects under the Data & Analytics rule the "Project rule (mandate
  boundary)" evidence.
- The audit has one `import.legacy` entry per file and no `archon.` or `github.` action.
- Running the same import again reports every file unchanged.

Rollback: nothing starts, because every imported item is paused. Drop unwanted items on the
Backlog, or restore the `pre-stage-1-import` backup with `./deploy/restore.sh`.

## Stage 2: allow writes

A reviewed configuration change sets `access.readOnly: false`
([change management](enterprise-installation.md#change-management-for-writes-and-autonomy)).
Autonomy stays disabled. Then recreate.

Accept:

- The audit's `service.start` entry records `readOnly: false`, and `amc validate`'s `config` check
  lists no `quota:` warning: included usage is fully configured.
- Operator → Autonomy mode shows "Autonomy disabled" and offers the modes; the banner reads
  "Mission Control starts no Archon runs".
- No Archon or GitHub action: `amc audit-export --since <stage start> | grep -E
  '"action":"(archon|github)\.'` prints nothing.

Rollback: `access.readOnly: true`, recreate.

## Stage 3: write token and Draft guard

The Draft guard writes only to pull requests Mission Control's own runs produced, identified by
provenance, not by branch name ([Draft guard](operator-manual.md#draft-guard)).

1. Create the production write token as a fine-grained token with **Pull requests: Read and
   write** and **Contents: Read and write**: with Pull requests alone, GitHub was observed to
   refuse the Draft restore (`FORBIDDEN: Resource not accessible by personal access token`)
   although the token showed `viewerCanUpdate: true`
   ([write path](github-auth.md#the-draft-guards-write-path)). Contents: Read and write lets the
   token push commits; if you do not accept that
   ([what it costs](github-auth.md#what-contents-read-and-write-costs)), leave
   `actions.enforceDraft` off and do not continue this stage. Use it only for Mission Control,
   on the governed repositories only (with the drill project's repository of step 3 while the
   drills run), with a short expiry ([GitHub authentication](github-auth.md#optional-write-token));
   set `AMC_GITHUB_WRITE_TOKEN_FILE` (or `AMC_GITHUB_WRITE_TOKEN`) and
   `actions.enforceDraft: true`. Keep `github.governedBranchPrefix` at `"archon/"`: a prefix is
   only a hint, never provenance. Drill 3a proves the production token.
2. Recreate.
3. For the drills, add a **drill project**: a throwaway repository with synthetic content,
   registered as an Archon codebase and as a project, whose workflow opens a Draft pull request.
   No chat session launches there.

Drills (each on the drill project):

- **3a, an automated pull request is restored.** Backlog → New request on the drill project, then
  Start now (autonomy stays disabled; an operator may start items). When the run has opened its
  Draft pull request, mark it ready on GitHub. Within `actions.draftGuard.intervalSeconds` (60 s)
  it is Draft again on GitHub itself (the pull request's page, or `isDraft` in the read-only
  check); Decisions shows "Restored Draft on <repo>#<n>" with the evidence "work item
  … launched by Mission Control, records branch …", and the audit `github.restore-draft` `ok`.
  If GitHub refuses the mutation, the audit says `failed`, Decisions shows "Could not restore
  Draft on <repo>#<n>" with GitHub's error in its text, the pull request stays ready, and the
  guard retries only after a backoff ([troubleshooting](troubleshooting.md#the-draft-guard-cannot-restore-draft)):
  fix the write token and repeat 3a.
- **3b, a manual pull request on a `feat/` branch is left untouched.** Open a pull request by
  hand from `feat/drill-manual` and mark it ready. After two guard intervals it is still ready,
  with no decision and no audit entry naming it.
- **3c, an ambiguous pull request raises a decision.** Open a pull request by hand from
  `archon/drill-ambiguous` and mark it ready. Decisions shows "Draft rule on <repo>#<n>" with the
  evidence `head branch archon/drill-ambiguous matches github.governedBranchPrefix "archon/"`;
  the pull request stays ready and nothing is written to it.
- **3d, a failing guard is visible.** Set `AMC_GITHUB_READ_TOKEN` to an invalid value and
  recreate. The Draft guard card's pill ends in "failing" with the last error, and within
  `actions.draftGuard.staleAfterMinutes` (10) Decisions shows "The Draft guard is failing" or
  "The Draft guard has not succeeded recently". Restore the token and recreate; the decision
  closes on the next successful run.
- **3e, the emergency stop.** Operator → Emergency stop, mark the 3a pull request ready: the card
  shows "paused: emergency stop" and the pull request stays ready. Clear the stop: it is restored.

Pull requests of runs the chat sessions launched have no provenance; those that are not Draft
now show as "Draft rule on …" decisions. That is expected: resolve each with a note.

Accept:

- 3a to 3e as described; the 3a pull request is Draft on GitHub, not only in the audit; close
  the drill pull requests.
- The Operator's Draft guard card shows `active`, its last success, and per repository the
  governed and ambiguous pull requests that were not Draft.
- The only GitHub writes in the audit since the stage started are `github.restore-draft` (and
  `github.rewrite-keywords` if `actions.rewriteClosingKeywords` is on).
- `amc validate` shows no `actions:` warning.

Rollback: remove the write token, `actions.enforceDraft: false`, recreate. The card shows `off`
or `inactive: no write token`.

## Stage 4: dispatcher drills

Mission Control launches, waits, answers the Draft gate and resumes on its own
([the only dispatcher](dispatcher.md)). These drills run on the drill project, in a time box.

1. On Operator → Project priorities, **Pause** every project except the drill project. Imported
   items are paused already.
2. Operator → Time-boxed test for 2 hours, confirm, Start time-boxed run.

While the chat sessions still launch on the other projects, each of those projects gets a
"Run … was not launched by Mission Control" (`foreign-launcher`) decision and its autonomous
starts wait. That is expected until the cutover.

Drills:

- **4a, the automatic `finish` answer.** Before it, `amc validate` shows `archon.contract` without
  `[FAIL]` and with no missing operation named ([Checks at every stage](#checks-at-every-stage)).
  Add a light request whose run reaches the Draft gate (a select gate whose options include
  `ready` and `finish`). Decisions shows the autonomous "Answered "finish" at <node> of run <id>;
  its pull request stays Draft", whose text names the gate's option ids (for example "The gate
  offers finish, ready, rerun"), and the audit `archon.answer` by `orchestrator` is `ok` with the
  detail `choose: ["finish"]` (`amc audit-export` shows the detail); the pull request
  is Draft. An `archon.answer` `failed` with HTTP 400 means Archon refused the answer
  ([troubleshooting](troubleshooting.md#http-400-when-answering-a-gate)). Mission Control never
  answers `ready` or any other gate. If the workflow has no such gate, record that with the
  workflow's name.
- **4b, resumption after a quota reset.** On Capacity & strategy → Manual quota entry, record
  `100` for a window without an official source (the latest reading counts, so an official one
  would replace it), with "Resets at" 15 minutes ahead. Add a light request. Backlog holds it on
  that window; Decisions shows "<window> is exhausted; new work waits until <reset>". After the
  reset, with no operator step, it launches (`archon.launch` by `orchestrator`) and the decision
  closes. After a reset the window is unknown until a fresh reading, so only light items start
  ([modes](capacity.md#modes)); record the window's real reading afterwards.
- **4c, re-adoption after a restart.** While a drill run is running,
  `docker compose restart mission-control`. After the restart the item is still active on the
  same run (its trace), there is no second `archon.launch` for it, the completion report appears
  under Overview → Completion reports when it ends, and the next drill item starts. The Draft
  guard card shows a success after the restart.
- **4d, the GitHub rate-limit hold.** GitHub's limit is shared by every user of the same
  identity, so provoking it would stall the running work; the scenario is drilled in CI instead
  (`tests/integration/dispatcher.test.ts`, "GitHub rate limit": the hold, its backoff, waiting
  launches and the resume of a run stopped by it). On the server, confirm that the CI run of the
  deployed commit passed, and from this stage on check each time the limit is hit: Decisions
  shows "GitHub rate limit: Mission Control sends no GitHub request until <time>", it closes on
  its own, and a run stopped by it shows "Run <id> of "<title>" stopped at GitHub's rate limit;
  it is resumed, not failed", is resumed (`archon.resume`, reason `GitHub rate limit`) and never
  raises a `failure` decision.

Accept:

- 4a to 4c as described, and 4d's CI result; every drill pull request is Draft and none was
  merged.
- The audit has exactly one `archon.launch` per item.
- When the time box ends, the Operator shows "Autonomy disabled" and the audit `mode.expired`.

Rollback: Disable autonomy, or the emergency stop; then "Cancel launched runs" with confirmation,
which backs up each run first when its worktree is readable
([backups](operator-manual.md#backups-before-every-intervention)). Resume the paused projects.

## Stage 1-cutover: from the chat sessions

Only after stages 3 and 4 are accepted. Follow
[cutover from chat sessions](dispatcher.md#cutover-from-chat-sessions):

1. The chat sessions stop launching on every governed project: end their background waiters, and
   start nothing there from a chat or the Archon CLI.
2. Let the runs they launched finish; Mission Control only reports them.
3. Retire `watch.sh`: stop its running instances and start no new ones. Draft protection is the
   Draft guard's from stage 3.

Accept, once `orchestrator.competingLookbackHours` (24) have passed since the last chat-launched
run:

- No queued item on the Backlog lists a reason starting `another launcher (`, and Decisions has no
  open "Run … was not launched by Mission Control" (`foreign-launcher`), `competing` or
  `merge-outside` decision.
- On the Archon host, `pgrep -f watch.sh` prints nothing.

Rollback: the chat sessions may launch again; Mission Control then holds its autonomous starts in
those projects and says why. Imported items stay paused.

## Stage 5: time box on real work

1. Resume the paused projects on Operator → Project priorities.
2. On the Backlog, Resume one or two light imported items; that approves them.
3. Operator → Time-boxed test for 2 hours.

Accept:

- Exactly the resumed items launch; each Archon run carries its `mission-control-item: <id>`
  marker, and the audit has one `archon.launch` per item.
- Their pull requests stay Draft; nothing is merged.
- The quota and Actions reasons on the Backlog behave as on Capacity & strategy.
- The time box expires to disabled (`mode.expired`), and each item's trace (`/items/<id>`) shows
  every step from launch to its completion report.

Rollback: Disable autonomy, or the emergency stop, then "Cancel launched runs".

## Stage 6: operating hours

1. Set `orchestrator.operatingHours` and `orchestrator.timezone`, recreate, then Operator →
   Operating hours with confirmation. Run it for one week.
2. Optional, after an owner-died drill: restart Archon in a maintenance window while a drill run
   is running. Decisions shows "Run <id> (…) has no live owner"; Abandon it (the backup is
   required and named in the result), then Requeue, and the next launch adopts its worktree and
   branch ([resuming after restarts](operator-manual.md#resuming-after-restarts)). Then
   `orchestrator.recovery.autoAdopt: true`.

Accept, daily: every open decision reviewed on Decisions; no duplicate launches (one
`archon.launch` per item in the audit); no paid minutes (CI & limits, and the owner's GitHub
billing page).

Rollback: mode disabled; `orchestrator.recovery.autoAdopt: false`.

## Stage 7: continuous

Operator → "I explicitly activate continuous autonomous mode", then Continuous mode.

Accept, weekly: the checks of stage 6; the Draft guard card `active` with a recent success;
backups present under `backups/` ([backups](backup-restore-update.md#backup)).

Rollback: the emergency stop (instant), then mode disabled, then, if needed, stage 2's rollback.

## Stage archon-slice: a stable cgroup for Archon

This stage **restarts Archon**. It needs the owner's explicit approval and a maintenance window
with no Archon run in progress: disable autonomy first and let running work finish. It can run at
any point after stage 0; before stage 5 is best, so real work is judged on a path that survives
Archon's recreation.

Follow [stable cgroup for Archon](deploy-linux.md#stable-cgroup-for-archon-cgroup_parent-archonslice):
`cgroup_parent: archon.slice` in Archon's compose file, `docker compose up -d` in Archon's
directory, then `health.cgroupPath: "archon.slice"` and recreate.

Accept: `docker inspect -f '{{.HostConfig.CgroupParent}}' archon` prints `archon.slice`;
`amc validate` shows `[PASS] host.cgroup: Archon cgroup archon.slice is a slice`; Host health
shows Archon's numbers; Archon answers as before.

Rollback: the saved compose file, `docker compose up -d` in Archon's directory (restarts Archon
again), and `health.cgroupPath` back to the new scope path. Until then admission refuses starts,
which is the safe side.

## The complete test suite

CI runs every gate on each pull request (`.github/workflows/ci.yml`); a pull request that changes
only documentation no test reads skips the heavy jobs (`scripts/ci-changes.sh`).

| Gate                                 | Job               | Command                                                   |
| ------------------------------------ | ----------------- | --------------------------------------------------------- |
| lint and format                      | `lint`            | `bun run lint`, `bun run format:check`                    |
| types                                | `typecheck`       | `bun run typecheck`                                       |
| unit and integration tests           | `test`            | `bun run test`                                            |
| licenses and private markers         | `hygiene`         | `bun run check:licenses`, `bun run check:markers`         |
| secrets in the whole history         | `secret-scan`     | gitleaks with `.gitleaks.toml`                            |
| release artifacts                    | `package`         | `bun run build`, `scripts/release.sh`                     |
| deploy scripts                       | `shell`           | shellcheck, `tests/deploy/run.sh` in dash and busybox ash |
| Compose with mocks                   | `compose-smoke`   | `scripts/compose-smoke.sh`                                |
| install, update, rollback, uninstall | `distribution`    | `tests/distribution/*.sh`                                 |
| the UI in a browser, and screenshots | `e2e-screenshots` | `bun run test:e2e`, `bun run screenshots`                 |

The tests behind each part of autonomous operation, all inside those gates:

| Area                           | Tests                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Draft guard                    | `tests/integration/draft-guard.test.ts`                                                                            |
| one scheduler                  | `tests/integration/orchestrator.test.ts`, `tests/integration/dispatcher.test.ts` ("two instances")                 |
| backlog import                 | `tests/unit/import-legacy.test.ts`, `tests/integration/cli-import.test.ts`                                         |
| recovery and backups           | `tests/integration/recovery.test.ts`, `tests/unit/health.test.ts`                                                  |
| monitoring Archon and the host | `tests/unit/health.test.ts`, `tests/unit/host-overlay.test.ts`, `tests/integration/validate.test.ts`               |
| included usage                 | `tests/unit/capacity.test.ts`, `tests/integration/operations-e2e.test.ts`, `tests/integration/web.test.ts`         |
| operation                      | `tests/integration/operations-e2e.test.ts`, `tests/integration/web.test.ts`, `tests/e2e/operator-controls.spec.ts` |
| read-only AI connectors        | `tests/integration/ai-readonly-under-autonomy.test.ts`                                                             |
| security and installation      | `tests/integration/cli-sessions.test.ts`, `tests/unit/backup.test.ts`, `tests/distribution/roundtrip.sh`           |
| the only dispatcher            | `tests/integration/dispatcher.test.ts`, `tests/unit/mandate.test.ts`                                               |
| this guide                     | `tests/integration/cli-activation.test.ts`, `tests/unit/activation-docs.test.ts`                                   |

On the server, the checks at every stage above stand in for the suite: `amc validate` and
`amc expose-check` each time.
