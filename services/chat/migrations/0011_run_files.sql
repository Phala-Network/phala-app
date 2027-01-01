-- The files that a message brings for the user's computer, from before its run starts until
-- it is over. Sealed by the device. They are no part of a chat, and go by themselves.
create table run_files (
  vault_id uuid not null references vaults on delete cascade,
  run_id uuid not null,
  id uuid not null,
  ciphertext bytea not null,
  created_at timestamptz not null default now(),
  primary key (vault_id, run_id, id)
);
create index run_files_created on run_files (created_at);
