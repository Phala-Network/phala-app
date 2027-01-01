#!/usr/bin/env bash
# Beside Postgres on each machine: makes the base backups, and raises the alarm.
#
# Every minute it tells HEARTBEAT_URL that all is well. What is not well for three minutes is
# said there too, and a machine that says nothing is an alarm by itself: whoever gets the calls
# has to be set up to miss them after 5 minutes. Without that address it does not start.
set -euo pipefail
here=$(dirname "$(readlink -f "$0")")
. "$here/lib.sh"
[[ ${HEARTBEAT_URL:?} =~ ^https?://[^[:space:]]+$ ]] || fail "HEARTBEAT_URL is no address: nobody would learn of a fault"
storage
archive_of "${GENERATION:?}"
data=/data/chat-$GENERATION
mkdir -p /tmp/keys /tmp/watch
base64 -d <<<"${CA:?}" >/tmp/keys/ca.crt
base64 -d <<<"${CERTIFICATE:?}" >/tmp/keys/node.crt
every=${WATCH_EVERY:-60}
trap 'kill $(jobs -p) 2>/dev/null || true; exit' TERM INT

sql() { timeout 20 psql --no-psqlrc -XAtq --set ON_ERROR_STOP=1 --username postgres "$@" 2>/dev/null; }

# The machine that leads makes one every 6 hours, and at once where the archive has none yet.
back_up() {
    local newest
    newest=$(wal-g backup-list --detail --json 2>/dev/null | jq -r 'map(.finish_time | sub("[.][0-9]+"; "") | fromdateiso8601) | max // 0') || newest=0
    [ "${newest:-0}" -lt $(($(date +%s) - 21600)) ] || { echo "$newest" >/tmp/watch/base; return 0; }
    walg-cron run base backup-push "$data" >/tmp/watch/base.log 2>&1 || { tail -3 /tmp/watch/base.log >&2; return 1; }
    date +%s >/tmp/watch/base
    echo "a base backup was made"
}

# One line for each thing that is wrong.
problems() {
    local now used oldest role follow
    now=$(date +%s)
    used=$(df --output=pcent /data | tail -1 | tr -dc 0-9)
    [ "$used" -lt "${DISK_LIMIT:-70}" ] || echo "the disk is $used% full"
    for name in ca node; do
        openssl x509 -in /tmp/keys/$name.crt -noout -checkend 2592000 >/dev/null || echo "the certificate $name.crt runs out within 30 days"
    done
    role=$(sql -c 'select pg_is_in_recovery()') || { echo "Postgres does not answer"; return; }
    oldest=$(find "$data/pg_wal/archive_status" -name '*.ready' -printf '%T@\n' 2>/dev/null | sort -n | head -1)
    [ -z "$oldest" ] || [ $((now - ${oldest%%.*})) -lt 300 ] || echo "the archive is $(((now - ${oldest%%.*}) / 60)) minutes late"
    if [ "$role" = f ]; then
        [ "$(sql -c 'show synchronous_standby_names')" != "" ] || echo "a save does not wait for a second machine"
        follow=$(sql -c "select count(*) from pg_stat_replication where state = 'streaming' and pg_wal_lsn_diff(pg_current_wal_lsn(), flush_lsn) < 67108864")
        [ "${follow:-0}" -ge 2 ] || echo "${follow:-0} of 2 other machines are up to date"
        sql --dbname watch -c 'update beat set at = now()' || echo "a save is not answered"
        [ -f /tmp/watch/base ] && [ $((now - $(cat /tmp/watch/base))) -lt 28800 ] || echo "the last base backup is older than 8 hours, or there is none"
    else
        rm -f /tmp/watch/base
        [ "$(sql -c "select count(*) from pg_stat_wal_receiver where status = 'streaming'")" = 1 ] || echo "this machine does not follow the one that leads"
    fi
}

backup=
bad=0
while true; do
    if [ "$(sql -c 'select pg_is_in_recovery()')" = f ] && ! kill -0 "$backup" 2>/dev/null; then
        back_up &
        backup=$!
    fi
    wrong=$(problems)
    if [ -z "$wrong" ]; then
        bad=0
        curl --silent --show-error --fail --max-time 20 --output /dev/null "$HEARTBEAT_URL" || true
    else
        bad=$((bad + 1))
        echo "$wrong" >&2
        if [ "$bad" -ge 3 ]; then
            curl --silent --show-error --fail --max-time 20 --output /dev/null --data "${MACHINE:?}: $wrong" "$HEARTBEAT_URL/fail" || true
        fi
    fi
    sleep "$every" &
    wait $!
done
