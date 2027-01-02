#!/usr/bin/env bash
# Checks the released image: labels, tini, non-root user, read-only root filesystem, health.
#   tests/distribution/image.sh <image.tar> <version>
set -euo pipefail
cd "$(dirname "$0")/../.."
archive=$1
version=$2
image="archon-mission-control:$version"
name="amc-image-test-$$"
fail() {
  echo "FAIL $*" >&2
  docker logs "$name" 2>&1 | tail -n 50 >&2 || true
  exit 1
}
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker load -i "$archive"
inspect() { docker image inspect --format "$1" "$image"; }
label() { inspect "{{index .Config.Labels \"org.opencontainers.image.$1\"}}"; }
[ "$(inspect '{{.Config.User}}')" = bun ] || fail "image user is not bun"
[ "$(inspect '{{index .Config.Entrypoint 0}}')" = /usr/bin/tini ] || fail "entrypoint is not tini"
[ -n "$(inspect '{{if .Config.Healthcheck}}set{{end}}')" ] || fail "no healthcheck"
[ "$(label version)" = "$version" ] || fail "version label is not $version"
for key in revision created source licenses base.digest; do
  [ -n "$(label "$key")" ] || fail "label org.opencontainers.image.$key missing"
done
echo "ok labels, user, entrypoint, healthcheck"

docker run -d --name "$name" --read-only --tmpfs /tmp --cap-drop ALL \
  --security-opt no-new-privileges \
  -v "$name:/var/lib/archon-mission-control" \
  -v "$PWD/config/examples/synthetic-demo.json:/etc/archon-mission-control/config.json:ro" \
  "$image" >/dev/null
for _ in $(seq 60); do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$name")
  [ "$status" = healthy ] && break
  sleep 2
done
[ "$status" = healthy ] || fail "container did not become healthy ($status)"
echo "ok healthy with a read-only root filesystem and no capabilities"

[ "$(docker exec "$name" id -u)" != 0 ] || fail "runs as root"
if docker exec "$name" touch /app/x 2>/dev/null; then fail "root filesystem is writable"; fi
[ "$(docker exec "$name" cat /proc/1/comm)" = tini ] || fail "PID 1 is not tini"
echo "ok non-root, read-only, tini as PID 1"

set +e
report=$(docker exec "$name" amc validate --json)
code=$?
set -e
[ "$code" = 1 ] || fail "validate exited $code, expected 1 with no Archon reachable"
echo "$report" | jq -e '.checks[] | select(.id == "archon.reachable") | .status == "fail"' >/dev/null ||
  fail "validate did not report Archon unreachable"
echo "ok amc validate reports an unreachable Archon"
