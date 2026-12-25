-- Raccoon Hoard's schema. server/db.ts runs this whole file at a boot, in
-- prepareDatabase(), on the owner's own connection before the runtime pool
-- opens, and the admin command runs it too unless --no-schema is given. Each
-- skips the run when this file, the app role and the catalog are as the last
-- whole run recorded them, at the end of this file.
-- So every statement must be idempotent: `if not exists` everywhere, and a
-- new column goes in as its own `alter table ... add column if not exists`
-- rather than an edit to a create statement above, because an existing
-- database never re-runs a create.
--
-- The admin command's run comes while the site serves, and a run holds each
-- lock it takes until its end. An `alter table` locks its table whole, reads
-- included, even when it changes nothing. So on the account tables, which
-- every request reads, each one runs only while its change is missing.
-- Otherwise one open transaction on another table would hold every request
-- behind the run, and one that goes on to a table the run holds would wait
-- for it in turn. Each run still locks the campaign tables whole, since their
-- policies and triggers are dropped and made again below.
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
  email_confirmed_at timestamptz,         -- set by a link, or as the account is made from an address the sign-in provider verified
  display_name text not null,
  password_hash text not null,            -- argon2id PHC string of the password's NFC form
  auth_epoch int not null default 1,      -- raised by every password change, reset and email change, which voids every
                                          -- reset and email change link and every sign-in or change checked before it
  created_at timestamptz not null default now()
);
-- The account's look (docs/design/m6-players.md, section 5.12): the size
-- of the interface in percent, and whether the easy-read font draws it.
-- Altered only while the columns are missing: an `alter table` locks users
-- whole even when it adds nothing, and every later schema run would then
-- hold each sign-in behind it, as the trigger on users says below.
do $$
begin
  if (select count(*) from pg_attribute where attrelid = 'public.users'::regclass and attname in ('ui_scale', 'easy_font') and not attisdropped) < 2 then
    alter table users add column if not exists ui_scale smallint not null default 100 check (ui_scale in (85, 100, 115, 130));
    alter table users add column if not exists easy_font boolean not null default false;
  end if;
end $$;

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
do $$
begin
  if not exists (select 1 from pg_attribute where attrelid = 'public.auth_sessions'::regclass and attname = 'rotated_at' and not attisdropped) then
    alter table auth_sessions add column if not exists previous_token_hash bytea, add column rotated_at timestamptz;
  end if;
end $$;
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

-- Single sign-on (docs/design/sso.md, section 2). Every table is new, and an older build runs on an account with
-- no password, refusing only its password sign-in, so the format stays 1.

-- An account made from the provider has no password until it sets one.
do $$
begin
  if exists (select 1 from pg_attribute where attrelid = 'public.users'::regclass and attname = 'password_hash' and attnotnull) then
    alter table users alter column password_hash drop not null;
  end if;
end $$;
-- An account whose deletion has begun, in that deletion's own transaction (CSL-SOL-06). deleteAccount() sets it once
-- it holds the row's lock, and users_deleting_unkept refuses the commit of a mark unless the transaction deleted the
-- account, so no mark is ever committed, and one a query sees was set in its own transaction, which deletes the
-- account or keeps nothing. hoard_forget_account() asks for it.
do $$
begin
  if not exists (select 1 from pg_attribute where attrelid = 'public.users'::regclass and attname = 'deleting' and not attisdropped) then
    alter table users add column deleting boolean not null default false;
  end if;
end $$;
-- A reset link the owner's command made. While passwords are off only those work, since such a link then signs in.
do $$
begin
  if not exists (select 1 from pg_attribute where attrelid = 'public.email_tokens'::regclass and attname = 'by_owner' and not attisdropped) then
    alter table email_tokens add column by_owner boolean not null default false
      constraint email_tokens_by_owner_resets check (not by_owner or purpose = 'reset');
  end if;
end $$;

create table if not exists sso_identities (
  issuer text not null,                   -- OIDC_ISSUER, exactly as written
  subject text not null,                  -- the provider's `sub`, the only name an account is found by
  user_id uuid not null unique references users on delete cascade,  -- one link for an account
  label text not null,                    -- what the provider calls the person, shown in their own Account page alone
  created_at timestamptz not null default now(),
  primary key (issuer, subject)
);

-- A trip to the provider, which lasts 10 minutes. `created_at` is its start, since which a fresh sign-in there counts.
-- One that would bind an identity nobody has linked gets whom the provider named, and waits for its person's answer
-- until its 10 minutes end. The columns below say how far a trip got.
create table if not exists sso_flows (
  token_hash bytea primary key,           -- sha256 of the flow cookie's 32 random bytes
  kind text not null check (kind in ('sign_in', 'link', 'confirm')),
  change text check (change in ('password', 'email', 'delete')),  -- the one change a confirm trip is for
  session_id uuid references auth_sessions on delete cascade,     -- the session that began it, and alone may end it
  user_id uuid references users on delete cascade,
  auth_epoch int,                         -- the account's as the trip began, so a password change voids it
  issuer text,                            -- these three only while the question waits
  subject text,
  label text,
  email text,                             -- the person's address, when the provider verified it, for a new account
  created_at timestamptz not null default now(),
  constraint sso_flows_session_for_account check ((kind = 'sign_in') = (session_id is null)),
  constraint sso_flows_user_for_account check ((kind = 'sign_in') = (user_id is null)),
  constraint sso_flows_epoch_for_account check ((kind = 'sign_in') = (auth_epoch is null)),
  constraint sso_flows_change_for_confirm check ((kind = 'confirm') = (change is not null)),
  constraint sso_flows_question_whole check ((issuer is null) = (subject is null) and (issuer is null) = (label is null)),
  constraint sso_flows_question_never_for_confirm check (issuer is null or kind <> 'confirm'),
  constraint sso_flows_email_for_new_account check (email is null or (kind = 'sign_in' and issuer is not null))
);
create index if not exists sso_flows_session on sso_flows (session_id) where session_id is not null;
create index if not exists sso_flows_user on sso_flows (user_id) where user_id is not null;
create index if not exists sso_flows_created on sso_flows (created_at);
-- A finish takes the trip by marking its row, once, and whatever it makes needs the row in the same transaction. So a
-- sign-out that drops the row while the provider answers leaves the finish nothing to make. The session a trip made
-- stays with the row a minute past the trip's time, for a sign-out that comes before the browser has its cookie.
do $$
begin
  if not exists (select 1 from pg_attribute where attrelid = 'public.sso_flows'::regclass and attname = 'taken' and not attisdropped) then
    alter table sso_flows
      add column taken boolean not null default false,
      add column made_session uuid references auth_sessions on delete cascade,
      add constraint sso_flows_session_made check (made_session is null or (kind = 'sign_in' and taken and issuer is null));
    -- A question that waits from before this column has had its finish, and its answer may sign somebody in.
    update sso_flows set taken = true where subject is not null;
  end if;
end $$;
create index if not exists sso_flows_made_session on sso_flows (made_session) where made_session is not null;

-- A fresh sign-in a confirm trip proved, which stands in for the current password of an account with none, and of any
-- while passwords are off. It counts once, for 5 minutes, for one change, in one session and in the one browser that
-- holds the proof cookie. A session cookie alone never spends it, since a copy of one is what the current password
-- guards against.
create table if not exists sso_proofs (
  token_hash bytea primary key,           -- sha256 of the proof cookie's 32 random bytes
  change text not null check (change in ('password', 'email', 'delete')),
  session_id uuid not null unique references auth_sessions on delete cascade,
  user_id uuid not null references users on delete cascade,
  auth_epoch int not null,
  created_at timestamptz not null default now()
);
create index if not exists sso_proofs_user on sso_proofs (user_id);
create index if not exists sso_proofs_created on sso_proofs (created_at);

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
do $$
begin
  if not exists (select 1 from pg_attribute where attrelid = 'public.email_tokens'::regclass and attname = 'campaign_invite_id' and not attisdropped) then
    alter table email_tokens add column campaign_invite_id uuid references campaign_invites on delete cascade;
  end if;
end $$;

-- `add constraint` has no `if not exists`, so the check goes in once, by its name.
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.email_tokens'::regclass and conname = 'email_tokens_campaign_invite_check') then
    alter table email_tokens add constraint email_tokens_campaign_invite_check
      check (campaign_invite_id is null or (purpose = 'signup' and signup_invite_id is null));
  end if;
end $$;

-- Pages (docs/design/m3-pages.md, section 1). Every table here is new, so
-- the format stays 1. The tables, columns, checks and indexes a later step
-- of that milestone first uses are here too, so this part of the file lands
-- once. A row that names a page does so by `(campaign_id, id)`, so no row
-- can point into another campaign.

create table if not exists pages (
  id uuid primary key,
  campaign_id uuid not null references campaigns on delete cascade,
  type text not null check (type in ('person', 'character', 'creature', 'place', 'faction', 'item',
                                     'quest', 'session', 'lore', 'handout', 'map')),
  title text not null,                    -- pageTitle()'s form: 1 to 80 code points with a visible character
  title_keys text[] not null check (cardinality(title_keys) <= 16),  -- matchKey() of the title from each word start
  audience text not null check (audience in ('dms', 'author')),       -- milestone 4's do block below widens the list
  owner_id uuid references users on delete cascade,   -- who writes an only-me page: deleting the account deletes it.
                                                      -- Null for a DM's page, which every DM writes whatever its audience
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),       -- the newest change to its title, type, fields or body
  body jsonb not null,                    -- the checked ProseMirror document (section 5.4), at most 256 KiB
  body_rev int not null default 0,        -- raised by one with every save of the body
  body_save uuid,                         -- the save that set body_rev, so a retry whose answer was lost reads as done
  text_bytes int not null default 0,      -- the bytes it counts against its writers' budget (section 7)
  trashed_at timestamptz,
  trashed_by uuid references users on delete set null,
  unique (campaign_id, id),
  check ((audience = 'author') = (owner_id is not null))
);
create index if not exists pages_campaign_type on pages (campaign_id, type) where trashed_at is null;
create index if not exists pages_campaign_trash on pages (campaign_id, trashed_at) where trashed_at is not null;
create index if not exists pages_trashed on pages (trashed_at) where trashed_at is not null;
create index if not exists pages_owner on pages (owner_id) where owner_id is not null;
create index if not exists pages_created_by on pages (created_by);
create index if not exists pages_trashed_by on pages (trashed_by) where trashed_by is not null;

create table if not exists page_fields (
  campaign_id uuid not null,
  page_id uuid not null,
  key text not null check (key ~ '^[a-z_]{1,32}$'),   -- a key of the page's type (Appendix B), checked by the app
  value jsonb not null,                   -- the field kind's shape, checked before the write
  match_keys text[] check (cardinality(match_keys) <= 160),  -- other_names only: 16 keys for each of 10 names
  updated_at timestamptz not null default now(),
  primary key (page_id, key),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade
);

create table if not exists page_links (
  source_page_id uuid not null,
  id uuid not null,                       -- the handle the source's body or field holds, unique within that source only
  campaign_id uuid not null,
  source_part text not null check (source_part ~ '^[a-z_]{1,32}$'),  -- 'body', or the field's key
  target_page_id uuid,                    -- null once the target is deleted for good, a dead link
  sentence text not null,                 -- the sentence around the link for Linked from, at most 300 code points and 256 bytes
  sentence_at int not null,               -- where the link's own words start in it, in UTF-16 units
  sentence_len int not null,
  detached_at timestamptz,                -- set when a save drops the handle, cleared when a save brings it back
  primary key (source_page_id, id),
  foreign key (campaign_id, source_page_id) references pages (campaign_id, id) on delete cascade,
  -- Deleting a page for good leaves every other page's link rows, and so their counted bytes, as they were.
  foreign key (campaign_id, target_page_id) references pages (campaign_id, id) on delete set null (target_page_id)
);
create index if not exists page_links_target on page_links (campaign_id, target_page_id, source_page_id);
create index if not exists page_links_detached on page_links (detached_at) where detached_at is not null;

-- A member who left or was removed, whose only-me pages here the purge deletes 30 days on, and whose seat
-- it holds until then, unless the seat is freed (D-261202-25, D-261202-29, D-261202-30).
create table if not exists page_owner_departures (
  campaign_id uuid not null references campaigns on delete cascade,
  account_id uuid not null references users on delete cascade,
  id uuid not null unique,                -- new at each departure, so a stale request to free a seat finds nothing
  departed_at timestamptz not null default now(),
  freed_at timestamptz,                   -- no seat any more, and the next purge deletes the pages
  primary key (campaign_id, account_id)
);
-- Deleting an account deletes its rows here and in page_bytes, which these find without a scan.
create index if not exists page_owner_departures_account on page_owner_departures (account_id);

-- The bytes each writer's pages count in a campaign (D-261202-29), the DMs' together whatever their audience
-- (docs/design/m4-audiences.md, D-261206-8), moved only by the trigger on pages.
create table if not exists page_bytes (
  campaign_id uuid not null references campaigns on delete cascade,
  owner_id uuid references users on delete cascade,  -- null for the DMs' pages, else the only-me pages' owner
  bytes bigint not null default 0,
  unique nulls not distinct (campaign_id, owner_id)
);
create index if not exists page_bytes_owner on page_bytes (owner_id) where owner_id is not null;

-- Audiences (docs/design/m4-audiences.md, section 1). `owner_id` says who writes a page and `audience` who
-- else reads it: a DM's page, with no owner, is read by the DMs (`dms`, Only you), the party (`party`) or
-- the Players in `readers` (`chosen`), and every DM writes it whatever its audience. A Player's page stays
-- `author` (Only me). The values milestone 3 stored keep their meaning, so its database takes this part in
-- place and the format stays 1 (D-261206-9).
alter table pages add column if not exists readers uuid[] not null default '{}';  -- the chosen Players of 'chosen'

