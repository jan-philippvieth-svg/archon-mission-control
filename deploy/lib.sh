# shellcheck shell=sh disable=SC2034  # the variables are read by the scripts that source this file
# Shared by the deploy scripts. POSIX sh only. A script sets DRY_RUN=1 for --dry-run: every
# command that changes something is then printed instead of run; read-only probes still run.

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
STATE_DIR="$ROOT/.amc-state"
BACKUP_DIR="$ROOT/backups"
DRY_RUN=0
BUILD=0

say() { printf '%s\n' "$*"; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

run() {
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] $*"
  else
    "$@"
  fi
}

# compose.https.yaml (public HTTPS, docs/https-exposure.md) joins only with AMC_HTTPS_OVERLAY=on,
# compose.host.yaml (read-only host and Archon monitoring, docs/deploy-linux.md) only with
# AMC_HOST_OVERLAY=on. Compose loads compose.override.yaml by itself only when no -f is given, so
# the operator's override joins here, last, as Compose would order it, unless
# AMC_COMPOSE_OVERRIDE=off. Prints the names relative to $ROOT, in order.
compose_files() {
  files=compose.yaml
  [ "$BUILD" = 1 ] && files="$files compose.build.yaml"
  [ "$(env_get AMC_HTTPS_OVERLAY)" = on ] && files="$files compose.https.yaml"
  [ "$(env_get AMC_HOST_OVERLAY)" = on ] && files="$files compose.host.yaml"
  if [ "$(env_get AMC_COMPOSE_OVERRIDE)" != off ]; then
    for override in compose.override.yaml compose.override.yml; do
      if [ -f "$ROOT/$override" ]; then
        files="$files $override"
        break
      fi
    done
  fi
  say "$files"
}

compose() {
  compose_args=$#
  for file in $(compose_files); do set -- "$@" -f "$ROOT/$file"; done
  # Moves the caller's arguments behind the -f options.
  while [ "$compose_args" -gt 0 ]; do
    set -- "$@" "$1"
    shift
    compose_args=$((compose_args - 1))
  done
  docker compose --project-directory "$ROOT" "$@"
}

require_docker() {
  command -v docker >/dev/null 2>&1 || die "docker is not installed"
  docker compose version >/dev/null 2>&1 || die "the docker compose plugin (v2) is not installed"
  say "compose files: $(compose_files)"
}

sha256_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -d ' ' -f 1
  else
    shasum -a 256 | cut -d ' ' -f 1
  fi
}

sha256_file() { sha256_stdin <"$1"; }

env_get() {
  [ -f "$ROOT/.env" ] || return 0
  sed -n "s/^$1=//p" "$ROOT/.env" | tail -n 1
}

# Replaces KEY=... in .env through a temporary file, so a crash never leaves it half written.
env_set() {
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] set $1=$2 in .env"
    return 0
  fi
  tmp="$ROOT/.env.tmp.$$"
  if grep -q "^$1=" "$ROOT/.env"; then
    sed "s|^$1=.*|$1=$2|" "$ROOT/.env" >"$tmp"
  else
    { cat "$ROOT/.env" && printf '%s=%s\n' "$1" "$2"; } >"$tmp"
  fi
  chmod 600 "$tmp"
  mv "$tmp" "$ROOT/.env"
}

check_version() {
  case "$1" in
    '' | *[!A-Za-z0-9._-]*) die "invalid version '$1' (letters, digits, '.', '_' and '-' only)" ;;
  esac
}

current_version() {
  v=$(env_get AMC_VERSION)
  say "${v:-local}"
}

image_ref() {
  image=$(env_get AMC_IMAGE)
  say "${image:-archon-mission-control}:$1"
}

is_running() { [ -n "$(compose ps -q --status running mission-control 2>/dev/null)" ]; }

# image_id REF: prints the ID of the image REF (a tag or an ID) names; nothing when there is none.
image_id() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null || true; }

# Prints the image ID of the running container; nothing when none runs.
running_image_id() {
  container=$(compose ps -q --status running mission-control 2>/dev/null || true)
  [ -z "$container" ] || docker inspect --format '{{.Image}}' "$container" 2>/dev/null || true
}

health() { compose ps --format '{{.Health}}' mission-control 2>/dev/null; }

