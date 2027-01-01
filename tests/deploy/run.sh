#!/bin/sh
# Tests the deploy scripts against a stub docker in a throw-away bundle directory. POSIX sh, so
# it runs under dash and busybox ash: SH=ash tests/deploy/run.sh
# Checks keep running after a failure, so -e is off: each check reads the status of the line before.
# shellcheck disable=SC2319
set -u
HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO=$(CDPATH='' cd -- "$HERE/../.." && pwd)
SH=${SH:-sh}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
PATH="$HERE/stub:$PATH"
STUB_LOG="$WORK/docker.log"
STUB_STATE="$WORK/docker-state"
mkdir "$STUB_STATE"
export PATH STUB_LOG STUB_STATE

B="$WORK/bundle"
mkdir -p "$B/config/examples"
cp "$REPO/compose.yaml" "$REPO/compose.build.yaml" "$REPO/compose.https.yaml" "$REPO/compose.host.yaml" "$REPO/.env.example" "$B/"
cp "$REPO/config/examples/quickstart.json" "$B/config/examples/"
cp -R "$REPO/deploy" "$B/deploy"
printf '1.2.3-test\n' >"$B/VERSION"

failures=0
ok() { printf 'ok   %s\n' "$1"; }
fail() {
  printf 'FAIL %s\n' "$1"
  failures=$((failures + 1))
}
check() {
  if [ "$1" = 0 ]; then ok "$2"; else fail "$2"; fi
}
script() {
  name=$1
  shift
  $SH "$B/deploy/$name.sh" "$@"
}
logged() { grep -q -- "$1" "$STUB_LOG"; }
mutating() { grep -E -q ' (up|load|build|pull|down|run|exec|stop|rm) ' "$STUB_LOG"; }
listing() { (cd "$B" && find . -print | sort); }
reset_log() { : >"$STUB_LOG"; }
line_of() { grep -n -- "$1" "$STUB_LOG" | head -n 1 | cut -d: -f1; }
every_compose_call() {
  grep -q -- "--project-directory" "$STUB_LOG" &&
    ! grep -- "--project-directory" "$STUB_LOG" | grep -v -q -- "$1"
}

# --- install ------------------------------------------------------------------------------
reset_log
before=$(listing)
out=$(script install --dry-run)
[ "$(listing)" = "$before" ]
check $? "install --dry-run creates no file"
! mutating
check $? "install --dry-run makes no mutating docker call"
printf "%s" "$out" | grep -q "\[dry-run\] create .env"
check $? "install --dry-run says what it would do"

reset_log
out=$(script install)
grep -q "^AMC_VERSION=1.2.3-test$" "$B/.env"
check $? "install creates .env with the bundle version"
[ -n "$(find "$B/.env" -perm 600)" ]
check $? "install keeps .env private"
! grep -q "0000000000000000000000000000000000000000000000000000000000000000" "$B/mission-control.config.json"
check $? "install replaces the placeholder token hash"
[ "$(printf "%s\n" "$out" | grep -c "shown once")" = 1 ]
check $? "install prints the sign-in token once"
logged "up -d --wait"
check $? "install starts and waits for health"
config_sum=$(cksum <"$B/mission-control.config.json")

reset_log
out=$(script install)
printf "%s" "$out" | grep -q "kept .env"
check $? "a second install keeps .env"
[ "$(cksum <"$B/mission-control.config.json")" = "$config_sum" ]
check $? "a second install keeps the configuration"
! printf "%s" "$out" | grep -q "shown once"
check $? "a second install prints no new token"

# --- image archives -----------------------------------------------------------------------
R="$WORK/release"
mkdir -p "$R"
printf 'synthetic image archive\n' >"$R/image.tar"
(cd "$R" && sha256sum image.tar >SHA256SUMS)
reset_log
script install --image-archive "$R/image.tar" --no-start >/dev/null
logged "load -i $R/image.tar"
check $? "a verified archive is loaded"
printf 'tampered\n' >>"$R/image.tar"
reset_log
! script install --image-archive "$R/image.tar" --no-start 2>/dev/null >/dev/null
check $? "a tampered archive is refused"
! logged " load "
check $? "a tampered archive is never loaded"
printf 'unlisted\n' >"$R/other.tar"
! script install --image-archive "$R/other.tar" --no-start 2>/dev/null >/dev/null
check $? "an archive missing from SHA256SUMS is refused"

