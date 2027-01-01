#!/usr/bin/env bash
# What a script can tell of the rules for a compose in README.md. Entries of the
# chat service are named `chat-*`.
#
#   check-compose.sh <entry> <app_compose.json>
#
# It names what our releases use, and refuses everything else: Compose and dstack
# get new ways to start a program, and a list of the bad ones would miss the next.
# Needs jq and, for a gateway, docker compose, which reads the file as dstack does.
# Runs nothing of either.
set -euo pipefail

fail() { echo "$1: $2" >&2; exit 1; }

[ "$(sha256sum <"$2" | cut -d' ' -f1)" = "$(jq -r .app.compose_hash "$1")" ] ||
    fail "$2" "is not what $1 runs"

case ${1##*/} in
chat-*)
    kind=chat
    # It is JSON, which Compose reads too: nothing is resolved before it is judged.
    compose=$(jq '.docker_compose_file | fromjson' "$2" 2>/dev/null) ||
        fail "$2" "has a Docker compose that is not JSON"
    ;;
*)
    kind=gateway
    empty=$(mktemp -d)
    trap 'rmdir "$empty"' EXIT
    # Nothing is fetched, and there is no file that it could include.
    compose=$(jq -j .docker_compose_file "$2" |
        COMPOSE_EXPERIMENTAL_GIT_REMOTE=false COMPOSE_EXPERIMENTAL_OCI_REMOTE=false \
            docker compose --project-name check --project-directory "$empty" --file - \
            config --no-interpolate --no-env-resolution --format json) ||
        fail "$2" "has a Docker compose that cannot be read alone"
    ;;
esac

