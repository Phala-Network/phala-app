#!/usr/bin/env bash
# On a machine of its own, with nothing but the archive and its key: restores the newest state
# and looks whether it is one that chats could be served from. A copy counts only after that.
#
#   check.sh          every 4 hours. Tells HEARTBEAT_URL, which has to raise the alarm after 9
#   check.sh once     now, with the result as the exit code
#   check.sh keep     now, and leaves the database running on /tmp, for whoever wants to look
set -euo pipefail
here=$(dirname "$(readlink -f "$0")")
. "$here/lib.sh"
storage
mode=${1:-}
[ -n "$mode" ] || [[ ${HEARTBEAT_URL:?} =~ ^https?://[^[:space:]]+$ ]] || fail "HEARTBEAT_URL is no address: nobody would learn of a fault"
bin=/usr/lib/postgresql/18/bin
dir=/data/check
sql() { psql --no-psqlrc -XAtq --set ON_ERROR_STOP=1 --host /tmp --username postgres "$@"; }

stop() { [ ! -f $dir/postmaster.pid ] || $bin/pg_ctl -D $dir -m immediate stop >/dev/null 2>&1 || true; rm -rf $dir; }

restore() {
    local began generation beat tables version
    began=$(date +%s)
    stop
    # The newest generation there is: after a restore that is the new one, without anybody
    # having to think of it here.
    generation=$(WALG_S3_PREFIX="${ARCHIVE:?}" timeout --kill-after 5 120 wal-g st ls 2>/dev/null | grep -oE 'chat-[0-9]+/' | tr -dc '0-9\n' | sort -n | tail -1)
    [ -n "$generation" ] || fail "there is no archive"
    archive_of "$generation"
    [ "$(bases | jq -r 'map(.finish_time | sub("[.][0-9]+"; "") | fromdateiso8601) | min')" -gt $((began - 777600)) ] ||
        fail "the archive holds something older than 9 days: its rule does not delete"
    fetch_base $dir "$(base_by latest)" 2>/tmp/fetch.log || { tail -3 /tmp/fetch.log >&2; fail "the base backup cannot be read"; }
    chmod 700 $dir
    touch $dir/recovery.signal
    cat >/tmp/check.conf <<END
listen_addresses = ''
unix_socket_directories = '/tmp'
hba_file = '/tmp/check.hba'
archive_mode = off
hot_standby = on
restore_command = '$here/check.sh fetch $generation %f %p'
recovery_target_timeline = latest
max_connections = 200
max_wal_senders = 10
max_replication_slots = 10
fsync = off
END
    echo 'local all all trust' >/tmp/check.hba
    $bin/pg_ctl -D $dir -w -t 7200 -l /tmp/check.log -o "-c config_file=/tmp/check.conf" start >/dev/null || { tail -5 /tmp/check.log >&2; fail "it does not start"; }
    until [ "$(sql -c 'select pg_is_in_recovery()')" = f ]; do
        [ $(($(date +%s) - began)) -lt 10800 ] || fail "it is not through after 3 hours"
        sleep 1
    done
    beat=$(sql --dbname watch -c "select generation || ' ' || extract(epoch from at)::bigint from beat")
    [ "${beat% *}" = "$generation" ] || fail "the archive of generation $generation holds generation ${beat% *}"
    age=$((began - ${beat#* }))
    # 15 minutes, or less where a test asks for it. Never more.
    [ "$age" -lt $((${MAX_AGE:-900} < 900 ? ${MAX_AGE:-900} : 900)) ] || fail "its newest state is $((age / 60)) minutes old"
    tables=$(sql --dbname chat -c "select count(*) from unnest(array['vaults', 'people', 'key_wraps', 'chats', 'records', 'blobs', 'runs', 'share_ids', 'shares', '_sqlx_migrations']) name where to_regclass(name) is not null")
    [ "$tables" = 10 ] || fail "only $tables of 10 tables are there"
    version=$(sql --dbname chat -c 'select max(version) from _sqlx_migrations where success')
    # In a generation the tables only ever go forward.
    [ "$version" -ge "$(cat "/data/version-$generation" 2>/dev/null || echo 1)" ] || fail "its tables are of version $version, an older one"
    # Reads every row, and looks at every page and index.
    pg_dump --host /tmp --username postgres --dbname chat --format custom --compress none >/dev/null || fail "not every row can be read"
    pg_amcheck --host /tmp --username postgres --database chat --install-missing >/tmp/amcheck.log 2>&1 || { tail -5 /tmp/amcheck.log >&2; fail "it is damaged"; }
    echo "$version" >"/data/version-$generation"
    echo "generation $generation, tables $version, $((age > 0 ? age : 0)) s old, $(sql --dbname chat -c "select (select count(*) from vaults) || ' vaults, ' || (select count(*) from chats) || ' chats, ' || (select count(*) from records) || ' messages'"), restored and read in $(($(date +%s) - began)) s"
}

case $mode in
fetch) archive_of "$2"; exec walg-restore-command "$3" "$4" ;;
once) trap stop EXIT; restore ;;
keep) restore ;;
'')
    trap 'kill $(jobs -p) 2>/dev/null || true; stop; exit' TERM INT
    while true; do
        # Whatever hangs in it: after 4 hours it has failed.
        if said=$(timeout --kill-after 60 14400 "$0" once 2>&1); then
            echo "$said"
            curl --silent --show-error --fail --max-time 20 --output /dev/null --data "$said" "$HEARTBEAT_URL" || true
        else
            echo "$said" >&2
            curl --silent --show-error --fail --max-time 20 --output /dev/null --data "the archive: $said" "$HEARTBEAT_URL/fail" || true
        fi
        sleep "${CHECK_EVERY:-14400}" &
        wait $!
    done
    ;;
*) fail "check.sh [once | keep]" ;;
esac
