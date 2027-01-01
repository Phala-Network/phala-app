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
#     "list": {"url": "https://<host of the release list>", "root": "<file with its root metadata>"}
#   }
#
# It is written as JSON, which Compose reads too: release-list/check-compose.sh judges it so.
# Sharing and computers are not here. Both need more first (SPEC §9).
set -euo pipefail
settings=$1 instance=$2
root=$(jq -er .list.root "$settings")
case $root in /*) ;; *) root=$(dirname "$settings")/$root ;; esac

jq -e --arg instance "$instance" '
  def https: test("^https://[a-z0-9.-]+$");
  (keys - ["commit", "gateway", "image", "instances", "list", "origins", "searches_per_day", "transcription_model"] == [])
  and (.image | test("^[a-z0-9./-]+@sha256:[0-9a-f]{64}$"))
  and (.commit | test("^[0-9a-f]{40}$"))
  and (.instances | length > 1 and all(https) and index($instance) != null)
  and (.origins | length > 0 and all(https))
  and (.gateway | test("^https://[a-z0-9.-]+/v1$"))
  and (.list.url | test("^https://"))' "$settings" >/dev/null ||
    { echo "$settings does not hold what this needs, or not this instance" >&2; exit 1; }

# The root goes in as it is, byte for byte.
jq --arg instance "$instance" --rawfile root "$root" '
  {
    listen: "0.0.0.0:8080",
    instance: $instance,
    instances,
    guest: "/var/run/dstack.sock",
    source: {repo_url: "https://github.com/Phala-Network/phala-app", repo_commit: .commit},
    gateway,
    transcription_model,
    search: {per_day: .searches_per_day},
    origins,
    gateway_releases: {list: {url: .list.url, root: "ROOT", state: "/release-list"}}
  } as $settings
  | ($settings | tojson | split("\"ROOT\"") | join($root | rtrimstr("\n"))) as $content
  | ($content | fromjson | .gateway_releases.list.root.signed._type == "root") as $good
  | if $good then {
      services: {chat: {
        image,
        command: ["/settings.json"],
        configs: [{source: "settings", target: "/settings.json"}],
        environment: {DATABASE_URL: "${DATABASE_URL}", SEARCH_KEY: "${SEARCH_KEY}"},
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
