#!/usr/bin/env bash
# Tries the image of the page as it will stand: a stand-in for the platform's gateway, the real
# dstack-ingress with a certificate of our own, the page, and a store with the release list.
# In containers, without a way out.
#
#   test.sh <image, built with LIST=https://list.example.test/trial>
#
# KEEP=yes leaves it standing: network page-test, https://chat.example.test, for a browser.
set -euo pipefail
image=$1
cd "$(dirname "$0")"
ingress=$(sed -n 's/^ *image: \(.*dstack-ingress.*\)/\1/p' compose.yaml)
site=https://chat.example.test
work=$(mktemp -d)
clear_away() { docker ps -aq --filter label=page-test | xargs -r docker rm -fv >/dev/null; docker network rm page-test page-test-inside >/dev/null 2>&1 || true; }
clear_away
trap '[ "${KEEP:-}" = yes ] || clear_away; rm -rf "$work"' EXIT
failed=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: \"$2\", not \"$3\""; failed=1; fi; }
start() { docker run -d --label page-test "$@" >/dev/null; }

mkdir -p "$work"/{tls,list/trial/metadata}
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=test -addext "subjectAltName=DNS:chat.example.test,DNS:list.example.test" -keyout "$work/tls/key" -out "$work/tls/crt" 2>/dev/null
echo '{"version": 1}' >"$work/list/trial/metadata/timestamp.json"
echo '<script>alert(1)</script>' >"$work/list/trial/metadata/page.html"
cat >"$work/list.conf" <<'END'
server { listen 443 ssl; ssl_certificate /tls/crt; ssl_certificate_key /tls/key; root /list;
  location = /trial/metadata/away.json { return 302 https://elsewhere.test/; }
  add_header Set-Cookie a=b always; add_header Clear-Site-Data '"*"' always; }
END
cat >"$work/gateway.cfg" <<'END'
defaults
 mode tcp
 timeout connect 5s
 timeout client 1m
 timeout server 1m
listen gateway
 bind :443
 server ingress ingress:443 send-proxy-v2
END
chmod -R a+rX "$work"

docker network create --internal --label page-test page-test >/dev/null
docker network create --internal --label page-test page-test-inside >/dev/null
start --name page-test-list --network page-test-inside --network-alias list.example.test -v "$work/tls:/tls:ro" -v "$work/list:/list:ro" -v "$work/list.conf:/etc/nginx/conf.d/default.conf:ro" nginx:1.30.9-alpine
# As in compose.yaml, and with one address that it can trust.
start --name page-test-page --network page-test-inside --network-alias page --read-only --tmpfs /tmp:size=64m,mode=1777 --cap-drop ALL --security-opt no-new-privileges -v "$work/tls/crt:/etc/ssl/certs/ca-certificates.crt:ro" "$image"
# Its own scripts write the settings. Only the certificate does not come from Let's Encrypt.
start --name page-test-ingress --network page-test-inside --network-alias ingress -v "$work/tls:/tls:ro" --entrypoint bash \
    -e TARGET_ENDPOINT=page:8080 -e ALPN=h2,http/1.1 -e ACCEPT_PROXY_PROTOCOL=true -e SEND_PROXY_PROTOCOL=true -e TIMEOUT_CLIENT=2m -e TIMEOUT_SERVER=2m "$ingress" -ec '
    . /scripts/functions.sh; . /scripts/haproxy-lib.sh
    MAXCONN=4096 TIMEOUT_CONNECT=10s EVIDENCE_SERVER=true EVIDENCE_PORT=80
    mkdir -p /etc/haproxy/certs; cat /tls/crt /tls/key >/etc/haproxy/certs/test.pem
    haproxy_emit_global; haproxy_emit_tls_frontend ":443$(haproxy_accept_proxy)"; haproxy_emit_backends
    exec haproxy -W -db -f /etc/haproxy/haproxy.cfg'
# In both networks before it starts, as it looks for the ingress at once.
docker create --label page-test --name page-test-gateway --network page-test --network-alias chat.example.test --sysctl net.ipv4.ip_unprivileged_port_start=0 -v "$work/gateway.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro" haproxy:3.2 >/dev/null
docker network connect page-test-inside page-test-gateway
docker start page-test-gateway >/dev/null
for who in visitor other; do start --name page-test-$who --network page-test -v "$work/tls:/tls:ro" --entrypoint sleep curlimages/curl:8.17.0 infinity; done
ask() { docker exec page-test-visitor curl -sS --max-time 20 --cacert /tls/crt "$@"; }
head_of() { ask -o /dev/null -D - "${@:2}" "$site$1" | tr -d '\r'; }
# header <name> <path> [options of curl…]
header() { head_of "$2" "${@:3}" | sed -n "s/^$1: //Ip" | paste -sd'|'; }
status() { ask -o /dev/null -w '%{http_code}' "${@:2}" "$site$1"; }
for _ in $(seq 60); do [ "$(status / 2>/dev/null || true)" != 200 ] || break; sleep 0.5; done
[ "$(status /)" = 200 ] || { echo "FAIL the page does not answer"; docker logs page-test-gateway 2>&1 | tail -3; exit 1; }

time=/list/metadata/timestamp.json
check "the release list is there, and nobody keeps it" "$(ask "$site$time") $(header cache-control $time)" '{"version": 1} no-store'
echo '{"version": 2}' >"$work/list/trial/metadata/timestamp.json"
changed=$SECONDS

page=$(ask "$site/")
script=/$(grep -oE 'src="\./[^"]+\.js"|href="\./[^"]+\.js"' <<<"$page" | head -1 | sed 's/.*"\.\/\(.*\)"/\1/')
wasm=$(docker exec page-test-page find /site -name 'nsh.*.wasm' | sed 's|^/site||' | head -1)
check "the page is there, over HTTP/2" "$(ask -o /dev/null -w '%{http_code} %{http_version}' "$site/")" "200 2"
check "and over HTTP/1.1" "$(ask --http1.1 -o /dev/null -w '%{http_code} %{http_version}' "$site/")" "200 1.1"
for at in / /index.html /manifest.webmanifest; do check "$at is asked for anew each time" "$(header cache-control $at)" no-cache; done
[[ $(header content-security-policy /) == "default-src 'self'; "*"frame-ancestors 'none'"* ]] && echo "ok   the page has its policy" || { echo "FAIL the page's policy"; failed=1; }
check "a script is kept for good" "$(header cache-control "$script")" "public, max-age=31536000, immutable"
check "and is one" "$(header content-type "$script")" "application/javascript; charset=utf-8"
check "the 10 MB come compressed" "$(header content-encoding "$wasm" --compressed) $(header content-type "$wasm")" "gzip application/wasm"
check "and whole" "$(ask --compressed "$site$wasm" | sha256sum)" "$(docker exec page-test-page cat "/site$wasm" | sha256sum)"
etag=$(header etag /)
check "what did not change is not sent again" "$(status / -H "If-None-Match: $etag") $(header cache-control / -H "If-None-Match: $etag")" "304 no-cache"
for at in /nothing.js /assets/ /assets /_headers /list/ /list/metadata/ /list/metadata/9.root.json /list/metadata/away.json /evidence; do check "$at is not there, and nobody keeps that" "$(status $at) $(header cache-control $at)" "404 no-store"; done
check "no way leads out of the folder" "$(status /..%2f..%2fetc/passwd) $(status /../etc/passwd --path-as-is)" "400 400"
check "nothing is taken" "$(status / -X POST -d x)" 405

at=/list/metadata/page.html
check "what is no list is data all the same" "$(header content-type $at) $(header x-content-type-options $at) $(header content-security-policy $at)" "application/json nosniff default-src 'none'; sandbox"
check "and sets nothing" "$(header set-cookie $at)$(header clear-site-data $at)" ""

other() { docker exec page-test-other curl -sS --max-time 20 --cacert /tls/crt "$@"; }
many=$(ask --parallel --parallel-max 100 -o /dev/null -w '%{http_code}\n' "$site/manifest.webmanifest?[1-6000]" | sort | uniq -c | sort -rn | awk '{printf "%s ", $2}')
check "one visitor who asks without end is slowed down" "$many" "200 429 "
check "and keeps nobody else out" "$(other -o /dev/null -w '%{http_code}' "$site/")" 200

# As long as an answer of the store is good.
outlast() { local left=$(($1 + 31 - SECONDS)); [ $left -le 0 ] || sleep $left; }
outlast $changed; other -o /dev/null "$site$time"; sleep 1
check "a newer list is there within a minute" "$(other "$site$time")" '{"version": 2}'
changed=$SECONDS; docker stop -t 1 page-test-list >/dev/null; outlast $changed
check "without the store, and without its name, the last one goes on" "$(other -w ' %{http_code}' "$site$time" | tr -d '\n')" '{"version": 2} 200'
visitor=$(docker inspect -f '{{(index .NetworkSettings.Networks "page-test").IPAddress}}' page-test-visitor)
check "the page writes no visitor down" "$(docker logs page-test-page 2>&1 | grep -cF "$visitor" || true)" 0
exit $failed
