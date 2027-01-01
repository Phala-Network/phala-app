#!/usr/bin/env bash
# What the operator does to the database, from their own computer. No machine has a shell.
#
#   operate.sh status             what each machine says of itself. Only if it ends with `all is
#                                 well` may one of them be taken down
#   operate.sh settings <name>    that machine as the main one, for the settings of the service
#   operate.sh switch <name>      the main machine <name> is dead: a standby takes its place
#   operate.sh switch <name> without <other>   the same, if that standby is lost as well. What it
#                                 alone had of the last seconds is lost with it
#   operate.sh follow <name>      the standby <name> follows the main machine of database.json: what
#                                 is left of a switch that stopped after the promotion
#   operate.sh password <name> <role>   gives `chat`, `computer_pool`, `replicator` or `operator`
#                                 the password in NEW_PASSWORD, on the main machine <name>
#   operate.sh pool <name>        gives the program that makes the computers its rights, on the main
#                                 machine <name>. Once, after the service has made its tables.
#                                 It comes as the service does, with CHAT_PASSWORD. From then on
#                                 the alarm rings when people get no computer
#   operate.sh pool <name> off    takes them away again, once it has said `drained` and is stopped
#
# In the directory where it is called:
#   machines.json   {"a": {"cvm": "<its id>", "address": "<app id>.<gateway's domain>"}, "b": …, "c": …}
#   database.json   the settings that the service runs with. A switch goes by them and writes the new ones
#   keys/           ca.crt, operator.crt, operator.key (certificates.sh)
# In the environment: OPERATOR_PASSWORD, IMAGE (of the database, for its psql)
#
# An answer that does not come, or is not what was asked for, is never a yes: it stops.
set -euo pipefail
fail() { echo "STOPPED: $*" >&2; exit 1; }
: "${OPERATOR_PASSWORD:?}" "${IMAGE:?}"
of() { jq -er --arg name "$1" ".[\$name].$2" machines.json; }
host() { local address; address=$(of "$1" address); echo "${address%%.*}-5432s.${address#*.}"; }
login=operator base=postgres
# sql <machine> <options of psql…>
sql() {
    docker run --rm -i --network "${NETWORK:-bridge}" --user "$(id -u):$(id -g)" -v "$PWD/keys:/keys:ro" -e PGPASSWORD="$OPERATOR_PASSWORD" "$IMAGE" timeout "${PATIENCE:-90}" psql \
        "host=$(host "$1") port=443 dbname=$base user=$login connect_timeout=10 sslmode=verify-full sslnegotiation=direct sslrootcert=/keys/ca.crt sslcert=/keys/operator.crt sslkey=/keys/operator.key" \
        -XAtq --set ON_ERROR_STOP=1 "${@:2}"
}
jq -e '(keys == ["a", "b", "c"]) and all(.[]; (keys == ["address", "cvm"]) and (.cvm | test("^[A-Za-z0-9_-]+$")) and (.address | test("^[a-z0-9]+([.][a-z0-9-]+)+$")))
    and ([.[].cvm] | unique | length == 3) and ([.[].address] | unique | length == 3)' machines.json >/dev/null || fail "machines.json does not name three different machines a, b and c"
named() { [[ $1 =~ ^[abc]$ ]] || fail "\"$1\" is no machine: a, b or c"; }

