-- A run on the side, with a small limit of its own. Such runs are counted apart, so that
-- they never keep a message from being sent.
alter table runs add column limited boolean not null default false;
