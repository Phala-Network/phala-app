-- Made-up data for rehearse.sh, in every table and every state a row can have. The sizes
-- are those of real chats: many small messages, some large files.
select setseed(0.5);
create schema made_up;
-- So many random bytes.
create function made_up.bytes(n int) returns bytea language sql volatile as
  $$ select substring(string_agg(sha512(random()::text::bytea), ''::bytea) from 1 for n) from generate_series(0, n / 64) $$;

insert into people (issuer, subject, vaults_made, searches, searched_on)
select case when i % 3 = 0 then 'phala' else 'redpill' end, 'usr_' || i || ' "名\',
  array_fill(now() - i * interval '1 hour', array[i % 4]), i % 51, case when i % 2 = 0 then current_date - i % 9 end
from generate_series(1, 200) i;

insert into vaults (id, issuer, subject, seq, purged_seq, key_version, access_verifier, limit_bytes, stored_bytes,
  created_at, used_on, deletion_asked_on, deleted_at, deletion_mark, shares_made, shares_made_on)
select gen_random_uuid(), issuer, subject, 1000 + row_number() over (), row_number() over () % 7, 1 + row_number() over ()::int % 3,
  made_up.bytes(32), 2147483648, (random() * 1e9)::bigint, now() - random() * interval '90 days', current_date - (random() * 80)::int,
  case when random() < 0.05 then current_date - 40 end, null, null, (random() * 20)::int, current_date
from people;
update vaults set deleted_at = now() - interval '3 days', deletion_mark = made_up.bytes(32)
where id in (select id from vaults order by id limit 5);

insert into key_wraps (vault_id, id, kind, wrapped, removal_verifier, created_at)
select id, gen_random_uuid(), kind, encode(made_up.bytes(200), 'base64'), encode(made_up.bytes(32), 'hex'), created_at
from vaults, unnest(array['passkey', 'recovery']) kind;

insert into chats (vault_id, id, wrapped_key, key_version, seq, created_at, updated_at, delete_at, binned_until, erased_seq, deleted_at)
select v.id, gen_random_uuid(), case when i <> 7 then made_up.bytes(60) end, 1, i * 20, v.created_at + i * interval '1 hour', now() - random() * interval '30 days',
  case when i = 3 then now() + interval '2 days' when i = 4 then now() + interval '60 days' end,
  case when i = 5 then now() + interval '12 hours' when i = 6 then now() + interval '29 days' end,
  i % 3, case when i = 7 then now() - interval '5 days' end
from vaults v, generate_series(1, 25) i;

insert into records (vault_id, chat_id, id, compaction, revision, seq, ciphertext, updated_at)
select c.vault_id, c.id, gen_random_uuid(), i = 10, case when i <> 10 then i end, c.seq + i,
  case when i <> 10 then made_up.bytes((200 + random() ^ 4 * 12000)::int) end, c.updated_at
from chats c, generate_series(1, 10) i where c.deleted_at is null;

insert into blobs (vault_id, chat_id, id, ciphertext, erased, created_at)
select vault_id, id, gen_random_uuid(), made_up.bytes((1000 + random() ^ 3 * 1500000)::int), random() < 0.1, created_at
from (select * from chats where deleted_at is null order by id limit 150) c;
-- The largest the service takes, and the smallest.
insert into blobs (vault_id, chat_id, id, ciphertext)
select vault_id, id, gen_random_uuid(), made_up.bytes(n) from (select * from chats where deleted_at is null limit 1) c, unnest(array[0, 10485760]) n;

insert into share_ids select gen_random_uuid() from generate_series(1, 120);
insert into shares (id, vault_id, chat_id, sealed_link, ciphertext, created_at, expires_at, ended_at, removed_at)
select s.id, c.vault_id, c.id, made_up.bytes(80), made_up.bytes(30000), now() - interval '1 day', now() + interval '6 days',
  case when s.n % 4 = 0 then now() end, case when s.n % 20 = 0 then now() end
from (select id, row_number() over (order by id) n from share_ids limit 80) s
join (select *, row_number() over (order by id) n from chats where deleted_at is null) c using (n);

insert into runs (vault_id, id, kind, chat_id, record_id, instance, state, error, lease_until, created_at, ended_at)
select c.vault_id, gen_random_uuid(), case when c.seq % 40 = 0 then 'compaction' else 'reply' end, case when state <> 'stopped' then c.id end,
  case when state = 'done' then gen_random_uuid() end, 'https://one.example.com', state, case when state = 'failed' then 'timeout' end,
  now(), now() - interval '1 hour', case when state <> 'running' then now() end
from chats c, unnest(array['running', 'done', 'stopped', 'failed', 'interrupted']) state where c.deleted_at is null;

insert into draining values ('https://one.example.com', 3, now());
insert into computers (address, vault_id) select 'computer-' || i || ':443', case when i < 3 then (select id from vaults order by id offset 20 + i limit 1) end from generate_series(1, 5) i;
drop function made_up.bytes;
drop schema made_up;
