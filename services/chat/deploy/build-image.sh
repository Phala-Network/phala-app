#!/usr/bin/env bash
# Builds the image of a release as an archive, and prints its digest:
#
#   build-image.sh service  <out.tar>   the chat service: the same image wherever this runs
#   build-image.sh database <out.tar>   the machines of its database, with packages of today
#   build-image.sh computer <out.tar>  the computer and the system its commands run in
#   build-image.sh pool     <out.tar>   the program that makes the computers for agents
#
# Needs a buildx builder with the docker-container driver. What is built is the commit that is
# checked out. Nothing else can get in, as the builder is given the files of that commit and
# not this directory: no change that is in no commit, and no file that Git ignores.
set -euo pipefail
case $1 in
service) file=services/chat/deploy/Dockerfile context=. ;;
database) file=services/chat/database/Dockerfile context=services/chat ;;
pool) file=services/computer-pool/deploy/Dockerfile context=. ;;
computer) file=services/computer/deploy/Dockerfile context=. ;;
*) exit 2 ;;
esac
out=$(realpath "$2")
cd "$(dirname "$0")/../../.."
[ -z "$(git status --porcelain --untracked-files=no -- apps/desktop services/chat services/computer-pool services/computer)" ] ||
    { echo "There are changes that are in no commit." >&2; exit 1; }
source=$(mktemp -d)
trap 'rm -rf "$source"' EXIT
git archive HEAD apps/desktop services/chat services/computer-pool services/computer | tar -x -C "$source"
# The times in the image are those of the commit. An attestation inside it would name
# the builder and the time, so the provenance is made beside it, by the workflow.
(cd "$source" && SOURCE_DATE_EPOCH=$(git -C "$OLDPWD" log -1 --format=%ct) docker buildx build "$context" \
    --file "$file" --platform linux/amd64 --no-cache \
    --provenance=false --sbom=false --progress plain \
    --output "type=oci,dest=$out,rewrite-timestamp=true" >&2)
services/chat/deploy/image-digest.sh "$out"
