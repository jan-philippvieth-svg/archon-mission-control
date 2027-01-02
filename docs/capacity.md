# Capacity and strategy

Mission Control can hold work back so it does not run into the limits of the AI subscriptions
Archon's workflows use, nor past the GitHub Actions minutes an account includes. The goal is
development progress per unit of capacity that is already paid for, not token consumption: the
strategy never starts work to use quota up, and it prefers finishing what is in flight.

The strategy judges only what you configure. Until every included limit is configured,
autonomous launches hold instead of guessing (see
[No paid overage](#no-paid-overage-what-has-to-be-configured)); an operator's own start is then
admitted exactly as [resources](resources.md) describes.

## The model

| Input                   | Where it comes from                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| AI subscription windows | `quota.windows[]`: one entry per limit, e.g. a rolling five-hour window and a weekly one, in percent or in units with a limit |
| Readings of a window    | `official` (a documented provider source, below), `manual` (entered by an operator, with time and name), or none (`unknown`)  |
| GitHub Actions minutes  | GitHub-reported usage per owner and `ci.accounts.<owner>.includedMinutes`, as on CI & limits                                  |
| Host                    | CPU, memory, disk and PID headroom from host health                                                                           |

A reading is **fresh** while it is younger than `quota.manualMaxAgeMinutes` (manual, default 120)
or `quota.officialMaxAgeMinutes` (official, default 30) and its reset time, when known, is still
ahead. Older readings are **stale**; readings whose window has reset since are **obsolete**. The
latest reading of a window counts, whichever its source. Only a fresh reading is used: a
configured window without one is **unknown**, and an unknown window is treated conservatively in
every mode. Mission Control never fills a gap with an assumed value.

A window is **exhausted** when a fresh reading shows 100 % used, or while Archon reports a run
stopped at a provider usage limit (an attention item of kind `usage_limit`) whose reset has not
passed. Archon does not say which window was hit, so such a report marks every configured window
exhausted until its reset (or, without a reset time, until Archon no longer lists the report, for
example once the run is resumed or ends). A reading recorded here does not lift that hold.

## Provider sources

Retrieved 2026-12-31. Mission Control implements only documented sources and manual entry; it does
not scrape provider pages, work around provider limits or buy overage.

| Provider / plan                 | What the provider documents for subscribers                                                                                                                                                                                                                                                                                                                                                                                                                                              | Implemented as                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Claude Code (Pro, Max, Ultra)   | The status-line command receives JSON with `rate_limits.five_hour` and `rate_limits.seven_day`: "`used_percentage` … Percentage of the 5-hour or 7-day rate limit consumed, from 0 to 100" and "`resets_at` … Unix epoch seconds when the 5-hour or 7-day rate limit window resets". "`rate_limits`: appears only for claude.ai Pro, Max, and Ultra subscribers … it appears only after the first API response in the session." [statusline](https://code.claude.com/docs/en/statusline) | `official`, kind `claude-code-statusline` (below) |
| Claude Code                     | "Subscribers see plan usage bars, activity stats, and a usage breakdown" in `/usage`; the only usage API named is the Enterprise Analytics API, per organisation. [costs](https://code.claude.com/docs/en/costs)                                                                                                                                                                                                                                                                         | manual entry                                      |
| OpenAI Codex (ChatGPT plans)    | Local messages per five-hour period for Plus and Business, "Weekly limits may also apply", remaining limits shown by `/status` in the Codex CLI; no subscriber API. The page now redirects to `learn.chatgpt.com`; on retrieval its text could be read only in summarised form. [pricing](https://developers.openai.com/codex/pricing)                                                                                                                                                   | manual entry                                      |
| Gemini Code Assist / Gemini CLI | "Maximum requests per user per day": Standard 1500, Enterprise 2000; "Once the maximum number of requests per day is reached, no further requests can be made … until the quota resets." No subscriber API. [quotas](https://docs.cloud.google.com/gemini/docs/quotas)                                                                                                                                                                                                                   | manual entry (`unit: units`, `limit: 1500`)       |
| GitHub Copilot (personal plan)  | `GET /users/{username}/settings/billing/premium_request/usage` returns `usageItems` (gross, discount and net quantities and amounts) with no included or remaining quota field. [billing usage](https://docs.github.com/en/rest/billing/usage)                                                                                                                                                                                                                                           | not implemented; Archon does not run Copilot      |
| GitHub Actions                  | GitHub-reported billing usage per calendar month (already read for CI & limits)                                                                                                                                                                                                                                                                                                                                                                                                          | reused                                            |

### Claude Code status-line file

Claude Code hands its documented status-line JSON to a command you configure. Have that command
also write the JSON to a file Mission Control can read, for example in Claude Code's settings:

```json
{
  "statusLine": {
    "type": "command",
    "command": "tee /srv/amc-quota/statusline.json | your-status-line"
  }
}
```

and point a window at it:

```json
{
  "id": "claude-five-hour",
  "label": "Claude 5-hour",
  "provider": "Anthropic",
  "durationHours": 5,
  "official": {
    "kind": "claude-code-statusline",
    "file": "/quota/statusline.json",
    "window": "five_hour"
  }
}
```

In Docker, mount the directory read-only, e.g. `- /srv/amc-quota:/quota:ro` under the service's
`volumes` in `compose.yaml` (not set by default). Each tick reads the file; a reading is stored
when the value, the reset or the file's modification time changed, observed at the modification
time. A missing or unreadable file, a window absent from it, or a reset in the past adds nothing,
so the window ages into unknown. The status line runs only in an interactive Claude Code session;
between sessions the reading goes stale and only light items start — enter a reading by hand to
fill the gap.

## Demand per item

Every figure carries its basis.

| Demand            | Source                                                                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI, per window    | `quota.windows[].demandPercent.<class>` (2 / 8 / 20 %), "estimate (config, class)"; scaled by measured tokens ÷ the class's configured tokens when Archon reported tokens for runs of that class (below) |
| CI minutes        | billable minutes per tested commit of the project's repository over 30 days, "measured per commit (n commits)"; else `quota.ciMinutesPerItem.<class>` (5 / 15 / 30)                                      |
| CPU, memory, disk | `resources.classes.<class>`, as before                                                                                                                                                                   |
| PIDs              | `resources.classes.<class>.pids`, only when set; otherwise "not estimated" and not checked                                                                                                               |
| Runtime           | measured from completed runs of the workflow, else configured                                                                                                                                            |

Measured tokens never cross classes: a run counts only for the class of the item it worked on,
and a run without an item counts for none. A class without such runs keeps its configured
figure. A larger class never needs less than a smaller one: when a smaller class measures
higher, the larger class is raised to that figure and its basis says so ("raised to the light
figure, …").

Job timings carry no item or branch, so CI minutes are a repository figure, labelled so. Public
repositories on standard runners measure 0.

## Modes

Set on **Capacity & strategy** (operator only, audited as `strategy.set`); the default is
`conservative`. For each configured window, with `u` the fresh used share, `R` the demand reserved
for work already running (its full class estimate, except work only waiting on external CI), `d`
the item's demand and `avail = 100 − u − R`:

1. **Exhausted** (every mode): the item waits until the reset.
2. **Unknown** (every mode): only light items start; others wait for a fresh reading.
3. **`conservative`**: only light items start (others: _downsize_), and only while
   `d ≤ avail − quota.strategy.conservativeReservePercent` (40); otherwise wait until the reset.
4. **`balanced`**: spreads use evenly until the reset. With the window `L` hours long and `T` hours
   to its reset, the item starts while `u + R + d` stays below `100 × (1 − T/L)` plus
   `balancedSlackPercent` (10), and below `100 − maximizeReservePercent`; otherwise it waits until
   the pace line reaches it. Without a known reset there is no pace line: only light items start
   until a reading with a reset time arrives.
5. **`maximize-included-usage`**: uses included capacity before the reset. An item starts while
   `d ≤ avail − maximizeReservePercent` (5); one that would fit as light is told to _downsize_,
   others wait until the reset. When `avail` falls below `nearExhaustionPercent` (15) only light
   items start. If the next item would outlast the nearest reset (its runtime estimate) and a later
   admitted item would finish before it, the later one goes first.

**GitHub Actions** (only with `quota.githubActions.enforce: true` and `includedMinutes` for the
owner): an item waits until the period ends when reported minutes, plus
`quota.ciMinutesPerItem.<class>` reserved for every running item in that owner's repositories,
plus its own CI demand would exceed the included minutes (in conservative mode, less a 20 %
reserve) — no paid overage. The reservation keeps several items that each fit from starting
together. While GitHub's figure for the period is unknown, an item with CI demand waits. An item
whose repository ran a job on a larger runner in the last 30 days waits with no end time: GitHub
bills larger runners outside the included minutes.

_Downsize_ is advice: the item is held, and only an operator changes its class (Backlog).

## No paid overage: what has to be configured

Mission Control holds autonomous work at the included limits it can see. It needs all of these;
while one is missing, every queued item shows
`included usage not configured (no paid overage): …` naming what is missing, autonomous launches
wait, and the server log at startup and `amc validate` (check `config`)
warn whenever autonomy could launch (not read-only, an allowed mode):

- at least one AI subscription window in `quota.windows`, ideally fed by the official
  [status-line file](#claude-code-status-line-file) (`amc validate` check `quota.official` warns when
  that file does not exist);
- for every GitHub owner of a configured repository, `quota.githubActions.enforce: true` and
  `ci.accounts.<owner>.includedMinutes`.

An operator may still start an item themselves; only autonomous starts wait.
`quota.holdUntilConfigured: false` turns the hold off (the warning stays), for an installation
that decides without it.

What Mission Control enforces once configured: a window's remaining share less the mode's reserve
and the demand of running work; Actions minutes including those reserved for running items; a
hold on repositories that use larger runners; a hold while a window or the Actions figure is
unknown (light items only for a window, nothing with CI demand for Actions); and the release of
an exhaustion at its reset.

What it cannot enforce, because it never changes a provider account:

- the AI provider's paid "extra usage" (or any pay-as-you-go top-up) must be off in the
  provider's account, or a run that reaches a window's limit is billed instead of stopped;
- the GitHub Actions spending limit must be 0 $ for every owner, so GitHub refuses paid minutes
  instead of billing them; Mission Control only reads usage and never raises that limit.

## Precedence

The strategy is one more check inside admission, after every existing one, and it can only add
reasons. Security (read-only, emergency stop, compatibility), budgets, quality gates and Draft
rules, operator decisions (pause, defer, dependencies) and host limits refuse a start whatever the
strategy says. It never launches anything: launches happen only in the orchestrator's tick while
autonomy is active, or when an operator starts an item. An operator may start an item held only by
the strategy (**Start (override strategy)** in Backlog, audited as `strategy.override`); the
override never lifts any other reason. It never lifts a GitHub Actions hold either (larger
runners, minutes beyond the included allowance, or usage unknown this period): those starts could
spend paid minutes, so Backlog offers no override for them and the server refuses one. Each hold
names its cause and what lifts it: larger runners hold until none of the repository's CI runs in
the last 30 days used them; minutes beyond the included allowance hold until the period's reset;
unknown usage says why GitHub's billing report gives no figure for this period (not read yet or
refused, last read before the period began, or a `ci.accounts.<owner>.resetDay` other than 1, which
GitHub's monthly report cannot measure) and lifts at the next successful read, or once the reset
day or `quota.githubActions.enforce` changes.
Conservative mode's 20 % Actions reserve alone is overridable: that start stays within the included
minutes.

## Exhaustion, checkpoint and resume

Mission Control cannot pause a running Archon run and never cancels one to free capacity. When a
window is exhausted it:

- starts nothing new until the reset; running work continues, and Archon stops a run that reaches
  the provider limit itself. The run's worktree and branch are its checkpoint (adopted by the next
  launch, see [operator manual](operator-manual.md#recovery-runbook));
- raises a `capacity` decision naming the window and its reset (not the run behind a usage-limit
  report, which Capacity & strategy names to the users who may see it), once per reset; without a reset
  time, once per exhaustion — the window keeps its decision for as long as it keeps reading
  exhausted (a dismissed decision stays dismissed), and any exhaustion after the window read
  otherwise — a reading below 100 % or with a reset time, even one recorded while the
  orchestrator was not ticking, or a reading gone stale — raises a new one. While an Archon
  usage-limit report holds the window exhausted, readings stored meanwhile do not end the
  exhaustion. A dismissal is not carried
  across a restart of Mission Control: the decision is raised again. Without a reset time nothing
  can see the window reset. The decision keeps its text while what holds the window changes, so it
  states both ways out: while an Archon usage-limit report holds the window, the hold lasts until
  Archon no longer lists the report and a reading does not lift it; otherwise a fresh reading
  recorded once the provider has reset lifts it. The status column on Capacity & strategy shows
  which of the two holds the window now;
- resolves it once the window no longer reads exhausted — its reset passed, or a newer reading
  shows room — saying whether launches resume. It never claims a reset that was not observed.

A hold with a known reset — a reading's or an Archon usage-limit report's — releases by itself at
that time: no reading, chat message or operator action is needed. After the reset the old reading
is obsolete, so the window is unknown and only light items start until a fresh reading arrives
(the official status-line file provides one on its own). Launches resume **only while autonomy is active** — not read-only,
no emergency stop, a mode allowed by `autonomy.allowedModes`, inside its time box or operating
hours. With autonomy disabled nothing starts on its own.

## Where to see it

The **Capacity & strategy** page (developer role) shows each window with its source, freshness,
used share and reset countdown, a forecast per window (burn rate from the oldest to the latest
reading of the current period, projected use at the reset, when it would run out, demand reserved
and queued, and how many queued items fit in the remaining share after running work and the
mode's reserve — ignoring pacing and class rules, and unknown while usage or the reset is), the verdict
and reasons for every queued item you can see, Actions minutes, host headroom and a log of capacity decisions, mode changes and manual entries. Operators
who see every realm also get the mode selector and the manual entry form. Assistants read the same
through the read-only `get_capacity` tool.

The forecast measures a burn rate only from readings of the current period at least 30 minutes
apart; closer readings would turn a small change into an absurd rate, so the page shows
"insufficient data" for the rate, the projection and the exhaustion time instead. The projection
never exceeds 100 %: a window that would run out before its reset shows when, and that time is
always ahead; a window already at 100 % shows "exhausted now".
