#!/usr/bin/env bash
# Checks SHA256SUMS of a release directory, and that a tampered file is refused by
# sha256sum and by deploy/install.sh.
#   tests/distribution/checksums.sh <release-dir> <version>
set -euo pipefail
release=$(cd "$1" && pwd)
version=$2
name="archon-mission-control-$version"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

(cd "$release" && sha256sum -c SHA256SUMS)
echo "ok SHA256SUMS verifies"

cp "$release/SHA256SUMS" "$release/$name.tar.gz" "$release/$name-image.tar" "$work/"
byte=$(dd if="$work/$name-image.tar" bs=1 skip=4096 count=1 status=none | od -An -tx1 | tr -d ' ')
if [ "$byte" = 00 ]; then flipped='\001'; else flipped='\000'; fi
printf '%b' "$flipped" | dd of="$work/$name-image.tar" bs=1 seek=4096 conv=notrunc status=none
if (cd "$work" && sha256sum --quiet -c SHA256SUMS 2>/dev/null); then
  echo "FAIL a flipped byte passed sha256sum -c" >&2
  exit 1
fi
echo "ok a flipped byte fails sha256sum -c"

tar -xzf "$work/$name.tar.gz" -C "$work"
if "$work/$name/deploy/install.sh" --image-archive "$work/$name-image.tar" --no-start; then
  echo "FAIL install.sh accepted a tampered image archive" >&2
  exit 1
fi
echo "ok install.sh refuses a tampered image archive"
