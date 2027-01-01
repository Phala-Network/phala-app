#!/usr/bin/env bash
# One machine of the database: README.md.
#
#   node.sh etcd     the vote on which machine leads
#   node.sh          Postgres, under Patroni
#
# Patroni calls the others: fresh, restore, started.
#
# From the environment, beside what lib.sh reads:
#   MACHINE, MACHINES     this machine's name, and {"a": "<app id>.<gateway's domain>", …}
#   GENERATION            which database this is. A restore makes the next one
#   RESTORE_TIME          for a generation that is made from an older one: an ISO time, or `latest`
#   RESTORE_FROM          which one. Without it, the one before
#   CA, CERTIFICATE, KEY  in base64, from certificates.sh
#   CHAT_PASSWORD, REPLICATION_PASSWORD
set -euo pipefail
here=$(dirname "$(readlink -f "$0")")
. "$here/lib.sh"
umask 077
# Nothing here ends without a word.
trap 'echo "node.sh ${1:-}: line $LINENO failed" >&2' ERR

# The generation that this one is made from. Never this one, and never a newer one.
origin() {
    local from=${RESTORE_FROM:-$((GENERATION - 1))}
    [[ $from =~ ^[1-9][0-9]*$ ]] && [ "$from" -lt "$GENERATION" ] || fail "generation $GENERATION cannot be made from \"$from\""
    echo "$from"
}

keys() {
    mkdir -p /tmp/keys
    base64 -d <<<"${CA:?}" >/tmp/keys/ca.crt
    base64 -d <<<"${CERTIFICATE:?}" >/tmp/keys/node.crt
    base64 -d <<<"${KEY:?}" >/tmp/keys/node.key
}

names() { jq -er 'if length == 3 then keys[] else error("three machines") end' <<<"${MACHINES:?}"; }

# voters <machine> <command of etcdctl…>
voters() {
    timeout 10 etcdctl --endpoints "https://$(address "$1" 2379):443" --cacert /tmp/keys/ca.crt --cert /tmp/keys/node.crt --key /tmp/keys/node.key "${@:2}"
}

vote() {
    keys
    local name known state=new members=()
    for name in $(names); do members+=("$name=https://$(address "$name" 2380):443"); done
    if [ "${REPLACED:-}" = yes ]; then
        state=existing
    elif [ ! -d /data/etcd/member ]; then
        # A machine that lost its disk has forgotten how it voted. It must not come back under
        # its old name, or the others count a vote that nobody can vouch for. They know whether
        # it was ever there: a member says where it answers from its first start on.
        for name in $(names); do
            [ "$name" != "${MACHINE:?}" ] || continue
            known=$(voters "$name" member list --write-out json 2>/dev/null) || continue
            jq -e --arg me "$MACHINE" '.members | all(.name != $me or (.clientURLs // [] | length) == 0)' <<<"$known" >/dev/null ||
                fail "this machine has voted before, and its disk is empty: README.md, \"A machine is lost\""
        done
    fi
    # The gateway hides who connects, so a machine is known by its certificate alone.
    exec etcd --name "$MACHINE" --data-dir /data/etcd --logger zap --log-level warn \
        --listen-client-urls https://0.0.0.0:2379 --advertise-client-urls "https://$(address "$MACHINE" 2379):443" \
        --listen-peer-urls https://0.0.0.0:2380 --initial-advertise-peer-urls "https://$(address "$MACHINE" 2380):443" \
        --initial-cluster "$(IFS=,; echo "${members[*]}")" --initial-cluster-token chat --initial-cluster-state "$state" \
        --cert-file /tmp/keys/node.crt --key-file /tmp/keys/node.key --client-cert-auth --trusted-ca-file /tmp/keys/ca.crt \
        --peer-cert-file /tmp/keys/node.crt --peer-key-file /tmp/keys/node.key --peer-client-cert-auth --peer-trusted-ca-file /tmp/keys/ca.crt \
        --experimental-peer-skip-client-san-verification \
        --heartbeat-interval 300 --election-timeout 3000 --auto-compaction-retention 1h --quota-backend-bytes 1073741824
}