# --- backup, update, rollback ---------------------------------------------------------------
umask 022
mkdir -m 755 "$B/backups"
reset_log
STUB_RUNNING=1 script backup --label drill >/dev/null
ls "$B"/backups/amc-1.2.3-test-drill-*.db.sha256 >/dev/null 2>&1
check $? "backup writes a file and its checksum"
[ -n "$(find "$B/backups" -maxdepth 0 -perm 700)" ]
check $? "backup makes an existing backups/ private"
[ -z "$(find "$B/backups" -type f ! -perm 600)" ]
check $? "backup files are private under a permissive umask"
logged "exec -T mission-control amc backup --stdout"
check $? "backup reads from the running service"

reset_log
before=$(listing)
env_before=$(cksum <"$B/.env")
STUB_RUNNING=1 script update --version 2.0.0 --dry-run >/dev/null
[ "$(listing)" = "$before" ] && [ "$(cksum <"$B/.env")" = "$env_before" ] && ! mutating
check $? "update --dry-run changes nothing"

reset_log
STUB_RUNNING=1 script update --version 2.0.0 >/dev/null
grep -q "^AMC_VERSION=2.0.0$" "$B/.env"
check $? "update switches AMC_VERSION"
[ "$(cat "$B/.amc-state/previous-version")" = 1.2.3-test ]
check $? "update records the previous version"
[ -f "$(cat "$B/.amc-state/previous-backup")" ]
check $? "update records the pre-update snapshot"
[ "$(line_of "amc backup")" -lt "$(line_of "up -d")" ]
check $? "update backs up before it restarts"

reset_log
out=$(script update --version 2.0.0)
printf "%s" "$out" | grep -q "nothing to do" && ! mutating
check $? "a repeated update is a no-op"

first_backup=$(cat "$B/.amc-state/previous-backup")
recorded() { [ "$(cat "$B/.amc-state/previous-version")" = "$1" ] && [ "$(cat "$B/.amc-state/previous-backup")" = "$2" ]; }
reset_log
! err=$(STUB_RUNNING=1 script update --version 2.1.0 2>&1 >/dev/null)
check $? "an update to another version while the last one is unresolved is refused"
printf "%s" "$err" | grep -q "the update from 1.2.3-test to 2.0.0 is not resolved" &&
  printf "%s" "$err" | grep -q "rollback.sh --yes" && printf "%s" "$err" | grep -q -- "--confirm"
check $? "the refusal names the rollback and --confirm"
recorded 1.2.3-test "$first_backup" && grep -q "^AMC_VERSION=2.0.0$" "$B/.env" && ! mutating
check $? "a refused update keeps the rollback target and changes nothing"
reset_log
! STUB_RUNNING=1 STUB_HEALTH=unhealthy script update --version 2.1.0 --confirm 2>/dev/null >/dev/null
check $? "--confirm is refused while the running version is not healthy"
recorded 1.2.3-test "$first_backup" && ! mutating
check $? "a refused --confirm keeps the rollback target"

reset_log
env_before=$(cksum <"$B/.env")
! script rollback 2>/dev/null >/dev/null
check $? "rollback without --yes is refused"
[ "$(cksum <"$B/.env")" = "$env_before" ] && ! mutating
check $? "a refused rollback changes nothing"
script rollback --dry-run >/dev/null
[ "$(cksum <"$B/.env")" = "$env_before" ] && ! mutating && [ -f "$B/.amc-state/previous-version" ]
check $? "rollback --dry-run changes nothing"

reset_log
snapshot=$(cat "$B/.amc-state/previous-backup")
cp "$snapshot.sha256" "$WORK/snapshot.sha256"
printf '%064d  x\n' 0 >"$snapshot.sha256"
! script rollback --yes 2>/dev/null >/dev/null
check $? "rollback refuses a snapshot that fails its checksum"
[ "$(cksum <"$B/.env")" = "$env_before" ] && ! mutating && [ -f "$B/.amc-state/previous-version" ]
check $? "a refused snapshot leaves AMC_VERSION and the update record unchanged"
cp "$WORK/snapshot.sha256" "$snapshot.sha256"