-- `add constraint` has no `if not exists`, so each check goes in by its name, and milestone 3's audience
-- check is replaced only while its text is not this one's. Going back to a milestone 3 build leaves the
-- wider check, which that build never writes past.
do $$
begin
  if exists (select 1 from pg_constraint where conrelid = 'public.pages'::regclass and conname = 'pages_audience_check'
               and pg_get_constraintdef(oid) <> 'CHECK ((audience = ANY (ARRAY[''author''::text, ''dms''::text, ''party''::text, ''chosen''::text])))') then
    alter table pages drop constraint pages_audience_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.pages'::regclass and conname = 'pages_audience_check') then
    alter table pages add constraint pages_audience_check check (audience in ('author', 'dms', 'party', 'chosen'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.pages'::regclass and conname = 'pages_readers_check') then
    alter table pages add constraint pages_readers_check
      check ((audience = 'chosen') = (cardinality(readers) > 0) and cardinality(readers) <= 500);
  end if;
end $$;

-- Every change of an audience, written with the change (section 5.5). A row is never changed: it goes with its
-- page, or once it falls past its page's newest 500 changes or its campaign's 32 MiB (D-261206-44).
create table if not exists reveals (
  campaign_id uuid not null,
  page_id uuid not null,
  id uuid primary key,
  item text not null default 'page' check (item in ('page', 'secret', 'title', 'field')),  -- the last three are milestone 4c's
  from_audience text not null,
  from_readers uuid[] not null default '{}',
  to_audience text not null,
  to_readers uuid[] not null default '{}',
  by_id uuid references users on delete set null,
  seq int not null,                        -- the page's highest plus one, under its row lock: replay and trim order
  at timestamptz not null default clock_timestamp(),  -- taken after the page's lock, for display
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  unique (page_id, seq),
  check (cardinality(from_readers) <= 500 and cardinality(to_readers) <= 500)
);
create index if not exists reveals_campaign on reveals (campaign_id, at, id);
create index if not exists reveals_by on reveals (by_id) where by_id is not null;

-- The bytes a campaign's history counts against its own allowance (D-261206-44), apart from every page budget,
-- moved only by the triggers on reveals.
create table if not exists history_bytes (
  campaign_id uuid primary key references campaigns on delete cascade,
  bytes bigint not null default 0
);

-- Images (docs/design/m4b-images.md, section 1). Every table here is new, so the format stays 1. An image belongs
-- to the budget of the page it is added for, as a page's text does. A row that names a page or an image does so
-- with its campaign, so no use can point into another campaign.

-- An image of a campaign, counted in one budget: the DMs' (owner_id null) or one member's own.
create table if not exists assets (
  campaign_id uuid not null references campaigns on delete cascade,
  id uuid primary key,                     -- random, made by the server: the ID in bodies and in the image's address
  owner_id uuid references users on delete cascade,  -- whose budget: null for the DMs', else the only-me pages' owner
  sha256 bytea not null check (octet_length(sha256) = 32),  -- of the bytes received, for reuse inside its budget only
  pipeline int not null check (pipeline between 1 and 999), -- the recipe that made its files, part of their names
  width int not null check (width between 1 and 2048),      -- the full file's, after orientation
  height int not null check (height between 1 and 2048),
  phone boolean not null,                  -- a 1,024 px file beside the full one, made when the full one is larger
  still boolean not null,                  -- the source had more than one frame, so its first frame was kept
  bytes int not null check (bytes > 0),    -- counted: each file rounded up to 4 KiB, and 1 KiB for the row
  uses int not null default 0 check (uses >= 0),       -- its rows in asset_uses, kept by their trigger
  unused_since timestamptz default now(),  -- since when no page has used it, null while one does
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  unique (campaign_id, id),
  unique nulls not distinct (campaign_id, owner_id, sha256),
  check ((uses = 0) = (unused_since is not null))
);
create index if not exists assets_unused on assets (unused_since) where unused_since is not null;
create index if not exists assets_owner on assets (owner_id) where owner_id is not null;
create index if not exists assets_created_by on assets (created_by) where created_by is not null;

-- Which page uses which image: its body's images, written by the server from the body at every save (section 5.7),
-- and its cover (docs/design/m4b-covers.md, section 1), with the cover's focal point and description, which only a
-- cover holds. No database outside development held this table before covers, so it changed in place, its key with
-- it, and the format stays 1 (D-261211-109).
create table if not exists asset_uses (
  campaign_id uuid not null,
  page_id uuid not null,
  part text not null default 'body' check (part in ('body', 'cover')),  -- milestone 4c's do block below adds 'true_cover'
  asset_id uuid not null,
  focus_x smallint check (focus_x between 0 and 10000),       -- ten-thousandths of the picture's width, from the left
  focus_y smallint check (focus_y between 0 and 10000),       -- and of its height, from the top
  description text check (char_length(description) <= 300),  -- '' for a decorative cover
  primary key (page_id, part, asset_id),  -- milestone 4c's do block below makes it a unique key with source_secret
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (campaign_id, asset_id) references assets (campaign_id, id) on delete cascade,
  check (case when part = 'cover' then num_nulls(focus_x, focus_y, description) = 0  -- 4c's do block adds a true cover
              else num_nonnulls(focus_x, focus_y, description) = 0 end)
);
create index if not exists asset_uses_asset on asset_uses (asset_id);
-- A page holds at most one cover (D-261211-101).
create unique index if not exists asset_uses_cover on asset_uses (page_id) where part = 'cover';

-- The bytes each budget's images count (section 7), moved only by the trigger on assets.
create table if not exists image_bytes (
  campaign_id uuid not null references campaigns on delete cascade,
  owner_id uuid references users on delete cascade,
  bytes bigint not null default 0,
  unique nulls not distinct (campaign_id, owner_id)
);
create index if not exists image_bytes_owner on image_bytes (owner_id) where owner_id is not null;

-- Files whose rows are gone, for the mover to take to the trash (section 5.10). Only the delete triggers write it, in
-- the deleting transaction, so only a deletion that committed is ever moved. A null id stands for a campaign's folder.
create table if not exists image_files_gone (
  campaign_id uuid not null,
  id uuid,
  pipeline int,
  phone boolean,
  gone_at timestamptz not null default now(),
  unique nulls not distinct (campaign_id, id),
  check ((id is null) = (pipeline is null) and (id is null) = (phone is null))
);

-- Accounts deleted, by ID alone, so a restore of an older dump deletes them again (docs/design/m4b-images.md,
-- section 5.10, D-261208-137).
create table if not exists deleted_accounts (
  id uuid primary key,
  deleted_at timestamptz not null default now()
);

-- A restore not yet finished: the server refuses to start while it holds a row, and docker/backup-images.sh's dump
-- leaves it out, so restoring a dump never drops the mark (docs/design/m4b-images.md, Appendix J).
create table if not exists restore_pending (
  one boolean primary key default true check (one),
  started_at timestamptz not null default now()
);

-- Secrets and true values (docs/design/m4-audiences.md, section 1 and Appendix K). The format stays 1 because no
-- release has shipped (D-261206-9). That the tables are new and the columns nullable is not the reason: a build from
-- before milestone 4c, run on this database, would put back its own links_read, uses_read and hoard_forget_reader(),
-- which know no secret (the note's As built, "Going back"). A secret, a true value and an order change name their page
-- with its campaign, so none can point into another campaign, and a row that names a secret or a true value names it
-- by its page, so none can point into another page.

alter table pages add column if not exists body_ydoc bytea;  -- the body's Yjs state, dropped by any write that changes its JSON

-- A block of a DM's page with its own audience and body (section 5.9).
create table if not exists page_secrets (
  campaign_id uuid not null,
  page_id uuid not null,
  id uuid not null,                        -- made by the DM's editor, unique within its page only
  audience text not null check (audience in ('dms', 'party', 'chosen')),
  readers uuid[] not null default '{}',    -- the chosen Players of 'chosen', as a page's
  body jsonb not null,                     -- its own checked ProseMirror document, at most 64 KiB
  anchor bytea not null,                   -- a Yjs relative position after the top-level block before it, into body_ydoc or a build of the body
  at int not null check (at >= 0),         -- the top-level index the anchor resolves to in the stored body
  place int not null check (place >= 0),   -- its order among the secrets at the same index
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),  -- the newest change to its body or its index
  primary key (page_id, id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  check ((audience = 'chosen') = (cardinality(readers) > 0) and cardinality(readers) <= 500)
);
-- hoard_clean_readers() finds a departing Player's lists by campaign, and only a list with readers can hold one, so
-- each call of a member's cleanup reads its campaign's few chosen rows rather than every campaign's.
create index if not exists page_secrets_readers on page_secrets (campaign_id) where cardinality(readers) > 0;
-- With the index above, every secret of a campaign by campaign, which hoard_secrets_capped() counts at each insert and
-- hoard_secrets_within_cap() once a write's deletions are done. Two
-- partial indexes rather than one of every row, so a leave's rewrite of a list still writes one index entry beside
-- the key's (LEAVE-AT-CAPS).
create index if not exists page_secrets_unshared on page_secrets (campaign_id) where cardinality(readers) = 0;

-- A page's body and each secret as documents the server checks and stores (docs/design/m5-coediting.md, section 1
-- and Appendix E). Each document's state sits beside its history, a new ID each time the server builds the state from
-- JSON, so nothing made against another history merges into it, and beside its struct counts, read from the state's
-- bytes, so a room's heap is known before it loads. A history needs its state: no load takes a history whose state
-- is gone. Any write that changes a document's stored JSON outside a store sets its state, history and counts to null
-- together, and a write that leaves it equal keeps them.
alter table pages add column if not exists ydoc_id uuid;                      -- the body's history
alter table pages add column if not exists secret_rev integer not null default 0;  -- the body_rev of the store whose secret action last took blocks from the body
alter table pages add column if not exists ydoc_structs integer;              -- the struct count of body_ydoc
alter table pages add column if not exists ydoc_build_structs integer;        -- the struct count when the body's history began, the base of its compaction bound
alter table page_secrets add column if not exists ydoc bytea;                 -- the secret's Yjs state, null until its page is first opened live
alter table page_secrets add column if not exists ydoc_id uuid;               -- the secret's history
alter table page_secrets add column if not exists secret_rev integer not null default 0;  -- the body_rev of the store whose secret action last took blocks from this secret
alter table page_secrets add column if not exists ydoc_structs integer;       -- the struct count of ydoc
alter table page_secrets add column if not exists ydoc_build_structs integer; -- the struct count when the secret's history began
-- A count sits only beside the state it counts, and a build count only beside the history it began, so no write
-- that drops a state or a history can leave a count that names it. -1 marks a state the counting step could not
-- decode (D-261225-7).
-- `add constraint` has no `if not exists`, so each check goes in once, by its name.
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.pages'::regclass and conname = 'pages_history_has_state') then
    alter table pages add constraint pages_history_has_state check (ydoc_id is null or body_ydoc is not null);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.page_secrets'::regclass and conname = 'secrets_history_has_state') then
    alter table page_secrets add constraint secrets_history_has_state check (ydoc_id is null or ydoc is not null);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.pages'::regclass and conname = 'pages_count_has_state') then
    alter table pages add constraint pages_count_has_state
      check ((ydoc_structs is null or body_ydoc is not null) and ydoc_structs >= -1 and (ydoc_build_structs is null or ydoc_id is not null) and ydoc_build_structs >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.page_secrets'::regclass and conname = 'secrets_count_has_state') then
    alter table page_secrets add constraint secrets_count_has_state
      check ((ydoc_structs is null or ydoc is not null) and ydoc_structs >= -1 and (ydoc_build_structs is null or ydoc_id is not null) and ydoc_build_structs >= 0);
  end if;
end $$;

-- The IDs of a page's deleted secrets, for the page's life, so a replayed add cannot bring one back (D-261222-18).
-- `deleted_rev` is the body_rev of the store that deleted it. No cleanup deletes a row, since a device copy has no age
-- limit: the page's purge takes them with it.
create table if not exists page_deleted_secrets (
  campaign_id uuid not null,
  page_id uuid not null,
  id uuid not null,
  deleted_rev integer not null,
  primary key (page_id, id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade
);

-- Bodies, Yjs states and secrets are compressed with lz4 where the server has it. A write that hides a name writes
-- every page that links the page again in one transaction, and lz4 does it in about two thirds of pglz's time, which
-- keeps the worst case the bounds allow within Appendix A's 5 seconds (D-261206-43). A value keeps the method it was
-- stored with until it is written again, and a server built without lz4 keeps pglz. Neither changes a stored byte
-- count, which is of the values as written. This runs at every whole run, so a database restored from a backup, whose
-- dump names no method, takes lz4 again, and it alters only a column without it, since each alter locks its table.
-- The schema's state does not ask what the server could compress with, so a data directory that moves to a Postgres
-- with lz4 keeps pglz until the file's next change, which costs speed at the caps and nothing else.
do $$
begin
  if exists (select 1 from pg_attribute where attrelid = 'public.pages'::regclass and attname in ('body', 'body_ydoc') and attcompression <> 'l') then
    alter table pages alter column body set compression lz4, alter column body_ydoc set compression lz4;
  end if;
  if exists (select 1 from pg_attribute where attrelid = 'public.page_secrets'::regclass and attname in ('body', 'ydoc') and attcompression <> 'l') then
    alter table page_secrets alter column body set compression lz4, alter column ydoc set compression lz4;
  end if;
exception when feature_not_supported then
  null;
end $$;

-- A leave, a removal or an account's deletion writes again the row of every secret that names the member, and Postgres
-- writes a row whole, a body kept in it included (LEAVE-AT-CAPS). Past about 2 KB a row is shrunk, by default only
-- until it fits in 2 KB, so a long body stayed in the row compressed and each rewrite copied it. With a target of 512
-- bytes such a body goes out of the row instead, and the rewrite copies a pointer to it: a leave at 50,000 secrets
-- near 2 KB writes a sixth as much. The reader list and the anchor stay in the row, since a leave writes the list again
-- and every read of a secret reads both. A row keeps its body where it is until it is written again. Each alter runs
-- only when its setting is missing, since an alter locks the table.
do $$
begin
  if not exists (select 1 from pg_class where oid = 'public.page_secrets'::regclass and 'toast_tuple_target=512' = any(reloptions)) then
    alter table page_secrets set (toast_tuple_target = 512);
  end if;
  if exists (select 1 from pg_attribute where attrelid = 'public.page_secrets'::regclass and attname in ('readers', 'anchor') and attstorage <> 'm') then
    alter table page_secrets alter column readers set storage main, alter column anchor set storage main;
  end if;
end $$;

-- A page's real name, or a field's value, that some of its readers do not read (section 5.10).
create table if not exists page_true_values (
  campaign_id uuid not null,
  page_id uuid not null,
  id uuid not null,
  part text not null check (part ~ '^[a-z_]{1,32}$'),  -- 'title', or a key of the page's type (m3-pages.md Appendix B)
  value jsonb not null,                    -- the title as a string, or the field kind's shape
  keys text[] check (cardinality(keys) <= 160),  -- matchKey() keys of the title, or of each Other name
  audience text not null check (audience in ('dms', 'party', 'chosen')),
  readers uuid[] not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (page_id, part),
  unique (page_id, id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  check ((audience = 'chosen') = (cardinality(readers) > 0) and cardinality(readers) <= 500)
);
create index if not exists page_true_values_readers on page_true_values (campaign_id) where cardinality(readers) > 0;

-- Each pair of secrets at one index whose order the DM's saves swapped, and when, so a reader's page time moves only
-- when two secrets they read changed order (section 5.9, M4-SEC-12). A pair goes when the two no longer share an index.
create table if not exists secret_order_changes (
  campaign_id uuid not null,
  page_id uuid not null,
  first_id uuid not null,
  second_id uuid not null check (second_id > first_id),
  changed_at timestamptz not null default clock_timestamp(),
  primary key (page_id, first_id, second_id),
  foreign key (page_id, first_id) references page_secrets (page_id, id) on delete cascade,
  foreign key (page_id, second_id) references page_secrets (page_id, id) on delete cascade,
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade
);

-- When a secret that **Delete secret** took was last read, kept for those who read it, so a reader of a deleted secret
-- sees the page changed and no one else does (docs/design/m4-audiences.md, section 5.3, M4C2-SEC-05). One row a page
-- for the DMs, `reader` null, and one for each Player a deleted secret shared with them by name was read by, each
-- moved to their newest such deletion. A deleted secret the party read moves the page's own time instead, since every
-- reader of the page read it. A page holds one row for its DMs and one for each Player at most, each counted 64 bytes,
-- and a Player leaves every row with their reader list (hoard_clean_readers()). Despite its name it keeps a deleted
-- field value's readers the same way, a value only some read that Remove deletes (the As built of milestone 4c's
-- commit 4's review fixes, M4C4-OPUS-5). Change type writes none, since it moves the page's own time for every reader,
-- and no deletion is refused for the stamps it adds (their round 2). The name stays, since a rename would move every
-- policy, grant and check that names it for no change in what the rows mean.
create table if not exists secret_stamps (
  campaign_id uuid not null,
  page_id uuid not null,
  reader uuid,                             -- a Player who read the secret by name, or null for the DMs
  stamped_at timestamptz not null default now(),
  constraint secret_stamps_key unique nulls not distinct (page_id, reader),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade
);
create index if not exists secret_stamps_readers on secret_stamps (campaign_id, reader) where reader is not null;

-- A link inside a secret, or in a true value's pages field, is a link row of the page with its source item set, so the
-- row, its target and its sentence are read under that item's audience (section 1, Links). A label is the server's
-- text for a mention's or a pages field entry's row (D-261206-46), and null for a page link's. Every save and every
-- write of a pages field sets it, and the run near the end of this file sets it once for the rows stored before
-- then. Sentence marks place each other mention a row's sentence holds, so the projection can set each to the title
-- its viewer reads (section 5.11).
alter table page_links add column if not exists source_secret uuid;  -- set for a link inside a secret
alter table page_links add column if not exists source_value uuid;   -- set for a link in a true value's pages field
alter table page_links add column if not exists sentence_marks jsonb; -- [[handle, at, length]] of each other mention in the sentence
alter table page_links add column if not exists label text check (char_length(label) between 1 and 200);

-- The item a change of audience is of, past the page itself (section 5.12). A field's value is named by its ID too,
-- under a key with its field, so its history goes with it when Remove or Change type deletes it, a later value of the
-- field starts with none, and no change can name another field's value (docs/design/m4-audiences.md, As built of
-- milestone 4c's commit 4's review fixes and their round 2). The real name's is not, since Use an alias and Remove
-- alias each record their step.
alter table reveals add column if not exists secret_id uuid;
alter table reveals add column if not exists field_key text;
alter table reveals add column if not exists value_id uuid;

-- Whether the campaign's history ever lost a change to a page's newest 500 or the campaign's 32 MiB, which the trim
-- marks and nothing clears, so a page or an item only the DMs read with no change kept says "Not shared yet." only
-- while none was lost (docs/design/m4-audiences.md, Appendix C, B4-FABLE-20). A deletion that takes an item's or a
-- page's own changes with it marks nothing, since those were no other item's. When the column goes in, once, it marks
-- a database trimmed before it where a trim's state still shows: a page holding 500 changes, or a total within the
-- largest change's 16,256 bytes of the cap, where a trim for the cap stops. One that deletions took below both since
-- reads as whole (the As built of milestone 4c's commit 4's review fixes, round 3).
do $$
begin
  if not exists (select 1 from pg_attribute where attrelid = 'public.history_bytes'::regclass and attname = 'trimmed' and not attisdropped) then
    alter table history_bytes add column trimmed boolean not null default false;
    update history_bytes h set trimmed = true
     where h.bytes > 33554432 - 16256
        or exists (select 1 from reveals r where r.campaign_id = h.campaign_id group by r.page_id having count(*) >= 500);
  end if;
end $$;

-- An image inside a secret is a use of the page with its secret set, so it serves to that secret's readers alone
-- (docs/design/m4b-images.md, section 11, and docs/design/m4b-covers.md, section 11).
alter table asset_uses add column if not exists source_secret uuid;

-- `add constraint` has no `if not exists`, so each key and check goes in by its name, once. An image use's key gains
-- its secret, with nulls not distinct, so a page's body and each of its secrets may each use an image once. A key
-- cannot hold a null, so milestone 4b's primary key gives way to a unique constraint. A true cover, an alias's real
-- face, holds a cover's three facts as a cover does.
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.page_links'::regclass and conname = 'page_links_source_secret_fkey') then
    alter table page_links add constraint page_links_source_secret_fkey
      foreign key (source_page_id, source_secret) references page_secrets (page_id, id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.page_links'::regclass and conname = 'page_links_source_value_fkey') then
    alter table page_links add constraint page_links_source_value_fkey
      foreign key (source_page_id, source_value) references page_true_values (page_id, id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.page_links'::regclass and conname = 'page_links_source_check') then
    alter table page_links add constraint page_links_source_check check (source_secret is null or source_value is null);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.reveals'::regclass and conname = 'reveals_secret_fkey') then
    alter table reveals add constraint reveals_secret_fkey
      foreign key (page_id, secret_id) references page_secrets (page_id, id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.reveals'::regclass and conname = 'reveals_key_check') then
    alter table reveals add constraint reveals_key_check
      check ((item = 'secret') = (secret_id is not null) and (item = 'field') = (field_key is not null));
  end if;
  -- A field change's key names its field with its value, so it can never name another field's value, which would
  -- outlive its own value and pass to a later one (M4C4-OPUS-8). A key needs a unique target, which the value's part
  -- with its ID is, the part alone being one already. The key of two columns from before goes first.
  if not exists (select 1 from pg_constraint where conrelid = 'public.page_true_values'::regclass and conname = 'page_true_values_part_id_key') then
    alter table page_true_values add constraint page_true_values_part_id_key unique (page_id, part, id);
  end if;
  if exists (select 1 from pg_constraint where conrelid = 'public.reveals'::regclass and conname = 'reveals_value_fkey' and cardinality(conkey) = 2) then
    alter table reveals drop constraint reveals_value_fkey;
  end if;
  -- Once, before the key: each field change stored before value IDs names the value its field holds now, and a change
  -- whose value is gone, or that names another field's value, goes, as it would have with its value. No release shipped
  -- one, so this meets only a development database, where a field emptied and filled again hands its old changes to the
  -- new value.
  if not exists (select 1 from pg_constraint where conrelid = 'public.reveals'::regclass and conname = 'reveals_value_fkey') then
    update reveals r set value_id = v.id from page_true_values v
     where r.item = 'field' and r.value_id is null and v.page_id = r.page_id and v.part = r.field_key;
    delete from reveals r
     where r.item = 'field'
       and not exists (select 1 from page_true_values v where v.page_id = r.page_id and v.part = r.field_key and v.id = r.value_id);
    alter table reveals add constraint reveals_value_fkey
      foreign key (page_id, field_key, value_id) references page_true_values (page_id, part, id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.reveals'::regclass and conname = 'reveals_value_check') then
    alter table reveals add constraint reveals_value_check check ((item = 'field') = (value_id is not null));
  end if;
  if exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_pkey') then
    alter table asset_uses drop constraint asset_uses_pkey;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_key') then
    alter table asset_uses add constraint asset_uses_key unique nulls not distinct (page_id, part, source_secret, asset_id);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_source_secret_fkey') then
    alter table asset_uses add constraint asset_uses_source_secret_fkey
      foreign key (page_id, source_secret) references page_secrets (page_id, id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_source_check') then
    alter table asset_uses add constraint asset_uses_source_check check (source_secret is null or part = 'body');
  end if;
  if exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_part_check'
               and pg_get_constraintdef(oid) <> 'CHECK ((part = ANY (ARRAY[''body''::text, ''cover''::text, ''true_cover''::text])))') then
    alter table asset_uses drop constraint asset_uses_part_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_part_check') then
    alter table asset_uses add constraint asset_uses_part_check check (part in ('body', 'cover', 'true_cover'));
  end if;
  if exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_check'
               and pg_get_constraintdef(oid) !~ 'true_cover') then
    alter table asset_uses drop constraint asset_uses_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_check') then
    alter table asset_uses add constraint asset_uses_check check (case when part in ('cover', 'true_cover')
                                                                     then num_nulls(focus_x, focus_y, description) = 0
                                                                     else num_nonnulls(focus_x, focus_y, description) = 0 end);
  end if;
end $$;
-- A page holds at most one true cover, as it holds one cover (docs/design/m4b-covers.md, section 11).
create unique index if not exists asset_uses_true_cover on asset_uses (page_id) where part = 'true_cover';

-- Row-level security under the app's own login (section 2 and Appendix C
-- of the same note). server/db.ts sets hoard.app_role for the session that
-- runs this file, so a run without it stops at the first current_setting().
-- Policies name no role: they bind every role but the owner, and only the
-- app's role holds a grant. Every insert, update and delete policy starts
-- with `(select hoard_no_preview())`, so no write through a policy runs in
-- a preview.
-- `create policy` has no `if not exists`, so each is dropped and made
-- again, which the run's one transaction keeps atomic.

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
-- The preview a DM set for this transaction (docs/design/m4-audiences.md, section 5.4), '' when none.
-- setScope() sets it to '' at the start of every transaction, so a value stored on the app's role never
-- reaches a read (OPUS-12).
create or replace function hoard_preview() returns text language sql stable
  as $$ select coalesce(current_setting('hoard.preview', true), '') $$;
-- Whether no preview is set: the first condition of every write policy and of every definer that writes, and read by
-- hoard_account_gone() before an account's deletion is kept, so the database itself refuses a write to a campaign's
-- rows in a preview (PREVIEW-WRITE-POLICIES). The account and server tables have no policy and take other writes in
-- a preview, which reach no campaign row. The routes refuse a write in a preview first, and a previewed read runs
-- read only. Never null.
create or replace function hoard_no_preview() returns boolean language sql stable
  as $$ select public.hoard_preview() = '' $$;
create or replace function hoard_campaign_lock(c uuid) returns bigint language sql immutable
  as $$ select ('x' || encode(substr(sha256(convert_to('raccoon-hoard campaign ' || c::text, 'UTF8')), 1, 8), 'hex'))::bit(64)::bigint $$;

create or replace function hoard_role(c uuid) returns text language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select role from public.campaign_members where campaign_id = c and account_id = public.hoard_account_id() $$;
create or replace function hoard_campaign_unclaimed(c uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.campaigns where id = c and created_by = public.hoard_account_id())
           and not exists (select 1 from public.campaign_members where campaign_id = c) $$;

-- Volatile, so the read after the lock takes a fresh snapshot (section 5.8, rule 5). It runs as the owner, so
-- it refuses to run for any table but campaign_members, as every trigger function here does, and the app's
-- role may not execute it, so it cannot attach it to a table of its own (docs/design/m3-pages.md, As built).
create or replace function hoard_keep_a_dm() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.campaign_members'::regclass then
    raise exception 'hoard_keep_a_dm() runs only as the trigger on campaign_members' using errcode = 'insufficient_privilege';
  end if;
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
  with check ((select hoard_no_preview()) and id = hoard_campaign_id() and created_by = hoard_account_id());
drop policy if exists campaigns_change on campaigns;
create policy campaigns_change on campaigns for update
  using ((select hoard_no_preview()) and id = hoard_campaign_id() and hoard_role(id) = 'dm') with check ((select hoard_no_preview()) and id = hoard_campaign_id() and hoard_role(id) = 'dm');
drop policy if exists campaigns_delete on campaigns;
create policy campaigns_delete on campaigns for delete
  using ((select hoard_no_preview()) and id = hoard_campaign_id() and hoard_role(id) = 'dm');

alter table campaign_members enable row level security;
drop policy if exists members_read on campaign_members;
create policy members_read on campaign_members for select
  using (hoard_role(campaign_id) is not null and (hoard_campaign_id() is null or campaign_id = hoard_campaign_id()));
drop policy if exists members_first_dm on campaign_members;
create policy members_first_dm on campaign_members for insert
  with check ((select hoard_no_preview()) and campaign_id = hoard_campaign_id() and account_id = hoard_account_id() and role = 'dm' and hoard_campaign_unclaimed(campaign_id));
drop policy if exists members_role on campaign_members;
create policy members_role on campaign_members for update
  using ((select hoard_no_preview()) and campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm')
  with check ((select hoard_no_preview()) and campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');
drop policy if exists members_remove on campaign_members;
create policy members_remove on campaign_members for delete
  using ((select hoard_no_preview()) and campaign_id = hoard_campaign_id() and (hoard_role(campaign_id) = 'dm' or account_id = hoard_account_id()));

alter table campaign_invites enable row level security;
drop policy if exists invites_read on campaign_invites;
create policy invites_read on campaign_invites for select
  using (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');
drop policy if exists invites_make on campaign_invites;
create policy invites_make on campaign_invites for insert
  with check ((select hoard_no_preview()) and campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm' and created_by = hoard_account_id());
drop policy if exists invites_change on campaign_invites;
create policy invites_change on campaign_invites for update
  using ((select hoard_no_preview()) and campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm')
  with check ((select hoard_no_preview()) and campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');
drop policy if exists invites_delete on campaign_invites;
create policy invites_delete on campaign_invites for delete
  using ((select hoard_no_preview()) and campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');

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
-- (section 5.8, rules 2 and 4). It refuses missing input and a preview
-- first and joins only when its check is true, never null. Since
-- milestone 3 a departed member holds a seat (docs/design/m3-pages.md,
-- section 5.11, Appendix D): a join is refused at cap members and other
-- accounts' departures not freed, and at twice cap counting the freed ones
-- too, whose pages wait for the purge, with one error for both
-- (D-261202-29, M3-ASTRA-18). Before its insert it ends the joiner's own
-- departure, deleting its only-me pages and its own images here first
-- when that departure was freed, so they never come back, and keeping
-- them when it was not (OPUS-31, docs/design/m4b-images.md, section 5.9).
create or replace function hoard_join_campaign(invite uuid, c uuid, cap int)
  returns table (invite_id uuid, member_role text, joined boolean)
  language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  actor uuid := public.hoard_account_id();
  granted text;
  existing text;
  members bigint;
  held bigint;
  departed bigint;
begin
  if actor is null or invite is null or c is null or cap is null or not public.hoard_no_preview() then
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
  select count(*) into members from public.campaign_members m where m.campaign_id = c;
  select count(*) filter (where d.freed_at is null), count(*) into held, departed
    from public.page_owner_departures d where d.campaign_id = c and d.account_id <> actor;
  if (members + held < cap and members + departed < 2 * cap) is not true then
    raise exception 'the campaign has as many members as this server allows'
      using errcode = 'check_violation', constraint = 'campaign_full';
  end if;
  delete from public.pages p where p.campaign_id = c and p.audience = 'author' and p.owner_id = actor
     and exists (select 1 from public.page_owner_departures d
                  where d.campaign_id = c and d.account_id = actor and d.freed_at is not null);
  delete from public.assets a where a.campaign_id = c and a.owner_id = actor
     and exists (select 1 from public.page_owner_departures d
                  where d.campaign_id = c and d.account_id = actor and d.freed_at is not null);
  delete from public.page_owner_departures d where d.campaign_id = c and d.account_id = actor;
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
  if public.hoard_account_id() is null or not public.hoard_no_preview() then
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
  if public.hoard_account_id() is null or not public.hoard_no_preview() then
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
                       where public.hoard_no_preview()
                         and (revoked_at < now() - interval '7 days' or expires_at < now() - interval '7 days') returning 1)
        select count(*) from gone $$;

-- Pages' row-level security (docs/design/m3-pages.md, section 2 and
-- Appendix D, and docs/design/m4-audiences.md, section 2 and Appendix B).
-- Three predicates, written out in full in every policy that uses them:
-- R, who reads (every DM a page that is not `author`, its owner an
-- only-me page while a member, and outside the trash the party a `party`
-- page and the Players in `readers` a `chosen` one), O, who writes by role
-- whatever the archive (a DM a page with no owner, its owner an only-me
-- page), and W, who writes (a DM a page with no owner, its owner an
-- only-me page, and hoard_can_write() either way). R widens with an
-- audience while W stays who writes by owner, so sharing a page with the
-- party never lets the party write it (SEC-03). R and O read the viewer
-- functions below, so a DM's preview reads through the same policies as
-- the Player's own device, and W reads the actor alone. Every function
-- sits in the `(select ...)` form, so it runs once a statement rather
-- than once a row.

-- A DM or Player of the scope's campaign, which is not archived. Never null,
-- so a missing actor or campaign reads as false.
create or replace function hoard_can_write() returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.campaign_members m join public.campaigns c on c.id = m.campaign_id
                        where m.campaign_id = public.hoard_campaign_id() and m.account_id = public.hoard_account_id()
                          and m.role in ('dm', 'player') and c.archived_at is null) $$;
-- The account the content policies read for: the actor, or the Player a DM of the scope's campaign previews.
-- Null for the party's preview, and for a preview anyone else set or of anyone who is no Player there, so every
-- guard reads a null as no one. The server sends the ID in lower case, and the match here takes either case, so
-- an ID the route took never reads as no one (OPUS-13). The cast sits behind its own test, since the planner
-- reads a stable expression's value while it plans, before any branch above is taken, and a cast of '' fails.
create or replace function hoard_viewer_id() returns uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select case
         when public.hoard_preview() = '' then public.hoard_account_id()
         when public.hoard_preview() !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then null
         when (public.hoard_role(public.hoard_campaign_id()) = 'dm') is not true then null
         else (select m.account_id from public.campaign_members m
                where m.campaign_id = public.hoard_campaign_id() and m.role = 'player'
                  and m.account_id = case when public.hoard_preview() ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                          then public.hoard_preview()::uuid end) end $$;
-- The role the content policies read for, on the same terms: the actor's own with no preview, `viewer` for a
-- DM's preview of the party, `player` for a DM's preview of a Player, and null for anything else.
create or replace function hoard_viewer_role() returns text language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select case
         when public.hoard_preview() = '' then public.hoard_role(public.hoard_campaign_id())
         when (public.hoard_role(public.hoard_campaign_id()) = 'dm') is not true then null
         when public.hoard_preview() = 'party' then 'viewer'
         when public.hoard_viewer_id() is not null then 'player' end $$;
-- The cap's lock: one key for a campaign's DM pages, one for each owner's only-me pages in it (section 5.2).
create or replace function hoard_page_cap_lock(c uuid, owner uuid) returns bigint language sql immutable
  as $$ select ('x' || encode(substr(sha256(convert_to('raccoon-hoard page cap ' || c::text || ' '
                 || coalesce(owner::text, 'dms'), 'UTF8')), 1, 8), 'hex'))::bit(64)::bigint $$;
-- A page's counted bytes (section 7), under the policies: its body's text, its field values, each link
-- row's sentence with 256 bytes for the row and its index entries, and 128 bytes for each use of an image,
-- its body's and its cover's, and a cover's description's bytes too (docs/design/m4b-images.md, section 1,
-- D-261208-107, docs/design/m4b-covers.md, section 1). Since milestone 4c also its body's Yjs state, each
-- secret's body, each true value's value, 64 bytes for each order change and each deleted secret's stamp
-- (M4C2-SEC-05), and each link row's sentence marks and label, a detached row's included, since hiding a name can grow a label alone (docs/design/m4-audiences.md,
-- section 1, M4D-ASTRA-17, M4-SEC-16). Since milestone 5a also each secret's Yjs state and 64 bytes for each deleted
-- secret's ID (docs/design/m5-coediting.md, section 1). Only a write counts them, for a page its writer reads whole,
-- since a reader who is not O of a page reads only some of its link rows, and every DM reads a DM page's secrets, true
-- values and deleted secrets.
create or replace function hoard_page_bytes(page uuid) returns int language sql stable
  as $$ select (octet_length(p.body::text) + coalesce(octet_length(p.body_ydoc), 0)
              + coalesce((select sum(octet_length(f.value::text)) from public.page_fields f where f.page_id = p.id), 0)
              + coalesce((select sum(octet_length(l.sentence) + 256 + coalesce(octet_length(l.sentence_marks::text), 0)
                                     + coalesce(octet_length(l.label), 0))
                            from public.page_links l where l.source_page_id = p.id), 0)
              + coalesce((select sum(128 + octet_length(coalesce(u.description, ''))) from public.asset_uses u
                           where u.page_id = p.id), 0)
              + coalesce((select sum(octet_length(s.body::text) + coalesce(octet_length(s.ydoc), 0)) from public.page_secrets s where s.page_id = p.id), 0)
              + coalesce((select 64 * count(*) from public.page_deleted_secrets d where d.page_id = p.id), 0)
              + coalesce((select sum(octet_length(v.value::text)) from public.page_true_values v where v.page_id = p.id), 0)
              + coalesce((select 64 * count(*) from public.secret_order_changes o where o.page_id = p.id), 0)
              + coalesce((select 64 * count(*) from public.secret_stamps t where t.page_id = p.id), 0))::int
          from public.pages p where p.id = page $$;
-- Moves a page's change of counted bytes into its writers' row, in the writer's transaction, except in the
-- cascade of an account's or a campaign's deletion, which deletes that row (D-261202-29). The app's role may
-- only read page_bytes. This runs as the owner on the row it is given, so it refuses any table but pages,
-- before it reads that row.
create or replace function hoard_page_bytes_moved() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  p public.pages;
  delta bigint;
begin
  if tg_relid is distinct from 'public.pages'::regclass then
    raise exception 'hoard_page_bytes_moved() runs only as the trigger on pages' using errcode = 'insufficient_privilege';
  end if;
  if tg_op = 'DELETE' then
    p := old;
    delta := -old.text_bytes;
  elsif tg_op = 'INSERT' then
    p := new;
    delta := new.text_bytes;
  else
    p := new;
    delta := new.text_bytes - old.text_bytes;
  end if;
  if delta <> 0 and exists (select 1 from public.campaigns where id = p.campaign_id)
     and (p.owner_id is null or exists (select 1 from public.users where id = p.owner_id)) then
    insert into public.page_bytes as b (campaign_id, owner_id, bytes) values (p.campaign_id, p.owner_id, delta)
      on conflict (campaign_id, owner_id) do update set bytes = b.bytes + excluded.bytes;
  end if;
  return null;
end $$;
drop trigger if exists pages_bytes_moved on pages;
create trigger pages_bytes_moved after insert or delete or update of text_bytes on pages
  for each row execute function hoard_page_bytes_moved();

alter table pages enable row level security;
-- R. Only the actor's own only-me pages ignore the preview, and no preview reads them (D-261206-13).
drop policy if exists pages_read on pages;
create policy pages_read on pages for select using (
  campaign_id = (select hoard_campaign_id())
  and ((owner_id = (select hoard_account_id()) and (select hoard_preview()) = '' and (select hoard_role(hoard_campaign_id())) is not null)
    or (audience <> 'author' and (select hoard_viewer_role()) = 'dm')
    or (trashed_at is null
        and ((audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer'))
          or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(readers))))));
-- Whether the actor owns an only-me page in the scope's campaign. A policy on pages that read pages itself would
-- recurse through pages_read, as the owner's probe showed of a policy on reveals, so pages_make asks through this
-- definer (D-261206-45).
create or replace function hoard_owns_only_me() returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.pages
                        where campaign_id = public.hoard_campaign_id() and owner_id = public.hoard_account_id()) $$;
-- A DM's page as `dms`, or an only-me page of the actor's own: a Player's, or a copy by a promoted DM who owns
-- one there, so no other DM makes one (OPUS-17, D-261206-45).
drop policy if exists pages_make on pages;
create policy pages_make on pages for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and created_by = (select hoard_account_id())
  and ((audience = 'dms' and owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
    or (audience = 'author' and owner_id = (select hoard_account_id())
        and ((select hoard_role(hoard_campaign_id())) = 'player' or (select hoard_owns_only_me())))));
drop policy if exists pages_change on pages;
create policy pages_change on pages for update
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
         and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
           or owner_id = (select hoard_account_id())))
  with check ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
              and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                or owner_id = (select hoard_account_id())));
drop policy if exists pages_delete on pages;
create policy pages_delete on pages for delete
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
         and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
           or owner_id = (select hoard_account_id())));

-- A field or a link follows its page: its page's R to read and W to write. The page is read through
-- `exists (select 1 from pages ...)`, which the pages read policy filters too.
alter table page_fields enable row level security;
drop policy if exists fields_read on page_fields;
create policy fields_read on page_fields for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_fields.campaign_id and p.id = page_fields.page_id));
drop policy if exists fields_make on page_fields;
create policy fields_make on page_fields for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_fields.campaign_id and p.id = page_fields.page_id
                and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));
