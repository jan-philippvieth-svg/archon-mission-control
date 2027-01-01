#!/bin/sh
# Updates to another image version. Takes a database snapshot first and records the previous
# version and snapshot, so deploy/rollback.sh can return to both.
set -eu
# shellcheck source=deploy/lib.sh
. "$(dirname -- "$0")/lib.sh"

usage() {
  cat <<'USAGE'
usage: deploy/update.sh --version VERSION [--image-archive FILE [--no-verify]] [--build] [--confirm] [--dry-run]

  --version VERSION     image tag to run, for example 0.2.0
  --image-archive FILE  load that image from a release archive, verified against SHA256SUMS
  --no-verify           skip that checksum verification
  --build               build the image from this source checkout and tag it VERSION
  --confirm             keep the healthy running version: forget the rollback target the last
                        update recorded, so this update records its own
  --dry-run             print what would change and change nothing
USAGE
}

TARGET=''
ARCHIVE=''
VERIFY=1
CONFIRM=0
while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || die "--version needs a value"
      TARGET=$2
      shift
      ;;
    --image-archive)
      [ $# -ge 2 ] || die "--image-archive needs a file"
      ARCHIVE=$2
      shift
      ;;
    --no-verify) VERIFY=0 ;;
    --build) BUILD=1 ;;
    --confirm) CONFIRM=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      exit 2
      ;;
  esac
  shift
done
[ -n "$TARGET" ] || {
  usage >&2
  exit 2
}
check_version "$TARGET"
require_docker
[ -f "$ROOT/.env" ] || die "not installed here; run deploy/install.sh first"

CURRENT=$(current_version)
if [ "$CURRENT" = "$TARGET" ]; then
  if [ "$(health)" = healthy ]; then
    say "already running $TARGET and healthy; nothing to do"
    exit 0
  fi
  start_service
  exit 0
fi

# The record of the last update stays until a rollback or --confirm resolves it, so a failed
# update never overwrites the version and snapshot it would return to.
if [ -f "$STATE_DIR/previous-version" ]; then
  RECORDED=$(cat "$STATE_DIR/previous-version")
  [ "$CONFIRM" = 1 ] ||
    die "the update from $RECORDED to $CURRENT is not resolved: return to $RECORDED with deploy/rollback.sh --yes, or keep $CURRENT by adding --confirm"
  [ "$(health)" = healthy ] ||
    die "$CURRENT is not healthy, so it cannot be confirmed; return to $RECORDED with deploy/rollback.sh --yes"
  done_dir="$STATE_DIR/confirmed-$(date -u +%Y%m%dT%H%M%SZ)"
  run mkdir -p "$done_dir"
  run mv "$STATE_DIR/previous-version" "$STATE_DIR/previous-backup" "$done_dir/"
fi
ensure_image "$TARGET" "$ARCHIVE" "$VERIFY"
backup_database "pre-update-$CURRENT"
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run] record $CURRENT and $BACKUP_FILE in .amc-state/ for deploy/rollback.sh"
else
  mkdir -p "$STATE_DIR"
  printf '%s\n' "$CURRENT" >"$STATE_DIR/previous-version"
  printf '%s\n' "$BACKUP_FILE" >"$STATE_DIR/previous-backup"
fi
env_set AMC_VERSION "$TARGET"
start_service || die "Mission Control $TARGET did not become healthy; run deploy/rollback.sh --yes to return to $CURRENT"
say "updated $CURRENT -> $TARGET"
