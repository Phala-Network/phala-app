#!/usr/bin/env bash
# Beside Postgres on each machine. On the main one it has the base backups made, as at Phala
# Pay, and records every minute how far the archive has come. On all of them it raises the alarm.
#
# Every minute it tells HEARTBEAT_URL that all is well. What is not well for three minutes is
# said there too, and a machine that says nothing is an alarm by itself: whoever gets the calls
# has to miss them after 5 minutes.
set -Eeuo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
[[ ${HEARTBEAT_URL:?} =~ ^https?://[^[:space:]]+$ ]] || fail "HEARTBEAT_URL is no address: nobody would learn of a fault"
storage
export WALG_S3_PREFIX=$ARCHIVE PGDATABASE=postgres
mkdir -p /tmp/walg
date +%s >/tmp/recorded
trap 'kill $(jobs -p) 2>/dev/null; exit' TERM INT
ask() { timeout 20 psql -XAtq --set ON_ERROR_STOP=1 -c "$1" 2>/dev/null; }

# A point to go back to. It is recorded in the store only once everything up to it is there:
# Postgres archives one file after the other.
record() {
    local at point
    at=$(date +%s)
    point=$(ask "select pg_walfile_name(pg_create_restore_point('minute-$at'))") && ask 'select pg_switch_wal()' >/dev/null || return 1
    for _ in $(seq 40); do
        if [ "$(ask "select left(last_archived_wal, 24) >= '$point' from pg_stat_archiver")" = t ]; then
            jq -n --arg system "$(system "$db")" --argjson at "$at" --arg file "$point" '{system: $system, at: $at, file: $file}' >"/tmp/minute-$at"
            store "$ARCHIVE" st put "/tmp/minute-$at" "progress/minute-$at" >/dev/null && echo "$at" >/tmp/recorded
            rm -f "/tmp/minute-$at"
            return
        fi
        sleep 1
    done
}

# One line for each thing that is wrong.
problems() {
    local now used standby follow
    now=$(date +%s)
    used=$(df --output=pcent /data | tail -1 | tr -dc 0-9)
    [ "$used" -lt 70 ] || echo "the disk is $used% full"
    base64 -d <<<"${CERTIFICATE:?}" | openssl x509 -noout -checkend 2592000 >/dev/null || echo "the certificate runs out within 30 days"
    standby=$(ask 'select pg_is_in_recovery()') || { echo "Postgres does not answer"; return; }
    if [ "$standby" = t ]; then
        [ "$(ask "select count(*) from pg_stat_wal_receiver where status = 'streaming'")" = 1 ] || echo "this standby does not follow"
        return
    fi
    follow=$(ask "select count(*) from pg_stat_replication where application_name in ('a', 'b', 'c') and state = 'streaming' and pg_wal_lsn_diff(pg_current_wal_lsn(), flush_lsn) < 67108864")
    [ "${follow:-0}" -ge 2 ] || echo "${follow:-0} of 2 standbys are up to date"
    ask "select pg_logical_emit_message(true, 'watch', '')" >/dev/null || echo "a save is not answered"
    [ $((now - $(cat /tmp/recorded))) -lt "${ARCHIVE_LATE:-300}" ] || echo "the archive is $(((now - $(cat /tmp/recorded)) / 60)) minutes behind"
    [ $((now - $(cat /tmp/walg/last-base-backup-unix-seconds 2>/dev/null || echo 0))) -lt 93600 ] || echo "no base backup on this timeline for 26 hours, or none at all"
}

bad=0
while true; do
    if [ "$(ask 'select pg_is_in_recovery()')" = f ]; then
        # Once a day, and at once where this timeline has none.
        kill -0 "${backups:-}" 2>/dev/null || { walg-cron backup-push "0 9 * * *" & backups=$!; }
        kill -0 "${recording:-}" 2>/dev/null || { record & recording=$!; }
    fi
    wrong=$(problems)
    if [ -z "$wrong" ]; then
        bad=0
        curl -sS --fail --max-time 20 -o /dev/null "$HEARTBEAT_URL" || true
    else
        bad=$((bad + 1))
        echo "$wrong" >&2
        [ "$bad" -lt 3 ] || curl -sS --fail --max-time 20 -o /dev/null --data "${MACHINE:?}: $wrong" "$HEARTBEAT_URL/fail" || true
    fi
    sleep "${WATCH_EVERY:-60}" &
    wait $!
done
