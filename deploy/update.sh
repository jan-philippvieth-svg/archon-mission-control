#!/bin/sh
# Updates to another image version. Takes a database snapshot first and records the previous
# version and snapshot, so deploy/rollback.sh can return to both.
set -eu
# shellcheck source=deploy/lib.sh
. "$(dirname -- "$0")/lib.sh"

usage() {
  cat <<'USAGE'
usage: deploy/update.sh --version VERSION [--image-archive FILE [--no-verify]] [--build] [--dry-run]

  --version VERSION     image tag to run, for example 0.2.0
  --image-archive FILE  load that image from a release archive, verified against SHA256SUMS
  --no-verify           skip that checksum verification
  --build               build the image from this source checkout and tag it VERSION
  --dry-run             print what would change and change nothing
USAGE
}

TARGET=''
ARCHIVE=''
VERIFY=1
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
