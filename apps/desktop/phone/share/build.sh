#!/bin/bash
# Builds the share extension for an iPhone and for the simulator, into the
# staged phone app. `nsh package` takes it from there and adds the version:
#   phone/share/build.sh .nsh/phone
set -euo pipefail

app="$(cd "$1" && pwd)"
cd "$(dirname "$0")"
of() { plutil -extract "$1" raw "$app/nsh.json"; }

build() { # <sdk> <target> <platform>
  local bundle="$app/share/$1/Share.appex"
  mkdir -p "$bundle"
  cp -R Info.plist ./*.lproj "$bundle"
  plutil -insert CFBundleIdentifier -string "$(of id).Share" "$bundle/Info.plist"
  plutil -insert CFBundleDisplayName -string "$(of name)" "$bundle/Info.plist"
  plutil -insert CFBundleSupportedPlatforms -json "[\"$3\"]" "$bundle/Info.plist"
  xcrun --sdk "$1" swiftc -swift-version 5 -O -parse-as-library -application-extension \
    -module-name Share -target "$2" -Xlinker -e -Xlinker _NSExtensionMain \
    ShareViewController.swift -o "$bundle/Share"
}

build iphoneos arm64-apple-ios17.0 iPhoneOS
build iphonesimulator arm64-apple-ios17.0-simulator iPhoneSimulator
