#!/usr/bin/env bash
# Reads changed file names on stdin and prints "true" when CI's heavy jobs must run. Only
# documentation that no test reads and no job produces may skip them; an empty list runs them.
set -euo pipefail

code=true
seen=false
while IFS= read -r f; do
  [ -z "$f" ] && continue
  if [ "$seen" = false ]; then
    seen=true
    code=false
  fi
  case "$f" in
    docs/activation.md | docs/compatibility.md | docs/ai-read-api.md | docs/ai-read-api-v1.schema.json | docs/screenshots/*) code=true ;;
    docs/*) ;;
    */*) code=true ;;
    *.md) ;;
    *) code=true ;;
  esac
done
echo "$code"
