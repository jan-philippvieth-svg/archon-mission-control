#!/usr/bin/env bash
# Runs Mission Control on a Docker network with no route outside, next to the mock Archon and
# GitHub, and checks it works there and reaches nothing else.
#   tests/distribution/no-egress.sh <version>
set -euo pipefail
cd "$(dirname "$0")"
export AMC_VERSION=$1
compose() { docker compose -f compose.no-egress.yaml "$@"; }
fail() {
  echo "FAIL $*" >&2
  compose logs --no-color 2>&1 | tail -n 80 >&2 || true
  exit 1
}
trap 'compose down -v >/dev/null 2>&1 || true' EXIT

compose up -d --wait
report=$(compose exec -T mission-control amc validate --json || true)
for id in archon.reachable archon.version archon.operations archon.inventory github.token; do
  echo "$report" | jq -e --arg id "$id" '.checks[] | select(.id == $id) | .status == "pass"' >/dev/null ||
    fail "validate check $id did not pass: $(echo "$report" | jq -c --arg id "$id" '.checks[] | select(.id == $id)')"
done
echo "ok validate passes against the mocks on the isolated network"

sleep 25
if compose logs --no-color mission-control | grep -E 'unreachable|ENOTFOUND|ConnectionRefused|fetch failed'; then
  fail "Mission Control tried to reach something it could not"
fi
echo "ok two orchestrator ticks without a failed connection"

compose exec -T mission-control bun -e \
  "fetch('https://api.github.com', { signal: AbortSignal.timeout(5000) }).then(() => process.exit(1), () => process.exit(0))" ||
  fail "the isolated network reached the internet"
echo "ok the network has no route outside"