drop policy if exists fields_change on page_fields;
create policy fields_change on page_fields for update
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = page_fields.campaign_id and p.id = page_fields.page_id
                       and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))))
  with check ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
              and exists (select 1 from pages p where p.campaign_id = page_fields.campaign_id and p.id = page_fields.page_id
                            and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                            and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                              or p.owner_id = (select hoard_account_id()))));
drop policy if exists fields_delete on page_fields;
create policy fields_delete on page_fields for delete
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = page_fields.campaign_id and p.id = page_fields.page_id
                       and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))));

-- A link follows its source, so a save can keep, detach and delete every link of its page, those whose target
-- its writer cannot read among them. A reader who is not O of the source reads only a row whose target is null
-- or readable, since a target's ID points at a page they may not read (D-261206-7). Its target reaches a device
-- only through server/pages/project.ts, which joins the target under the pages policies (section 2, A link's
-- target). A link inside a secret or a true value reads only to that item's readers, its row read under the item's
-- own policy, so its target and sentence stay as secret as the text around them (docs/design/m4-audiences.md,
-- Appendix B).
alter table page_links enable row level security;
drop policy if exists links_read on page_links;
create policy links_read on page_links for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_links.campaign_id and p.id = page_links.source_page_id
                and ((p.owner_id is null and (select hoard_viewer_role()) = 'dm')
                  or (p.owner_id = (select hoard_account_id()) and (select hoard_preview()) = '')
                  or page_links.target_page_id is null
                  or exists (select 1 from pages t where t.campaign_id = page_links.campaign_id
                                                    and t.id = page_links.target_page_id)))
  and (source_secret is null or exists (select 1 from page_secrets s
                                         where s.page_id = page_links.source_page_id and s.id = page_links.source_secret))
  and (source_value is null or exists (select 1 from page_true_values v
                                        where v.page_id = page_links.source_page_id and v.id = page_links.source_value)));
