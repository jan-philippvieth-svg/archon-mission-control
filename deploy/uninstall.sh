#!/bin/sh
# Stops and removes the Mission Control container. Data, .env, configuration and backups/ are
# kept unless --purge-data --yes is given, which still keeps backups/ and takes a final backup.
set -eu
# shellcheck source=deploy/lib.sh
. "$(dirname -- "$0")/lib.sh"

usage() {
  cat <<'USAGE'
usage: deploy/uninstall.sh [--remove-image] [--purge-data --yes] [--dry-run]

  --remove-image  also remove the image of the configured version
  --purge-data    also delete the data volume, after a final backup to backups/
  --yes           confirm --purge-data
  --dry-run       print what would change and change nothing
USAGE
}

REMOVE_IMAGE=0
PURGE=0
YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --remove-image) REMOVE_IMAGE=1 ;;
    --purge-data) PURGE=1 ;;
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
if [ "$PURGE" = 1 ] && [ "$YES" != 1 ]; then
  die "--purge-data deletes the data volume; add --yes to confirm (a final backup is taken first)"
fi
require_docker

if [ "$PURGE" = 1 ]; then
  backup_database final
  run compose down -v
else
  run compose down
fi
if [ "$REMOVE_IMAGE" = 1 ]; then
  run docker image rm "$(image_ref "$(current_version)")"
fi
if [ "$PURGE" = 1 ]; then
  say "data volume deleted"
else
  say "kept the data volume"
fi
say "kept .env, mission-control.config.json and backups/"
