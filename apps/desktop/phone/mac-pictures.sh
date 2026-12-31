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

# The windows and menus of the system. A Mac may refuse the keys and clicks of a
# script, which costs only these pictures.
optional() { "$@" || echo "not pictured: $*"; }
events() { osascript -e "tell application \"System Events\" to $1" > /dev/null; }
whole() { sleep 3; screencapture -x "$shots/$1.png"; }
# The app's other window.
second() {
  swift - "$id" <<'SWIFT'
import CoreGraphics
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
let first = Int(CommandLine.arguments[1])!
let owner = windows.first { $0["kCGWindowNumber"] as? Int == first }?["kCGWindowOwnerPID"] as? Int
for window in windows where window["kCGWindowLayer"] as? Int == 0 && window["kCGWindowOwnerPID"] as? Int == owner {
  if let number = window["kCGWindowNumber"] as? Int, number != first { print(number); break }
}
SWIFT
}
# Clicks the account button, at the lower left of the first window.
account() {
  swift - "$id" <<'SWIFT'
import CoreGraphics
import Foundation
let windows = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(CommandLine.arguments[1])!) as! [[String: Any]]
let frame = CGRect(dictionaryRepresentation: windows[0]["kCGWindowBounds"] as! CFDictionary)!
let place = CGPoint(x: frame.minX + 200, y: frame.maxY - 33)
for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
  CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: place, mouseButton: .left)!.post(tap: .cghidEventTap)
  Thread.sleep(forTimeInterval: 0.2)
}
SWIFT
}
settings() {
  local other
  other=$(second)
  [ -n "$other" ] && screencapture -x -o -l "$other" "$shots/settings-$1.png"
}
process='(first process whose unix id is '$(swift - "$id" <<'SWIFT'
import CoreGraphics
let windows = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(CommandLine.arguments[1])!) as! [[String: Any]]
print(windows[0]["kCGWindowOwnerPID"]!)
SWIFT
)')'
optional events "set frontmost of $process to true"
optional account
whole menu-account
optional events "key code 53" # Escape
optional events "tell $process to click menu bar item \"Edit\" of menu bar 1"
whole menu-edit
optional events "key code 53"
optional events 'keystroke "," using command down'
whole settings-and-chat
optional settings dark
optional events "tell appearance preferences to set dark mode to false"
sleep 5
optional settings light
