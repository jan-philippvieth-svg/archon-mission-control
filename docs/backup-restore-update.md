# Backup, restore and updates

All state is one SQLite database, `<dataDir>/mission-control.db` (WAL mode), plus
`<dataDir>/backups/` and `<dataDir>/recovery/` written by the runbook. Credentials are not in it.

## Backup

Online, while Mission Control runs:

```sh
sqlite3 /var/lib/archon-mission-control/mission-control.db \
  ".backup '/srv/backups/mission-control-$(date +%F).db'"
```

With Compose (the image has no `sqlite3`, so Bun's built-in SQLite does the copy):

```sh
docker compose exec mission-control bun -e 'new (require("bun:sqlite").Database)("/var/lib/archon-mission-control/mission-control.db").run("VACUUM INTO ?", ["/var/lib/archon-mission-control/manual-backup.db"])'
```

Then copy the file off the volume. Also keep `mission-control.config.json` and your `.env` (in a
secret store, not next to the backup).

## Restore

1. Stop Mission Control.
2. Replace `mission-control.db` with the backup and delete any `mission-control.db-wal` and
   `-shm` next to it.
3. Start. Restored state keeps its recorded mode; check the Operator view and set it to
   "disabled" first if you are unsure. Pending action intents are reconciled against Archon on the
   first tick and never re-sent blindly.

## Updates

1. Read the release notes and [compatibility](compatibility.md).
2. Back up.
3. `git pull` then `bun install --frozen-lockfile --production` (local), or
   `docker compose up -d --build` (Compose). Database migrations run automatically at start inside
   a transaction.
4. Verify `/healthz`, the Archon version in the Operator view, and the data on the Overview.

When Archon itself is updated to an untested version, Mission Control switches to read-only until
you acknowledge the version in the Operator view.
