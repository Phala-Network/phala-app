#!/usr/bin/env bash
# Runs the chat in the native app, and the whole desktop app, against the real chat
# service on this machine, where nothing else may run: a container or a runner of CI.
#
#   DATABASE_URL=postgres://... run.sh
#
# Needs an empty database, nsh, Rust, Node and what GTK needs. As anybody but root it
# also needs what desktop.sh says.
set -euo pipefail
cd "$(dirname "$0")/../../.."
native=tests/chat/native
run=$PWD/.nsh/run
mkdir -p "$run"
rm -f "$run"/*.json
trap 'kill $(jobs -p) 2>/dev/null || true; wait' EXIT

cargo build --quiet --locked --manifest-path tests/chat/Cargo.toml
stand_in=${CARGO_TARGET_DIR:-../../services/chat/target}/debug/chat-stand-in
"$stand_in" "$run/settings.json" http://localhost:8123 >"$run/ready" 2>"$run/service.log" &
until grep -q ready "$run/ready"; do
  kill -0 $! 2>/dev/null || { cat "$run/service.log"; exit 1; }
  sleep 0.3
done
node tests/chat/settings.mjs "$run"
node tests/chat/serve.mjs "$run" 8123 &

node "$native/stage.mjs" "$run/service.json"
token=sk-native-$RANDOM$RANDOM
(cd .nsh/chat-native && CHAT_TEST_ROOT=$run/hardware.json \
  CHAT_TEST_SIGN_IN="{\"account\":\"phala-test\",\"paying\":\"test\",\"held\":[{\"payer\":\"test\",\"credential\":{\"issuer\":\"phala\",\"token\":\"$token\"}}]}" \
  nsh test native.test.ts)
"$native/desktop.sh" "$run/web.json" "$run/hardware.json"