# Refuses an archive whose SHA-256 is not listed in the SHA256SUMS file next to it.
verify_archive() {
  sums="$(dirname -- "$1")/SHA256SUMS"
  name=$(basename -- "$1")
  [ -f "$sums" ] || die "no SHA256SUMS next to $1; pass --no-verify to skip the check"
  expected=$(awk -v n="$name" '$2 == n || $2 == "*" n { print $1 }' "$sums")
  [ -n "$expected" ] || die "$name is not listed in $sums"
  actual=$(sha256_file "$1")
  [ "$actual" = "$expected" ] || die "checksum mismatch for $1: expected $expected, got $actual"
  say "checksum ok: $name"
}

# ensure_image VERSION ARCHIVE VERIFY: loads, builds or pulls the image, or confirms it is present.
# Builds and pulls name the image explicitly: an AMC_VERSION exported to docker compose would not
# survive a sudo wrapper, and Compose would then tag the build with the version .env still names.
ensure_image() {
  if [ -n "$2" ]; then
    [ -f "$2" ] || die "no such file: $2"
    if [ "$3" = 1 ]; then verify_archive "$2"; fi
    run docker load -i "$2"
  elif [ "$BUILD" = 1 ]; then
    run docker build -t "$(image_ref "$1")" "$ROOT"
  elif docker image inspect "$(image_ref "$1")" >/dev/null 2>&1; then
    say "image $(image_ref "$1") present"
  else
    case "$(env_get AMC_IMAGE)" in
      */*) run docker pull "$(image_ref "$1")" ;;
      *) die "image $(image_ref "$1") not found; pass --image-archive FILE or --build" ;;
    esac
  fi
}

# backup_database LABEL: sets BACKUP_FILE to backups/amc-<version>-<label>-<UTC time>.db.
backup_database() {
  BACKUP_FILE="$BACKUP_DIR/amc-$(current_version)-$1-$(date -u +%Y%m%dT%H%M%SZ).db"
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] back up the database to $BACKUP_FILE"
    return 0
  fi
  # Private to the installing user: the database holds ai_signing_key, which signs AI OAuth codes
  # and tokens. chmod also narrows a backups/ an earlier version created.
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  (
    umask 077
    if is_running; then
      compose exec -T mission-control amc backup --stdout >"$BACKUP_FILE.partial"
    else
      compose run --rm --no-deps -T mission-control amc backup --stdout >"$BACKUP_FILE.partial"
    fi
  ) || {
    rm -f "$BACKUP_FILE.partial"
    die "backup failed; nothing was changed"
  }
  mv "$BACKUP_FILE.partial" "$BACKUP_FILE"
  sum=$(sha256_file "$BACKUP_FILE")
  (umask 077 && printf '%s  %s\n' "$sum" "$(basename -- "$BACKUP_FILE")" >"$BACKUP_FILE.sha256")
  say "backup written: $BACKUP_FILE"
}

# check_backup FILE: refuses a missing backup or one that fails its .sha256 file.
check_backup() {
  [ -f "$1" ] || die "no such backup: $1"
  if [ -f "$1.sha256" ]; then
    [ "$(sha256_file "$1")" = "$(cut -d ' ' -f 1 "$1.sha256")" ] || die "checksum mismatch for $1"
  fi
}

# replace_database FILE: stops the service and restores FILE with the configured image. Returns
# non-zero on failure instead of exiting, so a caller can undo its own changes first.
replace_database() {
  run compose stop mission-control || return 1
  run compose run --rm --no-deps -T mission-control amc restore --stdin <"$1" || return 1
}

# archive_record DIR: moves the record of the last update into DIR. Updates by earlier scripts
# recorded no previous-image-id.
archive_record() {
  run mkdir -p "$1"
  for file in previous-version previous-backup previous-image-id; do
    if [ -f "$STATE_DIR/$file" ]; then run mv "$STATE_DIR/$file" "$1/"; fi
  done
}

# What a failed replace_database left, for the caller's error message.
UNRESTORED="the database is known to be as it was only if the error above says \"the database is unchanged\"; then start the service with: docker compose up -d. Otherwise, before starting it, check in the data volume that mission-control.db exists and move back every file in a pre-restore/<time>/ directory this attempt created; list the volume with: docker compose run --rm --no-deps mission-control ls -lR /var/lib/archon-mission-control"

# restore_database FILE: stops the service, restores FILE with the configured image, starts it.
restore_database() {
  check_backup "$1"
  replace_database "$1" ||
    die "restore of $1 failed and the service is not started; $UNRESTORED"
  start_service
}

start_service() { run compose up -d --wait --wait-timeout 180 mission-control; }
