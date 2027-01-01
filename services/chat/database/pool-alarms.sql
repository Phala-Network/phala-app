-- What is wrong with the computers for agents, one line each, from what the program that makes them
-- (services/computer-pool) notes. It is meant to run from `operate.sh pool` until `operate.sh pool … off`:
-- at the limit of a day, or if it stopped after the last computer, all its machines are gone, and that is
-- when nobody gets one.
with meant (so) as (
    select exists (select from pg_roles where rolname = 'computer_pool' and has_table_privilege(oid, 'pool_machines', 'insert'))
        or exists (select from pool_machines where state <> 'gone'))
select line from meant, lateral (values
    ('the program that makes the computers has done nothing for 20 minutes',
        so and not exists (select from pool_days where counted_at > now() - interval '20 minutes')),
    ('no computer is free, and none is on its way',
        so and not exists (select from pool_computers where not taken)
        and not exists (select from pool_machines where state in ('asked', 'made') and failed_at is null and asked_at > now() - interval '10 minutes')),
    ('one computer after the other fails', (select count(*) from pool_machines where failed_at > now() - interval '1 hour') >= 5),
    ('a computer that was to go half an hour ago is still there', exists (select from pool_machines where state = 'retiring' and retired_at < now() - interval '30 minutes'))
) said (line, wrong) where wrong
