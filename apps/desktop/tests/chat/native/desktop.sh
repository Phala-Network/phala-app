#!/usr/bin/env bash
# Signs in and sends in the whole desktop app, with its own background service:
#
#   desktop.sh <settings.json> [hardware.json]
#
# The settings are those of scripts/stage-chat.mjs. With the second file the app
# trusts the stand-in hardware described there, and else the vendor's own root.
# Only the provider's sign-in is a stand-in: here its address leads to phala.mjs.
# Runs in a container alone, as root, with nsh, Rust, Node and what GTK needs. Elsewhere
# /etc/hosts has to lead cloud-api.phala.com to 127.0.0.1 already, where port 443 is free
# to use. Without the second file it also needs a session bus: dbus-run-session -- desktop.sh ...
set -euo pipefail
if ! grep -q "^127.0.0.1 cloud-api.phala.com$" /etc/hosts; then
  [ -e /.dockerenv ] || { echo "Not outside a container: this changes /etc/hosts." >&2; exit 1; }
  echo "127.0.0.1 cloud-api.phala.com" >>/etc/hosts
fi
settings=$(realpath "$1")
hardware=${2:+$(realpath "$2")}
root=$(cd "$(dirname "$0")/../../.." && pwd)
here=$root/tests/chat/native
app=$root/.nsh/desktop
scratch=$(mktemp -d)
trap 'kill $(jobs -p) 2>/dev/null || true; wait; rm -rf "$scratch"' EXIT

cd "$scratch"
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -subj "/CN=Test" -days 2 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout key.pem -out request.pem -subj "/CN=cloud-api.phala.com" 2>/dev/null
openssl x509 -req -in request.pem -CA ca.pem -CAkey ca.key -days 2 -out cert.pem \
  -extfile <(echo "subjectAltName=DNS:cloud-api.phala.com") 2>/dev/null
node "$here/phala.mjs" "$scratch" &

cd "$root"
cargo build --quiet --locked -p private-ai-proxy --features chat --bin private-ai-proxy-service
# Rust stays where it is, and the app gets a home of its own.
export CARGO_HOME=${CARGO_HOME:-$HOME/.cargo} RUSTUP_HOME=${RUSTUP_HOME:-$HOME/.rustup} HOME=$scratch/home
mkdir "$HOME"
SSL_CERT_FILE=$scratch/ca.pem "${CARGO_TARGET_DIR:-target}/debug/private-ai-proxy-service" >"$scratch/service.log" 2>&1 &

node "$here/stage-desktop.mjs" "$settings" ${hardware:+--test-root}
cd "$app"
CHAT_TEST_ROOT=$hardware nsh test desktop.test.ts || { tail -20 "$scratch/service.log"; exit 1; }
