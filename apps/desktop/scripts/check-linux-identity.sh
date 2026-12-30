#!/usr/bin/env bash
# Checks how an installed desktop package identifies itself: one visible entry,
# a hidden one under the previous identifier for pinned launchers, both link
# schemes, and the directory that existing Open at Login entries start.
set -euo pipefail
applications=/usr/share/applications
current="$applications/com.phala.app.desktop"
previous="$applications/org.dstack.private-ai-proxy.desktop"
for entry in "$current" "$previous"; do
  grep -Fxq 'Exec=private-ai-proxy-desktop %u' "$entry"
  for scheme in com.phala.app org.dstack.private-ai-proxy; do
    grep -Eq "^MimeType=(.*;)?x-scheme-handler/$scheme;" "$entry"
  done
done
grep -Fxq 'StartupWMClass=com.phala.app' "$current"
grep -Fxq 'NoDisplay=true' "$previous"
if grep -q '^NoDisplay=' "$current" || grep -q '^StartupWMClass=' "$previous"; then
  echo 'The desktop entries would show two apps' >&2
  exit 1
fi
test -s /usr/share/pixmaps/com.phala.app.png
test -x /usr/lib/org.dstack.private-ai-proxy/private-ai-proxy-desktop
