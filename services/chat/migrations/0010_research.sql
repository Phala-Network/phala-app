-- Deep research: how many steps of it a person had on this day in UTC, and which runs
-- are one, as a vault has one at a time. Neither says what it is about.
alter table people
  add column research_steps int not null default 0,
  add column researched_on date;
alter table runs add column research boolean not null default false;
