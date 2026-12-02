-- Raccoon Hoard's schema. server/db.ts runs this whole file once per boot,
-- in prepareDatabase(), on the owner's own connection before the runtime
-- pool opens, and the admin command runs it too unless --no-schema is given.
-- So every statement must be idempotent: `if not exists` everywhere, and a
-- new column goes in as its own `alter table ... add column if not exists`
-- rather than an edit to a create statement above, because an existing
-- database never re-runs a create.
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

-- Campaigns (docs/design/m2-campaigns.md, section 1). Every table here is
-- new and email_tokens gains one nullable column, so the format stays 1.
-- The tables, columns and checks a later step of that milestone first uses
-- are here too, so this part of the file lands once.

create table if not exists campaigns (
  id uuid primary key,
  name text not null,                     -- campaignName()'s form: 1 to 80 code points with a visible character
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  archived_at timestamptz                 -- set while the campaign is read only for everyone
);

create table if not exists campaign_members (
  campaign_id uuid not null references campaigns on delete cascade,
  account_id uuid not null references users on delete cascade,
  role text not null check (role in ('dm', 'player', 'viewer')),
  joined_at timestamptz not null default now(),
  primary key (campaign_id, account_id)
);
create index if not exists campaign_members_account on campaign_members (account_id);

create table if not exists campaign_invites (
  id uuid primary key,
  campaign_id uuid not null references campaigns on delete cascade,
  created_by uuid not null references users on delete cascade,
  role text not null check (role in ('dm', 'player', 'viewer')),  -- the only role a redemption can grant
  token_hash bytea not null unique,       -- sha256 of the link's 32 random bytes
  code_hash bytea unique,                 -- sha256 of the 10-character code, until New code replaces it
  code_expires_at timestamptz,
  by_email boolean not null default false,
  max_uses int not null check (max_uses between 1 and 50),
  uses int not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (uses between 0 and max_uses),
  check ((code_hash is null) = (code_expires_at is null)),
  check (role <> 'dm' or (max_uses = 1 and code_hash is null)),     -- D-261201-8
  check (not by_email or (max_uses = 1 and code_hash is null))       -- an email invite is a link for one person
);
create index if not exists campaign_invites_campaign on campaign_invites (campaign_id);

-- A sign-up link can carry a campaign invite instead of a sign-up invite (m1-accounts.md, Appendix G).
alter table email_tokens add column if not exists campaign_invite_id uuid references campaign_invites on delete cascade;

-- `add constraint` has no `if not exists`, so the check goes in once, by its name.
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.email_tokens'::regclass and conname = 'email_tokens_campaign_invite_check') then
    alter table email_tokens add constraint email_tokens_campaign_invite_check
      check (campaign_invite_id is null or (purpose = 'signup' and signup_invite_id is null));
  end if;
end $$;

-- Row-level security under the app's own login (section 2 and Appendix C
-- of the same note). server/db.ts sets hoard.app_role for the session that
-- runs this file, so a run without it stops at the first current_setting().
-- Policies name no role: they bind every role but the owner, and only the
-- app's role holds a grant. `create policy` has no `if not exists`, so each
-- is dropped and made again, which the run's one transaction keeps atomic.

-- The app's login. Roles belong to the cluster, so two databases running this at once race to make it.
do $$
declare
  app text := current_setting('hoard.app_role');
  found text;
  fix text;
  db text;
