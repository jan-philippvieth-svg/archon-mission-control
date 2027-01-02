#!/usr/bin/env bash
# Builds the release artifacts of the current commit into dist/release/: the compose bundle, the
# image archive, its SPDX SBOM, a license report and SHA256SUMS. Publishes nothing.
#   scripts/release.sh [--bundle-only] [--out DIR]
# The bundle is byte-identical for the same commit; see docs/releasing.md.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT="$ROOT/dist/release"
BUNDLE_ONLY=0
SYFT_IMAGE=anchore/syft:v1.58.0@sha256:1be4f32a53fdf0e20751603b88a26853044648089a017cc5cad7f5778a9fda03
BUNDLE_FILES=(
  compose.yaml compose.https.yaml compose.host.yaml .env.example deploy config/examples docs/quickstart.md
  docs/enterprise-installation.md docs/https-exposure.md README.md LICENSE THIRD_PARTY_LICENSES.md
)

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle-only) BUNDLE_ONLY=1 ;;
    --out)
      OUT=$(mkdir -p "$2" && cd "$2" && pwd)
      shift
      ;;
    *)
      echo "usage: scripts/release.sh [--bundle-only] [--out DIR]" >&2
      exit 2
      ;;
  esac
  shift
done

cd "$ROOT"
package_version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
tag=$(git tag --points-at HEAD --list 'v*' | head -n 1)
if [ -n "$tag" ]; then
  if [ "$tag" != "v$package_version" ]; then
    echo "tag $tag does not match package.json version $package_version" >&2
    exit 1
  fi
  version=$package_version
else
  version="$package_version-dev.$(git rev-parse --short=7 HEAD)"
fi
revision=$(git rev-parse HEAD)
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct)}"
created=$(date -u -d "@$SOURCE_DATE_EPOCH" +%Y-%m-%dT%H:%M:%SZ)
name="archon-mission-control-$version"
mkdir -p "$OUT"

# The bundle comes from the committed tree, so local edits never leak into a release.
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/$name"
git archive --format=tar HEAD -- "${BUNDLE_FILES[@]}" | tar -x -C "$stage/$name"
printf '%s\n' "$version" >"$stage/$name/VERSION"
tar --sort=name --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner \
  --mode='u+rwX,go+rX,go-w' --format=gnu -C "$stage" -cf - "$name" |
  gzip -n -9 >"$OUT/$name.tar.gz"
artifacts=("$name.tar.gz")

if [ "$BUNDLE_ONLY" = 0 ]; then
  docker buildx build \
    --build-arg SOURCE_DATE_EPOCH \
    --build-arg VERSION="$version" \
    --build-arg REVISION="$revision" \
    --build-arg CREATED="$created" \
    --tag "archon-mission-control:$version" \
    --output "type=docker,dest=$OUT/$name-image.tar,rewrite-timestamp=true" \
    .
  docker run --rm -v "$OUT:/out" "$SYFT_IMAGE" \
    "docker-archive:/out/$name-image.tar" -o "spdx-json=/out/$name.spdx.json"
  bun scripts/sbom-licenses.ts "$OUT/$name.spdx.json" >"$OUT/$name-licenses.md"
  artifacts+=("$name-image.tar" "$name.spdx.json" "$name-licenses.md")
fi

(cd "$OUT" && sha256sum "${artifacts[@]}" >SHA256SUMS)
echo "release $version in $OUT:"
cat "$OUT/SHA256SUMS"
