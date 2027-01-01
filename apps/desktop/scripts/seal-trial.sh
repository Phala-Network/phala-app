#!/usr/bin/env bash
# Encrypts the packages of the Chat trial for one reader. Everybody with a GitHub
# account can download the files of a public repository's jobs:
#   TRIAL_RECIPIENT=<PEM certificate> bash scripts/seal-trial.sh <folder> <package>...
# Only the holder of the certificate's private key opens them (docs/distribution.md).
set -euo pipefail
out="$1"
shift
mkdir -p "$out"
certificate="$(mktemp)"
trap 'rm -f "$certificate"' EXIT
printf '%s\n' "${TRIAL_RECIPIENT:?The certificate of whoever gives the packages out is missing}" > "$certificate"
for package in "$@"; do
  test -s "$package"
  name="$(basename "$package")"
  openssl cms -encrypt -binary -aes-256-cbc -outform DER -in "$package" -out "$out/$name.cms" "$certificate"
  # The sum of what was encrypted, to compare after opening.
  openssl dgst -sha256 -r "$package" | sed "s| .*| *$name|" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
done
