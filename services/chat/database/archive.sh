#!/usr/bin/env bash
# Postgres' archive_command: archive.sh <file> <its name>
#
# All three machines send the same files, and WAL-G never writes over one. After another machine
# has taken the lead, one that comes back can have a last segment of the old timeline that goes on
# differently after the point where the new one began. Nothing after that point was ever answered
# as saved, and nothing ever reads it. So such a file is well if everything up to that point is the
# same. Any other difference is a fault: it stays, and the alarm rings.
set -euo pipefail
file=$1 name=$2
said=$(walg-cron wal-push "$file" 2>&1) && exit 0
[[ $said == *"contents differ"* && $name =~ ^[0-9A-F]{24}$ ]] || { tail -3 <<<"$said" >&2; exit 1; }
timeline=$((16#${name:0:8}))
segment=$((16#${name:8:8} * 256 + 16#${name:16:8}))
# The newest history says where each older timeline ended: "<timeline> <position> <reason>".
history=$(find "$(dirname "$file")" -maxdepth 1 -name '*.history' | sort | tail -1)
end=$([ -z "$history" ] || awk -v timeline="$timeline" '$1 == timeline { print $2 }' "$history")
[[ $end =~ ^[0-9A-F]+/[0-9A-F]+$ ]] || { echo "$name differs from the archive, on a timeline that goes on" >&2; exit 1; }
position=$((16#${end#*/}))
last=$((16#${end%/*} * 256 + (position >> 24)))
if [ "$segment" -eq "$last" ]; then
    archived=$(mktemp -u)
    trap 'rm -f "$archived"' EXIT
    wal-g wal-fetch "$name" "$archived" >/dev/null 2>&1
    cmp --bytes $((position & 16#FFFFFF)) "$file" "$archived" >&2 || { echo "$name differs from the archive before the end of its timeline" >&2; exit 1; }
elif [ "$segment" -lt "$last" ]; then
    echo "$name differs from the archive before the end of its timeline" >&2
    exit 1
fi
echo "$name: the unused rest of an older timeline is left out"
