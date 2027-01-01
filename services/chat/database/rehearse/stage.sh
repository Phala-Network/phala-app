# shellcheck shell=bash
# The stage of run.sh: three machines in three places, a store for the archive, and someone who
# takes the alarms, all in containers of this name. Nothing reaches the outside.
#
# A place has a network of its own, and one door to the others: a router that passes TLS on by
# the name in it, as the platform's gateway does.
name=${STAGE:-chat-stage}
image=${IMAGE:-phala-chat-database:test}
work=${WORK:?a directory}
machines='{"a":"aaaa.west.test","b":"bbbb.east.test","c":"cccc.middle.test"}'
app() { jq -r --arg m "$1" '.[$m] | split(".")[0]' <<<"$machines"; }
domain() { jq -r --arg m "$1" '.[$m] | sub("^[^.]*."; "")' <<<"$machines"; }

fail() { echo "FAIL $*" >&2; exit 1; }
ok() { echo "ok   $*"; }
step() { printf '\n== %s  (%s s)\n' "$*" "$SECONDS"; }
# until_ok <seconds> <what> <command…>
until_ok() { local end=$((SECONDS + $1)) what=$2; shift 2; until "$@" >/dev/null 2>&1; do [ $SECONDS -lt $end ] || fail "not in time: $what"; sleep 1; done; }

clear_stage() {
    docker ps -aq --filter "label=stage=$name" | xargs -r docker rm -fv >/dev/null 2>&1 || true
    docker volume ls -q --filter "label=stage=$name" | xargs -r docker volume rm -f >/dev/null 2>&1 || true
    docker network ls -q --filter "label=stage=$name" | xargs -r docker network rm >/dev/null 2>&1 || true
}
run() { docker run --label "stage=$name" "$@"; }

set_stage() {
    mkdir -p "$work/keys" "$work/notes" "$work/alarms"; chmod -R a+rwX "$work"
    echo "$machines" >"$work/keys/machines.json"
    docker run --rm --user "$(id -u):$(id -g)" -v "$work/keys:/k" "$image" certificates.sh /k /k/machines.json >/dev/null
    cp "$work/keys/ca.crt" "$work/ca.crt"; chmod a+r "$work/ca.crt"
    docker network create --label "stage=$name" --internal "$name-wan" >/dev/null
    run -d --name "$name-store" --network "$name-wan" --network-alias store --tmpfs /store:uid=999,size=4g --entrypoint sh rclone/rclone:1 \
        -c 'mkdir -p /store/archive && exec rclone serve s3 --addr :9000 --auth-key key,secret --vfs-cache-mode writes --dir-cache-time 1s --cache-dir /tmp /store' >/dev/null
    run -d --user "$(id -u):$(id -g)" --name "$name-alarms" --network "$name-wan" --network-alias alarms -v "$here:/here:ro" -v "$work/alarms:/alarms" --entrypoint python3 "$image" /here/alarms.py >/dev/null
    run -d --init --name "$name-client" --network "$name-wan" --shm-size 256m -v "$here:/here:ro" -v "$work:/work" --tmpfs /data:uid=999,size=3g -e MACHINES="$machines" -e CHAT_PASSWORD=chat-test \
        -e ARCHIVE=s3://archive/db -e AWS_ENDPOINT=http://store:9000 -e AWS_S3_FORCE_PATH_STYLE=true -e AWS_ACCESS_KEY_ID=key -e AWS_SECRET_ACCESS_KEY=secret "$image" sleep infinity >/dev/null
    for m in a b c; do
        docker network create --label "stage=$name" --internal "$name-$m" >/dev/null
        router $m
    done
}
router() {
    local m=$1 aliases=(--network-alias s3 --network-alias alarms.test) own=() o p
    for o in a b c; do for p in 2379 2380 5432 8008; do
        aliases+=(--network-alias "$(app $o)-${p}s.$(domain $o)")
        [ $o != "$m" ] || own+=(--alias "$(app $o)-${p}s.$(domain $o)")
    done; done
    {
        printf 'defaults\n mode tcp\n timeout connect 5s\n timeout client 10m\n timeout server 10m\nresolvers d\n parse-resolv-conf\n hold valid 1s\n'
        printf 'frontend tls\n bind :443\n tcp-request inspect-delay 5s\n tcp-request content accept if { req.ssl_hello_type 1 }\n'
        for o in a b c; do
            if [ $o = "$m" ]; then for p in 2379 2380 5432 8008; do printf ' use_backend own-%s if { req.ssl_sni -i %s }\n' $p "$(app $o)-${p}s.$(domain $o)"; done
            else printf ' use_backend to-%s if { req.ssl_sni -m end -i .%s }\n' $o "$(domain $o)"; fi
        done
        for p in 2379 2380 5432 8008; do printf 'backend own-%s\n server s machine-%s:%s resolvers d init-addr none\n' $p "$m" $p; done
        for o in a b c; do [ $o = "$m" ] || printf 'backend to-%s\n server s router-%s:443 resolvers d init-addr none\n' $o $o; done
        printf 'listen s3\n bind :9000\n server s store:9000 resolvers d init-addr none\nlisten alarms\n bind :8000\n server s alarms:8000 resolvers d init-addr none\n'
    } >"$work/router-$m.cfg"
    printf '%s ' "${own[@]}" >"$work/own-$m"
    run -d --name "$name-router-$m" --network "$name-$m" "${aliases[@]}" --sysctl net.ipv4.ip_unprivileged_port_start=0 -v "$work/router-$m.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro" haproxy:3.2 >/dev/null
    plug_in $m
}
plug_in() { # shellcheck disable=SC2046
    docker network connect --alias "router-$1" $(cat "$work/own-$1") "$name-wan" "$name-router-$1"; }