begin
  perform set_config('createrole_self_grant', '', true);  -- a CREATEROLE creator keeps ADMIN only
  begin
    execute format('create role %I login noinherit', app);
  exception when duplicate_object or unique_violation then null;
  end;
  select string_agg(v.name, ', '), string_agg(v.cure, ' ') into found, fix
    from pg_roles r, lateral (values (r.rolsuper, 'superuser', 'nosuperuser'), (r.rolbypassrls, 'bypassrls', 'nobypassrls'),
           (r.rolcreaterole, 'createrole', 'nocreaterole'), (r.rolcreatedb, 'createdb', 'nocreatedb'),
           (r.rolreplication, 'replication', 'noreplication'), (r.rolinherit, 'inherit', 'noinherit'),
           (not r.rolcanlogin, 'nologin', 'login')) as v(bad, name, cure)
   where r.rolname = app and v.bad;
  if found is not null then
    raise exception '%', format('The database role %s has %s. Run "alter role %I %s" as a superuser, '
                                'or set DATABASE_APP_ROLE to another name.', app, found, app, fix);
  end if;
  select string_agg(roleid::regrole::text, ', ') into found from pg_auth_members where member = app::regrole;  -- regrole quotes a name once
  if found is not null then
    raise exception '%', format('The database role %s is a member of %s. Run "revoke %s from %I" as a superuser, '
                                'or set DATABASE_APP_ROLE to another name.', app, found, found, app);
  end if;
  select string_agg(member::regrole::text, ', ') into found from pg_auth_members
   where roleid = app::regrole and (set_option or inherit_option);
  if found is not null then
    raise exception '%', format('The roles %s can act as the database role %s. Run "revoke set option for %I from %s" and '
                                '"revoke inherit option for %I from %s" as a superuser, or set DATABASE_APP_ROLE to another name.',
                                found, app, app, found, app, found);
  end if;
  -- A role passes the policies of a table it owns and can turn them off (D-261201-109). Only this
  -- database's objects and shared ones, such as a database, count. Any role can make a large object,
  -- default privileges or a temporary object, none of which passes a policy, so counting them would let
  -- one injected statement stop every later start (D-261201-111). server/db.ts's APP_ROLE_CHECK counts
  -- the same rows.
  select string_agg(distinct case when s.dbid = 0 then format('the %s %s', o.type, o.identity)
                                  else format('objects in the database %I', current_database()) end, ', ') into found
    from pg_shdepend s, lateral pg_identify_object(s.classid, s.objid, s.objsubid) o
   where s.refclassid = 'pg_authid'::regclass and s.refobjid = app::regrole and s.deptype = 'o'
     and s.dbid in (0, (select x.oid from pg_database x where x.datname = current_database()))
     and s.classid not in ('pg_largeobject'::regclass, 'pg_default_acl'::regclass)
     and coalesce(o.schema, '') !~ '^pg_(toast_)?temp_[0-9]+$';
  if found is not null then
    raise exception '%', format('The database role %s owns %s. Run "reassign owned by %I to %I", then "drop owned by %I", as a superuser '
                                'in each database it owns objects in, or set DATABASE_APP_ROLE to another name. The next start grants '
                                'the role its privileges again.', app, found, app, current_user, app);
  end if;
  -- The role can store settings for itself, such as statement_timeout, which would bind every later connection.
  for db in select d.datname from pg_db_role_setting s left join pg_database d on d.oid = s.setdatabase
             where s.setrole = app::regrole loop
    if db is null then
      execute format('alter role %I reset all', app);
    else
      execute format('alter role %I in database %I reset all', app, db);
    end if;
    raise warning 'Removed the settings stored for the database role %.', app;
  end loop;
end $$;
revoke create on schema public from public;  -- a database upgraded from Postgres 14 still grants it

create or replace function hoard_account_id() returns uuid language sql stable
  as $$ select nullif(current_setting('hoard.account_id', true), '')::uuid $$;
create or replace function hoard_campaign_id() returns uuid language sql stable
  as $$ select nullif(current_setting('hoard.campaign_id', true), '')::uuid $$;
create or replace function hoard_campaign_lock(c uuid) returns bigint language sql immutable
  as $$ select ('x' || encode(substr(sha256(convert_to('raccoon-hoard campaign ' || c::text, 'UTF8')), 1, 8), 'hex'))::bit(64)::bigint $$;

create or replace function hoard_role(c uuid) returns text language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select role from public.campaign_members where campaign_id = c and account_id = public.hoard_account_id() $$;
create or replace function hoard_campaign_unclaimed(c uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.campaigns where id = c and created_by = public.hoard_account_id())
           and not exists (select 1 from public.campaign_members where campaign_id = c) $$;

-- Volatile, so the read after the lock takes a fresh snapshot (section 5.8, rule 5).
create or replace function hoard_keep_a_dm() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(old.campaign_id));
  if exists (select 1 from public.campaigns where id = old.campaign_id)
     and not exists (select 1 from public.campaign_members where campaign_id = old.campaign_id and role = 'dm') then
    raise exception 'a campaign keeps at least one DM' using errcode = 'check_violation', constraint = 'campaign_keeps_a_dm';
  end if;
  return null;
end $$;
drop trigger if exists campaign_keeps_a_dm on campaign_members;
create trigger campaign_keeps_a_dm after delete or update of role on campaign_members
  for each row execute function hoard_keep_a_dm();

alter table campaigns enable row level security;
drop policy if exists campaigns_read on campaigns;
create policy campaigns_read on campaigns for select
  using (hoard_role(id) is not null and (hoard_campaign_id() is null or id = hoard_campaign_id()));
drop policy if exists campaigns_create on campaigns;
create policy campaigns_create on campaigns for insert
  with check (id = hoard_campaign_id() and created_by = hoard_account_id());
drop policy if exists campaigns_change on campaigns;
create policy campaigns_change on campaigns for update
  using (id = hoard_campaign_id() and hoard_role(id) = 'dm') with check (id = hoard_campaign_id() and hoard_role(id) = 'dm');
