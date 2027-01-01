#!/usr/bin/env bash
# Breaks the database in every way we could think of, while a device saves chats through the
# real service, and has the device look afterwards whether all that it was told is saved is there.
# In containers, without a way out. Needs docker and jq.
#
#   run.sh [scenario…]     KEEP=yes leaves the stage standing, CONTINUE=yes goes on with it
#
# IMAGE is that of the database, POOL_IMAGE that of services/computer-pool. SERVICE_TESTS is the directory with the built tests of the chat
# service: cargo test --no-run --test service.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export IMAGE=${IMAGE:-phala-chat-database:test} NETWORK=stage-wan CHAT_PASSWORD=chat-test REPLICATION_PASSWORD=replication-test OPERATOR_PASSWORD=operator-test
work=${WORK:-$(mktemp -d)}
store=s3://archive/db

fail() { echo "FAIL $*" >&2; exit 1; }
ok() { echo "ok   $*"; }
step() { printf '\n== %s  (%s s)\n' "$*" "$SECONDS"; }
until_ok() { local end=$((SECONDS + $1)) what=$2; shift 2; until "$@" >/dev/null 2>&1; do [ $SECONDS -lt $end ] || fail "not in time: $what"; sleep 1; done; }
run() { docker run --label stage "$@" >/dev/null; }
clear_stage() {
    docker ps -aq --filter label=stage | xargs -r docker rm -fv >/dev/null 2>&1 || true
    docker volume ls -q --filter label=stage | xargs -r docker volume rm -f >/dev/null 2>&1 || true
    docker network ls -q --filter label=stage | xargs -r docker network rm >/dev/null 2>&1 || true
}
[ "${KEEP:-}" = yes ] || trap 'clear_stage; rm -rf "$work"' EXIT

# --- The stage: three machines in three places, one door between them that passes TLS on by the
# name in it, as the platform's gateway does, a store, and someone who takes the alarms. ---

address() { jq -r --arg m "$1" '.[$m].address' "$work/machines.json"; }
names() { jq -r '.[].address | sub("[.]"; "-5432s.")' "$work/machines.json"; }
plug_in() { # shellcheck disable=SC2046
    docker network connect --alias s3 --alias alarms.test $(names | sed 's/^/--alias /') "stage-$1" stage-door; }
