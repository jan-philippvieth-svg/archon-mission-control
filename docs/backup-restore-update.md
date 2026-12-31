# Backup, restore and updates

All Mission Control state is one SQLite database, `mission-control.db` (WAL mode) in `dataDir`
(the `amc-data` volume in Compose). Credentials are not in it. The runbook also writes Archon
database copies and patch backups under `<dataDir>/backups/` and `<dataDir>/recovery/`; those are
not part of a Mission Control backup — copy them separately if you rely on them.

With Compose, the scripts in `deploy/` do everything below. Each has `--help` and `--dry-run`, and
none deletes data without an explicit flag.

## Backup

```sh
./deploy/backup.sh                    # backups/amc-<version>-manual-<UTC time>.db + .sha256
./deploy/backup.sh --label nightly
```

It runs `amc backup --stdout` inside the running container (or a one-off container when the
service is stopped), which takes a consistent copy with SQLite's `VACUUM INTO` while Mission
Control keeps running. Copy `backups/` off the host, and keep `mission-control.config.json` and
`.env` too (`.env` in a secret store, not next to the backups).

Without Compose: `bun run src/cli.ts backup --out /srv/backups/mission-control.db`.

## Restore

```sh
./deploy/restore.sh backups/<file>.db --yes
```

It checks the file against its `.sha256`, stops the service, restores with `amc restore --stdin`,
and starts it again. `amc restore` refuses a file that fails SQLite's integrity check or was
written by a newer schema ("restore with the image that wrote it"), and moves the replaced
database into `pre-restore/<time>/` inside the volume — it never deletes it.

Restored state keeps its recorded mode; check the Operator view and set it to "disabled" first if
you are unsure. Pending action intents are reconciled against Archon on the first tick and never
re-sent blindly.

## Updates

1. Read the release notes and [compatibility](compatibility.md).
2. Verify and install the new release:

   ```sh
   sha256sum -c --ignore-missing SHA256SUMS
   ./deploy/update.sh --version <new> --image-archive archon-mission-control-<new>-image.tar
   ```

   From a source checkout: `git pull`, then `./deploy/update.sh --version <new> --build`. With a
   registry: set `AMC_IMAGE` in `.env` and `./deploy/update.sh --version <new>` pulls it.
3. `update.sh` takes a `pre-update-<old>` backup, records the previous version and that backup in
   `.amc-state/`, sets `AMC_VERSION` in `.env`, and waits until the new container is healthy.
   Database migrations run automatically at start inside a transaction.
4. Verify with `docker compose exec mission-control amc validate` and the Overview.

Running `update.sh` again with the version already running and healthy does nothing.

## Rollback

```sh
./deploy/rollback.sh --yes
```

Returns to the previous image tag **and** the pre-update backup recorded by the last update, so
nothing written by the newer version stays behind (migrations only run forward). The replaced
database is kept under `pre-restore/`. Without `--yes` it says what it would do and exits with an
error; `--dry-run` previews without one. If the restore fails, `AMC_VERSION` is set back, the
service stays stopped and the update record is kept, so the rollback can be retried.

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
