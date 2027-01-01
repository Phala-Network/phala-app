#!/usr/bin/env bash
# What compose.yaml runs on a machine, in one container: each part starts again when it ends.
# A kill of the container takes all of it at once, as when a machine loses its power.
part() {
    local name=$1; shift
    trap 'kill -TERM $! 2>/dev/null; wait $!; exit' TERM
    while true; do
        "$@" > >(sed -u "s/^/$name: /") 2>&1 &
        wait $!
        sleep 2
    done
}
part vote node.sh etcd & vote=$!
part database node.sh & database=$!
part watch watch.sh & watch=$!
# As Compose stops them: what depends on the vote goes first.
trap 'kill -TERM $watch $database; wait $watch $database; kill -TERM $vote; wait; exit' TERM
wait
