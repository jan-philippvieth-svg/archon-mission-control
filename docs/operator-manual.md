# Operator manual

## Autonomy modes

Set in the Operator view. Instance-wide controls need an operator whose realms cover every
configured project. While `access.readOnly` is `true` (the default) no mode can be enabled and the
view says so; a mode set before stays inactive and can still be disabled.
`autonomy.allowedModes` decides which modes the view offers, and `autonomy.maxTimeboxHours` how
long a time box may run. Both bind a mode set earlier too: after the policy is narrowed and the
service restarted, a mode it no longer allows stays inactive and a longer time box ends early.

| Mode               | Behaviour                                                                                             |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| disabled (default) | reads and shows data; sends nothing to Archon on its own                                              |
| time-boxed         | autonomous for 1 hour up to `autonomy.maxTimeboxHours` (24), then back to disabled; must be confirmed |
| operating hours    | autonomous inside `orchestrator.operatingHours`; must be confirmed                                    |
| continuous         | autonomous until changed; needs an explicit confirmation, recorded with your name                     |

In every mode at most one new run starts per tick, and only an item the scheduler admits.
"Refresh and evaluate now" runs a tick immediately.

**Emergency stop** stops Mission Control starting runs, answering the Draft gate with `finish`,
resuming runs, backing up and abandoning owner-died runs and enforcing Drafts on its own until you
clear it. It takes effect inside a running tick too: autonomy is read again right before every
autonomous action, and before each owner-died backup. While it is engaged the Operator view names
the mode that becomes active once you clear it; an operator's Approve, Reject, Answer, Resume or Abandon on Decisions still goes
through. The Draft guard keeps reading and shows what it would restore. It does not stop runs
that are already in Archon; "Cancel launched runs" is a separate, confirmed step that cancels the runs
Mission Control started (their worktrees and branches stay, and the items are paused so the next
launch adopts their work). Each cancel first tries a complete backup of the run and goes
ahead without one, so the emergency path is never blocked; the result names the backup or why
there is none.

## Backlog

- **↑/↓** move an item past its neighbour by giving it a manual priority. With JavaScript you can
  also focus an item, press **Space**, move it with the **arrow keys**, and press **Space** to drop
  (**Escape** cancels), or drag it with the mouse.
- **Pin** keeps an item above all others. **Pause** stops it from starting. **Defer** holds it
  until a time (UTC). **Clear override** returns to the recommended priority.
- **Depends on** makes an item wait for another. Waiting reasons are listed under each item, and
  the item that would start next is marked.
- The **recommended priority** comes from Mission Control (project priority, GitHub priority
  labels, how many items it unblocks, earlier failures) plus an aging bonus; each component shows
  its value and source. A manual priority or a pin wins over the recommendation, and the item
  says which won and why. Resource limits and security rules win over both.
- Each item's **trace** (its id links to `/items/<id>`) shows every step and why it waits now.
- **New request** adds an item to a project; with `actions.createIssues` and a write token you
  can also open a GitHub issue for it.
