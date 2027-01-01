#!/usr/bin/env bash
# Prints the digest of the one image in an archive, after a look whether the archive holds the
# bytes that the digest promises: image-digest.sh <archive>
set -euo pipefail
digest=$(tar -xOf "$1" index.json | jq -er '.manifests | if length == 1 then .[0].digest else error("not one image") end')
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "no digest: $digest" >&2; exit 1; }
blob() { tar -xOf "$1" "blobs/sha256/${2#sha256:}"; }
for one in "$digest" $(blob "$1" "$digest" | jq -er '.config.digest, .layers[].digest'); do
    [ "sha256:$(blob "$1" "$one" | sha256sum | cut -d' ' -f1)" = "$one" ] || { echo "$one holds something else" >&2; exit 1; }
done
echo "$digest"
