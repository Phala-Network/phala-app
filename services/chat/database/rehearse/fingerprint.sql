-- One line for each row of each table, from all its columns: what two databases are
-- compared by. `psql --no-psqlrc -At -f fingerprint.sql <database>`
-- But for the time when a file was erased: after-restore.sql begins its 7 days anew.
select format('select %L, md5(row(%s)::text) from public.%I t order by 2;', c.relname,
  (select string_agg(format('t.%I', attname), ', ' order by attnum) from pg_attribute
    where attrelid = c.oid and attnum > 0 and not attisdropped and (c.relname, attname) <> ('blobs', 'erased_at')), c.relname)
from pg_class c
where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
order by c.relname
\gexec
