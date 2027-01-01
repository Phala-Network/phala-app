#!/usr/bin/env bash
# Makes our own certificate authority, if there is none yet, and a certificate for each machine:
#
#   certificates.sh <directory> <machines.json>
#
# machines.json: {"a": "<app id>.<gateway's domain>", …}. Whoever holds `ca.key` can pass for a
# machine of the database; it is needed again only for a new machine, or before they run out.
set -euo pipefail
cd "$1"
machines=$(realpath "$OLDPWD/$2" 2>/dev/null || realpath "$2")
umask 077
days=1825
[ -f ca.key ] || openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ca.key -out ca.crt -days $days -subj "/CN=Phala Chat database" \
    -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign 2>/dev/null
jq -r 'to_entries[] | "\(.key) \(.value)"' "$machines" | while read -r name machine; do
    [ ! -f "$name.crt" ] || continue
    names=$(for port in 2379 2380 5432 8008; do echo "DNS:${machine%%.*}-${port}s.${machine#*.}"; done | paste -sd,)
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout "$name.key" -subj "/CN=$name" 2>/dev/null |
        openssl x509 -req -CA ca.crt -CAkey ca.key -days $days -out "$name.crt" \
            -extfile <(printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth,clientAuth\nkeyUsage=digitalSignature\n' "$names") 2>/dev/null
    echo "$name: $names"
done
