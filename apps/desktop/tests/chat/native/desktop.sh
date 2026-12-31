#!/usr/bin/env bash
# Signs in and sends in the whole desktop app, with its own background service:
#
#   desktop.sh <settings.json> [hardware.json]
#
# The settings are those of scripts/stage-chat.mjs. With the second file the app
# trusts the stand-in hardware described there, and else the vendor's own root.
# Only the provider's sign-in is a stand-in: here its address leads to phala.mjs.
# Runs in a container alone, as root, with nsh, Rust, Node and what GTK needs. Without
# the second file it also needs a session bus: dbus-run-session -- desktop.sh ...
set -euo pipefail
[ -e /.dockerenv ] || { echo "Not outside a container: this changes /etc/hosts." >&2; exit 1; }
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
echo "127.0.0.1 cloud-api.phala.com" >>/etc/hosts
node "$here/phala.mjs" "$scratch" &

cd "$root"
cargo build --quiet --locked -p private-ai-proxy --bin private-ai-proxy-service
export HOME=$scratch/home
mkdir "$HOME"
SSL_CERT_FILE=$scratch/ca.pem "${CARGO_TARGET_DIR:-target}/debug/private-ai-proxy-service" >"$scratch/service.log" 2>&1 &

node "$here/stage-desktop.mjs" "$settings" ${hardware:+--test-root}
cd "$app"
CHAT_TEST_ROOT=$hardware nsh test desktop.test.ts || { tail -20 "$scratch/service.log"; exit 1; }
