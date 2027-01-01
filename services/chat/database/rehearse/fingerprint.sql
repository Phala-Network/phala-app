-- One line for each row of each table, from all its columns: what two databases are
-- compared by. `psql --no-psqlrc -At -f fingerprint.sql <database>`
select format('select %L, md5(t::text) from %I.%I t order by 2;', c.relname, 'public', c.relname)
from pg_class c
where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
order by c.relname
\gexec
