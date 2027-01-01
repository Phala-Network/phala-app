#!/usr/bin/env bash
# One machine of the database: README.md. What it does is said each time, in DO:
#
#   node.sh run       starts the database that is on the disk: SYSTEM, and no other
#   node.sh first     makes the very first one. Only where there is no archive at all
#   node.sh copy      makes this machine a standby of PRIMARY
#   node.sh restore   makes a new one from the archive FROM as it was at TARGET
#
# The last three need an empty disk, and then wait to be told to `run`. Nothing makes a
# database by itself.
#
# From the environment, beside what lib.sh reads:
#   MACHINE             its name: a, b or c
#   SYSTEM              Postgres' system identifier of the database, which `first` prints. For restore
#                       that of the archive FROM, from database.json and not from the archive
#   CA, CERTIFICATE, KEY   in base64, from certificates.sh
#   CHAT_PASSWORD, POOL_PASSWORD, OPERATOR_PASSWORD   for first and restore
#   REPLICATION_PASSWORD               always
#   PRIMARY             for copy: <app id>.<gateway's domain> of the main machine
set -Eeuo pipefail
. "$(dirname "$(readlink -f "$0")")/lib.sh"
umask 077
storage
mkdir -p /tmp/keys
for file in CA:ca.crt CERTIFICATE:node.crt KEY:node.key; do
    from=${file%:*}
    base64 -d <<<"${!from:?}" >"/tmp/keys/${file#*:}"
done
# Not in the settings of Postgres, which it writes into its log when they change.
echo "*:*:*:replicator:$(sed 's/[\\:]/\\&/g' <<<"${REPLICATION_PASSWORD:?}")" >/tmp/keys/passfile

empty_disk() { [ ! -e "$db" ] || fail "there is a database on this disk: system $(system "$db")"; }
# nothing_in <folder of the store>. An answer that does not come is no empty folder.
nothing_in() { local there; there=$(store "$1" st ls) || fail "$1 cannot be read"; [[ $there =~ ^type[^$'\n']*$ ]] || fail "there is something in $1"; }
passwords() {
    sql -d postgres --set chat="${CHAT_PASSWORD:?}" --set pool="${POOL_PASSWORD:?}" --set replication="${REPLICATION_PASSWORD:?}" --set operator="${OPERATOR_PASSWORD:?}" <<'END'
set synchronous_commit = local;
set password_encryption = 'scram-sha-256';
alter role chat password :'chat';
alter role computer_pool password :'pool';
alter role replicator password :'replication';
alter role operator password :'operator';
END
}
done_with() {
    echo "done: system $(system "$db"), timeline $("$bin/pg_controldata" "$db" | sed -n "s/^Latest checkpoint's TimeLineID: *//p"). Now DO=run"
    trap exit INT TERM
    sleep infinity &
    wait
}

case ${1:-} in
run)
    [ -s "$db/PG_VERSION" ] || fail "there is no database on this disk, and none is made by itself: README.md"
    [ "$(system "$db")" = "${SYSTEM:?}" ] || fail "the database on this disk is $(system "$db"), not $SYSTEM"
    [[ ${MACHINE:?} =~ ^[abc]$ ]] || fail "MACHINE is a, b or c"
    cat >/tmp/access <<'END'
local   all         all                 trust
hostssl chat        chat        all     scram-sha-256
hostssl chat        computer_pool all   scram-sha-256
hostssl replication replicator  all     scram-sha-256 clientcert=verify-ca
hostssl postgres    operator    all     scram-sha-256 clientcert=verify-ca
END
    export WALG_S3_PREFIX=$ARCHIVE
    rm -f /tmp/asked
    # A commit is answered once one of the two others has it on its disk. If none follows,
    # it is not answered.
    exec postgres -D "$db" -c listen_addresses='*' -c unix_socket_directories=/run/postgresql -c hba_file=/tmp/access \
        -c ssl=on -c ssl_cert_file=/tmp/keys/node.crt -c ssl_key_file=/tmp/keys/node.key -c ssl_ca_file=/tmp/keys/ca.crt -c ssl_min_protocol_version=TLSv1.3 \
        -c synchronous_standby_names='ANY 1 (a, b, c)' -c synchronous_commit=on -c wal_keep_size=4GB \
        -c archive_mode=on -c archive_command='walg-cron wal-push %p' -c restore_command='own-first.sh %f %p' \
        -c wal_sender_timeout=10s -c wal_receiver_timeout=10s -c wal_retrieve_retry_interval=1s \
        -c max_connections=200 -c shared_buffers="${SHARED_BUFFERS:-2GB}" -c authentication_timeout=10s -c timezone=UTC -c log_checkpoints=off
    ;;
