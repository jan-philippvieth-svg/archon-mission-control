# Resources and admission control

Before every start the scheduler takes a fresh host measurement and checks, in order:

1. emergency stop, autonomy mode, Archon compatibility, daily launch and cost budgets;
2. host health: PID headroom (`pids.max − pids.current`) at least `minPidHeadroomRatio` of the
   limit and `minPidHeadroomAbsolute` tasks, also after the item's PID estimate when its class sets
   `pids`; zombies at most `maxZombies`; a readable task count. The counters are Archon's cgroup
   when `health.cgroupPath` is set, otherwise Mission Control's own
   ([deploy-linux](deploy-linux.md#monitoring-archon-and-the-host));
3. memory available minus the reserve covers the item's memory estimate; current load plus the
   item's CPU estimate stays below `maxLoadRatio × cores` and outside the reserved cores; free
   disk minus the reserve covers its disk estimate (`resources.reserve`);
4. slots: by default **two medium tasks, or one heavy task plus light background work**, never
   heavy and medium together. Every running Archon run holds a slot, except one whose owner Archon
   reports unreachable (it waits for recovery), and so does every active item whose run is paused
   at a gate or waiting on CI, because it keeps its worktree and resumes into its slot;
5. conflicts with running work: same repository and same branch, one branch stacked on the other,
   overlapping file globs, or the same interface, database or port. Conflicting work waits;
   independent work in other projects runs in parallel;
6. queue rules: paused, deferred, unmet dependencies, project paused; and, while included usage is
   not fully configured, a hold on autonomous starts only
   ([capacity](capacity.md#no-paid-overage-what-has-to-be-configured));
7. the quota strategy, for configured windows and enforced GitHub Actions owners: it can only add
   reasons, never remove one (see [capacity](capacity.md)).

Every refusal is shown with its reason next to the item on the Backlog page.

**Task classes.** `light`, `medium`, `heavy` carry configured estimates for CPU, memory, disk,
runtime and tokens. Runtime, tokens and cost are refined from completed runs of the same workflow
(weighted mean) and labelled "measured (n runs)"; CPU, memory and disk stay "estimate (config)"
because Archon does not report host usage per run. The forecast is shown per item; completion
reports show the actuals.

**Phases.** An item whose PR waits on external CI with no Archon step running locally holds only a
light slot, leaving capacity for other work. It waits on external CI while its PR has checks that
have not completed, or while its PR head has unverified CI in the blocked verification queue
(GitHub refused the jobs); blocked CI never counts as passed. An item whose dependency is done but
whose dependency's branch has unverified CI waits too.

**Aging.** Waiting items gain `agingPerHour` up to `agingMax`. An item at the maximum that is
blocked only by capacity reserves it, so lower-priority work cannot starve it.

## Enforced versus advisory

| Enforced (by Mission Control)         | Advisory (shown, not controlled)                         |
| ------------------------------------- | -------------------------------------------------------- |
| refusing new starts on any rule above | CPU, memory and processes of runs already inside Archon  |
| budgets per item and per day          | runtime overruns of a running run (raised as a decision) |
| slot caps and conflicts               |                                                          |

Mission Control has no control over Archon's processes. It never kills, cancels or throttles
running work to free capacity; overload only stops new starts and raises alerts.

Tests use simulated measurements only (`tests/unit/scheduler.test.ts`).
