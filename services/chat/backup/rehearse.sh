#!/usr/bin/env bash
# Plays a loss of the database with made-up data, in containers on a network of their own:
# fill, copy, damage, restore, compare every row. About a minute. From anywhere:
#
#   rehearse.sh [image of the chat service]
#
# With the image, the release itself makes the tables, and at the end takes the restored
# database for its own.
set -euo pipefail
cd "$(dirname "$0")/.."
service=${1:-}
name=chat-rehearsal-$$
work=$(mktemp -d)
# The tools run as another user.
chmod 755 "$work"
cleanup() {
    docker rm -fv "$name-db" "$name-copies" >/dev/null 2>&1 || true
    docker network rm "$name" >/dev/null 2>&1 || true
    rm -rf "$work"
}
trap cleanup EXIT
step() { printf '\n== %s\n' "$*"; }
ok() { echo "ok   $*"; }
fail() { echo "FAIL $*" >&2; exit 1; }

docker build --quiet --file backup/Dockerfile --tag phala-chat-backup:test . >/dev/null
docker network create --internal "$name" >/dev/null
docker run -d --name "$name-db" --network "$name" --network-alias db -e POSTGRES_PASSWORD=test --tmpfs /var/lib/postgresql \
    postgres:18-alpine -c fsync=off >/dev/null
# The other supplier: a store that speaks S3.
docker run -d --name "$name-copies" --network "$name" --network-alias copies --tmpfs /store:uid=70 phala-chat-backup:test \
    sh -c 'mkdir /store/chat && exec rclone serve s3 --addr :9000 --auth-key key,secret --dir-perms 0700 /store' >/dev/null
