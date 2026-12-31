#!/bin/sh
# Replaces the Mission Control database with a backup. The replaced files stay in the volume
# under pre-restore/.
set -eu
# shellcheck source=deploy/lib.sh
. "$(dirname -- "$0")/lib.sh"

usage() {
  cat <<'USAGE'
usage: deploy/restore.sh FILE [--yes] [--dry-run]

  FILE       a backup written by deploy/backup.sh (checked against FILE.sha256 when present)
  --yes      confirm: the current state is replaced by FILE
  --dry-run  print what would change and change nothing
USAGE
}

FILE=''
YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      usage >&2
      exit 2
      ;;
    *) FILE=$1 ;;
  esac
  shift
done
[ -n "$FILE" ] || {
  usage >&2
  exit 2
}
require_docker
if [ "$YES" != 1 ] && [ "$DRY_RUN" != 1 ]; then
  die "restoring replaces the current state with $FILE; add --yes to confirm"
fi
restore_database "$FILE"
say "restored $FILE"