drop policy if exists links_make on page_links;
create policy links_make on page_links for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_links.campaign_id and p.id = page_links.source_page_id
                and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));
drop policy if exists links_change on page_links;
create policy links_change on page_links for update
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = page_links.campaign_id and p.id = page_links.source_page_id
                       and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))))
  with check ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
              and exists (select 1 from pages p where p.campaign_id = page_links.campaign_id and p.id = page_links.source_page_id
                            and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                            and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                              or p.owner_id = (select hoard_account_id()))));
drop policy if exists links_delete on page_links;
create policy links_delete on page_links for delete
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = page_links.campaign_id and p.id = page_links.source_page_id
                       and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))));

-- An account reads its own departures in any scope, so Delete account can lock their campaigns (section 5.11).
-- The app's role cannot write the table, so no departure can be planted early to cut a later one's 30 days
-- short or to block a leave (OPUS-21).
alter table page_owner_departures enable row level security;
drop policy if exists departures_read on page_owner_departures;
create policy departures_read on page_owner_departures for select using (account_id = (select hoard_account_id()));

-- Each budget is read only by those whose pages it counts, so no refusal depends on pages its asker cannot read.
alter table page_bytes enable row level security;
drop policy if exists bytes_read on page_bytes;
create policy bytes_read on page_bytes for select using (
  campaign_id = (select hoard_campaign_id())
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
    or (owner_id = (select hoard_account_id()) and (select hoard_role(hoard_campaign_id())) is not null)));

-- History (docs/design/m4-audiences.md, sections 5.5 and 6, Appendix B). The DMs read a campaign's changes,
-- and a DM who writes a DM page records a change of it as themselves. Nothing changes a row, and only the
-- triggers below delete one: a delete policy that counted reveals would read reveals under its own read
-- policy, which Postgres refuses as infinite recursion (OPUS-25), so the app's role holds no delete there.
alter table reveals enable row level security;
drop policy if exists reveals_read on reveals;
create policy reveals_read on reveals for select using (
  campaign_id = (select hoard_campaign_id()) and (select hoard_viewer_role()) = 'dm');
drop policy if exists reveals_make on reveals;
create policy reveals_make on reveals for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and by_id = (select hoard_account_id())
  and exists (select 1 from pages p where p.campaign_id = reveals.campaign_id and p.id = reveals.page_id
                and p.owner_id is null and (select hoard_can_write())
                and (select hoard_role(hoard_campaign_id())) = 'dm'));
alter table history_bytes enable row level security;  -- no policy and no grant: only the triggers below write it

-- Keeps each page's newest 500 changes, and the campaign's history within its 32 MiB (D-261206-38, D-261206-44),
-- at every commit. It runs as the owner after each insert, so it refuses any table but reveals before it reads
-- NEW, and the app's role may not execute it. It locks the campaign's total before it deletes anything. Every
-- other transaction that holds a history row of the campaign holds that total or the campaign's exclusive lock
-- (section 6, rule 6), so the trim waits only for the total, never skips a row, and a holder that rolls back
-- leaves its rows for the loop below. Each delete's bytes come off the total through hoard_history_gone(). A trim
-- that deletes a change marks the total's row `trimmed`, for good, so the history no longer reads as whole
-- (B4-FABLE-20). It is the only writer of the mark.
create or replace function hoard_trim_history() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  oldest uuid;
  cut boolean;
begin
  if tg_relid is distinct from 'public.reveals'::regclass then
    raise exception 'hoard_trim_history() runs only as the trigger on reveals' using errcode = 'insufficient_privilege';
  end if;
  insert into public.history_bytes as h (campaign_id, bytes)
    values (new.campaign_id, 256 + 16 * (cardinality(new.from_readers) + cardinality(new.to_readers)))
    on conflict (campaign_id) do update set bytes = h.bytes + excluded.bytes;
  delete from public.reveals where page_id = new.page_id and seq <= new.seq - 500;
  cut := found;
  loop
    -- A total that is gone, which only the campaign's deletion leaves, deletes nothing more.
    exit when coalesce((select bytes from public.history_bytes where campaign_id = new.campaign_id), 0) <= 33554432;
    select id into oldest from public.reveals where campaign_id = new.campaign_id and id <> new.id
     order by at, id limit 1 for update;
    exit when oldest is null;
    delete from public.reveals where id = oldest;
    cut := true;
  end loop;
  if cut then
    update public.history_bytes set trimmed = true where campaign_id = new.campaign_id and not trimmed;
  end if;
  return null;
end $$;
drop trigger if exists reveal_added on reveals;
create trigger reveal_added after insert on reveals for each row execute function hoard_trim_history();

-- Whether the scope's campaign's history ever lost a change to its trim (`trimmed` above), for a DM's read of a
-- page's history, which answers it beside the changes (B4-FABLE-20). The app's role holds no privilege on
-- history_bytes, so it asks here, and only a DM outside a preview, as reveals_read lets only them read the changes:
-- anyone else, and a campaign with no history, which has no row, reads false, the history whole. It is stable, so it
-- reads in the snapshot of the statement that calls it, and the read of the changes beside it sees the same trims.
create or replace function hoard_history_trimmed() returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select (public.hoard_viewer_role() = 'dm') is true
               and coalesce((select h.trimmed from public.history_bytes h where h.campaign_id = public.hoard_campaign_id()), false) $$;

-- Takes every deleted change's bytes off its campaign's total, for the statement, from its deleted rows: the
-- trim's own deletes, a page's deletion and a campaign's alike. A campaign already gone has no total left to
-- change. The same kind of definer as the trim, with the same guard.
create or replace function hoard_history_gone() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.reveals'::regclass then
    raise exception 'hoard_history_gone() runs only as the trigger on reveals' using errcode = 'insufficient_privilege';
  end if;
  update public.history_bytes h set bytes = h.bytes - g.bytes
    from (select campaign_id, sum(256 + 16 * (cardinality(from_readers) + cardinality(to_readers))) as bytes
            from gone group by campaign_id) g
   where h.campaign_id = g.campaign_id;
  return null;
end $$;
drop trigger if exists reveals_gone on reveals;
create trigger reveals_gone after delete on reveals referencing old table as gone
  for each statement execute function hoard_history_gone();

-- Locks the campaign's history_bytes row before a page's deletion cascades into its history, so a page's deletion
-- keeps section 6's order (the page, history_bytes, then history rows) though the app's role holds no privilege on
-- the table and hoard_history_gone() runs too late (M4D-ASTRA-16). Since milestone 4b every page delete holds the
-- campaign's lock exclusively, Delete now's included (docs/design/m4b-images.md, OPUS-5), so no change of history
-- runs beside one and no path depends on this: it is kept as a guard on the order. Since milestone 4c it runs before
-- each delete on page_secrets too, whose history rows go with it, so a save's `deleted`, which holds the campaign's
-- lock in shared mode beside audience changes, locks the total before its cascade reaches a history row
-- (docs/design/m4-audiences.md, Appendix B). Since milestone 4c's commit 4's review fixes it runs before each delete on
-- page_true_values too, whose field values take their history with them, so Remove and Change type keep the same
-- order. It locks that row and nothing else, reads no value out, and refuses any table but pages, page_secrets and
-- page_true_values. A campaign with no history has no row, and nothing to lock.
create or replace function hoard_lock_history() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.pages'::regclass
     and tg_relid is distinct from 'public.page_secrets'::regclass
     and tg_relid is distinct from 'public.page_true_values'::regclass then
    raise exception 'hoard_lock_history() runs only as the trigger on pages, page_secrets and page_true_values' using errcode = 'insufficient_privilege';
  end if;
  perform 1 from public.history_bytes where campaign_id = old.campaign_id for update;
  return old;
end $$;
drop trigger if exists page_deleting on pages;
create trigger page_deleting before delete on pages for each row execute function hoard_lock_history();
drop trigger if exists secret_deleting on page_secrets;
create trigger secret_deleting before delete on page_secrets for each row execute function hoard_lock_history();
drop trigger if exists value_deleting on page_true_values;
create trigger value_deleting before delete on page_true_values for each row execute function hoard_lock_history();

-- A leave in two steps (docs/design/m4-audiences.md, section 2, D-261223-44). A Player who leaves, is removed or
-- stops being a Player comes out of every reader list in the campaign, its pages', secrets' and true values' alike,
-- and their deleted secrets' stamps go, an emptied list falling back to the DMs. A list is never put back. One query
-- for all of them took 11 seconds at 50,000 secrets, past the pool's 30 at a load, and later milestones add lists,
-- so a leave takes out at most 2,000 rows in its own transaction and leaves the rest to batches of 2,000 after its
-- commit, each in a transaction of its own. No policy lets a stale name read, since `chosen` asks for the viewer's
-- role `player` now, and every reader of a list goes through the current Players, so a name left over changes
-- nothing anybody reads. The one case it would change, the account becoming a Player there again, waits for the
-- cleanup (hoard_wait_for_cleanup()). A row here is an open cleanup. It has no key to the account, whose deletion it
-- outlives, and the app's role takes no grant on it, so only these definers read or write it.
create table if not exists reader_cleanups (
  campaign_id uuid not null references campaigns on delete cascade,
  account_id uuid not null,
  since timestamptz not null default now(),
  primary key (campaign_id, account_id)
);
alter table reader_cleanups enable row level security;

-- One call of a cleanup: under the campaign's lock, at most 2,000 rows taken out, a page's list, a secret's or a
-- true value's, or a deleted secret's stamp each one row. Each statement finds its rows first and names them by their
-- keys, which no write changes, so under read committed a row another writer changed while the statement waited on it
-- is still updated, from the version that writer left. The lock and the read of the open row are two statements:
-- under read committed a read inside the statement that waited would still see the state from before the wait
-- (rule 9). The cleanup's row goes only when a last look, a statement of its own after the others, finds no list
-- and no stamp naming the account in the campaign, so no count decides that a cleanup is done. It runs in every
-- call that took fewer than 2,000 rows, and a row it finds leaves the cleanup open. The answer is the rows taken out and
-- whether the cleanup is still open, so the queue calls again for a short call that left rows. A call whose row is
-- gone does nothing, so two runners of one cleanup, or one that runs after the account rejoined and was shared a
-- page, take no new name away. It refuses an account that is a Player there again, which only a write past
-- hoard_wait_for_cleanup() can make, and leaves the row for someone to look at, since taking a current Player out of
-- a list would take away what a DM shared with them. It writes no history and no updated_at. Each stamp counts 64
-- bytes of its page (hoard_page_bytes()), so each page's count falls by its deleted stamps, and the page_bytes
-- trigger moves its budget's total with it (M4C4-ASTRA-05). It runs as the owner, since the app's role may not
-- rewrite a list it did not write, and raises in a preview and for a missing argument, never answering the cleanup
-- closed, which would read as done. The app's role calls it after a leave's commit and in the hourly sweep, and
-- hoard_forget_reader() makes the first call inside the leave. A database whose function answered a count alone
-- needs it dropped first, since `create or replace` cannot change a function's result.
do $$
begin
  if exists (select 1 from pg_proc where oid = to_regprocedure('public.hoard_clean_readers(uuid, uuid)') and prorettype = 'integer'::regtype) then
    drop function public.hoard_clean_readers(uuid, uuid);
  end if;
end $$;
create or replace function hoard_clean_readers(c uuid, a uuid, out taken int, out left_open boolean) language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  budget int := 2000;
  n int;
