#!/usr/bin/env bash
# Runs the web app in a browser against a service on real hardware, with the vendor's
# real root: apps/desktop/tests/chat/machine.sh <settings.json>
#
# The settings are those of scripts/stage-chat.mjs, with the machine's release in
# `releases.service`, worked out apart from the machine. The service has to allow
# http://localhost:8123. CHAT_IMAGE is that of run.sh.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../../../.." && pwd)
work=apps/desktop/.nsh/run
mkdir -p "$repo/$work"
cp "$1" "$repo/$work/machine.json"
docker run --rm --init --cpus 4 -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$repo:$repo" -w "$repo/apps/desktop" \
  --entrypoint sh "${CHAT_IMAGE:?a container image with nsh and Playwright}" -c '
  node chat-web/build.mjs && node scripts/stage-chat.mjs --service .nsh/run/machine.json &&
  (cd .nsh/chat && nsh check . && nsh package . --target web --out ../run/web) &&
  CHAT_SETTINGS=.nsh/run/machine.json npx playwright test --config tests/chat/playwright.config.mjs'