reset_log
! err=$(STUB_RESTORE_FAIL=1 script rollback --yes 2>&1 >/dev/null)
check $? "a failed rollback exits with an error"
grep -q "^AMC_VERSION=2.0.0$" "$B/.env" && [ -f "$B/.amc-state/previous-version" ]
check $? "a failed rollback restores AMC_VERSION and keeps the update record"
printf "%s" "$err" | grep -q "rollback failed: AMC_VERSION is 2.0.0 again" && ! logged "up -d"
check $? "a failed rollback says what state it left and starts nothing"
printf "%s" "$err" | grep -q "only if the error above says \"the database is unchanged\"; then start" &&
  printf "%s" "$err" | grep -q "Otherwise, before starting it, check in the data volume" &&
  printf "%s" "$err" | grep -q "list the volume with: docker compose run --rm --no-deps mission-control ls -lR /var/lib/archon-mission-control"
check $? "a failed rollback says to start only on an unchanged database, to check otherwise, and how"

reset_log
script rollback --yes >/dev/null
grep -q "^AMC_VERSION=1.2.3-test$" "$B/.env"
check $? "rollback restores AMC_VERSION"
[ "$(line_of " stop ")" -lt "$(line_of "amc restore --stdin")" ] && [ "$(line_of "amc restore --stdin")" -lt "$(line_of "up -d")" ]
check $? "rollback stops, restores, then starts"
[ ! -f "$B/.amc-state/previous-version" ] && ls -d "$B"/.amc-state/rolled-back-* >/dev/null 2>&1
check $? "rollback archives the update record"

reset_log
! STUB_RUNNING=1 STUB_UP_FAIL=1 script update --version 2.0.0 2>/dev/null >/dev/null
check $? "an update that does not become healthy exits with an error"
failed_backup=$(cat "$B/.amc-state/previous-backup")
recorded 1.2.3-test "$failed_backup"
check $? "a failed update records the version to return to"
reset_log
STUB_RUNNING=1 STUB_HEALTH=unhealthy script update --version 2.0.0 >/dev/null
recorded 1.2.3-test "$failed_backup" && logged "up -d" && ! logged "amc backup"
check $? "a retry of the failed update keeps the original rollback target"
reset_log
STUB_RUNNING=1 script update --version 2.1.0 --confirm >/dev/null
recorded 2.0.0 "$(cat "$B/.amc-state/previous-backup")" && [ "$(cat "$B"/.amc-state/confirmed-*/previous-version)" = 1.2.3-test ]
check $? "--confirm archives the resolved record and the update records its own"

# --- restore --------------------------------------------------------------------------------
backup=$(find "$B/backups" -name '*drill*.db' | head -n 1)
reset_log
! script restore "$backup" 2>/dev/null >/dev/null && ! mutating
check $? "restore without --yes is refused"
before=$(listing)
script restore "$backup" --yes --dry-run >/dev/null && [ "$(listing)" = "$before" ] && ! mutating
check $? "restore --dry-run changes nothing"
reset_log
! err=$(STUB_RESTORE_FAIL=1 script restore "$backup" --yes 2>&1 >/dev/null)
check $? "a failed restore exits with an error"
printf "%s" "$err" | grep -q "failed and the service is not started; the database is known to be as it was only if" &&
  ! logged "up -d"
check $? "a failed restore says when the database is unchanged and starts nothing"
reset_log
printf 'x' >>"$backup"
! script restore "$backup" --yes 2>/dev/null >/dev/null && ! mutating
check $? "restore refuses a backup that fails its checksum"

# --- public HTTPS overlay -----------------------------------------------------------------
! logged "compose.https.yaml"
check $? "with the default .env no docker call includes the HTTPS overlay"
grep -q "^AMC_HTTPS_OVERLAY=off$" "$B/.env" && grep -q "^AMC_HTTPS_PUBLISH_ADDRESS=127.0.0.1$" "$B/.env"
check $? "install keeps the HTTPS overlay off and its ports on loopback"
sed 's/^AMC_HTTPS_OVERLAY=off$/AMC_HTTPS_OVERLAY=on/' "$B/.env" >"$B/.env.on" && mv "$B/.env.on" "$B/.env"
reset_log
STUB_RUNNING=1 script update --version 3.0.0 --confirm >/dev/null
logged "compose.yaml -f $B/compose.https.yaml up"
check $? "AMC_HTTPS_OVERLAY=on adds the overlay after compose.yaml"
sed 's/^AMC_HTTPS_OVERLAY=on$/AMC_HTTPS_OVERLAY=off/' "$B/.env" >"$B/.env.off" && mv "$B/.env.off" "$B/.env"

