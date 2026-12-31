#!/usr/bin/env bash
# Checks the compose smoke deployment (SYNTHETIC DEMO DATA): health, sign-in and every view.
set -euo pipefail
base="${1:-http://127.0.0.1:4310}"
jar="$(mktemp)"
trap 'rm -f "$jar"' EXIT

curl -fsS "$base/healthz"
echo
curl -fsS -o /dev/null -c "$jar" -X POST --data "token=smoke-operator-token" "$base/login"
for path in / /management /developer /ci /operator /queue /health /health/runbook /decisions /activity; do
  body="$(curl -fsS -b "$jar" "$base$path")"
  grep -q "SYNTHETIC DEMO DATA" <<<"$body" || { echo "no demo banner on $path"; exit 1; }
  echo "ok $path"
done
# Mission Control reached the mock Archon through the compose network.
grep -q "version 0.13.2" <<<"$(curl -fsS -b "$jar" "$base/")" || { echo "Archon not reached"; exit 1; }
echo "compose smoke test passed"
