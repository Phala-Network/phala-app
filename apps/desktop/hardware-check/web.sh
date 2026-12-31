#!/usr/bin/env bash
# Builds the check of the hardware for the web app: hardware_check.js and hardware_check_bg.wasm.
# The same source gives the same files, wherever it lies.
#
#   apps/desktop/hardware-check/web.sh <output> <wasm-bindgen> [--test-root]
#
# Another compiler gives other files, so it is always this one. <wasm-bindgen> is of the version in Cargo.lock. CARGO_TARGET_DIR may say where to build.
# --test-root: trusts what a test says. chat-web/build.mjs takes that for tests alone.
set -euo pipefail
output=$(realpath -m "$1") bindgen=$2
desktop=$(cd "$(dirname "$0")/.." && pwd)
target=${CARGO_TARGET_DIR:-$desktop/target}/hardware
options=()
export RUSTUP_TOOLCHAIN=1.98.1
rustup --quiet target add wasm32-unknown-unknown
export CARGO_PROFILE_RELEASE_OPT_LEVEL=z
if [ "${3:-}" = --test-root ]; then
  options=(--features test-root)
  export CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS=true
fi
# Messages of a crash name files.
export RUSTFLAGS="--remap-path-prefix=$desktop=/desktop --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$(rustc --print sysroot)=/rust"
cd "$desktop"
cargo build --quiet --locked --release --package hardware-check --lib --target wasm32-unknown-unknown --target-dir "$target" ${options[@]+"${options[@]}"}
"$bindgen" --target web --out-dir "$output" "$target/wasm32-unknown-unknown/release/hardware_check.wasm"
