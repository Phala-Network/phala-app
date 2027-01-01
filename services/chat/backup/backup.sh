#!/usr/bin/env bash
# Puts an encrypted copy of the whole database where no account of the database's
# supplier reaches it:
#
#   backup.sh                one copy, now
#   backup.sh --every-hour   one after another, for good
#
# From the environment:
#   DATABASE_URL      as a role that may only read
#   COPIES            where they go, as rclone names it: <remote>:<bucket>/<folder>.
#                     The remote is described by RCLONE_CONFIG_<REMOTE>_…
#   RECIPIENTS        the public keys (age) of those who may read a copy, one on each line.
#                     Their private keys are never here: this machine cannot read what it wrote.
#   HEARTBEAT_URL     asked after each copy that arrived. Whoever runs it raises the alarm
#                     when that stays away. Without it nobody learns of a failure.
set -euo pipefail
: "${DATABASE_URL:?}" "${COPIES:?}" "${RECIPIENTS:?}"

copy() (
    # A directory of its own, gone at the end, however that comes.
    scratch=$(mktemp -d)
    trap 'rm -rf "$scratch"' EXIT
    cd "$scratch"
    name=$(date -u +%Y-%m-%dT%H-%M-%SZ).dump.age
    printf '%s\n' "$RECIPIENTS" >recipients
    # First the whole file, then the upload: half a dump must never look like a copy. A dump
    # writes bytes as hex digits; compressing takes that half away again.
    pg_dump --dbname "$DATABASE_URL" --format custom --compress zstd:1 --no-owner --no-privileges |
        age --encrypt --recipients-file recipients --output "$name"
    rclone copyto --s3-no-check-bucket --immutable "$name" "$COPIES/$name"
    # Read back from there, not from what the upload said.
    [ "$(rclone cat "$COPIES/$name" | sha256sum)" = "$(sha256sum <"$name")" ] ||
        { echo "$name did not arrive whole" >&2; exit 1; }
    echo "$name $(stat -c %s "$name") bytes"
    if [ -n "${HEARTBEAT_URL:-}" ]; then
        # The copy is there, whatever becomes of this.
        curl --silent --show-error --fail --max-time 20 --output /dev/null "$HEARTBEAT_URL" || true
    fi
)

case ${1:-} in
'') copy ;;
--every-hour)
    # A sleep in the background, as Bash answers nobody while it waits for another program.
    trap exit TERM INT
    while true; do
        # On its own, as `set -e` counts for nothing in a condition.
        "$0" && wait=$((3600 - $(date +%s) % 3600)) || { echo "no copy was made, again in 5 minutes" >&2; wait=300; }
        sleep "$wait" &
        wait $!
    done
    ;;
*) echo "usage: backup.sh [--every-hour]" >&2; exit 2 ;;
esac
