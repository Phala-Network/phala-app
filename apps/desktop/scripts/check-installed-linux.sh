#!/usr/bin/env bash
set -euo pipefail
deb="release/private-ai-proxy-${VERSION}-linux-$PAP_CLI_ARCH.deb"
package=$(dpkg-deb -f "$deb" Package)
if dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed'; then
  echo 'Refusing to replace an existing installation'
  exit 1
fi
scratch=$(mktemp -d "$RUNNER_TEMP/pap-installed.XXXXXX")
read -r -a binaries <<< "$PAP_BINARIES"
read -r -a aliases <<< "$PAP_ALIASES"
upgraded_home="$scratch/home"
as_upgraded_user() {
  env -u XDG_CONFIG_HOME -u XDG_DATA_HOME HOME="$upgraded_home" /usr/bin/private-ai-proxy "$@"
}
cleanup() {
  local status=$?
  if [[ -d "$upgraded_home" ]]; then as_upgraded_user --yes service stop || true; fi
  if dpkg-query -W "$package" >/dev/null 2>&1; then
    sudo apt-get remove -y "$package" || status=1
  fi
  for binary in private-ai-proxy-desktop "${binaries[@]}" "${aliases[@]}"; do
    if [[ -e "/usr/bin/$binary" ]]; then status=1; fi
  done
  rm -rf "$scratch"
  return "$status"
}
trap cleanup EXIT
# Replay the in-app updater's transaction over the published stable
# package. The updater stops its own backend first: packages up to
# 0.1.7-beta.n refuse to upgrade while another of their processes runs.
cp "$RUNNER_TEMP/desktop-stable-feed.json" "$scratch/latest.json"
stable_url="$(jq -er --arg target "linux-$(uname -m)-deb" '.platforms[$target].url' "$scratch/latest.json")"
curl -fsSL -o "$scratch/stable.deb" "$stable_url"
sudo apt-get install -y "$scratch/stable.deb"
mkdir "$upgraded_home"
as_upgraded_user --yes settings set notifications.enabled false
as_upgraded_user service start
sudo dpkg -i "$deb"
bash scripts/check-linux-identity.sh
# The new version replaces the running backend and keeps its data.
as_upgraded_user --yes service restart
as_upgraded_user --json status | jq -e --arg version "$VERSION" '.backend.version == $version' >/dev/null
as_upgraded_user --json settings show | jq -e '.settings.notifications.enabled == false' >/dev/null
test -d "$upgraded_home/.local/share/org.dstack.private-ai-proxy"
as_upgraded_user --yes service stop
test "$(dpkg-query -W -f='${Version}' "$package")" = "$(dpkg-deb -f "$deb" Version)"
test -s /usr/lib/org.dstack.private-ai-proxy/nsh/bundle.nshc
test -s /usr/lib/org.dstack.private-ai-proxy/nsh/app.json
/usr/bin/pap --json cli status | jq -e '.installed and .systemManaged' >/dev/null
node scripts/packaged-sidecars-smoke.mjs /usr/bin
# Install again over the running app and backend, as later in-app updates do.
xvfb-run -a dbus-run-session -- node scripts/native-backend-smoke.mjs /usr/bin sudo dpkg -i "$deb"
# The RPM upgrade and removal, without its GTK dependencies.
if [[ "$PAP_CLI_ARCH" == x64 ]]; then
  curl -fsSL -o "$scratch/stable.rpm" "$(jq -er '.platforms["linux-x86_64-rpm"].url' "$scratch/latest.json")"
  cp "release/private-ai-proxy-${VERSION}-linux-x64.rpm" "$scratch/new.rpm"
  cp scripts/check-linux-identity.sh "$scratch/check.sh"
  docker run --rm --volume "$scratch:/check:ro" fedora:43@sha256:f01112b9a1f1d0504ad962d9adfa401425033f8ab067e0a821904ebdde5b8ca5 bash -euxc '
    rpm -i --nodeps /check/stable.rpm
    rpm -U --nodeps --replacepkgs /check/new.rpm
    bash /check/check.sh
    rpm -e private-ai-proxy
    test ! -e /usr/share/applications/com.phala.app.desktop
    test ! -e /usr/share/applications/org.dstack.private-ai-proxy.desktop
    test ! -e /usr/lib/org.dstack.private-ai-proxy/private-ai-proxy-desktop
  '
fi
