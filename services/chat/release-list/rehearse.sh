#!/usr/bin/env bash
# Rehearses README.md with test keys: SoftHSM stands in for the hardware keys and
# a file for the key of CI. Everything lives in one directory and goes nowhere.
#
#   rehearse.sh <directory of tuf-on-ci> <program that reads the list>
#
# Needs tuf-on-ci and tuf-on-ci-sign on the PATH, softhsm2, faketime and openssl.
set -euo pipefail

tuf_on_ci=$(realpath "$1")
read_list=$(realpath "$2")
here=$(dirname "$(realpath "$0")")
releases=$here/../../../apps/desktop/aci-client/src/aci/verifier/fixtures/releases
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

export HOME=$work TZ=UTC
export TUF_ON_CI_TEST_KEY=online-test-key CRYPTO_SIGNER_PATH_PREFIX=$tuf_on_ci/tests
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

# A person with a hardware key.
holder() {
    clone "$1"
    mkdir "$work/$1-key"
    echo "directories.tokendir = $work/$1-key" >"$work/$1.conf"
    openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 -out "$work/key.pem" 2>>"$work/log"
    export SOFTHSM2_CONF=$work/$1.conf
    softhsm2-util --init-token --slot 0 --label "$1" --so-pin 0000 --pin 0000 >>"$work/log"
    softhsm2-util --import "$work/key.pem" --token "$1" --label "$1" --id 02 --pin 0000 >>"$work/log"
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
}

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
client_sees "no gateway release is listed"
may_roll_out gateway-stable-2026-12-24 no

printf '\nThe rehearsal is complete.\n'