unplug() { docker network disconnect "$name-wan" "$name-router-$1"; }

# machine <name>: its disk and its address, which outlive what runs on it.
machine() {
    docker volume create --label "stage=$name" --driver local --opt type=tmpfs --opt device=tmpfs --opt o=size=${DISK:-5g},uid=999,gid=999,mode=700 "$name-disk-$1" >/dev/null
    docker volume create --label "stage=$name" --driver local --opt type=tmpfs --opt device=tmpfs --opt o=size=1m,uid=999,gid=999,mode=770 "$name-socket-$1" >/dev/null
    run -d --init --name "$name-$1" --network "$name-$1" --network-alias "machine-$1" -v "$name-disk-$1:/data" -v "$name-socket-$1:/run/postgresql" --entrypoint sleep "$image" infinity >/dev/null
}
# start <name> [more environment…]
start() {
    local m=$1; shift
    local e=(-e MACHINE=$m -e MACHINES="$machines" -e GENERATION="${GENERATION:-1}" -e CA="$(base64 -w0 <"$work/keys/ca.crt")" -e CERTIFICATE="$(base64 -w0 <"$work/keys/$m.crt")" -e KEY="$(base64 -w0 <"$work/keys/$m.key")"
        -e CHAT_PASSWORD=chat-test -e REPLICATION_PASSWORD=replication-test -e ARCHIVE=s3://archive/db -e AWS_ENDPOINT=http://s3:9000 -e AWS_S3_FORCE_PATH_STYLE=true
        -e AWS_ACCESS_KEY_ID=key -e AWS_SECRET_ACCESS_KEY=secret -e WALG_LIBSODIUM_KEY="$archive_key" -e SHARED_BUFFERS=128MB -e WATCH_EVERY=5 -e HEARTBEAT_URL=http://alarms.test:8000/$m "$@")
    run -d --init --name "$name-$m-on" --network "container:$name-$m" --stop-timeout 90 --shm-size 256m -v "$name-disk-$m:/data" -v "$name-socket-$m:/run/postgresql" -v "$here:/here:ro" "${e[@]}" "$image" bash /here/machine.sh >/dev/null
}
die() { docker kill -s KILL "$name-$1-on" >/dev/null; }
revive() { docker start "$name-$1-on" >/dev/null; }
take_down() { docker stop "$name-$1-on" >/dev/null; docker rm "$name-$1-on" >/dev/null; }
# lose <machine>: with its disk.
lose() { docker rm -f "$name-$1-on" "$name-$1" >/dev/null; docker volume rm "$name-disk-$1" "$name-socket-$1" >/dev/null; }
# said <machine> <vote, database or watch> <pattern>
said() { docker logs "$name-$1-on" 2>&1 | grep "^$2: " | grep -q "$3"; }

on() { docker exec -i "$name-$1-on" "${@:2}"; }
sql() { on "$1" psql --no-psqlrc -XAtq -v ON_ERROR_STOP=1 -U postgres "${@:2}"; }
state() { on "$1" curl -s --max-time 3 --cacert /tmp/keys/ca.crt "https://$(app "$1")-8008s.$(domain "$1")/cluster"; }
# Who leads, by what the machines say themselves.
leader() { local m; for m in a b c; do [ "$(sql $m -c 'select pg_is_in_recovery()' 2>/dev/null </dev/null)" != f ] || { echo $m; return; }; done; return 1; }
followers() { [ "$(sql "$(leader)" -c "select count(*) from pg_stat_replication where state = 'streaming' and (select count(*) from pg_stat_replication where sync_state = 'sync') = 1")" = "${1:-2}" ]; }
others() { local m; for m in a b c; do [ $m = "$1" ] || echo $m; done; }
archived() { [ "$(sql "$(leader)" -c "select last_archived_time > now() - interval '90 s' and (last_failed_time is null or last_failed_time < last_archived_time) from pg_stat_archiver")" = t ]; }

# writers <name of the notes> <machines it may ask>: from outside.
writers() { docker exec -d "$name-client" python3 /here/writer.py "$2" "/work/notes/$1"; }
end_writers() { docker exec "$name-client" sh -c 'pkill -TERM -f "notes/$1$"; while pgrep -f "notes/$1$" >/dev/null; do sleep 0.3; done' _ "$1" || true; }
# The same on the machine itself, which a cut does not separate from it.
writers_beside() { docker exec -d -e WRITE_TO=/tmp/beside "$name-$1-on" python3 /here/writer.py "$1" /tmp/beside; }
end_writers_beside() { docker exec "$name-$1-on" sh -c 'pkill -TERM -f "here/writer.py"; while pgrep -f "here/writer.py" >/dev/null; do sleep 0.3; done' || true; docker cp -q "$name-$1-on:/tmp/beside" "$work/notes/beside"; }
count() { docker exec "$name-client" python3 /here/writer.py count "${@/#//work/notes/}"; }
check() { docker exec -e MAX_AGE="${MAX_AGE:-900}" -e FETCH_TIME="${FETCH_TIME:-7200}" -e WALG_LIBSODIUM_KEY="${KEY_OF_ARCHIVE:-$archive_key}" "$name-client" check.sh once; }
alarm() { grep -qs "$2" "$work/alarms/$1"; }
