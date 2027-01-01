alter table computers add column used_at timestamptz;

-- For the program that makes and removes the computers (`services/computer-pool`).
-- Its database user gets these and nothing else.

-- A machine's name is used once, also if it never came: one that comes late is then
-- known for what it is.
create sequence pool_numbers;

-- Every machine that it ever asked for, until two days after it is gone.
create table pool_machines (
  number bigint primary key default nextval('pool_numbers'),
  name text not null unique,
  app text not null,
  -- asked: noted before the platform is asked. Whether it is made may stay unknown.
  -- made: the platform has it, by its UUID. It may be starting.
  -- given: the chat service has its address.
  -- retiring: it is to be deleted, and is never given again.
  -- gone: the platform says that it has none by that UUID, or that it made none.
  state text not null default 'asked'
    check (state in ('asked', 'made', 'given', 'retiring', 'gone')),
  asked_at timestamptz not null default now(),
  -- Its UUID. From then on it is known by this alone, whatever its name is.
  machine text unique,
  -- The platform's own id for it, if it was listed before it had a UUID: one that fails
  -- early never gets one.
  platform_id text unique,
  address text unique,
  -- It did not come, did not start, or the chat service refused it as a blank one.
  failed_at timestamptz,
  -- Since when it is to be deleted, and when that was last asked for.
  retired_at timestamptz,
  tried_at timestamptz,
  gone_at timestamptz,
  check (state not in ('made', 'given') or machine is not null),
  check (state <> 'retiring' or coalesce(machine, platform_id) is not null and retired_at is not null),
  check (state <> 'given' or address is not null),
  check ((state = 'gone') = (gone_at is not null))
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
