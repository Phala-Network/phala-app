-- What is hidden (0005) stays for its 7 days whatever release runs its upkeep: an older one beside a newer
-- one would remove it at once, and nobody would be told. So the database itself passes over it. Only
-- `evict` may take it early, for what is new, and says that it does.
create function keep_hidden() returns trigger language plpgsql as $$
declare
  over constant timestamptz := now() - interval '7 days';
  chat record;
begin
  if current_setting('chat.makes_room', true) = 'yes' then
    return old;
  end if;
  select deleted_at, wrapped_key is not null as has_key into chat
    from chats where vault_id = old.vault_id and id = old.chat_id;
  -- Its chat goes with it, or has gone: that of a deleted vault, or one of which something had to go early.
  if not found or (chat.deleted_at is not null and (not chat.has_key or chat.deleted_at < over)) then
    return old;
  end if;
  if tg_table_name = 'old_records' then
    if old.removed_at < over then return old; end if;
    return null;
  end if;
  if tg_table_name = 'blobs' then
    if old.erased then
      -- Without a time by a release that knew of no way back.
      if old.erased_at is null or old.erased_at < over then return old; end if;
      return null;
    end if;
  end if;
  if chat.deleted_at is not null then return null; end if;
  return old;
end $$;
create trigger keep_hidden before delete on records for each row execute function keep_hidden();
create trigger keep_hidden before delete on blobs for each row execute function keep_hidden();
create trigger keep_hidden before delete on old_records for each row execute function keep_hidden();

-- Nor does a deleted chat lose the key that brings it back, unless its vault goes.
create function keep_hidden_key() returns trigger language plpgsql as $$
begin
  if coalesce(current_setting('chat.makes_room', true), '') <> 'yes'
    and old.deleted_at >= now() - interval '7 days'
    and exists (select from vaults where id = old.vault_id and deleted_at is null)
  then
    new.wrapped_key := old.wrapped_key;
  end if;
  return new;
end $$;
create trigger keep_hidden_key before update of wrapped_key on chats for each row
  when (old.deleted_at is not null and old.wrapped_key is not null and new.wrapped_key is null)
  execute function keep_hidden_key();
