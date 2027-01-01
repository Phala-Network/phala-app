#!/usr/bin/env bash
# Writes the Docker compose of the machine of the program that makes and removes the computers:
#
#   make-compose.sh <settings.json> >compose.json
#
# The settings are in README.md, "Set up". Paths in them are relative to them. `database.json` is
# what services/chat/database/operate.sh prints, `ca.crt` the authority of its certificates.
#
# It is written as JSON, which Compose reads too. The machine needs no open port, and is made with
# `--no-public-logs` and without SSH keys.
set -euo pipefail
settings=$1
file() {
    local path
    path=$(jq -er "$1" "$settings")
    case $path in /*) echo "$path" ;; *) echo "$(dirname "$settings")/$path" ;; esac
}
database=$(file .database.settings)
authority=$(file .database.authority)
jq -e '(keys == ["database", "image", "pool"]) and (.image | test("^[a-z0-9./-]+@sha256:[0-9a-f]{64}$")) and (.pool | type == "object")' "$settings" >/dev/null ||
    { echo "$settings does not hold what this needs" >&2; exit 1; }
jq -e 'keys == ["address", "system", "timeline"]' "$database" >/dev/null || { echo "$database does not name one machine of a database" >&2; exit 1; }
openssl x509 -in "$authority" -noout -checkend 31536000 >/dev/null || { echo "$authority is no certificate that holds for another year" >&2; exit 1; }

# Compose would fill in what follows a dollar sign.
jq --rawfile authority "$authority" --slurpfile database "$database" '{
  services: {pool: {
    image,
    command: ["/settings.json"],
    configs: [{source: "settings", target: "/settings.json"}],
    environment: {PHALA_CLOUD_API_KEY: "${PHALA_CLOUD_API_KEY}", DATABASE_PASSWORD: "${DATABASE_PASSWORD}"},
    read_only: true,
    cap_drop: ["ALL"],
    security_opt: ["no-new-privileges:true"],
    ulimits: {core: 0},
    restart: "unless-stopped"
  }},
  configs: {settings: {content: ({database: ($database[0] + {authority: $authority}), pool} | tojson | gsub("\\$"; "$$"))}}
}' "$settings"
