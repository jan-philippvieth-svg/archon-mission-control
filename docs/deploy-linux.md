# Linux server deployment

Two supported ways: Docker Compose, or Bun under systemd. Neither touches your Archon
installation; Mission Control only calls Archon's HTTP API.

## Docker Compose

From a release bundle, follow the [Quickstart](quickstart.md). From a source checkout:

```sh
git clone https://github.com/jan-philippvieth-svg/archon-mission-control.git
cd archon-mission-control
./deploy/install.sh --build      # builds the Dockerfile, creates .env and the config
```

`compose.yaml` runs the image `${AMC_IMAGE:-archon-mission-control}:${AMC_VERSION:-local}` under
the fixed project name `archon-mission-control`, so the data volume keeps its name across bundle
directories and updates. `compose.build.yaml` adds `build: .` for source checkouts; pass it with
`-f compose.yaml -f compose.build.yaml` when you run Compose yourself.

Keep changes of your own, such as an extra network, in `compose.override.yaml` (or
`compose.override.yml`) next to `compose.yaml`. The `deploy/` scripts pass it as the last
compose file, after the overlays, so it overrides them as a plain `docker compose` would, and each
script says which files it uses (`compose files: compose.yaml compose.override.yaml`).
`AMC_COMPOSE_OVERRIDE=off` in `.env` leaves it out of the scripts' calls; a plain
`docker compose` without `-f` still loads it.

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
| no Docker socket, not privileged                                                  | host health reads only what the container can see, plus the read-only mounts of `compose.host.yaml`        |

Inside the container Mission Control listens on `0.0.0.0`, so `auth.mode` must be `token` or
`proxy` (local mode refuses non-loopback addresses).

### Docker that needs sudo

The `deploy/` scripts call `docker` and `docker compose` and write `.env`, the configuration,
`backups/` and `.amc-state/` as the user that runs them. Run them, and the `docker compose`
commands in these docs, as the user that owns the installation directory and is in the `docker`
group. Do not run the scripts with `sudo`: the files they create would belong to root.

Where Docker is only reachable through `sudo`, put a wrapper named `docker` first on that user's
`PATH`, for example `~/bin/docker`:

```sh
#!/bin/sh
exec sudo -n /usr/bin/docker "$@"
```

`-n` makes `sudo` fail at once instead of waiting for a password no script can type; allow the
user to run `/usr/bin/docker` without one.

`sudo` resets the environment, so the scripts pass nothing to Docker in variables: they build and
pull with the image name and version on the command line (`docker build -t
archon-mission-control:<version>`), and Compose reads `AMC_VERSION` from `.env`. A wrapper that
still says `--preserve-env=AMC_VERSION` works too.

### Monitoring Archon and the host

By default the Host health page and `get_host_health` show Mission Control's own container. The
optional overlay `compose.host.yaml` adds three read-only mounts and nothing else: the host's
`/proc` at `/host/proc`, the host's cgroup tree at `/host/sys/fs/cgroup`, and Archon's workspaces
root at its own path. It sets no `pid:`, no `cgroup:`, no privileges and no Docker socket.

1. In `.env`: `AMC_HOST_OVERLAY=on` and `AMC_ARCHON_WORKSPACES=/srv/archon/workspaces` (Archon's
   workspaces root on the host).
2. In the configuration file (the cgroup path is found in the next section):

   ```json
   "health": {
     "procRoot": "/host/proc",
     "cgroupRoot": "/host/sys/fs/cgroup",
     "cgroupPath": "archon.slice"
   },
   "resources": { "diskPaths": ["/var/lib/archon-mission-control", "/srv/archon/workspaces"] },
   "archon": { "worktreesMount": "/srv/archon/workspaces", "worktreesPrefix": "/srv/archon/workspaces" }
   ```

3. `docker compose -f compose.yaml -f compose.host.yaml [-f compose.override.yaml] up -d`
   recreates Mission Control only (name the override while you have one; `deploy/update.sh`
   with the running version does nothing while it is healthy), then
   `docker compose exec mission-control amc validate` reports `host.cgroup`.

Each figure names whose it is, on the page and in `get_host_health` (`scope`):

| Figure                                        | Source                                                                                             |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| tasks and limit (`pids.current` / `pids.max`) | Archon cgroup with `health.cgroupPath`, else the Mission Control container                         |
| host threads and kernel limit                 | host: `/proc/loadavg` against the lower of `kernel.pid_max` and `kernel.threads-max`               |
| processes, zombies by command, PID 1          | host with the host's `/proc` mounted, else the Mission Control container                           |
| memory used / limit                           | the monitored cgroup when it has a memory limit, else the host (`/proc/meminfo`)                   |
| cores                                         | the monitored cgroup when it has a CPU quota, else the host; the load average is always the host's |
| free disk                                     | each path in `resources.diskPaths`: the data volume and Archon's workspaces                        |

When the monitored cgroup sets no PID limit of its own (`pids.max` is `max`), the limit shown is
the host's kernel `pid_max`, labelled so, and `get_host_health` reports `pids.maxScope: "host"`.

These cover what a host-side script logging Archon's `pids.current` and the zombie count records,
every sampling interval, with 48 hours of history (`health.historyHours`). Admission judges PID
headroom and the zombie limit on these figures, so with the host's `/proc` mounted, zombies
anywhere on the host count.

