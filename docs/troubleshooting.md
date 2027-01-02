# Troubleshooting

## Zombie processes and PID exhaustion

**Symptoms:** "fork: Resource temporarily unavailable", workflows failing to start tools, the
Host health panel showing low headroom, many zombies, or "PID 1 does not reap".

**Cause:** a container's PID 1 is the application itself (for example `bun` or `node`) instead of
an init. Orphaned child processes — git, shells, language servers started by agents — exit but are
never reaped, and every zombie keeps its PID until the cgroup's `pids.max` is reached.

**What Mission Control does:** it shows tasks against `pids.max`, zombies grouped by command with
age and parent, and whether PID 1 is a known init. Below the configured headroom, or above the
zombie limit, it refuses new starts. It does not restart anything.

**Fix:**

1. Follow the [recovery runbook](operator-manual.md#recovery-runbook): back up Archon's database,
   save backups of unfinished checkouts.
2. Run Archon with an init: `init: true` in Compose, `docker run --init`, or `tini`/`dumb-init` as
   entrypoint. Recreate the container (`docker compose up -d --force-recreate <archon-service>`).
3. Verify in the runbook's step 4, then abandon orphaned runs and requeue their items so the next
   launch adopts their work.

Note: cgroup `pids.current` counts tasks (threads), so it is larger than the process count.

## Missing `workflow` scope

**Symptom** (in an Archon run's publish step): `refusing to allow a Personal Access Token to
create or update workflow '.github/workflows/…' without 'workflow' scope`.

**Cause:** the commit touches CI files and the token Archon pushes with lacks the scope.

**Fix:** give Archon's token the `workflow` scope (classic) or Workflows: Read and write
(fine-grained) for that repository — only if CI changes by Archon are intended — then resume the
run from the Decisions page. Mission Control's own tokens never need it
([github-auth](github-auth.md)).

## State lost after recreating the container (`/tmp`)

**Symptom:** after the container was recreated the queue, history and settings are gone,
or Archon's runs lost their working files.

**Cause:** everything under `/tmp` (and any path not on a volume) lives in the container's
writable layer and disappears with it.

**Fix:** keep state on a volume. Mission Control refuses to start with a `dataDir` under `/tmp`,
`/var/tmp` or `/dev/shm`; the Compose file mounts `/var/lib/archon-mission-control` on a named
volume and makes the root file system read-only. Check Archon's own data and worktree paths the
same way before recreating its container.

## Jobs refused for billing

**Symptom:** a pull request's checks fail within seconds, the CI & limits view lists the commit
as UNVERIFIED with reason `billing`, and a `ci-blocked` decision is open. The job's annotation
reads:

```
The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings
```

(older wording: "…because the spending limit for Actions and Packages has been exceeded").
When GitHub words a refusal in a way Mission Control does not recognise, a failed job that never
ran a step is recorded with reason `unrecognised` and its annotation quoted; read the annotation
for the cause, then follow the same steps.

**Cause:** GitHub did not run the job. Nothing was tested, so Mission Control does not count the
check as passed, keeps the item in `waiting_external_ci`, and holds back items that depend on it.

**Fix:**

1. Fix the payment method or raise the Actions spending limit or budget in the account's
   GitHub billing settings (an organization owner or billing manager can).
2. Watch the probe line of the replay plan in CI & limits. It turns `available` once a later
   run in the repository starts its jobs.
3. Run the replay plan's steps in order, stack tops first; for billed or manually dispatched
   workflows confirm each step first, then run the shown `gh run rerun … --failed` command (or
   use "Re-run failed jobs" on the linked run page). GitHub only re-runs a run within 30 days;
   after that, push or dispatch on the branch instead.
4. Mission Control reads the result: a pass on the exact SHA verifies the entry, a real failure
   marks it failed, and the decision closes once no entry with that reason is left.

Mission Control never starts, re-runs or cancels a run itself.

## Quota resets and rate limits

- **Included minutes reset** at the start of each billing period. CI & limits shows the period
  and its reset date; set `ci.accounts.<owner>.resetDay` when the account does not reset on the
  1st. A reset alone does not prove GitHub runs jobs again: the probe says `unknown` until a run
  starts, so run step 1 of the replay plan alone first.
- **Forecasts** are minutes so far ÷ elapsed days × days in the period. They show "no data"
  during the first day of a period. GitHub reports usage per calendar month, so with a
  `resetDay` other than 1 the account forecast reads "not comparable" and GitHub's figures raise
  no `ci-budget` alert; the per-workflow forecasts still measure the period.
- **GitHub API rate limit:** the view shows the remaining requests and the reset time. When
  fewer than 5% (at least 50) are left, the report notes "CI reads deferred" and the usage,
  history and advisor reads wait; blocked SHAs keep being checked. A rate-limited answer stops
  every GitHub request of Mission Control until the reset or a backoff passes, holds launches and
  shows a `capacity` decision ([dispatcher](dispatcher.md#githubs-request-limit)); entries stay
  UNVERIFIED until GitHub answers again.

## Sign-in loops or the cookie is not `Secure` behind a proxy

Behind a TLS-terminating reverse proxy, Mission Control sees plain HTTP. It treats a request as
HTTPS only when the proxy's address is in `server.trustedProxies` and the proxy sends
`X-Forwarded-Proto: https`; the cookie is then `__Host-amc_session; Secure`.

- **Cookie without `Secure` behind your proxy:** the peer address Mission Control sees is not in
  `server.trustedProxies` (in Docker it is often the bridge gateway, not `127.0.0.1`), or the
  proxy does not set `X-Forwarded-Proto`. Entries are IPv4 addresses or CIDRs; `/0` is refused.
- **Sign-in on `http://127.0.0.1:4310` does not stick once `ai.http.publicUrl` is `https`:** the
  cookie is then always `Secure`, and some browsers (Safari among them) do not store `Secure`
  cookies over plain HTTP, even on loopback. Use the public HTTPS address, an SSH tunnel with a
  browser that treats `localhost` as secure, or sign in through your proxy.
- **Signed out after switching between HTTP and HTTPS:** the two use different cookie names
  (`amc_session` and `__Host-amc_session`); sign in once on the address you use.

## `amc expose-check` fails

Each line names its check ([runbook](https-exposure.md)):

- `expose.config` — set `ai.http.exposure: "external"` and `auth.mode: "token"` in a reviewed change.
- `expose.tls` — `ai.http.publicUrl` must be `https` on a DNS name, and equal `AMC_PUBLIC_HOST`.
  A warning that the overlay is off is expected when your own proxy terminates TLS.
- `expose.cookie` — a warning means `server.trustedProxies` lacks `127.0.0.1/32`, the overlay's
  Caddy; the cookie is `Secure` but not `__Host-` prefixed.
- `expose.routes` — a forwarded path answered without credentials; the line lists it. Do not go
  public until it passes.
- `expose.scopes` — a warning that no HTTP connection is active yet is normal before step 7.
- `expose.dashboard` — `AMC_PUBLISH_ADDRESS` is not loopback; the dashboard port would be public.
- `expose.live` — `--url` must be the `https` public address. "unreachable" means DNS, the
  firewall, or `AMC_HTTPS_PUBLISH_ADDRESS` still on `127.0.0.1`; any non-404 for the dashboard,
  `/api/read/v1` or `/healthz` means a proxy forwards more than it should.

## Caddy gets no certificate

`docker compose -f compose.yaml -f compose.https.yaml logs caddy` shows the ACME attempts. The
DNS name in `AMC_PUBLIC_HOST` must resolve to this host, ports 80 and 443 must be reachable from
the internet, and `AMC_HTTPS_PUBLISH_ADDRESS` must no longer be `127.0.0.1`. Caddy keeps its
certificates in the `amc-caddy-data` volume and retries on its own.

## PR hygiene says "ancestry unavailable" or "not evaluated yet"

PR hygiene compares each open PR's head with its base and default branch tips through GitHub's
compare API, at most every ten minutes while the heads stay unchanged. "Not evaluated yet" clears
with the next refresh. "Ancestry unavailable" carries GitHub's answer: a head in a deleted fork,
a token without Contents read access, or the rate limit. A failed refresh is retried after ten
minutes. Ancestry Mission Control could not read never leads to a close recommendation by
itself: such a PR is classified as "unverified" with "review: ancestry unavailable" unless another
comparison Mission Control could read already decides it — for example a readable default-branch
compare that shows its head already integrated, or another open PR that builds on its branch.
The evidence list names which comparisons were read. Its checks and age stay listed there too.
"Inconclusive" means GitHub listed only part of a very long commit list.

## Known operational limits

These come from GitHub or Archon, not from Mission Control. Mission Control works around them
where it can and leaves the rest visible.

- **GitHub's secondary rate limit.** GitHub refuses bursts of requests from one identity with a
  secondary rate limit, and not every GitHub call an Archon run makes retries it (publishing a
  review comment, for example), so such a step can fail. Mission Control holds every GitHub
  request of its own and every launch while a limit is in force, shows the hold as a `capacity`
  decision, and resumes runs that failed on the limit within
  `orchestrator.failurePolicy.maxAutoResumes` ([GitHub's request limit](dispatcher.md#githubs-request-limit)).
  Fewer users of the same GitHub identity make it rarer.
- **Deferred chat dispatch.** A workflow invoked from an Archon chat turn that a background
  notification woke, rather than a message someone typed, is not started right away: Archon
  dispatches it with the next user message, possibly hours later and out of context. Mission
  Control never uses the chat route; it creates a conversation and starts the workflow through
  Archon's workflow-run API. When you drive Archon from a chat yourself, invoke workflows only
  from a turn you typed.
- **Draft-only deliver override.** If an Archon workflow's deliver step marks its pull request
  ready for review, keeping pull requests Draft needs a local override of that step. Compare the
  override with upstream's step after every Archon update: an update can change the step it
  replaces without any error (drift). The [Draft guard](operator-manual.md#draft-guard) restores
  Draft on governed pull requests either way, but only on its next run.

## The Draft guard cannot restore Draft

GitHub refuses a `convertPullRequestToDraft` mutation it does not allow with HTTP 200 and a
GraphQL `errors` array. Mission Control records such a restore only when GitHub confirms it
([Draft guard](operator-manual.md#draft-guard)); otherwise:

- the audit has `github.restore-draft` with outcome `failed` and the error;
- Decisions shows "Could not restore Draft on <repo>#<n>" whose text carries GitHub's error type
  and message (for example `convertPullRequestToDraft refused: FORBIDDEN: …`), and no "Restored
  Draft on …";
- the pull request stays ready, and the guard tries it again only after a per-pull-request
  backoff (doubling from twice `actions.draftGuard.intervalSeconds` up to 15 minutes), or at
  once when its head or Draft state changes; the Draft guard card marks the repository's row
  **failing** and shows the error and the next attempt. The row entry goes away when the write
  succeeds, when it is no longer needed (the pull request fixed by hand, or the rule turned off),
  or when the pull request closes.

**`FORBIDDEN: Resource not accessible by personal access token`.** The write token lacks a
permission the mutation needs, even though it can read the pull request and GitHub reports
`viewerCanUpdate: true` for it. GitHub's answer does not name the permission; the observed
requirement is **Contents: Read and write** in addition to Pull requests: Read and write
([write path](github-auth.md#the-draft-guards-write-path)). Contents: Read and write lets the
token push commits ([what it costs](github-auth.md#what-contents-read-and-write-costs)); if you
do not accept that, turn `actions.enforceDraft` off.

For any refusal, check the write token with the read-only check in
[GitHub authentication](github-auth.md#checking-the-write-token), fix its permissions, and
mark the pull request Draft by hand or wait for the next attempt. Accept a fix only when the pull
request is Draft on GitHub itself, not only in the audit.

## HTTP 400 when answering a gate

The audit shows `archon.answer` `failed` with `→ 400`, or the Answer on Decisions reports it.
Archon refuses an answer to a select gate that does not carry `choose` with one of the gate's
option ids, and one that chooses from a message form. Before 0.2.0's fix, Mission Control read
Archon 0.13.2's option objects as no options, offered a text field and sent no `choose`, and the
Draft gate was never answered automatically. Now:

1. `amc validate` shows `archon.contract` without `[FAIL]`. A `[FAIL]` naming "a select gate …
   whose options read as none" means this Archon sends options in a shape Mission Control does not read; the
   log has `attention options in an unknown shape read as none` with the run and occurrence.
   Answer that gate in Archon ([compatibility](compatibility.md#attention-and-answers-archon-0132)).
2. On Decisions, a select gate lists its options with what each does; pick one, add a note if
   you want, and Answer. Mission Control refuses an id that is not among the gate's options as the
   last tick read them, before anything is sent.
3. "no longer waits at occurrence …, or its options could not be read" means the gate was
   already answered or changed since the last tick, or that tick could not read Archon's
   attention list; nothing was sent. A 409 from Archon on a text answer means the same. Reload
   Decisions after the next tick.

## Other

| Symptom                                     | Check                                                                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "Unavailable — Archon …"                    | `archon.baseUrl` from inside the Mission Control container; Archon auth settings                                                                                                                 |
| actions disabled, "untested version"        | acknowledge the version in the Operator view after reading [compatibility](compatibility.md)                                                                                                     |
| GitHub blocks stale                         | token permissions and rate limits; the error is shown next to the block                                                                                                                          |
| CI usage "unavailable: … 404/403/410"       | the token cannot read billing usage, or the account is not on the enhanced billing platform ([github-auth](github-auth.md#billing-usage-optional)); measured minutes still work                  |
| health panel "unreadable"                   | `health.cgroupPath` no longer names Archon's cgroup, e.g. after Archon was recreated ([deploy-linux](deploy-linux.md#monitoring-archon-and-the-host)); admission refuses starts while unreadable |
| start refused: "auth.mode local … loopback" | use `token` or `proxy` when listening on another address                                                                                                                                         |
