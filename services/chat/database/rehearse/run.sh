#!/usr/bin/env bash
# Breaks the database in every way we could think of, while others write to it, and counts
# afterwards whether every save that was answered is still there. All in containers; about a
# quarter of an hour. Needs docker and jq.
#
#   run.sh                  everything
#   run.sh <scenario…>      on a new stage, only these
#   KEEP=yes                leaves the stage standing, and WORK=<its directory> CONTINUE=yes goes on with it
#
# IMAGE is the image to test. SERVICE, if set, is that of the chat service, which then makes the tables.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
WORK=${WORK:-$(mktemp -d)}
mkdir -p "$WORK"
[ "${CONTINUE:-}" = yes ] || { openssl rand -hex 32 >"$WORK/archive_key"; echo 1 >"$WORK/generation"; }
archive_key=$(cat "$WORK/archive_key")
GENERATION=$(cat "$WORK/generation")
. "$here/stage.sh"
[ "${KEEP:-}" = yes ] || trap 'clear_stage; rm -rf "$WORK"' EXIT

fingerprint() { # <database machine> <to>
    sql "$1" --dbname chat -f - <"$here/fingerprint.sql" | grep -v '^saves|' >"$WORK/$2"; }
# leads_beside <machine>: one of the two others takes itself for the one that leads.
leads_beside() { local m; for m in $(others "$1"); do [ "$(sql "$m" -c 'select pg_is_in_recovery()' </dev/null)" != f ] || return 0; done; return 1; }
# The one that leads knows of a base backup of this generation, its own or an earlier one.
based() { on "$(leader)" test -f /tmp/watch/base </dev/null; }
well() {
    local m
    for m in a b c; do
        [[ $(tail -1 "$WORK/alarms/$m") == *" well "* ]] || return 1
        # Nothing that waits to be archived for longer than a moment.
        [ -z "$(on $m sh -c 'find /data/chat-*/pg_wal/archive_status -name "*.ready" -mmin +0.3' </dev/null)" ] || return 1
    done
}
# All is as it should be again: two follow, and no machine complains, of its archive neither.
settled() { until_ok 300 "two others that follow" followers; until_ok 120 "no machine that complains" well; }

