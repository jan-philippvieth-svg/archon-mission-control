# Linux server deployment

Two supported ways: Docker Compose, or Bun under systemd. Neither touches your Archon
installation; Mission Control only calls Archon's HTTP API.

## Docker Compose

From a release bundle, follow the [Quickstart](quickstart.md). From a source checkout:

```sh
git clone https://github.com/jan-philippvieth-svg/archon-mission-control.git
cd archon-mission-control
./deploy/install.sh --build      # builds with compose.build.yaml, creates .env and the config
```

`compose.yaml` runs the image `${AMC_IMAGE:-archon-mission-control}:${AMC_VERSION:-local}` under
the fixed project name `archon-mission-control`, so the data volume keeps its name across bundle
directories and updates. `compose.build.yaml` adds `build: .` for source checkouts; pass it with
`-f compose.yaml -f compose.build.yaml` when you run Compose yourself.

What the image and `compose.yaml` set, and why:

| Setting                                                                           | Reason                                                                                                     |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| tini as the image entrypoint (PID 1)                                              | reaps orphaned children; without it zombies accumulate until PIDs run out. Do not add `init: true` as well |
| named volume `amc-data` at `/var/lib/archon-mission-control`                      | state survives container recreation (never `/tmp`)                                                         |
| `read_only: true` plus a `/tmp` tmpfs                                             | nothing writes outside the volume                                                                          |
| `cap_drop: [ALL]`, `no-new-privileges:true`                                       | the process needs no Linux capabilities and cannot gain any                                                |
| `pids_limit`, `mem_limit`, `cpus` (`AMC_PIDS_LIMIT`, `AMC_MEM_LIMIT`, `AMC_CPUS`) | Mission Control cannot starve Archon's host                                                                |
| `${AMC_PUBLISH_ADDRESS:-127.0.0.1}:${AMC_PUBLISH_PORT:-4310}:4310`                | reachable only from the host by default; put a reverse proxy in front                                      |
| `host.docker.internal:host-gateway`                                               | reaches an Archon published on the Docker host                                                             |
| non-root user `bun`, `HEALTHCHECK /healthz`, OCI labels                           | from the `Dockerfile`                                                                                      |
| no Docker socket, not privileged                                                  | host health reads only what the container can see                                                          |

Inside the container Mission Control listens on `0.0.0.0`, so `auth.mode` must be `token` or
`proxy` (local mode refuses non-loopback addresses).

### Seeing Archon's processes

By default the health panel shows Mission Control's own container. To watch Archon's processes,
share Archon's PID namespace and its cgroup:

```yaml
services:
  mission-control:
    pid: "container:archon" # name of your Archon container
    volumes:
      - /sys/fs/cgroup/<archon-cgroup>:/archon-cgroup:ro
```

and set `health.cgroupRoot` to `/archon-cgroup`. When the files are unreadable the panel says so
and admission refuses starts (headroom cannot be verified).

### Reaching Archon

Use the host address (`AMC_ARCHON_URL=http://host.docker.internal:3090` when Archon publishes its
port on the host), or put Mission Control on Archon's Docker network and use Archon's service
name. Then check it with `docker compose exec mission-control amc validate`. For the recovery runbook, optionally mount Archon's
SQLite file read-only and set `archon.sqlitePath`.

### Reading Archon's worktrees for backups

Mission Control backs up a run's uncommitted work before it cancels or abandons it, and refuses
to abandon without a backup. It reads the worktree with git, read-only, and never changes it.
Archon's worktrees are linked worktrees whose `.git` file holds the absolute path of
`<repository>/.git/worktrees/<name>`, so git can read them only at the path Archon uses. Mount
Archon's workspaces root (repositories and worktrees) read-only at the **identical** path and set
both keys to it:

```yaml
mission-control:
  volumes:
    - /srv/archon/workspaces:/srv/archon/workspaces:ro # Archon's path on both sides
```

```json
"archon": { "worktreesMount": "/srv/archon/workspaces", "worktreesPrefix": "/srv/archon/workspaces" }
```

Under any other path git fails with `fatal: not a git repository`; `amc validate` warns when the
two keys differ. Backups go to `dataDir/recovery/<run>/<UTC stamp>/` in the data volume:
`uncommitted.patch` (`git diff --binary HEAD`), `untracked/` (copies of untracked, not ignored
files up to 50 MiB in total; symlinks are not followed) and `manifest.json` (HEAD, branch, the
patch's SHA-256 and size, and every copied or skipped file).

## systemd

```ini
# /etc/systemd/system/archon-mission-control.service
[Unit]
Description=Archon Mission Control
After=network-online.target

[Service]
User=amc
WorkingDirectory=/opt/archon-mission-control
EnvironmentFile=/etc/archon-mission-control/env
Environment=AMC_CONFIG=/etc/archon-mission-control/config.json
Environment=AMC_DATA_DIR=/var/lib/archon-mission-control
ExecStart=/usr/local/bin/bun src/main.ts
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/archon-mission-control

[Install]
WantedBy=multi-user.target
```

`systemctl daemon-reload && systemctl enable --now archon-mission-control`. systemd itself is
PID 1 and reaps orphans.

## Verify

- `curl -fsS http://127.0.0.1:4310/healthz` returns `{"status":"ok"}`.
- `docker compose exec mission-control amc validate` passes (warnings explain themselves).
- The Overview shows Archon "Reachable" with its version, and the Operator view lists every
  interface as available.
- The read-only banner names `access.readOnly`. Leave it so until the dashboard data looks right.

The CI job `compose-smoke` runs this compose file with the released image and a synthetic override
(`compose.smoke.yaml`) and checks every view (`scripts/compose-smoke.sh`); the `distribution` job
runs the full install, update, rollback and uninstall cycle from the bundle.
