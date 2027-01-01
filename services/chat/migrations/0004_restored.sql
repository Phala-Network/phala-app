-- What devices must know after the database was restored (deploy/after-restore.sql), to offer
-- what they still have from after that state. Unset in a vault that was never restored.
alter table vaults
  -- When the last thing was written that the restored state has.
  add column restored_to timestamptz,
  -- The last change number of that state, and the one that numbers went on from.
  add column restored_seq bigint,
  add column restored_next bigint;
