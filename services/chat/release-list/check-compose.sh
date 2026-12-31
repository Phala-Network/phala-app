#!/usr/bin/env bash
# What a script can tell of the rules for a compose in README.md. Entries of the
# chat service are named `chat-*`.
#
#   check-compose.sh <entry> <app_compose.json>
#
# Needs jq and docker compose, which reads the file as dstack does. Runs nothing.
set -euo pipefail

signer=https://github.com/Phala-Network/confidential-models/.github/workflows/accepted-releases.yml@refs/heads/main

fail() { echo "$1: $2" >&2; exit 1; }

[ "$(sha256sum <"$2" | cut -d' ' -f1)" = "$(jq -r .app.compose_hash "$1")" ] ||
    fail "$2" "is not what $1 runs"

compose=$(jq -j .docker_compose_file "$2" |
    docker compose --project-name check --file - config --no-interpolate --format json)

# "$$" is a plain dollar sign.
jq -e '
    all(.configs[]; has("content"))
    and (del(.services[].environment) | [.. | strings | gsub("\\$\\$"; "")] | all(contains("$") | not))
' <<<"$compose" >/dev/null ||
    fail "$2" "has a value of the operator outside environment"

# A name can lead to another program tomorrow, under the same compose hash.
jq -e 'all(.services[]; (has("build") | not) and (.image // "" | test("@sha256:[0-9a-f]{64}$")))' <<<"$compose" >/dev/null ||
    fail "$2" "has an image without its digest"

case ${1##*/} in chat-*)
    jq -e '.manifest_version == "3" and .requirements.ephemeral_data_disk == true' "$2" >/dev/null ||
        fail "$2" "lets a release inherit the disk of an earlier one"
    echo "$2 passes"
    exit
    ;;
esac

jq -e --arg signer "$signer" '
    .configs as $configs
    | [.services[] | .configs as $mounted | .environment // {}
        | (if type == "array" then .[] else to_entries[] | "\(.key)=\(.value)" end)
        | select(startswith("PRIVATE_AI_GATEWAY_CONFIG_PATH=")) | split("=")[1] as $path
        | $mounted[] | select(.target == $path) | $configs[.source].content | fromjson]
    | length == 1 and .[0].accepted_releases.signer_identity == $signer
' <<<"$compose" >/dev/null ||
    fail "$2" "does not hold models to the signed list of their releases"

echo "$2 passes"
