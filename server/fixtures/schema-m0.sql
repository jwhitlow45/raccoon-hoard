-- Raccoon Hoard's schema. server/db.ts runs this whole file on the first
-- connection after boot, so every statement must be idempotent: `if not
-- exists` everywhere, and a new column goes in as its own `alter table ...
-- add column if not exists` rather than an edit to a create statement above,
-- because an existing database never re-runs a create.
--
-- The file runs as one query, which Postgres runs as one transaction. Two
-- servers booting at once against one database would race on the creates,
-- so the first statement takes a lock that the rest of the run holds.

select pg_advisory_xact_lock(hashtext('raccoon-hoard schema'));

create table if not exists server_facts (
  one boolean primary key default true check (one),  -- a single row
  database_format int not null,                      -- the format this file sets up
  created_at timestamptz not null default now()
);

-- A newer file raises the format, and an older build never lowers it.
insert into server_facts (one, database_format) values (true, 1)
  on conflict (one) do update set database_format = excluded.database_format
  where server_facts.database_format < excluded.database_format;

-- An older build refuses a database a newer one set up, since it cannot
-- know what the newer format changed. The refusal has to ship before the
-- first format change: only a build that holds it can refuse. Raise the 1
-- here with the 1 above.
do $$
declare
  stored int := (select database_format from server_facts);
begin
  if stored > 1 then
    raise exception 'This database was set up by a newer Raccoon Hoard (database format %). Run that version or a later one.', stored;
  end if;
end $$;
