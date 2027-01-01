# shellcheck shell=bash
# Shared by node.sh, watch.sh and check.sh.

fail() { echo "$*" >&2; exit 1; }

# The address of a port of a machine from outside. The platform's gateway passes TLS on to it
# unopened (`s`), and finds the machine by the name that the client asks for in TLS.
address() {
    local machine
    machine=$(jq -er --arg name "$1" '.[$name]' <<<"${MACHINES:?}")
    echo "${machine%%.*}-$2s.${machine#*.}"
}

# Each generation of the database has an archive of its own, so that a restored one never
# writes over what it was made from.
archive_of() {
    [[ $1 =~ ^[1-9][0-9]*$ ]] || fail "a generation is a number from 1, not \"$1\""
    export WALG_S3_PREFIX="${ARCHIVE:?}/chat-$1"
}

storage() {
    : "${AWS_ENDPOINT:?}" "${AWS_ACCESS_KEY_ID:?}" "${AWS_SECRET_ACCESS_KEY:?}"
    [[ ${WALG_LIBSODIUM_KEY:?} =~ ^[0-9a-f]{64}$ ]] || fail "the key of the archive is 64 hex digits"
    export WALG_LIBSODIUM_KEY_TRANSFORM=hex AWS_REGION="${AWS_REGION:-auto}" WALG_BIN=wal-g
    # The three machines archive the same segments. Who comes later compares, and never writes over one.
    export WALG_PREVENT_WAL_OVERWRITE=true WALG_WAL_TIMEOUT_SECONDS=30 WALG_OBSERVABILITY_DIR=/tmp/wal-g
}

# What the archive has. It answers within two minutes, or not at all.
bases() { timeout --kill-after 5 120 wal-g backup-list --detail --json; }

# fetch_base <to> <its name>. WAL-G would try for ever where the key is wrong.
fetch_base() {
    WALG_RESTORE_TIMEOUT_SECONDS=${FETCH_TIME:-7200} WALG_RESTORE_ATTEMPTS=1 walg-cron run restore backup-fetch "$1" "$2"
}

# The newest base backup that had ended by then: an ISO time, or `latest`.
base_by() {
    bases | jq -er --arg by "$1" '
        def seconds: sub("[.][0-9]+"; "") | fromdateiso8601;
        map(select($by == "latest" or (.finish_time | seconds) <= ($by | seconds)))
        | if length == 0 then error("no base backup had ended by then") else max_by(.finish_time | seconds).backup_name end'
}
