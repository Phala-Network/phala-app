#!/usr/bin/env bash
# Writes the Docker compose of one instance, for a service that is to stay:
#
#   make-compose.sh <settings.json> <address of the instance> >compose.json
#
# The settings, alike for all instances:
#
#   {
#     "image": "ghcr.io/phala-network/phala-chat-service@sha256:<digest>",
#     "commit": "<the commit it was built from>",
#     "instances": ["https://<first>", "https://<second>"],
#     "origins": ["https://chat.phala.com"],
#     "gateway": "https://<the TEE-only hostname>/v1",
#     "transcription_model": "<model>",
#     "searches_per_day": 50,
#     "links": false,                                                      (optional, defaults to true with search)
#     "research_steps": 18,                                               (optional, absent = off)
#     "documents": true,                                                   (only after clients understand document records)
#     "database": {"settings": "<database.json>", "authority": "<ca.crt>"},
#     "push": {"contact": "mailto:<an address of ours>"},                       (only for notices: PUSH_KEY)
#     "computer": {"release": "<measurements.json of the computers>"},          (only for computers)
#     "guests": {"code_sha256": "<of the invitation code>", "places": 30},      (only for a trial)
#     "list": {"url": "https://<host of the release list>", "root": "<file with its root metadata>"}
#   }
#
# `database.json` is what database/operate.sh prints, `ca.crt` the authority of its certificates.
# For a switch there should be one release for each machine that can take over, listed beforehand:
# the same with that address, and a timeline one higher. Paths are relative to the settings.
#
# It is written as JSON, which Compose reads too: release-list/check-compose.sh judges it so.
# Sharing is not here. It needs more first (SPEC §9), and so do computers, before `computer` is set.
set -euo pipefail
settings=$1 instance=$2
file() {
    local path
    path=$(jq -er "$1" "$settings")
    case $path in /*) echo "$path" ;; *) echo "$(dirname "$settings")/$path" ;; esac
}
root=$(file .list.root)
database=$(file .database.settings)
authority=$(file .database.authority)
computer=/dev/null
[ "$(jq 'has("computer")' "$settings")" = false ] || computer=$(file .computer.release)

jq -e --arg instance "$instance" '
  def https: test("^https://[a-z0-9.-]+$");
  (keys - ["commit", "computer", "database", "documents", "document_writes", "folder", "gateway", "guests", "image", "instances", "links", "list", "origins", "push", "research_steps", "searches_per_day", "transcription_model"] == [])
  and (.image | test("^[a-z0-9./-]+@sha256:[0-9a-f]{64}$"))
  and (.commit | test("^[0-9a-f]{40}$"))
  and (.instances | length > 1 and all(https) and index($instance) != null)
  and (.origins | length > 0 and all(https))
  and (.gateway | test("^https://[a-z0-9.-]+/v1$"))
  and (.push == null or ((.push | keys == ["contact"]) and (.push.contact | test("^(mailto:|https://).+"))))
  and ((has("document_writes") | not) or (.document_writes | type == "boolean"))
  and ((has("folder") | not) or .folder == [] or .folder == ["folder-read"] or .folder == ["folder-read","folder-create"])
  and ((has("links") | not) or (.links | type == "boolean"))
  and (.list.url | test("^https://"))' "$settings" >/dev/null ||
    { echo "$settings does not hold what this needs, or not this instance" >&2; exit 1; }

jq -e '(keys == ["address", "system", "timeline"]) and (.address | test("^[0-9a-f]{40}-5432s[.][a-z0-9.-]+:443$")) and (.system | test("^[0-9]{15,20}$")) and (.timeline | type == "number")' "$database" >/dev/null ||
    { echo "$database does not name one machine of a database" >&2; exit 1; }
openssl x509 -in "$authority" -noout -checkend 31536000 >/dev/null ||
    { echo "$authority is no certificate that holds for another year" >&2; exit 1; }

[ "$computer" = /dev/null ] || jq -e '.schema == "computer-measurements/v1"' "$computer" >/dev/null ||
    { echo "$computer is no release of the computers" >&2; exit 1; }

# The root goes in as it is, byte for byte.
jq --arg instance "$instance" --rawfile root "$root" --rawfile authority "$authority" --slurpfile database "$database" --slurpfile computer "$computer" '
  ({
    listen: "0.0.0.0:8080",
    instance: $instance,
    instances,
    guest: "/var/run/dstack.sock",
    source: {repo_url: "https://github.com/Phala-Network/phala-app", repo_commit: .commit},
    gateway,
    transcription_model,
    # Every instance there has ever been knows them.
    limited_runs: true,
    documents: (.documents // false),
    document_writes: (.document_writes // false),
    folder: (.folder // []),
    search: ({per_day: .searches_per_day} + (if has("links") then {links} else {} end) + (if has("research_steps") then {research_steps} else {} end)),
    origins,
    database: ($database[0] + {authority: $authority}),
    gateway_releases: {list: {url: .list.url, root: "ROOT", state: "/release-list"}}
  } + (if .guests then {guests} else {} end) + (if .push then {push} else {} end)
    + (if $computer[0] then {computer: {release: $computer[0]}} else {} end)) as $settings
  | ($settings | tojson | split("\"ROOT\"") | join($root | rtrimstr("\n"))) as $content
  | ($content | fromjson | .gateway_releases.list.root.signed._type == "root") as $good
  | if $good then {
      services: {chat: {
        image,
        command: ["/settings.json"],
        configs: [{source: "settings", target: "/settings.json"}],
        environment: ({DATABASE_PASSWORD: "${DATABASE_PASSWORD}", SEARCH_KEY: "${SEARCH_KEY}"}
          + (if .push then {PUSH_KEY: "${PUSH_KEY}"} else {} end)),
        ports: ["8080:8080"],
        volumes: ["/var/run/dstack.sock:/var/run/dstack.sock"],
        cap_drop: ["ALL"],
        security_opt: ["no-new-privileges:true"],
        ulimits: {core: 0, nofile: 16384},
        restart: "unless-stopped",
        stop_grace_period: "80s"
      }},
      # Compose would fill in what follows a dollar sign.
      configs: {settings: {content: ($content | gsub("\\$"; "$$"))}}
    } else error("the root of the release list is none") end' "$settings"
