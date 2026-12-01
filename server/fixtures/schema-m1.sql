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

-- Accounts (docs/design/m1-accounts.md, section 1). Every table here is new,
-- so an older build of format 1 ignores them and the format stays 1. The
-- tables a later step of that milestone first uses are here too, so this
-- part of the file lands once.

create table if not exists server_settings (
  one boolean primary key default true check (one),  -- a single row
  signup_mode text not null default 'invite' check (signup_mode in ('open', 'invite', 'closed')),
  updated_at timestamptz not null default now()
);
insert into server_settings (one) values (true) on conflict (one) do nothing;

create table if not exists users (
  id uuid primary key,
  email text not null unique check (email = lower(btrim(email))),  -- normalizeEmail()'s form
  email_confirmed_at timestamptz,         -- set only by a link, so always null on a server without SMTP
  display_name text not null,
  password_hash text not null,            -- argon2id PHC string of the password's NFC form
  auth_epoch int not null default 1,      -- raised by every password change, reset and email change, which voids every
                                          -- reset and email change link and every sign-in or change checked before it
  created_at timestamptz not null default now()
);

create table if not exists auth_sessions (
  id uuid primary key,
  user_id uuid not null references users on delete cascade,
  token_hash bytea not null unique,       -- sha256 of the cookie's 32 random bytes
  device_label text not null,             -- "Safari on iPhone", never the user agent itself
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null         -- 180 days after last use
);
create index if not exists auth_sessions_user on auth_sessions (user_id, last_seen_at);
-- A password change's rotation keeps the token it replaced, which can sign
-- the session out for 2 minutes and do nothing else (D-261129-40).
alter table auth_sessions add column if not exists previous_token_hash bytea;
alter table auth_sessions add column if not exists rotated_at timestamptz;
create index if not exists auth_sessions_previous on auth_sessions (previous_token_hash) where previous_token_hash is not null;

create table if not exists signup_invites (
  id uuid primary key,
  token_hash bytea not null unique,
  note text,                              -- the owner's own label, shown only by the admin command
  max_uses int not null check (max_uses between 1 and 50),
  uses int not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (uses between 0 and max_uses)
);

create table if not exists email_tokens (
  token_hash bytea primary key,
  purpose text not null check (purpose in ('signup', 'confirm', 'reset', 'email_change')),
  email text not null,                    -- where the link went, and the only address it can prove
  user_id uuid references users on delete cascade,
  auth_epoch int,
  signup_invite_id uuid references signup_invites on delete cascade,
  session_id uuid references auth_sessions on delete set null,  -- 'email_change' only: the session that asked
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  check ((purpose = 'signup') = (user_id is null)),
  check ((purpose in ('reset', 'email_change')) = (auth_epoch is not null))
);
create index if not exists email_tokens_user on email_tokens (user_id, purpose);
create index if not exists email_tokens_email on email_tokens (email, purpose);

-- The slow limits' counts (section 6 of the same note). A key never holds
-- an email address: an HMAC stands in for one.
create table if not exists rate_events (key text not null, at timestamptz not null);
create index if not exists rate_events_key_at on rate_events (key, at);
