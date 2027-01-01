#!/usr/bin/env bash
# Tries to get out of the frames for previews and of PDFs in three browsers, in a container whose only
# name server is the test's own, so that even a looked-up name is noticed.
#
#   apps/desktop/tests/preview/run.sh [arguments for playwright test]
#
# CHAT_IMAGE needs node and Playwright with its browsers.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../../../.." && pwd)
image=${CHAT_IMAGE:?a container image with Playwright}
contain() {
  docker run --rm --init --cpus 2 --ipc host --dns 127.0.0.1 --sysctl net.ipv4.ip_unprivileged_port_start=0 \
    --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$repo:$repo" -w "$repo/apps/desktop" --entrypoint bash "$image" -ec "$@"
}
# The headers of a real build, with the frames as its web server has them.
contain '
  node src/nsh/chat/preview/hash.mjs
  site=.nsh/preview
  rm -rf "$site" && mkdir -p "$site/assets/src/nsh/chat"
  echo "{\"addresses\":[\"https://chat.test\"],\"releases\":{},\"signIn\":{}}" > .nsh/preview.json
  node scripts/stage-chat.mjs --service .nsh/preview.json
  cp .nsh/chat/_headers "$site/" && cp -r src/nsh/chat/preview "$site/assets/src/nsh/chat/"
  cp src/nsh/chat/app/host.js "$site/"
  mkdir "$site/assets/pdf" && cp .nsh/chat/node_modules/pdfjs-dist/* src/nsh/chat/documents/pdf-thread.js "$site/assets/pdf/"
  echo "<!doctype html><title>The chat</title>" > "$site/index.html"'
# Side by side, each browser with listeners of its own.
running=()
for browser in chromium firefox webkit; do
  contain 'npx playwright test --config tests/preview/playwright.config.mjs --project "$@"' bash "$browser" "$@" &
  running+=($!)
done
status=0
for each in "${running[@]}"; do wait "$each" || status=1; done
exit "$status"
