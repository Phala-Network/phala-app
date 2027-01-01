# shellcheck shell=bash
# Shared by node.sh, watch.sh and check.sh.
# ARCHIVE is the archive of this one database: s3://<bucket>/<folder>/<name>.

fail() { echo "$*" >&2; exit 1; }
trap 'echo "$0: line $LINENO failed" >&2' ERR
here=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
db=/data/postgres
bin=/usr/lib/postgresql/18/bin
export PGHOST=/run/postgresql PGUSER=postgres PGDATA=$db
export WALG_LIBSODIUM_KEY_TRANSFORM=hex WALG_BIN=wal-g WALG_OBSERVABILITY_DIR=/tmp/walg AWS_REGION=auto
export WALG_PREVENT_WAL_OVERWRITE=true WALG_WAL_TIMEOUT_SECONDS=30 WALG_RETENTION_FULL=8

storage() {
    : "${AWS_ENDPOINT:?}" "${AWS_ACCESS_KEY_ID:?}" "${AWS_SECRET_ACCESS_KEY:?}"
    [[ ${WALG_LIBSODIUM_KEY:?} =~ ^[0-9a-f]{64}$ ]] || fail "the key of the archive is 64 hex digits"
    [[ ${ARCHIVE:?} =~ ^s3://[a-z0-9.-]+/[a-z0-9-]+/[a-z0-9-]+$ ]] || fail "ARCHIVE is s3://<bucket>/<folder>/<name>"
}
# store <archive> <command of wal-g…>: answers in time, or not at all.
store() { WALG_S3_PREFIX=$1 timeout --kill-after 5 "${STORE_TIME:-120}" wal-g "${@:2}" 2>/tmp/store.log || { tail -2 /tmp/store.log >&2; return 1; }; }
sql() { psql -XAtq --set ON_ERROR_STOP=1 "$@"; }
system() { "$bin/pg_controldata" "$1" | sed -n 's/^Database system identifier: *//p'; }

# base_before <archive> <seconds> [timeline]: the newest base backup that had ended by then.
base_before() {
    local list
    list=$(store "$1" backup-list --detail --json) || return 1
    jq -er --argjson by "$2" --arg on "${3:+base_$(printf %08X "${3:-0}")}" 'map(.finish = (.finish_time | sub("[.][0-9]+"; "") | fromdateiso8601) | select(.finish < $by and (.backup_name | startswith($on))))
        | if length == 0 then error("no base backup had ended by then") else max_by(.finish).backup_name end' <<<"$list"
}
# of_the_service: the service has made this database, all of it and to the end. Every migration that
# was applied is made once more beside it, and what comes of that has to be there. So the image
# has to know them all: it is the one that was released with the service. A later one knows
# them too, but after-restore.sql may name what only a later migration makes.
of_the_service() {
    local applied version good sum file expected found missing
    [ "$(sql -d chat -c "select to_regclass('_sqlx_migrations') is not null")" = t ] || fail "the service has never made its tables here"
    applied=$(sql -d chat -F ' ' -c "select version, success, encode(checksum, 'hex') from _sqlx_migrations order by version") && [ -n "$applied" ] || fail "the version of the tables cannot be read"
    sql -d postgres -c 'drop database if exists made_anew' -c 'create database made_anew' 2>/dev/null
    while read -r version good sum; do
        [ "$good" = t ] || fail "migration $version was not finished"
        file=$(find "$here/migrations" -name "$(printf %04d "$version")_*.sql")
        [ -n "$file" ] || fail "this image does not know migration $version: take the one that was released with the service"
        [ "$(sha384sum <"$file" | cut -d' ' -f1)" = "$sum" ] || fail "migration $version was another one"
        sql -d made_anew -f "$file" >/dev/null
    done <<<"$applied"
    expected=$(sql -d made_anew -f "$here/made-of.sql") && found=$(sql -d chat -f "$here/made-of.sql") || fail "the tables cannot be read"
    [ -n "$expected" ] || fail "the tables cannot be read"
    missing=$(LC_ALL=C comm -23 <(echo "$expected") <(echo "$found"))
    [ -z "$missing" ] || fail "this is missing: $(head -3 <<<"$missing")"
    sql -d postgres -c 'drop database made_anew'
}

# recover <to> <from archive> <target>: the state at that target, and nothing else. The target is a
# point that the main machine has recorded, `minute-<seconds>`, or a time like 2027-01-31T18:00:00Z.
# Postgres refuses to start if it does not get that far, as when a file is missing on the way.
recover() {
    local to=$1 from=$2 target=$3 by goal base
    case $target in
    minute-*) by=${target#minute-} goal="recovery_target_name=$target" ;;
    20*Z) by=$(date -d "$target" +%s) goal="recovery_target_time=${target%Z}+00" ;;
    *) fail "the target is minute-<seconds>, or a time like 2027-01-31T18:00:00Z" ;;
    esac
    base=$(base_before "$from" "$by")
    STORE_TIME=${STORE_TIME:-7200} store "$from" backup-fetch "$to" "$base"
    [ "$(system "$to")" = "${SYSTEM:?}" ] || fail "this is the archive of $(system "$to"), not of $SYSTEM"
    chmod 700 "$to"
    touch "$to/recovery.signal"
    printf 'local all all trust\n' >/tmp/local.hba
    # It reaches nobody, and nobody reaches it.
    WALG_S3_PREFIX=$from "$bin/pg_ctl" --pgdata "$to" --wait --timeout 14400 --log /tmp/recover.log start --options "\
        -c listen_addresses='' -c hba_file=/tmp/local.hba -c ssl=off -c archive_mode=off -c synchronous_standby_names='' -c max_connections=200 \
        -c restore_command='walg-restore-command %f %p' -c $goal -c recovery_target_action=promote" >/dev/null ||
        { grep -E "FATAL|ERROR|LOG:  (last|recovery)" /tmp/recover.log | tail -4 >&2; fail "$target is not reached"; }
    until [ "$(sql -d postgres -c 'select pg_is_in_recovery()')" = f ]; do sleep 1; "$bin/pg_ctl" --pgdata "$to" status >/dev/null || { tail -4 /tmp/recover.log >&2; fail "$target is not reached"; }; done
}
