#!/usr/bin/env bash
# Beside Postgres on each machine. On the main one it has the base backups made, as at Phala
# Pay, and records every minute how far the archive has come. On all of them it raises the alarm.
#
# Every minute it tells HEARTBEAT_URL that all is well. What is not well for three minutes is
# said there too, and a machine that says nothing is an alarm by itself: whoever gets the calls
# has to miss them after 5 minutes.
#
# The main one tells POOL_HEARTBEAT_URL the same of the computers for agents, to be missed after 15
# minutes. It is another address, so that a computer that is stuck there for hours does not hide that
# a standby is lost.
set -Eeuo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
for address in "${HEARTBEAT_URL:?}" "${POOL_HEARTBEAT_URL:?}"; do [[ $address =~ ^https?://[^[:space:]]+$ ]] || fail "HEARTBEAT_URL or POOL_HEARTBEAT_URL is no address: nobody would learn of a fault"; done
[ "$HEARTBEAT_URL" != "$POOL_HEARTBEAT_URL" ] || fail "HEARTBEAT_URL and POOL_HEARTBEAT_URL are the same: one fault would hide another"
storage
export WALG_S3_PREFIX=$ARCHIVE PGDATABASE=postgres
mkdir -p /tmp/walg
date +%s >/tmp/recorded
trap 'kill $(jobs -p) 2>/dev/null; exit' TERM INT
# ask <query> [options of psql…]
ask() { timeout 20 psql -XAtq --set ON_ERROR_STOP=1 "${@:2}" -c "$1" 2>/dev/null; }

# A point to go back to. It is recorded in the store only once everything up to it is there, and
# a base backup of this timeline that had ended before it. Without one there is nothing that it
# could be reached from, and the points from before are the newest.
record() {
    local at point
    at=$(date +%s)
    point=$(ask "select pg_walfile_name(pg_create_restore_point('minute-$at'))") && [[ $point =~ ^[0-9A-F]{24}$ ]] && ask 'select pg_switch_wal()' >/dev/null || return 1
    for _ in $(seq 40); do
        # Postgres archives one file after the other, and marks those that wait.
        if [ "$(ask "select left(last_archived_wal, 24) >= '$point' and not exists (select from pg_ls_archive_statusdir() where name ~ '[.]ready$' and left(name, 24) <= '$point') from pg_stat_archiver")" = t ]; then
            base_before "$ARCHIVE" "$at" $((16#${point:0:8})) >/dev/null 2>&1 || return 1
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
    follow=$(ask "select count(*) from pg_stat_replication where application_name in ('a', 'b', 'c') and state = 'streaming' and pg_wal_lsn_diff(pg_current_wal_lsn(), flush_lsn) < 67108864") || { echo "Postgres does not answer"; return; }
    [ "$follow" -ge 2 ] || echo "$follow of 2 standbys are up to date"
    [ "$(ask "select count(*) from pg_stat_activity where wait_event = 'SyncRep' and state_change < now() - interval '20 s'")" = 0 ] || echo "a save is not answered"
    [ $((now - $(cat /tmp/recorded))) -lt "${ARCHIVE_LATE:-300}" ] || echo "the archive is $(((now - $(cat /tmp/recorded)) / 60)) minutes behind"
    [ $((now - $(cat /tmp/walg/last-base-backup-unix-seconds 2>/dev/null || echo 0))) -lt 93600 ] || echo "no base backup on this timeline for 26 hours, or none at all"
}
# The same for the computers for agents. Until the service has made their tables nothing is.
computers() {
    [ "$(ask "select to_regclass('pool_machines') is null" -d chat)" = t ] || ask "$(cat "$here/pool-alarms.sql")" -d chat || echo "the notes on the computers cannot be read"
}
# tell <address> <what is wrong, or nothing>
declare -A bad
tell() {
    if [ -z "$2" ]; then
        bad[$1]=0
        curl -sS --fail --max-time 20 -o /dev/null "$1" || true
    else
        bad[$1]=$((${bad[$1]:-0} + 1))
        echo "$2" >&2
        [ "${bad[$1]}" -lt 3 ] || curl -sS --fail --max-time 20 -o /dev/null --data "${MACHINE:?}: $2" "$1/fail" || true
    fi
}

while true; do
    standby=$(ask 'select pg_is_in_recovery()') || standby=
    if [ "$standby" = f ]; then
        # Once a day, and at once where this timeline has none. Which one it is, it reads from the
        # last checkpoint, which just after a promotion is still of the one before.
        kill -0 "${backups:-}" 2>/dev/null || ! ask checkpoint >/dev/null || { walg-cron backup-push "0 9 * * *" & backups=$!; }
        kill -0 "${recording:-}" 2>/dev/null || { record & recording=$!; }
    fi
    wrong=$(problems)
    tell "$HEARTBEAT_URL" "$wrong"
    [ "$standby" != f ] || { wrong=$(computers); tell "$POOL_HEARTBEAT_URL" "$wrong"; }
    sleep "${WATCH_EVERY:-60}" &
    wait $!
done
