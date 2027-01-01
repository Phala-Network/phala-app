-- After the database was restored, before an instance starts: see README.md.
--
-- Of every table that nothing below changes, for the tests and the rehearsal:
-- As they were: people, key_wraps, records, runs, share_ids, computers, guests, pool_machines, pool_days, run_files.
begin;

update vaults set
  -- Every client reads everything again. The milliseconds since 1970 are more than any
  -- number given out before, also after an earlier restore.
  seq = greatest(seq, (extract(epoch from now()) * 1000)::bigint),
  purged_seq = greatest(seq, (extract(epoch from now()) * 1000)::bigint),
  -- And is told of which state this is, so that it can offer what it has from after it.
  restored_to = (select greatest(max(updated_at), vaults.created_at) from records where vault_id = vaults.id),
  restored_seq = seq,
  restored_next = greatest(seq, (extract(epoch from now()) * 1000)::bigint),
  -- Nobody can tell whether it was used since, or a wish to delete it withdrawn.
  used_on = (now() at time zone 'utc')::date,
  deletion_asked_on = null;

-- Later dates may be lost: nothing is deleted before its devices could set them anew.
update chats set delete_at = now() + interval '7 days'
where delete_at < now() + interval '7 days';
update chats set binned_until = now() + interval '7 days'
where binned_until < now() + interval '7 days';

-- What was brought back since is hidden again, and can be brought back once more.
update chats set deleted_at = now() where deleted_at is not null and wrapped_key is not null;
update blobs set erased_at = now() where erased;
update old_records set removed_at = now();

-- Links that were ended or removed since would work again.
update shares set ended_at = now() where ended_at is null;

-- Devices that were signed out since would be told of replies. The others say their address
-- again when they start.
delete from push_addresses;

-- The marks of an update that was under way then.
delete from draining;

commit;