- Reordering never touches a running item. **Pause running item** cancels its Archon run only
  after you confirm; the worktree and branch stay and the next launch adopts them. The run is
  backed up first when the worktree is readable (see
  [Backups before every intervention](#backups-before-every-intervention)).
- Project priorities and project pause live in the Operator view.
- Every change is stored in an append-only history with who and when.
- `amc import-legacy --manifest FILE` brings a backlog that chat sessions kept in plain files
  into the queue, every item paused; see [Importing a file-kept backlog](import-legacy.md).

### How priorities are decided

The queue is ordered by pin, then by effective priority, then by age; the first item admission
allows is the next to start. These rules hold, and each is covered by a test:

1. **Pinned** items sort above all others.
2. **Effective priority** is the manual priority if one is set, otherwise the recommended one, plus
   the aging bonus (`resources.agingPerHour`, at most `resources.agingMax`).
3. Ties go to the older item.
4. **What holds an item wins over its priority**: a pause (item or project), a deferral, an
   unfinished dependency, a `mandate` refusal or an unconfirmed mandate, another launcher or a
   competing workflow in its project, GitHub's rate limit or API reserve, the emergency stop,
   host and slot limits, budgets and the capacity strategy. A held item keeps its place and the
   next startable one below it starts. An item whose aging is at its maximum and that waits only
   for capacity reserves that capacity: lower items wait until it starts.
5. **Aging counts only time an item could have started.** Time paused (item or project, also
   when the two overlap) does not count, and a deferred item ages from the end of its deferral.
6. **Imported items** (`amc import-legacy`) arrive paused with a manual priority from the
   manifest or from their `ap<n>` / `ws-<letter>` order, so the pack's order holds between them;
   they start aging when you unpause them. Their manual priority is computed once, at import: a
   later change of the project's priority does not move them, and the import decision names
   where the number came from.

Known limits:

- "Earlier attempt failed (−5)" counts automatic resumes only: publish-step resumes and resumes
  after GitHub's rate limit. Your own Resume and Requeue do not count.
- **↑/↓** gives the item a manual priority half a point past its neighbour. When several
  neighbours share that priority, as new items of one project do, the item moves past all of
  them. Stopping between two items of equal priority would mean re-scoring those neighbours,
  which a move never does: it changes only the moved item's priority. The buttons' tooltip says so.

## Decisions

Mission Control escalates only what its policy cannot decide:

| Decision                                                                                         | Your options                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gate (approval or question in a workflow)                                                        | approve, reject, answer — the decision lists the gate's options and closes once Archon no longer waits. Mission Control answers only the gate that would take its own run's pull request out of Draft, and only with `finish`, while autonomy is active ([dispatcher](dispatcher.md#the-one-gate-mission-control-answers)). A Draft gate Archon still lists five minutes after it accepted `finish` comes back to you here |
| work order outside a project's mandate (`mandate`)                                               | a refused item is never launched: drop it, or correct `projects[].mandate` if a keyword is wrong; dismissing does not lift it. An item waiting for confirmation launches once you dismiss its decision ([dispatcher](dispatcher.md#mandate-boundaries))                                                                                                                                                                    |
| GitHub rate limit (`capacity`; a run stopped by it is `auto-resume`)                             | usually nothing: Mission Control sends no GitHub request and launches nothing until the hold ends, then resumes a stopped run on its own while autonomy is active, until the item's automatic resumes or cost budget are used up; the failure then goes to you (next row). Resume goes earlier ([dispatcher](dispatcher.md#githubs-request-limit))                                                                         |
| failure outside the auto-resume policy                                                           | resume the run, requeue the item (adopts the run's work), or resolve. A push refused for GitHub's `workflow` scope is never resumed on its own: follow the steps in the decision ([dispatcher](dispatcher.md#a-push-refused-for-the-workflow-scope))                                                                                                                                                                       |
| owner died / stale run                                                                           | Recover (Mission Control reads Archon again, backs the run up completely and refuses without a backup, abandons it and releases the item to adopt it); with `orchestrator.recovery.autoAdopt` this happens on its own. A stale run whose owner is alive is a warning only                                                                                                                                                  |
| unused conversation (`unused-conversation`)                                                      | two launches of one item raced and the loser's Archon conversation stays empty; delete it in Archon if you like, then dismiss                                                                                                                                                                                                                                                                                              |
| launch cannot be confirmed (Archon's search keeps failing)                                       | open the linked Archon run (found through the item's conversation; the evidence says when Archon lists none); the decision closes once the search answers, and the item stays reserved until then                                                                                                                                                                                                                          |
| GitHub Actions did not run CI (`ci-blocked`: billing, quota, rate limit, outage, unrecognised)   | fix the cause, then follow the replay plan in CI & limits; the decision closes once no unverified entry with that reason is left                                                                                                                                                                                                                                                                                           |
| imported pending CI with an abbreviated head SHA (`import`, see [importing](import-legacy.md))   | resolve it once CI ran on that head; Mission Control never counts it as passed                                                                                                                                                                                                                                                                                                                                             |
| Actions usage threshold reached or forecast (`ci-budget`)                                        | raise the limit, reduce CI usage (see the advisor), or resolve with a note; each threshold fires once per billing period                                                                                                                                                                                                                                                                                                   |
| quota window exhausted (`capacity`)                                                              | nothing to do; new work waits for the reset and running work continues. It closes at the reset and says whether launches resume (only while autonomy is active)                                                                                                                                                                                                                                                            |
| budget, Draft rule without write token, refused Draft restore or `Refs` rewrite, launch problems | resolve with a note after acting                                                                                                                                                                                                                                                                                                                                                                                           |
| Draft rule on a pull request with ambiguous provenance                                           | check the listed evidence; if automation opened it, mark it Draft (or fix its body) on GitHub yourself; then resolve with a note                                                                                                                                                                                                                                                                                           |
| Draft guard failing or not succeeded recently                                                    | check the last error on the Operator page (token, network, GitHub status); the decision closes on the next successful guard run                                                                                                                                                                                                                                                                                            |
| run carrying an item this database does not know (`foreign-item`)                                | find the other Mission Control instance (or the restore that lost the item); autonomous launches are held while it is open; dismiss it to accept the run, otherwise it closes when the run ends                                                                                                                                                                                                                            |
| competing workflow active on a project (`competing`)                                             | disable that workflow's Archon trigger binding for the repository; every start in the project waits until no run of it is open or started within `orchestrator.competingLookbackHours`, and the decision then closes                                                                                                                                                                                                       |
| merges outside Mission Control (`merge-outside`)                                                 | decide whether the merge queue keeps running; Mission Control only reports it and never triggers it; it closes after the lookback without a run                                                                                                                                                                                                                                                                            |
| another launcher on a project (`foreign-launcher`, only while autonomy is active)                | stop the other launcher (trigger binding, CLI, chat session, Archon UI) for that project; autonomous starts there wait, other projects continue, and you may still start items yourself; it closes after the lookback without such a run                                                                                                                                                                                   |
| orchestrator tick hung (`orchestrator-hung`)                                                     | a tick runs longer than the lease; nothing else starts meanwhile and it sends nothing without renewing the lease; restart Mission Control if it does not close on its own                                                                                                                                                                                                                                                  |

Automatic actions (for example resuming a failed publish step once) are documented on the
Decisions page with what, why and evidence links.

## One scheduler per project

Mission Control must be the only launcher on the projects it governs. It marks every run it
launches with `mission-control-item: <id>`, so a run without that marker was started by something
else. A run counts while it is open or started within `orchestrator.competingLookbackHours` (24).

- A run of a workflow in `orchestrator.competingWorkflows` (`archon-build-queue` by default) holds
  every start in its project, yours included, and raises a `competing` decision. Disable the
  workflow's trigger binding for that repository; Mission Control never changes Archon.
- A run of a workflow in `orchestrator.mergeWorkflows` (`archon-merge-queue`) is only reported
  (`merge-outside`). Mission Control never merges and never triggers it.
- Any other unmarked run (a trigger binding, the Archon CLI, a chat session, Archon's UI) holds
  autonomous starts in its project, with the reason listed under each queued item there. While
  autonomy is active it also raises one `foreign-launcher` decision per project, naming the run,
  its workflow and start time; while autonomy is off it is only listed. Other projects keep
  launching, and you can still start an item there yourself. `orchestrator.holdForeignLaunches:
false` turns this hold off.
- A run whose marker names an item this database does not know (another Mission Control instance,
  or a restored database) holds all autonomous launches until you dismiss its `foreign-item`
  decision or the run ends. A tick whose read of Archon's runs list fails holds all autonomous
  launches and keeps that decision open.

Dismissing a `competing`, `merge-outside` or `foreign-launcher` decision does not lift its hold;
the hold ends once the lookback holds no such run. Two Mission Control processes on one database
launch an item once: autonomous actions renew the orchestrator lease right before sending and
are refused without it, and the launch intent is claimed atomically. Both may still create an
Archon conversation for the same item before that claim, for example an operator start beside the
other instance's orchestrator. The launch that loses the claim keeps the item on the winner's
conversation and raises an `unused-conversation` recovery decision naming the empty one; Mission
Control never deletes anything in Archon.

## Capacity and strategy

The **Capacity & strategy** page shows the AI subscription windows you configured
(`quota.windows`, see [capacity](capacity.md)), GitHub Actions minutes, host headroom, a forecast
per window and, for every queued item, whether it would start now, wait (which limit, until when)
or should be downsized.

- **Choose a mode.** `conservative` (the default) keeps 40 % of each window in reserve and starts
  only light items; `balanced` spreads use evenly until each reset; `maximize-included-usage` uses
  what the subscription already includes before the reset, prefers items that finish before it,
  and starts only light items near the end. The selector needs an operator who sees every realm;
  every change is audited.
- **Enter a reading** when no official source feeds a window: the used share in percent (or the
  used units for a units window), optionally the reset time (UTC) and a note. Without a reset
  time the entry keeps the window's known reset while that is still ahead; an empty used share is
  refused, never read as 0 %. It is stamped with your name and the time, stays fresh for
  `quota.manualMaxAgeMinutes` (120) and is audited. Read
  the value from the provider's own display, for example `/usage` in Claude Code or `/status` in
  the Codex CLI.
- **Unknown is careful.** A window without a fresh reading admits only light items, in every mode.
- **Unconfigured holds.** While `quota.windows` is empty, or an owner of a configured repository
  lacks `quota.githubActions.enforce` and `ci.accounts.<owner>.includedMinutes`, every queued item
  shows `included usage not configured (no paid overage)` and autonomous launches wait; you can
  still start an item yourself. See
  [capacity](capacity.md#no-paid-overage-what-has-to-be-configured).
- **Override.** An item held only by the strategy shows **Start (override strategy)** in Backlog.
  The start is audited as `strategy.override`; host, security, budget and queue reasons still
  refuse it, and so does a GitHub Actions hold (larger runners, minutes beyond the included
  allowance, usage unknown), because that start could spend paid minutes. Conservative mode's 20 %
  Actions reserve is not such a hold: a start that still fits the included minutes can be
  overridden.
- **Downsize** is advice only: change the item's class yourself if a smaller package fits.
- **Exhausted.** New work waits for the reset, running work continues (Mission Control never
  cancels it), and a `capacity` decision records the window and reset. The hold releases by
  itself at a known reset, with no message or action from you. After the reset the window
  is unknown until a fresh reading arrives, and launches resume only while autonomy is active;
  with autonomy disabled nothing starts on its own.

## CI budgets and blocked verification

The **CI & limits** view (developer role; confirmations need the operator role) watches GitHub
Actions for every configured repository. Mission Control only reads GitHub Actions: it never
dispatches, re-runs or cancels a run.

**What is read, and when it is unavailable.** Every refresh interval (`ci.refreshMinutes`) it
reads the repository's visibility, its active workflows and their files, the runs of the current
billing period with their jobs (each run once, at most 20 per refresh), and the owner's
GitHub-reported Actions usage and budgets. A read the token is not allowed, or an endpoint GitHub
does not offer, shows as "unavailable" with GitHub's answer; nothing is estimated in its place.
Usage is shown only to users who see every project of that owner, because GitHub's usage report
names repositories.

**Public and private repositories.** Standard GitHub-hosted runners are free on public
repositories, so their jobs count 0 billable minutes; larger runners always count, self-hosted
runners never do. Private repositories count every GitHub-hosted job, rounded up to whole
minutes. No per-OS multiplier is applied.

**Period, forecast and alerts.** The billing period starts on `ci.accounts.<owner>.resetDay`
(default the 1st) and the view shows its reset date. The forecast per workflow is billable
minutes so far ÷ elapsed days × days in the period, measured from the watched repositories' job
timestamps; it shows "no data" in the first day. GitHub reports account usage per calendar month,
so the account forecast extrapolates GitHub's reported minutes the same way. When
GitHub-reported minutes or net spend, or the account forecast, reach a percentage in
`ci.alertPercent` of the operator-entered included minutes or budget, a `ci-budget` decision is
raised once per threshold and period. It belongs to the owner, not to a project, so only users
who see every project of that owner see it. With a `resetDay` other than 1 the calendar month is not
the billing period: the reported figures are still shown, but the account forecast reads "not
comparable" and they raise no alert. An included-minutes or budget limit you did not enter reads
"not set" with its configuration key.

**Blocked verification queue.** When GitHub refuses a job (the job's annotation names billing,
a quota, a rate limit or an outage; a failed job that never ran a step under any other wording is
`unrecognised`, quoting the annotation) or a run stays queued longer than `ci.queuedOutageMinutes`,
or a job that ran loses its runner or hits the artifact or cache storage quota,
the ledger records one entry per repository, head SHA and workflow: the reason and GitHub's
message, when GitHub first refused it, the pending jobs, the workflow's dispatch inputs, the
blocked run and the local evidence (the latest completion report Mission Control wrote for an
item on that branch). The entry is **UNVERIFIED** until a run of the same workflow passes on that
exact SHA (**verified**). A run in which a job executes and fails marks it **failed**; a run
whose unfinished jobs were cancelled before they started leaves it unverified. When the pull
request's head moves or it closes, the entry is **superseded** and never counts as passed. Every
change is in the CI history and the audit log. While an entry is unverified, the pull request's
checks show "blocked" instead of passed, a paused item stays in `waiting_external_ci`, and items
depending on it wait.

**Probe.** For each repository with unverified entries, the probe reads what happened since the
first block: a later run whose jobs started means `available`, a later refused run means
`blocked`, and a passed period reset with no run since means `unknown`. When a run of that
repository could not be read this tick, the probe says `unknown` with GitHub's answer.

**Replay plan.** One step per unverified SHA and workflow: per stack of pull requests, the top
first, then the rest from the bottom up. Identical SHAs, SHAs already verified for that workflow,
superseded and failed entries are skipped with the reason. Each step has a link and a
`gh run rerun <run> --failed --repo <repo>` command that re-runs the refused jobs on the same SHA.
A step that uses billed minutes (private repository or larger runners) or a manually dispatched
workflow shows its command only after an operator confirms it ("Confirm this step"); the
confirmation is audited. When the probe is not `available`, run step 1 alone first. You run the
commands; Mission Control then reads the results and verifies each SHA.

**Efficiency advisor.** Read-only recommendations from the workflow files and run history:
duplicate push/pull_request triggers, missing concurrency groups, workflows run for
documentation-only changes, dependency installs without a cache, heavy jobs on every commit, and
the same commit running a workflow more than once. Each recommendation states its saving, its
quality or security risk, and how every required check keeps reporting; none removes a job or a
check.

## Recovery runbook

Host health → "Open the recovery runbook". Each step runs only when you confirm it and is written
to the audit history. Mission Control never restarts or reconfigures anything.

1. **Online backup** of Archon's SQLite database through a read-only connection (`VACUUM INTO`
   into `dataDir/backups/`), followed by `PRAGMA integrity_check` on the copy. For PostgreSQL the
   page shows a `pg_dump` command instead.
2. **Checkout inventory** of unfinished runs. With the read-only worktree mount, "Save backup"
   writes a complete backup (below) to `dataDir/recovery/<run>/<UTC stamp>/`; otherwise the page
   shows the commands to run on the Archon host, including the bundle of unpushed commits.
3. **Controlled restart** — the commands to run yourself (Compose with `init: true`, or systemd).
4. **Verification** — Archon answers, PID 1 is an init, zombies and headroom are within limits, no
   running run without an owner. Then recover orphaned runs on the **Recovery** page, one
   confirmed action each.

### Run classes

Every Archon run has one class, decided from Archon's facts only and shown with its evidence on
the Recovery, Developer and run pages and in `list_active_runs`:

| Class              | When                                                                                          | What Mission Control does                                        |
| ------------------ | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `active`           | Archon reports the owner reachable and activity within `orchestrator.staleRunAfterMinutes`    | nothing                                                          |
| `waiting`          | the run is paused, or Archon lists an attention item for it (approval, question, usage limit) | never treats it as orphaned and never recovers it                |
| `silent-but-alive` | the owner is reachable but there was no activity beyond `staleRunAfterMinutes`                | a warning decision only, as for a multi-hour test suite          |
| `orphaned`         | Archon's `owner_observation` is `unreachable`                                                 | an `owner-died` decision; recovery as below                      |
| `unknown`          | Archon did not observe the owner, or its attention list could not be read                     | nothing; a long silence raises a decision, never an action       |
| `ended`            | completed, failed or cancelled                                                                | a failed or cancelled run an item waits on gets the resume check |

Archon never ends a run whose owner died on its own: its status stays `running`. Only the class
tells an orphaned run from one that waits or works quietly.

### Recover: the resume check

The Recovery page shows, for each orphaned run, each failed run with a working path and each
cancelled run an item waits on, what a continuation can do and why:

- **`resumable`** — the run failed, its worktree is present and its branch intact, and Archon's
  node states are known: Archon's resume skips the completed nodes (they are listed). This is
  the case of a foreground `respond` or `resume` that was killed: the run is `failed`, its
  worktree untouched.
- **`adopt`** — the branch is kept but the run cannot be resumed: the worktree is gone, the run was
  cancelled, or it is an orphaned `running` run (Archon resumes only failed runs, and its abandon
  removes the worktree while keeping the branch). A new run adopts the branch: the next launch of
  the Mission Control item the run belongs to.
- **`manual`** — neither: Mission Control cannot read the checkout (a checkout or backup directory
  it cannot read names the error), the branch is missing or unknown, or an adopt would need an
  item and the run has none that waits on it. Inspect it on the Archon host. Recover is not
  offered.

**Recover** (Recovery page, or the `owner-died` and failure decisions of a Mission Control item)
reads the run and Archon's attention list again first and refuses a run that is waiting, alive,
of unknown owner or completed, or that has an intent without an outcome. It then writes the
complete backup and refuses to go on without it. A `resumable` run is resumed; an orphaned run is abandoned and its
item released, so the item's next launch adopts the branch; for a failed or cancelled run the item
is requeued to adopt it. Uncommitted work an abandon removed is in the backup: apply
`uncommitted.patch` and copy `untracked/` into the adopting run's worktree if you need it. The
`owner-died` decision of a run no Mission Control item launched offers only Abandon run, which backs
the run up completely first; continue its work by hand from the kept branch.

Mission Control continues runs only through Archon's HTTP API, so Archon runs every continuation
itself, detached from Mission Control; nothing is ever sent with `--force`. Do the same from a
shell: `archon workflow resume --detach` and `respond --detach`, because a foreground
continuation ends with its process and leaves the run `failed`.

### No second continuation

- Mission Control resumes only a run Archon reports `failed`, read live from Archon before every
  resume; a run that is already running again is refused with nothing sent.
- Every resume carries the idempotency key `resume:<run>:<the end Archon recorded>` (the run's
  `completed_at`, the same for Resume, Recover and the automatic resumes), every abandon
  `abandon:<run>`, every adopting launch `adopt:<run>`. The key is claimed in the same database
  transaction that records the intent, so a retried tick, a second instance or an operator acting
  at the same moment gets "already in flight" or "already done" and sends nothing. A key is free
  again when Archon refused the action or it never reached Archon. A resume or abandon whose answer
  never came (a timeout) holds its key until the next attempt reads the run from Archon: if Archon
  still reports the same failure, or the run still unfinished, the action never took effect, its
  intent is marked `lost` and the key is free.
- When Archon answers that a run is **already continuing in another process**, the intent is
  recorded as `skipped` and the result says "skipped, in flight"; nothing is started a second time
  and the item is not marked failed. An automatic resume that is skipped as in flight, or whose
  answer never came, leaves the item on its run, so no requeue can adopt a branch Archon may still
  be writing to. Each such attempt uses one of the item's automatic resumes; once they are used
  up, the failure goes to an operator. When the last resume was for the same failure, that
  decision names it as skipped or unanswered and says not to requeue yet: check the run in Archon
  first, because a requeue starts an adopting launch on the run's branch. A resume skipped for an
  earlier failure of the run does not count: that continuation has ended.

### Backups before every intervention

Before Mission Control abandons, cancels, resumes or adopts a run — by an operator, through
Recover, or on its own (the failure policy's automatic resumes, the adopting launch after a requeue
or a pause, `autoAdopt`) — it writes a complete backup into a new `dataDir/recovery/<run>/<UTC stamp>/` directory in the data volume (directory
`0700`, files `0600`). An earlier backup is never overwritten:

| File                | Content                                                                                                        |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `uncommitted.patch` | `git diff --binary HEAD` of the worktree                                                                       |
| `untracked/`        | copies of untracked, not ignored files (with the artifacts up to 50 MiB; symlinks and the rest listed skipped) |
| `unpushed.bundle`   | `git bundle create … HEAD --not --remotes`: every commit on no remote; absent when there is none               |
| `artifacts/`        | the run's artifacts directory (`<project>/artifacts/runs/<run>/`, with `review/report.md`, `pr-body.md`, …)    |
| `run.json`          | the run as Archon reports it at that moment: status, node states, owner observation                            |
| `manifest.json`     | HEAD, branch, the repository's git directory, and path, size and SHA-256 of every file above                   |

The SHA-256 of `manifest.json` itself is in the result, the intent, the audit entry and the
recovery log. Git only reads, the worktree is left exactly as found, and Mission Control never
runs `reset`, `clean`, `checkout` or `stash`. This needs the worktree mount at Archon's own path
([configuration](configuration.md#worktree-mount-for-recovery-backups)). Each git read stops after
30 s: a hung mount or a locked checkout fails the backup with `git <command> timed out after 30 s`,
writes nothing, and the intervention is refused or the cancel goes ahead as below.

- **Abandon, resume, adopt and Recover** are refused when no backup can be written; the error says
  why. Back up by hand on the Archon host and act in Archon's UI if you accept the loss. Without
  the worktree mount no backup can be written, so Mission Control then resumes and adopts nothing.
  A refused automatic resume hands the failure to an operator as a failure decision; a refused
  adopting launch raises a launch decision and the item stays queued. A worktree that is gone fails
  the backup before an abandon or a resume; before an adopt it is recorded as absent, and the
  branch is bundled from the repository an earlier backup recorded. An adopting launch or an
  automatic resume that is retried uses the newest backup taken after the run ended, not a new
  one: an ended run no longer changes. Your own Resume and Recover always write a new backup.
- **Cancel** (Pause running item, Cancel launched runs) tries the backup and always goes ahead;
  the intent and the audit entry record the directory or `no backup: <reason>`, and the result
  says `backed up to <dir>` or `not backed up: <reason>`.
- A backup that skipped files (cap, symlinks, files gone meanwhile) says how many in the result and
  the decision, and records the count as `backupSkipped`; `manifest.json` lists each with its
  reason.

To restore into a fresh clone of the repository:

```sh
git fetch <backup>/unpushed.bundle HEAD:refs/heads/recovered   # unpushed commits
git checkout recovered
git apply --binary <backup>/uncommitted.patch                   # uncommitted changes
cp -a <backup>/untracked/. .                                    # untracked files
```

A backup taken after the worktree was gone bundles `refs/heads/<branch>` instead of `HEAD`.

### Recovery log

The Recovery page lists every recovery action, newest first: time, run, the run's class and its
evidence, action (`recover`, `abandon`, `cancel`, `resume`, `adopt`), outcome and reason, backup
directory and manifest SHA-256, and whether an operator or Mission Control acted. Each entry is an
audit entry `recovery.<action>` on the run, so it is as append-only as every other audit entry and
shown only to users who see the run's project. Assistants read it with `get_recovery_log`.

### Resuming after restarts

Every Archon action is an intent in the database before it is sent, so after a restart of Mission
Control, Archon or the host nothing is sent twice: a launch whose outcome was not recorded is
linked to the run carrying its marker, running items are re-read from Archon, and a time box that
expired meanwhile turns autonomy off on the first tick. A run whose owner died during the restart
is `orphaned` and raises an `owner-died` decision; a run that waits is never one. With
`orchestrator.recovery.autoAdopt` (off by default) and autonomy active, Mission Control recovers an
item's orphaned run itself once that decision has been open for `ownerDeadMinutes`: complete
backup (required), abandon, release; the next launch adopts the run's branch. If the backup or the
abandon fails, it adds "automatic recovery skipped" with the reason to the decision once and
leaves the run to you. Dismissing the `owner-died` decision also leaves it to you.

## Draft guard

The Draft guard keeps pull requests from Mission Control's own runs in Draft and, when configured,
rewrites closing keywords to `Refs`. It runs on its own every `actions.draftGuard.intervalSeconds`,
whether Archon is up or not, and reads pull requests live from GitHub. It writes only to pull
requests whose head branch Mission Control's database ties to a run it launched: the branch a
launched work item records, or the branch a launched run's worktree is checked out for (its
whole path below `worktrees/`). A pull
request a run opens from any other branch has no provenance unless its work item records that
branch, and is left alone. A pull request with only hints (a `github.governedBranchPrefix` match,
an Archon run Mission Control did not launch, a fork head) gets a decision listing the evidence
and no write; one without any evidence is never touched, so your own pull requests stay as you
leave them.

The **Draft guard** card on the Operator page shows its state (active, paused: emergency stop,
inactive: read-only, inactive: no write token, off), its last run and success, consecutive
failures, the last error, the next attempt, the lease holder and a row for every configured
repository: how many governed pull requests and how many with ambiguous provenance were not Draft
at its last read, marked **ok**, **stale** (not read by the last run), **failing** (its last read
failed, or a write to one of its pull requests did; the row shows the error and when it is read
or tried next) or **never read**. A pill ending in
"failing" means a run failed since the last success: one repository or pull request that could
not be read is skipped, the others are still guarded, and the last error names it (a user limited
to some realms sees the rows of their repositories only, and the last error as withheld, with
which of their repositories it concerns, if any; for an error stored before migration 8 that is
unknown, and the card says so until the next failed run). The "The Draft guard is failing" decision names
no repository and no error: it is shown in every realm, so it points to this card. A repository
whose read failed backs off on its own (doubling from twice the interval up to 15 minutes) while
the others keep the normal interval; a run that only skips it while reading the others does not
count as another failure. When the guard is off (no GitHub token, or both Draft rules off) the
card says so and nothing else.

A restore counts only when GitHub confirms it: the `convertPullRequestToDraft` answer says
`isDraft: true` and a fresh read of the pull request with the read token shows it Draft. Anything
else (GraphQL errors, which GitHub sends with HTTP 200, a missing result, `isDraft: false`, an
answer that is not JSON, or a fresh read that still shows it ready) is audited
`github.restore-draft` `failed` and raises "Could not restore Draft on <repo>#<n>" with GitHub's
error in its text. A failed write backs off for that pull request alone, with the same doubling
and cap as a repository's read, until its head or Draft state changes or the write is no longer
needed; its repository's row shows the error and the next attempt.

## Limits and permissions

The Operator view lists slot caps, reserves, PID and zombie thresholds and budgets (see
[resources](resources.md)), the sign-in mode and users, and which GitHub write actions are on.

**AI integrations** lets an operator create a read-only connection for an AI assistant — client
type, transport, the projects it may read (only projects the operator sees), and an expiry —
copy its credential once, follow the per-client instructions, test it, watch its calls, and
revoke it with immediate effect. An operator sees and manages only connections whose every
project they see. Every change and every call is audited. Exposing the endpoints beyond loopback
is a configuration change, not a button: [AI security](ai-security.md#remote-exposure).