drop policy if exists campaigns_delete on campaigns;
create policy campaigns_delete on campaigns for delete
  using (id = hoard_campaign_id() and hoard_role(id) = 'dm');

alter table campaign_members enable row level security;
drop policy if exists members_read on campaign_members;
create policy members_read on campaign_members for select
  using (hoard_role(campaign_id) is not null and (hoard_campaign_id() is null or campaign_id = hoard_campaign_id()));
drop policy if exists members_first_dm on campaign_members;
create policy members_first_dm on campaign_members for insert
  with check (campaign_id = hoard_campaign_id() and account_id = hoard_account_id() and role = 'dm' and hoard_campaign_unclaimed(campaign_id));
drop policy if exists members_role on campaign_members;
create policy members_role on campaign_members for update
  using (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm')
  with check (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');
drop policy if exists members_remove on campaign_members;
create policy members_remove on campaign_members for delete
  using (campaign_id = hoard_campaign_id() and (hoard_role(campaign_id) = 'dm' or account_id = hoard_account_id()));

alter table campaign_invites enable row level security;
drop policy if exists invites_read on campaign_invites;
create policy invites_read on campaign_invites for select
  using (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');
drop policy if exists invites_make on campaign_invites;
create policy invites_make on campaign_invites for insert
  with check (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm' and created_by = hoard_account_id());
drop policy if exists invites_change on campaign_invites;
create policy invites_change on campaign_invites for update
  using (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm')
  with check (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');
drop policy if exists invites_delete on campaign_invites;
create policy invites_delete on campaign_invites for delete
  using (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');

-- Joining moves an account from outside a campaign to inside it, which no
-- policy on the campaign's rows can allow, so these functions do it for
-- hoard_account_id(), each given the secret that proves the right (section 2,
-- "Non-members", and Appendix C). An invite is live while it is unrevoked,
-- unexpired and not used up, in a campaign that is not archived.

-- The preview also names the account that made the invite, whose sign-up
-- mail budget a sign-up from it spends (section 7, `mail:invited-by`). A
-- database whose preview predates that column needs it dropped first,
-- since `create or replace` cannot change a function's columns.
do $$
begin
  if exists (select 1 from pg_proc where oid = to_regprocedure('public.hoard_invite_preview(bytea, boolean)')
               and not ('made_by' = any (proargnames))) then
    drop function public.hoard_invite_preview(bytea, boolean);
  end if;
end $$;
create or replace function hoard_invite_preview(hash bytea, by_code boolean)
  returns table (id uuid, campaign_id uuid, campaign_name text, role text, invited_by text, expires_at timestamptz, max_uses int, member_role text, made_by uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select i.id, k.id, k.name, i.role, u.display_name, i.expires_at, i.max_uses,
               (select m.role from public.campaign_members m where m.campaign_id = k.id and m.account_id = public.hoard_account_id()),
               i.created_by
          from public.campaign_invites i
          join public.campaigns k on k.id = i.campaign_id
          join public.users u on u.id = i.created_by
         where i.revoked_at is null and i.expires_at > now() and i.uses < i.max_uses and k.archived_at is null
           and case when hoard_invite_preview.by_code
                    then i.code_hash = hoard_invite_preview.hash and i.code_expires_at > now()
                    else i.token_hash = hoard_invite_preview.hash end $$;

create or replace function hoard_invite_live(invite uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.campaign_invites i join public.campaigns k on k.id = i.campaign_id
                        where i.id = hoard_invite_live.invite and i.revoked_at is null and i.expires_at > now()
                          and i.uses < i.max_uses and k.archived_at is null) $$;

-- The campaign invite an unused, unexpired sign-up link carries, while it
-- still works, with its campaign, so Finish signing up can name the
-- campaign. Like the redeem below, it takes the link's own secret, since
-- the link never holds the invite's.
create or replace function hoard_signup_invite_preview(link_hash bytea)
  returns table (invite_id uuid, campaign_id uuid, campaign_name text)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select i.id, k.id, k.name
          from public.email_tokens t
          join public.campaign_invites i on i.id = t.campaign_invite_id
          join public.campaigns k on k.id = i.campaign_id
         where t.token_hash = hoard_signup_invite_preview.link_hash and t.purpose = 'signup' and t.used_at is null and t.expires_at > now()
           and i.revoked_at is null and i.expires_at > now() and i.uses < i.max_uses and k.archived_at is null $$;

-- The steps both redeem functions share, after each has found its invite.
-- The app's role cannot call it: its execute is revoked from PUBLIC and
-- granted to nobody. Volatile, so each read after the lock takes a fresh
-- snapshot, and a use is spent with `uses < max_uses` read under the lock
-- (section 5.8, rules 2 and 4).
create or replace function hoard_join_campaign(invite uuid, c uuid, cap int)
  returns table (invite_id uuid, member_role text, joined boolean)
  language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  actor uuid := public.hoard_account_id();
  granted text;
  existing text;
begin
  if actor is null then
    return;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  select i.role into granted
    from public.campaign_invites i join public.campaigns k on k.id = i.campaign_id
   where i.id = invite and i.campaign_id = c and i.revoked_at is null and i.expires_at > now()
     and i.uses < i.max_uses and k.archived_at is null;
  if granted is null then
    return;
  end if;
  select m.role into existing from public.campaign_members m where m.campaign_id = c and m.account_id = actor;
  if existing is not null then
    return query select invite, existing, false;
    return;
  end if;
  if (select count(*) from public.campaign_members m where m.campaign_id = c) >= cap then
    raise exception 'the campaign has as many members as this server allows'
      using errcode = 'check_violation', constraint = 'campaign_full';
  end if;
  update public.campaign_invites i set uses = i.uses + 1 where i.id = invite;
  insert into public.campaign_members (campaign_id, account_id, role) values (c, actor, granted);
  return query select invite, granted, true;
end $$;

create or replace function hoard_redeem_invite(hash bytea, by_code boolean, c uuid, cap int)
  returns table (invite_id uuid, member_role text, joined boolean)
  language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  invite uuid;
begin
  if public.hoard_account_id() is null then
    return;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  select i.id into invite from public.campaign_invites i
   where i.campaign_id = c
     and case when by_code then i.code_hash = hash and i.code_expires_at > now() else i.token_hash = hash end;
  if invite is null then
    return;
  end if;
  return query select * from public.hoard_join_campaign(invite, c, cap);
end $$;

-- The campaign invite an unused, unexpired sign-up link carries, which the
-- finish redeems without holding the invite's own secret.
create or replace function hoard_redeem_signup_invite(link_hash bytea, cap int)
  returns table (invite_id uuid, member_role text, joined boolean)
  language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  invite uuid;
  c uuid;
begin
  if public.hoard_account_id() is null then
    return;
  end if;
  select t.campaign_invite_id, i.campaign_id into invite, c
    from public.email_tokens t join public.campaign_invites i on i.id = t.campaign_invite_id
   where t.token_hash = link_hash and t.purpose = 'signup' and t.used_at is null and t.expires_at > now();
  if invite is null then
    return;
  end if;
  return query select * from public.hoard_join_campaign(invite, c, cap);
end $$;

-- The hourly cleanup: an invite goes 7 days after it was revoked or expired.
create or replace function hoard_prune_campaign_invites() returns bigint
  language sql security definer set search_path = pg_catalog, public, pg_temp
  as $$ with gone as (delete from public.campaign_invites
                       where revoked_at < now() - interval '7 days' or expires_at < now() - interval '7 days' returning 1)
        select count(*) from gone $$;

-- The app's grants, by the role's name. The definer functions are granted the same way.
do $$
declare
  app text := current_setting('hoard.app_role');
  f text;
begin
  execute format('grant usage on schema public to %I', app);
  execute format('grant select on server_facts to %I', app);
  execute format('grant select, insert, update, delete on server_settings, users, auth_sessions, signup_invites, email_tokens, rate_events to %I', app);
  execute format('revoke all on campaigns, campaign_members, campaign_invites from %I', app);
  execute format('grant select, delete on campaigns, campaign_members, campaign_invites to %I', app);
  execute format('grant insert (id, name, created_by), update (name, archived_at) on campaigns to %I', app);
  execute format('grant insert (campaign_id, account_id, role), update (role) on campaign_members to %I', app);
  execute format('grant insert (id, campaign_id, created_by, role, token_hash, code_hash, code_expires_at, by_email, max_uses, expires_at), '
                 'update (code_hash, code_expires_at, revoked_at) on campaign_invites to %I', app);
  foreach f in array array['hoard_account_id()', 'hoard_campaign_id()', 'hoard_campaign_lock(uuid)', 'hoard_role(uuid)',
                           'hoard_campaign_unclaimed(uuid)', 'hoard_keep_a_dm()', 'hoard_invite_preview(bytea, boolean)', 'hoard_redeem_invite(bytea, boolean, uuid, int)',
                           'hoard_redeem_signup_invite(bytea, int)', 'hoard_invite_live(uuid)', 'hoard_signup_invite_preview(bytea)',
                           'hoard_prune_campaign_invites()'] loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to %I', f, app);
  end loop;
  revoke all on function hoard_join_campaign(uuid, uuid, int) from public;
end $$;