begin
  if c is null or a is null or not public.hoard_no_preview() then
    raise exception 'hoard_clean_readers() needs a campaign and an account, outside a preview' using errcode = 'insufficient_privilege';
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  taken := 0;
  left_open := false;
  if not exists (select 1 from public.reader_cleanups r where r.campaign_id = c and r.account_id = a) then
    return;
  end if;
  if exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = a and m.role = 'player') then
    raise exception 'the account is a Player in the campaign again, so its reader cleanup was left open'
      using errcode = 'check_violation', constraint = 'reader_cleanups_player';
  end if;
  -- Lets hoard_check_readers() pass each list below with no query, until the stamps' delete.
  perform set_config('hoard.forgetting', a::text, true);
  update public.pages p
     set readers = array_remove(p.readers, a),
         audience = case when p.audience = 'chosen' and cardinality(array_remove(p.readers, a)) = 0 then 'dms' else p.audience end
   where p.campaign_id = c
     and p.id = any(array(select q.id from public.pages q where q.campaign_id = c and a = any(q.readers) limit budget));
  get diagnostics n = row_count;
  budget := budget - n;
  -- `cardinality(readers) > 0` lets each search read its table's index of lists with readers.
  if budget > 0 then
    update public.page_secrets s
       set readers = array_remove(s.readers, a),
           audience = case when s.audience = 'chosen' and cardinality(array_remove(s.readers, a)) = 0 then 'dms' else s.audience end
      from (select q.page_id, q.id from public.page_secrets q
             where q.campaign_id = c and cardinality(q.readers) > 0 and a = any(q.readers) limit budget) k
     where s.page_id = k.page_id and s.id = k.id;
    get diagnostics n = row_count;
    budget := budget - n;
  end if;
  if budget > 0 then
    update public.page_true_values v
       set readers = array_remove(v.readers, a),
           audience = case when v.audience = 'chosen' and cardinality(array_remove(v.readers, a)) = 0 then 'dms' else v.audience end
      from (select q.page_id, q.id from public.page_true_values q
             where q.campaign_id = c and cardinality(q.readers) > 0 and a = any(q.readers) limit budget) k
     where v.page_id = k.page_id and v.id = k.id;
    get diagnostics n = row_count;
    budget := budget - n;
  end if;
  perform set_config('hoard.forgetting', '', true);
  -- Each page by its key alone: a stamp's foreign key already holds its page in the campaign. Postgres counts the
  -- deleted stamps as one row, so with the campaign named here too and its pages not yet in the statistics, it read
  -- every page once for each stamp, 2.4 of a 5-second leave at 5,000 pages (LEAVE-AT-CAPS).
  if budget > 0 then
    with gone as (
      delete from public.secret_stamps t
       where t.reader = a
         and t.page_id = any(array(select q.page_id from public.secret_stamps q where q.campaign_id = c and q.reader = a limit budget))
      returning t.page_id
    ), counted as (
      select g.page_id, count(*)::int as n from gone g group by g.page_id
    ), moved as (
      update public.pages p set text_bytes = p.text_bytes - 64 * k.n from counted k where p.id = k.page_id returning k.n
    )
    select coalesce(sum(m.n), 0)::int into n from moved m;
    budget := budget - n;
  end if;
  taken := 2000 - budget;
  if budget = 0 then
    left_open := true;
    return;
  end if;
  left_open := exists (select 1 from public.pages q where q.campaign_id = c and a = any(q.readers))
            or exists (select 1 from public.page_secrets q where q.campaign_id = c and cardinality(q.readers) > 0 and a = any(q.readers))
            or exists (select 1 from public.page_true_values q where q.campaign_id = c and cardinality(q.readers) > 0 and a = any(q.readers))
            or exists (select 1 from public.secret_stamps q where q.campaign_id = c and q.reader = a);
  if not left_open then
    delete from public.reader_cleanups r where r.campaign_id = c and r.account_id = a;
  end if;
end $$;

-- The open cleanups, oldest first, for the sweep at the start and every hour, which finishes what a crash or a failed
-- batch left. It answers nothing in a preview.
create or replace function hoard_open_reader_cleanups() returns table (campaign_id uuid, account_id uuid, since timestamptz)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select r.campaign_id, r.account_id, r.since from public.reader_cleanups r
         where public.hoard_no_preview() order by r.since, r.campaign_id, r.account_id $$;

-- Opens a cleanup when a Player leaves, is removed or stops being a Player, and makes its first call in the same
-- transaction, which in nearly every campaign takes every row and deletes the cleanup's row again, so there is one
-- path and every call depends on its open row (rule 1). An account's deletion holds the lock of every campaign it is
-- in at once, so there it only opens the rows and the batches do the rest after the commit (rule 5): deleteAccount()
-- marks the account (users.deleting), which no commit keeps while the row stands, and finish-restore's deletions
-- leave no users row. It acts only while the campaign exists, as
-- hoard_keep_a_dm() and hoard_record_departure() do, so a campaign's deletion never depends on the order of its
-- cascades (OPUS-9). It runs as the owner, so it refuses any table but campaign_members, and the app's role may not
-- execute it.
create or replace function hoard_forget_reader() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.campaign_members'::regclass then
    raise exception 'hoard_forget_reader() runs only as the trigger on campaign_members' using errcode = 'insufficient_privilege';
  end if;
  if old.role is distinct from 'player' or (tg_op = 'UPDATE' and new.role = 'player')
     or not exists (select 1 from public.campaigns where id = old.campaign_id) then
    return null;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(old.campaign_id));
  insert into public.reader_cleanups (campaign_id, account_id) values (old.campaign_id, old.account_id)
    on conflict (campaign_id, account_id) do nothing;
  if exists (select 1 from public.users where id = old.account_id and not deleting) then
    perform public.hoard_clean_readers(old.campaign_id, old.account_id);
  end if;
  return null;
end $$;
drop trigger if exists campaign_member_forgotten on campaign_members;
create trigger campaign_member_forgotten after delete or update of role on campaign_members
  for each row execute function hoard_forget_reader();

-- Nobody becomes a Player in a campaign while their cleanup there is open (rule 3), since a list the cleanup has not
-- reached yet would let them read what it still names them in. It refuses an insert, a rejoin, an invite, a sign-up's
-- join or finish-restore's, and a change of role to `player`, a demotion or a hand-over, with check_violation and
-- this trigger's name, which each route answers as `429 busy`. It takes the campaign's lock before it reads, in a
-- statement of its own: a rejoin that started before the removal committed, waiting on the unique key, would
-- otherwise read from before the cleanup's row. It runs as the owner, so it refuses any table but campaign_members,
-- and the app's role may not execute it.
create or replace function hoard_wait_for_cleanup() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.campaign_members'::regclass then
    raise exception 'hoard_wait_for_cleanup() runs only as the trigger on campaign_members' using errcode = 'insufficient_privilege';
  end if;
  if new.role is distinct from 'player' or (tg_op = 'UPDATE' and old.role = 'player') then
    return new;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(new.campaign_id));
  if exists (select 1 from public.reader_cleanups r where r.campaign_id = new.campaign_id and r.account_id = new.account_id) then
    raise exception 'the account''s reader cleanup in this campaign is still open'
      using errcode = 'check_violation', constraint = 'campaign_member_waits';
  end if;
  return new;
end $$;
drop trigger if exists campaign_member_waits on campaign_members;
create trigger campaign_member_waits before insert or update of role on campaign_members
  for each row execute function hoard_wait_for_cleanup();

-- A page's readers were current Players of its campaign when the write added them, each listed once (D-261207-2),
-- and so are a secret's and a true value's, so no write puts a Viewer, a DM, a stranger or another campaign's member
-- in a list, where a later role change would let them read. It checks every ID a write adds, and every ID on an
-- insert or a move to another campaign, so a copy can carry no name of somebody who left. An ID the row already
-- listed was a Player when it was added and leaves through hoard_clean_readers() once it stops being one, perhaps
-- in a later batch (D-261223-44), so the cleanup's removals, which can run while other names of the same list are
-- already gone, are never refused. It checks the added IDs under the campaign's lock in shared mode, which every
-- membership change holds exclusively, so a removal or a demotion cannot commit between the check and the
-- write's commit and miss an ID it never saw. The lock is only tried, never waited for, so it cannot be taken
-- after the page's row against section 6's order: the audience route holds it already, and a write that meets
-- another change in the campaign holding it (a membership change, but also an invite, an archive, the
-- campaign's deletion or 4c's rewrite take the same lock) is refused as lock_not_available, to retry. A list it refuses is check_violation
-- with the trigger's name as its constraint, as campaign_keeps_a_dm's is, so pages_readers_players for a page's.
-- It runs as the owner, so it refuses any table but its three, and the app's role may not execute it.
create or replace function hoard_check_readers() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  kept uuid[] := '{}';
  added uuid[];
  forgetting text;
begin
  if tg_relid is distinct from 'public.pages'::regclass and tg_relid is distinct from 'public.page_secrets'::regclass
     and tg_relid is distinct from 'public.page_true_values'::regclass then
    raise exception 'hoard_check_readers() runs only as the trigger on pages, page_secrets and page_true_values'
      using errcode = 'insufficient_privilege';
  end if;
  -- A list that is the stored one less the ID hoard_clean_readers() is taking out, in the same campaign, adds no one
  -- and, since the stored list passed this check, holds each ID once still, so it passes with no query. Each call of a
  -- cleanup rewrites up to 2,000 lists, and the queries below cost over half of a leave's time when one transaction
  -- rewrote them all (LEAVE-AT-CAPS). The setting only names which ID to try: a session that sets it
  -- itself can pass this way only a removal, which the full check passes too, and one that is no ID takes the full
  -- check rather than an error, the cast waiting in its own `if` for the test.
  forgetting := current_setting('hoard.forgetting', true);
  if tg_op = 'UPDATE' and new.campaign_id = old.campaign_id and pg_input_is_valid(forgetting, 'uuid') then
    if new.readers = array_remove(old.readers, forgetting::uuid) then
      return new;
    end if;
  end if;
  if tg_op = 'UPDATE' and new.campaign_id is not distinct from old.campaign_id then
    kept := old.readers;
  end if;
  -- count(distinct) skips a null ID, so a null is refused here with the duplicates. Past that check the added IDs
  -- are distinct and not null, so they are all Players exactly when as many member rows match them, which one
  -- index scan finds.
  added := array(select unnest(new.readers) except select unnest(kept));
  if cardinality(added) > 0 then
    if not pg_try_advisory_xact_lock_shared(public.hoard_campaign_lock(new.campaign_id)) then
      raise exception 'another change in the campaign holds its lock, so the reader list was not checked'
        using errcode = 'lock_not_available';
    end if;
  end if;
  if cardinality(new.readers) <> (select count(distinct r) from unnest(new.readers) r)
     or cardinality(added) <> (select count(*) from public.campaign_members m
                                where m.campaign_id = new.campaign_id and m.role = 'player' and m.account_id = any(added)) then
    raise exception 'a reader list holds only current Players of its campaign, each once'
      using errcode = 'check_violation', constraint = tg_table_name || '_readers_players';
  end if;
  return new;
end $$;
drop trigger if exists pages_readers_players on pages;
create trigger pages_readers_players before insert or update of readers, campaign_id on pages
  for each row execute function hoard_check_readers();
drop trigger if exists page_secrets_readers_players on page_secrets;
create trigger page_secrets_readers_players before insert or update of readers, campaign_id on page_secrets
  for each row execute function hoard_check_readers();
drop trigger if exists page_true_values_readers_players on page_true_values;
create trigger page_true_values_readers_players before insert or update of readers, campaign_id on page_true_values
  for each row execute function hoard_check_readers();

-- A campaign holds at most 50,000 secrets, those of its pages in the trash included (D-261223-22, LEAVE-AT-CAPS). It
-- was set so that a member's leave, removal or deletion, which rewrote every reader list naming them in one
-- transaction, ended well inside the pool's 30 seconds. A leave now takes 2,000 rows a transaction (D-261223-44), so
-- the cap bounds how long a cleanup stays open instead: its secrets take about 25 of the queue's calls, so a rejoin
-- waits seconds (docs/design/m4-audiences.md, section 7). Two bounds hold it (D-261223-43). This
-- trigger is the database's, against any writer: after each insert into page_secrets it counts each campaign the
-- statement added to, under that campaign's secrets lock held to the transaction's end, and refuses past 50,100, the
-- cap and one page's 100 secrets. A save inserts before it deletes, so a save that swaps secrets at the cap passes
-- here. The route's bound is the cap itself: once its deletions are done, a write that adds more secrets than it
-- deletes asks hoard_secrets_within_cap() under the lock it still holds, and is refused past 50,000. Two adds at once
-- count one after the other, the second seeing the first's rows once it commits, as every transaction reads
-- committed. Only an insert takes the lock, so a deletion never waits for it. Two adds are still refused: any in a
-- campaign past 50,100, which only a database from before the cap can hold, and one that counts another save's
-- deletion not yet committed. The lock comes after the page's row and before images, history_bytes and page_bytes
-- (section 6 of the same note): a save inserts its secrets before it locks an image or deletes a secret, Duplicate
-- before it locks an image, and no path inserts a secret after taking any of those. It counts the secrets with
-- readers and those without through their two partial indexes. Past its bound it raises check_violation under its
-- own constraint name, which insertSecrets() answers as `409 secret_limit`. It runs as the owner, so it counts every
-- secret whatever the policies show, refuses any table but page_secrets, and the app's role may not execute it.
create or replace function hoard_secrets_capped() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  c uuid;
begin
  if tg_relid is distinct from 'public.page_secrets'::regclass then
    raise exception 'hoard_secrets_capped() runs only as the trigger on page_secrets' using errcode = 'insufficient_privilege';
  end if;
  for c in select distinct a.campaign_id from added a order by 1 loop
    perform pg_advisory_xact_lock(('x' || encode(substr(sha256(convert_to('raccoon-hoard secrets ' || c::text, 'UTF8')), 1, 8),
                                                 'hex'))::bit(64)::bigint);
    if (select count(*) from public.page_secrets s where s.campaign_id = c and cardinality(s.readers) > 0)
       + (select count(*) from public.page_secrets s where s.campaign_id = c and cardinality(s.readers) = 0) > 50100 then
      raise exception 'a campaign holds at most 50000 secrets, and no write takes it past 50100'
        using errcode = 'check_violation', constraint = 'page_secrets_per_campaign';
    end if;
  end loop;
  return null;
end $$;
drop trigger if exists secrets_capped on page_secrets;
create trigger secrets_capped after insert on page_secrets referencing new table as added
  for each statement execute function hoard_secrets_capped();
-- The route's bound (above): whether the scope's campaign holds at most 50,000 secrets, asked by a write that added
-- more than it deleted, once its deletions are done, under the secrets lock its insert's trigger took. It is stable,
-- so it reads in the snapshot of the statement that calls it, which began after that lock was granted and so sees
-- every write that held the lock before. It answers for the scope's campaign alone, and only to whoever may add a
-- secret there, today a DM outside a preview, as the policy secrets_make asks, so whoever widens that policy moves
-- this with it. Anyone else, a scope with no campaign and anything unclear read false, never null, so the route
-- refuses on anything but a clear yes, and a Player or a nonmember learns nothing of secrets they cannot read
-- (CSL-SOL-08). It runs as the owner, so it counts every secret whatever the policies show, and tells the app's role
-- nothing but the one answer.
create or replace function hoard_secrets_within_cap() returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select coalesce(public.hoard_campaign_id() is not null
                        and public.hoard_role(public.hoard_campaign_id()) = 'dm'
                        and public.hoard_no_preview()
                        and (select count(*) from public.page_secrets s where s.campaign_id = public.hoard_campaign_id() and cardinality(s.readers) > 0)
                          + (select count(*) from public.page_secrets s where s.campaign_id = public.hoard_campaign_id() and cardinality(s.readers) = 0)
                            <= 50000, false) $$;

-- Secrets' and true values' row-level security (docs/design/m4-audiences.md, section 2 and Appendix B). A secret or
-- a true value reads under its page's R and then its own audience, read as R reads a page's, so neither reaches past
-- its page's readers, and a DM's preview reads it as the Player or the party it names. It is written under its page's
-- W on a page with no owner, so only a DM writes one, and no Player writes one of a page shared with them.
alter table page_secrets enable row level security;
drop policy if exists secrets_read on page_secrets;
create policy secrets_read on page_secrets for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_secrets.campaign_id and p.id = page_secrets.page_id)
  and ((select hoard_viewer_role()) = 'dm'
    or (audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer'))
    or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(readers))));
drop policy if exists secrets_make on page_secrets;
create policy secrets_make on page_secrets for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_secrets.campaign_id and p.id = page_secrets.page_id
                and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));
drop policy if exists secrets_change on page_secrets;
create policy secrets_change on page_secrets for update
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = page_secrets.campaign_id and p.id = page_secrets.page_id
                       and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))))
  with check ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
              and exists (select 1 from pages p where p.campaign_id = page_secrets.campaign_id and p.id = page_secrets.page_id
                              and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                              and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                                or p.owner_id = (select hoard_account_id()))));
drop policy if exists secrets_delete on page_secrets;
create policy secrets_delete on page_secrets for delete
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = page_secrets.campaign_id and p.id = page_secrets.page_id
                       and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))));

-- A page's deleted secrets are read and written under the page's W alone, as secrets_make writes, so no Player who
-- reads the page learns how many secrets went or when (docs/design/m5-coediting.md, section 2, D-261222-18). No policy
-- deletes a row: the page's purge cascades.
alter table page_deleted_secrets enable row level security;
drop policy if exists deleted_read on page_deleted_secrets;
create policy deleted_read on page_deleted_secrets for select using (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_deleted_secrets.campaign_id and p.id = page_deleted_secrets.page_id
                and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));
drop policy if exists deleted_make on page_deleted_secrets;
create policy deleted_make on page_deleted_secrets for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_deleted_secrets.campaign_id and p.id = page_deleted_secrets.page_id
                and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));

alter table page_true_values enable row level security;
drop policy if exists true_values_read on page_true_values;
create policy true_values_read on page_true_values for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_true_values.campaign_id and p.id = page_true_values.page_id)
  and ((select hoard_viewer_role()) = 'dm'
    or (audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer'))
    or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(readers))));
drop policy if exists true_values_make on page_true_values;
create policy true_values_make on page_true_values for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_true_values.campaign_id and p.id = page_true_values.page_id
                and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));
drop policy if exists true_values_change on page_true_values;
create policy true_values_change on page_true_values for update
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = page_true_values.campaign_id and p.id = page_true_values.page_id
                       and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))))
  with check ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
              and exists (select 1 from pages p where p.campaign_id = page_true_values.campaign_id and p.id = page_true_values.page_id
                              and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                              and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                                or p.owner_id = (select hoard_account_id()))));
