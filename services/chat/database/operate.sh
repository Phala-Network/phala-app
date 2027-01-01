#!/usr/bin/env bash
# What the operator does to the database, from their own computer. No machine has a shell.
#
#   operate.sh status             what each machine says of itself
#   operate.sh settings <name>    that machine as the main one, for the settings of the service
#   operate.sh switch <name>      the main machine <name> is dead: a standby takes its place
#   operate.sh switch <name> without <other>   the same, if that standby is lost as well. What it
#                                 alone had of the last seconds is lost with it
#   operate.sh password <name> <role>   gives `chat`, `replicator` or `operator` the password in
#                                 NEW_PASSWORD, on the main machine <name>
#
# In the directory where it is called:
#   machines.json   {"a": {"cvm": "<its id>", "address": "<app id>.<gateway's domain>"}, …}
#   keys/           ca.crt, operator.crt, operator.key (certificates.sh)
# In the environment: OPERATOR_PASSWORD, REPLICATION_PASSWORD, IMAGE (of the database, for its psql)
set -euo pipefail
fail() { echo "STOPPED: $*" >&2; exit 1; }
: "${OPERATOR_PASSWORD:?}" "${IMAGE:?}"
of() { jq -er --arg name "$1" ".[\$name].$2" machines.json; }
host() { local address; address=$(of "$1" address); echo "${address%%.*}-5432s.${address#*.}"; }
# sql <machine> <options of psql…>
sql() {
    docker run --rm -i --network "${NETWORK:-bridge}" --user "$(id -u):$(id -g)" -v "$PWD/keys:/keys:ro" -e PGPASSWORD="$OPERATOR_PASSWORD" "$IMAGE" timeout 90 psql \
        "host=$(host "$1") port=443 dbname=postgres user=operator connect_timeout=10 sslmode=verify-full sslnegotiation=direct sslrootcert=/keys/ca.crt sslcert=/keys/operator.crt sslkey=/keys/operator.key" \
        -XAtq --set ON_ERROR_STOP=1 "${@:2}"
}
# Whether it is a standby, and the last position that is on its disk.
position() { sql "$1" -c "select pg_is_in_recovery(), case when pg_is_in_recovery() then greatest(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) else pg_current_wal_lsn() end"; }
settings() {
    sql "$1" -F ' ' -c "select system_identifier, ('x' || substr(pg_walfile_name(pg_current_wal_insert_lsn()), 1, 8))::bit(32)::int from pg_control_system()" |
        { read -r system timeline && jq -n --arg address "$(host "$1"):443" --arg system "$system" --argjson timeline "$timeline" '{address: $address, system: $system, timeline: $timeline}'; }
}
power() { phala --profile phala cvms get --json --cvm-id "$1" | jq -er .status; }

case ${1:-} in
status)
    for name in $(jq -r 'keys[]' machines.json); do
        echo "$name: $(position "$name" 2>/dev/null | sed 's/^t|/standby at /; s/^f|/MAIN at /' || echo "does not answer")"
    done
    ;;
settings) settings "$2" ;;
password)
    [[ $3 =~ ^(chat|replicator|operator)$ ]] || fail "there is no role $3"
    sql "$2" --set role="$3" --set password="${NEW_PASSWORD:?}" <<<"set password_encryption = 'scram-sha-256'; alter role :\"role\" password :'password';"
    ;;
switch)
    old=$2 lost=
    [ "${3:-}" != without ] || lost=${4:?}
    : "${REPLICATION_PASSWORD:?}"
    id=$(of "$old" cvm)
    # First of all, and before anything else is touched: the old one is off. What the platform
    # says counts, not that it does not answer here.
    phala --profile phala cvms stop "$id" >/dev/null || true
    for _ in $(seq "${POWER_TRIES:-60}"); do [ "$(power "$id" || true)" != stopped ] || break; sleep 2; done
    [ "$(power "$id" || true)" = stopped ] || fail "the platform does not say that $old is off. Nothing was changed"
    echo "$old is off"

    best='' best_at=
    for name in $(jq -r --arg old "$old" --arg lost "$lost" 'keys[] | select(. != $old and . != $lost)' machines.json); do
        at=$(position "$name") || fail "$name does not answer. It may have what the other one lacks. Nothing was changed"
        [[ $at == t* ]] || fail "$name is no standby. Nothing was changed"
        at=${at#*|}
        echo "$name has everything up to $at"
        [ -n "$best" ] && [ "$(sql "$name" -c "select '$at'::pg_lsn <= '$best_at'::pg_lsn")" = t ] || { best=$name best_at=$at; }
    done
    [ -n "$best" ] || fail "there is no standby"
    [ "$(sql "$best" -c 'select pg_promote(true, 60)')" = t ] || fail "$best was not promoted"
    echo "$best is the main machine"
    for name in $(jq -r --arg old "$old" --arg lost "$lost" --arg best "$best" 'keys[] | select(. != $old and . != $lost and . != $best)' machines.json); do
        sql "$name" --set main="host=$(host "$best") port=443 user=replicator password=$REPLICATION_PASSWORD sslmode=verify-full sslnegotiation=direct sslrootcert=/tmp/keys/ca.crt sslcert=/tmp/keys/node.crt sslkey=/tmp/keys/node.key application_name=$name" \
            <<<"alter system set primary_conninfo = :'main'; select pg_reload_conf();" >/dev/null
        for _ in $(seq 60); do
            [ "$(sql "$best" -c "select count(*) from pg_stat_replication where application_name = '$name' and state = 'streaming'")" != 1 ] || break
            sleep 1
        done
        echo "$name follows it"
    done
    settings "$best" >database.json
    echo "database.json has the settings of the service. Nothing is saved until it runs with them, and a standby follows."
    ;;
*) sed -n '2,18s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
