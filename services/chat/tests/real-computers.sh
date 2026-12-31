#!/bin/sh
# Runs the chat service against two real computers (`services/computer`). Only their
# chips are stand-ins. All of it is in containers on a network without a way out.
#   docker buildx build --target computer -f services/computer/deploy/Dockerfile -t phala-computer:base .
#   cd services/computer && cargo build --features stand-ins
#   cd services/chat && cargo test --no-run
#   tests/real-computers.sh <test program> <phala-computer> <their target folder or volume>:<the same path>
set -eu
tests=$1 computer=$2 target=$3
name=real-computers-$$
image=${COMPUTER_IMAGE:-phala-computer:base}
shared=$(mktemp -d)
mkdir "$shared/computer-1" "$shared/computer-2"
clean() {
  docker rm -f "$name-1" "$name-2" "$name-db" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  docker run --rm --volume "$shared:/shared" --entrypoint find "$image" /shared -mindepth 1 -delete
  rmdir "$shared"
}
trap clean EXIT
docker network create --internal "$name" >/dev/null
docker run -d --name "$name-db" --network "$name" --network-alias db \
  -e POSTGRES_PASSWORD=test --tmpfs /var/lib/postgresql postgres:18 >/dev/null
for n in 1 2; do
  docker run -d --name "$name-$n" --init --read-only --network "$name" --network-alias "computer-$n" \
    --memory 4g --memory-swap 4g --cpus 2 --pids-limit 2000 \
    --cap-add SYS_ADMIN --cap-add SYS_PTRACE \
    --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
    --volume /etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro \
    --tmpfs /run --tmpfs /tmp --volume "$shared/computer-$n:/run/guest" \
    --tmpfs /workspace:size=1g,uid=1000,gid=1000,mode=0755,nosuid,nodev \
    --volume "$target:ro" --entrypoint sh "$image" -c '
      until [ -S /run/guest/dstack.sock ]; do sleep 0.2; done
      ln -s /run/guest/dstack.sock /run/dstack.sock
      exec "$0"' "$computer" >/dev/null
done
until docker exec "$name-db" pg_isready -q -h 127.0.0.1; do sleep 0.3; done
docker run --rm --init --network "$name" --cpus 4 --volume "$target:ro" --volume "$shared:/shared" \
  --volume /etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro \
  -e COMPUTERS=/shared -e DATABASE_URL=postgres://postgres:test@db/postgres \
  --entrypoint "$tests" "$image" \
  --ignored --nocapture --exact computer::real_computers_do_what_the_stand_ins_do || {
  docker logs "$name-1" 2>&1 | tail -20
  docker logs "$name-2" 2>&1 | tail -20
  exit 1
}
