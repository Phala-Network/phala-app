#!/usr/bin/env bash
# Checks the signed app and disk image of the Chat trial: check-trial-macos.sh <app> <dmg>
set -euo pipefail
app="$1" dmg="$2"
info() { /usr/libexec/PlistBuddy -c "Print :$1" "$app/Contents/Info.plist"; }
test "$(info CFBundleIdentifier)" = com.phala.chat.trial
test "$(info CFBundleName)" = 'Phala Chat Trial'
test "$(info CFBundleURLTypes:0:CFBundleURLSchemes:0)" = com.phala.chat.trial
test -n "$(info NSMicrophoneUsageDescription)"
for program in phala-chat-trial private-ai-proxy private-ai-proxy-service private-ai-proxy-helper phala-pdf-reader; do
  test "$(xcrun lipo -archs "$app/Contents/MacOS/$program")" = arm64
done
codesign --verify --deep --strict --verbose=2 "$app"
details="$(codesign --display --verbose=4 "$app" 2>&1)"
grep '^Authority=Developer ID Application:' <<<"$details"
entitlements="$(codesign --display --entitlements - --xml "$app" 2>/dev/null)"
grep -q com.apple.security.device.audio-input <<<"$entitlements"
xcrun stapler validate "$app"
xcrun stapler validate "$dmg"
spctl --assess --type execute --verbose=4 "$app"
spctl --assess --type open --context context:primary-signature --verbose=4 "$dmg"
hdiutil verify "$dmg"
