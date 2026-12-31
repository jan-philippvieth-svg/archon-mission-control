#!/usr/bin/env bash
# Installs the release bundle with real Docker and walks the whole lifecycle on synthetic data:
# dry run, install, idempotent re-install, backup, restore, update, rollback, uninstall, purge.
#   tests/distribution/roundtrip.sh <release-dir> <version>
set -euo pipefail
release=$(cd "$1" && pwd)
version=$2
export COMPOSE_PROJECT_NAME=amc-roundtrip
work=$(mktemp -d)
B="$work/archon-mission-control-$version"
IMAGE="$release/archon-mission-control-$version-image.tar"
VOLUME="${COMPOSE_PROJECT_NAME}_amc-data"

compose() { docker compose --project-directory "$B" -f "$B/compose.yaml" "$@"; }
fail() {
  echo "FAIL $*" >&2
  compose logs --no-color mission-control 2>&1 | tail -n 80 >&2 || true
  exit 1
}
cleanup() {
  compose down -v >/dev/null 2>&1 || true
  docker image rm "archon-mission-control:$version-next" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
audit_rows() { compose exec -T mission-control amc audit-export | wc -l; }
env_version() { sed -n 's/^AMC_VERSION=//p' "$B/.env"; }
project_containers() { docker ps -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME"; }

tar -xzf "$release/archon-mission-control-$version.tar.gz" -C "$work"

before_files=$(cd "$B" && find . | sort)
before_containers=$(docker ps -aq | sort)
"$B/deploy/install.sh" --dry-run --image-archive "$IMAGE"
[ "$(cd "$B" && find . | sort)" = "$before_files" ] || fail "install --dry-run changed files"
[ "$(docker ps -aq | sort)" = "$before_containers" ] || fail "install --dry-run started containers"
echo "ok install --dry-run changes nothing"

"$B/deploy/install.sh" --image-archive "$IMAGE"
[ "$(env_version)" = "$version" ] || fail "AMC_VERSION is not $version"
[ "$(compose ps --format '{{.Health}}' mission-control)" = healthy ] || fail "not healthy after install"
grep -q "kept mission-control.config.json" <<<"$("$B/deploy/install.sh" --image-archive "$IMAGE")" ||
  fail "a second install did not keep the configuration"
echo "ok install, then an idempotent second install"

"$B/deploy/backup.sh" --label roundtrip
backup=$(find "$B/backups" -name '*roundtrip*.db' | head -n 1)
[ -f "$backup.sha256" ] || fail "no backup checksum"
backed_up=$(audit_rows)
compose restart mission-control
"$B/deploy/restore.sh" "$backup" --yes
[ "$(audit_rows)" = "$((backed_up + 1))" ] || fail "restore did not bring back the backed-up audit log"
echo "ok backup and restore round trip"

docker tag "archon-mission-control:$version" "archon-mission-control:$version-next"
before_update=$(audit_rows)
"$B/deploy/update.sh" --version "$version-next"
[ "$(env_version)" = "$version-next" ] || fail "update did not switch AMC_VERSION"
[ "$(compose ps --format '{{.Health}}' mission-control)" = healthy ] || fail "not healthy after update"
[ -n "$(find "$B/backups" -name "*pre-update-$version-*.db")" ] || fail "no pre-update backup"
compose restart mission-control
"$B/deploy/rollback.sh" --yes
[ "$(env_version)" = "$version" ] || fail "rollback did not restore AMC_VERSION"
[ "$(audit_rows)" = "$((before_update + 1))" ] || fail "rollback did not restore the pre-update data"
echo "ok update and rollback to the previous image and data"

"$B/deploy/uninstall.sh"
[ -z "$(project_containers)" ] || fail "uninstall left containers"
docker volume inspect "$VOLUME" >/dev/null || fail "uninstall deleted the data volume"
if "$B/deploy/uninstall.sh" --purge-data; then fail "--purge-data without --yes was accepted"; fi
docker volume inspect "$VOLUME" >/dev/null || fail "a refused purge deleted the data volume"
"$B/deploy/uninstall.sh" --purge-data --yes
[ -n "$(find "$B/backups" -name '*final*.db')" ] || fail "no final backup before the purge"
if docker volume inspect "$VOLUME" >/dev/null 2>&1; then fail "purge kept the data volume"; fi
echo "ok uninstall keeps data; a confirmed purge deletes it after a final backup"