wrong=$(jq -r --argjson compose "$compose" --slurpfile entry "$1" --arg kind "$kind" '
    def only($where; $names): (keys - $names)[] | "\($where) \(.)";
    def must($rule; holds): if holds then empty else $rule end;
    # "$$" is a plain dollar sign.
    def literal: [.. | strings, (objects | keys[]) | gsub("\\$\\$"; "")] | all(contains("$") | not);

    only("setting"; ["allowed_envs", "docker_compose_file", "features", "gateway_enabled",
        "init_script", "key_provider", "key_provider_id", "kms_enabled",
        "local_key_provider_enabled", "manifest_version", "name", "no_instance_id",
        "port_policy", "public_logs", "public_sysinfo", "public_tcbinfo", "runner",
        "secure_time", "storage_fs", "tproxy_enabled"]
        + if $kind == "chat" then ["requirements"] else [] end),
    must("runner is not docker-compose"; .runner == "docker-compose"),
    must("init_script is not empty"; .init_script // [] | length == 0),
    must("local_key_provider_enabled is not false"; .local_key_provider_enabled == false),
    must("secure_time is not true"; .secure_time == true),
    must("manifest_version is not \"3\""; .manifest_version == "3"),
    must("public_logs is not false"; .public_logs == false),

    if $kind == "chat" then
        ["DATABASE_PASSWORD", "SEARCH_KEY", "PUSH_KEY"] as $secrets
        | must("the disk of an earlier release is kept"; .requirements == {ephemeral_data_disk: true}),
        ((.allowed_envs - $secrets)[] | "allowed_envs \(.)"),
        ($compose
            | only("compose"; ["services", "configs"]),
            (.services | only("service"; ["chat"])),
            (.configs[] | only("config"; ["content"])),
            (.services.chat
                | only("service chat"; ["image", "command", "environment", "configs", "ports",
                    "volumes", "cap_drop", "security_opt", "ulimits", "restart", "stop_grace_period"]),
                (.environment | to_entries[]
                    | must("environment \(.key)"; .key as $name | $secrets | index($name)),
                      must("environment \(.key) is not ${\(.key)}"; .value == "${\(.key)}")),
                must("a volume that is not the socket of the guest agent";
                    .volumes == ["/var/run/dstack.sock:/var/run/dstack.sock"])))
    else
        ((.allowed_envs - ["PRIVATE_AI_GATEWAY_ADMIN_TOKEN", "PRIVATE_AI_GATEWAY_CONTROL_URL",
            "PRIVATE_AI_GATEWAY_CONTROL_TOKEN", "PRIVATE_AI_GATEWAY_PULL_TOKEN",
            "PRIVATEMODE_API_KEY", "CLOUDFLARE_API_TOKEN", "CERTBOT_EMAIL", "NODE_EXPORTER_USER",
            "NODE_EXPORTER_PASSWORD_HASH", "GATEWAY_LOKI_SOURCE_ID", "GATEWAY_LOKI_TOKEN",
            "GATEWAY_LOKI_CVM_UUID"])[] | "allowed_envs \(.)"),
        ($compose
            | only("compose"; ["configs", "name", "networks", "secrets", "services", "volumes",
                "x-cvm-logging"]),
            (.configs[] | only("config"; ["content", "name"])),
            (.secrets[]? | only("secret"; ["environment", "name"])),
            ((.volumes, .networks)[]? | only("volume or network"; ["name"])),
            (.services | to_entries[] | "service \(.key)" as $service | .value
                | only($service; ["cap_add", "cap_drop", "command", "configs", "cpus", "depends_on",
                    "devices", "environment", "expose", "image", "labels", "logging", "mem_limit",
                    "network_mode", "networks", "pid", "pids_limit", "ports", "read_only", "restart",
                    "secrets", "security_opt", "stop_grace_period", "tmpfs", "ulimits", "user",
                    "volumes"]),
                (.volumes[]?
                    | only("\($service), volume"; ["bind", "read_only", "source", "target", "type", "volume"]),
                      must("\($service), volume type \(.type)"; .type == "bind" or .type == "volume"))),

            (.configs as $configs
                | [.services[]
                    | .variables = [.environment // {}
                        | if type == "array" then .[] else to_entries[] | "\(.key)=\(.value)" end]
                    | .path = (.variables[] | select(startswith("PRIVATE_AI_GATEWAY_CONFIG_PATH=")) | split("=")[1])] as $gateways
                | [$gateways[] | .path as $path | .configs[]? | select(.target == $path)
                    | $configs[.source].content | try fromjson catch {}] as $settings
                | must("models are not held to the signed list of their releases";
                    ($settings | length) == 1 and $settings[0].accepted_releases.signer_identity
                        == "https://github.com/Phala-Network/confidential-models/.github/workflows/accepted-releases.yml@refs/heads/main"),
                  must("the entry does not name the commit that the launcher builds";
                    ($entry[0].app.repo_commit // "" | test("^[0-9a-f]{40}$"))
                    and ([$gateways[].variables[] | select(test("^PRIVATE_AI_GATEWAY_REPO_(URL|COMMIT)="))] | sort)
                        == ["PRIVATE_AI_GATEWAY_REPO_COMMIT=\($entry[0].app.repo_commit)",
                            "PRIVATE_AI_GATEWAY_REPO_URL=\($entry[0].app.repo_url)"])))
    end,

    ($compose
        | must("a value of the operator outside environment";
            # The operator sets values and no names: one could take the place of another variable.
            (.services[].environment |= (. // {}
                | if type == "array" then map(split("=")[0]) else keys end)) | literal),
        # A name can lead to another program tomorrow, under the same compose hash.
        (.services | to_entries[]
            | must("service \(.key) has an image without its digest";
                .value.image // "" | test("@sha256:[0-9a-f]{64}$"))))
' "$2") || fail "$2" "cannot be judged"

[ -z "$wrong" ] || fail "$2" "is refused:"$'\n'"$wrong"
[ "$kind" = chat ] ||
    echo "its launcher builds $(jq -r '"\(.app.repo_url) at \(.app.repo_commit)"' "$1"): read it"
echo "$2 passes"
