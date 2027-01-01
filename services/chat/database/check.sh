#!/usr/bin/env bash
# On a machine of its own, with nothing but the archive and its key: restores the newest point
# that the main machine has recorded, and looks whether chats could be served from it. A copy
# counts only after that. It belongs to one database, as SYSTEM and ARCHIVE say.
#
#   check.sh        every 4 hours. Tells HEARTBEAT_URL, which has to raise the alarm after 9
#   check.sh once   now, with the result as the exit code
set -Eeuo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
storage
if [ "${1:-}" != once ]; then
    [[ ${HEARTBEAT_URL:?} =~ ^https?://[^[:space:]]+$ ]] || fail "HEARTBEAT_URL is no address: nobody would learn of a fault"
    trap 'kill $(jobs -p) 2>/dev/null; exit' TERM INT
    while true; do
        # Whatever hangs in it: after 4 hours it has failed.
        said=$(timeout --kill-after 60 14400 "$0" once 2>&1) && kind='' || kind=/fail
        echo "$said"
        curl -sS --fail --max-time 20 -o /dev/null --data "the archive: $said" "$HEARTBEAT_URL$kind" || true
        sleep 14400 &
        wait $!
    done
fi
db=/data/check
stop() { "$bin/pg_ctl" --pgdata $db -m immediate stop >/dev/null 2>&1 || true; rm -rf $db; }
trap stop EXIT
stop
began=$(date +%s)
newest=$(store "$ARCHIVE" st ls progress | grep -oE 'minute-[0-9]+' | sort -V | tail -1)
[ -n "$newest" ] || fail "the main machine has recorded nothing"
age=$((began - ${newest#minute-}))
[ "$age" -lt 900 ] && [ "$age" -gt -120 ] || fail "the newest record of the main machine is $age s old"
recover $db "$ARCHIVE" "$newest"
[ "$(system $db)" = "${SYSTEM:?}" ] || fail "this is the archive of $(system $db), not of $SYSTEM"
tables=$(sql -d chat -c "select count(*) from unnest(array['vaults', 'people', 'key_wraps', 'chats', 'records', 'blobs', 'runs', 'share_ids', 'shares', '_sqlx_migrations']) name where to_regclass(name) is not null")
[ "$tables" = 10 ] || fail "only $tables of 10 tables are there"
# Every row, page and index.
pg_dump --dbname chat --format custom --compress none >/dev/null
pg_amcheck --database chat --install-missing >/tmp/amcheck.log 2>&1 || { tail -5 /tmp/amcheck.log >&2; fail "it is damaged"; }
# What a rule of the store has to delete after 13 days, in the archives of all databases.
old=$(store "${ARCHIVE%/*}" st ls --recursive | awk -v before="$(date -u -d '-15 days' +%Y-%m-%d)" 'match($0, /20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]/) && substr($0, RSTART, 10) < before' | head -1)
[ -z "$old" ] || fail "the store holds something older than 15 days: $old"
echo "$newest is restored and read: $(sql -d chat -c "select (select count(*) from vaults) || ' vaults, ' || (select count(*) from chats) || ' chats, ' || (select count(*) from records) || ' messages'"), $(($(date +%s) - began)) s"