# The release on this database, through the same doors as in production: it makes the tables, and
# then ends, as there is no secure hardware here. Any other end means that it did not get that far.
service_takes_it() {
    jq -n --argjson machines "$machines" --rawfile authority "$WORK/ca.crt" '{
        listen: "0.0.0.0:8080", test_machine: true, instance: "https://one.example.com", instances: ["https://one.example.com"], guest: "/none",
        source: {repo_url: "https://example.com/app", repo_commit: ("0" * 40)}, gateway: "https://gateway.example.com/v1", origins: [], gateway_releases: {named: []},
        database: {authority: $authority, machines: [$machines[] | capture("^(?<app>[^.]+)[.](?<domain>.+)$") | {postgres: "\(.app)-5432s.\(.domain):443", patroni: "\(.app)-8008s.\(.domain):443"}]}
    }' >"$WORK/settings.json"
    chmod a+r "$WORK/settings.json"
    local said
    said=$(docker run --rm --network "$name-wan" --ulimit nofile=16384 -v "$WORK/settings.json:/settings.json:ro" -e DATABASE_URL=postgres://chat:chat-test@database/chat "$SERVICE" /settings.json 2>&1) || true
    [[ $said == *"guest agent"* ]] || fail "the service does not take the database: $said"
    ok "the chat service takes it"
}
# bad_archive <what> <why>: the check has to refuse it, and for this reason.
bad_archive() {
    local said
    said=$(check 2>&1) && fail "$1: it is taken for a good one"
    [[ $said == *"$2"* ]] || fail "$1: another reason: $said"
    ok "$1"
}
begin() {
    step "Three machines and an empty archive"
    clear_stage; set_stage
    for m in a b c; do machine $m; start $m & done; wait
    until_ok 90 "a machine that leads" leader
    settled
    until_ok 60 "a first base backup" based
    ok "$(leader) leads, two follow, the archive has a base"
    bad_archive "a database that the service has never used is no copy" "of 10 tables"
    if [ -n "${SERVICE:-}" ]; then service_takes_it; else
        cat "$here"/../../migrations/*.sql | sql "$(leader)" --dbname chat -c 'set role chat' -f - >/dev/null
        sql "$(leader)" --dbname chat -c 'set role chat' -c 'create table _sqlx_migrations (version bigint, success boolean)' -c 'insert into _sqlx_migrations values (3, true)'
    fi
    { echo 'set role chat;'; cat "$here/fill.sql"; } | sql "$(leader)" --dbname chat >/dev/null
    sql "$(leader)" --dbname chat -c 'set role chat' -c 'create table saves (id uuid primary key, body bytea not null, at timestamptz not null default now())'
    ok "filled: $(sql "$(leader)" --dbname chat -c "select pg_size_pretty(pg_database_size('chat'))")"
}

# --- What can break ---

main_dies() {
    step "The machine that leads dies while chats are written"
    local was; was=$(leader)
    writers main a,b,c; sleep 8
    die "$was"
    until_ok 90 "another that leads" leads_beside "$was"
    ok "$(leader) leads instead of $was"
    sleep 12; end_writers main
    revive "$was"; settled
    count main; ok "$was is back and follows"
}
other_dies() {
    step "One of the two others dies, then both"
    local main one two; main=$(leader); read -r one two <<<"$(others "$main" | tr '\n' ' ')"
    writers other a,b,c; sleep 5
    die "$one"; sleep 22
    end_writers other; count other; ok "saving went on without $one"
    die "$two"; sleep 12
    # For longer than the service gives a transaction: one that is ended while it waits is no answer.
    writers alone a,b,c; sleep 45
    docker exec "$name-client" pkill -KILL -f notes/alone
    [ ! -s "$WORK/notes/alone" ] || fail "$(wc -l <"$WORK/notes/alone") saves were answered by one machine alone"
    ok "without both nothing is answered"
    until_ok 40 "the alarm" alarm "$main" "ALARM.*\(is not answered\|does not answer\)"; ok "the alarm rings"
    revive "$one"; revive "$two"; until_ok 60 "one that leads" leader; settled; ok "both are back"
}
network_is_cut() {
    step "The network of the machine that leads is cut, and somebody beside it goes on writing to it"
    local was; was=$(leader)
    writers outside a,b,c; writers_beside "$was"; sleep 8
    unplug "$was"; local at=$SECONDS
    until_ok 90 "another that leads" leads_beside "$was"
    ok "another leads after $((SECONDS - at)) s"
    sleep 20
    [ "$(sql "$was" -c 'select pg_is_in_recovery()' 2>/dev/null)" != f ] || fail "$was still takes itself for the one that leads"
    ok "$was has stepped back"
    plug_in "$was"; end_writers outside; end_writers_beside "$was"; settled
    count outside beside
}
disk_is_full() {
    step "The disk of the machine that leads is full"
    local was; was=$(leader)
    writers full a,b,c; sleep 5
    docker exec "$name-$was" sh -c 'head -c $(($(df --output=avail -B1 /data | tail -1) * 9 / 10)) /dev/zero >/data/filler'
    until_ok 40 "the alarm" alarm "$was" "ALARM.*% full"; ok "the alarm rings before it is full"
    docker exec "$name-$was" sh -c 'cat /dev/zero >>/data/filler' 2>/dev/null || true
    sleep 30; docker exec "$name-$was" rm /data/filler
    until_ok 120 "one that leads" leader; end_writers full; settled; count full
    ok "$(leader) leads"
}
archive_is_away() {
    step "The archive cannot be reached"
    : >"$WORK/alarms/$(leader)"
    writers archive a,b,c; docker pause "$name-store" >/dev/null; sleep 25
    on "$(leader)" sh -c 'touch -d "-10 minutes" /data/chat-*/pg_wal/archive_status/*.ready' 2>/dev/null || true
    until_ok 90 "the alarm" alarm "$(leader)" "ALARM.*archive is"; ok "chats are saved all the same, and the alarm rings"
    docker unpause "$name-store" >/dev/null; end_writers archive
    until_ok 150 "the archive to catch up" archived; count archive; ok "the archive has caught up"
}
update() {
    step "All three machines are updated, one after the other"
    local m main; main=$(leader)
    writers update a,b,c
    for m in $(others "$main") "$main"; do
        take_down "$m"; start "$m"
        until_ok 90 "one that leads" leader; settled
    done
    end_writers update; count update; ok "$(leader) leads"
}
machine_is_lost() {
    step "A machine is lost for good, with its disk"
    local main one; main=$(leader); one=$(others "$main" | head -1)
    writers lost a,b,c; die "$one"
    lose "$one"
    machine "$one"; start "$one"; sleep 12
    said "$one" vote "has voted before" || fail "a machine with an empty disk votes again"
    ok "the new one with its old name is not let in by itself"
    docker rm -f "$name-$one-on" >/dev/null
    on "$main" node.sh replace "$one" >/dev/null
    start "$one" -e REPLACED=yes
    settled; end_writers lost; count lost; ok "$one is new, and follows"
}

# --- What is brought back ---

next_generation() { # <time> [from which generation]
    local m
    for m in a b c; do
        take_down $m
        # Those before the last one go, as they would in time.
        docker exec "$name-$m" sh -c 'cd /data && ls -d chat-* | sort -V | head -n -1 | xargs -r rm -rf'
    done
    GENERATION=$((GENERATION + 1)); echo $GENERATION >"$WORK/generation"
    for m in a b c; do start $m -e RESTORE_TIME="$1" -e RESTORE_FROM="${2:-}"; done
    until_ok 180 "a machine that leads" leader
    settled
}
mistake() {
    step "Somebody deletes chats by mistake: back to the moment before"
    local main before; main=$(leader)
    fingerprint "$main" before
    writers before a,b,c; sleep 5; end_writers before
    sleep 2; before=$(sql "$main" -c "select to_char(now() at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')"); sleep 2
    sql "$main" --dbname chat -c 'delete from vaults' -c 'drop table blobs cascade'
    writers after a,b,c; sleep 3; end_writers after
    sql "$main" -c 'select pg_switch_wal()' >/dev/null; until_ok 90 "the archive" archived
    for m in a b c; do docker exec "$name-$m" sh -c 'head -c $(($(df --output=avail -B1 /data | tail -1) - 900000000)) /dev/zero >/data/filler'; done
    for m in a b c; do take_down $m; done
    GENERATION=$((GENERATION + 1)); for m in a b c; do start $m -e RESTORE_TIME="$before"; done
    until_ok 120 "the reason" eval 'said a database "no room" || said b database "no room" || said c database "no room"'; ok "without room for a second database it does not begin, and says so"
    for m in a b c; do docker exec "$name-$m" rm /data/filler; done
    GENERATION=$((GENERATION - 1))
    local began=$SECONDS
    next_generation "$before"
    ok "generation $GENERATION stands after $((SECONDS - began)) s"
    count before
    fingerprint "$(leader)" after
    local t
    for t in people key_wraps records blobs runs; do
        diff <(grep "^$t|" "$WORK/before") <(grep "^$t|" "$WORK/after") >/dev/null || fail "$t is not as it was"
    done
    ok "every message, file and key is as it was ($(grep -cE '^(people|key_wraps|records|blobs|runs)\|' "$WORK/after") rows)"
    [ "$(sql "$(leader)" --dbname chat -c 'select (select count(*) from vaults where purged_seq <> seq or seq < 1e12) + (select count(*) from shares where ended_at is null) + (select count(*) from draining)')" = 0 ] ||
        fail "what a restored database needs was not done"
    ok "what a restored database needs was done by itself, once"
    [ -z "${SERVICE:-}" ] || service_takes_it
    next_generation latest $((GENERATION - 1))
    [ "$(sql "$(leader)" --dbname chat -c 'select count(*) from vaults')" = 0 ] || fail "it is not the generation that was asked for"
    count after; ok "and once more from the older generation, to another moment"
    next_generation "$before" $((GENERATION - 2)); count before
}
all_is_lost() {
    step "All machines and disks are lost: from the archive and its key alone"
    writers all a,b,c; sleep 6; end_writers all
    sleep 75
    fingerprint "$(leader)" before
    local m; for m in a b c; do lose $m; done
    for m in a b c; do machine $m; start $m; done; sleep 30
    ! leader >/dev/null || fail "an empty database took the place of the lost one"
    ok "no empty database takes the place of the lost one"
    for m in a b c; do lose $m; done
    local began=$SECONDS
    GENERATION=$((GENERATION + 1)); echo $GENERATION >"$WORK/generation"
    for m in a b c; do machine $m; start $m -e RESTORE_TIME=latest; done
    until_ok 180 "a machine that leads" leader; settled
    ok "generation $GENERATION stands after $((SECONDS - began)) s"
    count all
    fingerprint "$(leader)" after
    local t
    for t in people key_wraps records blobs runs; do
        diff <(grep "^$t|" "$WORK/before") <(grep "^$t|" "$WORK/after") >/dev/null || fail "$t is not as it was"
    done
    ok "and everything that was there a minute before the loss"
}
archive_is_checked() {
    step "The machine that checks the archive"
    until_ok 60 "a base backup of this generation" based
    sleep 65
    check || fail "a good archive is refused"
    FETCH_TIME=20 KEY_OF_ARCHIVE=$(openssl rand -hex 32) bad_archive "another key reads nothing" "cannot be read"
    MAX_AGE=-60 bad_archive "what is too old is no copy" "minutes old"
}

[ "${CONTINUE:-}" = yes ] || begin
scenarios=("$@")
[ $# -gt 0 ] || scenarios=(main_dies other_dies network_is_cut disk_is_full archive_is_away update machine_is_lost archive_is_checked mistake all_is_lost archive_is_checked)
for one in "${scenarios[@]}"; do "$one"; done
step "Done"
