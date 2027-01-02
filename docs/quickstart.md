# Quickstart

Put Mission Control next to an Archon that already runs, on the same Linux host, in about ten
minutes. It starts **read-only**: it reads Archon and GitHub and changes nothing anywhere. Nothing
is installed into Archon, and Archon's configuration and database are never touched.

You need Docker with the Compose plugin (v2), the URL of your Archon API, and a fine-grained
GitHub token with read-only permissions ([github-auth](github-auth.md)). The `deploy/` scripts and
every command below call `docker`, so run them as a user in the `docker` group, or where Docker
needs `sudo`, with a `docker` wrapper around `sudo docker`
([docker that needs sudo](deploy-linux.md#docker-that-needs-sudo)).

## 1. Get the release

Download `archon-mission-control-<version>.tar.gz`, `archon-mission-control-<version>-image.tar`
and `SHA256SUMS` from the release (or the `release` artifact of a CI run) into one directory.
`<version>` is `0.2.0` for the 0.2.0 release; a CI run of an untagged commit builds
`0.2.0-dev.<short sha>`. Then:

```sh
sha256sum -c --ignore-missing SHA256SUMS
tar -xzf archon-mission-control-<version>.tar.gz
cd archon-mission-control-<version>
```

From a source checkout instead: `git clone` the repository, `cd` into it, and use `--build` below
in place of `--image-archive`.

## 2. Install, without starting yet

```sh
./deploy/install.sh --image-archive ../archon-mission-control-<version>-image.tar --no-start
```

It verifies the image against `SHA256SUMS`, loads it, and creates two files you then own:

- `.env`: image version, publish address, endpoints, container limits, credentials.
- `mission-control.config.json`: read-only, token sign-in, one operator. The operator's sign-in
  token is **printed once** and stored nowhere but as a hash; keep it in your password manager.

Add `--dry-run` to see what it would do first. Running it again keeps both files.

## 3. Point it at Archon and GitHub

Edit `.env`:

```sh
AMC_ARCHON_URL=http://host.docker.internal:3090   # Archon's API as the container sees it
AMC_GITHUB_READ_TOKEN=<fine-grained read-only token>
```

`host.docker.internal` is the Docker host; when Archon runs in Compose too, you can instead join
its network and use its service name ([deploy-linux](deploy-linux.md#reaching-archon)). If Archon
trusts an identity header, also set `archon.auth`, `archon.authHeader` and `AMC_ARCHON_AUTH_VALUE`
([connect-archon](connect-archon.md)).

## 4. Start and open the UI

```sh
docker compose up -d
```

Open `http://127.0.0.1:4310` and sign in with the printed token. A banner says why the instance is
read-only.

## 5. Validate

```sh
docker compose exec mission-control amc validate
```

`validate` only reads: it checks that Archon answers, that its version is tested (0.13.2) and its
OpenAPI document offers what Mission Control uses, lists Archon's codebases, workflows (including
installed extension packs) and providers, run states, checks the GitHub token and every configured
repository, and reads the PID and memory health the container can see. `--json` prints the report
as JSON; `--out FILE` also writes it. No credential appears in it. Exit code 0 means pass or
warnings, 1 means a check failed.

## 6. Add your projects

The report ends with `suggestedProjects`, one per Archon codebase not configured yet. Copy the ones
you want into `projects` in `mission-control.config.json`, choose each `workflow`, give each a
`realm` (for example `private` or `business`), then:

```sh
docker compose -f compose.yaml [-f compose.override.yaml] up -d --force-recreate
docker compose exec mission-control amc validate
```

Name `compose.override.yaml` while you keep one next to `compose.yaml`. Once `.env` turns on
`AMC_HOST_OVERLAY` or `AMC_HTTPS_OVERLAY`, name those files in every recreate too, before the
override, or the container loses them: [recreating by hand](deploy-linux.md#recreating-by-hand).

## Next

- Keep it read-only until the dashboard matches what Archon shows. Enabling writes and autonomy is
  a reviewed change: [enterprise installation](enterprise-installation.md#change-management-for-writes-and-autonomy),
  taken stage by stage with the owner's approval: [staged activation](activation.md).
- Updates, backups and rollback: `deploy/update.sh`, `deploy/backup.sh`, `deploy/rollback.sh`
  ([backup-restore-update](backup-restore-update.md)).
- Let ChatGPT, Claude or another MCP client read project state: [AI integrations](ai-integrations.md)
  (read-only, per-connection projects, audited; local by default). On a host without a browser,
  `docker compose exec mission-control amc connection create …` creates a connection and prints
  its token once.
- Public HTTPS for hosted clients stays **off**: `AMC_HTTPS_OVERLAY=off` in `.env`. Turning it on
  is a reviewed change that follows the [go-public runbook](https-exposure.md).
- Remove it: `deploy/uninstall.sh` keeps your data; `--purge-data --yes` deletes it after a final
  backup.