# facts <machine>: what it says of itself, `main` or `standby`, its system identifier, its
# timeline, and the last position that is on its disk. A standby that has just started first reads
# its disk, and until then knows less than it has: `reading`. Once it has come to the end it asks
# the main machine for more, and only from then on Postgres has a position of what was received.
facts() {
    local said
    said=$(sql "$1" -F ' ' -c "select case when pg_is_in_recovery() then 'standby' else 'main' end, (select system_identifier from pg_control_system()),
        case when pg_is_in_recovery() then (select timeline_id from pg_control_checkpoint()) else ('x' || substr(pg_walfile_name(pg_current_wal_insert_lsn()), 1, 8))::bit(32)::int end,
        case when not pg_is_in_recovery() then pg_current_wal_flush_lsn()::text when pg_last_wal_receive_lsn() is null then 'reading' else greatest(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn())::text end") || return 1
    [[ $said =~ ^(main|standby)\ [0-9]{15,20}\ [0-9]{1,9}\ ([0-9A-F]{1,8}/[0-9A-F]{1,8}|reading)$ ]] || return 1
    [[ $said != main*reading ]] || return 1
    echo "$said"
}
# A position as a number. Compared here, where no question can fail.
number() { echo $((16#${1%/*} * 4294967296 + 16#${1#*/})); }
# streams <main machine> <standby> <position> <tries>: it really sends, and the standby has everything up to there.
streams() {
    local said
    for _ in $(seq "$4"); do
        said=$(sql "$1" -c "select count(*) = 1 and bool_and(state = 'streaming' and flush_lsn >= '$3') from pg_stat_replication where application_name = '$2'") || said=
        [ "$said" != t ] || return 0
        sleep 1
    done
    return 1
}
settings() {
    local role system timeline at said
    said=$(facts "$1") || fail "$1 does not say what it is"
    read -r role system timeline at <<<"$said"
    [ "$role" = main ] || fail "$1 is a $role"
    jq -n --arg address "$(host "$1"):443" --arg system "$system" --argjson timeline "$timeline" '{address: $address, system: $system, timeline: $timeline}'
}
# Sets `known_address`, `known_system` and `known_timeline`.
known() {
    local said
    said=$(jq -er 'select((.address | type == "string") and (.system | test("^[0-9]{15,20}$")) and (.timeline | type == "number")) | "\(.address) \(.system) \(.timeline)"' database.json) || fail "database.json does not say which database the service uses"
    read -r known_address known_system known_timeline <<<"$said"
}
# follow <standby> <main machine>
follow() {
    local name=$1 to=$2 role system timeline at said
    said=$(facts "$name") || fail "$name does not say what it is"
    read -r role system _ _ <<<"$said"
    [ "$role $system" = "standby $known_system" ] || fail "$name is a $role of the database $system"
    sql "$name" --set main="host=$(host "$to") port=443 user=replicator passfile=/tmp/keys/passfile sslmode=verify-full sslnegotiation=direct sslrootcert=/tmp/keys/ca.crt sslcert=/tmp/keys/node.crt sslkey=/tmp/keys/node.key application_name=$name" \
        <<<"alter system set primary_conninfo = :'main'; select pg_reload_conf();" >/dev/null || return 1
    said=$(facts "$to") || return 1
    read -r _ _ timeline at <<<"$said"
    streams "$to" "$name" "$at" "${FOLLOW_TRIES:-60}" || return 1
    # Its own record of the timeline is what the next switch goes by.
    sql "$to" -c checkpoint || return 1
    for _ in $(seq 30); do
        sql "$name" -c checkpoint || return 1
        said=$(facts "$name") || return 1
        [[ $said != "standby $known_system $timeline "* ]] || { echo "$name follows $to, and has everything up to $at"; return 0; }
        sleep 1
    done
    return 1
}
# platform <id> <field>: what the platform says of a machine.
platform() { phala --profile phala cvms get --json --cvm-id "$1" | jq -er ".$2"; }

case ${1:-} in
status)
    well=yes main='' main_says=''
    declare -A says=()
    for name in a b c; do
        says[$name]=$(facts "$name") || { says[$name]=; well=; }
        case ${says[$name]} in main*) [ -z "$main" ] || well=; main=$name main_says=${says[$name]} ;; esac
    done
    read -r _ system timeline at <<<"$main_says"
    for name in a b c; do
        read -r role its_system its_timeline its_at <<<"${says[$name]}"
        case $role in
        main) echo "$name: MAIN of $its_system, timeline $its_timeline, at $its_at" ;;
        standby)
            if [ -n "$main" ] && [ "$its_system $its_timeline" = "$system $timeline" ] && streams "$main" "$name" "$at" 5; then echo "$name: follows $main, and has everything up to $at"
            else echo "$name: IS BEHIND OR FOLLOWS NOBODY. Standby of $its_system, timeline $its_timeline, at $its_at"; well=; fi
            ;;
        *) echo "$name: DOES NOT ANSWER" ;;
        esac
    done
    [ -n "$main" ] && [ -n "$well" ] || fail "not all is well. Take no machine down that answers"
    echo "all is well"
    ;;
settings) named "${2:-}"; settings "$2" ;;
password)
    named "${2:-}"
    [[ ${3:-} =~ ^(chat|computer_pool|replicator|operator)$ ]] || fail "there is no role ${3:-}"
    sql "$2" --set role="$3" --set password="${NEW_PASSWORD:?}" <<<"select set_password(:'role', :'password');" >/dev/null
    echo "$3 has a new password"
    ;;
