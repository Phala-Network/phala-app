#!/bin/bash
# Pictures of the desktop app's Chat with its sample data, light and dark:
#   phone/mac-pictures.sh <directory for pictures>
# For a disposable Mac only: it starts the app's service and changes the system's appearance.
set -euo pipefail
cd "$(dirname "$0")/.."
shots=$1
mkdir -p "$shots"

npm run build:sidecars:debug -- --with-chat
log=$(mktemp)
nsh run AppWithChat.tsx > >(tee "$log") 2>&1 &
app=$!
trap 'kill $app' EXIT
# The first start builds its native module.
until grep -q "Built AppWithChat" "$log"; do kill -0 $app; sleep 5; done

# The owner, layer and size of every window there is.
windows() {
  swift - <<'SWIFT'
import CoreGraphics
for window in CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as! [[String: Any]] {
  print(window["kCGWindowOwnerName"] ?? "", window["kCGWindowLayer"] ?? "", window["kCGWindowIsOnscreen"] ?? "hidden", window["kCGWindowBounds"] ?? "")
}
SWIFT
}
# The app's window, once there is one.
window() {
  swift - <<'SWIFT'
import CoreGraphics
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
for window in windows where window["kCGWindowLayer"] as? Int == 0 {
  let owner = (window["kCGWindowOwnerName"] as? String ?? "").lowercased()
  if owner.contains("phala") || owner.contains("nsh") { print(window["kCGWindowNumber"]!); break }
}
SWIFT
}
# nsh builds the app itself after that, and says nothing about it: only the time without a build counts.
tries=12
until id=$(window); [ -n "$id" ] || [ $tries = 0 ]; do
  kill -0 $app
  pgrep -x cargo > /dev/null || tries=$((tries - 1))
  sleep 10
done
if [ -z "$id" ]; then
  echo "no window of the app; all windows:"
  windows
  screencapture -x "$shots/no-window.png"
  # What the app waits for.
  ps -axo pid,ppid,etime,comm | grep -iE "phala|nsh" || true
  for process in $(pgrep -if "phala|nsh"); do
    sample "$process" 1 -file "$shots/process-$process.txt" > /dev/null 2>&1 || true
  done
  exit 1
fi

for dark in false true; do
  osascript -e "tell application \"System Events\" to tell appearance preferences to set dark mode to $dark"
  sleep 10
  screencapture -x -o -l "$id" "$shots/desktop-$([ $dark = true ] && echo dark || echo light).png"
done