unplug() { docker network disconnect "stage-$1" stage-door; }
door_settings() {
    local m
    {
        printf 'defaults\n mode tcp\n timeout connect 5s\n timeout client 10m\n timeout server 10m\nresolvers d\n parse-resolv-conf\n hold valid 1s\n'
        printf 'frontend tls\n bind :443\n tcp-request inspect-delay 5s\n tcp-request content accept if { req.ssl_hello_type 1 }\n'
        jq -r 'to_entries[] | " use_backend \(.key) if { req.ssl_sni -i \(.value.address | sub("[.]"; "-5432s.")) }"' "$work/machines.json"
        for m in a b c; do printf 'backend %s\n server s machine-%s:5432 resolvers d init-addr none\n' $m $m; done
        printf 'listen s3\n bind :9000\n'
        # The store takes its time, or takes no calls.
        case ${1:-well} in slow) printf ' tcp-request inspect-delay 4s\n tcp-request content accept if WAIT_END\n' ;; refuses) printf ' tcp-request connection reject\n' ;; esac
        printf ' server s store:9000 resolvers d init-addr none\nlisten alarms\n bind :8000\n server s alarms:8000 resolvers d init-addr none\n'
    } >"$work/door.cfg"
}
# archive well|slow|refuses|hangs. Whoever is connected already stays so.
archive() {
    docker unpause stage-store >/dev/null 2>&1 || true
    if [ "$1" = hangs ]; then docker pause stage-store >/dev/null; else door_settings "$1"; docker kill -s USR2 stage-door >/dev/null; sleep 2; fi
}
door() {
    local m
    door_settings
    docker rm -f stage-door >/dev/null 2>&1 || true
    # shellcheck disable=SC2046
    run -d --name stage-door --network stage-wan $(names | sed 's/^/--network-alias /') --sysctl net.ipv4.ip_unprivileged_port_start=0 -v "$work/door.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro" haproxy:3.2
    for m in a b c; do plug_in $m; done
}
# certificate <name> [address]
certificate() { docker run --rm --user "$(id -u):$(id -g)" -v "$work/keys:/k" "$IMAGE" certificates.sh /k "$@" >/dev/null; }
set_stage() {
    mkdir -p "$work"/{keys,alarms,bin,notes,logs}; rm -f "$work"/logs/*
    openssl rand -hex 32 >"$work/archive_key"
    jq -n '[["a", "aaaa.west.test"], ["b", "bbbb.east.test"], ["c", "cccc.middle.test"]] | map({key: .[0], value: {cvm: "cvm-\(.[0])", address: .[1]}}) | from_entries' >"$work/machines.json"
    certificate operator; for m in a b c; do certificate $m "$(address $m)"; docker network create --label stage --internal stage-$m >/dev/null; done
    jq 'to_entries | map({key: .value.cvm, value: "\(.value.address | split(".")[0]) \(.key)"}) | from_entries' "$work/machines.json" >"$work/bin/platform.json"
    docker network create --label stage --internal stage-wan >/dev/null
    run -d --name stage-store --network stage-wan --network-alias store --tmpfs /store:size=4g --entrypoint sh rclone/rclone:1 \
        -c 'mkdir -p /store/archive && exec rclone serve s3 --addr :9000 --auth-key key,store-secret-test --vfs-cache-mode writes --dir-cache-time 1s --cache-dir /tmp /store'
    run -d --user "$(id -u):$(id -g)" --name stage-alarms --network stage-wan --network-alias alarms -v "$here:/here:ro" -v "$work/alarms:/alarms" --entrypoint python3 python:3.13-slim-bookworm /here/alarms.py
    door
    # The platform, as operate.sh asks it. With the file `silent` it says nothing of use.
    cat >"$work/bin/phala" <<'END'
#!/usr/bin/env bash
[ "$1 $2 $3" = "--profile phala cvms" ] || exit 2
id=${*: -1}; here=$(dirname "$0")
# <app id> <machine>, and no machine for one that was replaced.
read -r app m < <(jq -er --arg id "$id" '.[$id]' "$here/platform.json") || exit 1
status=stopped
[ -z "$m" ] || [ "$(docker inspect -f '{{.State.Running}}' "stage-$m-on")" = false ] || status=running
[ ! -e "$here/silent" ] || status=unknown
case $4 in
stop) [ $status != running ] || docker kill -s KILL "stage-$m-on" "stage-$m-watch" >/dev/null ;;
get) jq -n --arg app "$app" --arg status $status '{app_id: $app, status: $status}' ;;
esac
END
    chmod +x "$work/bin/phala"
}
# Postgres keeps 4 GB of changes for a standby that was away.
disk() {
    docker volume create --label stage --opt type=tmpfs --opt device=tmpfs --opt o=size=6g,uid=999,gid=999,mode=700 "stage-disk-$1" >/dev/null
    docker volume create --label stage --opt type=tmpfs --opt device=tmpfs --opt o=size=1m,uid=999,gid=999,mode=700 "stage-socket-$1" >/dev/null
    run -d --init --name "stage-$1" --network "stage-$1" --network-alias "machine-$1" -v "stage-disk-$1:/data" -v "stage-socket-$1:/run/postgresql" --entrypoint sleep "$IMAGE" infinity
}
# What a container has said so far, before it goes.
keep_logs() { local one; for one in "$@"; do docker logs "$one" >>"$work/logs/$one" 2>&1 || true; done; }
both() { echo "stage-$1-on stage-$1-watch"; }
# shellcheck disable=SC2046
die() { docker kill -s KILL $(both "$1") >/dev/null 2>&1 || true; }
# shellcheck disable=SC2046
revive() { docker start $(both "$1") >/dev/null; }
lose_disk() { # shellcheck disable=SC2046
    keep_logs $(both "$1"); docker rm -f $(both "$1") "stage-$1" >/dev/null 2>&1 || true; docker volume rm "stage-disk-$1" "stage-socket-$1" >/dev/null; }
secrets() { printf -- '-e %s ' AWS_ENDPOINT=http://s3:9000 AWS_S3_FORCE_PATH_STYLE=true AWS_ACCESS_KEY_ID=key AWS_SECRET_ACCESS_KEY=store-secret-test WALG_LIBSODIUM_KEY="$(cat "$work/archive_key")" SYSTEM="$(cat "$work/system")" ARCHIVE="$(cat "$work/archive")"; }
# machine <name> <DO> [more environment…]: an update of the machine, with what it is to do. Two
# containers, as in compose.yaml.
machine() {
    local m=$1 what=$2 part command; shift 2
    # shellcheck disable=SC2046
    docker stop -t 80 $(both "$m") >/dev/null 2>&1 || true; keep_logs $(both "$m"); docker rm $(both "$m") >/dev/null 2>&1 || true
    for part in on watch; do
        command=(node.sh "$what"); [ $part = on ] || command=(watch.sh)
        # shellcheck disable=SC2046
        run -d --name "stage-$m-$part" --network "container:stage-$m" --stop-signal "$([ $part = on ] && echo SIGINT || echo SIGTERM)" --stop-timeout 80 --shm-size 256m -v "stage-disk-$m:/data" -v "stage-socket-$m:/run/postgresql" \
            $(secrets) -e MACHINE="$m" -e CA="$(base64 -w0 <"$work/keys/ca.crt")" -e CERTIFICATE="$(base64 -w0 <"$work/keys/$m.crt")" -e KEY="$(base64 -w0 <"$work/keys/$m.key")" \
            -e CHAT_PASSWORD -e POOL_PASSWORD=computer_pool-test -e OPERATOR_PASSWORD -e REPLICATION_PASSWORD -e SHARED_BUFFERS=128MB -e WATCH_EVERY=4 -e ARCHIVE_LATE=45 -e HEARTBEAT_URL=http://alarms.test:8000/$m -e POOL_HEARTBEAT_URL=http://alarms.test:8000/computers "$@" "$IMAGE" "${command[@]}"
    done
}
said() { grep -q "$2" < <(docker logs "stage-$1-on" 2>&1); }
ended() { said "$1" "^done: " || [ "$(docker inspect -f '{{.State.Running}}' "stage-$1-on")" = false ]; }
# made <name> <DO> [environment…]: one of the commands that end by themselves, and then `run`.
made() {
    local m=$1; machine "$@"
    until_ok 240 "$2 on $m" ended "$m"
    said "$m" "^done: " || { docker logs "stage-$m-on" 2>&1 | grep -v "^watch" | tail -5; fail "$2 on $m"; }
    docker logs "stage-$m-on" 2>&1 | sed -n 's/^done: system \([0-9]*\),.*/\1/p' >"$work/system"
    machine "$m" run
}
refused() { # <why> <name> <DO> [environment…]
    local why=$1 m=$2; shift; machine "$@"
    until_ok 120 "$2 on $m ends" ended "$m"
    said "$m" "$why" || { docker logs "stage-$m-on" 2>&1 | grep -v "^watch" | tail -5; fail "another reason than \"$why\""; }
}
sql() { docker exec -i "stage-$1-on" psql -U postgres -h /run/postgresql --no-psqlrc -XAtq -v ON_ERROR_STOP=1 "${@:2}"; }
operate() { (cd "$work" && PATH="$work/bin:$PATH" "$here/../operate.sh" "$@"); }
main() { cat "$work/main"; }
others() { local m; for m in a b c; do [ $m = "$(main)" ] || echo $m; done; }
# alarm <machine, or `computers`> <what it says>
alarm() { grep -qs "ALARM.*$2" "$work/alarms/$1"; }
well() { local m; for m in a b c; do [[ $(tail -1 "$work/alarms/$m") == *" well "* ]] || return 1; done; }
quiet() { [[ $(tail -1 "$work/alarms/computers") == *" well "* ]]; }
settled() { until_ok 200 "no machine that complains" well; }
# check [environment…]: what the fourth machine does.
check() { # shellcheck disable=SC2046
    docker run --rm --init --network stage-a --shm-size 256m --tmpfs /data:uid=999,size=3g $(secrets) "$@" "$IMAGE" check.sh once 2>&1; }

