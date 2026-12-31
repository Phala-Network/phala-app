-- The machines on which the agents of chats run commands. The operator adds blank
-- ones. A row can waste a machine or keep it from somebody, but never makes the
-- service trust one: each has to prove itself to every run that uses it.
create table computers (
  -- `host:port`
  address text primary key,
  -- Who took it. It is never blank again, so nothing sets this back.
  vault_id uuid unique references vaults on delete cascade,
  -- The last run that took it, which has it for as long as it is running.
  run_id uuid,
  used_at timestamptz
);