database() {
    keys
    storage
    archive_of "${GENERATION:?}"
    [[ ${RESTORE_TIME:-latest} =~ ^(latest|[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z)$ ]] ||
        fail "RESTORE_TIME is a time in UTC like 2027-01-31T18:00:00Z, or latest"
    local voters
    voters=$(for name in $(names); do echo "$(address "$name" 2379):443"; done | jq -R . | jq -s .)
    jq -n --argjson voters "$voters" --arg me "${MACHINE:?}" --arg generation "$GENERATION" --arg restore "${RESTORE_TIME:-}" \
        --arg sql "$(address "$MACHINE" 5432):443" --arg rest "$(address "$MACHINE" 8008):443" \
        --arg replication "${REPLICATION_PASSWORD:?}" --arg memory "${SHARED_BUFFERS:-2GB}" '
    {sslmode: "verify-full", sslnegotiation: "direct", sslrootcert: "/tmp/keys/ca.crt", sslcert: "/tmp/keys/node.crt", sslkey: "/tmp/keys/node.key"} as $tls
    | {
        scope: "chat-\($generation)", name: $me,
        log: {level: "INFO"},
        # Anybody may ask who leads. Changing anything takes a certificate of ours.
        restapi: {listen: "0.0.0.0:8008", connect_address: $rest, certfile: "/tmp/keys/node.crt", keyfile: "/tmp/keys/node.key", cafile: "/tmp/keys/ca.crt", verify_client: "optional"},
        ctl: {cacert: "/tmp/keys/ca.crt", certfile: "/tmp/keys/node.crt", keyfile: "/tmp/keys/node.key"},
        etcd3: {hosts: $voters, protocol: "https", cacert: "/tmp/keys/ca.crt", cert: "/tmp/keys/node.crt", key: "/tmp/keys/node.key"},
        bootstrap: ({
            dcs: {
                ttl: 30, loop_wait: 5, retry_timeout: 10,
                # A commit is answered when one of the two others has it on its disk too. If
                # none has, it is not answered: strict. Not "quorum", which in 4.1.6 waits for
                # nobody until a second machine has joined a new database.
                synchronous_mode: true, synchronous_mode_strict: true, synchronous_node_count: 1,
                postgresql: {use_pg_rewind: true, use_slots: true, parameters: {
                    wal_level: "replica", hot_standby: "on", wal_log_hints: "on", max_connections: 200, max_wal_senders: 10, max_replication_slots: 10,
                    # Every machine archives, so nothing is missing when the one that leads dies.
                    archive_mode: "always", archive_timeout: "60s",
                    # What a machine that is away still needs, and no more, so that it cannot fill the disk.
                    max_slot_wal_keep_size: "20GB"
                }}
            },
            method: (if $restore == "" then "fresh" else "restore" end),
            post_bootstrap: "node.sh started",
            fresh: {command: "node.sh fresh", no_params: true},
            restore: {command: "node.sh restore", no_params: true, recovery_conf: ({
                restore_command: "node.sh fetch %f %p", recovery_target_timeline: "latest", recovery_target_action: "promote"
            } + if $restore == "latest" then {} else {recovery_target_time: ($restore | sub("Z$"; "+00"))} end)}
        }),
        postgresql: {
            listen: "0.0.0.0:5432", connect_address: $sql, data_dir: "/data/chat-\($generation)", bin_dir: "/usr/lib/postgresql/18/bin",
            use_unix_socket: true, use_unix_socket_repl: true, pgpass: "/tmp/pgpass",
            authentication: {superuser: {username: "postgres"}, replication: ($tls + {username: "replicator", password: $replication}), rewind: ($tls + {username: "rewinder", password: $replication})},
            # Within the machine only our own programs run. From outside: the service by its
            # password, the two other machines by password and certificate, nobody else.
            pg_hba: [
                "local all all trust",
                # Patroni sees by it whether a machine has to go back to where the new leader began.
                "local replication all trust",
                "hostssl replication replicator all scram-sha-256 clientcert=verify-ca",
                "hostssl all rewinder all scram-sha-256 clientcert=verify-ca",
                "hostssl chat chat all scram-sha-256"
            ],
            parameters: {
                unix_socket_directories: "/run/postgresql", shared_buffers: $memory, password_encryption: "scram-sha-256", timezone: "UTC",
                ssl: "on", ssl_cert_file: "/tmp/keys/node.crt", ssl_key_file: "/tmp/keys/node.key", ssl_ca_file: "/tmp/keys/ca.crt", ssl_min_protocol_version: "TLSv1.3",
                archive_command: "archive.sh %p %f",
                wal_receiver_timeout: "10s", wal_sender_timeout: "10s", wal_retrieve_retry_interval: "1s", tcp_keepalives_idle: 30, tcp_keepalives_interval: 10, tcp_keepalives_count: 3,
                authentication_timeout: "10s", log_checkpoints: "off"
            },
            # What the one that leads has recycled is in the archive. Without this, a machine that was
            # away for long, or has to go back to where a new leader began, could not catch up.
            recovery_conf: {restore_command: "walg-restore-command %f %p"},
            create_replica_methods: ["basebackup"], basebackup: [{checkpoint: "fast"}]
        }
    }' >/tmp/patroni.json
    # For pg_basebackup, which Patroni does not tell of it. The socket within the machine has no TLS, whatever this says.
    export PGSSLNEGOTIATION=direct PGSSLMODE=verify-full PGSSLROOTCERT=/tmp/keys/ca.crt
    exec patroni /tmp/patroni.json
}

case ${1:-} in
'') database ;;
etcd) vote ;;
# On a machine that is well: takes the vote from a lost one, and lets a new one of that name in.
replace)
    keys
    lost=${2:?which machine?}
    [ "$lost" != "${MACHINE:?}" ] && address "$lost" 2380 >/dev/null || fail "not this machine"
    # "<id>, started, <name>, …"
    id=$(voters "$MACHINE" member list | awk -F ', ' -v name="$lost" '$3 == name { print $1 }')
    [ -z "$id" ] || voters "$MACHINE" member remove "$id"
    voters "$MACHINE" member add "$lost" --peer-urls "https://$(address "$lost" 2380):443"
    echo "Start the new machine $lost with REPLACED=yes, and take that away once it follows."
    ;;