first)
    empty_disk
    nothing_in "${ARCHIVE%/*}"
    initdb --pgdata "$db" --username postgres --encoding UTF8 --locale C.UTF-8 --data-checksums >/dev/null
    "$bin/pg_ctl" --pgdata "$db" --wait --log /tmp/first.log start --options "-c listen_addresses=''" >/dev/null
    sql -d postgres <<'END'
-- Who cuts off the wait for the second machine makes a save visible that is on one alone. So
-- nobody may end or cancel what another connection does, not even with a role of their own.
-- It counts for each database, and for the new one by its template.
revoke execute on function pg_cancel_backend, pg_terminate_backend from public;
\connect template1
revoke execute on function pg_cancel_backend, pg_terminate_backend from public;
\connect postgres
create role chat login connection limit 80;
-- For services/computer-pool. It may do nothing until `operate.sh pool` gives it its rights.
create role computer_pool login connection limit 5;
create role replicator login replication;
-- For operate.sh: to look, to change which machine is the main one, and to change passwords.
create role operator login in role pg_monitor, pg_checkpoint;
-- A statement that fails goes into the log otherwise, and a new password with it.
alter role operator set log_min_error_statement = 'panic';
create function set_password(role text, password text) returns void language plpgsql security definer set search_path = pg_catalog as $$
begin
    if role is null or password is null or role not in ('chat', 'computer_pool', 'replicator', 'operator') or length(password) < 8 then raise 'not this role, or no password'; end if;
    execute format('alter role %I password %L', role, password);
exception when others then
    -- What Postgres says of it names the whole statement.
    raise 'the password was not changed (%)', sqlstate;
end $$;
revoke execute on function set_password from public;
grant execute on function set_password to operator;
grant execute on function pg_promote, pg_reload_conf to operator;
grant alter system on parameter primary_conninfo to operator;
create database chat owner chat;
revoke temporary on database chat from public;
END
    passwords
    "$bin/pg_ctl" --pgdata "$db" --wait stop >/dev/null
    done_with
    ;;
copy)
    empty_disk
    main="host=${PRIMARY%%.*}-5432s.${PRIMARY#*.} port=443 user=replicator passfile=/tmp/keys/passfile sslmode=verify-full sslnegotiation=direct sslrootcert=/tmp/keys/ca.crt sslcert=/tmp/keys/node.crt sslkey=/tmp/keys/node.key"
    rm -rf "$db.part"
    pg_basebackup --dbname "$main" --pgdata "$db.part" --checkpoint fast --wal-method stream
    [ "$(system "$db.part")" = "${SYSTEM:?}" ] || fail "that is $(system "$db.part"), not $SYSTEM"
    touch "$db.part/standby.signal"
    echo "primary_conninfo = '$main application_name=${MACHINE:?}'" >>"$db.part/postgresql.auto.conf"
    mv "$db.part" "$db"
    done_with
    ;;
restore)
    empty_disk
    [ "$ARCHIVE" != "${FROM:?}" ] || fail "a restored database gets an archive of its own"
    nothing_in "$ARCHIVE"
    rm -rf "$db.part"
    # It stops before the start if this is not the archive of SYSTEM.
    recover "$db.part" "$FROM" "${TARGET:?}"
    of_the_service
    # Once, and here, where nobody has reached it yet.
    sql -d chat -f "$here/after-restore.sql"
    [ "$(sql -d chat -c 'select (select count(*) from vaults where seq <> purged_seq or deletion_asked_on is not null) + (select count(*) from shares where ended_at is null)')" = 0 ] || fail "the repairs after a restore were not made"
    for emptied in $(sed -n 's/^delete from \([a-z_]*\);$/\1/p' "$here/after-restore.sql"); do
        [ "$(sql -d chat -c "select count(*) from $emptied")" = 0 ] || fail "the repairs after a restore were not made: $emptied"
    done
    passwords
    "$bin/pg_ctl" --pgdata "$db.part" --wait stop >/dev/null
    rm -f "$db.part/postgresql.auto.conf"; touch "$db.part/postgresql.auto.conf"
    mv "$db.part" "$db"
    done_with
    ;;
*) sed -n '2,24s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
