-- What the program that makes the computers may do (services/computer-pool), and nothing else. It sees
-- which addresses are taken, whether a run has them and when it was last, but not whose they are.
grant select, insert, update, delete on pool_machines, pool_days to computer_pool;
grant usage on sequence pool_numbers to computer_pool;
grant select, delete, insert (address) on pool_computers to computer_pool;