**Why not share Archon's PID namespace.** With `pid: "container:archon"` Mission Control becomes a
member of Archon's PID namespace; when Archon's init exits, the kernel kills every process in it.
Mission Control, and with it the Draft guard, would die with every Archon restart and could not
start while Archon is down. `pid: host` would let Mission Control signal host processes that run
under its UID. Both stay rejected.

#### Recreating by hand

Compose reads only the files a command names; only without any `-f` does it load
`compose.yaml` and `compose.override.yaml` by itself. A plain `docker compose up` recreates Mission
Control without the host overlay's mounts (and without the ports `compose.https.yaml` publishes
for Caddy), even with `AMC_HOST_OVERLAY=on` in `.env`; `.env` switches only what the
`deploy/` scripts pass. A command that names the overlays drops the override unless it names it
too. So every manual recreate names each overlay `.env` turns on, and the override last:

```sh
docker compose -f compose.yaml [-f compose.host.yaml] [-f compose.https.yaml] [-f compose.override.yaml] up -d --force-recreate
```

Leave out the bracketed files whose switch is `off` and the override you do not have (or keep out
with `AMC_COMPOSE_OVERRIDE=off`). The `deploy/` scripts add the overlays from `.env` and the
override themselves, the override last.

#### Finding Archon's cgroup

With the systemd cgroup driver (the default on current distributions) a container's cgroup is
`system.slice/docker-<id>.scope`:

```sh
echo "system.slice/docker-$(docker inspect -f '{{.Id}}' archon).scope"   # your Archon container's name
```

That path is **fragile**: it changes whenever Archon's container is recreated (an update, `docker
compose up` after a change). Mission Control then no longer finds `pids.current`, the page shows
the cgroup as unreadable, and admission refuses new starts until `health.cgroupPath` is updated.
Nothing running is stopped. `amc validate` reports such a path as `warn` ("is fragile"), a
missing one as `fail`, and a slice as `pass` ("is a slice and keeps its path"). The scope path is
the supported fallback while Archon has no stable parent.

#### Stable cgroup for Archon: `cgroup_parent: archon.slice`

**Requires owner approval; restarts Archon.** Mission Control never changes or restarts Archon;
these are the owner's steps, in a maintenance window with no Archon run in progress.

Add to the Archon service in Archon's compose file:

```yaml
services:
  archon: # your Archon service's name
    cgroup_parent: archon.slice
```

Docker's systemd driver then places the container at `archon.slice/docker-<id>.scope`. The slice
keeps its path across recreations. When the slice has no PID limit of its own (the usual case),
Mission Control judges the child cgroup with the least PID headroom, normally Archon's container
with its `pids_limit`.

1. Before: note `docker inspect -f '{{.HostConfig.CgroupParent}}' archon` (empty by default) and
   keep a copy of Archon's compose file, e.g. `cp compose.yaml compose.yaml.before-archon-slice`.
2. Apply: add the two lines, then in Archon's directory `docker compose up -d` (recreates Archon).
3. Verify:
   - `docker inspect -f '{{.HostConfig.CgroupParent}}' archon` prints `archon.slice`;
   - `ls /sys/fs/cgroup/archon.slice/` lists `docker-<id>.scope`, and
     `cat /sys/fs/cgroup/archon.slice/docker-*.scope/pids.max` shows Archon's PID limit;
   - Archon answers on its API as before;
   - set `health.cgroupPath` to `archon.slice`, recreate Mission Control, and
     `docker compose exec mission-control amc validate` shows `[PASS] host.cgroup: Archon cgroup
     archon.slice is a slice`. The Host health page shows "tasks (Archon cgroup pids.current)"
     with Archon's numbers.
4. Rollback: restore the saved compose file, `docker compose up -d` in Archon's directory (restarts
   Archon again), and set `health.cgroupPath` back to `system.slice/docker-<new id>.scope` (or
   remove it). Until then admission refuses starts, which is the safe side.

### Reaching Archon

Use the host address (`AMC_ARCHON_URL=http://host.docker.internal:3090` when Archon publishes its
port on the host), or put Mission Control on Archon's Docker network and use Archon's service
name. Then check it with `docker compose exec mission-control amc validate`. For the recovery runbook, optionally mount Archon's
SQLite file read-only and set `archon.sqlitePath`.

### Reading Archon's worktrees for backups

Mission Control backs up a run completely before it cancels, abandons, resumes or adopts it, and
refuses everything but the cancel without a backup, so without this mount it resumes and adopts
nothing. It reads the worktree with git, read-only, and never changes it.
Archon's worktrees are linked worktrees whose `.git` file holds the absolute path of
`<repository>/.git/worktrees/<name>`, so git can read them only at the path Archon uses. Mount
Archon's workspaces root (repositories and worktrees) read-only at the **identical** path and set
both keys to it (`compose.host.yaml` does this mount from `AMC_ARCHON_WORKSPACES`):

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
files; with the artifacts up to 50 MiB in total; symlinks are not followed), `unpushed.bundle`
(the commits on no remote), `artifacts/` (the run's `<project>/artifacts/runs/<run>/`, read through
the same mount), `run.json` (the run as Archon reports it) and `manifest.json` (HEAD, branch, and
the SHA-256 and size of every file, with every skipped one). The directory is `0700`, its files
`0600` ([operator manual](operator-manual.md#backups-before-every-intervention)).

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
