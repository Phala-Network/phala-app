-- A vault: an account key and all it opens. A user may have several, and none
-- affects another.
create table vaults (
  id uuid primary key,
  issuer text not null,
  subject text not null,
  -- The last change number given out. Taken under this row's lock, so changes
  -- become visible in the order of their numbers.
  seq bigint not null default 0,
  -- The highest change number of a deletion marker that is gone.
  purged_seq bigint not null default 0,
  key_version int not null default 1,
  -- SHA-256 of the access secret, which only a holder of the account key has.
  access_verifier bytea not null,
  limit_bytes bigint not null,
  stored_bytes bigint not null default 0,
  created_at timestamptz not null default now(),
  -- The last day, in UTC, on which its access secret was shown.
  used_on date not null default (now() at time zone 'utc')::date,
  -- Set by a user who has lost the key. Any use clears it.
  deletion_asked_on date,
  -- From then on it is gone for everybody. What it held goes bit by bit, this row
  -- last.
  deleted_at timestamptz,
  -- Only the access secret makes it. With it the row stays for 90 days, to tell the
  -- devices that had the key.
  deletion_mark bytea
);
create unique index vaults_opened on vaults (issuer, subject, access_verifier);
create index vaults_deleted on vaults (deleted_at) where deleted_at is not null;

-- What limits making vaults, and searches. Apart from vaults, so that deleting one
-- resets nothing.
create table people (
  issuer text not null,
  subject text not null,
  vaults_made timestamptz[] not null default '{}',
  -- Of the web, on this day in UTC.
  searches int not null default 0,
  searched_on date,
  primary key (issuer, subject)
);

create table key_wraps (
  vault_id uuid not null references vaults on delete cascade,
  id uuid not null,
  kind text not null check (kind in ('passkey', 'recovery')),
  wrapped text not null,
  removal_verifier text not null,
  created_at timestamptz not null default now(),
  primary key (vault_id, id)
);

create table chats (
  vault_id uuid not null references vaults on delete cascade,
  id uuid not null,
  wrapped_key bytea,
  key_version int not null,
  seq bigint not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- When it is deleted by itself, set by the user's devices.
  delete_at timestamptz,
  -- Set while it is in the bin: when it is deleted for good.
  binned_until timestamptz,
  -- The last change number of an erasure of messages.
  erased_seq bigint not null default 0,
  deleted_at timestamptz,
  primary key (vault_id, id),
  check ((wrapped_key is null) = (deleted_at is not null))
);
create index chats_due on chats (least(delete_at, binned_until)) where deleted_at is null;
create index chats_seq on chats (vault_id, seq);
create index chats_deleted on chats (deleted_at) where deleted_at is not null;

create table records (
  vault_id uuid not null,
  chat_id uuid not null,
  id uuid not null,
  -- A summary of messages. Once removed, it has neither revision nor ciphertext.
  compaction boolean not null default false,
  revision bigint,
  seq bigint not null,
  ciphertext bytea,
  updated_at timestamptz not null default now(),
  primary key (vault_id, chat_id, id),
  check ((revision is null) = (ciphertext is null)),
  check (compaction or ciphertext is not null),
  foreign key (vault_id, chat_id) references chats on delete cascade
);
create index records_seq on records (vault_id, seq);

create table blobs (
  vault_id uuid not null,
  chat_id uuid not null,
  id uuid not null,
  ciphertext bytea not null,
  -- With its message: gone for everybody, and soon removed.
  erased boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (vault_id, chat_id, id),
  foreign key (vault_id, chat_id) references chats on delete cascade
);
create index blobs_erased on blobs (vault_id) where erased;

create table runs (
  vault_id uuid not null references vaults on delete cascade,
  id uuid not null,
  kind text not null check (kind in ('reply', 'compaction')),
  -- Both unset for a temporary chat. A run whose reply was erased has no record.
  chat_id uuid,
  record_id uuid,
  instance text not null,
  state text not null check (state in ('running', 'done', 'stopped', 'failed', 'interrupted')),
  error text,
  lease_until timestamptz not null,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  primary key (vault_id, id)
);
create unique index runs_one_per_chat on runs (vault_id, chat_id, kind) where state = 'running';
create index runs_running on runs (instance) where state = 'running';
create index runs_created on runs (created_at);
create index runs_recent on runs (vault_id, created_at);

-- An operator is about to update these instances: they start no run any more.
create table draining (
  instance text primary key,
  -- The instance's answer: how many runs it still had, and when.
  unfinished integer,
  seen_at timestamptz
);
