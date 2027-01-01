#!/usr/bin/env bash
# Brings the chats back. All instances are stopped meanwhile: ../deploy/README.md.
#
#   restore.sh list                       the copies there are
#   restore.sh copy <name or latest>      reads a copy into the empty database DATABASE_URL
#   restore.sh finish                     what every restored database needs before an instance
#                                         starts, also one that its supplier took back in time
#
# From the environment:
#   DATABASE_URL       the new database, as its owner. Never the damaged one.
#   COPIES             as for backup.sh, for `list` and `copy`
#   IDENTITY           the file with a private key (age), for `copy`
#   OLD_DATABASE_URL   for `finish`, if the old database can still be read: takes over the ids
#                      of links made since, so that none is ever used again
set -euo pipefail
here=$(dirname "$(readlink -f "$0")")
sql() { psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 "$@"; }

list() { rclone lsf --files-only --include '*.dump.age' "${COPIES:?}" | sort; }

case ${1:-} in
list) list ;;
copy)
    : "${DATABASE_URL:?}" "${IDENTITY:?}"
    name=${2:?which copy?}
    [ "$name" != latest ] || name=$(list | tail -1)
    [ -n "$name" ] || { echo "there is no copy" >&2; exit 1; }
    [ "$(sql "$DATABASE_URL" -Atc "select count(*) from pg_class where relnamespace = 'public'::regnamespace")" = 0 ] ||
        { echo "this database is not empty: a restore goes into a new one" >&2; exit 1; }
    scratch=$(mktemp -d)
    trap 'rm -rf "$scratch"' EXIT
    # Whole and genuine, or nothing: age ends with an error for a file that was cut or changed.
    rclone cat "$COPIES/$name" | age --decrypt --identity "$IDENTITY" --output "$scratch/dump"
    pg_restore --dbname "$DATABASE_URL" --single-transaction --exit-on-error --no-owner --no-privileges "$scratch/dump"
    sql "$DATABASE_URL" -c analyze
    echo "$name is restored. Next: restore.sh finish"
    ;;
finish)
    : "${DATABASE_URL:?}"
    # Once. It is that of the release this image belongs to, which has to be the one that
    # ran when the copy was made.
    sql "$DATABASE_URL" -f "$here/after-restore.sql"
    if [ -n "${OLD_DATABASE_URL:-}" ]; then
        sql "$OLD_DATABASE_URL" -c 'copy share_ids to stdout' |
            sql "$DATABASE_URL" \
                -c 'create temp table old_ids (id uuid)' -c 'copy old_ids from stdin' \
                -c 'insert into share_ids select id from old_ids on conflict do nothing'
    else
        echo "Links made since that moment are void: tell people (deploy/README.md, step 3)."
    fi
    sql "$DATABASE_URL" -Atc "select 'vaults ' || (select count(*) from vaults) || ', chats ' || (select count(*) from chats) || ', messages ' || (select count(*) from records)"
    echo "The instances may start."
    ;;
*) sed -n '2,18s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
