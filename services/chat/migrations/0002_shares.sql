-- The id of every link ever made, for good, so that no address is ever used again.
-- Nothing says whose it was, or of what.
create table share_ids (
  id uuid primary key
);

-- A copy of a chat that anybody with its link may read. The key is in the link.
create table shares (
  -- Made from the secret in the link, so that only who has the link knows it.
  id uuid primary key references share_ids,
  vault_id uuid not null,
  chat_id uuid not null,
  -- The link's secret, sealed with the chat's key for the owner's devices.
  sealed_link bytea not null,
  ciphertext bytea not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  -- From then on nobody gets it. Its row goes soon after.
  ended_at timestamptz,
  -- Set by the operator after a report: nobody gets it, and its owner sees why.
  removed_at timestamptz,
  foreign key (vault_id, chat_id) references chats on delete cascade
);
create index shares_of_chat on shares (vault_id, chat_id);
create index shares_expiring on shares (expires_at) where ended_at is null;
create index shares_ended on shares (vault_id) where ended_at is not null;

-- How many were made on this day in UTC. Apart from them, so that ending one resets nothing.
alter table vaults
  add column shares_made int not null default 0,
  add column shares_made_on date;
