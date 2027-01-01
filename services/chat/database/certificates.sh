#!/usr/bin/env bash
# Makes a certificate of our own authority, and the authority if there is none yet:
#
#   certificates.sh <directory> <name> [<app id>.<gateway's domain>]
#
# With an address for a machine, without one for whoever runs operate.sh. A machine with a new
# address needs a new one: an existing file is never used again in silence.
set -euo pipefail
cd "$1"
name=$2 address=${3:-}
umask 077
[ ! -e "$name.crt" ] || { echo "$1/$name.crt is there already" >&2; exit 1; }
ec=(-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes)
[ -f ca.key ] || openssl req -x509 "${ec[@]}" -keyout ca.key -out ca.crt -days 1825 -subj "/CN=Phala Chat database" \
    -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign 2>/dev/null
uses=clientAuth
[ -z "$address" ] || uses="$uses,serverAuth
subjectAltName=DNS:${address%%.*}-5432s.${address#*.}"
openssl req "${ec[@]}" -keyout "$name.key" -subj "/CN=$name" 2>/dev/null |
    openssl x509 -req -CA ca.crt -CAkey ca.key -days 1825 -out "$name.crt" -extfile <(echo "extendedKeyUsage=$uses") 2>/dev/null
echo "$name.crt"
