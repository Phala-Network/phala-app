#!/usr/bin/env bash
# Rehearses README.md with test keys: SoftHSM stands in for the hardware keys and
# a file for the key of CI. Everything lives in one directory and goes nowhere.
#
#   rehearse.sh <directory of tuf-on-ci> <directory of aci-client's examples>
#
# Needs tuf-on-ci and tuf-on-ci-sign on the PATH, softhsm2, faketime, openssl, jq
# and docker compose.
set -euo pipefail

tuf_on_ci=$(realpath "$1")
read_list=$(realpath "$2")/release_list
read_entries=$(realpath "$2")/release_entries
here=$(dirname "$(realpath "$0")")
releases=$here/../../../apps/desktop/aci-client/src/aci/verifier/fixtures/releases
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

export HOME=$work TZ=UTC
export TUF_ON_CI_TEST_KEY=online-test-key CRYPTO_SIGNER_PATH_PREFIX=$work
cp "$tuf_on_ci/tests/online-test-key" "$work"
PYKCS11LIB=$(ls /usr/lib/softhsm/libsofthsm2.so /usr/lib/*/softhsm/libsofthsm2.so 2>/dev/null | head -1)
event=sign/none
days_ago=3

step() { printf '\n== %s\n' "$*"; }

fail() { echo "FAIL $*"; tail -40 "$work/log"; exit 1; }

# The time of the rehearsal, which ends today.
at_time() { faketime -f "-${days_ago}d" "$@"; }

clone() {
    git clone -q "$work/origin" "$work/$1" 2>>"$work/log"
    git -C "$work/$1" config user.name "$1"
    git -C "$work/$1" config user.email "$1@example.com"
    cd "$work/$1"
}

fingerprint() { openssl pkey -pubin -outform DER | sha256sum; }

# What the holders compare before they sign or merge a change of the keys.
keys_are_of() {
    cd "$work/ci"
    local who key seen=0
    while read -r who key; do
        [ "$(base64 -d <<<"$key" | fingerprint)" = "$(cat "$work/${who#@}.fingerprint")" ] || fail "the key of $who is another"
        seen=$((seen + 1))
    done < <(jq -r '.signed.keys[] | select(.["x-tuf-on-ci-keyowner"]) | [.["x-tuf-on-ci-keyowner"], (.keyval.public | @base64)] | @tsv' metadata/root.json)
    [ "$seen" = $# ] || fail "there are $seen keys of people"
    echo "ok   the keys are those that $* read aloud"
}

# A person with a hardware key.
holder() {
    clone "$1"
    mkdir "$work/$1-key"
    echo "directories.tokendir = $work/$1-key" >"$work/$1.conf"
    openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out "$work/key.pem" 2>>"$work/log"
    export SOFTHSM2_CONF=$work/$1.conf
    softhsm2-util --init-token --slot 0 --label "$1" --so-pin 0000 --pin 0000 >>"$work/log"
    softhsm2-util --import "$work/key.pem" --token "$1" --label "$1" --id 02 --pin 0000 >>"$work/log"
    openssl pkey -in "$work/key.pem" -pubout | fingerprint >"$work/$1.fingerprint"
    rm "$work/key.pem"
    printf '[settings]\npykcs11lib = %s\nuser-name = @%s\npush-remote = origin\npull-remote = origin\n' \
        "$PYKCS11LIB" "$1" >.tuf-on-ci-sign.ini
}

# as <holder> <tool> [role]: gives the answers on standard input to the tool.
as() {
    local who=$1
    shift
    cd "$work/$who"
    SOFTHSM2_CONF=$work/$who.conf XDG_STATE_HOME=$work/$who-state \
        at_time "$1" "$event" "${@:2}" >>"$work/log" 2>&1 || fail "$who: $*"
}

# Holders answer with their PIN, once for each role, and send it off.
signs() { printf '0000\n%.0s' $(seq "$2") | cat - <(echo) | as "$1" tuf-on-ci-sign; }

# What the repository does when something is pushed to a signing event.
event_is() {
    cd "$work/ci"
    git fetch -q origin
    git switch -qC "$event" "origin/$event"
    if at_time tuf-on-ci-update-targets >>"$work/log" 2>&1; then
        git push -q origin "$event"
    fi
    local complete=no
    if at_time tuf-on-ci-status >>"$work/log" 2>&1; then complete=yes; fi
    git push -q origin "HEAD:$event"
    [ "$complete" = "$1" ] || fail "$event is complete: $complete"
    echo "ok   $event is complete: $1"
}

merge() {
    git switch -q main
    git merge -q --no-edit "origin/$event"
    git push -q origin main
}

# What CI does several times a day, with nobody present.
ci_signs() {
    cd "$work/ci"
    git switch -q main
    at_time tuf-on-ci-online-sign --push >>"$work/log" 2>&1 || fail "CI could not sign"
    rm -rf "$work/list"
    at_time tuf-on-ci-build-repository --metadata "$work/list/metadata" --artifacts "$work/list/targets" >>"$work/log" 2>&1
}

version() { python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["signed"]["version"])' "metadata/$1.json"; }

# client_sees <what> [days from now]: what a client says of the published list.
client_sees() {
    local seen
    seen=$(faketime -f "+${2:-0}d" "$read_list" "http://127.0.0.1:$port" "$work/first-root.json" "$work/state" 2>&1) || true
    [[ "$seen" == *"$1"* ]] || fail "the client says: $seen"
    echo "ok   the client says${2:+ $2 days later}: ${seen//$'\n'/, }"
}

# The check before traffic moves to a gateway: whether its release is listed.
may_roll_out() {
    local answer=no
    if "$read_list" "http://127.0.0.1:$port" "$work/first-root.json" "$(mktemp -d -p "$work")" \
        "$releases/$1.json" >>"$work/log" 2>&1; then answer=yes; fi
    [ "$answer" = "$2" ] || fail "$1 may be rolled out: $answer"
    echo "ok   $1 may be rolled out: $2"
}

author_pushes() {
    git push -q origin "HEAD:$event"
    # Git keeps no empty directory.
    mkdir -p targets
    "$read_entries" targets >>"$work/log" 2>&1 || fail "an entry is not understood"
}

# passes <yes or no> <what it is> <entry>: whether the check lets app_compose.json through.
passes() {
    local answer=no
    jq -n --arg hash "$(sha256sum <"$work/app_compose.json" | cut -d' ' -f1)" --arg commit "$commit" \
        '{app: {compose_hash: $hash, repo_url: "https://example.com/gateway.git", repo_commit: $commit}}' >"$work/$3.json"
    if "$here/check-compose.sh" "$work/$3.json" "$work/app_compose.json" >>"$work/log" 2>&1; then answer=yes; fi
    [ "$answer" = "$1" ] || fail "$2 passes: $answer"
    echo "ok   $2 passes: $1"
}

commit=$(printf %040d 0)
settings='{
    manifest_version: "3", runner: "docker-compose", secure_time: true,
    local_key_provider_enabled: false, public_logs: false, init_script: []
}'

# compose_is <yes or no> <what it is> [sed command] [jq command]: whether the check lets
# a gateway's compose through, after the changes that the commands make to a good one.
compose_is() {
    sed "${3:-}" <<END | jq -Rs "$settings + {docker_compose_file: ., allowed_envs: [\"CERTBOT_EMAIL\"]} | ${4:-.}" >"$work/app_compose.json"
services:
  gateway:
    image: gateway@sha256:0000000000000000000000000000000000000000000000000000000000000000
    environment:
      - PRIVATE_AI_GATEWAY_CONFIG_PATH=/etc/gateway.json
      - PRIVATE_AI_GATEWAY_REPO_URL=https://example.com/gateway.git
      - PRIVATE_AI_GATEWAY_REPO_COMMIT=$commit
      - TOKEN=\${TOKEN}
    configs:
      - source: gateway
        target: /etc/gateway.json
    volumes:
      - data:/data
configs:
  gateway:
    content: |
      {
        "price": "\$\$1",
        "accepted_releases": {
          "url": "https://example.com/list.json",
          "signer_identity": "https://github.com/Phala-Network/confidential-models/.github/workflows/accepted-releases.yml@refs/heads/main"
        }
      }
volumes:
  data:
END
    passes "$1" "$2" gateway-entry
}

# chat_compose_is <yes or no> <what it is> [jq command for the settings] [for the compose]
chat_compose_is() {
    jq -n "$settings"' + {
        requirements: {ephemeral_data_disk: true},
        allowed_envs: ["DATABASE_PASSWORD"],
        docker_compose_file: ({
            services: {chat: {
                image: "chat@sha256:\("0" * 64)",
                command: ["/settings.json"],
                environment: {DATABASE_PASSWORD: "${DATABASE_PASSWORD}"},
                configs: [{source: "settings", target: "/settings.json"}],
                volumes: ["/var/run/dstack.sock:/var/run/dstack.sock"]
            }},
            configs: {settings: {content: "{}"}}
        } | '"${4:-.}"' | tojson)
    } | '"${3:-.}" >"$work/app_compose.json"
    passes "$1" "$2" chat-entry
}

step "What a script can tell of a gateway's compose"
compose_is yes "one that keeps the rules"
compose_is no "another list of models" 's/confidential-models/other/'
compose_is no "no list of models" 's/accepted_releases/other/'
compose_is no "another commit than the entry names" 's/REPO_COMMIT=0/REPO_COMMIT=1/'
compose_is no "a value of the operator in a config" 's/"price": .*/"price": "${TOKEN}",/'
compose_is no "a value of the operator in an image name" 's/image: .*/image: ${TOKEN}@sha256:'"$(printf %064d 0)/"
compose_is no "a variable that the operator names" 's/- TOKEN=.*/- ${CERTBOT_EMAIL}/'
compose_is no "a variable whose name the operator completes" 's/- TOKEN=.*/- TOKEN_${CERTBOT_EMAIL}=1/'
compose_is no "the same in the other form" '/- PRIVATE\|- TOKEN/{s/- //;s/=\(.*\)/: "\1"/};s/TOKEN: .*/${CERTBOT_EMAIL}: 1/'
compose_is yes "the other form" '/- PRIVATE\|- TOKEN/{s/- //;s/=\(.*\)/: "\1"/}'
compose_is no "an image by its name alone" 's/@sha256:.*/:v1/'
compose_is no "one more container without a digest" 's/^services:/&\n  other: {image: other}/'
compose_is no "an image as a volume" 's/- data:.*/- {type: image, source: other, target: \/data}/'
compose_is no "an image that runs before the start" 's/^    configs:/    pre_start: [{image: other}]\n&/'
compose_is no "a file of variables that may be missing" 's/^    configs:/    env_file: [{path: other, required: false}]\n&/'
compose_is no "a compose from elsewhere" 's/^services:/include: [oci:\/\/example.com\/other]\n&/'
compose_is no "a service from elsewhere" 's/^    configs:/    extends: {file: "https:\/\/example.com\/other.git", service: other}\n&/'
compose_is no "a variable that Compose itself reads" "" '.allowed_envs += ["COMPOSE_FILE"]'
compose_is no "a pre-launch script" "" '.pre_launch_script = "true"'

step "What it can tell of the chat service's"
chat_compose_is yes "one that keeps the rules"
chat_compose_is yes "one with the key for notices" '.allowed_envs += ["PUSH_KEY"]' '.services.chat.environment.PUSH_KEY = "${PUSH_KEY}"'
chat_compose_is no "one that keeps the disk" 'del(.requirements)'
chat_compose_is no "one that says so" '.requirements.ephemeral_data_disk = false'
chat_compose_is no "an older manifest version" '.manifest_version = 2'
chat_compose_is no "a pre-launch script" '.pre_launch_script = ""'
chat_compose_is no "an init script" '.init_script = ["true"]'
chat_compose_is no "another runner" '.runner = "bash" | .bash_script = "true"'
chat_compose_is no "a variable that Docker reads" '.allowed_envs += ["DOCKER_HOST"]'
chat_compose_is no "a compose that is not JSON" '.docker_compose_file = "services: {}"'
chat_compose_is no "an image by its name alone" . '.services.chat.image = "chat:v1"'
chat_compose_is no "an image that is built there" . '.services.chat.build = "."'
chat_compose_is no "one more container" . '.services.other = .services.chat'
chat_compose_is no "more rights" . '.services.chat.privileged = true'
chat_compose_is no "a disk of the machine" . '.services.chat.volumes += ["/:/host"]'
chat_compose_is no "a compose from elsewhere" . '.include = ["oci://example.com/other"]'
chat_compose_is no "a secret under another name" . '.services.chat.environment.DATABASE_PASSWORD = "${SEARCH_KEY}"'
chat_compose_is no "a value of the operator in the settings" . '.configs.settings.content = "${DATABASE_PASSWORD}"'

step "Three holders, two of whom must sign"
git init -q --bare --initial-branch=main "$work/origin"
clone ci
git commit -q --allow-empty -m "Start"
git push -q origin main
clone author
for name in ada ben cho; do holder "$name"; done
event=sign/init
# Root: signers, two of three. Targets: the same, for 30 days, signed again from 14
# days before. The key of CI: timestamp for 3 days, signed daily, snapshot for 7.
# Then the first holder's own key, two signatures, and off it goes.
printf '%s\n' 1 '@ada, @ben, @cho' 2 '' \
    2 30 14 '' \
    1 0 2 3 2 3 7 4 '' \
    2 '' '' 0000 0000 '' | as ada tuf-on-ci-delegate
event_is no
# The others add their keys. It counts for nothing until all three are there.
printf '%s\n' 2 '' '' 0000 0000 '' | as ben tuf-on-ci-sign
event_is no
printf '%s\n' 2 '' '' 0000 0000 '' | as cho tuf-on-ci-sign
event_is no
signs ada 2
event_is yes
keys_are_of ada ben cho
merge
ci_signs
cp "$work/list/metadata/1.root.json" "$work/first-root.json"

port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
mkdir -p "$work/served"
ln -s "$work/list/metadata" "$work/list/targets" "$work/served/"
python3 -m http.server --bind 127.0.0.1 --directory "$work/served" "$port" >/dev/null 2>&1 &
server=$!
trap 'kill "$server"; rm -rf "$work"' EXIT
sleep 1

step "A release: the author of it proposes, two holders sign"
days_ago=2
event=sign/release-1
cd "$work/author"
git pull -q
git switch -qC "$event"
mkdir -p targets
cp "$releases/gateway-stable-2026-12-24.json" targets/gateway-stable-2026-12-24.json
git add targets
git commit -qm "List gateway-stable-2026-12-24"
author_pushes
event_is no
signs ben 1
event_is no
signs cho 1
event_is yes
merge
ci_signs
client_sees "gateway-stable-2026-12-24"
may_roll_out gateway-stable-2026-12-24 yes
may_roll_out gateway-rapid-2026-12-29 no

step "Every day: CI alone signs the timestamp, and nothing else changes"
before=$(version targets)-$(version snapshot)-$(version timestamp)
days_ago=0
ci_signs
after=$(version targets)-$(version snapshot)-$(version timestamp)
echo "     targets-snapshot-timestamp: $before, then $after"
[ "${before%-*}" = "${after%-*}" ] && [ "$before" != "$after" ] || fail "more than the timestamp changed"
client_sees "gateway-stable-2026-12-24"
# Without CI, or cut off from it, clients stop after three days.
client_sees "Expired" 4

step "A lost key: the two others put a new holder in its place"
event=sign/new-holder
holder dee
git pull -q
printf '%s\n' 1 '@ada, @ben, @dee' 2 '' '' | as ada tuf-on-ci-delegate root
printf '%s\n' 1 1 '@ada, @ben, @dee' 2 '' 0000 '' | as ada tuf-on-ci-delegate targets
event_is no
printf '%s\n' 2 '' '' 0000 0000 '' | as dee tuf-on-ci-sign
event_is no
keys_are_of ada ben dee
signs ada 2
event_is no
signs ben 2
event_is yes
merge
ci_signs
client_sees "gateway-stable-2026-12-24"

step "A release is withdrawn, the new holder signs too"
event=sign/withdraw
cd "$work/author"
git switch -q main
git pull -q
git switch -qC "$event"
git rm -q targets/gateway-stable-2026-12-24.json
git commit -qm "Withdraw gateway-stable-2026-12-24"
author_pushes
event_is no
signs dee 1
event_is no
signs ada 1
event_is yes
merge
ci_signs
client_sees "no release is listed"
may_roll_out gateway-stable-2026-12-24 no

step "A stolen CI key: the thief signs a timestamp far ahead, the holders replace the key"
cp "$work/online-test-key" "$work/stolen-key"
thief_signs() {
    python3 - "$work/list/metadata/timestamp.json" <<'END'
import sys

from securesystemslib.signer import CryptoSigner, SSlibKey
from tuf.api.metadata import Metadata

path = sys.argv[1]
timestamp = Metadata.from_file(path)
timestamp.signed.version += 1000
public = "fa472895c9756c2b9bcd1440bf867d0fa5c4edee79e9792fa9822be3dd6fcbb3"
key = SSlibKey(
    "cda7a53138556e7c0d1737e4ba32868f3cf287e78ab9366c820115ce11383d34",
    "ed25519", "ed25519", {"public": public},
)
timestamp.sign(CryptoSigner.from_priv_key_uri("file2:stolen-key", key))
timestamp.to_file(path)
END
}
thief_signs
client_sees "no release is listed"
ci_signs
client_sees "Rollback"
rm "$work/online-test-key"
openssl genpkey -algorithm ed25519 -out "$work/new-online-key" 2>>"$work/log"
event=sign/online-key
cd "$work/ada"
git switch -q main
git pull -q
# tuf-on-ci knows a single test key, so this gives it the new one where a holder
# would name the new key of the KMS.
cat >"$work/delegate" <<'END'
#!/usr/bin/env python3
import os
from importlib import import_module

from cryptography.hazmat.primitives.serialization import load_pem_private_key
from securesystemslib.signer import CryptoSigner

delegate = import_module("tuf_on_ci_sign.delegate")

with open(os.environ["CRYPTO_SIGNER_PATH_PREFIX"] + "/new-online-key", "rb") as file:
    key = CryptoSigner(load_pem_private_key(file.read(), None)).public_key
delegate.set_key_field(key, "online-uri", "file2:new-online-key")
delegate._collect_online_key = lambda _user: key
delegate.delegate()
END
chmod +x "$work/delegate"
printf '%s\n' 1 '' 0000 '' | as ada "$work/delegate" timestamp
event_is no
keys_are_of ada ben dee
signs dee 1
event_is yes
merge
ci_signs
client_sees "no release is listed"
thief_signs
client_sees "Error: List("

printf '\nThe rehearsal is complete.\n'