drop policy if exists true_values_delete on page_true_values;
create policy true_values_delete on page_true_values for delete
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = page_true_values.campaign_id and p.id = page_true_values.page_id
                       and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))));

-- An order change reads only to a viewer who reads both its secrets, each under the secrets' read policy, so a swap
-- moves a reader's page time only when they read both (M4-SEC-12). It is written as the secrets are.
alter table secret_order_changes enable row level security;
drop policy if exists order_changes_read on secret_order_changes;
create policy order_changes_read on secret_order_changes for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from page_secrets s where s.page_id = secret_order_changes.page_id and s.id = secret_order_changes.first_id)
  and exists (select 1 from page_secrets s where s.page_id = secret_order_changes.page_id and s.id = secret_order_changes.second_id));
drop policy if exists order_changes_make on secret_order_changes;
create policy order_changes_make on secret_order_changes for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = secret_order_changes.campaign_id and p.id = secret_order_changes.page_id
                and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));
drop policy if exists order_changes_change on secret_order_changes;
create policy order_changes_change on secret_order_changes for update
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = secret_order_changes.campaign_id and p.id = secret_order_changes.page_id
                       and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))))
  with check ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
              and exists (select 1 from pages p where p.campaign_id = secret_order_changes.campaign_id and p.id = secret_order_changes.page_id
                              and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                              and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                                or p.owner_id = (select hoard_account_id()))));
drop policy if exists order_changes_delete on secret_order_changes;
create policy order_changes_delete on secret_order_changes for delete
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = secret_order_changes.campaign_id and p.id = secret_order_changes.page_id
                       and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))));

-- A deleted secret's stamp reads under its page's R to the readers it was kept for, as a preview reads it as the
-- viewer it names: a Player's to that Player alone, and every stamp to a DM, who read every deleted secret and whose
-- own row is never older than a Player's, so hoard_page_bytes() counts them all for a DM writer (M4C2-SEC-05). It is
-- written as a secret is.
alter table secret_stamps enable row level security;
drop policy if exists stamps_read on secret_stamps;
create policy stamps_read on secret_stamps for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = secret_stamps.campaign_id and p.id = secret_stamps.page_id)
  and ((select hoard_viewer_role()) = 'dm'
    or (reader is not null and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = reader)));
drop policy if exists stamps_make on secret_stamps;
create policy stamps_make on secret_stamps for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = secret_stamps.campaign_id and p.id = secret_stamps.page_id
                and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));
drop policy if exists stamps_change on secret_stamps;
create policy stamps_change on secret_stamps for update
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = secret_stamps.campaign_id and p.id = secret_stamps.page_id
                       and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))))
  with check ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
              and exists (select 1 from pages p where p.campaign_id = secret_stamps.campaign_id and p.id = secret_stamps.page_id
                              and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                              and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                                or p.owner_id = (select hoard_account_id()))));
drop policy if exists stamps_delete on secret_stamps;
create policy stamps_delete on secret_stamps for delete
  using ((select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
         and exists (select 1 from pages p where p.campaign_id = secret_stamps.campaign_id and p.id = secret_stamps.page_id
                       and p.owner_id is null and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                         or p.owner_id = (select hoard_account_id()))));

-- Images' row-level security (docs/design/m4b-images.md, section 2 and Appendix B). An image serves to a writer
-- of its budget, as O reads them, and to a member who reads a page that uses it (I, D-261208-109). A use follows
-- its page: R to read it, W to write it, and only an image of the page's own budget (D-261208-110). Only the
-- triggers below change an image's counts and budgets, and only the sweep, the purge and the cascades of a
-- campaign's or an account's deletion delete one.

alter table assets enable row level security;
-- I. The use is read under asset_uses' own policy, its page's R, so a use on a page the viewer cannot read, in
-- the trash for a reader, of a departed owner or hidden again, counts for nothing. Every clause reads the viewer
-- functions or the preview as R does, so Preview as reads images as the previewed Player or the party.
drop policy if exists assets_read on assets;
create policy assets_read on assets for select using (
  campaign_id = (select hoard_campaign_id())
  and ((owner_id is null and (select hoard_viewer_role()) = 'dm')
    or (owner_id = (select hoard_account_id()) and (select hoard_preview()) = ''
        and (select hoard_role(hoard_campaign_id())) is not null)
    or exists (select 1 from asset_uses u where u.campaign_id = assets.campaign_id and u.asset_id = assets.id)));
-- A writer of its budget, as themselves: a DM for the DMs', or the actor for their own while they own an only-me
-- page here, so a Player and a promoted DM add to their own pages and a Viewer to none.
drop policy if exists assets_make on assets;
create policy assets_make on assets for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and created_by = (select hoard_account_id())
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
    or (owner_id = (select hoard_account_id()) and (select hoard_owns_only_me()))));

-- Whether an image is of a page's own budget, for uses_make, which cannot read assets under I: I reads asset_uses,
-- and Postgres refuses that as infinite recursion. The app's role may call it directly, so it answers true only to a
-- writer of that budget in the scope's open campaign with no preview, and false for everything else.
create or replace function hoard_image_in_budget(image uuid, page_owner uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select coalesce(public.hoard_can_write() and public.hoard_no_preview()
           and ((page_owner is null and public.hoard_role(public.hoard_campaign_id()) = 'dm')
             or page_owner = public.hoard_account_id())
           and exists (select 1 from public.assets a where a.id = image and a.campaign_id = public.hoard_campaign_id()
                         and a.owner_id is not distinct from page_owner), false) $$;

alter table asset_uses enable row level security;
-- A use inside a secret also reads under that secret's own policy, as a link inside one does, and a true cover under
-- the real name's, so an image only a secret or a hidden real name uses serves to their readers alone
-- (docs/design/m4b-images.md, section 11, and docs/design/m4b-covers.md, section 11). A DM with no preview reads a
-- true cover with no real name beside it as well, since they read every real name and every image of the DMs'
-- budget, so such a cover still reads, deletes and counts alike for every DM, while a Player and a preview read it
-- only through the real name.
drop policy if exists uses_read on asset_uses;
create policy uses_read on asset_uses for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = asset_uses.campaign_id and p.id = asset_uses.page_id)
  and (source_secret is null or exists (select 1 from page_secrets s
                                         where s.page_id = asset_uses.page_id and s.id = asset_uses.source_secret))
  and (part <> 'true_cover' or (select hoard_viewer_role()) = 'dm'
       or exists (select 1 from page_true_values v where v.page_id = asset_uses.page_id and v.part = 'title')));
-- Its page's W, and an image of the page's own budget (D-261208-110). A true cover goes only on a page with no
-- owner, the only page that holds a real name, as a secret and a true value do.
drop policy if exists uses_make on asset_uses;
create policy uses_make on asset_uses for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = asset_uses.campaign_id and p.id = asset_uses.page_id
                and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))
                and (asset_uses.part <> 'true_cover' or p.owner_id is null)
                and hoard_image_in_budget(asset_uses.asset_id, p.owner_id)));
drop policy if exists uses_delete on asset_uses;
create policy uses_delete on asset_uses for delete using (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = asset_uses.campaign_id and p.id = asset_uses.page_id
                and p.campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
                and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or p.owner_id = (select hoard_account_id()))));

-- Each budget is read only by its writers, as page_bytes is, so no refusal depends on images its asker cannot read.
alter table image_bytes enable row level security;
drop policy if exists image_bytes_read on image_bytes;
create policy image_bytes_read on image_bytes for select using (
  campaign_id = (select hoard_campaign_id())
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
    or (owner_id = (select hoard_account_id()) and (select hoard_role(hoard_campaign_id())) is not null)));

-- No policy and no grant: only the delete triggers write it and the purge definers read it.
alter table image_files_gone enable row level security;

-- Moves an image's counted bytes into its budget's row, in the writer's transaction, except in the cascade of an
-- account's or a campaign's deletion, which deletes that row. It runs as the owner on the row it is given, so it
-- refuses any table but assets before it reads that row, and the app's role may not execute it.
create or replace function hoard_image_bytes_moved() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  a public.assets;
  delta bigint;
begin
  if tg_relid is distinct from 'public.assets'::regclass then
    raise exception 'hoard_image_bytes_moved() runs only as the trigger on assets' using errcode = 'insufficient_privilege';
  end if;
  if tg_op = 'DELETE' then
    a := old;
    delta := -old.bytes;
  else
    a := new;
    delta := new.bytes;
  end if;
  if exists (select 1 from public.campaigns where id = a.campaign_id)
     and (a.owner_id is null or exists (select 1 from public.users where id = a.owner_id)) then
    insert into public.image_bytes as b (campaign_id, owner_id, bytes) values (a.campaign_id, a.owner_id, delta)
      on conflict (campaign_id, owner_id) do update set bytes = b.bytes + excluded.bytes;
  end if;
  return null;
end $$;
drop trigger if exists assets_bytes_moved on assets;
create trigger assets_bytes_moved after insert or delete on assets
  for each row execute function hoard_image_bytes_moved();

-- Queues a deleted image's files for the mover (section 5.10), in the deleting transaction, so only a deletion that
-- committed is ever moved. In a campaign's deletion the campaign's own trigger queues its folder instead.
create or replace function hoard_image_gone() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.assets'::regclass then
    raise exception 'hoard_image_gone() runs only as the trigger on assets' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from public.campaigns where id = old.campaign_id) then
    insert into public.image_files_gone (campaign_id, id, pipeline, phone) values (old.campaign_id, old.id, old.pipeline, old.phone)
      on conflict (campaign_id, id) do nothing;
  end if;
  return null;
end $$;
drop trigger if exists assets_gone on assets;
create trigger assets_gone after delete on assets for each row execute function hoard_image_gone();

-- A deleted campaign's files go as one folder, so its images' own rows in the queue give way to one row for it.
create or replace function hoard_campaign_images_gone() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.campaigns'::regclass then
    raise exception 'hoard_campaign_images_gone() runs only as the trigger on campaigns' using errcode = 'insufficient_privilege';
  end if;
  delete from public.image_files_gone where campaign_id = old.id;
  insert into public.image_files_gone (campaign_id) values (old.id) on conflict (campaign_id, id) do nothing;
  return null;
end $$;
drop trigger if exists campaign_images_gone on campaigns;
create trigger campaign_images_gone after delete on campaigns for each row execute function hoard_campaign_images_gone();

-- Counts an image's uses under its row's lock, and marks when it last lost one (section 6, rule 2). A use whose
-- image a cascade already deleted updates nothing.
create or replace function hoard_image_use_counted() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.asset_uses'::regclass then
    raise exception 'hoard_image_use_counted() runs only as the trigger on asset_uses' using errcode = 'insufficient_privilege';
  end if;
  if tg_op = 'INSERT' then
    update public.assets set uses = uses + 1, unused_since = null where id = new.asset_id;
  else
    update public.assets set uses = uses - 1, unused_since = case when uses = 1 then now() else unused_since end
     where id = old.asset_id;
  end if;
  return null;
end $$;
drop trigger if exists asset_use_counted on asset_uses;
create trigger asset_use_counted after insert or delete on asset_uses
  for each row execute function hoard_image_use_counted();

-- Before a page's delete, its images' rows in ID order, so Delete now, the purge and every cascade take them in the
-- order a save does (section 6, rule 1). Its name sorts after page_deleting, so the history total is locked first
-- (rule 6).
create or replace function hoard_lock_page_images() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.pages'::regclass then
    raise exception 'hoard_lock_page_images() runs only as the trigger on pages' using errcode = 'insufficient_privilege';
  end if;
  perform 1 from public.assets a
   where a.id in (select u.asset_id from public.asset_uses u where u.page_id = old.id)
   order by a.id for no key update;
  return old;
end $$;
drop trigger if exists page_deleting_images on pages;
create trigger page_deleting_images before delete on pages for each row execute function hoard_lock_page_images();

-- For a save and Duplicate: the given images of budgets the caller writes, locked in ID order before any use changes,
-- since the app's role may not lock assets rows itself. It answers how many it locked.
create or replace function hoard_lock_images(images uuid[]) returns int language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  n int;
begin
  if not public.hoard_no_preview() or not public.hoard_can_write() then
    return 0;
  end if;
  perform 1 from public.assets a
   where a.campaign_id = public.hoard_campaign_id() and a.id = any(images)
     and ((a.owner_id is null and public.hoard_role(a.campaign_id) = 'dm') or a.owner_id = public.hoard_account_id())
   order by a.id for no key update;
  get diagnostics n = row_count;
  return n;
end $$;

-- A reused image's 48 hours start again (section 5.2), for a writer of its budget in an open campaign. It takes the
-- campaign's lock in shared mode itself, which a caller that holds it already takes again at once, so it never
-- answers for an image the sweep, which holds the lock exclusively, is deleting, whatever its caller locked
-- (OPUS-2). Its callers take the campaign's lock before any row, as section 6's order has them, since a caller
-- that held a row first and met the lock here would take the two in the wrong order (OPUS-8).
create or replace function hoard_keep_image(image uuid) returns boolean language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not public.hoard_no_preview() or not public.hoard_can_write() then
    return false;
  end if;
  perform pg_advisory_xact_lock_shared(public.hoard_campaign_lock(public.hoard_campaign_id()));
  update public.assets a set unused_since = now()
   where a.id = image and a.campaign_id = public.hoard_campaign_id() and a.uses = 0
     and public.hoard_can_write() and public.hoard_no_preview()
     and ((a.owner_id is null and public.hoard_role(a.campaign_id) = 'dm') or a.owner_id = public.hoard_account_id());
  return found;
end $$;

-- One campaign's sweep (section 5.10), with no scope, under the campaign's lock taken exclusively before any row:
-- at most 1,000 images unused for 48 hours, and the budgets of departed owners left at 0. It answers each image it
-- deleted with what names its files, which its trigger also queued, and its counted bytes for the log line. A null
-- campaign, or a caller in a scope or a preview, touches nothing. The delete reads its conditions again on the row
-- it locks: a row another transaction changed meanwhile is read again against the outer conditions alone, never the
-- subquery's, so a use or a reuse that committed first keeps its image (OPUS-2).
create or replace function hoard_sweep_images(c uuid) returns table (image_id uuid, pipeline int, phone boolean, bytes int)
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if c is null or public.hoard_account_id() is not null or not public.hoard_no_preview() then
    return;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  return query
    delete from public.assets a where a.id in (
      select x.id from public.assets x
       where x.campaign_id = c and x.uses = 0 and x.unused_since < now() - interval '48 hours'
       order by x.id limit 1000)
       and a.campaign_id = c and a.uses = 0 and a.unused_since < now() - interval '48 hours'
    returning a.id, a.pipeline, a.phone, a.bytes;
  delete from public.image_bytes b where b.campaign_id = c and b.owner_id is not null and b.bytes = 0
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = b.owner_id);
end $$;

-- The mover's queue, with no scope: a campaign's folder first, then at most 1,000 files, and the rows it moved,
-- the folder's by a null list.
create or replace function hoard_files_gone(c uuid) returns table (image_id uuid, pipeline int, phone boolean)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select g.id, g.pipeline, g.phone from public.image_files_gone g
         where public.hoard_account_id() is null and g.campaign_id = c
         order by g.id nulls first limit 1000 $$;
create or replace function hoard_files_moved(c uuid, images uuid[]) returns int language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  n int;
begin
  if c is null or public.hoard_account_id() is not null or not public.hoard_no_preview() then
    return 0;
  end if;
  delete from public.image_files_gone g where g.campaign_id = c and (g.id = any(images) or (g.id is null and images is null));
  get diagnostics n = row_count;
  return n;
end $$;

-- No policy and no grant: only its trigger writes it, and the backup, the restore and finish-restore read it as the
-- owner (D-261208-137).
alter table deleted_accounts enable row level security;
-- No policy and no grant: only the restore and finish-restore write it, and prepareDatabase() reads it as the owner.
alter table restore_pending enable row level security;

-- Records each deleted account's ID, from Delete account and the admin command alike, so a restore of an older dump
-- deletes it again. It runs as the owner, so it refuses any table but users, and the app's role may not execute it.
-- It refuses in a preview too, which undoes the deletion with its foreign keys' cascade into the account's campaign
-- rows: users has no policy to refuse it, and the cascade runs past every policy (PWP-ASTRA-01). The restore and the
-- admin command delete with no preview set.
create or replace function hoard_account_gone() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.users'::regclass then
    raise exception 'hoard_account_gone() runs only as the trigger on users' using errcode = 'insufficient_privilege';
  end if;
  if not public.hoard_no_preview() then
    raise exception 'an account is not deleted in a preview' using errcode = 'insufficient_privilege';
  end if;
  insert into public.deleted_accounts (id) values (old.id) on conflict (id) do nothing;
  return null;
end $$;
-- Made once and never dropped again, unlike the campaign tables' triggers: dropping a trigger locks its table
-- whole, and every schema run, the admin command's while the site serves included, would then wait for each open
-- transaction on users and hold every sign-in behind it.
do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'account_gone' and tgrelid = 'public.users'::regclass) then
    create trigger account_gone after delete on users for each row execute function hoard_account_gone();
  end if;
end $$;

