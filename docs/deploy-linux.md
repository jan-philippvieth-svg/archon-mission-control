# Linux server deployment

Two supported ways: Docker Compose, or Bun under systemd. Neither touches your Archon
installation; Mission Control only calls Archon's HTTP API.

## Docker Compose

```sh
git clone https://github.com/jan-philippvieth-svg/archon-mission-control.git
cd archon-mission-control
cp config/examples/server-token.json mission-control.config.json   # or server-proxy.json
cp .env.example .env
docker compose up -d --build
```

What `compose.yaml` sets, and why:

| Setting                                                      | Reason                                                                                     |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `init: true`                                                 | an init as PID 1 reaps orphaned children; without it zombies accumulate until PIDs run out |
| named volume `amc-data` at `/var/lib/archon-mission-control` | state survives container recreation (never `/tmp`)                                         |
| `read_only: true` plus a `/tmp` tmpfs                        | nothing writes outside the volume                                                          |
| `127.0.0.1:4310:4310`                                        | reachable only from the host; put a reverse proxy in front                                 |
| non-root user `bun`, `HEALTHCHECK /healthz`                  | from the `Dockerfile`                                                                      |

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

Put Mission Control on Archon's Docker network, or use the host address, and set
`archon.baseUrl` (or `AMC_ARCHON_URL`). For the recovery runbook, optionally mount Archon's
SQLite file and worktrees read-only and set `archon.sqlitePath`, `archon.worktreesMount` and
`archon.worktreesPrefix`.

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
- The Overview shows Archon "Reachable" with its version, and the Operator view lists every
  interface as available.
- Autonomy reads "disabled". Leave it so until the dashboard data looks right.

The CI job `compose-smoke` runs exactly this compose file with a synthetic override
(`compose.smoke.yaml`) and checks every view (`scripts/compose-smoke.sh`).
