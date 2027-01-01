#!/usr/bin/env bash
# What image-digest.sh and publish-image.sh refuse: publish-image.test.sh <registry, without TLS>
# Needs skopeo, jq and an empty registry, for example `docker run -p 5000:5000 registry:2`.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd) name=$1/trial:chat-service-v1
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
export PLAIN=yes
bad() { echo "FAIL $*"; exit 1; }
refused() { local what=$1 why=$2 said; shift 2; said=$("$@" 2>&1) && bad "$what"; [[ $said == *"$why"* ]] || bad "$what: another reason: $said"; echo "ok   $what: refused"; }
blob() { local sum; sum=$(sha256sum "$2" | cut -d' ' -f1); cp "$2" "$1/blobs/sha256/$sum"; echo "$sum"; }
# image <name> <what is in it>: a small image in an archive.
image() {
    local d=$t/$1 config layer manifest; mkdir -p "$d/blobs/sha256" "$t/content"; echo "$2" >"$t/content/file"
    tar -C "$t/content" --mtime=@0 -cf "$t/layer" file; layer=$(blob "$d" "$t/layer")
    jq -nj --arg l "sha256:$layer" '{architecture: "amd64", os: "linux", config: {}, rootfs: {type: "layers", diff_ids: [$l]}}' >"$t/config"; config=$(blob "$d" "$t/config")
    jq -nj --arg c "sha256:$config" --argjson cs "$(stat -c %s "$t/config")" --arg l "sha256:$layer" --argjson ls "$(stat -c %s "$t/layer")" \
        '{schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: {mediaType: "application/vnd.oci.image.config.v1+json", digest: $c, size: $cs}, layers: [{mediaType: "application/vnd.oci.image.layer.v1.tar", digest: $l, size: $ls}]}' >"$t/manifest"
    manifest=$(blob "$d" "$t/manifest")
    jq -nj --arg m "sha256:$manifest" --argjson s "$(stat -c %s "$t/manifest")" '{schemaVersion: 2, manifests: [{mediaType: "application/vnd.oci.image.manifest.v1+json", digest: $m, size: $s}]}' >"$d/index.json"
    echo '{"imageLayoutVersion":"1.0.0"}' >"$d/oci-layout"
    tar -C "$d" -cf "$t/$1.tar" oci-layout index.json blobs
}
image one 1; image two 2
one=$("$here/image-digest.sh" "$t/one.tar") two=$("$here/image-digest.sh" "$t/two.tar") || bad "a good archive"
echo x >"$t/layer"; cp "$t/layer" "$(find "$t/one/blobs/sha256" -size +9k | head -1)"; tar -C "$t/one" -cf "$t/changed.tar" oci-layout index.json blobs
refused "an archive whose bytes are not those of its digest" "holds something else" "$here/image-digest.sh" "$t/changed.tar"
: >"$t/empty"; refused "no archive" "" "$here/image-digest.sh" "$t/empty"
refused "no digest" "no digest" "$here/publish-image.sh" "$t/one.tar" "" "$name"
refused "another image than the one that was proven" "not the image that was proven" "$here/publish-image.sh" "$t/two.tar" "$one" "$name"
"$here/publish-image.sh" "$t/one.tar" "$one" "$name" >/dev/null || bad "a good one"; echo "ok   the one that was proven: published as $one"
"$here/publish-image.sh" "$t/one.tar" "$one" "$name" >/dev/null || bad "the same once more"; echo "ok   the same once more: nothing to do"
refused "another image under a name that is taken" "another image already" "$here/publish-image.sh" "$t/two.tar" "$two" "$name"
[ "$(skopeo inspect --tls-verify=false --format '{{.Digest}}' "docker://$name")" = "$one" ] || bad "the name has another image now"
refused "a registry that does not answer" "" "$here/publish-image.sh" "$t/two.tar" "$two" "localhost:1/trial:v1"
