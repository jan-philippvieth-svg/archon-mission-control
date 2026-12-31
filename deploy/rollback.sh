#!/bin/sh
# Returns to the version and database snapshot recorded by the last deploy/update.sh.
set -eu
# shellcheck source=deploy/lib.sh
. "$(dirname -- "$0")/lib.sh"

usage() {
  cat <<'USAGE'
usage: deploy/rollback.sh [--yes] [--dry-run]

  --yes      confirm: changes made since the update are replaced by the pre-update snapshot
  --dry-run  print what would change and change nothing
USAGE
}

YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1 ;;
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
require_docker
[ -f "$STATE_DIR/previous-version" ] && [ -f "$STATE_DIR/previous-backup" ] ||
  die "nothing to roll back: no update recorded in .amc-state/"
PREVIOUS=$(cat "$STATE_DIR/previous-version")
SNAPSHOT=$(cat "$STATE_DIR/previous-backup")
check_version "$PREVIOUS"

say "rollback: AMC_VERSION $(current_version) -> $PREVIOUS, database from $SNAPSHOT"
say "the database files replaced are kept in pre-restore/ inside the data volume"
if [ "$YES" != 1 ] && [ "$DRY_RUN" != 1 ]; then
  die "add --yes to roll back"
fi
env_set AMC_VERSION "$PREVIOUS"
restore_database "$SNAPSHOT"
done_dir="$STATE_DIR/rolled-back-$(date -u +%Y%m%dT%H%M%SZ)"
run mkdir -p "$done_dir"
run mv "$STATE_DIR/previous-version" "$STATE_DIR/previous-backup" "$done_dir/"
say "rolled back to $PREVIOUS"
