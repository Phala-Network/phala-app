alter table computers add column used_at timestamptz;

-- For the program that makes and removes the computers (`services/computer-pool`).
-- Its database user gets these and nothing else.

-- Every machine that it has, noted before it is made. A machine without a note is
-- one that nobody knows.
create table pool_machines (
  -- Its name on the platform.
  name text primary key,
  made_at timestamptz not null default now(),
  -- Set when the chat service got it. If that has it no more, it is no good.
  address text unique,
  -- Its UUID there, set with the address.
  machine text
);

-- What they cost, for the limit of a day (UTC).
create table pool_days (
  day date primary key,
  dollars double precision not null,
  counted_at timestamptz not null
);

-- The chat service's computers, without whose they are.
create view pool_computers as
  select
    address,
    vault_id is not null as taken,
    -- A run whose instance is gone stays `running` for a while, but its lease ends.
    exists (
      select from runs where vault_id = computers.vault_id and id = run_id
        and state = 'running' and lease_until >= clock_timestamp()) as in_use,
    greatest(used_at, (
      select ended_at from runs where vault_id = computers.vault_id and id = run_id)) as used_at
  from computers;
