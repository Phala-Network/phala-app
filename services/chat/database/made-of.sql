-- All that a database is made of, one line each, but for the order of columns: a later migration
-- adds its own at the end. Two databases are compared by it: lib.sh, tests/service/upgrade.rs.
select replace(line, chr(10), ' ') from (
  select format('%s.%s %s %s %s %s', table_name, column_name, data_type, is_nullable, column_default, identity_generation)
    from information_schema.columns where table_schema = 'public'
  union all select indexdef from pg_indexes where schemaname = 'public'
  union all select format('%s %s %s', conrelid::regclass, conname, pg_get_constraintdef(oid))
    from pg_constraint where connamespace = 'public'::regnamespace
  union all select format('%s %s', viewname, definition) from pg_views where schemaname = 'public'
  union all select format('sequence %s', sequencename) from pg_sequences where schemaname = 'public'
  union all select pg_get_triggerdef(oid) from pg_trigger where not tgisinternal
  union all select pg_get_functiondef(oid) from pg_proc where pronamespace = 'public'::regnamespace
) made (line)
where line not like '%\_sqlx\_migrations%'
order by line collate "C"
