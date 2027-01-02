#!/usr/bin/env bash
# Runs the web app in a browser against the real chat service, all in containers
# that share one private network: Postgres, `chat-stand-in` and the browser.
#
#   apps/desktop/tests/chat/run.sh [part of a test's name]
#   apps/desktop/tests/chat/run.sh --build
#   apps/desktop/tests/chat/run.sh --run <browser> [Playwright arguments]
#
# CHAT_IMAGE needs nsh, git, npm and Playwright with its browsers. The Rust build
# and downloads stay in the volumes chat-cargo, chat-git and CHAT_TARGET.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../../../.." && pwd)
target=${CHAT_TARGET:-chat-target}
name=chat-run-$$
web=http://localhost:8123
work=apps/desktop/.nsh/run
mounts=(-v "$repo:$repo" -w "$repo")

mkdir -p "$repo/$work"

# Only the compiled files travel between runners. The service chooses ports and
# a test root on startup, so each browser packages its pages against its own.
build() {
  docker run --rm --init --cpus 4 "${mounts[@]}" -v chat-cargo:/usr/local/cargo/registry -v chat-git:/usr/local/cargo/git -v "$target:/target" \
    -e CARGO_PROFILE_DEV_DEBUG=0 -e CARGO_BUILD_JOBS=4 -e CARGO_TARGET_DIR=/target/stand rust:1.98.1 bash -ec '
  cargo build --quiet --locked --manifest-path apps/desktop/tests/chat/Cargo.toml
  cp /target/stand/debug/chat-stand-in apps/desktop/.nsh/chat-stand-in
  # The encryption of the records, for the page. The tool must be of the version in the lock file.
  bindgen=$(sed -n "/^name = \"wasm-bindgen\"$/{n;s/version = \"\(.*\)\"/\1/p}" apps/desktop/Cargo.lock)
  [ "$(/target/tools/bin/wasm-bindgen --version 2>/dev/null)" = "wasm-bindgen $bindgen" ] ||
    cargo install --quiet --locked --root /target/tools "wasm-bindgen-cli@$bindgen"
  rustup --quiet target add wasm32-unknown-unknown
  cargo build --quiet --locked --release --target wasm32-unknown-unknown --manifest-path apps/desktop/chat-records/Cargo.toml
  /target/tools/bin/wasm-bindgen --target web --out-dir apps/desktop/.nsh/records /target/stand/wasm32-unknown-unknown/release/chat_records.wasm
  # The check of the hardware, for the page, with the root certificate of these tests.
  apps/desktop/hardware-check/web.sh apps/desktop/.nsh/hardware-test /target/tools/bin/wasm-bindgen --test-root
  # The colors of code, also for the page.
  CARGO_PROFILE_RELEASE_OPT_LEVEL=z cargo build --quiet --locked --release --target wasm32-unknown-unknown --target-dir /target/colors --manifest-path apps/desktop/chat-colors/Cargo.toml
  /target/tools/bin/wasm-bindgen --target web --out-dir apps/desktop/.nsh/colors /target/colors/wasm32-unknown-unknown/release/chat_colors.wasm'
}

if [[ ${1:-} == --build ]]; then build; exit; fi
image=${CHAT_IMAGE:?a container image with nsh and Playwright}
if [[ ${1:-} == --run ]]; then
  browser=${2:?a Playwright project}
  shift 2
  set -- --project "$browser" "$@"
else
  build
  set -- ${1:+--grep "$1"}
fi

cleanup() { docker rm -f "$name-db" "$name-service" >/dev/null 2>&1 || true; }
trap cleanup EXIT
rm -f "$repo/$work"/*.json
docker run -d --name "$name-db" -e POSTGRES_PASSWORD=test postgres:18 >/dev/null
until docker exec "$name-db" pg_isready -q -h 127.0.0.1; do sleep 0.3; done
docker run -d --name "$name-service" --network "container:$name-db" --init --cpus 4 "${mounts[@]}" -e DATABASE_URL=postgres://postgres:test@127.0.0.1/postgres \
  rust:1.98.1 apps/desktop/.nsh/chat-stand-in "$work/settings.json" "$web" >/dev/null
until docker logs "$name-service" 2>/dev/null | grep -q ready; do
  docker inspect -f '{{.State.Running}}' "$name-service" | grep -q true || { docker logs "$name-service"; exit 1; }
  sleep 0.3
done

docker run --rm --init --cpus 4 --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI "${mounts[@]}" --network "container:$name-db" --entrypoint bash "$image" -ec '
  cd apps/desktop
  node tests/chat/settings.mjs .nsh/run
  node chat-web/build.mjs --test-root .nsh/run/hardware.json
  if [[ ${1:-} != --project || $2 == chromium ]]; then
    HARDWARE=.nsh/hardware-test node --test chat-web/*.test.mjs
  fi
  node scripts/stage-chat.mjs --service .nsh/run/web.json
  (cd .nsh/chat && nsh check . && nsh package . --target web --out ../run/web)
  node scripts/stage-share.mjs .nsh/run/share.json
  (cd .nsh/share && nsh check . && nsh package . --target web --out ../run/share)
  rm -rf .nsh/run/share/site
  mv .nsh/run/share/Shared* .nsh/run/share/site
  node scripts/finish-web.mjs .nsh/share .nsh/run/share/site
  cp -r .nsh/run/list .nsh/run/web/Phala/list
  node scripts/finish-web.mjs .nsh/chat .nsh/run/web/Phala
  npx playwright test --config tests/chat/playwright.config.mjs "$@"
' bash "$@" || { status=$?; docker logs "$name-service" 2>&1 | tail -20; exit "$status"; }
