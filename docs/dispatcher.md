# Mission Control as the only dispatcher

Mission Control's orchestrator is the one process that starts work on the projects it governs. It
needs no chat session: every step below runs in its tick ([architecture D5, D20](architecture.md)),
and everything it needs to continue lives in its database, so it resumes on its own after a
restart of Mission Control, of Archon's container or of the host, and after a quota reset.

Autonomy stays **off** by default and nothing here switches it on. `access.readOnly` and the
autonomy mode are the two keys, exactly as before ([operator manual](operator-manual.md#autonomy-modes)).

## What the dispatcher does

| Step                   | How                                                                                                                                                                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What it launches       | only queued items of its own backlog that are not paused: dashboard requests, labelled issues, and items `amc import-legacy` brought in (they arrive paused; unpausing one approves it). Nothing else.                                                                                        |
| How it launches        | one admitted item per tick through `Orchestrator.act`: it renews the orchestrator lease first, claims the launch atomically, and holds while another launcher is active on the project ([one scheduler per project](operator-manual.md#one-scheduler-per-project)).                           |
| Mandate                | each project's mandate is checked before the item can be admitted (below).                                                                                                                                                                                                                    |
| Completion             | read from Archon's run list and run detail every tick; a finished run gets a completion report (Overview → Completion reports, and the item's trace) and the next eligible item starts in the same tick.                                                                                      |
| Gates                  | every gate becomes an operator decision that lists the gate's options. The one exception is below.                                                                                                                                                                                            |
| Restart                | the lease, intents, items, runs and decisions are in the database: an intent sent before the restart is resolved by reading Archon, never re-sent; a running or paused run stays linked to its item; owner-died runs follow [recovery](operator-manual.md#resuming-after-restarts).           |
| Quota                  | an exhausted window holds starts until its reset, and held items then start on their own while autonomy is active; a window with no reset time raises a `capacity` decision and stays held until a fresh reading or Archon's report lifts it — no reset is guessed ([capacity](capacity.md)). |
| GitHub's request limit | one shared client and a visible hold (below).                                                                                                                                                                                                                                                 |

## Mandate boundaries

A project's mandate is enforced before launch, for operator starts as well as autonomous ones.
The matcher is plain on purpose, so every verdict can be explained: it looks for configured
keywords in the work order's title and body, case-insensitively, as whole words or phrases, with
spaces, hyphens and underscores read alike (`data warehouse` matches `Data-Warehouse`). It infers
nothing.

```json
{
  "projects": [
    {
      "codebaseId": "cb-restricted",
      "name": "restricted-project",
      "workflow": "archon-ship",
      "mandate": {
        "restrictedKeywords": ["ETL", "data quality", "data warehouse", "publish", "release"],
        "confirmKeywords": ["analytics", "dashboard", "pipeline"]
      }
    }
  ]
}
```

| Finding                                                                                             | What happens                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a `restrictedKeywords` entry                                                                        | the item is **refused**: the backlog shows `mandate (refused)`, a `mandate` decision names the keywords and the project's rules, and the item is never launched. Dismissing the decision does not lift it; drop the item or correct the keywords. |
| a `confirmKeywords` entry                                                                           | the item **waits for confirmation**: a `mandate` decision asks you to confirm it; dismissing that decision confirms it and the item launches like any other.                                                                                      |
| rules imported by [`amc import-legacy`](import-legacy.md) but no `restrictedKeywords` to check them | every item of the project waits for confirmation, since nothing could check it.                                                                                                                                                                   |
| nothing configured or imported                                                                      | no mandate check.                                                                                                                                                                                                                                 |

The decisions carry the imported rules verbatim as evidence. Write one keyword for each thing the
rules forbid (for example: no universal ETL, data-quality or data-warehouse components for
standalone marketing; nothing published; a restricted project only outside the Data & Analytics
area), and keep broader words that only sometimes cross the line in `confirmKeywords`.

## The one gate Mission Control answers

Archon's attention list gives each gate its options. When a gate offers both `ready` (take the
pull request out of Draft) and `finish` (finish with it still Draft), in any order and whatever
else it offers, Mission Control answers `choose: ["finish"]` on its own — and only:

- on a run Mission Control launched for an item;
- while autonomy is active, which excludes the emergency stop and `access.readOnly`;
- once per gate occurrence, recorded as an autonomous `gate` decision.

Autonomy is read again right before the answer is sent, so an emergency stop engaged during the
tick stops it. If Archon still lists the gate five minutes after it accepted `finish`, the run has
not continued: the gate becomes an operator `gate` decision naming when `finish` was accepted, and
Mission Control does not answer it again. It closes once Archon no longer lists the gate.

It never answers `ready`, never approves a merge and never picks any other option of any gate.
Every other gate, and this one while autonomy is off, is an operator decision. A gate whose options
Archon sends in a shape Mission Control does not know counts as having none, so it is never
answered automatically ([compatibility](compatibility.md)).

## GitHub's request limit

GitHub's core and secondary rate limits are shared by everything that uses the same identity:
Mission Control, Archon's runs and any chat session or script. Inside Mission Control there is one
GitHub client per process, used by the poller, the CI monitor, the Draft guard and the
orchestrator, so there is one poller and no per-run watcher.

- A 429, or a 403 carrying rate-limit headers or GitHub's wording ("API rate limit exceeded",
  "secondary rate limit"), starts a
  **hold**: no GitHub request is sent until the reset or `retry-after` GitHub named, else for a
  backoff that starts at one minute and doubles up to 15. An open `capacity` decision shows it
  and resolves on its own. The hold lives in memory; after a restart the first refused request
  sets it again.
- **Admission counts the budget.** Launches wait during a hold and while fewer core requests than
  `github.apiReserve` (default 500) remain before the reset. A limit at or below the reserve —
  GitHub allows 60 requests an hour without a read token — never counts as low; only a hold stops
  launches then.
- **A run that fails on the rate limit is not a failed item.** Its item keeps the run and its slot,
  an open `auto-resume` decision says so, and while autonomy is active the run is resumed once no
  hold is left and the backoff since the failure or the last attempt has passed (one minute,
  doubling per attempt, up to an hour). Resume it from that decision to go earlier. The same
  wording decides which run failures count. Each resume attempt, also one Archon refuses, uses
  one of the item's `orchestrator.failurePolicy.maxAutoResumes`; once they are used up, or the item has spent
  `orchestrator.budgets.perItemMaxCostUsd`, the failure goes to an operator like any other.

## What replaces `watch.sh`

A chat session used to start one watch script per run. Its functions now live in Mission Control,
or deliberately nowhere:

| `watch.sh` function                                         | In Mission Control                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| wait for the run to finish                                  | the tick reads Archon's run list; no per-run waiter                                                                                                                                                                                                                                         |
| restore Draft on the run's pull request                     | only the [Draft guard](operator-manual.md#draft-guard), by provenance; a pull request without Mission Control provenance is never written to                                                                                                                                                |
| log PIDs and zombies                                        | the Health page and admission, from Archon's cgroup and the host's process table ([deploy-linux](deploy-linux.md), `compose.host.yaml`)                                                                                                                                                     |
| recover a failed publish push (up to 3 times)               | publish-step failures follow `orchestrator.failurePolicy`; a push refused for the `workflow` scope is **not** automated (below)                                                                                                                                                             |
| check a public repository for private markers before a push | not automated, because Mission Control never pushes. The recovery steps below include it; for this repository the check is `bun run check:markers` ([D11](architecture.md))                                                                                                                 |
| post status to a status issue                               | optional: `actions.statusReports` plus `projects[].statusIssue` comments each completion report on that issue, through the write allowlist, audited as `github.status-report`. Off by default, and nothing is posted under `access.readOnly`, the emergency stop or without the write token |

### A push refused for the `workflow` scope

When a run fails because GitHub refused a push that changes `.github/workflows/*` without the
`workflow` scope ([github-auth](github-auth.md#the-workflow-scope)), Mission Control does not resume
it and never pushes with another credential. The item waits on a `failure` decision that lists the
exact steps with the run's worktree path:

1. check that the change under `.github/workflows/` is intended; if not, remove it from the
   branch in the worktree and continue with step 4;
2. for a public repository, run its private-marker check on the branch;
3. push the branch from the worktree with your own credential that has the `workflow` scope;
4. resume the run (Decisions → Resume, or in Archon); it continues at the publish step and the
   pull request stays Draft.

### Status reports

A status report names the item id and title, the outcome, the workflow, the run id, the runtime,
the failing node and the number of attempts. It carries no Archon address. On a public repository
the title becomes public: enable it only where the titles may be.

## Cutover from chat sessions

1. Keep autonomy disabled. Update Mission Control, import the file-kept backlog
   ([import-legacy](import-legacy.md)) and set the `mandate` keywords of every restricted project.
2. Review the imported items in the Backlog and unpause those that may start.
3. Stop the chat sessions' launches on every governed project: end their background waiters and
   watch scripts, and launch nothing there from a chat or the Archon CLI. Until you do, each of
   their runs (it carries no Mission Control marker) raises a `foreign-launcher` decision while
   autonomy is active and holds autonomous starts in that project for
   `orchestrator.competingLookbackHours`, so nothing starts twice.
4. Let running chat-launched runs finish; Mission Control only reports them.
5. Enable autonomy (time-boxed first). Once no `foreign-launcher` decision is open, Mission Control
   is the only dispatcher.
6. Retire `watch.sh`: stop its running instances and start no new ones. Draft protection continues
   through the Draft guard, which needs `actions.enforceDraft` and the write token.

## Emergency stop

The emergency stop halts every autonomous start and the automatic `finish` answer, and Mission
Control resumes nothing after a rate limit while it is engaged. Running work is not stopped;
"Cancel launched runs" does that, with confirmation ([operator manual](operator-manual.md#autonomy-modes)).
