#!/usr/bin/env bash
# Compose takes what make-compose.sh writes, and the program gets the settings and the secrets that it
# reads. Needs Docker Compose, jq and openssl. Starts nothing.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cd "$work"
fail() { echo "FAIL $*" >&2; exit 1; }
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ca.key -out ca.crt -days 1825 -subj /CN=test 2>/dev/null
echo '{"address": "db.example.test:443", "system": "7000000000000000001", "timeline": 3}' >database.json
# The example of the README, with a dollar sign.
sed -n '/^```json$/,/^```$/p' "$here/../README.md" | sed '1d;$d' |
    jq --arg digest "$(printf '%064d' 0)" '.image |= sub("<digest>"; $digest) | .database = {settings: "database.json", authority: "ca.crt"} | .pool.name = "computer-$HOME"' >settings.json
"$here/make-compose.sh" settings.json >compose.json
PHALA_CLOUD_API_KEY=key DATABASE_PASSWORD=password docker compose -p made -f compose.json config --format json >read.json || fail "Compose does not take it"
jq -j '.configs.settings.content' read.json | sed 's/[$][$]/$/g' | jq -S . >given.json
jq -S --rawfile authority ca.crt --slurpfile database database.json '{database: ($database[0] + {authority: $authority}), pool}' settings.json | diff - given.json || fail "the program gets other settings"

fields=$(sed -n '/^pub struct Settings {/,/^}/s/^    pub \([a-z_]*\): .*/\1/p' "$here/../src/lib.rs" | sort)
[ "$(wc -w <<<"$fields")" -gt 5 ] && [ "$(jq -r '.pool | keys[]' given.json)" = "$fields" ] || fail "the README names other settings than the program reads: $fields"
secrets=$(grep -ohE 'env::var\("[A-Z_]+"\)' "$here/../src/main.rs" | grep -oE '[A-Z_]{2,}' | sort)
[ "$(jq -r '.services.pool.environment | keys[]' compose.json | sort)" = "$secrets" ] || fail "the program reads other secrets: $secrets"
jq '.image = "pool:latest"' settings.json >wrong.json
if "$here/make-compose.sh" wrong.json >/dev/null 2>&1; then fail "it takes an image without a digest"; fi
echo "ok"
