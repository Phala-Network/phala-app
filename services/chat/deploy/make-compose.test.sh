#!/usr/bin/env bash
# What make-compose.sh writes has every setting and every secret that the program reads, so a new one
# is noticed here, and passes the rules of a release. Needs jq and openssl.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
program=$here/../src/main.rs
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cd "$work"
fail() { echo "FAIL $*" >&2; exit 1; }
zeros() { printf "%0$1d" 0; }
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ca.key -out ca.crt -days 1825 -subj /CN=test 2>/dev/null
jq -n --arg app "$(zeros 40)" '{address: "\($app)-5432s.example.test:443", system: "7000000000000000001", timeline: 3}' >database.json
echo '{"signed": {"_type": "root", "price": "$5"}}' >root.json
echo '{"schema": "computer-measurements/v1"}' >computer.json
jq -n --arg commit "$(zeros 40)" --arg digest "$(zeros 64)" '{
  image: "ghcr.io/example/chat@sha256:\($digest)", commit: $commit, instances: ["https://one.example.test", "https://two.example.test"],
  origins: ["https://chat.example.test"], gateway: "https://gateway.example.test/v1", transcription_model: "speech", searches_per_day: 50,
  database: {settings: "database.json", authority: "ca.crt"}, list: {url: "https://list.example.test", root: "root.json"}}' >least.json
jq '. + {links: false, documents: true, folder: ["folder-read"], guests: {code_sha256: "00", places: 30}, push: {contact: "mailto:chat@example.test"}, computer: {release: "computer.json"}}' least.json >all.json
# made <settings>: the compose, and the settings in it as the program reads them.
made() {
    "$here/make-compose.sh" "$1.json" https://one.example.test >"$1.compose"
    jq '.configs.settings.content | gsub("\\$\\$"; "$") | fromjson' "$1.compose" >"$1.settings"
    jq '{manifest_version: "3", runner: "docker-compose", secure_time: true, local_key_provider_enabled: false, public_logs: false,
        requirements: {ephemeral_data_disk: true}, allowed_envs: (.services.chat.environment | keys), docker_compose_file: tojson}' "$1.compose" >"$1.app"
    jq -n --arg hash "$(sha256sum <"$1.app" | cut -d' ' -f1)" '{app: {compose_hash: $hash}}' >chat-entry.json
    "$here/../release-list/check-compose.sh" chat-entry.json "$1.app" >/dev/null || fail "the rules refuse what it makes of $1.json"
}
made least; made all
jq '.folder += ["folder-create"]' all.json >create.json
made create
jq '.folder += ["folder-edit"]' create.json >edit.json
made edit
jq '.folder += ["folder-move"]' edit.json >move.json
made move
jq -e '.folder[-1] == "folder-move"' move.settings >/dev/null || fail "moves were not passed through"
jq -e '.folder == ["folder-read","folder-create","folder-edit"]' edit.settings >/dev/null || fail "editing was not passed through"
jq -e '.folder == ["folder-read","folder-create"]' create.settings >/dev/null || fail "creation was not passed through"
jq -e '.gateway_releases.list.root.signed.price == "$5" and .folder == [] and .documents == false and .push == null and .computer == null' least.settings >/dev/null || fail "the least settings are not as given"
jq -e '.search | has("links") | not' least.settings >/dev/null || fail "changed search defaults"
jq -e '.search.links == false' all.settings >/dev/null || fail "links is not passed through"
jq -e '.folder == ["folder-read"] and .documents == true' all.settings >/dev/null || fail "folder or documents was not passed through"

# Without the two that are left out on purpose: of a throwaway machine, and for sharing (SPEC §9).
fields=$(sed -n '/^struct Settings {/,/^}/s/^    \([a-z_]*\): .*/\1/p' "$program" | grep -vx -e test_machine -e share_page | sort)
[ "$(wc -w <<<"$fields")" -gt 10 ] || fail "the program's settings are not found"
[ "$(jq -r 'keys[]' all.settings | sort)" = "$fields" ] || fail "the settings differ from those of the program: $(diff <(jq -r 'keys[]' all.settings | sort) <(echo "$fields") | grep '^[<>]' | tr '\n' ' ')"
secrets=$(grep -oE 'env::var\("[A-Z_]+"\)' "$program" | grep -oE '[A-Z_]{2,}' | grep -vx DATABASE_URL | sort)
[ "$(jq -r '.services.chat.environment | keys[]' all.compose | sort)" = "$secrets" ] || fail "the program reads other secrets: $secrets"
[ "$(jq -c '.services.chat.environment | keys' least.compose)" = '["DATABASE_PASSWORD","SEARCH_KEY"]' ] || fail "a secret that nothing needs"

for wrong in '.folder = ["folder-read","folder-create","folder-move"]' '.folder = false' '.folder = ["folder-create"]' '.folder = ["folder-read","folder-edit"]' '.links = "false"' '.push = {contact: "us"}' '.push.key = "secret"' '.computer.release = "root.json"' '.origin = []' '.instances = ["https://two.example.test", "https://three.example.test"]'; do
    jq "$wrong" all.json >wrong.json
    if "$here/make-compose.sh" wrong.json https://one.example.test >/dev/null 2>&1; then fail "it takes $wrong"; fi
done
echo "ok"
