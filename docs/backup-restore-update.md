# Backup, restore and updates

All Mission Control state is one SQLite database, `mission-control.db` (WAL mode) in `dataDir`
(the `amc-data` volume in Compose). Credentials are not in it. The runbook also writes Archon
database copies and run backups under `<dataDir>/backups/` and `<dataDir>/recovery/`; those are
not part of a Mission Control backup — copy them separately if you rely on them.

With Compose, the scripts in `deploy/` do everything below. Each has `--help` and `--dry-run`, and
none deletes data without an explicit flag. Each passes a `compose.override.yaml` (or
`compose.override.yml`) next to `compose.yaml` as the last compose file, as a plain
`docker compose` would load it, unless `.env` says `AMC_COMPOSE_OVERRIDE=off`, and first says
which files it uses (`compose files: compose.yaml compose.override.yaml`). They call `docker`: run
them as the installation's owner in the `docker` group, never with `sudo`, or through a `docker`
wrapper around `sudo docker` ([docker that needs sudo](deploy-linux.md#docker-that-needs-sudo)).
They pass Docker no variables, so the wrapper needs no `--preserve-env`.

## Backup

```sh
./deploy/backup.sh                    # backups/amc-<version>-manual-<UTC time>.db + .sha256
./deploy/backup.sh --label nightly
```

It runs `amc backup --stdout` inside the running container (or a one-off container when the
service is stopped), which takes a consistent copy with SQLite's `VACUUM INTO` while Mission
Control keeps running. `backups/` is mode 0700 and its files 0600: the database holds
`ai_signing_key`, which signs AI OAuth codes and tokens. Copy `backups/` off the host, and keep `mission-control.config.json` and
`.env` too (`.env` in a secret store, not next to the backups).

Without Compose: `bun run src/cli.ts backup --out /srv/backups/mission-control.db`.

## Restore

```sh
./deploy/restore.sh backups/<file>.db --yes
```

It checks the file against its `.sha256`, stops the service, restores with `amc restore --stdin`,
and starts it again. `amc restore` refuses a file that fails SQLite's integrity check or was
written by a newer schema ("restore with the image that wrote it"). It copies the backup next to
the database, syncs the copy and checks it against the backup's SHA-256 and SQLite's integrity
check; only then does it move the replaced database into `pre-restore/<time>/` inside the volume —
it never deletes it — and rename the copy into place. A restore that fails removes the copy and
leaves the database as it was, and the service is not started; the error says "the database is
unchanged". Should moving the replaced files back fail too, the error says the database is
incomplete and names the `pre-restore/` directory to move back before starting the service. When
the error does not say "the database is unchanged" (the restore was killed, Docker failed, or an
older image without this check ran it), check in the data volume that `mission-control.db` exists
and move back every file in a `pre-restore/<time>/` directory the attempt created before you start
the service; this lists the volume:
`docker compose run --rm --no-deps mission-control ls -lR /var/lib/archon-mission-control`.
A restore onto an empty data volume keeps nothing and prints `database restored`.

Restored state keeps its recorded mode; check the Operator view and set it to "disabled" first if
you are unsure. Pending action intents are reconciled against Archon on the first tick and never
re-sent blindly.

## Updates

1. Read the release notes, the [changelog](../CHANGELOG.md) and [compatibility](compatibility.md).
2. Verify and install the new release. Run `update.sh` in the installation directory, the one
   that holds `.env`: it loads the new image and keeps that directory's compose files and scripts.

   ```sh
   (cd <download dir> && sha256sum -c --ignore-missing SHA256SUMS)
   ./deploy/update.sh --version <new> --image-archive <download dir>/archon-mission-control-<new>-image.tar
   ```

   From a source checkout: `git pull`, then `./deploy/update.sh --version <new> --build`; it builds
   `archon-mission-control:<new>` with `docker build` and refuses a `<new>` whose tag is the
   running version's. With a registry: set `AMC_IMAGE` in `.env` and
   `./deploy/update.sh --version <new>` pulls it.
3. `update.sh` takes a `pre-update-<old>` backup, records the previous version, its image ID and
   that backup in `.amc-state/`, sets `AMC_VERSION` in `.env`, and waits until the new container
   is healthy. Should the new image have taken over the previous version's tag, it points the tag
   back to its image and stops before the backup. Database migrations run automatically at start
   inside a transaction.
4. Verify with `docker compose exec mission-control amc validate` and the Overview.
5. Keep the record in `.amc-state/` after acceptance: it is what a rollback returns to. The
   **next** update, whenever it comes, needs `--confirm` (below) to keep this healthy version as
   its rollback target.

Running `update.sh --version <running>` again, without `--build`, does nothing when that version
is healthy; when it is not, for example after a failed update, it starts it again and keeps the
record. With `--build` it is refused, because the build would replace the image a rollback
returns to.

The record in `.amc-state/` stays until it is resolved, so a later update never overwrites the
version and snapshot a rollback returns to. It is resolved by `rollback.sh`, or by confirming the
running version once it is healthy: `update.sh --version <next> --confirm` moves the record to
`.amc-state/confirmed-<time>/` and then records its own, with the confirmed version as the new
rollback target. Without `--confirm`, an update to another version while a record exists stops
before it changes anything with "the update from <old> to <running> is not resolved", naming
`rollback.sh --yes` and `--confirm`. `--confirm` is refused while the running version is not
healthy ("<running> is not healthy, so it cannot be confirmed"); then roll back. With `--dry-run`,
`--confirm` checks the same and moves nothing.

### Patch update within a release

A patch of the running release, built from a source checkout, needs a tag of its own, for
example `--version 0.2.0-<shortsha>` with the commit's short SHA: `update.sh` refuses `--build`
onto the running version's tag. After an accepted update it also needs `--confirm`:

```sh
./deploy/update.sh --version 0.2.0-<shortsha> --build --dry-run --confirm
./deploy/update.sh --version 0.2.0-<shortsha> --build --confirm
```

## Rollback

```sh
./deploy/rollback.sh --yes
```

Returns to the previous image **and** the pre-update backup recorded by the last update, so
nothing written by the newer version stays behind (migrations only run forward). The image is the
one the update recorded by ID in `.amc-state/previous-image-id` (`container=`, the image of the
container that ran before the update, or else `tag=`, the image the previous tag named), not
whatever the tag names now: if the tag has moved, the rollback points it back to that ID before the
restore, and after the start it checks that the container runs that ID and fails if not. If the
image no longer exists, the rollback changes nothing and says how to load or build it again and
record its ID. `previous-image-id` is kept and archived with `previous-version` and
`previous-backup`; a record written by an earlier script has none, and that rollback uses the tag
as it is. The replaced database is kept under `pre-restore/`. Without `--yes` it says what it would
do and exits with an error; `--dry-run` previews without one. If the restore fails, `AMC_VERSION`
is set back, the service is not started and the update record is kept, so the rollback can be
retried. The restore
runs with the previous version's image, which, for 0.1.0, does not yet restore through a verified
copy: start the service only when the error says "the database is unchanged", otherwise check the
database first as described under [Restore](#restore).

## Updating an installation built from a source checkout

This runbook updates an installation that was cloned to `/opt/archon-mission-control`, installed
with `deploy/install.sh --build` at commit `94cde01` and runs read-only, published on loopback,
with token sign-in, to 0.2.0. Such a checkout has no `VERSION` file, so `.env` says
`AMC_VERSION=local` and the running image is `archon-mission-control:local`; the update builds
`archon-mission-control:0.2.0` beside it and records the image ID of `:local` for the rollback.
Run every step as the user that owns the directory; where its Docker needs `sudo`, through the
wrapper of [docker that needs sudo](deploy-linux.md#docker-that-needs-sudo). Rehearse first
(below).

An installation that keeps changes of its own in `compose.override.yaml`, such as the network it
reaches Archon by, keeps them: the new checkout's scripts pass that file after the build overlay.
`94cde01`'s own scripts pass `-f compose.yaml` and so leave the override out; that is why the
rollback below runs the new checkout's `rollback.sh` before it returns to `94cde01`.

### What the update changes

**Database.** Six migrations run at the first start, in one transaction each, and take the schema
from version 4 to 10. They add a table or a column of the new Draft guard table, and migration 8
rewrites the text of decisions that belong to no project but named a repository, an error or a
run ([architecture D21](architecture.md)), and marks a Draft guard error already stored as not
attributed (`last_error_repos`); migration 9 moves each Actions budget alert from a project to
its GitHub owner ([architecture D22](architecture.md)); migration 10 adds the Draft guard's
per-pull-request write backoff; no other row changes:

| Migration | Table               | Holds                                                                                                                       |
| --------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 5         | `draft_guard_state` | one row: the Draft guard's lease, last run and success, failures, and what its last read observed                           |
| 6         | `legacy_imports`    | one row per file `amc import-legacy` read; empty until that command runs                                                    |
| 7         | `draft_guard_state` | column `repo_backoff`: each repository whose read failed, and when it is read next                                          |
| 8         | `draft_guard_state` | column `last_error_repos`: the repositories the guard's last error concerns; an error already stored is marked `unrecorded` |
| 9         | `decisions`         | column `owner`: the GitHub owner an Actions budget alert (`ci-budget`) belongs to; such an alert no longer has a project    |
| 10        | `draft_guard_state` | column `pull_backoff`: each pull request whose Draft guard write failed, and when it is tried next                          |

The rollback restores the pre-update snapshot (schema 4), so it does not depend on undoing them.

**Configuration.** Every key below is new since `94cde01`. An existing configuration without them
parses unchanged; each default is off, or only holds or reports and never writes, except that the
scripts now pass the override a plain `docker compose` loads:

| Key                                                                           | Default                                                | Effect on a read-only installation                                                                                                                                            |
| ----------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actions.draftGuard.intervalSeconds`, `staleAfterMinutes`                     | 60, 10                                                 | none: the guard is `off` while `actions.enforceDraft` and `rewriteClosingKeywords` are off, and `inactive: read-only` under `readOnly`                                        |
| `actions.statusReports`, `projects[].statusIssue`                             | `false`, unset                                         | none: no completion report is commented                                                                                                                                       |
| `github.governedBranchPrefix`                                                 | `"archon/"` (now also a list)                          | unchanged: an existing string means the same single prefix                                                                                                                    |
| `github.apiReserve`                                                           | 500                                                    | holds launches while few GitHub requests remain; read-only launches nothing                                                                                                   |
| `orchestrator.competingWorkflows`, `mergeWorkflows`, `competingLookbackHours` | `["archon-build-queue"]`, `["archon-merge-queue"]`, 24 | a run of a competing workflow in a configured project holds that project's starts and raises a decision; a run of a merge workflow raises a decision only; nothing is written |
| `orchestrator.holdForeignLaunches`                                            | `true`                                                 | acts only while autonomy is active                                                                                                                                            |
| `orchestrator.recovery.autoAdopt`, `ownerDeadMinutes`                         | `false`, 15                                            | none: owner-died runs are only reported, as before                                                                                                                            |
| `projects[].mandate`                                                          | unset                                                  | none: no keyword is checked                                                                                                                                                   |
| `health.cgroupPath`                                                           | unset                                                  | none: health reads Mission Control's own cgroup, as before                                                                                                                    |
| `quota.holdUntilConfigured`                                                   | `true`                                                 | holds autonomous launches while included usage is not configured; autonomy is disabled                                                                                        |
| `.env` `AMC_HOST_OVERLAY`, `AMC_ARCHON_WORKSPACES`                            | absent (= `off`), empty                                | none: Compose runs without `compose.host.yaml`                                                                                                                                |
| `.env` `AMC_COMPOSE_OVERRIDE`                                                 | absent (= `on`)                                        | the `deploy/` scripts pass `compose.override.yaml` when it exists, as the last compose file; without one, none                                                                |

The dispatcher has no key of its own: it is the orchestrator's tick, which launches only while
autonomy is active, and autonomy cannot be enabled while `access.readOnly` is `true`. The new
commands `amc import-legacy` and `amc sessions` run only when an operator calls them.

**The update activates nothing.** `access.readOnly` stays `true`, the autonomy mode stays
disabled, no write token is added and no overlay is switched on. The one new refusal at start: a
project whose `workflow` is listed in `orchestrator.competingWorkflows` or `mergeWorkflows` is a
configuration error, so check that first (below).

### Update

```sh
cd /opt/archon-mission-control
git status --short                 # expect nothing but ?? compose.override.yaml, if you keep one
git rev-parse HEAD                 # expect 94cde01c2b2cc5c09a8dac1c0a136e821f598951
grep '^AMC_VERSION=' .env          # expect AMC_VERSION=local
docker image inspect archon-mission-control:local --format '{{.Id}}'   # the rollback image exists
grep -E '"workflow": *"archon-(build|merge)-queue"' mission-control.config.json   # expect nothing
deploy/backup.sh --label pre-update-manual
git fetch origin
git checkout --detach <NEW_COMMIT>
deploy/update.sh --build --version 0.2.0 --dry-run   # compose files: … compose.override.yaml
deploy/update.sh --build --version 0.2.0
chmod 600 backups/*                # backups written before 0.2.0 kept the umask's mode
docker compose exec mission-control amc validate
curl -fsS http://127.0.0.1:4310/healthz
docker inspect -f '{{json .NetworkSettings.Networks}}' "$(docker compose ps -q mission-control)"
```

The dry run's first line lists the compose files; with an override it ends in
`compose.override.yaml`. Should `.amc-state/` still hold an earlier update's record, the dry run
refuses and names `rollback.sh` and `--confirm`; add `--confirm` to both commands to keep the
running version ([Updates](#updates)). The last command shows the container's networks: every network the
override attaches is still there.

`update.sh` takes its own `pre-update-local` backup and records `local` and that backup in
`.amc-state/` for the rollback. Then check: the banner still says the instance is read-only;
Operator shows the Draft guard `off` or `inactive: read-only`; Health names the Mission Control
container as whose figures it shows; every configured project is listed; `amc validate` does not fail.

### Repeat the AI read-tool acceptance test

Connections, their tokens and OAuth clients are in the database and survive the update. Repeat
the test with the same client and connection as before the update:

1. `docker compose exec mission-control amc connection list` shows the connection `active`, and
   `docker compose exec mission-control amc connection test <ID> --as <operator>` passes.
2. The client's `tools/list` shows the same 14 tools, each `readOnlyHint: true`: `list_projects`,
   `get_project_status`, `list_active_runs`, `get_run_progress`, `get_backlog`,
   `get_pending_decisions`, `get_recent_reports`, `get_host_health`, `get_resource_usage`,
   `get_ci_status`, `get_capacity`, `get_autonomy_status`, `get_recovery_log`, `get_pr_hygiene`.
3. Call each tool once. Every answer has `apiVersion: "1"`, `tool`, `generatedAt` and `data`, and
   validates against [the schema](ai-read-api-v1.schema.json) of this version.
4. `get_host_health` is the only tool whose output has new fields. Each sample now also carries:

   | Field                      | Value without the host overlay                                                                  |
   | -------------------------- | ----------------------------------------------------------------------------------------------- |
   | `cpu.coresScope`           | `mission-control` (the container's CPU limit), or `host` without a limit                        |
   | `memory.scope`             | `mission-control` (the container's memory limit), or `host`                                     |
   | `pids.scope`               | `mission-control`                                                                               |
   | `pids.maxScope`            | `mission-control` (`pids_limit`), or `host` when the kernel's limit applies                     |
   | `hostPids.current`, `.max` | the host's thread count and the lower of `pid_max` and `threads-max`, or `null` when unreadable |
   | `processes.scope`          | `mission-control`                                                                               |

   Scope values are `host`, `archon-cgroup` or `mission-control`; `archon-cgroup` appears only
   once `health.cgroupPath` names Archon's cgroup. A sample stored before the update has no
   scopes, so wait one `health.intervalSeconds` (15 s by default) for a fresh one.
5. The other twelve tools answer with the same fields as before. Their values may include what
   0.2.0 adds, such as a decision "… launches work in … outside Mission Control" or "Merges happen
   in … outside Mission Control" in `get_pending_decisions`, and new reasons that hold launches in
   `get_autonomy_status` and `get_capacity`.
6. The audit log has one `ai.tool.<name>` entry per call, and nothing else by the connection.

### Rollback

```sh
cd /opt/archon-mission-control     # still on the new checkout
deploy/rollback.sh --dry-run       # compose files: … compose.override.yaml
deploy/rollback.sh --yes           # AMC_VERSION -> local, database from the pre-update snapshot
git checkout --detach 94cde01c2b2cc5c09a8dac1c0a136e821f598951
docker compose up -d --wait mission-control    # no -f: loads compose.yaml and compose.override.yaml
docker compose exec mission-control amc validate
```

Roll back with the new checkout's scripts: they pass the override, and the rollback needs only
what the update kept, the ID of the image that ran before it and the pre-update snapshot,
recorded in `.amc-state/`. `94cde01`'s scripts would recreate the container without the override.
Only then check out `94cde01`; the plain `docker compose up` applies its `compose.yaml` (it
differs from 0.2.0's in comments only) and loads the override by itself. Recreate by hand this way, without
`-f`, while on `94cde01`.

The rollback restores the pre-update snapshot: decisions, queue edits, sessions, AI connections
and guard state written since the update are replaced, and the replaced files stay under
`pre-restore/` in the volume. 94cde01 has no foreign-item detection, so check Archon's runs list
for runs launched after the update.

### Rehearsal

Verify the update and the rollback on a copy before touching production:

```sh
deploy/backup.sh --label pre-rehearsal             # in /opt/archon-mission-control
cp -a /opt/archon-mission-control /opt/amc-rehearsal
cd /opt/amc-rehearsal
printf 'COMPOSE_PROJECT_NAME=amc-rehearsal\n' >> .env   # separate containers and volume
sed -i 's/^AMC_PUBLISH_PORT=.*/AMC_PUBLISH_PORT=4311/' .env
grep -q '^AMC_PUBLISH_PORT=' .env || printf 'AMC_PUBLISH_PORT=4311\n' >> .env
grep -nE 'container_name|ports|external|name:' compose.override.y*ml   # see below
deploy/restore.sh backups/<the pre-rehearsal file>.db --yes
```

`COMPOSE_PROJECT_NAME` takes precedence over `name:` in `compose.yaml`. The copy's scripts pass
its `compose.override.yaml`, as production's do, so check that file before the restore for
anything that names production's resources rather than the project's:

- `container_name`: the copy's container would claim production's name;
- fixed host `ports`: they add to `AMC_PUBLISH_PORT`'s and collide with production's;
- volumes with `external: true` or a `name:`: the copy would restore into production's data.

Neutralise them in the copy only, one of two ways:

- Rewrite the copy's `compose.override.yaml` into a rehearsal-only override: keep what the
  rehearsal tests, such as the network Mission Control reaches Archon by, and delete
  `container_name`, the fixed ports and the external volumes, or give them the rehearsal's own
  names and ports. The copy's file overrides production's, which stays untouched.
- Or move the copy's override aside (`mv compose.override.yaml compose.override.yaml.production`
  in `/opt/amc-rehearsal`): no compose call in the copy loads it then, and the copy runs without
  what it adds (so without that network; set `AMC_ARCHON_URL` to an address the copy reaches).

`AMC_COMPOSE_OVERRIDE=off` alone does not neutralise it: it keeps the override out of the
`deploy/` scripts only, while the rollback's plain `docker compose up` and the clean-up's
`docker compose down -v` below still load it.

Every script's first line, `compose files: …`, shows which of the two is in force. Then run the update and
the rollback above with `/opt/amc-rehearsal` in place of `/opt/archon-mission-control` and port
4311 in place of 4310. Before the update,
after it and after the rollback, compare `/healthz`, `amc validate` and the item counts on the
Backlog page. Keep `readOnly: true` in the copy: it reads the live Archon and GitHub, which is
harmless, though it spends GitHub requests of the same token. Remove it with
`docker compose down -v` in the copy, then delete the directory.

## Uninstall

```sh
./deploy/uninstall.sh                        # remove the container; keep the volume
./deploy/uninstall.sh --remove-image         # also remove the image
./deploy/uninstall.sh --purge-data --yes     # final backup to backups/, then delete the volume
```

`.env`, `mission-control.config.json` and `backups/` are always kept.

## Compose project name

`compose.yaml` fixes the project name `archon-mission-control`. A source checkout that ran an
earlier draft in a directory with another name has its data in `<directory>_amc-data`; copy it
once before the first start:

```sh
docker volume create archon-mission-control_amc-data
docker run --rm -v <directory>_amc-data:/from:ro -v archon-mission-control_amc-data:/to \
  busybox cp -a /from/. /to/
```

When Archon itself is updated to an untested version, Mission Control stops writing until you
acknowledge the version in the Operator view; `amc validate` says so.
