#!/usr/bin/env bash
# Builds the image of a release, the same one wherever it runs, and prints its digest:
#
#   build-image.sh <chat-service.oci.tar>
#
# Needs a buildx builder with the docker-container driver. What is built is the commit
# that is checked out, and nothing else: changes that are not committed are refused.
set -euo pipefail
out=$(realpath "$1")
cd "$(dirname "$0")/../../.."
[ -z "$(git status --porcelain -- apps/desktop services/chat)" ] ||
    { echo "There are changes that are in no commit." >&2; exit 1; }
# The times in the image are those of the commit. An attestation inside it would name
# the builder and the time, so the provenance is made beside it, by the workflow.
SOURCE_DATE_EPOCH=$(git log -1 --format=%ct) docker buildx build . \
    --file services/chat/deploy/Dockerfile --platform linux/amd64 --no-cache \
    --provenance=false --sbom=false --progress plain \
    --output "type=oci,dest=$out,rewrite-timestamp=true" >&2
# `docker buildx build --metadata-file` would say it too; this reads it from what was written.
tar -xOf "$out" index.json | jq -er '.manifests | if length == 1 then .[0].digest else error("more than one image") end'
