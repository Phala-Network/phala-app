-- Where a push service reaches a device that asked to be told of replies. The message it
-- gets is empty.
create table push_addresses (
  vault_id uuid not null references vaults on delete cascade,
  -- Made by the device.
  id uuid not null,
  kind text not null check (kind in ('web')),
  address text not null,
  -- The last day, in UTC, on which the device said that it still holds.
  renewed_on date not null default (now() at time zone 'utc')::date,
  primary key (vault_id, id)
);
create index push_addresses_old on push_addresses (renewed_on);