-- Refuses at the commit a deletion's mark (users.deleting) unless the transaction deleted the account: no row
-- stands under the mark's ID, and deleted_accounts records that ID, which account_gone writes in the delete's own
-- transaction and the app's role cannot write. So a transaction that set the mark has deleted the account or keeps
-- nothing. Asking only whether the row is still marked would let through a mark taken back before the commit, a row
-- deleted and put back under its ID, and a row whose ID changed, whose event keeps the old ID (CSL-OPUS-12,
-- CSL-SOL-09, CSL-SOL-10), each an account that stays with its name taken off a campaign's history. The app's role
-- may not change an account's ID, so no decoy can take a renamed row's ID and its record (CSL-SOL-12). A transaction
-- that makes its constraints immediate passes the check once the account is deleted, its cascade and its record with
-- it, and a row it puts back under that ID afterwards brings back none of what the deletion took, as two transactions
-- could do anyway (CSL-SOL-13). It reads both tables at the commit, since the trigger is deferred there. It runs as
-- the owner, so it refuses any table but users, and the app's role may not execute it. Made once, as account_gone
-- is: dropping it would lock users whole at every run.
create or replace function hoard_deleting_unkept() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.users'::regclass then
    raise exception 'hoard_deleting_unkept() runs only as the trigger on users' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from public.users u where u.id = new.id)
     or not exists (select 1 from public.deleted_accounts d where d.id = new.id) then
    raise exception 'an account marked for its deletion was not deleted by the commit'
      using errcode = 'integrity_constraint_violation', constraint = 'users_deleting_unkept';
  end if;
  return null;
end $$;
do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'users_deleting_unkept' and tgrelid = 'public.users'::regclass) then
    create constraint trigger users_deleting_unkept after insert or update of deleting on users
      deferrable initially deferred for each row when (new.deleting) execute function hoard_deleting_unkept();
  end if;
end $$;

-- The orphan sweep's two questions, with no scope: which of a folder's image IDs, and which campaign folders,
-- still have rows. Each answers only IDs the caller named.
create or replace function hoard_image_rows(c uuid, ids uuid[]) returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select a.id from public.assets a where public.hoard_account_id() is null and a.campaign_id = c and a.id = any(ids) $$;
create or replace function hoard_campaign_rows(ids uuid[]) returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select x.id from public.campaigns x where public.hoard_account_id() is null and x.id = any(ids) $$;

-- Departures, held seats and the purge (docs/design/m3-pages.md, sections 5.10 and 5.11, Appendix D).

-- Records a departure whenever a member row goes by a leave or a removal, never in the cascade of an account's
-- or a campaign's deletion. An account's deletion takes its memberships one campaign at a time before its own row
-- (deleteAccount()), so it records one for each, which the account's cascade then deletes with it. It renews one
-- already there under a new ID with its freed mark cleared, so a stale
-- row never cuts a later departure's 30 days short (D-261202-40), as hoard_keep_a_dm() tells them apart and takes
-- the campaign's lock before it reads (D-261202-25, OPUS-21). The app's
-- role cannot write the table, so no departure can be planted early. It runs as the owner, so it refuses any table
-- but campaign_members before it reads OLD, and the app's role may not execute it.
create or replace function hoard_record_departure() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.campaign_members'::regclass then
    raise exception 'hoard_record_departure() runs only as the trigger on campaign_members' using errcode = 'insufficient_privilege';
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(old.campaign_id));
  if exists (select 1 from public.campaigns where id = old.campaign_id)
     and exists (select 1 from public.users where id = old.account_id)
     and not exists (select 1 from public.campaign_members where campaign_id = old.campaign_id and account_id = old.account_id) then
    insert into public.page_owner_departures (campaign_id, account_id, id) values (old.campaign_id, old.account_id, gen_random_uuid())
      on conflict (campaign_id, account_id) do update set id = excluded.id, departed_at = now(), freed_at = null;
  end if;
  return null;
end $$;
drop trigger if exists campaign_member_departs on campaign_members;
create trigger campaign_member_departs after delete on campaign_members
  for each row execute function hoard_record_departure();
-- Free this seat now, by a DM, and Leave's box, by the account itself once it is out (D-261202-30). It marks one
-- departure freed, in the same time whatever the account owns, and the next purge deletes the pages (OPUS-31). It
-- refuses missing input and a preview first, checks after the campaign's lock, and goes on only when the check is
-- true, never null (M3-ASTRA-15, SEC-14). A stale or freed ID matches nothing (SEC-15). Returns the freed account
-- for the log, or null.
create or replace function hoard_free_seat(departure uuid) returns uuid language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  c uuid := public.hoard_campaign_id();
  actor uuid := public.hoard_account_id();
  departed uuid;
begin
  if c is null or actor is null or departure is null or not public.hoard_no_preview() then
    return null;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  select d.account_id into departed from public.page_owner_departures d
   where d.campaign_id = c and d.id = departure and d.freed_at is null
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = d.account_id);
  if departed is null or (departed = actor or public.hoard_role(c) = 'dm') is not true then
    return null;
  end if;
  update public.page_owner_departures set freed_at = now() where campaign_id = c and id = departure;
  return departed;
end $$;

-- Members' held seats, to a DM of the scope's campaign alone: each departure not freed, by its own ID, with its
-- account's display name and the day its seat frees, never a page or a count of pages (M3-ASTRA-14, SEC-15).
create or replace function hoard_held_seats() returns table (id uuid, display_name text, until timestamptz)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select d.id, u.display_name, d.departed_at + interval '30 days'
          from public.page_owner_departures d join public.users u on u.id = d.account_id
         where d.campaign_id = public.hoard_campaign_id() and d.freed_at is null
           and (public.hoard_role(public.hoard_campaign_id()) = 'dm') is true
         order by d.departed_at, d.id $$;

-- The hourly cleanup, with no scope: the campaigns with something to purge, in ascending ID order, then each in a
-- transaction of its own, whose lock it takes before any row, so it never holds two campaigns' locks (section 6).
-- Since milestone 4b that includes a campaign with an image no page has used for 48 hours or image files queued for
-- the trash (docs/design/m4b-images.md, section 5.10), and it answers nothing to a caller in a scope, as the image
-- cleanup's definers do, since only the cleanup, with no scope, asks (D-261211-10).
create or replace function hoard_purge_due() returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select due.id from (
          select campaign_id from public.pages where trashed_at < now() - interval '30 days'
          union select campaign_id from public.page_links where detached_at < now() - interval '30 days'
          union select d.campaign_id from public.page_owner_departures d
                 where d.freed_at is not null or d.departed_at < now() - interval '30 days'
                    or exists (select 1 from public.campaign_members m
                                where m.campaign_id = d.campaign_id and m.account_id = d.account_id)
          union select campaign_id from public.assets where unused_since < now() - interval '48 hours'
          union select campaign_id from public.image_files_gone) due(id)
         where public.hoard_account_id() is null
         order by 1 $$;

-- One campaign's purge, under its lock, taken exclusively before any row: pages trashed over 30 days ago, archived
-- campaigns included, the only-me pages of departures freed or over 30 days old, those departures once their pages
-- are gone, departures of members again, and link rows detached over 30 days ago, with their pages' counted bytes
-- set again. Once a departure's row is gone, its owner's images go in the same transaction, with no 48 hours, so a
-- departure's images leave the campaign's bound when its row does (docs/design/m4b-images.md, section 5.9). It
-- never deletes the pages or images of an account that is a member, whatever departure names it, since only-me
-- pages never go for a departure while their owner is a member (D-261202-40). At most 1,000 pages and 5,000 detached
-- link rows a call, and the cleanup calls again while either count is full (M3-ASTRA-12, SEC-13). A null campaign,
-- or a caller in a scope or a preview, touches nothing and takes no lock (D-261211-10).
create or replace function hoard_purge_campaign(c uuid) returns table (pages_deleted bigint, links_deleted bigint)
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  n bigint;
  sources uuid[];
begin
  if c is null or public.hoard_account_id() is not null or not public.hoard_no_preview() then
    return;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  delete from public.page_owner_departures d where d.campaign_id = c
     and exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = d.account_id);
  delete from public.pages where id in (
    select p.id from public.pages p where p.campaign_id = c
       and (p.trashed_at < now() - interval '30 days'
         or (p.audience = 'author' and p.owner_id in (select d.account_id from public.page_owner_departures d
                                                     where d.campaign_id = c
                                                       and (d.freed_at is not null or d.departed_at < now() - interval '30 days'))
             and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = p.owner_id)))
     order by p.id limit 1000);
  get diagnostics n = row_count;
  delete from public.page_owner_departures d where d.campaign_id = c
     and (d.freed_at is not null or d.departed_at < now() - interval '30 days')
     and not exists (select 1 from public.pages p where p.campaign_id = c and p.audience = 'author' and p.owner_id = d.account_id);
  perform 1 from public.assets a where a.campaign_id = c and a.owner_id is not null
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = a.owner_id)
     and not exists (select 1 from public.page_owner_departures d where d.campaign_id = c and d.account_id = a.owner_id)
   order by a.id for no key update;
  delete from public.assets a where a.campaign_id = c and a.owner_id is not null
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = a.owner_id)
     and not exists (select 1 from public.page_owner_departures d where d.campaign_id = c and d.account_id = a.owner_id);
  delete from public.page_bytes b where b.campaign_id = c and b.owner_id is not null and b.bytes = 0
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = b.owner_id);
  delete from public.image_bytes b where b.campaign_id = c and b.owner_id is not null and b.bytes = 0
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = b.owner_id);
  with gone as (delete from public.page_links where (source_page_id, id) in (
                  select l.source_page_id, l.id from public.page_links l
                   where l.campaign_id = c and l.detached_at < now() - interval '30 days'
                   order by l.detached_at, l.source_page_id, l.id limit 5000)
                returning source_page_id)
  select array_agg(distinct source_page_id), count(*) into sources, links_deleted from gone;
  update public.pages set text_bytes = public.hoard_page_bytes(id) where id = any(sources);
  pages_deleted := n;
  return next;
end $$;

-- The campaigns whose pages, counted bytes, history or images name an account, as an only-me page's owner, a page's
-- maker, who moved it to the trash, who changed an audience, or an image's budget or maker (docs/design/m4b-images.md,
-- section 6, rule 6): every campaign whose rows the account's deletion writes,
-- so the deletion locks them all first, in ascending order beside its memberships and departures, and never
-- crosses the purge (M3F-SEC-01) or a change of history there (docs/design/m4-audiences.md, OPUS-34). Row-level
-- security hides a former campaign's pages and history, so this reads them as the owner, answering campaign IDs
-- alone, and only to the account itself in its own scope, as Delete account runs, or to the owner's own login, as
-- the owner's command runs. Each branch carries the guard, so none answers another caller (M4D-ASTRA-15).
create or replace function hoard_named_campaigns(account uuid) returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select p.campaign_id from public.pages p
         where (account = public.hoard_account_id() or session_user = current_user) is true
           and (p.owner_id = account or p.created_by = account or p.trashed_by = account)
        union select b.campaign_id from public.page_bytes b
         where (account = public.hoard_account_id() or session_user = current_user) is true and b.owner_id = account
        union select r.campaign_id from public.reveals r
         where (account = public.hoard_account_id() or session_user = current_user) is true and r.by_id = account
        union select a.campaign_id from public.assets a
         where (account = public.hoard_account_id() or session_user = current_user) is true
           and (a.owner_id = account or a.created_by = account)
        order by 1 $$;

-- An account's deletion, one campaign at a time (deleteAccount(), CSL-SOL-05): what the account's own delete would
-- do in the scope's campaign, done there first, for the scope's account. Its only-me pages go, then the images of
-- its own budget, whose bytes leave the budget's total and whose files are queued as the cascade would do it
-- (CSL-OPUS-9), and it stops being named as a page's maker or trasher, a change's author or an image's maker, in
-- the order the account's cascade takes them. The pool gives each query 30 seconds, and a campaign's history alone
-- can name the account 131,072 times, so each campaign is a query of its own and the account's delete is left with
-- what is its own. It acts only for an account marked for its deletion (users.deleting), with no session and no
-- membership in the campaign, as deleteAccount() leaves it after endSessions() and the membership's delete in the
-- same transaction. A mark commits only in a transaction that deleted the account (hoard_deleting_unkept()), so the
-- transaction that set it deletes the account or keeps nothing this did, and nobody takes their name off history and
-- stays (CSL-SOL-06, CSL-OPUS-12). deleteAccount() is its only caller,
-- which a source test holds (server/accounts/deleteAccount.test.ts). It runs as the owner, since the app's role may
-- not update history or an image, and refuses a preview and a missing scope. The deletion holds the campaign's lock
-- already.
create or replace function hoard_forget_account() returns void language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  a uuid := public.hoard_account_id();
  c uuid := public.hoard_campaign_id();
begin
  if a is null or c is null or not public.hoard_no_preview()
     or not exists (select 1 from public.users where id = a and deleting)
     or exists (select 1 from public.auth_sessions where user_id = a)
     or exists (select 1 from public.campaign_members where campaign_id = c and account_id = a) then
    raise exception 'hoard_forget_account() runs only in the account''s deletion' using errcode = 'insufficient_privilege';
  end if;
  delete from public.pages where campaign_id = c and owner_id = a;
  delete from public.assets where campaign_id = c and owner_id = a;
  update public.pages set created_by = null where campaign_id = c and created_by = a;
  update public.pages set trashed_by = null where campaign_id = c and trashed_by = a;
  update public.reveals set by_id = null where campaign_id = c and by_id = a;
  update public.assets set created_by = null where campaign_id = c and created_by = a;
end $$;

-- The run that sets milestone 4c's labels on the links stored before them, once, keyed on a mark of its own
-- (docs/design/m4-audiences.md, section 5.11 and Appendix K, D-261206-46, D-261206-48, M4-SEC-16), not on adding
-- `label`, which milestone 4c's first commit added. A run interrupted rolls back with the rest of the file, so the
-- mark and what it marks go in together.
alter table server_facts add column if not exists labels_set boolean not null default false;

-- Every label is set from the stored text of the body the row's own source names, the public body's for a row of
-- no secret and that secret's body for one of a secret (M4C1-OPUS-9, M4C1-OPUS-12), or the field's stored entry for
-- a pages field's row, and only within a label's 1 to 200 code points, so one stray body never stops a start
-- (M4C1-OPUS-2). A detached row gets none: its target may have been hidden and renamed since its mention went, and
-- a label would put that name in front of every reader of the page the mention comes back to. So every detached
-- row's label is null, round 1's titles on development databases included (M4C1-OPUS-1, M4C1-OPUS-11), and a save
-- meets such a mention as a handle the page does not hold. Each mention handle a stored body holds with no row of
-- its page gets a dead row, its target null, its label the stored text and its sentence the mention's own words,
-- trimmed as JavaScript's trim() trims and counted in UTF-16 units, so its page saves after the run (OPUS-35). A
-- handle the public body holds is the public body's, one held by secrets alone the first of them in document order,
-- as a save decides (server/pages/links.ts). A dead row's sentence is its mention's words, up to 200 code points,
-- which can pass a row's 256 bytes until its page's next save, as a sentence stored before that bound can (the As
-- built of milestone 4c's commit 4's review fixes). Then every page's counted bytes are set again
-- by hoard_page_bytes(), which moves each page_bytes row, and a total past its budget is recorded as it is, since
-- a budget refuses only a write that grows it, so a full budget refuses the campaign's next growing write and
-- nothing before it (M4-SEC-16).
do $$
declare
  -- The characters JavaScript's String.prototype.trim() takes off: its white space and line terminators.
  spaces constant text := E' \t\n\u000b\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
