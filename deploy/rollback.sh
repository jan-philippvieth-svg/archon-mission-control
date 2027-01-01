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
PREVIOUS_REF=$(image_ref "$PREVIOUS")
IMAGE_ID=''
if [ -f "$STATE_DIR/previous-image-id" ]; then
  IMAGE_ID=$(sed -n 's/^container=//p' "$STATE_DIR/previous-image-id")
  [ -n "$IMAGE_ID" ] || IMAGE_ID=$(sed -n 's/^tag=//p' "$STATE_DIR/previous-image-id")
fi

say "rollback: AMC_VERSION $(current_version) -> $PREVIOUS (image ${IMAGE_ID:-$PREVIOUS_REF}), database from $SNAPSHOT"
say "the database files replaced are kept in pre-restore/ inside the data volume"
if [ "$YES" != 1 ] && [ "$DRY_RUN" != 1 ]; then
  die "add --yes to roll back"
fi
check_backup "$SNAPSHOT"
if [ -n "$IMAGE_ID" ]; then
  [ -n "$(image_id "$IMAGE_ID")" ] ||
    die "image $IMAGE_ID, which $PREVIOUS ran, no longer exists; nothing was changed. Load or build $PREVIOUS again, tag it $PREVIOUS_REF, replace .amc-state/previous-image-id with the line tag=<its ID> (docker image inspect --format '{{.Id}}' $PREVIOUS_REF), and run deploy/rollback.sh --yes again"
  if [ "$(image_id "$PREVIOUS_REF")" != "$IMAGE_ID" ]; then
    run docker tag "$IMAGE_ID" "$PREVIOUS_REF"
  fi
fi
CURRENT=$(current_version)
env_set AMC_VERSION "$PREVIOUS"
if ! replace_database "$SNAPSHOT"; then
  env_set AMC_VERSION "$CURRENT"
  die "rollback failed: AMC_VERSION is $CURRENT again and the service is not started; $UNRESTORED"
fi
start_service || die "the database is restored, but $PREVIOUS did not become healthy; see: docker compose logs mission-control"
if [ -n "$IMAGE_ID" ] && [ "$DRY_RUN" != 1 ]; then
  running=$(running_image_id)
  [ "$running" = "$IMAGE_ID" ] ||
    die "the database is restored, but the container runs image ${running:-(none)}, not $IMAGE_ID of $PREVIOUS; stop it with: docker compose stop mission-control, then run deploy/rollback.sh --yes again (the record is kept)"
fi
archive_record "$STATE_DIR/rolled-back-$(date -u +%Y%m%dT%H%M%SZ)"
say "rolled back to $PREVIOUS"