# --- The service, and a device that saves through it. ---

point_service() { # <settings that operate.sh gave>
    jq --rawfile ca "$work/keys/ca.crt" '. + {authority: $ca}' "$1" >"$work/settings.new"; mv "$work/settings.new" "$work/settings.json"; }
start_service() {
    rm -f "$work/end"; : >"$work/notes/saved"; keep_logs stage-service; docker rm -f stage-service >/dev/null 2>&1 || true
    local program; program=$(find "${SERVICE_TESTS:?}" -maxdepth 1 -name 'service-*' -executable -type f -printf '%T@ %f\n' | sort -n | tail -1 | cut -d' ' -f2)
    run -d --init --name stage-service --network stage-wan --ulimit nofile=16384 -v "$SERVICE_TESTS:/tests:ro" -v "$work:/work" -e SETTINGS=/work/settings.json -e END=/work/end -e NOTES=/work/notes/saved \
        -e DATABASE_PASSWORD=chat-test rust:1.98.1 "/tests/$program" --ignored --exact rehearsal::saves_without_a_pause --nocapture
}
service() {
    start_service
    until_ok 60 "the first saves" grep -q . "$work/notes/saved"
}
saved() { wc -l <"$work/notes/saved"; }
more_saved() { [ "$(saved)" -gt "$1" ]; }
# Does the device get an answer that something is saved?
saves_again() { local now; now=$(saved); until_ok "$1" "saves" more_saved $((now + 20)); }
# saves_nothing <seconds> <why> [since]: from now on, or since so many were saved.
saves_nothing() { [ $# -gt 2 ] || sleep 3; local now=${3:-$(saved)}; sleep "$1"; [ "$(saved)" = "$now" ] || fail "$(($(saved) - now)) saves were answered: $2"; }
# as <role> <database> <query>: over the network, as the service, the pool, a standby and the operator come.
as() {
    local key=''; [[ $1 =~ ^(chat|computer_pool)$ ]] || key="sslcert=/k/operator.crt sslkey=/k/operator.key"
    docker run --rm --network stage-wan -v "$work/keys:/k:ro" --user "$(id -u):$(id -g)" "$IMAGE" psql "host=$(address "$(main)" | sed 's/[.]/-5432s./') port=443 user=$1 dbname=$2 password=$1-test sslmode=verify-full sslnegotiation=direct sslrootcert=/k/ca.crt $key" -Atc "$3" 2>&1
}
all_well() { until_ok 60 "\`operate.sh status\` says that all is well" operate status; }
# No point may be recorded that nothing leads to: behind each there is a finished base backup of its timeline.
points_hold() {
    docker exec "stage-$(main)-on" bash -c '. lib.sh; n=0
        for point in $(store $ARCHIVE st ls progress | grep -oE "minute-[0-9]+"); do
            store $ARCHIVE st cat --decompress --decrypt "progress/$point.lz4" >/tmp/point; file=$(jq -er .file /tmp/point)
            base_before "$ARCHIVE" "${point#minute-}" "$((16#${file:0:8}))" >/dev/null || { echo "$point of timeline ${file:0:8} has no base"; exit 1; }
            n=$((n + 1))
        done; [ $n -gt 0 ]' || fail "a point was recorded too early"
    ok "behind every recorded point there is a base backup of its timeline"
}
count() { touch "$work/end"; until_ok 90 "the count" eval '[ "$(docker inspect -f "{{.State.Running}}" stage-service)" = false ]'; docker logs stage-service 2>&1 | grep -E "nothing was saved for|were answered" | sed 's/^/     /'; grep -q " 0 of them are missing" < <(docker logs stage-service 2>&1) || { docker logs stage-service 2>&1 | tail -15; fail "saves are missing"; }; }

begin() {
    step "The very first start"
    clear_stage; echo $store/one >"$work/archive"; : >"$work/system"; echo a >"$work/main"; set_stage
    for m in a b c; do disk $m; done
    refused "none is made by itself" a run -e SYSTEM=1; ok "an empty disk starts nothing by itself"
    made a first; until_ok 60 "Postgres" sql a -c 'select 1'
    for m in b c; do made $m copy -e PRIMARY="$(address a)" & done; wait
    settled; ok "one main machine, two standbys, a base backup and a first record in the archive"
    refused_x() { docker run --rm --network stage-b --tmpfs /data:uid=999 $(secrets) -e DO=first -e MACHINE=c -e CA=eA== -e CERTIFICATE=eA== -e KEY=eA== -e REPLICATION_PASSWORD=x "$@" 2>&1; }
    [[ $(refused_x "$IMAGE" node.sh first || true) == *"there is something in $store"* ]] || fail "a second first database"; ok "where there is any archive, no second first one"
    machine c run -e SYSTEM=7; until_ok 60 "the end" ended c; said c "not 7" || fail "another database is started"; machine c run; settled; ok "a disk with another database is not started"
    [[ $(check || true) == *"never made its tables"* ]] || fail "a database without tables is a good copy"; ok "a database that the service has never used is no copy"
    recorded() { docker exec stage-store ls /store/archive/db/one/progress | grep -q minute-; }; until_ok 90 "a first point in the archive" recorded
    unused() { docker run --rm --network stage-b --shm-size 256m --tmpfs /data:uid=999,size=3g --tmpfs /run/postgresql:uid=999 $(secrets) -e MACHINE=c -e CA=eA== -e CERTIFICATE=eA== -e KEY=eA== -e ARCHIVE=$store/unused -e FROM=$store/one -e TARGET="$(docker exec stage-store ls /store/archive/db/one/progress | grep -oE 'minute-[0-9]+' | sort -V | tail -1)" \
        -e CHAT_PASSWORD=x -e POOL_PASSWORD=x -e OPERATOR_PASSWORD=x -e REPLICATION_PASSWORD=x "$IMAGE" timeout -s INT 60 node.sh restore 2>&1; }
    said=$(unused || true); [[ $said == *"never made its tables"* && $said != *"done: "* ]] || fail "it is restored without the repairs: $said"; ok "nor is it restored as if it had been repaired"
    operate settings a >"$work/database.json"; point_service "$work/database.json"; service; saves_again 30; count
    as chat chat "$(cat "$here/fill.sql")" >"$work/why" || fail "$(cat "$work/why")"
    ok "the service has made the tables, and they are filled: $(sql a -d chat -c "select pg_size_pretty(pg_database_size('chat'))" </dev/null)"
    # What a restored copy is asked, here of the database itself.
    complete() { docker exec stage-a-on bash -c '. lib.sh; of_the_service' 2>&1; }
    said=$(complete) || fail "the tables are not taken for those of the service: $said"
    sql a -d chat -c 'drop index run_files_created'; [[ $(complete || true) == *"this is missing: "*run_files_created* ]] || fail "nobody misses an index"; sql a -d chat -c 'create index run_files_created on run_files (created_at)'
    sql a -d chat -c 'alter table guests rename to others'; [[ $(complete || true) == *"this is missing: "*guests* ]] || fail "nobody misses a table"; sql a -d chat -c 'alter table others rename to guests'
    sql a -d chat -c "insert into _sqlx_migrations (version, description, success, checksum, execution_time) values (9999, 'later', true, '', 0)"; [[ $(complete || true) == *"does not know migration 9999"* ]] || fail "a later release is taken for this one"; sql a -d chat -c 'delete from _sqlx_migrations where version = 9999'
    said=$(complete) || fail "$said"; ok "a table or an index that is missing is noticed by itself, and so is a release that the image does not know"
}
# A machine that is gone is replaced by a new one, with a new address and an empty disk.
replace() {
    local m=$1; lose_disk "$m"; disk "$m"
    local id new=$m$RANDOM; id=$(jq -r --arg m "$m" '.[$m].cvm' "$work/machines.json")
    jq --arg m "$m" --arg new "$new" '.[$m] = {cvm: "cvm-\($new)", address: "\($new).new.test"}' "$work/machines.json" >"$work/new.json"; mv "$work/new.json" "$work/machines.json"
    jq --arg old "$id" --arg m "$m" --arg new "$new" '.[$old] |= "\(split(" ")[0]) " | .["cvm-\($new)"] = "\($new) \($m)"' "$work/bin/platform.json" >"$work/new.json"; mv "$work/new.json" "$work/bin/platform.json"
    rm "$work/keys/$m".*; certificate "$m" "$(address "$m")"; door; until_ok 60 "the door" operate settings "$(main)"
    made "$m" copy -e PRIMARY="$(address "$(main)")"
}
# switch [without <other>]
switch() {
    local began=$SECONDS
    operate switch "$(main)" "$@" | sed 's/^/     /'
    now_main
    ok "the switch itself took $((SECONDS - began)) s"
}
now_main() {
    local main
    main=$(jq -r '.address' "$work/database.json"); main=$(jq -r --arg host "${main%-5432s*}" 'to_entries[] | select(.value.address | startswith($host + ".")).key' "$work/machines.json"); echo "$main" >"$work/main"
}

main_dies() {
    step "The main machine dies while chats are saved, and a standby takes its place"
    local old; old=$(main); service; saves_again 30
    die "$old"; saves_nothing 8 "the main machine is dead"; ok "nothing is saved meanwhile"
    for m in $(others); do until_ok 60 "the alarm" alarm "$m" "does not follow"; done; ok "the alarm rings"
    touch "$work/bin/silent"; if POWER_TRIES=3 operate switch "$old" >/dev/null 2>"$work/why"; then fail "it switches without knowing that $old is off"; fi; rm "$work/bin/silent"
    grep -q "Nothing was changed" "$work/why"; ok "while the platform does not say that the old one is off, nothing is switched"
    cp "$work/database.json" "$work/before.json"; switch; points_hold
    # The old machine comes back, by mistake. Whoever still has its address gets no answer.
    revive "$old"; until_ok 60 "the old one" sql "$old" -c 'select 1'
    saves_nothing 12 "the old main machine is back"; ok "the old one comes back, and answers no save"
    jq -s '.[0] + {address: .[1].address}' "$work/database.json" "$work/before.json" >"$work/mixed.json"; point_service "$work/mixed.json"; saves_nothing 6 "it is another database"; ok "the service with the new settings refuses the old machine"
    die "$old"; point_service "$work/database.json"; saves_again 60; ok "the service goes on with $(main)"
    replace "$old"; settled; all_well; saves_again 30
    # As if only the address had been changed in the list. The machine from before is off.
    cp "$work/machines.json" "$work/right.json"; jq --arg m "$(main)" --arg id "$(jq -r 'to_entries[] | select(.value | endswith(" ")).key' "$work/bin/platform.json" | tail -1)" '.[$m].cvm = $id' "$work/right.json" >"$work/machines.json"
    if operate switch "$(main)" >/dev/null 2>"$work/why"; then fail "it takes an old machine for the main one"; fi
    grep -q "is the app" "$work/why"; mv "$work/right.json" "$work/machines.json"; saves_again 30; ok "an id that does not belong to the address stops a switch before anything is stopped"
    count; points_hold; ok "a new machine has taken the place of $old"
}
standbys_die() {
    step "One standby dies, then both, and somebody cuts a waiting save off"
    local one two; read -r one two <<<"$(others | tr '\n' ' ')"; service; saves_again 30
    die "$one"; saves_again 40; ok "saving goes on without $one"
    die "$two"; saves_nothing 40 "there is no standby"; ok "without both nothing is answered, also after the service's longest time for a transaction"
    local cut before who
    for who in "chat chat" "chat postgres" "operator postgres" "operator chat"; do
        for cut in pg_cancel_backend pg_terminate_backend; do [[ $(as ${who% *} ${who#* } "select $cut(pid) from pg_stat_activity where wait_event = 'SyncRep'") =~ "permission denied for function"|"no pg_hba.conf entry"|"is not permitted" ]] || fail "$who may $cut"; done
    done; ok "nobody who can come from outside may cut a waiting save off"
    # The superuser inside the machine, whom nobody reaches, still could.
    before=$(saved); cut=$(sql "$(main)" -c "select count(pg_cancel_backend(pid)) from pg_stat_activity where wait_event = 'SyncRep' and usename = 'chat' and query ~* 'commit'")
    [ "$cut" -gt 0 ] || fail "there was no waiting save to cut off"; echo "     $cut waiting saves are cut off"
    saves_nothing 15 "a wait was cut off" "$before"; ok "what was cut off is not answered as saved, neither then nor when it is sent again"
    machine "$(main)" run; saves_nothing 15 "the main machine was started anew"; ok "nor after a new start, which shows what no standby has"
    revive "$one"; revive "$two"; saves_again 90; settled; count
}
network_is_cut() {
    step "The network of the main machine is cut"
    local old; old=$(main); service; saves_again 30; unplug "$old"
    saves_nothing 15 "the main machine is cut off"
    local other m; other=$(others)
    for m in $other; do docker exec "stage-$m-on" mv /tmp/keys/passfile /tmp/keys/away; done
    if FOLLOW_TRIES=5 operate switch "$old" >"$work/why" 2>&1; then fail "a switch is done though nobody follows"; fi
    grep -q "DOES NOT FOLLOW" "$work/why" || fail "$(cat "$work/why")"; now_main
    if operate status >"$work/why" 2>&1; then fail "all is well without a standby"; fi
    grep -q "FOLLOWS NOBODY" "$work/why"; ok "a standby that does not follow stops the switch, and shows"
    for m in $other; do docker exec "stage-$m-on" mv /tmp/keys/away /tmp/keys/passfile; done
    operate follow "$(others | grep -v "$old")" | sed 's/^/     /'; ok "and it follows when it is told again"
    plug_in "$old"; point_service "$work/database.json"; saves_again 60; replace "$old"; settled; all_well; count; ok "$(main) has taken over"
}
two_are_lost() {
    step "The main machine and a standby are gone for good"
    local old other last; old=$(main); read -r other last <<<"$(others | tr '\n' ' ')"; service; saves_again 30; count
    die "$old"; die "$other"
    if operate switch "$old" >/dev/null 2>"$work/why"; then fail "it switches without having asked $other"; fi
    grep -q "$other does not say" "$work/why"; [ "$(sql "$last" -c 'select pg_is_in_recovery()')" = t ]; ok "nothing is switched while a standby may have more than the other one"
    switch without "$other"; point_service "$work/database.json"; replace "$other"; replace "$old"; settled; all_well; service; saves_again 60; count; ok "$(main) goes on, and has two new standbys"
}
# The one standby has all that was answered as saved, and has just started. The other one lacks the last of it.
better_one_restarts() {
    step "The main machine and the better standby go down, and $1"
    local how=$2 old better other i before; old=$(main); read -r better other <<<"$(others | tr '\n' ' ')"; service; saves_again 30
    # It answers questions as soon as its files are consistent: here early, as it writes none out meanwhile.
    sql "$better" -c 'alter system set bgwriter_lru_maxpages = 0' -c 'select pg_reload_conf()' >/dev/null
    sql "$old" -d chat -c 'alter system set autovacuum = off' -c 'select pg_reload_conf()' -c 'vacuum (freeze, analyze)' >/dev/null
    sql "$old" -c checkpoint; sleep 2; sql "$better" -c checkpoint
    for i in 1 2 3 4 5 6; do
        sql "$old" -c "select pg_logical_emit_message(true, 'filler', string_agg(md5(random()::text), '')) from generate_series(1, 500000)" >/dev/null
        [ "$i" != 3 ] || { sleep 2; docker network disconnect "stage-$other" stage-door; sleep 1; }
    done
    saves_again 60; die "$old"; die "$better"; plug_in "$other"; before=$(saved); archive "$how"
    if [ "$how" = slow ]; then
        # It takes its time to read its own disk. In the stage that is otherwise done too fast to be seen.
        printf '#!/bin/sh\nsleep 6\nexit 1\n' >"$work/slowly.sh"; chmod 755 "$work/slowly.sh"
        machine "$better" run -v "$work/slowly.sh:/usr/local/share/chat-database/own-first.sh:ro"
        until_ok 90 "$better answers" sql "$better" -c 'select 1'
        if REST_TRIES=2 operate switch "$old" >"$work/why" 2>&1; then fail "it switches though $better does not know yet what it has: $(cat "$work/why")"; fi
        grep -q "has not read its own disk" "$work/why" || fail "another reason: $(cat "$work/why")"
        [ "$(sql "$better" -c 'select pg_is_in_recovery()')$(sql "$other" -c 'select pg_is_in_recovery()')" = tt ]; ok "while $better is still reading its own disk, nothing is switched"
    fi
    machine "$better" run; until_ok 90 "$better answers" sql "$better" -c 'select 1'
    switch; [ "$(main)" = "$better" ] || fail "$other is the main machine, and lacks what was answered"; ok "$better is the main machine, which has every save"
    point_service "$work/database.json"; saves_again 90; archive well; sql "$better" -c 'alter system reset bgwriter_lru_maxpages' -c 'select pg_reload_conf()' >/dev/null; replace "$old"; settled; all_well; count; ok "all $before saves from before are there, and $better goes on"
}
archive_is_slow() { better_one_restarts "the archive is slow" slow; }
archive_hangs() { better_one_restarts "the archive does not answer at all" hangs; }
disk_is_full() {
    step "The disk of the main machine is full"
    service; : >"$work/alarms/$(main)"; docker exec "stage-$(main)" sh -c 'head -c $(($(df --output=avail -B1 /data | tail -1) * 9 / 10)) /dev/zero >/data/filler'
    until_ok 40 "the alarm" alarm "$(main)" "% full"; ok "the alarm rings before"
    docker exec "stage-$(main)" sh -c 'cat /dev/zero >>/data/filler' 2>/dev/null || true; sleep 20
    docker exec "stage-$(main)" rm /data/filler; revive "$(main)"
    saves_again 120; settled; count
}
archive_is_away() {
    step "The store cannot be reached"
    service; : >"$work/alarms/$(main)"; archive hangs; saves_again 20; ok "chats are saved all the same"
    until_ok 150 "the alarm" alarm "$(main)" "the archive is"; ok "the alarm rings"
    # A standby that loses the main machine looks for more in the archive.
    local m how; for how in refuses hangs; do
        archive $how; for m in $(others); do unplug "$m"; done; saves_nothing 25 "no standby is there"; for m in $(others); do plug_in "$m"; done
        saves_again 90; ok "the archive $how: both standbys lose the main machine, and come back"
    done
    archive well; settled; count; check | sed 's/^/     /'; ok "the archive has caught up"
}
update() {
    step "All three machines are updated, the main one last and in its place"
    service; for m in $(others) "$(main)"; do machine "$m" run; settled; all_well; done; saves_again 30; count
    [ "$(as chat chat 'select 1')" = 1 ]; NEW_PASSWORD=another-one operate password "$(main)" chat >/dev/null
    [ "$(as chat chat 'select 1' || true)" != 1 ] || fail "the old password is still good"
    if NEW_PASSWORD=short-1 operate password "$(main)" chat >/dev/null 2>&1; then fail "a password of 7 letters is taken"; fi
    if NEW_PASSWORD=another-one operate password "$(others | head -1)" chat >/dev/null 2>&1; then fail "a standby takes a password"; fi
    NEW_PASSWORD=chat-test operate password "$(main)" chat >/dev/null; [ "$(as chat chat 'select 1')" = 1 ]; ok "the service's password is changed without a shell on the machine"
}
restore() {
    step "Somebody deletes chats by mistake: back to the moment before"
    local old=$store/one point; old=$(cat "$work/archive"); service; saves_again 30; count
    sql "$(main)" -d chat -f - <"$here/fingerprint.sql" >"$work/before"
    sleep 12; point=$(docker exec "stage-$(main)-on" bash -c '. lib.sh; store $ARCHIVE st ls progress' | grep -oE 'minute-[0-9]+' | sort -V | tail -1); cp "$work/notes/saved" "$work/notes/before"
    sql "$(main)" -d chat -c 'delete from vaults' -c 'drop table blobs'; sleep 15
    for m in a b c; do lose_disk $m; disk $m; done
    echo "$store/restored-$SECONDS" >"$work/archive"
    refused "is not reached" a restore -e FROM="$old" -e TARGET=minute-4000000000; refused "no base backup had ended" a restore -e FROM="$old" -e TARGET=2026-01-01T00:00:00Z
    refused "the target is" a restore -e FROM="$old" -e TARGET=latest; ok "a target that was never there, or is none, is refused"
    refused "this is the archive of" a restore -e FROM="$old" -e TARGET="$point" -e SYSTEM=7000000000000000007; ok "nor is the archive of another database taken over"
    # One file in the middle is missing. All after it are there.
    docker exec stage-store sh -c 'cd /store/archive/db/'"${old##*/}"'/wal_005 && ls | grep -v history | sort | tail -n 4 | head -1 >/tmp/gone && mv "$(cat /tmp/gone)" /tmp/'
    refused "is not reached" a restore -e FROM="$old" -e TARGET="$(docker exec stage-store ls "/store/archive/db/${old##*/}/progress" | grep -oE 'minute-[0-9]+' | sort -V | tail -1)"; ok "a gap on the way is no end"
    docker exec stage-store sh -c 'mv "/tmp/$(cat /tmp/gone)" /store/archive/db/'"${old##*/}"'/wal_005/'
    local began=$SECONDS; echo a >"$work/main"; made a restore -e FROM="$old" -e TARGET="$point"; until_ok 60 "Postgres" sql a -c 'select 1'; ok "the database is back after $((SECONDS - began)) s"
    for m in b c; do made $m copy -e PRIMARY="$(address a)" & done; wait; settled; ok "and has two standbys after $((SECONDS - began)) s"
    sql a -d chat -f - <"$here/fingerprint.sql" >"$work/after"
    local kept; kept="$(sed -n 's/^-- As they were: \(.*\)[.]$/\1/p' "$here/../../deploy/after-restore.sql" | tr -d ,) blobs"
    for t in $kept; do [ "$t" = run_files ] || grep -q "^$t|" "$work/before" || fail "there was nothing in $t"; diff <(grep "^$t|" "$work/before") <(grep "^$t|" "$work/after") >/dev/null || fail "$t is not as it was"; done
    ok "every message, file and key is as it was ($(grep -cE "^(${kept// /|})[|]" "$work/after") rows of $(wc -w <<<"$kept") tables)"
    [ "$(sql a -d chat -c 'select (select count(*) from vaults where purged_seq <> seq or seq < 1e12) + (select count(*) from shares where ended_at is null) + (select count(*) from draining)')" = 0 ] || fail "the repairs were not made"
    start_service; until_ok 60 "the service tries" eval 'docker logs stage-service 2>&1 | grep "the service does not start"'; saves_nothing 5 "the settings are of the database before"; operate settings a >"$work/database.json"; point_service "$work/database.json"; saves_again 60; count; ok "the service takes it with its new settings, and only then"
    check | sed 's/^/     /'
}
# start_pool [timeline]
start_pool() {
    docker rm -f stage-pool >/dev/null 2>&1 || true
    jq --argjson timeline "${1:-null}" '{database: (. + if $timeline then {timeline: $timeline} else {} end), pool: {app: ("0" * 40), template: "00000000-0000-4000-8000-000000000000", release: ("0" * 64), name: "computer", ready: 1, max: 2, dollars_per_day: 1, dollars_per_hour: 0.1}}' "$work/settings.json" >"$work/pool.json"; chmod 644 "$work/pool.json"
    run -d --name stage-pool --network stage-wan -v "$work/pool.json:/settings.json:ro" -e DATABASE_PASSWORD=computer_pool-test -e PHALA_CLOUD_API_KEY=platform-key-test "$POOL_IMAGE" /settings.json
}
pool_says() { grep -q "$1" < <(docker logs stage-pool 2>&1); }
computers() {
    step "The program that makes the computers for agents"
    point_service "$work/database.json"; [[ $(as computer_pool chat 'select from pool_machines' || true) == *"permission denied"* ]] || fail "it may read before anybody allows it"
    ok "without \`operate.sh pool\` it may do nothing"
    operate pool "$(main)" | sed 's/^/     /'
    start_pool; until_ok 30 "it works" pool_says " works"; pool_says "the round broke off" || until_ok 60 "a round" pool_says "the round broke off"; ok "it reaches the database as the service does, and works as far as it can without the platform"
    local said; said=$(sql "$(main)" -d chat -c "select string_agg(relname, ' ' order by relname) from pg_class where relnamespace = 'public'::regnamespace and case relkind when 'S' then has_sequence_privilege('computer_pool', oid, 'usage, select, update') else has_any_column_privilege('computer_pool', oid, 'select, insert, update, references') or has_table_privilege('computer_pool', oid, 'delete, truncate, trigger') end")
    [ "$said" = "pool_computers pool_days pool_machines pool_numbers" ] || fail "it has rights on $said"
    for said in "select from vaults" "select from computers" "update pool_computers set address = address" "create table mine ()" "create temporary table mine ()" "select pg_terminate_backend(1)"; do [[ $(as computer_pool chat "$said" || true) == *"permission denied"* ]] || fail "it may $said"; done
    [[ $(as computer_pool postgres 'select 1' || true) == *"no pg_hba.conf entry"* ]] || fail "it gets into another database"; ok "it sees its own notes and which computers are taken, and nothing else"
    start_pool 99; until_ok 30 "a refusal" pool_says "this is another database than the settings name"; if pool_says " works"; then fail "it works with another database"; fi; ok "with the settings from before a switch it does nothing"
    keep_logs stage-pool; docker rm -f stage-pool >/dev/null
    # What the main machine makes of its notes. First all its machines are gone, as at the limit of a day.
    [ "$(sql "$(main)" -d chat -c "select count(*) from pool_machines where state <> 'gone'")" = 0 ] || fail "there are machines"
    : >"$work/alarms/$(main)"; : >"$work/alarms/computers"; sql "$(main)" -d chat -c "create table aside as select * from computers where vault_id is null; delete from computers where vault_id is null; update pool_days set counted_at = now() - interval '1 day' where day >= current_date"
    for said in "has done nothing for 20 minutes" "no computer is free"; do until_ok 60 "the alarm: $said" alarm computers "$said"; done; ok "the alarm rings if it is silent and if none is free, with every machine gone"
    sql "$(main)" -d chat -c "insert into pool_machines (name, app, state, machine, asked_at, retired_at, failed_at) select 'computer-' || i, 'app', 'retiring', i, now() - interval '1 hour', now() - interval '40 minutes', now() - interval '40 minutes' from generate_series(1, 5) i"
    for said in "one computer after the other fails" "is still there"; do until_ok 60 "the alarm: $said" alarm computers "$said"; done; ok "it rings if they fail, and if they do not go"
    sql "$(main)" -d chat -c "delete from pool_machines where app = 'app'; insert into computers select * from aside; drop table aside"
    operate pool "$(main)" off | sed 's/^/     /'; [[ $(as computer_pool chat 'select from pool_machines' || true) == *"permission denied"* ]] || fail "it still has rights"
    until_ok 60 "quiet" quiet; ok "after \`operate.sh pool … off\` it is quiet"
    if grep -q computer "$work/alarms/$(main)"; then fail "the alarm of the database rings for them"; fi; ok "the alarm of the database says nothing of it"
}
archive_is_checked() {
    step "The machine that checks the archive"
    check | sed 's/^/     /'
    [[ $(check -e SYSTEM=1 || true) == *"not of 1"* ]] || fail "the archive of another database is taken"; ok "the archive of another database is none"
    [[ $(check -e WALG_LIBSODIUM_KEY="$(openssl rand -hex 32)" -e STORE_TIME=20 || true) != *"is restored"* ]] || fail "another key reads it"; ok "another key reads nothing"
}

# Whoever reads the logs of a machine, of the service or of the store finds none of our secrets.
no_secrets() {
    step "The logs of everything that ran"
    # shellcheck disable=SC2046
    keep_logs $(docker ps -a --filter label=stage --format '{{.Names}}')
    # Of a key its first two lines. In the third there is only its public half, which certificates have too.
    { printf '%s\n' chat-test computer_pool-test platform-key-test operator-test replication-test another-one short-1 store-secret-test; cat "$work/archive_key"; echo; for key in "$work"/keys/*.key; do base64 -w0 <"$key"; echo; grep -v -- ----- "$key" | head -2; done; } | grep . | sort -u >"$work/secrets"
    [ "$(wc -l <"$work/secrets")" -gt 12 ] && grep -qs 'started streaming WAL' "$work"/logs/* || fail "there is nothing to search"
    if grep -lFf "$work/secrets" "$work"/logs/*; then fail "a secret is in these logs"; fi
    ok "no password or key is in $(cat "$work"/logs/* | wc -l) lines of $(find "$work/logs" -type f | wc -l) logs"
}

[ "${CONTINUE:-}" = yes ] || begin
[ $# -gt 0 ] || set -- main_dies standbys_die network_is_cut two_are_lost computers archive_is_slow archive_hangs disk_is_full archive_is_away update archive_is_checked restore
for one in "$@"; do "$one"; done
no_secrets
step "Done"
