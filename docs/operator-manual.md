# Operator manual

## Autonomy modes

Set in the Operator view. Instance-wide controls need an operator whose realms cover every
configured project.

| Mode               | Behaviour                                                                         |
| ------------------ | --------------------------------------------------------------------------------- |
| disabled (default) | reads and shows data; sends nothing to Archon on its own                          |
| time-boxed         | autonomous for 1–24 hours, then back to disabled; must be confirmed               |
| operating hours    | autonomous inside `orchestrator.operatingHours`                                   |
| continuous         | autonomous until changed; needs an explicit confirmation, recorded with your name |

In every mode at most one new run starts per tick, and only an item the scheduler admits.
"Refresh and evaluate now" runs a tick immediately.

**Emergency stop** blocks every Archon action until you clear it. It does not stop runs that are
already in Archon; "Cancel launched runs" is a separate, confirmed step that cancels the runs
Mission Control started (their worktrees and branches stay, and the items are paused so the next
launch adopts their work).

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
- **New request** adds an item to a project; with `actions.createIssues` and a write token you
  can also open a GitHub issue for it.
- Reordering never touches a running item. **Pause running item** cancels its Archon run only
  after you confirm; the worktree and branch stay and the next launch adopts them.
- Project priorities and project pause live in the Operator view.
- Every change is stored in an append-only history with who and when.

## Decisions

Mission Control escalates only what its policy cannot decide:

| Decision                                                                                         | Your options                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gate (approval or question in a workflow)                                                        | approve, reject, answer — Mission Control never answers gates; the decision closes once Archon no longer waits                                                                                    |
| failure outside the auto-resume policy                                                           | resume the run, requeue the item (adopts the run's work), or resolve                                                                                                                              |
| owner died / stale run                                                                           | back up uncommitted work, abandon, then requeue to adopt                                                                                                                                          |
| launch cannot be confirmed (Archon's search keeps failing)                                       | open the linked Archon run (found through the item's conversation; the evidence says when Archon lists none); the decision closes once the search answers, and the item stays reserved until then |
| budget, Draft rule without write token, refused Draft restore or `Refs` rewrite, launch problems | resolve with a note after acting                                                                                                                                                                  |

Automatic actions (for example resuming a failed publish step once) are documented on the
Decisions page with what, why and evidence links.

## Recovery runbook

Host health → "Open the recovery runbook". Each step runs only when you confirm it and is written
to the audit history. Mission Control never restarts or reconfigures anything.

1. **Online backup** of Archon's SQLite database through a read-only connection (`VACUUM INTO`
   into `dataDir/backups/`), followed by `PRAGMA integrity_check` on the copy. For PostgreSQL the
   page shows a `pg_dump` command instead.
2. **Checkout inventory** of unfinished runs. With a read-only worktree mount, "Save patch backup"
   writes `git diff --binary HEAD`, `git status` and the untracked-file list to
   `dataDir/recovery/<run>/`; otherwise the page shows the commands to run on the Archon host.
3. **Controlled restart** — the commands to run yourself (Compose with `init: true`, or systemd).
4. **Verification** — Archon answers, PID 1 is an init, zombies and headroom are within limits, no
   running run without an owner. Then abandon orphaned runs and requeue their items to adopt the
   work, each as a separate confirmed action.

## Limits and permissions

The Operator view lists slot caps, reserves, PID and zombie thresholds and budgets (see
[resources](resources.md)), the sign-in mode and users, and which GitHub write actions are on.