begin
  if (select labels_set from server_facts) then
    return;
  end if;
  create temporary table hoard_stored_mentions on commit drop as
    select p.campaign_id, p.id as page_id, null::uuid as secret, -1 as at, -1 as place, m.n,
           (m.node #>> '{attrs,link}')::uuid as handle, m.node #>> '{attrs,text}' as text
      from pages p, jsonb_path_query(p.body, 'strict $.** ? (@.type == "pageMention")') with ordinality as m (node, n)
     where m.node #>> '{attrs,link}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    union all
    select s.campaign_id, s.page_id, s.id, s.at, s.place, m.n,
           (m.node #>> '{attrs,link}')::uuid, m.node #>> '{attrs,text}'
      from page_secrets s, jsonb_path_query(s.body, 'strict $.** ? (@.type == "pageMention")') with ordinality as m (node, n)
     where m.node #>> '{attrs,link}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  update page_links set label = null where label is not null;
  -- An attached row of a body takes the first stored text of its handle in the body its own source names.
  update page_links l set label = f.text
    from (select distinct on (m.page_id, m.secret, m.handle) m.page_id, m.secret, m.handle, m.text
            from hoard_stored_mentions m
           where char_length(m.text) between 1 and 200
           order by m.page_id, m.secret, m.handle, m.n) f
   where l.source_page_id = f.page_id and l.id = f.handle and l.source_secret is not distinct from f.secret
     and l.source_part = 'body' and l.detached_at is null;
  -- An attached row of a pages field takes its entry's stored text, in the field's row or in its true value.
  update page_links l set label = e.entry ->> 'text'
    from page_fields f, jsonb_path_query(f.value, 'lax $[*] ? (@.type() == "object")') as e (entry)
   where f.page_id = l.source_page_id and f.key = l.source_part and l.source_value is null and l.detached_at is null
     and e.entry ->> 'link' = l.id::text and char_length(e.entry ->> 'text') between 1 and 200;
  update page_links l set label = e.entry ->> 'text'
    from page_true_values v, jsonb_path_query(v.value, 'lax $[*] ? (@.type() == "object")') as e (entry)
   where v.page_id = l.source_page_id and v.id = l.source_value and v.part = l.source_part and l.detached_at is null
     and e.entry ->> 'link' = l.id::text and char_length(e.entry ->> 'text') between 1 and 200;
  insert into page_links (source_page_id, id, campaign_id, source_part, source_secret, target_page_id,
                          sentence, sentence_at, sentence_len, label)
    select d.page_id, d.handle, d.campaign_id, 'body', d.secret, null, d.words, 0,
           char_length(d.words) + (select count(*) from regexp_matches(d.words, '[\U00010000-\U0010FFFF]', 'g'))::int, d.text
      from (select distinct on (m.page_id, m.handle) m.campaign_id, m.page_id, m.handle, m.secret, m.text, btrim(m.text, spaces) as words
              from hoard_stored_mentions m
             where char_length(m.text) between 1 and 200
               and not exists (select 1 from page_links l where l.source_page_id = m.page_id and l.id = m.handle)
             order by m.page_id, m.handle, m.secret is not null, m.at, m.place, m.n) d;
  drop table hoard_stored_mentions;
  update pages set text_bytes = hoard_page_bytes(id) where text_bytes is distinct from hoard_page_bytes(id);
  update server_facts set labels_set = true;
end $$;

-- The app's grants, by the role's name. The definer functions are granted the same way.
do $$
declare
  app text := current_setting('hoard.app_role');
  f text;
begin
  execute format('grant usage on schema public to %I', app);
  execute format('grant select on server_facts to %I', app);
  execute format('grant select, insert, update, delete on server_settings, auth_sessions, signup_invites, email_tokens, rate_events, sso_identities, sso_flows, sso_proofs to %I', app);
  -- An account keeps its ID. A deletion's mark is checked at the commit by the ID it was set under
  -- (hoard_deleting_unkept()), and a row renamed in the same transaction would leave that ID free for a decoy to be
  -- inserted and deleted under, which the check would take for the deletion (CSL-SOL-12, CSL-OPUS-14). So the app's
  -- role updates only the columns the server changes, which server/db.itest.ts names. The revoke takes back the right
  -- to every column that runs before this one granted.
  execute format('revoke update on users from %I', app);
  execute format('grant select, insert, delete on users to %I', app);
  execute format('grant update (email, email_confirmed_at, display_name, password_hash, auth_epoch, deleting, ui_scale, easy_font) on users to %I', app);
  execute format('revoke all on campaigns, campaign_members, campaign_invites from %I', app);
  execute format('grant select, delete on campaigns, campaign_members, campaign_invites to %I', app);
  execute format('grant insert (id, name, created_by), update (name, archived_at) on campaigns to %I', app);
  execute format('grant insert (campaign_id, account_id, role), update (role) on campaign_members to %I', app);
  execute format('grant insert (id, campaign_id, created_by, role, token_hash, code_hash, code_expires_at, by_email, max_uses, expires_at), '
                 'update (code_hash, code_expires_at, revoked_at) on campaign_invites to %I', app);
  -- A page's campaign, owner and maker stay as inserted, and a link's source and target for its life, except
  -- that deleting the target sets it to null. A page's audience and readers change only under W, and the checks
  -- keep a DM's page off `author` and a Player's on it (docs/design/m4-audiences.md, section 2). A link row may
  -- move between the body and a secret or a true value of its page, and its label and sentence marks are the
  -- server's (section 5.11). The last two tables are read only.
  execute format('revoke all on pages, page_fields, page_links, page_owner_departures, page_bytes from %I', app);
  execute format('grant select, delete on pages, page_fields, page_links to %I', app);
  execute format('grant insert (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, text_bytes), '
                 'update (type, title, title_keys, audience, readers, body, body_rev, body_save, body_ydoc, ydoc_id, secret_rev, ydoc_structs, ydoc_build_structs, '
                 'text_bytes, updated_at, trashed_at, trashed_by) on pages to %I', app);
  execute format('grant insert (campaign_id, page_id, key, value, match_keys, updated_at), update (value, match_keys, updated_at) on page_fields to %I', app);
  execute format('grant insert (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, '
                 'source_secret, source_value, sentence_marks, label), '
                 'update (sentence, sentence_at, sentence_len, detached_at, source_secret, source_value, sentence_marks, label) on page_links to %I', app);
  execute format('grant select on page_owner_departures, page_bytes to %I', app);
  -- A secret, a true value, an order change and a deleted secret's stamp keep their campaign, page and ID, a true
  -- value its part and a stamp its reader, as inserted (docs/design/m4-audiences.md, Appendix B, and for the stamps
  -- the As built of milestone 4c's commit 4). Every other column is the DMs' to write, under the policies.
  execute format('revoke all on page_secrets, page_true_values, secret_order_changes, secret_stamps from %I', app);
  execute format('grant select, delete, insert on page_secrets, page_true_values, secret_order_changes, secret_stamps to %I', app);
  execute format('grant update (audience, readers, body, anchor, at, place, updated_at, ydoc, ydoc_id, secret_rev, ydoc_structs, ydoc_build_structs) '
                 'on page_secrets to %I', app);
  -- A deleted secret's ID is put in whole by the store that deletes it and kept for its page's life (D-261222-18).
  execute format('revoke all on page_deleted_secrets from %I', app);
  execute format('grant select, insert on page_deleted_secrets to %I', app);
  execute format('grant update (value, keys, audience, readers, updated_at) on page_true_values to %I', app);
  execute format('grant update (changed_at) on secret_order_changes to %I', app);
  execute format('grant update (stamped_at) on secret_stamps to %I', app);
  -- A change of history is inserted whole and never changed, and only its triggers delete one (OPUS-25). Only
  -- those triggers touch history_bytes.
  execute format('revoke all on reveals, history_bytes from %I', app);
  execute format('grant select, insert (campaign_id, page_id, id, item, from_audience, from_readers, to_audience, to_readers, by_id, seq, '
                 'secret_id, field_key, value_id) on reveals to %I', app);
  -- An image is inserted whole and never changed or deleted by the app's role: its counts move by the use trigger
  -- and hoard_keep_image(), and only the sweep, the purge and the cascades delete one. Uses are inserted and
  -- deleted whole, so moving a cover replaces its row (docs/design/m4b-covers.md, section 2). Only the triggers
  -- write the budgets and the queue (docs/design/m4b-images.md, section 2). The record of deleted accounts, the
  -- restore's mark and the open reader cleanups take no grant at all.
  execute format('revoke all on assets, asset_uses, image_bytes, image_files_gone, deleted_accounts, restore_pending, reader_cleanups from %I', app);
  execute format('grant select, insert (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by) '
                 'on assets to %I', app);
  execute format('grant select, insert (campaign_id, page_id, part, source_secret, asset_id, focus_x, focus_y, description), delete '
                 'on asset_uses to %I', app);
  execute format('grant select on image_bytes to %I', app);
  foreach f in array array['hoard_account_id()', 'hoard_campaign_id()', 'hoard_campaign_lock(uuid)', 'hoard_role(uuid)',
                           'hoard_campaign_unclaimed(uuid)', 'hoard_invite_preview(bytea, boolean)', 'hoard_redeem_invite(bytea, boolean, uuid, int)',
                           'hoard_redeem_signup_invite(bytea, int)', 'hoard_invite_live(uuid)', 'hoard_signup_invite_preview(bytea)',
                           'hoard_prune_campaign_invites()', 'hoard_can_write()', 'hoard_page_cap_lock(uuid, uuid)',
                           'hoard_page_bytes(uuid)', 'hoard_free_seat(uuid)', 'hoard_held_seats()', 'hoard_purge_due()',
                           'hoard_purge_campaign(uuid)', 'hoard_named_campaigns(uuid)', 'hoard_forget_account()', 'hoard_preview()', 'hoard_no_preview()', 'hoard_viewer_id()',
                           'hoard_viewer_role()', 'hoard_owns_only_me()', 'hoard_history_trimmed()', 'hoard_image_in_budget(uuid, uuid)',
                           'hoard_lock_images(uuid[])', 'hoard_keep_image(uuid)', 'hoard_sweep_images(uuid)', 'hoard_files_gone(uuid)',
                           'hoard_files_moved(uuid, uuid[])', 'hoard_image_rows(uuid, uuid[])', 'hoard_campaign_rows(uuid[])',
                           'hoard_secrets_within_cap()', 'hoard_clean_readers(uuid, uuid)', 'hoard_open_reader_cleanups()'] loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to %I', f, app);
  end loop;
  -- A trigger fires whatever its writer may execute, so a trigger function takes no grant. With one, the app's
  -- role could attach it to a temporary table of its own and run it as the owner on rows it made up. The
  -- revoke names the role too, since milestone 2's schema granted it hoard_keep_a_dm().
  foreach f in array array['hoard_keep_a_dm()', 'hoard_page_bytes_moved()', 'hoard_record_departure()', 'hoard_forget_reader()',
                           'hoard_trim_history()', 'hoard_history_gone()', 'hoard_lock_history()', 'hoard_check_readers()',
                           'hoard_image_bytes_moved()', 'hoard_image_gone()', 'hoard_campaign_images_gone()',
                           'hoard_image_use_counted()', 'hoard_lock_page_images()', 'hoard_account_gone()',
                           'hoard_secrets_capped()', 'hoard_deleting_unkept()', 'hoard_wait_for_cleanup()'] loop
    execute format('revoke all on function %s from public, %I', f, app);
  end loop;
  revoke all on function hoard_join_campaign(uuid, uuid, int) from public;
end $$;

-- The record of the last whole run (docs/design/m2-campaigns.md, section 2). A start reads it before the run, in
-- server/schemaRun.ts, and skips the run when the record names this file and the app role, and the catalog is as
-- the run left it. So a start or an owner's command of the build that last ran the file locks no table but this one,
-- server_facts and server_settings, and only to read them, while a newer or older file, another app role, a restore
-- and anything changed by hand since run the file again.
create table if not exists schema_last_run (
  one boolean primary key default true check (one),  -- a single row
  file_key text not null,                            -- SHA-256 of the app role's name and this file
  state text not null,                               -- hoard_schema_state() as the run left the catalog
  at timestamptz not null default now()
);

-- What a run of this file sets up, hashed: the objects in public with their columns, keys, checks, indexes, triggers,
-- policies, functions and grants, server_facts, whose flags some migrations above wait on, the count of
-- server_settings rows, since the app's role may delete the row and only a run puts it back, and what the role block
-- above checks of the app's role: its attributes, memberships both ways, the settings stored for it in any database,
-- which that block removes from every database, and the objects it owns, counted as that block counts them. The
-- sign-up mode changes in use, so only the row's count goes in. It reads the catalog's own columns, stored
-- expressions included, rather than pg_get_expr(), which locks the table it describes. Those columns hold this
-- database's OIDs, so a state compares only with the same database's. Its text must not follow the session's
-- settings: the time zone is pinned for server_facts' created_at, and a function's cost goes in as its four stored
-- bytes, since a float's text follows extra_float_digits and a numeric rounds it to six digits.
create or replace function hoard_schema_state(app_role text) returns text language sql stable
  set search_path = pg_catalog, pg_temp
  set timezone = 'UTC'
  as $$
  select encode(sha256(convert_to(array_to_string(array[
    (select format('%L %L', n.nspowner::regrole, n.nspacl) from pg_namespace n where n.nspname = 'public'),
    (select string_agg(format('%L %L %L %L %L %L %L %L %L', c.oid::regclass, c.relkind, c.relam, c.relpersistence, c.relowner::regrole,
                              c.relrowsecurity, c.relforcerowsecurity, c.relacl, c.reloptions), E'\n'
                       order by c.oid::regclass::text collate "C")
       from pg_class c where c.relnamespace = 'public'::regnamespace),
    (select string_agg(format('%L %L %L %L %L %L %L %L %L %L %L', a.attrelid::regclass, a.attname, format_type(a.atttypid, a.atttypmod),
                              a.attnotnull, a.attidentity, a.attgenerated, a.attcollation, a.attcompression, a.attstorage, a.attacl,
                              d.adbin), E'\n'
                       order by a.attrelid::regclass::text collate "C", a.attname collate "C")
       from pg_attribute a join pg_class c on c.oid = a.attrelid
            left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where c.relnamespace = 'public'::regnamespace and a.attnum > 0 and not a.attisdropped),
    (select string_agg(format('%L %L %L %L %L %L %L %L %L %L %L %L %L', k.conrelid::regclass, k.conname, k.contype, k.condeferrable,
                              k.condeferred, k.convalidated, k.conkey, k.confrelid::regclass, k.confkey, k.confupdtype,
                              k.confdeltype, k.confmatchtype, k.conbin), E'\n'
                       order by k.conrelid::regclass::text collate "C", k.conname collate "C")
       from pg_constraint k where k.connamespace = 'public'::regnamespace),
    (select string_agg(format('%L %L %L %L %L %L %L %L %L %L %L %L', i.indexrelid::regclass, i.indrelid::regclass, i.indkey, i.indclass,
                              i.indcollation, i.indoption, i.indisunique, i.indnullsnotdistinct, i.indisvalid, i.indisready,
                              i.indexprs, i.indpred), E'\n'
                       order by i.indexrelid::regclass::text collate "C")
       from pg_index i join pg_class c on c.oid = i.indexrelid where c.relnamespace = 'public'::regnamespace),
    (select string_agg(format('%L %L %L %L %L %L %L %L %L %L %L %L', t.tgrelid::regclass, t.tgname, t.tgfoid::regprocedure, t.tgtype,
                              t.tgenabled, t.tgdeferrable, t.tginitdeferred, t.tgattr, encode(t.tgargs, 'hex'), t.tgqual,
                              t.tgoldtable, t.tgnewtable), E'\n'
                       order by t.tgrelid::regclass::text collate "C", t.tgname collate "C")
       from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal),
    (select string_agg(format('%L %L %L %L %L %L %L', p.polrelid::regclass, p.polname, p.polcmd, p.polpermissive, p.polroles::regrole[],
                              p.polqual, p.polwithcheck), E'\n'
                       order by p.polrelid::regclass::text collate "C", p.polname collate "C")
       from pg_policy p join pg_class c on c.oid = p.polrelid where c.relnamespace = 'public'::regnamespace),
    (select string_agg(format('%L %L %L %L %L %L %L %L %L %L %L %L %L %L %L %L %L', f.oid::regprocedure, f.proowner::regrole, f.prokind,
                              f.prolang, f.prosecdef, f.provolatile, f.proisstrict, f.proleakproof, f.proparallel, f.proretset,
                              f.prorettype::regtype, f.proargnames, f.proconfig, f.proacl, f.prosrc, f.prosqlbody,
                              encode(float4send(f.procost), 'hex')), E'\n'
                       order by f.oid::regprocedure::text collate "C")
       from pg_proc f where f.pronamespace = 'public'::regnamespace),
    (select row_to_json(s)::text from public.server_facts s),
    (select format('%L', count(*)) from public.server_settings),
    (select format('%L %L %L %L %L %L %L', r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin, r.rolreplication,
                   r.rolbypassrls)
       from pg_roles r where r.rolname = app_role),
    (select string_agg(format('%L %L %L %L %L', m.roleid::regrole, m.member::regrole, m.admin_option, m.inherit_option, m.set_option), E'\n'
                       order by m.roleid::regrole::text collate "C", m.member::regrole::text collate "C")
       from pg_auth_members m, pg_roles r where r.rolname = app_role and r.oid in (m.roleid, m.member)),
    (select string_agg(format('%L %L', s.setdatabase, s.setconfig), E'\n' order by s.setdatabase)
       from pg_db_role_setting s, pg_roles r
      where r.rolname = app_role and s.setrole = r.oid),
    (select format('%L', count(*))
       from pg_shdepend s, pg_roles r, lateral pg_identify_object(s.classid, s.objid, s.objsubid) o
      where r.rolname = app_role and s.refclassid = 'pg_authid'::regclass and s.refobjid = r.oid and s.deptype = 'o'
        and s.dbid in (0, (select x.oid from pg_database x where x.datname = current_database()))
        and s.classid not in ('pg_largeobject'::regclass, 'pg_default_acl'::regclass)
        and coalesce(o.schema, '') !~ '^pg_(toast_)?temp_[0-9]+$')
  ], E'\n', 'none'), 'UTF8')), 'hex') $$;

do $$
declare
  app text := current_setting('hoard.app_role');
begin
  execute format('revoke all on schema_last_run from public, %I', app);
  execute format('revoke all on function hoard_schema_state(text) from public, %I', app);
end $$;

-- The run's record, last of all and in the run's own transaction, so a run cut off before here leaves the record
-- of the last whole run, which the catalog it rolled back still matches. server/db.ts sets hoard.schema_key. A run
-- by hand sets none and leaves no record, so the next start runs the file whole. Nothing goes below these two
-- statements, or the state recorded would not be the state the run leaves.
delete from schema_last_run;
insert into schema_last_run (file_key, state)
  select k, hoard_schema_state(current_setting('hoard.app_role'))
    from (select current_setting('hoard.schema_key', true) as k) s
   where k <> '';
