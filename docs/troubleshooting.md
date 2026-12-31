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
   save patch backups of unfinished checkouts.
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

**Symptom:** after `docker compose up --force-recreate` the queue, history and settings are gone,
or Archon's runs lost their working files.

**Cause:** everything under `/tmp` (and any path not on a volume) lives in the container's
writable layer and disappears with it.

**Fix:** keep state on a volume. Mission Control refuses to start with a `dataDir` under `/tmp`,
`/var/tmp` or `/dev/shm`; the Compose file mounts `/var/lib/archon-mission-control` on a named
volume and makes the root file system read-only. Check Archon's own data and worktree paths the
same way before recreating its container.

## Other

| Symptom                                     | Check                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| "Unavailable — Archon …"                    | `archon.baseUrl` from inside the Mission Control container; Archon auth settings                                                     |
| actions disabled, "untested version"        | acknowledge the version in the Operator view after reading [compatibility](compatibility.md)                                         |
| GitHub blocks stale                         | token permissions and rate limits; the error is shown next to the block                                                              |
| health panel "unreadable"                   | PID namespace and cgroup mount ([deploy-linux](deploy-linux.md#seeing-archons-processes)); admission refuses starts while unreadable |
| start refused: "auth.mode local … loopback" | use `token` or `proxy` when listening on another address                                                                             |
