#!/usr/bin/env bash
# Runs a released package and the Chat trial side by side, as one user, in a new
# container (as root): check-trial-beside-linux.sh <released.deb> <trial.deb>
# The container needs SYS_PTRACE, to see what another user runs as real root does, and
# Xvfb, openbox, a session bus, xdotool, jq and ss. With SHOTS=<folder> it leaves pictures.
set -euo pipefail
[ -e /.dockerenv ] || { echo "Not outside a container: this installs and removes packages." >&2; exit 1; }
released="$(realpath "$1")" trial="$(realpath "$2")"
old_cli=/usr/bin/private-ai-proxy new_cli=/usr/lib/phala-chat-trial/private-ai-proxy
user=colleague home=/home/colleague
old_data=$home/.local/share/org.dstack.private-ai-proxy new_data=$home/.local/share/com.phala.chat.trial
old_settings=$home/.config/private-ai-proxy new_settings=$home/.config/phala-chat-trial
step() { printf '\n== %s\n' "$*"; }
install() { DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$1" >/dev/null; }
remove() { DEBIAN_FRONTEND=noninteractive apt-get remove -y "$1" >/dev/null; }
as() { runuser -u "$user" -- env HOME="$home" DISPLAY=:7 DBUS_SESSION_BUS_ADDRESS="$bus" XDG_RUNTIME_DIR=/run/user/1500 "$@"; }
running() { # the process that runs this executable
  local process
  for process in /proc/[0-9]*; do
    if [ "$(readlink "$process/exe" 2>/dev/null)" = "$1" ]; then echo "${process#/proc/}"; return; fi
  done
  return 1
}
until_true() { for _ in $(seq 120); do if "$@" >/dev/null 2>&1; then return; fi; sleep 0.25; done; echo "Never true: $*" >&2; exit 1; }
gone() { ! running "$1"; }
window() { as xdotool search --onlyvisible --name "$1"; }
old_app=/usr/lib/org.dstack.private-ai-proxy/private-ai-proxy-desktop old_service=/usr/lib/org.dstack.private-ai-proxy/private-ai-proxy-service
new_app=/usr/lib/phala-chat-trial/phala-chat-trial new_service=/usr/lib/phala-chat-trial/private-ai-proxy-service
open_old() { as "$(basename "$old_app")" >/tmp/old.log 2>&1 & until_true running "$old_service"; until_true as "$old_cli" --json status; }
open_new() { as phala-chat-trial >/tmp/new.log 2>&1 & until_true running "$new_service"; until_true as "$new_cli" --json status; }
settings() { as "$1" --json settings show | jq -S .settings; }
sums() { find "$@" -type f -exec sha256sum {} + | sort; }
shot() { if [ -n "${SHOTS:-}" ]; then sleep 3; as xwd -root -silent | convert xwd:- "$SHOTS/$1.png"; fi; }

step "Install both"
install "$released"
find /etc/apt -type f | sort > /tmp/apt-before
install "$trial"
find /etc/apt -type f | sort | diff /tmp/apt-before -
shared="$(comm -12 <(dpkg -L "$(dpkg-deb -f "$released" Package)" | sort) <(dpkg -L phala-chat-trial | sort) | while read -r path; do [ -d "$path" ] || echo "$path"; done)"
test -z "$shared"
echo "No file in common, and no new package source"

step "Start both"
useradd --create-home --uid 1500 "$user"
mkdir -p /run/user/1500 "$home/.codex" && chown "$user" /run/user/1500 && chmod 700 /run/user/1500
echo 'model = "mine"' > "$home/.codex/config.toml" && chown -R "$user" "$home/.codex"
Xvfb :7 -screen 0 1500x1000x24 >/dev/null 2>&1 &
bus="$(runuser -u "$user" -- dbus-daemon --session --fork --print-address)"
as openbox >/dev/null 2>&1 &
echo | as gnome-keyring-daemon --unlock --components=secrets >/dev/null
open_old
open_new
until_true window 'Phala Chat Trial'
until_true window 'Private AI Proxy|^Phala$'
ports="$(ss -Hltn | awk '{print $4}' | sort | tee /dev/stderr | xargs)"
test "$ports" = '127.0.0.1:4180 127.0.0.1:4190'
shot both
echo "Both windows are open, and each has its own background service and port"

step "Change settings in both"
before="$(sums "$old_settings")"
as "$new_cli" --yes --json settings set local-api.port 4195 >/dev/null
as "$new_cli" --yes --json settings set notifications.enabled false >/dev/null
test "$before" = "$(sums "$old_settings")"
before="$(sums "$new_settings")"
as "$old_cli" --yes --json settings set local-api.port 4185 >/dev/null
test "$before" = "$(sums "$new_settings")"
settings "$old_cli" > /tmp/old-settings
settings "$new_cli" > /tmp/new-settings
jq -e '.notifications.enabled' /tmp/old-settings >/dev/null
jq -e '.notifications.enabled == false' /tmp/new-settings >/dev/null
until_true sh -c "ss -Hltn | grep -q '127.0.0.1:4185 ' && ss -Hltn | grep -q '127.0.0.1:4195 '"
echo "Each change is in its own app alone"

step "The trial connects no agent"
codex="$(sums "$home/.codex")"
test "$(as "$old_cli" --json agents list | jq length)" -gt 0
test "$(as "$new_cli" --json agents list)" = '[]'
test "$codex" = "$(sums "$home/.codex")"
echo "The released app offers agents, the trial none, and Codex is as it was"

step "Remove the trial: the released app goes on"
old_pids="$(running "$old_app") $(running "$old_service")"
new_files="$(sums "$new_settings")"
remove phala-chat-trial
until_true gone "$new_app" && until_true gone "$new_service"
test ! -e /usr/bin/phala-chat-trial && test ! -e /usr/lib/phala-chat-trial
test "$old_pids" = "$(running "$old_app") $(running "$old_service")"
settings "$old_cli" | diff /tmp/old-settings -
test "$new_files" = "$(sums "$new_settings")" && test -d "$new_data"
echo "The same processes $old_pids still run, and both apps' data is there"

step "Install the trial again, then remove the released app: the trial goes on"
install "$trial"
open_new
settings "$new_cli" | diff /tmp/new-settings -
new_pids="$(running "$new_app") $(running "$new_service")"
remove "$(dpkg-deb -f "$released" Package)"
test "$new_pids" = "$(running "$new_app") $(running "$new_service")"
settings "$new_cli" | diff /tmp/new-settings -
test -d "$old_data" && test -d "$old_settings"
shot trial-alone
echo "The same processes $new_pids still run, with the settings from before"
step "All passed"
