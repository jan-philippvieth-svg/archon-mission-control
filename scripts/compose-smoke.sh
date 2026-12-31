#!/usr/bin/env bash
# Checks the compose smoke deployment (SYNTHETIC DEMO DATA): health, sign-in, every view, and
# that the AI endpoints refuse requests without a connection token, over HTTP and stdio.
set -euo pipefail
base="${1:-http://127.0.0.1:4310}"
jar="$(mktemp)"
trap 'rm -f "$jar"' EXIT

curl -fsS "$base/healthz"
echo
curl -fsS -o /dev/null -c "$jar" -X POST --data "token=smoke-operator-token" "$base/login"
for path in / /management /developer /ci /pr-hygiene /operator /queue /health /health/runbook /decisions /activity /ai; do
  body="$(curl -fsS -b "$jar" "$base$path")"
  grep -q "SYNTHETIC DEMO DATA" <<<"$body" || { echo "no demo banner on $path"; exit 1; }
  echo "ok $path"
done
# Mission Control reached the mock Archon through the compose network.
grep -q "version 0.13.2" <<<"$(curl -fsS -b "$jar" "$base/")" || { echo "Archon not reached"; exit 1; }
# The AI endpoints refuse anonymous requests and say how to authenticate.
headers="$(curl -sS -o /dev/null -D - -X POST "$base/mcp")"
grep -q "^HTTP/[0-9.]* 401" <<<"$headers" || { echo "/mcp without a token was not refused"; exit 1; }
grep -qi "^www-authenticate: Bearer" <<<"$headers" || { echo "/mcp sent no Bearer challenge"; exit 1; }
echo "ok /mcp refuses anonymous requests"
# `amc mcp` exists in the image, receives the token through `exec -e` and refuses an unknown one.
compose=(docker compose -f compose.yaml -f compose.smoke.yaml)
status=0
err="$(AMC_MCP_TOKEN=amc_ct_smoke-unknown-token "${compose[@]}" exec -T -e AMC_MCP_TOKEN mission-control amc mcp </dev/null 2>&1 >/dev/null)" || status=$?
if [ "$status" -ne 2 ] || ! grep -q "unknown, revoked or expired" <<<"$err"; then
  echo "amc mcp with an unknown token: exit $status, $err"
  exit 1
fi
echo "ok amc mcp refuses an unknown token"
echo "compose smoke test passed"
