-- What was deleted, erased or replaced stays for 7 days, where nobody sees it, and can be
-- brought back: src/store/removed.rs.

-- A deleted chat keeps its key until its content goes.
alter table chats drop constraint chats_check;
alter table chats add constraint chats_have_keys check (wrapped_key is not null or deleted_at is not null);

-- When the image or file was erased with its message. Without it, by a release that removed it at once.
alter table blobs add column erased_at timestamptz;

-- Each revision of a message that another one took the place of. That of a summary too.
create table old_records (
  n bigint generated always as identity,
  vault_id uuid not null,
  chat_id uuid not null,
  id uuid not null,
  revision bigint not null,
  ciphertext bytea not null,
  removed_at timestamptz not null default now(),
  primary key (vault_id, chat_id, id, revision),
  foreign key (vault_id, chat_id) references chats on delete cascade
);
create index old_records_removed on old_records (removed_at);

-- When some of it last had to go early, as the vault was full.
alter table vaults add column evicted_at timestamptz;
