#!/bin/sh
# Installs Archon Mission Control next to an existing Archon. Safe to run again: existing .env,
# configuration and data are kept. Never touches Archon itself.
set -eu
# shellcheck source=deploy/lib.sh
. "$(dirname -- "$0")/lib.sh"

usage() {
  cat <<'USAGE'
usage: deploy/install.sh [--image-archive FILE [--no-verify]] [--build] [--no-start] [--dry-run]

  --image-archive FILE  load the image from a release archive, verified against SHA256SUMS next to it
  --no-verify           skip that checksum verification
  --build               build the image from this source checkout (compose.build.yaml)
  --no-start            prepare files and image only; start later with: docker compose up -d
  --dry-run             print what would change and change nothing
USAGE
}

ARCHIVE=''
VERIFY=1
START=1
while [ $# -gt 0 ]; do
  case "$1" in
    --image-archive)
      [ $# -ge 2 ] || die "--image-archive needs a file"
      ARCHIVE=$2
      shift
      ;;
    --no-verify) VERIFY=0 ;;
    --build) BUILD=1 ;;
    --no-start) START=0 ;;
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

require_docker

if [ -f "$ROOT/.env" ]; then
  say "kept .env"
else
  version=local
  if [ -f "$ROOT/VERSION" ]; then version=$(cat "$ROOT/VERSION"); fi
  check_version "$version"
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] create .env from .env.example with AMC_VERSION=$version"
  else
    sed "s|^AMC_VERSION=.*|AMC_VERSION=$version|" "$ROOT/.env.example" >"$ROOT/.env.tmp.$$"
    chmod 600 "$ROOT/.env.tmp.$$"
    mv "$ROOT/.env.tmp.$$" "$ROOT/.env"
    say "created .env (AMC_VERSION=$version); set AMC_ARCHON_URL and AMC_GITHUB_READ_TOKEN there"
  fi
fi

CONFIG="$ROOT/mission-control.config.json"
TOKEN=''
if [ -f "$CONFIG" ]; then
  say "kept mission-control.config.json"
elif [ "$DRY_RUN" = 1 ]; then
  say "[dry-run] create mission-control.config.json from config/examples/quickstart.json with a new operator sign-in token"
else
  TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
  hash=$(printf '%s' "$TOKEN" | sha256_stdin)
  sed "s/0\{64\}/$hash/" "$ROOT/config/examples/quickstart.json" >"$CONFIG.tmp.$$"
  # Readable by all: it holds only the token's SHA-256, and the container's user must read the
  # bind mount whoever owns it on the host.
  chmod 644 "$CONFIG.tmp.$$"
  mv "$CONFIG.tmp.$$" "$CONFIG"
  say "created mission-control.config.json (read-only, one operator)"
fi

VERSION=$(current_version)
if [ -n "$ARCHIVE" ] || [ "$BUILD" = 1 ] || [ "$START" = 1 ]; then
  ensure_image "$VERSION" "$ARCHIVE" "$VERIFY"
fi

if [ "$START" = 1 ]; then
  start_service
fi

address=$(env_get AMC_PUBLISH_ADDRESS)
port=$(env_get AMC_PUBLISH_PORT)
say ""
say "Mission Control $VERSION: http://${address:-127.0.0.1}:${port:-4310}"
if [ -n "$TOKEN" ]; then
  say "Operator sign-in token (shown once, stored nowhere; keep it in your password manager):"
  say "  $TOKEN"
fi
if [ "$START" = 0 ]; then say "Start it with: docker compose up -d"; fi
say "Check the installation with: docker compose exec mission-control amc validate"
