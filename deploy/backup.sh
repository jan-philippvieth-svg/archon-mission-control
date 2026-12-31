#!/bin/sh
# Writes a consistent copy of the Mission Control database to backups/, with a .sha256 file.
set -eu
# shellcheck source=deploy/lib.sh
. "$(dirname -- "$0")/lib.sh"

usage() {
  cat <<'USAGE'
usage: deploy/backup.sh [--label LABEL] [--dry-run]

  --label LABEL  part of the file name (default: manual)
  --dry-run      print what would change and change nothing
USAGE
}

LABEL=manual
while [ $# -gt 0 ]; do
  case "$1" in
    --label)
      [ $# -ge 2 ] || die "--label needs a value"
      LABEL=$2
      shift
      ;;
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
check_version "$LABEL"
require_docker
backup_database "$LABEL"
