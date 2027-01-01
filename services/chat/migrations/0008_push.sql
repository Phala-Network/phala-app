-- Where a push service reaches a device that asked to be told of replies. The message it
-- gets is empty.
create table push_addresses (
  vault_id uuid not null references vaults on delete cascade,
  -- Made by the device, anew for each address.
  id uuid not null,
  kind text not null check (kind in ('web')),
  address text not null,
  -- SHA-256 of it: an address has one row, whoever says it. It can be longer than a unique
  -- index takes.
  address_hash bytea not null unique,
  -- Of the vault, when the device said it. After another one it counts for nothing.
  key_version int not null,
  -- The last day, in UTC, on which the device said that it still holds.
  renewed_on date not null default (now() at time zone 'utc')::date,
  primary key (vault_id, id)
);
create index push_addresses_old on push_addresses (renewed_on);