# A database that was never there. Where its archive holds anything it was there, and then an
# empty disk is a loss, and not a beginning.
fresh)
    backups=$(bases 2>/tmp/list.log) || fail "the archive cannot be read: $(tail -2 /tmp/list.log)"
    [ "$(jq length <<<"${backups:-[]}")" = 0 ] || fail "generation $GENERATION has an archive already. To restore it: README.md"
    initdb --pgdata "/data/chat-$GENERATION" --username postgres --encoding UTF8 --locale C.UTF-8 --data-checksums
    ;;
# A new generation, from the archive of an older one, which is only read.
restore)
    from=$(origin)
    archive_of "$from"
    base=$(base_by "$RESTORE_TIME")
    # What a try before this one has left.
    rm -rf "/data/chat-$GENERATION.failed"
    # The older database stays where it is. Without room beside it both would stand still.
    # It grows by all that was written since its base backup, so the older one is the better
    # measure, if it is here.
    size=$(bases 2>/dev/null | jq -er --arg base "$base" '.[] | select(.backup_name == $base).uncompressed_size')
    older=0
    [ ! -d "/data/chat-$from" ] || older=$(du -sb "/data/chat-$from" | cut -f1)
    needed=$(((older > size ? older : size) * 5 / 4 + 1073741824))
    free=$(df --output=avail -B1 /data | tail -1)
    [ "$free" -ge "$needed" ] || fail "no room: $((needed >> 20)) MB are needed beside what is there, and $((free >> 20)) MB are free"
    fetch_base "/data/chat-$GENERATION" "$base"
    ;;
fetch)
    from=$(origin)
    archive_of "$from"
    exec walg-restore-command "$2" "$3"
    ;;
# Once in the life of a generation, before anybody else reaches it: Patroni calls this on the
# first machine, and throws the database away if it fails.
started)
    sql() { psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 --username postgres "$@"; }
    if [ -n "${RESTORE_TIME:-}" ]; then
        was=$(sql --dbname watch -Atc 'select generation from beat')
        [ "$was" = "$(origin)" ] || fail "this is generation $was"
        # Only what the service has made. A database from before its first start has nothing to repair.
        [ -z "$(sql --dbname chat -Atc "select to_regclass('vaults')")" ] || sql --dbname chat --file "$here/after-restore.sql"
        sql --dbname watch --set generation="$GENERATION" <<<"update beat set generation = :generation, at = now()"
    else
        sql --dbname postgres --command "create role chat login"
        sql --dbname postgres --command "create database chat owner chat" --command "create database watch"
        sql --dbname chat --command "alter schema public owner to chat"
        sql --dbname watch --set generation="$GENERATION" <<<"create table beat (generation int not null, at timestamptz not null); insert into beat values (:generation, now())"
    fi
    sql --dbname postgres --set password="${CHAT_PASSWORD:?}" <<<"alter role chat password :'password'"
    ;;
*) fail "node.sh [etcd]" ;;
esac