at() { echo "postgres://${2:-postgres}:test@db/$1"; }
docker run --rm phala-chat-backup:test age-keygen 2>/dev/null >"$work/identity"
docker run --rm phala-chat-backup:test age-keygen 2>/dev/null >"$work/other"
chmod 644 "$work"/*
recipient=$(sed -n 's/^# public key: //p' "$work/identity")
# tool <database> <its role> <command…>
tool() {
    docker run --rm -i --network "$name" -v "$work:/work:ro" -e DATABASE_URL="$(at "$1" "$2")" \
        -e OLD_DATABASE_URL="${OLD:+$(at "$OLD")}" -e IDENTITY="${IDENTITY:-/work/identity}" -e RECIPIENTS="$recipient" -e COPIES=copies:chat/hourly \
        -e RCLONE_CONFIG_COPIES_TYPE=s3 -e RCLONE_CONFIG_COPIES_PROVIDER=Rclone -e RCLONE_CONFIG_COPIES_ENDPOINT=http://copies:9000 \
        -e RCLONE_CONFIG_COPIES_ACCESS_KEY_ID=key -e RCLONE_CONFIG_COPIES_SECRET_ACCESS_KEY=secret -e RCLONE_CONFIG=/dev/null \
        phala-chat-backup:test "${@:3}"
}
sql() { docker exec -i "$name-db" psql -U postgres --no-psqlrc -qAt -v ON_ERROR_STOP=1 "$@"; }
fingerprint() { sql -f - "$1" <backup/fingerprint.sql >"$work/$2"; }
schema() { docker exec "$name-db" pg_dump -U postgres --schema-only --no-owner --no-privileges "$1" | grep -v '^\\\(un\)\?restrict ' >"$work/$2"; }
# The release on this database: it changes the tables if it has to, and then ends, as there is
# no secure hardware here. Any other end means that it did not get that far.
release() {
    local said
    said=$(docker run --rm --network "$name" --ulimit nofile=16384 -v "$work/settings.json:/settings.json:ro" -e DATABASE_URL="$(at "$1")" "$service" /settings.json 2>&1) || true
    [[ $said == *"guest agent"* ]] || fail "the service does not take the database: $said"
}
until docker exec "$name-db" pg_isready -q -h 127.0.0.1; do sleep 0.2; done

step "A full database"
sql -c 'create database chat'
if [ -n "$service" ]; then
    cat >"$work/settings.json" <<'END'
{"listen": "0.0.0.0:8080", "test_machine": true, "instance": "https://one.example.com", "instances": ["https://one.example.com"],
 "guest": "/none", "source": {"repo_url": "https://example.com/app", "repo_commit": "0000000000000000000000000000000000000000"},
 "gateway": "https://gateway.example.com/v1", "origins": [], "gateway_releases": {"named": []}}
END
    chmod 644 "$work/settings.json"
    release chat
else
    cat migrations/*.sql | sql chat
fi
sql chat <backup/fill.sql
# What the machine that makes the copies signs in as: it may read, and nothing else.
sql chat -c "create role copies login password 'test'; grant pg_read_all_data to copies"
sql chat -c "select pg_size_pretty(pg_database_size('chat')) || ': ' || (select count(*) from vaults) || ' vaults, ' || (select count(*) from chats) || ' chats, ' || (select count(*) from records) || ' messages, ' || (select count(*) from blobs) || ' files'"
[ -z "$(sql chat -c "select relname from pg_class c where relnamespace = 'public'::regnamespace and relkind = 'r' and relname <> '_sqlx_migrations' and not (xpath('/row/n/text()', query_to_xml(format('select count(*) n from %I', relname), false, true, '')))[1]::text::int > 0")" ] ||
    fail "a table is empty"
fingerprint chat before
schema chat before.schema
ok "$(wc -l <"$work/before") rows, each with its fingerprint"

step "A copy"
began=$(date +%s)
tool chat copies backup.sh
ok "after $(($(date +%s) - began)) s"
[ "$(docker exec "$name-copies" sh -c 'head -c 21 /store/chat/hourly/*')" = age-encryption.org/v1 ] || fail "the copy is not encrypted"
if tool chat copies psql --no-psqlrc "$(at chat copies)" -c 'delete from chats' >/dev/null 2>&1; then fail "the role of the copies can delete"; fi
ok "its role can only read"

step "Life goes on, and then the damage"
sql chat <<'END'
insert into share_ids values ('00000000-0000-7000-8000-000000000001');
update records set ciphertext = '\x00' where id in (select id from records where ciphertext is not null limit 500);
delete from vaults where id in (select id from vaults order by id limit 60);
drop table blobs;
END
ok "messages overwritten, 60 vaults deleted, the files gone"

step "What must not work"
sql -c 'create database restored'
# refused <for this reason> <database> <which copy>
refused() {
    local said
    said=$(tool "$2" postgres restore.sh copy "$3" 2>&1) && fail "it is restored"
    case $said in *"$1"*) ;; *) fail "another reason: $said" ;; esac
}
IDENTITY=/work/other refused "no identity matched" restored latest
ok "another key reads nothing"
tool restored postgres bash -c 'set -o pipefail; rclone copyto "$COPIES/$(restore.sh list)" cut && head -c 20000000 cut | rclone rcat "$COPIES/0cut.dump.age"'
refused "failed to decrypt and authenticate" restored 0cut.dump.age
[ "$(sql restored -c "select count(*) from pg_class where relnamespace = 'public'::regnamespace")" = 0 ] || fail "something of it is there"
ok "of a copy that was cut nothing is restored"
refused "not empty" chat latest
ok "a database with something in it is left alone"

step "The restore"
began=$(date +%s)
tool restored postgres restore.sh copy latest
ok "after $(($(date +%s) - began)) s"
fingerprint restored after
schema restored after.schema
cmp "$work/before" "$work/after" || fail "rows differ: $(diff "$work/before" "$work/after" | wc -l)"
ok "all $(wc -l <"$work/after") rows are as they were"
diff "$work/before.schema" "$work/after.schema" || fail "the tables differ"
ok "so are the tables, indexes and rules"

step "What a restored database needs"
OLD=chat tool restored postgres restore.sh finish
fingerprint restored finished
for table in people key_wraps records blobs runs computers _sqlx_migrations; do
    diff <(grep "^$table|" "$work/before") <(grep "^$table|" "$work/finished") >/dev/null || fail "$table changed"
done
[ "$(sql restored -c "select
    (select count(*) from vaults where seq < 1e12 or purged_seq <> seq or deletion_asked_on is not null)
  + (select count(*) from chats where least(delete_at, binned_until) < now() + interval '6 days')
  + (select count(*) from shares where ended_at is null)
  + (select count(*) from draining)")" = 0 ] || fail "it was not done"
[ "$(sql restored -c "select count(*) from share_ids where id = '00000000-0000-7000-8000-000000000001'")" = 1 ] || fail "the id of a later link is free again"
ok "clients read all again, nothing is deleted for 7 days, links have ended, and no message or file changed"
[ -z "$service" ] || { release restored; ok "the service takes it"; }
