create table accounts (
  id uuid primary key,
  issuer text not null,
  subject text not null,
  -- The last change number given out. Taken under this row's lock, so changes
  -- become visible in the order of their numbers.
  seq bigint not null default 0,
  -- The highest change number of a deletion marker that is gone.
  purged_seq bigint not null default 0,
  key_version int not null default 0,
  stored_bytes bigint not null default 0,
  created_at timestamptz not null default now(),
  unique (issuer, subject)
);

create table key_wraps (
  account_id uuid not null references accounts on delete cascade,
  id uuid not null,
  key_version int not null,
  kind text not null check (kind in ('passkey', 'recovery')),
  wrapped text not null,
  removal_verifier text not null,
  created_at timestamptz not null default now(),
  primary key (account_id, id)
);

create table chats (
  account_id uuid not null references accounts on delete cascade,
  id uuid not null,
  wrapped_key bytea,
  key_version int not null,
  seq bigint not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (account_id, id),
  check ((wrapped_key is null) = (deleted_at is not null))
);
create index chats_seq on chats (account_id, seq);
create index chats_deleted on chats (deleted_at) where deleted_at is not null;

create table records (
  account_id uuid not null,
  chat_id uuid not null,
  id uuid not null,
  revision bigint not null,
  seq bigint not null,
  ciphertext bytea not null,
  updated_at timestamptz not null default now(),
  primary key (account_id, chat_id, id),
  foreign key (account_id, chat_id) references chats on delete cascade
);
create index records_seq on records (account_id, seq);

create table blobs (
  account_id uuid not null,
  chat_id uuid not null,
  id uuid not null,
  ciphertext bytea not null,
  created_at timestamptz not null default now(),
  primary key (account_id, chat_id, id),
  foreign key (account_id, chat_id) references chats on delete cascade
);

create table runs (
  account_id uuid not null references accounts on delete cascade,
  id uuid not null,
  -- Both unset for a temporary chat.
  chat_id uuid,
  record_id uuid,
  instance text not null,
  state text not null check (state in ('running', 'done', 'stopped', 'failed', 'interrupted')),
  error text,
  lease_until timestamptz not null,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  primary key (account_id, id)
);
create unique index runs_one_per_chat on runs (account_id, chat_id) where state = 'running';
create index runs_running on runs (instance) where state = 'running';
create index runs_created on runs (created_at);