# --- host monitoring overlay --------------------------------------------------------------
! logged "compose.host.yaml"
check $? "with the default .env no docker call includes the host overlay"
grep -q "^AMC_HOST_OVERLAY=off$" "$B/.env"
check $? "install keeps the host overlay off"
sed 's/^AMC_HOST_OVERLAY=off$/AMC_HOST_OVERLAY=on/' "$B/.env" >"$B/.env.on" && mv "$B/.env.on" "$B/.env"
reset_log
STUB_RUNNING=1 script update --version 3.1.0 --confirm >/dev/null
logged "compose.yaml -f $B/compose.host.yaml up"
check $? "AMC_HOST_OVERLAY=on adds the host overlay after compose.yaml"
sed 's/^AMC_HOST_OVERLAY=on$/AMC_HOST_OVERLAY=off/' "$B/.env" >"$B/.env.off" && mv "$B/.env.off" "$B/.env"
reset_log
STUB_RUNNING=1 script update --version 3.2.0 --confirm >/dev/null
logged "compose.yaml up" && ! logged "compose.host.yaml"
check $? "AMC_HOST_OVERLAY=off leaves the host overlay out again"

# --- compose.override.yaml ----------------------------------------------------------------
! logged "compose.override"
check $? "without an override file no docker call names one"
grep -q "^AMC_COMPOSE_OVERRIDE=on$" "$B/.env"
check $? "install keeps the operator's compose.override.yaml on"
printf 'services: {}\n' >"$B/compose.override.yaml"
reset_log
out=$(STUB_RUNNING=1 script backup --label override)
every_compose_call "-f $B/compose.override.yaml" && logged "compose.yaml -f $B/compose.override.yaml exec"
check $? "backup passes compose.override.yaml to docker compose"
printf "%s\n" "$out" | grep -q "^compose files: compose.yaml compose.override.yaml$"
check $? "a script says which compose files it uses"
override_backup=$(find "$B/backups" -name '*-override-*.db' | head -n 1)
reset_log
STUB_RUNNING=1 script update --version 4.0.0 --confirm >/dev/null
every_compose_call "-f $B/compose.override.yaml" && logged "compose.override.yaml up -d"
check $? "update passes compose.override.yaml to docker compose"
reset_log
script rollback --yes >/dev/null
every_compose_call "-f $B/compose.override.yaml" && logged "compose.override.yaml up -d"
check $? "rollback passes compose.override.yaml to docker compose"
reset_log
script restore "$override_backup" --yes >/dev/null
every_compose_call "-f $B/compose.override.yaml" && logged "compose.override.yaml run"
check $? "restore passes compose.override.yaml to docker compose"
reset_log
script install >/dev/null
every_compose_call "-f $B/compose.override.yaml" && logged "compose.override.yaml up -d"
check $? "install passes compose.override.yaml to docker compose"
sed -e 's/^AMC_HOST_OVERLAY=off$/AMC_HOST_OVERLAY=on/' -e 's/^AMC_HTTPS_OVERLAY=off$/AMC_HTTPS_OVERLAY=on/' "$B/.env" >"$B/.env.on" && mv "$B/.env.on" "$B/.env"
reset_log
out=$(STUB_RUNNING=1 script update --version 4.1.0 --build)
logged "compose.yaml -f $B/compose.build.yaml -f $B/compose.https.yaml -f $B/compose.host.yaml -f $B/compose.override.yaml up"
check $? "the override comes after every overlay"
printf "%s\n" "$out" | grep -q "^compose files: compose.yaml compose.build.yaml compose.https.yaml compose.host.yaml compose.override.yaml$"
check $? "the compose files are said in the order they are passed"
sed -e 's/^AMC_HOST_OVERLAY=on$/AMC_HOST_OVERLAY=off/' -e 's/^AMC_HTTPS_OVERLAY=on$/AMC_HTTPS_OVERLAY=off/' "$B/.env" >"$B/.env.off" && mv "$B/.env.off" "$B/.env"
mv "$B/compose.override.yaml" "$B/compose.override.yml"
reset_log
STUB_RUNNING=1 script backup --label override >/dev/null
every_compose_call "-f $B/compose.override.yml" && logged "compose.yaml -f $B/compose.override.yml exec"
check $? "compose.override.yml is passed too"
sed 's/^AMC_COMPOSE_OVERRIDE=on$/AMC_COMPOSE_OVERRIDE=off/' "$B/.env" >"$B/.env.off" && mv "$B/.env.off" "$B/.env"
reset_log
STUB_RUNNING=1 script update --version 4.2.0 --confirm >/dev/null
logged "compose.yaml up" && ! logged "compose.override"
check $? "AMC_COMPOSE_OVERRIDE=off leaves the override out"
sed 's/^AMC_COMPOSE_OVERRIDE=off$/AMC_COMPOSE_OVERRIDE=on/' "$B/.env" >"$B/.env.on" && mv "$B/.env.on" "$B/.env"
rm "$B/compose.override.yml"