pool)
    named "${2:-}"
    [[ ${3:-on} =~ ^(on|off)$ ]] || fail "\"$3\" is neither on nor off"
    OPERATOR_PASSWORD=${CHAT_PASSWORD:?} login=chat base=chat
    if [ "${3:-on}" = off ]; then
        sql "$2" --single-transaction -c 'revoke all on pool_machines, pool_days, pool_computers from computer_pool' -c 'revoke all on sequence pool_numbers from computer_pool'
        echo "computer_pool has no rights"
        exit
    fi
    sql "$2" --single-transaction <"$(dirname "$(readlink -f "$0")")/pool-rights.sql"
    echo "computer_pool has its rights"
    ;;
follow)
    named "${2:-}"; known
    to=$(jq -r --arg at "$known_address" 'to_entries[] | select((.value.address | sub("[.]"; "-5432s.")) + ":443" == $at).key' machines.json)
    named "$to"
    [ "$(settings "$to" | jq -S .)" = "$(jq -S '{address, system, timeline}' database.json)" ] || fail "$to is not what database.json says"
    follow "$2" "$to" || fail "$2 DOES NOT FOLLOW $to"
    ;;
switch)
    old=${2:-} lost=
    named "$old"
    if [ $# -gt 2 ]; then [ "$3" = without ] || fail "without?"; lost=${4:-}; named "$lost"; [ "$lost" != "$old" ] || fail "$old is the main machine"; fi
    known
    [ "$known_address" = "$(host "$old"):443" ] || fail "database.json names another main machine than $old: $known_address"
    id=$(of "$old" cvm)
    # Somebody may have changed the address in machines.json and not the id. Then another machine
    # would be stopped, or one that is off already would pass for the main one.
    app=$(platform "$id" app_id) || fail "the platform does not say which app $id is. Nothing was changed"
    address=$(of "$old" address)
    [ "$app" = "${address%%.*}" ] || fail "$id is the app $app, and the address of $old is $address. Nothing was changed"
    # First of all, and before anything else is touched: the old one is off. What the platform
    # says counts, not that it does not answer here.
    phala --profile phala cvms stop "$id" >/dev/null || true
    for _ in $(seq "${POWER_TRIES:-60}"); do [ "$(platform "$id" status || true)" != stopped ] || break; sleep 2; done
    [ "$(platform "$id" status || true)" = stopped ] || fail "the platform does not say that $old is off. Nothing was changed"
    echo "$old is off"

    best='' best_at='' rest=()
    for name in a b c; do
        [ "$name" != "$old" ] && [ "$name" != "$lost" ] || continue
        # Until it says the same twice: it may still be reading what it has.
        before='' said='' rests=''
        for _ in $(seq "${REST_TRIES:-30}"); do
            said=$(facts "$name") || fail "$name does not say what it has. It may have what the other one lacks. Nothing was promoted"
            [ "$said" != "$before" ] || [[ $said == *" reading" ]] || { rests=yes; break; }
            before=$said; sleep 2
        done
        [[ $said != *" reading" ]] || fail "$name has not read its own disk to the end yet, and may have more than it knows. Nothing was promoted. Call it again in a minute"
        [ -n "$rests" ] || fail "$name is still moving. Nothing was promoted"
        read -r role system timeline at <<<"$said"
        echo "$name is a $role of $system, timeline $timeline, and has everything up to $at"
        [ "$role $system $timeline" = "standby $known_system $known_timeline" ] || fail "$name should be a standby of $known_system, timeline $known_timeline. Nothing was promoted"
        if [ -z "$best" ]; then best=$name best_at=$at
        elif [ "$(number "$at")" -gt "$(number "$best_at")" ]; then rest+=("$best"); best=$name best_at=$at
        else rest+=("$name"); fi
    done
    echo "$best has the most"
    # While the archive is away, Postgres waits for it a few times on the way.
    [ "$(PATIENCE=330 sql "$best" -c 'select pg_promote(true, 300)')" = t ] || fail "$best did not say that it is promoted. Look with \`operate.sh status\`, and go on by README.md, \"If a switch stops\""
    new=$(settings "$best")
    [ "$(jq -r .system <<<"$new")" = "$known_system" ] && [ "$(jq -r .timeline <<<"$new")" -gt "$known_timeline" ] || fail "$best is promoted, and says something else than it should: $new"
    echo "$new" >database.json.new; mv database.json.new database.json
    echo "$best is the main machine. database.json has the settings of the service. Nothing is saved until a standby follows, and the service runs with them"
    known
    for name in ${rest[@]+"${rest[@]}"}; do
        follow "$name" "$best" || fail "$name DOES NOT FOLLOW $best. So nothing is saved yet. Try \`operate.sh follow $name\`, or make it anew with \`copy\`"
    done
    ;;
*) sed -n '2,18s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
