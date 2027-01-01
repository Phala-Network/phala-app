#!/usr/bin/env bash
# While an update is under way, an instance of the release before still runs on the
# database that the new one has migrated. This runs the tests of an earlier commit's
# service on the migrations of this one.
#
#   DATABASE_URL=… services/chat/tests/previous.sh <commit of the release that runs>
set -euo pipefail
cd "$(dirname "$0")/../../.."
before=$(git rev-parse --verify "$1^{commit}")
migrations=services/chat/migrations
if ! git cat-file -e "$before:$migrations" 2>/dev/null; then
  echo "There was no service at $before."
  exit
fi
# One that is not committed yet counts too.
if git diff --quiet "$before" -- "$migrations" && [ -z "$(git ls-files --others "$migrations")" ]; then
  echo "The database is as it was at $before."
  exit
fi
if ! git diff --quiet --diff-filter=a "$before" -- "$migrations"; then
  echo "A migration that $before has applied was changed or is gone:" >&2
  git diff --name-status --diff-filter=a "$before" -- "$migrations" >&2
  exit 1
fi
tree=$(mktemp -d)
trap 'git worktree remove --force "$tree"' EXIT
git worktree add --quiet --detach "$tree" "$before"
rm "$tree/$migrations"/*.sql
cp "$migrations"/*.sql "$tree/$migrations/"
# What is built of others' code serves both.
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$PWD/services/chat/target}
cd "$tree/services/chat"
# Its own test of migrations does not know the new ones.
cargo test --locked --no-fail-fast -- --skip upgrade::