# --- uninstall ------------------------------------------------------------------------------
backups_before=$(find "$B/backups" -type f | wc -l)
reset_log
! script uninstall --purge-data 2>/dev/null >/dev/null
check $? "uninstall --purge-data without --yes is refused"
[ ! -s "$STUB_LOG" ]
check $? "a refused purge calls no docker command"
before=$(listing)
STUB_RUNNING=1 script uninstall --purge-data --yes --dry-run >/dev/null
[ "$(listing)" = "$before" ] && ! mutating
check $? "uninstall --purge-data --yes --dry-run changes nothing"
reset_log
script uninstall >/dev/null
logged " down" && ! logged "down -v"
check $? "uninstall removes the container but keeps the volume"
reset_log
STUB_RUNNING=1 script uninstall --purge-data --yes >/dev/null
[ "$(line_of "amc backup")" -lt "$(line_of "down -v")" ]
check $? "a confirmed purge takes a final backup first"
[ "$(find "$B/backups" -type f | wc -l)" -gt "$backups_before" ] && ls "$B"/backups/*final*.db >/dev/null 2>&1
check $? "backups/ survives every script"
[ -z "$(find "$B/backups" -type f ! -perm 600)" ]
check $? "every script writes its backups private"
[ -f "$B/.env" ] && [ -f "$B/mission-control.config.json" ]
check $? ".env and the configuration survive uninstall"

# --- image IDs: an update from a source checkout, and its rollback ----------------------------
# A checkout without VERSION runs archon-mission-control:local. The stub, like docker behind sudo,
# never sees an exported AMC_VERSION.
B="$WORK/checkout"
mkdir -p "$B/config/examples"
cp "$REPO/compose.yaml" "$REPO/compose.build.yaml" "$REPO/.env.example" "$B/"
cp "$REPO/config/examples/quickstart.json" "$B/config/examples/"
cp -R "$REPO/deploy" "$B/deploy"
rm -f "${STUB_STATE:?}"/*
printf 'archon-mission-control:%s\n' 'local sha256:original' '0.2.1 sha256:next' '0.3.0 sha256:later' >"$STUB_STATE/tags"
printf 'sha256:%s\n' original next later >"$STUB_STATE/images"
export STUB_IMAGE=0
id_of() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null; }
running_id() { cat "$STUB_STATE/container"; }
script install >/dev/null
[ "$(running_id)" = sha256:original ]
check $? "a checkout installs and runs archon-mission-control:local"

reset_log
! err=$(script update --version local --build 2>&1 >/dev/null)
check $? "update --build onto the current tag is refused"
printf "%s" "$err" | grep -q "refusing --build for local: it is the running version" && ! mutating &&
  [ "$(id_of archon-mission-control:local)" = sha256:original ] && [ ! -f "$B/.amc-state/previous-version" ]
check $? "a refused build names the tag and changes nothing"

reset_log
script update --version 0.2.0 --build >/dev/null
[ "$(id_of archon-mission-control:local)" = sha256:original ]
check $? "update --build leaves the current tag on its original image"
new_id=$(id_of archon-mission-control:0.2.0)
[ -n "$new_id" ] && [ "$new_id" != sha256:original ] && [ "$(running_id)" = "$new_id" ]
check $? "update --build runs the image it built"
grep -q -x "container=sha256:original" "$B/.amc-state/previous-image-id"
check $? "update records the image ID the rollback returns to"

reset_log
script rollback --yes >/dev/null
[ "$(running_id)" = sha256:original ] && [ ! -f "$B/.amc-state/previous-image-id" ]
check $? "a rollback after update --build runs the original image"

docker tag sha256:original archon-mission-control:local
script update --version 0.2.1 >/dev/null
docker tag sha256:next archon-mission-control:local
reset_log
script rollback --yes >/dev/null
[ "$(line_of "tag sha256:original archon-mission-control:local")" -lt "$(line_of "amc restore --stdin")" ] &&
  [ "$(id_of archon-mission-control:local)" = sha256:original ] && [ "$(running_id)" = sha256:original ]
check $? "rollback moves a retagged previous tag back to the recorded image before the restore"

script update --version 0.2.1 >/dev/null
docker tag sha256:next archon-mission-control:local
grep -v -x sha256:original "$STUB_STATE/images" >"$STUB_STATE/images.new" && mv "$STUB_STATE/images.new" "$STUB_STATE/images"
env_before=$(cksum <"$B/.env")
reset_log
! err=$(script rollback --yes 2>&1 >/dev/null)
check $? "rollback refuses a recorded image that no longer exists"
! mutating && [ "$(cksum <"$B/.env")" = "$env_before" ] && [ -f "$B/.amc-state/previous-image-id" ] &&
  printf "%s" "$err" | grep -q "image sha256:original, which local ran, no longer exists; nothing was changed"
check $? "a rollback to a vanished image stops before the restore and keeps the record"

reset_log
! STUB_LOAD_TAG=archon-mission-control:0.2.1 script update --version 0.3.0 --confirm --image-archive "$R/other.tar" --no-verify 2>/dev/null >/dev/null
check $? "an update whose new image replaces the current tag fails"
[ "$(id_of archon-mission-control:0.2.1)" = sha256:next ] && grep -q "^AMC_VERSION=0.2.1$" "$B/.env" && ! logged "amc backup" && ! logged "up -d"
check $? "the replaced current tag names its image again and nothing else changes"

docker tag sha256:later archon-mission-control:0.3.0
! STUB_UP_FAIL=1 script update --version 0.3.0 >/dev/null 2>&1
reset_log
! err=$(script update --version 0.3.0 --build 2>&1 >/dev/null)
check $? "re-running a failed update with --build is refused"
printf "%s" "$err" | grep -q "to start 0.3.0 again, run this without --build" && ! mutating &&
  [ "$(id_of archon-mission-control:0.3.0)" = sha256:later ]
check $? "the refusal names the re-run without --build and changes nothing"
script update --version 0.3.0 >/dev/null && [ -f "$B/.amc-state/previous-image-id" ]
check $? "re-running the update without --build succeeds and keeps the record"

reset_log
! err=$(STUB_UP_IMAGE=sha256:later script rollback --yes 2>&1 >/dev/null)
check $? "a rollback whose container starts another image fails"
printf "%s" "$err" | grep -q "the container runs image sha256:later, not sha256:next of 0.2.1" &&
  [ -f "$B/.amc-state/previous-image-id" ]
check $? "that rollback names both images and keeps the record"
script rollback --yes >/dev/null && [ "$(running_id)" = sha256:next ]
check $? "the rollback retried runs the recorded image"

script update --version 0.3.0 >/dev/null
printf 'tag=sha256:next\n' >"$B/.amc-state/previous-image-id"
docker tag sha256:later archon-mission-control:0.2.1
script rollback --yes >/dev/null
[ "$(id_of archon-mission-control:0.2.1)" = sha256:next ] && [ "$(running_id)" = sha256:next ]
check $? "a record with only a tag= line, as the recovery instructions write it, rolls back to that image"

docker tag sha256:later archon-mission-control:0.2.1
out=$(script update --version 0.3.0)
grep -q -x "tag=sha256:later" "$B/.amc-state/previous-image-id" &&
  grep -q -x "container=sha256:next" "$B/.amc-state/previous-image-id" &&
  printf "%s" "$out" | grep -q "a rollback returns to sha256:next"
check $? "an update whose current tag moved off the running image records both IDs"
script rollback --yes >/dev/null
[ "$(running_id)" = sha256:next ] && [ "$(id_of archon-mission-control:0.2.1)" = sha256:next ]
check $? "that rollback runs the image the container ran, not the one the tag named"

if [ "$failures" -gt 0 ]; then
  printf '%s deploy script check(s) failed\n' "$failures"
  exit 1
fi
printf 'all deploy script checks passed (%s)\n' "$SH"
