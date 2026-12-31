#!/bin/sh
# Runs the tests in the computer's own image: real gVisor boxes, no network, and a
# disk that nobody can write to. The container gets no more of this machine than
# gVisor needs.
#   docker buildx build --target computer -f services/computer/deploy/Dockerfile -t phala-computer:base .
#   services/computer/tests/run.sh <test program> <its target folder or volume>:<the same path> [test arguments]
set -eu
program=$1 target=$2
shift 2
exec docker run --rm --init --read-only --network none \
  --memory 4g --memory-swap 4g --cpus 4 --pids-limit 2000 \
  --cap-add SYS_ADMIN --cap-add SYS_PTRACE \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  --volume /etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro \
  --tmpfs /run --tmpfs /tmp \
  --tmpfs /workspace:size=1g,uid=1000,gid=1000,mode=0755,nosuid,nodev \
  --volume "$target:ro" --entrypoint "$program" "${COMPUTER_IMAGE:-phala-computer:base}" \
  --test-threads 1 "$@"
