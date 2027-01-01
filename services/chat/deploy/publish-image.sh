#!/usr/bin/env bash
# Pushes an archive, byte for byte, if it is the image that was proven and its name is free:
#
#   publish-image.sh <archive> <digest> <registry>/<name>:<tag>
#
# A name that has this very image already is well. One that has another is never given away.
# PLAIN=yes is for a registry without TLS, in tests.
set -euo pipefail
archive=$1 digest=$2 name=$3
here=$(dirname "$0")
plain=()
[ "${PLAIN:-}" != yes ] || plain=(--tls-verify=false)
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "no digest: \"$digest\"" >&2; exit 1; }
[ "$("$here/image-digest.sh" "$archive")" = "$digest" ] || { echo "this is not the image that was proven" >&2; exit 1; }
there() { skopeo inspect "${plain[@]}" --format '{{.Digest}}' "docker://$name"; }
if said=$(there 2>&1); then
    [ "$said" = "$digest" ] || { echo "$name is another image already: $said" >&2; exit 1; }
    echo "$name is there already"
    exit
fi
# Only if the registry says that there is none. Any other answer leaves it open.
case $said in *"manifest unknown"* | *"name unknown"* | *MANIFEST_UNKNOWN* | *NAME_UNKNOWN*) ;; *) echo "$said" >&2; exit 1 ;; esac
skopeo copy "${plain[@]}" --preserve-digests "oci-archive:$archive" "docker://$name"
[ "$(there)" = "$digest" ]
echo "$name is $digest"
