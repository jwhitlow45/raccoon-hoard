# Milestone 7b: maps

Status: design, 2026-12-22. It builds on main at `883d1f04`, where milestones 3, 4, 4b and 4c are built (pages, the editor, audiences, the per-viewer projection, **Preview as**, **Who knows what**, **Duplicate**, images, covers, secrets, alias names and true values), every write policy and writing definer starts with `hoard_no_preview()`, milestone 5's design is merged and being built (live documents, the campaign's executor, holds and their rechecks, `deliver()` and its classes, the decode gate), and milestone 6's design is merged (owned pages, notes, budgets under one rule for room, departures that pass to the DMs). It assumes milestones 5, 6 and 7 are built before its own build starts, as [build-plan.md](build-plan.md) orders them, and names what it takes from each in [Scope](#scope). The owner decisions it makes are D-261222-501 to D-261222-576, and it records D-261223-33 and D-261223-44, in [section 15](#15-decisions). The map pipeline's memory and time were probed on Linux in a container of the app's 1,024 MiB over 4b's whole limit matrix, and the pin and path policies and the live marks were measured on Postgres 17 as the app's role on the SQL extracted from this note, with every cap filled and at 50 and 200 members ([Appendix F](#appendix-f-measured-numbers)). The probes shaped the plan. One 8,192 px WebP, RaccoonVTT's way, took 411 to 728 MiB and a transparent one was killed at 1,024 MiB, so maps are 512 px tiles. A decoder kept alive across eight maps grew to 327 MiB at rest and peaked at 630 MiB, and one pass that decodes and turns a progressive JPEG took up to 498 MiB, so the pack is made after the upload answers, in steps each in a fresh child, which peaked at 310 MiB of the memory the gate counts. A detailed map's tiles came to 21 MiB and a map of noise to 50 MiB, so the upload limit rose to RaccoonVTT's 32 MiB and the tiles went into one file a map. A map at every cap with every seat held holds 104,900 pins, 80,050 of them for a DM, so the marks are read over HTTP in pages and a write sends each view only what changed for it. Narrowing such a map at 500 members with no seat held took 29 seconds while every view summed every own pin, and 2.5 to 4.1 seconds once each view read only the pins of owners who lost or gained the map, so that is the rule. With every seat held it took 24.5 seconds while each view's read sorted all those pins, and 2.9 once the read stopped at its 501st.

[build-plan.md](build-plan.md) gives the milestone as "Map pages with an image up to 8,192 px under its own pipeline limits, and pan and zoom, pins that link a page or another map with a label, an icon and a color, pin audiences that follow the linked page, Place on a map, players' own pins, and paths with distance and travel time". The features come from [mvp.md section 10](mvp.md#10-maps-handouts-and-pins) ("A Map page shows an uploaded region or world map, as large as RaccoonVTT's maps (8,192 px on its long side), with pan and zoom, and is revealed like any page", "The DM taps the map to place a pin with a label, a linked page, an icon and a color (ScribesBlade), and it starts as only you", "A pin reaches a player only when its audience includes them and its linked page is one they may read, so hiding a page hides its pins (Foundry, Saga20)", "**Place on a map** on a Place page puts a pin linked to it", "A pin can open another Map page, so a world map leads to a region map and a region map to a city map", "A player can pin their own notes, with a note's audiences", "The DM sets the map's scale once by marking a known distance on it", "The DM draws a path and sees its length and the days it takes at the 2024 rules' slow, normal and fast paces, and on horseback or by wagon", "A path starts as only you and is revealed like a pin"), from its section 19 (phones first), and from [exploration.md section 4](exploration.md#4-the-visibility-model)'s rules 1, 4, 5 and 9. The owner asked for the product in these words: "I'd love this to allow sign up from players and dms so the dm can have a public version of notes for players and a private one.", "The same baseline rules regarding content should be followed as raccooon vtt. No ai art is a big one.", and "Be sure to follow security best practices and all other high level policies from raccoon vtt." D-261211-6 added the milestone because the owner asked for a world map whose pins lead to other maps and to pages. The rules that bind it are the [assurance case](../assurance-case.md)'s What you can expect items 1 to 3, 6, 8 and 9, its threat model's hostile file, its sections Authorization on every row, The projection and its side channels (Things that point at a page, Images, Labels around hidden content, Counts, Timestamps, View as, Errors and limits), Rich text and links, Live co-editing, WebSocket, Browser protections, Uploads and quotas, Personal data, Backups and Logs, and its rows for CWE-200, CWE-400 and CWE-434. [Appendix H](#appendix-h-the-assurance-cases-requirements) maps each to the part of this note that builds it, or to the later milestone that does. RaccoonVTT at `8f2aff5f790f` is the model for the camera, the touch handling, pins and the ruler, copying no file ([section 10](#10-where-the-code-comes-from)).

## Scope

- **In:** a map on any page that has one, added from a Map page's header, an image of the map recipe: 4b's three files and, when the map is wider or taller than 2,048 px, one pack of 512 px WebP tiles for the levels above 2,048, up to 8,192 px on the longer side, under limits of its own (32 MiB within 110 seconds on a DMs' page, the pack made afterwards in steps) and counted in the DMs' image budget. Pan and zoom, phones first, by touch, mouse, trackpad and keyboard, loading only the tiles a view needs. Pins with an icon, a color, a shape that tells a DM's pin from a member's own, an optional label, and an optional link to a page or another map, placed by tapping the map or by **Place on a map** from any page. A DM's pin has its own audience, **Only you**, **The party**, chosen players or **Whoever can open** its page, and reaches a viewer only when they read the map, its audience admits them and they read its linked page. A Player's own pins with milestone 6's four note audiences, read by others only while their owner reads the map, and a DM's **Take it down**. A map's scale set by marking a known distance, DM paths with their length and travel times at the 2024 rules' paces, and **Measure** for every reader. Pins and paths written over HTTP as holds of the map, read over HTTP in pages, and sent live as `marks` changes built per view whenever a write can change what a view reads. History, **Who knows what**, **New for you**, **Save for Session 12**, **Preview as**, **Duplicate**, the trash and departures grown to pins and paths, with the projection's property, twin, catalog and canary tests.
- **Out**, each with its hook in [Appendix I](#appendix-i-hooks-for-later-milestones): pins in search and the jump box (milestone 8), maps and pins in exports and imports (milestone 10), regions for territories, a marked-up map only DMs see beside the players' map, **Show now** and handouts from PDFs (v1), and fog, pin groups as layers, explored hexes, a timeline joined to a map, travel by ship and RaccoonVTT pins that open a Hoard page (later).
- **Fixed by J** (mvp.md sections 10 and 19, exploration.md sections 4 and 12, D-261211-6, ux-pass.md rules 1, 2, 6, 9, 10 and 11, policies.md, and the assurance case): maps as large as RaccoonVTT's, 8,192 px on the long side, with pan and zoom on phones first. A pin has a label, a linked page, an icon and a color, starts as only you, and reaches a player only when its audience includes them and its linked page is one they may read, so hiding a page hides its pins. A pin can open another map. **Place on a map** puts a pin linked to a page. A player pins their own notes with a note's audiences. The DM sets the scale by marking a known distance, and a path shows its length and its days at the 2024 rules' slow, normal and fast paces, on horseback and by wagon. A path starts as only you. The server filters and the device never hides, so a pin or path a viewer may not read never leaves the server, nor its label, position, count or existence. Images are recognized by their bytes, decoded only by sharp's short list of loaders, re-encoded and stripped of metadata, and served only to readers of a page that uses them. Every audience shows in words with its icon, never color alone. 44 px targets, keyboard use, screen readers and reduced motion. No AI-generated art: Hoard ships no map art and no pin art beyond its ISC-licensed icons, and generates nothing.
- **Assumes from other milestones** ([Appendix I](#appendix-i-hooks-for-later-milestones) lists, for the build, the words each of their notes needs from this one):
  - **Milestone 5** as [m5-coediting.md](m5-coediting.md) designs it: the campaign's executor, holds that wrap a write with their recheck and set `hoard.hold` in their transaction, `deliver()` and its three classes, subscriptions with `opened`, 400 sockets with 4 pages each, the 1 MiB frame and its bounds on queued outbound bytes, the pool of 10 connections, the 60-second recheck of subscriptions and its memory table, `withReadOnlyScope()` for previews, 5b's `revealed`, and the decode gate (510 MiB counted, 574 MiB unreclaimable, a decoder peak of 450 MiB in the 1,024 MiB container).
  - **Milestone 6** as [m6-players.md](m6-players.md), merged on main, has it: owned pages of every type with four audiences, a note's four audiences with their words, `note_choices` for the picker's memory, R and NR (DMs read every audience but only me, outside the trash for an owned page unless a DM took it down, and a DM's preview of Bree reads Bree's own items that are not only me), budgets per member (`PAGE_BYTES_PER_PLAYER`) and the one rule for room, which checks growth against what is stored plus the growth accepted and not stored and never refuses a write that adds nothing counted (D-261222-263), `hoard_count_page()`, `hoard_lock_page()` and the column triggers that return at once for the table's owner (D-261222-233), main's reader cleanup for every reader list, `hoard_clean_readers()` and its trigger `hoard_forget_reader()`, a leave in two steps built on main before milestone 6's notes (D-261223-44), `item_shares` and its trigger for **New for you**, **Take it down** (D-261222-249), `hoard_pass_to_dms(campaign, account, mode)` under the campaign's lock in each of its four callers, the purge, a freed seat's rejoin, an account's deletion and `finish-restore`, the `campaign_storage` gate of a join and an invite's redemption, read after a rejoin's pass, an account's deletion that deletes its Journal entries but those the party can edit (D-261222-251), an owned page's DMs' parts kept 30 days after it leaves the DMs' sight within its own `dm_bytes` bound and no charge in the DMs' budget, which no mark of this milestone meets (section 1), no history for owned items (D-261222-208), Viewers writing no notes (D-261222-226), a promoted DM keeping their items (D-261222-231), and the interface size as CSS `zoom` on the app's root with `--hoard-ui`.
  - **Milestone 7** as [m7-sessions.md](m7-sessions.md) designs it: `session_clues` with its item kinds and its 5,000 open items, `reveals.session_id`, **Save for Session 12** in every **Reveal…** panel, ticks from the audience module, the live log's read rules of its section 5.6, which the marks' read follows, **New for you** starting at the newest played session its viewer reads, and **Open beside** columns laid out as on a phone, whose maps take views under section 5.8's rule.
  - **Milestone 8** indexes pins under this note's rule P, with its owner clause and `had_target`, which is narrower than the one its draft assumes ([Appendix I](#appendix-i-hooks-for-later-milestones)).

## 1. Data model

These go into `db/schema.sql` in the commits each block names, in the same run, with the policies, grants and triggers of section 2 ([Appendix E](#appendix-e-the-schemas-security-sql)). Each block is written whole: the probe extracted this section's SQL and Appendix E's from this note and applied all of it, as the schema's owner, to main's schema with milestone 6's R, the columns of milestones 6 and 7 that it extends, and main's `hoard_check_readers()` taking map_pins and map_paths, the one function this note changes without writing it whole. No release has shipped, so the database format stays 1 (D-261206-9).

```sql
-- Commit 1. The map recipe's facts and its pack's job, set only for an image larger than 2,048 px on a side added
-- as a DMs' map (section 5.2). The pending rows are the jobs' queue, and an image has one job at most, so its
-- waiting original is always waiting/<image>.orig.
alter table assets add column if not exists map_width int check (map_width between 1 and 8192);
alter table assets add column if not exists map_height int check (map_height between 1 and 8192);
alter table assets add column if not exists pack_state text check (pack_state in ('pending', 'made', 'failed'));
alter table assets add column if not exists pack_error text
  check (pack_error in ('space', 'detail', 'tries', 'unused', 'restore'));
alter table assets add column if not exists pack_name text check (pack_name ~ '^[0-9a-f]{16}$');  -- the made pack's random part
alter table assets add column if not exists pack_bytes int check (pack_bytes > 0);   -- counted in bytes as each file is
alter table assets add column if not exists pack_tries smallint not null default 0 check (pack_tries between 0 and 2);
alter table assets add column if not exists pack_since timestamptz;         -- the upload: the original goes 24 hours on
alter table assets add column if not exists pack_unused_since timestamptz;  -- pending with no DMs' page using it as its map
alter table assets add column if not exists pack_by uuid references users on delete set null;  -- who asked, who pays, in hoard_named_campaigns(), nulled by hoard_forget_account()
do $$ begin
  if exists (select 1 from pg_constraint where conrelid = 'public.assets'::regclass and conname = 'assets_pack_check'
               and pg_get_constraintdef(oid) !~ 'pack_unused_since IS NULL\) OR COALESCE') then
    alter table assets drop constraint assets_pack_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.assets'::regclass and conname = 'assets_pack_check') then
    -- A map size with a job state, past 2,048 px. A made pack has its name and bytes, a failed one its reason, and a
    -- pending one its upload's time, and only a pending one waits for a use. Each state is compared so a null state
    -- answers false, since a check lets a null pass.
    alter table assets add constraint assets_pack_check check (
      (map_width is null) = (map_height is null) and (map_width is null) = (pack_state is null)
      and (map_width is null or greatest(map_width, map_height) > 2048)
      and coalesce(pack_state = 'made', false) = (pack_bytes is not null) and (pack_bytes is null) = (pack_name is null)
      and coalesce(pack_state = 'failed', false) = (pack_error is not null)
      and coalesce(pack_state = 'pending', false) = (pack_since is not null)
      and (pack_unused_since is null or coalesce(pack_state = 'pending', false)));
  end if;
end $$;
create index if not exists assets_pack_pending on assets (pack_since) where pack_state = 'pending';
-- The sweep, the mover and the backup know a deleted image's pack by its name.
alter table image_files_gone add column if not exists pack_name text check (pack_name ~ '^[0-9a-f]{16}$');
-- A map is a use of part 'map': one a page, with a description ('' allowed) and no focal point. Main's own statement
-- replaces asset_uses_part_check while its text is not main's list, which would put the list without 'map' back at
-- the next run, so this commit changes that test in place to replace only while 'true_cover' is missing, as main's
-- asset_uses_check already does.
do $$ begin
  if exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_part_check'
               and pg_get_constraintdef(oid) !~ '''map''') then
    alter table asset_uses drop constraint asset_uses_part_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_part_check') then
    alter table asset_uses add constraint asset_uses_part_check check (part in ('body', 'cover', 'true_cover', 'map'));
  end if;
  if exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_check'
               and pg_get_constraintdef(oid) !~ '''map''') then
    alter table asset_uses drop constraint asset_uses_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.asset_uses'::regclass and conname = 'asset_uses_check') then
    alter table asset_uses add constraint asset_uses_check check (
      case when part in ('cover', 'true_cover') then num_nulls(focus_x, focus_y, description) = 0
           when part = 'map' then focus_x is null and focus_y is null and description is not null
           else num_nonnulls(focus_x, focus_y, description) = 0 end);
  end if;
end $$;
create unique index if not exists asset_uses_map on asset_uses (page_id) where part = 'map';

-- Commit 3. A map's scale: two points the DM marked and the distance between them (section 5.7).
create table if not exists map_scales (
  campaign_id uuid not null,
  page_id uuid primary key,
  ax int not null, ay int not null, bx int not null, by int not null,  -- millionths of the map's width and height
  distance numeric(9, 2) not null check (distance > 0 and distance <= 100000),
  unit text not null check (unit in ('mi', 'ft')),
  updated_at timestamptz not null default clock_timestamp(),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  check (least(ax, ay, bx, by) >= 0 and greatest(ax, ay, bx, by) <= 1000000 and (ax, ay) <> (bx, by))
);

-- A pin on a map: the DMs' (owner_id null) or a member's own (section 5.4).
create table if not exists map_pins (
  campaign_id uuid not null,
  page_id uuid not null,                   -- the map it sits on
  id uuid primary key,                     -- made by the server
  owner_id uuid references users on delete cascade,  -- null for a DM pin, else the member who placed it
  audience text not null check (audience in ('author', 'dms', 'party', 'chosen', 'linked')),
  readers uuid[] not null default '{}',    -- the chosen Players of 'chosen', never its owner
  target_id uuid,                          -- the page or map it opens: null for none, or once that page is deleted
  had_target boolean not null default false,  -- a link was set, written by the route that sets or clears one
  label text check (char_length(label) between 1 and 80),  -- null shows the target's title as its viewer reads it
  icon text not null check (icon ~ '^[a-z-]{1,24}$'),      -- a key of shared/maps.ts's PIN_ICONS, checked by the app
  color text not null check (color ~ '^[a-z]{1,12}$'),     -- a key of PIN_COLORS
  x int not null check (x between 0 and 1000000),
  y int not null check (y between 0 and 1000000),
  taken_down_at timestamptz,               -- a DM took this shared own pin down to its owner's Only me (section 5.6)
  down_audience text check (down_audience in ('dms', 'party', 'chosen')),  -- what it had, for the DM's Undo
  down_readers uuid[] not null default '{}',
  passed_at timestamptz,                   -- it passed to the DMs at its owner's seat's end, for the join's count
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (campaign_id, id),
  unique (campaign_id, page_id, id),       -- for a history row's or a checklist item's key, which holds its map too
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (campaign_id, target_id) references pages (campaign_id, id) on delete set null (target_id),
  check (target_id is null or had_target),
  check (label is not null or had_target),
  check (audience <> 'linked' or (owner_id is null and had_target)),
  check (audience <> 'author' or owner_id is not null),
  check (target_id is distinct from page_id),
  check ((audience = 'chosen') = (cardinality(readers) > 0) and cardinality(readers) <= 500),
  check (owner_id is null or not (owner_id = any (readers))),
  check (taken_down_at is null or (owner_id is not null and audience = 'author')),
  check ((taken_down_at is null) = (down_audience is null)
         and coalesce(down_audience = 'chosen', false) = (cardinality(down_readers) > 0) and cardinality(down_readers) <= 500),
  check (passed_at is null or owner_id is null)
);
create index if not exists map_pins_page on map_pins (campaign_id, page_id, id);
create index if not exists map_pins_target on map_pins (target_id) where target_id is not null;
create index if not exists map_pins_owner on map_pins (owner_id, page_id) where owner_id is not null;
create index if not exists map_pins_readers on map_pins using gin (readers) where cardinality(readers) > 0;
create index if not exists map_pins_down_readers on map_pins using gin (down_readers) where cardinality(down_readers) > 0;
create index if not exists map_pins_passed on map_pins (campaign_id) where passed_at is not null;
create unique index if not exists map_pins_own_link on map_pins (page_id, owner_id, target_id)
  where owner_id is not null and target_id is not null;  -- one own pin a map for each linked page (D-261222-542)

-- A DM's path on a map (section 5.7): a line of points with a label, a color and a line style.
create table if not exists map_paths (
  campaign_id uuid not null,
  page_id uuid not null,
  id uuid primary key,
  audience text not null check (audience in ('dms', 'party', 'chosen')),
  readers uuid[] not null default '{}',
  label text check (char_length(label) between 1 and 80),
  color text not null check (color ~ '^[a-z]{1,12}$'),
  line text not null check (line in ('solid', 'dashed', 'dotted')),
  points int[] not null,                   -- x1, y1, x2, y2, ...: 2 to 500 points in millionths
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (campaign_id, id),
  unique (campaign_id, page_id, id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  check (cardinality(points) between 4 and 1000 and cardinality(points) % 2 = 0
         and 0 <= all (points) and 1000000 >= all (points)),
  check ((audience = 'chosen') = (cardinality(readers) > 0) and cardinality(readers) <= 500)
);
create index if not exists map_paths_page on map_paths (campaign_id, page_id, id);
create index if not exists map_paths_readers on map_paths using gin (readers) where cardinality(readers) > 0;

-- Commit 4. Writes that no hold made to what a mark's reading depends on, one count for the whole server in one row
-- (section 5.8). Only Appendix E's trigger raises it, and only each campaign's minute task reads it. A row and not a
-- sequence, since a sequence moves before its write commits. `last_table` names the table that moved it last, for
-- the warn line, and no row's ID.
create table if not exists mark_outside_writes (
  id boolean primary key default true check (id),
  writes bigint not null default 0,
  last_table text
);
insert into mark_outside_writes (id) values (true) on conflict (id) do nothing;

-- Commits 5 and 8. History, sessions and New for you (section 5.9) name a pin or path with its campaign. schema.sql
-- holds a check or key that several milestones widen once, with its full list, and this milestone widens main's,
-- milestone 6's and milestone 7's statements in place, so the lists below are the whole of each as of this milestone.
-- Each is replaced only while this milestone's own kind or column is missing from it, so no run swaps it back.
alter table reveals add column if not exists pin_id uuid;
alter table reveals add column if not exists path_id uuid;
alter table reveals add column if not exists link_changed boolean not null default false;  -- a DM pin's new link
alter table session_clues add column if not exists target_pin_id uuid;      -- milestone 7's
alter table session_clues add column if not exists target_path_id uuid;
alter table item_shares add column if not exists pin_id uuid;              -- milestone 6's
do $$
declare
  k record;
begin
  for k in select * from (values
      -- A history row and a checklist item name a mark with its map, so neither names a mark of another map.
      ('reveals', 'reveals_pin_fkey',
       'foreign key (campaign_id, page_id, pin_id) references map_pins (campaign_id, page_id, id) on delete cascade'),
      ('reveals', 'reveals_path_fkey',
       'foreign key (campaign_id, page_id, path_id) references map_paths (campaign_id, page_id, id) on delete cascade'),
      ('session_clues', 'session_clues_pin_fkey',
       'foreign key (campaign_id, target_page_id, target_pin_id) references map_pins (campaign_id, page_id, id) on delete cascade'),
      ('session_clues', 'session_clues_path_fkey',
       'foreign key (campaign_id, target_page_id, target_path_id) references map_paths (campaign_id, page_id, id) on delete cascade'),
      ('item_shares', 'item_shares_pin_fkey', 'foreign key (campaign_id, pin_id) references map_pins (campaign_id, id) on delete cascade'),
      ('reveals', 'reveals_mark_check',
       'check ((item = ''pin'') = (pin_id is not null) and (item = ''path'') = (path_id is not null) and (not link_changed or item = ''pin''))'))
    as t (tab, name, def) loop
    if not exists (select 1 from pg_constraint where conrelid = ('public.' || k.tab)::regclass and conname = k.name) then
      execute format('alter table %I add constraint %I %s', k.tab, k.name, k.def);
    end if;
  end loop;
  if exists (select 1 from pg_constraint where conrelid = 'public.reveals'::regclass and conname = 'reveals_item_check'
               and pg_get_constraintdef(oid) !~ '''pin''') then
    alter table reveals drop constraint reveals_item_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.reveals'::regclass and conname = 'reveals_item_check') then
    alter table reveals add constraint reveals_item_check
      check (item in ('page', 'secret', 'title', 'field', 'entry', 'pin', 'path'));  -- entry: milestone 7's
  end if;
  -- Milestone 7's checklist takes a pin or a path as an item, under its page, the map, and its own ID column.
  if exists (select 1 from pg_constraint where conrelid = 'public.session_clues'::regclass
               and conname = 'session_clues_target_item_check' and pg_get_constraintdef(oid) !~ '''pin''') then
    alter table session_clues drop constraint session_clues_target_item_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.session_clues'::regclass
                   and conname = 'session_clues_target_item_check') then
    alter table session_clues add constraint session_clues_target_item_check
      check (target_item in ('page', 'secret', 'title', 'field', 'pin', 'path'));
  end if;
  if exists (select 1 from pg_constraint where conrelid = 'public.session_clues'::regclass
               and conname = 'session_clues_target_ids_check' and pg_get_constraintdef(oid) !~ 'target_pin_id') then
    alter table session_clues drop constraint session_clues_target_ids_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.session_clues'::regclass
                   and conname = 'session_clues_target_ids_check') then
    -- Each kind compared so a null kind answers false, as milestone 7's form does: a note holds no mark's ID.
    alter table session_clues add constraint session_clues_target_ids_check
      check ((target_page_id is null) = (target_item is null)
             and (target_item is not distinct from 'secret') = (target_secret_id is not null)
             and coalesce(target_item in ('title', 'field'), false) = (target_part is not null)
             and (target_item is not distinct from 'pin') = (target_pin_id is not null)
             and (target_item is not distinct from 'path') = (target_path_id is not null));
  end if;
  -- Milestone 6's shares take a pin as a third kind of item, one row a pin and recipient.
  if exists (select 1 from pg_constraint where conrelid = 'public.item_shares'::regclass and conname = 'item_shares_check'
               and pg_get_constraintdef(oid) !~ 'pin_id') then
    alter table item_shares drop constraint item_shares_check;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.item_shares'::regclass and conname = 'item_shares_check') then
    alter table item_shares add constraint item_shares_check
      check (num_nonnulls(page_id, note_id, pin_id) = 1 and (recipient = 'reader') = (reader_id is not null));
  end if;
  -- Milestone 6's key, widened under its own name, which hoard_record_shares()'s on conflict names.
  if exists (select 1 from pg_constraint where conrelid = 'public.item_shares'::regclass and conname = 'item_shares_one'
               and pg_get_constraintdef(oid) !~ 'pin_id') then
    alter table item_shares drop constraint item_shares_one;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.item_shares'::regclass and conname = 'item_shares_one') then
    alter table item_shares add constraint item_shares_one unique nulls not distinct (page_id, note_id, pin_id, recipient, reader_id);
  end if;
end $$;
-- The checklist's open target, milestone 7's index widened so two marks on one map are two targets.
do $$ begin
  if exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'session_clues_target'
               and indexdef !~ 'target_pin_id') then
    drop index session_clues_target;
  end if;
end $$;
create unique index if not exists session_clues_target on session_clues
  (target_page_id, target_item, coalesce(target_secret_id::text, target_part, target_pin_id::text, target_path_id::text, ''))
  where done_at is null and target_page_id is not null;
-- The trim keeps each page's own newest 500 changes and, apart from them, its map's newest 500 changes of pins and
-- paths, by rank within each group, since seq is one number the page's rows share.
create index if not exists reveals_page_own on reveals (page_id, seq) where pin_id is null and path_id is null;
create index if not exists reveals_page_marks on reveals (page_id, seq) where pin_id is not null or path_id is not null;

-- Commit 8. The 3,000 ceiling's count: the own pins a member placed and did not remove themselves, kept while their
-- seat lasts, a held one included, and deleted when it ends (section 5.6). Its member alone reads it, and only its
-- triggers and the DMs' reset write it.
create table if not exists map_pins_placed (
  campaign_id uuid not null references campaigns on delete cascade,
  account_id uuid not null references users on delete cascade,
  placed int not null default 0,
  primary key (campaign_id, account_id),
  constraint map_pins_placed_ceiling check (placed between 0 and 3000)
);
-- The account's columns this milestone adds, each indexed for an account's deletion and hoard_named_campaigns().
create index if not exists map_pins_placed_account on map_pins_placed (account_id);
create index if not exists assets_pack_by on assets (pack_by) where pack_by is not null;
```

- **The map is a use (D-261222-502).** A page's map is a row of `asset_uses` with part `map`, as the covers note planned ([m4b-covers.md section 11](m4b-covers.md#11-hooks-for-later-milestones)), with a description of at most 300 code points that is the map's text for screen readers. Its image's files are read under 4b's I and its tiles only by readers of a map use of it and its budget's writers (D-261222-554), it counts in its budget, and the sweep takes it 48 hours after its last use goes. `assets.width` and `height` stay the full file's, at most 2,048, so every reader of them, `srcset`, covers and lists, stays right. `map_width` and `map_height` are the pack's base level, set only when the upright image is larger than 2,048 px on a side and added as a DMs' map, and fix the pack's levels, their sizes and their tile counts. `pack_state` is the pack's job, `pending` while its original waits, `made`, or `failed` with `pack_error`, and the pending rows are the jobs' queue, with no second table. `pack_since` is the job's start, the upload's time, which the 24 hours run from and which names the job to every later step, so a late step of an earlier job changes nothing. `pack_unused_since` is the time since which no DMs' page has used a pending image as its map, set by the upload unless one does already and kept by `hoard_map_use_moved()`, and `pack_by` the account that asked, whose allowance pays (section 5.2). `pack_name` is the pack file's random part, and `pack_bytes` its size, counted in `assets.bytes` rounded to 4 KiB like every file once it is made, so the DMs' `image_bytes` grows by it in the same transaction (D-261222-571). An image smaller than that is a map with no pack, its full file its deepest level.
- **Coordinates** are millionths of the map's width and height from its top left, so pins, paths and the scale keep their places when the map is replaced by another size of the same picture, and say nothing about the pixels of the map behind them.
- **Pins (D-261222-508, D-261222-509, D-261222-531).** A pin with no owner is a DM pin: it sits on a DM page, every DM writes it, and its audience is `dms` (**Only you**), `party`, `chosen` or `linked` (**Whoever can open The Docks**). A pin with an owner is that member's own, on any map they read, with a note's four audiences, `author` (**Only me**), `dms` (**Me and the DM**), `party` and `chosen`, as milestone 6 gives a note. `label` is the writer's own text, and a pin with none shows its target's title as each viewer reads it, from the server's link map, so an alias reader sees the alias. `passed_at` marks a DM pin that passed to the DMs at its owner's seat's end, which the join's count reads (section 5.10). `target_id` names a page of the campaign the writer read when they set it, and `had_target` records that a link was set. The route that sets or clears a link writes `had_target`, never a trigger, so a page deleted for good, whose foreign key sets `target_id` to null, leaves `had_target` true and the pin read by its writers alone, as while that page was only hidden from everyone else (D-261222-510). Its checks name `had_target`, so a campaign's deletion passes whichever of a pin's map and target goes first.
- **Take-down (D-261222-539).** `taken_down_at` marks a member's shared pin that a DM took down to its owner's **Only me**, and `down_audience` and `down_readers` keep what it had for the DM's **Undo** in the toast's few seconds. Only the take-down steps set them, and the owner's sharing clears them (section 5.6).
- **Paths (D-261222-513)** are DMs' only, on DM pages, with `dms`, `party` or `chosen`, and hold 2 to 500 points as one array, so a path is one row read and written whole.
- **Counted bytes (D-261222-562).** A DM pin counts 256 bytes, a path 128 bytes and 8 a point, and a DM map's scale 64 bytes, among the map's DMs' parts, its `dm_bytes`, in milestone 6's `hoard_count_page()`, in every recount and in the recount after a pass. So a DM map the party edits keeps its marks in the DMs' row while its own parts move to the party's. The scale of an owned map is its owner's, 64 bytes among the map's own parts. A pass never refuses, so pins passed to the DMs may put the DMs' budget past its limit, as milestone 6's passed parts do. A write that adds counted bytes, a new DM pin or path, points added to a path or a scale where there was none, meets milestone 6's one rule for room (D-261222-263): it ends with one `hoard_count_page()` of the map, as every store does, and rolls back with `409 page_space` and the row's `cap`, `"campaign"` for the DMs' row, when that row, with the growth accepted and not yet stored read first, would pass its limit, and with `507 storage_full` under the free-disk stop. A write that adds nothing counted, a move, a change of label, icon, color, link or audience, a take-down or a deletion, is never refused for room, however far past its limit a pass left the row. DM pins and paths sit only on DM maps, so no DMs' part of this milestone ever sits on an owned page, and milestone 6's rule for the DMs' parts of a hidden owned page never meets one. A member's own pin counts in no budget, since its caps bound it and a charge would move when a map hidden from its owner is deleted (D-261222-535). History rows count in `history_bytes` as milestone 4's do.
- **Pins placed (D-261222-564).** `map_pins_placed` holds, for each seat with own pins, the own pins its member placed in the campaign and did not remove themselves, at most 3,000 by its check. Only Appendix E's triggers and the DMs' reset write it, its member alone reads it, and the seat's end deletes it.
- **Writes no hold made.** `mark_outside_writes` holds one count for the whole server in one row, with the name of the table that moved it last, raised only by Appendix E's trigger and read only by each campaign's minute task (section 5.8).
- **Keys with their campaign.** History rows, checklist items and shares name a pin or path with its campaign, `(campaign_id, pin_id)`, so no row reaches into another campaign. Milestone 6's shares take a pin as a third kind of item, with its check and its key widened to `pin_id`, since two pins' rows would otherwise collide on a key of page and note alone.

## 2. Row-level security

Each table follows m2-campaigns.md section 2's template, with milestone 4's viewer functions in read policies alone ([Appendix E](#appendix-e-the-schemas-security-sql)).

| Table | Read | Insert | Update | Delete |
| --- | --- | --- | --- | --- |
| `map_pins` | P, below | a DM pin: a DM, on a DM map outside the trash. An own pin: the actor as owner, a Player or the map's owner, on a map they read outside the trash. Always `hoard_can_write()`, no preview, no take-down mark, and a target only one the writer reads now (the trigger below) | its writers by kind alone: the DMs for a DM pin, its owner for an own pin whatever their role now, whatever its target, on a map outside the trash, with `hoard_can_write()` and no preview. Every column but `campaign_id`, `page_id`, `id`, `owner_id` and the take-down columns, which only the take-down steps set. `audience`, `readers` and a change of link only through `server/audiences/` | its writers, as for update. A DM removes a member's shared pin only through **Take it down** (section 5.6) |
| `map_paths` | the map's R, and `hoard_viewer_role() = 'dm'` or its audience admitting the viewer | a DM, on a DM map outside the trash, with `hoard_can_write()` and no preview | the same: every column but the keys, audiences through `server/audiences/` | the same |
| `map_scales` | the map's R | the map's W outside the trash, with no preview | the map's W: the points, distance and unit | the map's W |
| `asset_uses` (part `map`) | its page's R, as every use | its page's W and an image of the page's budget, as `uses_make` | none | its page's W |

**P, who reads a pin (D-261222-508, D-261222-510, D-261222-531 to D-261222-534):** the map readable under the pages policies, and for an own pin its owner still reading that map, then one of two. Its **writers**: the DMs, with no preview, for a DM pin, and its owner, a member with no preview, for an own pin, whatever its target. **Everyone else**, a DM's preview of the owner among them: its target readable under the pages policies, or no link ever set (`had_target` false), and its audience admitting the viewer, `linked` any reader of both pages, `party` every Player and Viewer and the DMs, `chosen` the Players in `readers` and the DMs, `dms` the DMs, `author` no one, and a DM's preview of Bree Bree's own pins that are not only me, as milestone 6's NR reads her notes. The preview sits inside the target test, so a preview reads no pin the DM does not read without it (D-261222-532). A pin whose page was deleted for good is read by its writers alone.

"Its owner still reading the map" is milestone 6's R as the owner's own session reads it, decided by the owner's role now (D-261222-534): the map is the owner's own, or the owner is a DM and the DMs read the map, or the map is the party's outside the trash and the owner is a Player, a Viewer or a member whose departure's row still holds their seat, or it is chosen and its list names the owner. So a promoted DM's pins stay on chosen maps, and nobody's pin stays on a map its owner cannot open. P reads the owner's role from two sets a statement, `hoard_map_dms()` and `hoard_map_party()`, never once a row, and a property test holds the clause equal to `hoard_member_reads_page()` and to what that member's own session reads, for every member and map. The policy reads `pages` twice under its own policies, so a pin never reaches past its map's readers or past its target's. A pin row the policy refuses answers as a missing one, a `404` with the same body (D-261206-6).

**Triggers and functions.**
- `hoard_map_pin_columns()`, an invoker trigger before each insert and update that passes at once for the table's owner, as milestone 6's column triggers do (D-261222-233). A new target, set by an insert or by an update that changes it, must be a page the writer reads now. A target kept, cleared or cleared by its page's deletion passes, so a writer moves, relabels, unlinks and deletes a pin whose page they no longer read (D-261222-533). Only the take-down steps set the take-down columns.
- `hoard_lock_page()`, milestone 6's step for a writer with no update right on a page (D-261222-233), is written whole in Appendix E with milestone 6's branches kept: with a note named, its NW, and with no note, its S, which takes in a promoted DM's own pin on a member's map. It also admits, with no note named, a member who may place their own pin on the map: a Player, or its owner, who reads it outside the trash and writes, with no preview. So a Player takes the map's row lock before their pin exists (D-261222-537).
- `hoard_take_down_pin()` and `hoard_undo_take_down_pin()`, the DMs' steps of section 5.6, each under the map's lock.
- `hoard_member_reads_page()` answers R for a named member, for the lock, the take-down and the property test, and `hoard_dm_reads_pin()` answers P's DM branch, both read with no policy and run only by the definer steps. Each keeps milestone 6's clause for a page a DM took down, as P's owner clause does (OPUS-36).
- `hoard_map_owners()` lists the owners of a map's shared own pins who read it, as the caller's transaction sees it, for a hold that changes the map's audience, readers or trash (section 5.8).
- **A leave in two steps (D-261223-44).** A member who leaves or stops being a Player, or whose account is deleted, leaves the reader lists through main's `hoard_clean_readers()`, built on main before milestone 6's notes. The membership ends first. Its trigger, after the row, opens the cleanup's row and makes one call in the same transaction, which takes the account out of at most 2,000 rows and deletes the row again when none are left. The rest go in batches of 2,000 after the commit, from one queue with one loop a cleanup, each in a transaction of its own under the campaign's lock. Nobody becomes a Player there again while their cleanup is open (`429 busy`), the refusing trigger taking the campaign's lock before it reads. An account's deletion only opens the cleanup rows, one a campaign, and cleans no list in its own transaction, since that one transaction spans all its campaigns and nobody rejoins with a deleted account. Each call takes the campaign's lock, then reads its cleanup row in a statement of its own and does nothing when the row is gone, so a second runner never strips a Player who rejoined. Every call, the first one in the leave's transaction included, runs while its row is open. Pins' and paths' lists are one branch of it, `hoard_clean_map_readers()` in Appendix E, over `map_pins.readers`, `down_readers` and `map_paths.readers`, with no trigger of their own, an emptied `chosen` falling back to `dms` as everywhere: **Only you** on a DM pin and a path, **Me and the DM** on an own pin. It finds the lists through GIN indexes with `@>`. One query cannot do the whole cleanup: rewriting the lists that named one Player ran at 1,100 to 5,900 rows a second on a busy machine, 34 to 181 seconds for 200,000 pins and 197 to 367 for 500,000, while each seat's 3,000 own pins a campaign allow about 300,000 lists naming one Player at the default 50 members and 3 million at 500 ([Appendix F](#appendix-f-measured-numbers)).
- **A name nobody can use.** Until its batch runs, a list may keep the name of someone who is no longer a Player there. It reads nothing: P's `chosen` branch asks for the role `player` now beside the name. Every other reader of a list reads it through the campaign's current Players: a form's audience and its `you`, the card's readers route, which asks for the role Player and not membership alone, the picker, **Who knows what**, the counts, `hoard_marks_affected()` and the sum's hash, so a list with none left reads as the DMs'. The audience route, which pins and paths share with pages, reads the stored list the same way, an emptied one as the DMs', before it compares the `from` the client's screen showed, decides whether anything changed, or writes history, so hiding a pin from Y while another reader's cleanup is open works at once, and no stale name goes into `reveals.from_readers`. No copy carries such a name: **Duplicate** keeps no list, a take-down keeps the list through the current Players and its **Undo** keeps only current Players, and `hoard_check_readers()` refuses one on an insert. So a batch changes nothing that any view reads, and it is no hold of the maps it touches: the leaver reads no list as a Player, and nobody else's reading changes.
- Main's `hoard_check_readers()`, taken as it stands with these two tables added to those it accepts, as milestone 6 adds its own, checks every ID a pin's or path's list gains: a current Player of the campaign, each once, under the campaign's lock in shared mode, so a removal cannot commit between the check and the write.
- `hoard_pass_map_pins()`, which milestone 6's `hoard_pass_to_dms()` calls after the leaver's pages pass, in the transaction that ends the seat in each of its four callers, and which marks each pin it passes with `passed_at` (section 5.10, D-261222-536). `hoard_map_passed_full()` is the join's term for passed pins.
- `hoard_pins_placed_moved()`, a trigger on `map_pins` and `pages`, raises a member's count in `map_pins_placed` with each own pin they place and lowers it with each they remove, a delete by the app's role, which only a pin's owner may make. It lowers it as well by their own pins on an owned map of theirs that is deleted. A foreign key's cascade and the pass run as the table's owner, which `hoard_acting_as_owner()` reads in the trigger's condition, so no hiding, showing or deletion by someone else and no take-down moves it. `hoard_reset_pins_placed()` is the DMs' **Let them place more pins**, and `hoard_pass_map_pins()` deletes the row with the seat (section 5.6).
- `hoard_trim_history()` trims a page's own changes and its map's pin and path changes apart (section 5.9).
- `hoard_count_page()` counts a DM map's pins, paths and scale among its DMs' parts, and an owned map's scale among its own.
- The pack's steps, each a definer the app's role runs, each under the image's row lock and each refusing an image outside `hoard_campaign_id()` (D-261222-572). `hoard_start_pack()` is the upload's, by a DM who writes: it starts the job, or starts it again for an image whose job failed in a way the same bytes can get past, and answers whether the upload's original becomes the waiting one. The rest are the job's, in the image's campaign's scope with no account, as the purge runs, each naming its job by `pack_since`: `hoard_pending_packs()` reads the queue, `hoard_pack_try()` counts a try and fails the second with `tries`, `hoard_fail_unused_pack()` fails a job with no map use for the time it is given, `hoard_finish_pack()` records the end, and `hoard_fail_packs_restored()` fails every pending job at a restore. `hoard_finish_pack()` takes the image's row lock and then its budget's, in the transaction that deletes the original before it commits, and sets `made` with the pack's name and bytes or `failed` with `space` past the budget the server passes, or with the reason the job gives. Each answers the state it leaves, `stale` for a job that is no longer the image's, or `gone`.
- 4b's `hoard_image_bytes_moved()`, written whole in Appendix E, moves the difference into `image_bytes` on an update of `assets.bytes` too, so a made pack is charged in the transaction that records it and a deletion takes off what was added (D-261222-571). It fires on `insert or delete or update of bytes` and refuses nothing about an image's owner: milestone 6's pass, the only writer of `assets.owner_id`, moves an image to the DMs' budget and moves `image_bytes` itself in the same step, as its merged note has it. Nothing in the database watches `owner_id` then, so a test for each of the pass's four callers compares both budget rows with a recount.
- `hoard_map_use_moved()`, a trigger on `asset_uses`, starts a pending image's 10 minutes when its last use as a DMs' map goes and stops them when one comes (section 5.2).
- `hoard_note_outside_write()`, after each write that changes what P or a mark's form reads, raises the server's count in `mark_outside_writes` unless the transaction set `hoard.hold` (section 5.8).
- `hoard_files_gone()`, the mover and `image_files_gone` carry `pack_name`, so the sweep, the trash and the backup move or delete an image's pack with its three files.
- `reveals_item_check` and milestone 7's `session_clues_target_item_check` gain the two kinds, `reveals_item_check` keeping milestone 7's `entry`, `reveals_mark_check` ties each kind to its one ID column, `session_clues_target_ids_check` ties a checklist item's kind to `target_pin_id` or `target_path_id`, the checklist's open-target index `session_clues_target` takes both columns so two marks on one map are two targets, each kind is compared so a null kind answers false, since a check lets a null pass, and foreign keys with the campaign and the map delete a history row and a checklist item with their pin or path and let neither name a mark of another map. schema.sql holds each of these once, with every milestone's kinds, and this commit widens main's, milestone 6's and milestone 7's statements in place, each replaced only while a kind or column of 7b's is missing, so no run swaps one back. Milestone 6's key `item_shares_one` takes `pin_id` under the same name, which `hoard_record_shares()` names, and main's `asset_uses_part_check` is replaced only while `true_cover` is missing, not while its text differs from main's list. `item_shares` takes a pin as it takes a page or a note (section 5.9).
- Every insert, update and delete policy starts with `(select hoard_no_preview())`, and every definer that writes checks `hoard_no_preview()` first, as main's do since 5234fe64 and dbc17fc0, after this note's base: the take-down's steps, `hoard_lock_page()`, the pack's steps, the pass and the DMs' reset of the count of pins placed. A trigger function writes only after a write that one of these let through.
- The catalog test checks each new definer, the no-scope test covers the map tables, `mark_outside_writes` and `map_pins_placed`, and the policy-text test finds the preview helper first and `hoard_can_write()` in every write policy and no viewer function in any of them. Main's `previewWrites.itest.ts` covers the new tables and definers: in a preview every write policy refuses and every writing definer does nothing. Its lists place the definers above among those that write, and `hoard_map_dms()`, `hoard_map_party()`, `hoard_map_players()`, `hoard_member_reads_page()`, `hoard_map_owners()`, `hoard_dm_reads_pin()`, `hoard_map_passed_full()`, `hoard_marks_affected()`, `hoard_image_is_dms_map()` and `hoard_pending_packs()` among those that only read, each stable and calling only stable functions. `hoard_clean_map_readers()` writes and runs only inside main's reader cleanup, so the app's role may not execute it, and it joins `WRITING_DEFINERS` with its case: with a preview set it raises `insufficient_privilege` and changes nothing, as `hoard_pass_map_pins()` does and main's catalog test asks of every writing definer, those only other functions call included. `hoard_marks_sum()` is no definer: it reads as the app's role under the view's policies. Its triggers on the account tables gain `users_outside_write`, which writes the server's count alone and no campaign row.

## 3. Settings

None. The map's limits are constants in `shared/maps.ts` beside 4b's in `shared/images.ts`, as RaccoonVTT keeps its asset kinds, and maps count in the existing `IMAGE_BYTES_DMS`. docs/operations.md gains the map's sizes for the disk sum: a map's files came to under 1 to 45 MiB in the probe, most of it the pack, so the DMs' default 336 MiB holds about 15 detailed maps of 21 MiB, and it names `IMAGE_BYTES_DMS` to raise (D-261222-556). It also gains the waiting originals, at most 256 MiB on the server, in the free-disk check.

## 4. Routes and messages

Under `/api/campaigns/:id/`, with milestone 3's session check, CSRF hook and request limiter, every write a hold of its map on the campaign's executor ([Appendix A](#appendix-a-routes-and-messages)).

- **The map.** `POST .../pages/:pageId/images?map=1` is 4b's upload with the map recipe and limits. `POST .../maps/:pageId/map` sets the page's map to an image of its budget, the cover's included, describes it or removes it. `GET .../images/:imageId/tiles/:pack/:level/:col/:row` serves one tile to a member who reads a use of part `map` of the image, or a writer of its budget with no preview, previewable by the `preview` query as 4b's images are (D-261222-554). The page answer gains `map`.
- **Pins, paths and the scale.** `POST .../maps/:pageId/pins` places a pin, `POST .../maps/:pageId/pins/:pinId` moves or changes it, and `DELETE` deletes it. The same three for `paths`, and `POST .../maps/:pageId/scale`. A pin's or path's audience changes through milestone 4's audience route with the item `{kind: "pin", id}` or `{kind: "path", id}`, so one module writes every audience and its history.
- **The marks.** `GET .../maps/:pageId/marks` reads the viewer's pins and paths in pages after a cursor (section 5.8).
- **Over the socket.** `opened` for a page with a map carries the map's own facts, and the server sends `marks` with what changed, or `reset`, to each view the hold changed, a subscription message of milestone 5's class, built for that view. The client sends one new message, `show_pins`, which moves its socket's map view to another page (section 5.8).
- **Lists.** **Linked from** gains the first 50 pins its viewer reads that link the page ("Pin on World map"), with their count and a paged **Show all**. The pages list's `type=map` filter feeds **Place on a map**'s picker.

## 5. Flows

### 5.1 Who reads what

| Item | The DMs | Its owner | Other Players | Viewers |
| --- | --- | --- | --- | --- |
| A map's image and tiles | as the page | as the page | as the page | as the page |
| A DM pin, **Only you** | read and write | | nothing | nothing |
| A DM pin, **The party** | read and write | | read, when they read its page | read, when they read its page |
| A DM pin, chosen Players | read and write | | those chosen, when they read its page | nothing |
| A DM pin, **Whoever can open The Docks** | read and write | | read, when they read The Docks | read, when they read The Docks |
| An own pin, **Only me** | nothing | read and write | nothing | nothing |
| An own pin, **Me and the DM** | read, when they read its page | read and write | nothing | nothing |
| An own pin, **The party** | read, when they read its page | read and write | read, when they read its page | read, when they read its page |
| An own pin, chosen Players | read, when they read its page | read and write | those chosen, when they read its page | nothing |
| A path | read and write | | by its audience | the party's |
| The scale | read and write | | its width in miles or feet | its width in miles or feet |

Every row also needs the map readable, and for an own pin its owner still reading the map (section 2). "Its page" is the pin's linked page: a pin never linked needs none, and a pin whose page was deleted for good is read by its writers alone. A writer who cannot read a pin's linked page reads the pin with `target: {gone: true}`, the same whether the page was hidden from them or deleted, as milestone 6 shows a note on a page its author cannot open (D-261222-510).

### 5.2 The map image

A writer of the page adds the map from **Add the map** in a Map page's header: a file, a paste of an image file or of Hoard's own copied image, an image's address while `IMAGE_FETCH` is on (within 4b's 10 MiB and 10 seconds), or **Use the cover as the map** when the page has a cover and no map (D-261222-518). The client sends the original file when it is a JPEG, PNG, WebP or GIF within the map limits and 32 MiB, since a phone cannot draw an 8,192 px canvas, and redraws only what the server would refuse, an AVIF, a lossless WebP or a file past a limit, as RaccoonVTT's map picker does. It redraws to the largest size the device's canvas allows up to 8,192 px: iOS stops at 16,777,216 pixels, so a square map comes out 4,096 px and a 3:2 map 5,016 by 3,344, and the sheet says so before it sends: "Your device can send this map at 4,096 pixels across. Add it from a computer for full detail." **Use the cover as the map** sends `{cover: true}` and the route takes the page's ordinary cover use, chosen under the page's lock, never its true cover, so an alias's real cover never becomes a map, even when an alias is set between the tap and the write (D-261222-518, OPUS-37). Milestone 4c's alias panel on a page with a map adds "The map stays visible to everyone who reads this page under its alias."

**The upload (D-261222-503, D-261222-550).** A map on a DMs' page runs 4b's path, its slots, its queue, its first-byte check, its loaders and its header limits by encoding, with two differences: a body of at most 32 MiB within 110 seconds, about 2.4 Mbit/s, inside the server's 120-second limit on receiving any request, which stays, and room for its original. Before it reads the body the upload reserves a place for its original, at most 2 waiting an account and 8 on the server, 256 MiB together. When the server's 8 are full, it takes the place of the oldest waiting image that has had no use as a DMs' map for 60 seconds, which fails `unused`, so parked uploads cannot keep everyone else's out (FABLE-51), and with no such image it answers `503 busy`. Then it makes 4b's three files in 4b's own job, in a fresh decoder child as every pack step is, and answers, as every image does. A timer runs from the body's end to that job's start, the pack step ahead of it and milestone 5's memory gate included: past 60 seconds the job never starts and the upload answers `503 busy`, which the sheet retries. So its answer comes within about 95 seconds of the body's end, inside the 125 seconds a proxy such as Cloudflare waits for an answer, which a test holds with a pack step running and the gate full. When the upright image is larger than 2,048 px on a side, the same commit calls `hoard_start_pack()`, which sets `pack_state` `pending`, `pack_since` and `pack_by` under the image's row lock and starts the 10 minutes of `pack_unused_since` unless a DMs' page uses the image as its map already, so an upload nobody attaches fails `unused` and frees its place like any other. When it answers `started` the upload renames its original to the waiting name, and otherwise deletes it. A map on an owned page takes 4b's limits unchanged and makes no pack, since its owner's 2 MiB budget cannot hold one. docs/operations.md gains the body size and the read time a proxy in front needs.

**The pack, in the background (D-261222-550, D-261222-551, D-261222-565).** The map shows at once at its 2,048 px full file with "Making the full-size map…", and gains its tiles when the pack is made, with no navigation: while its pack is pending and the tab is visible, an open map asks for its facts, at once when the tab becomes visible and then every 20 seconds slowing to a minute, through `GET .../maps/:pageId/map`, a small read under the page's own rule whose `404` is the page's. It stops once the state is not `pending`, and drops an answer for an image that is no longer the map. One pack job runs at a time on the server, the oldest pending first, and only for a pending image that a DMs' page uses as its map now, so setting the map wakes the queue. A job starts only while both its allowances below have room, and the queue passes over one that has none to the next. A pending image with no such use for 10 minutes, timed by `pack_unused_since`, fails with `unused`, which frees its place and its original. A use lost during a job stops it at the next step with no try counted and starts the same 10 minutes. Each step waits while a live upload waits, so a pack never holds the decoder from an upload for more than one step. A job is a list of steps, each in a fresh decoder child under 4b's 30-second limit and milestone 5's gate:
1. **The copy.** The child decodes the original with 4b's four loaders and its header limits into an unturned 8-bit sRGB copy fit inside 8,192 px, with no metadata, written as a libvips `.v` file on the images volume, never in `/tmp`, at most 256 MiB, and reads the original's EXIF orientation. So the decoded progressive file and a turn never share a process. Before a level maps the copy, the server checks its size and header against the row's `map_width` and `map_height` (FABLE-46).
2. **A level.** For each level whose longer side is past 2,048 px, at most two, a child whose only unblocked loader is libvips's own `VipsForeignLoadVipsFile` maps the copy, turns it by the orientation step 1 read, resizes it to the level and writes that level's 512 px WebP tiles at quality 82, `depth: "one"`, into the job's folder on the images volume.

The server then joins the tiles into one pack file and ends the job in one transaction: `hoard_finish_pack()` takes the image's row lock and records the end, the server deletes the original, and only then commits, so a job never deletes an original after its end commits, when an upload of the same bytes may already wait under the same name (FABLE-50). Between steps the decoder is free, and the copy and the tiles are deleted when the job ends or fails. At every server start the sweep deletes an original only under its image's row lock, after it reads a state that is not `pending`. A job that finds its original missing, at a start or later, fails with `tries` then. A step killed, past its time, or cut short by a restart counts as a try on the row through `hoard_pack_try()`, and after 2 the pack has failed with `tries`. A pack past 64 MiB fails with `detail`, and one the DMs' image budget cannot hold with `space`. A failed pack leaves the map at its full file, and only its writers see why, in words for each reason (Appendix C). Every pack on a DMs' page spends the campaign's hourly new images and, while it exists, those of `pack_by`, the account that asked, one for each started 10 seconds, as an upload spends both, so a few accounts cannot keep the decoder busy. A started job runs to its end and spends as it goes, as an upload does, so one account that spent its hour holds up no other campaign's packs (FABLE-56).

**The original (D-261222-552).** It waits on the images volume, outside `tmp/`, as `waiting/<image>.orig`, a name `paths.ts` knows, since an image has one pending job at most. It is renamed into place and deleted only under the image's row lock. It is never served and never backed up. It still holds what the camera wrote, its location data among it, so the privacy text says so and that it is gone within 24 hours at the latest. It is deleted when its job ends or fails, `unused` included, when its image or campaign is deleted, and 24 hours after the upload whatever happened since, which fails the job with `tries`. Waiting originals and the running job's copy and tiles count in the free-disk check. A restore marks every pending job `failed` with `restore` through `hoard_fail_packs_restored()`, since the backup holds no original, and its writers see the same words.

**The pack file (D-261222-553).** `<id>-pack-<pack name>-v<pipeline>.bin`, beside the three files, starts with a RIFF-style header, `HMAP`, its length and a format byte, so the backup's whole-file check, which today knows only WebP, reads its length as it reads a WebP's. Its index gives each tile's offset and length ([Appendix F](#appendix-f-measured-numbers) has its layout). The image row's `map_width` and `map_height` fix the levels, their sizes and their tile counts, at most 320 tiles. `readPackIndex()` checks the index whole when the pack is joined and again before the first tile is served: every count as the row's sizes give it, every length positive, the offsets in order with no gap, and the end equal to `pack_bytes` and to the file's size, since the children that wrote the tiles decoded a hostile file. The file is written, synced and named before `hoard_finish_pack()` commits, so a crash leaves at most a pack no row names, which is an orphan the sweep deletes. `recognize.ts`, `image_files_gone`, `hoard_files_gone()`, the mover, the sweeps, the backup and its restore all learn the pack, and the tests inject a failure at each step. 4b's reuse holds: the same bytes in the same budget answer the stored image, and an image that has no pack, or whose job failed for any reason but `detail`, added again as a DMs' map, starts a pending job in place through `hoard_start_pack()`, so one picture never has two rows.

**The decoder's memory (D-261222-504).** Each step runs in a fresh child, so the gate's 450 MiB holds for every step, and CI runs the largest turned level in a 450 MiB cgroup within 30 seconds (FABLE-46): in two passes over 4b's whole limit matrix in the app's 1,024 MiB container, the memory the gate counts peaked at 383 MiB in 4b's three files, 300 MiB in a copy and 310 MiB in a level, and the slowest step took 11.8 seconds ([Appendix F](#appendix-f-measured-numbers)). A level maps its copy, so its resident peak reached 548 MiB, up to 300 MiB of it the copy's clean file pages, which the kernel reclaims and the gate leaves out as milestone 5 counts it. 4b's next job starts a fresh child too, since the child ends after each pack step, as one kept across eight maps held 327 MiB at rest and peaked at 630 MiB.

**Serving (D-261222-554).** A tile's address carries its pack's name, `.../tiles/<pack name>/<level>/<col>/<row>`, so a pack made again is a new address. The tile route needs a use of part `map` of the image that the viewer reads, or a writer of the image's budget with no preview, so a picture shown small in a party page's body never serves the tiles of a DMs' map. It then reads the tile's slice of the pack through the checked index, kept in memory for the 64 packs read last and keyed by the pack's name, and streams it with 4b's headers: `private, max-age=31536000, immutable`, `image/webp`, `nosniff`, CORP same-origin, a sandboxing CSP and `Vary: Cookie`, `no-store` when previewed. Every miss, a pack name not the row's, a level, column or row outside the pack and a pack not yet made included, answers the one `404` with `no-store`. Tiles count on `images:read`, 3,000 a minute a session, against which a phone's full view of 15 to 30 tiles is small (D-261222-525).

**Map and cover (D-261222-518).** A page with a map shows it under the title where a Map page showed its whole cover. Its cover stays its own, for a crest or a view in lists, and a Map page with no cover draws its map's small file in lists, previews and the `@` menu, from the projection as a cover is. A page of another type keeps its map after **Change type**, and only Map pages offer **Add the map**, so no change of type loses a map or its pins (D-261222-528). Replacing a map keeps its pins, paths and scale at their fractions, and the sheet warns when the new map's shape differs.

### 5.3 Pan and zoom

The viewer is Hoard's own, in the page's DOM, with no new dependency (D-261222-505): a stage that clips a layer moved by one CSS `transform`, the levels' tiles as `<img decoding="async">` inside it, the pins as buttons and the paths as one SVG over it, drawn at screen positions so their size never scales with the map. The camera is a scale and an offset, as RaccoonVTT's `camera.ts` keeps one: a pinch keeps the points under both fingers fixed from the moment the second touches, a wheel zooms about the pointer by `exp(-delta × 0.002)` and a trackpad pinch, which arrives as a wheel with Ctrl, by 0.01, and the camera keeps 64 px of the map on screen. Zoom runs from the whole map fitted in the stage to 2 screen pixels for each pixel of the deepest level.

- **What loads (D-261222-557).** At each zoom the stage draws the smallest level whose pixels cover the screen's device pixels: the phone file, then the full file, then the pack's half level, then its base. The full file sits under every view as soon as it loads, so a deeper level fills in over it and the map never shows a blank square. Only tiles in the view and one ring around it load. At most 64 tiles are drawn in the view, and a window that would need more draws the next coarser level, so a 5K or 6K screen at the base level's own size shows the half level. At most 32 tiles outside the view stay decoded, the oldest dropped first. So a device holds at most 96 decoded tiles, about 96 MiB, whatever its screen and the map ([Appendix F](#appendix-f-measured-numbers)).
- **Touch (D-261222-506).** In the full-screen viewer one finger pans, two pinch and pan, a double tap zooms in by 2 at the tap, and a two-finger tap zooms out. The viewer is a fixed overlay over the page, sets `touch-action: none` and stops Safari's page pinch with its `gesture` events, inside itself alone. While the page itself is zoomed by the browser, a pinch goes to the browser, so a reader can always zoom back out.
- **Mouse, trackpad and keyboard.** A drag pans. In the full-screen viewer the wheel zooms about the pointer. Over a map in the page a plain wheel scrolls the page, and Ctrl or Cmd with the wheel zooms the map, as does a trackpad pinch, which arrives as a wheel with Ctrl, so the page never traps a scroll. The stage is one tab stop, named "Map: World map" with its keys described: the arrow keys pan by a tenth of the view, with Shift by half, `+` and `-` zoom about the center by 1.25, `0` fits the map, `]` and `[` move to the next and previous pin in view, top to bottom and left to right, and Enter opens the pin's card. **Zoom in**, **Zoom out** and **Fit** are 44 px buttons at the stage's corner for everyone without a pinch or a wheel.
- **Placing by keyboard (D-261222-558).** While placing a pin, drawing a path or setting the scale, a cross marks the stage's center: the arrow keys move the map under it, and Enter marks the point under the cross, a pin's place, a path's next point or one end of the scale. Backspace takes back a path's last point, Enter on the last point again or **Done** ends the path, and Escape cancels. On a chosen path or the scale, `]` and `[` move among its points, Enter picks one, the arrows move it and Enter sets it. Paths and the scale are in the **Pins** list beside pins, each with its points to pick.
- **Phones (D-261222-506).** On a coarse pointer the page shows its map as a still picture fitted to the column with its pins, which one tap opens in the full-screen viewer, where every gesture works and **Done** returns. So the page scrolls as any page does, and only the full-screen viewer takes a pinch. On a fine pointer the map pans and zooms in place by mouse and trackpad only, 70% of the window's height, with **Full screen** beside the zoom buttons. An **Open beside** column, laid out as on a phone, shows the still picture too.
- **Interface size.** The stage cancels the root's zoom with `zoom: calc(1 / var(--hoard-ui))`, so its pointer math works in CSS pixels as RaccoonVTT's canvas does, and draws its pins, labels and buttons at their sizes times `--hoard-ui`, so 130% gives larger pins and labels. Milestone 6's D-261222-230 holds everywhere else.
- **Many pins (D-261222-548).** At most 300 marks are in the page at once, drawn from those in view. Past that, pins that sit close together on screen show as one 44 px button with their count, "12 pins", which zooms in while that separates them. At the closest zoom, or for pins in one place, it opens their list instead. The chosen pin and a pin being moved never join a count button.
- **Reduced motion** turns every animated zoom and fly-to into a jump. A screen reader hears "World map, zoom 50%, 12 pins in view" from a polite status after each change, at most once a second, and the **Pins** list (section 8) gives every pin the viewer reads in words.

### 5.4 Pins

A DM places a pin with **Add pin**: the pin follows the middle of the view with a crosshair, which a drag or the arrow keys move under it, and **Place here** sets it, or a tap on the map places it at once on a fine pointer. The pin's card opens to name it: a label, a link to a page or another map from the `[[` picker (pages the writer reads), an icon from 24 and a color from 8 (D-261222-519). A new DM pin starts as **Only you** (D-261222-508). The writer drags a pin to move it, or picks **Move** in its card and places it again, which a keyboard user does with the arrows, and the move is written when the pin is let go, never while it moves.

A pin shows its icon on a marker whose shape names its kind, a teardrop for a DM pin and a circle for a member's own, with a 2 px outline at 3:1 against any map, so neither the kind nor the color stands alone. For its writers a DM pin also carries its audience's badge, a lock for **Only you**, an eye for the party, an eye with a dot for chosen players and a chain for **Whoever can open**, as ux-pass.md's rule 1 asks, and the card names it in words. A label shows beside its pin once the map is drawn at a quarter of its base or more, on hover and focus always, and always while **Labels** is on in the map's menu, one line with an ellipsis after 24 characters (D-261222-520). The marker is 28 px with a 44 px target.

Tapping a pin opens its card, a sheet on a phone and a popover from 640 px: the label or the target's title, the target's type and cover, **Open** (a map opens in place of this one, with **Back to World map**), and for its writers **Edit**, **Move**, **Who sees this…** and **Delete**. A pin linked to a page its reader cannot open does not exist for them: no marker, no label, no gap in the order of `]` and `[`, no count. Its writers keep it, with "The page this pin opens isn't available." in place of **Open**, alike for a page hidden from them and one deleted for good, and every write but **Open**. A pin with no label keeps its link until it has one: clearing the link answers `400 invalid_body`, and the card asks for a label first. A member links a page from at most one own pin a map (D-261222-542), so a second answers `409 map_pin_exists` with "You already have a pin for this page here." and the card offers that pin. **Who sees this…** opens milestone 4's picker with the pin's choices, and under every choice of a linked pin the line "Players see this pin only if they can also open The Docks.", and under every choice on a map the party does not read "Only those who can open this map see it."

**Delete** commits at once, with **Undo** in its toast for 10 seconds, which places the pin again with a new ID as **Only you** for a DM pin and **Only me** for an own pin, and says so: "Put back as Only you." History rows and checklist items go with the deleted pin, so the pin put back starts narrow and widens only through the audience route (D-261222-540). A pin whose page is gone comes back as its label alone, since its writer holds no page to send, and a pin with neither gets no **Undo**.

**A named target is read first (D-261222-567).** A write that names a target, the present one included, answers `400 target_refused` unless its writer reads that page now, before the route compares it with the stored link and before the one-pin-a-page rule. So setting a pin's link to the page it already names tells its writer nothing about whether that page is hidden or deleted. An edit that names no target goes on working on a pin whose page its writer no longer reads.

**A change of link is a change of audience (D-261222-538).** Who reads a pin follows its link, so setting, changing or clearing a link goes through the audience route as a change of the pin's audience, with its confirm, its history and its `revealed`, unless the pin is **Only you** or **Only me**. The confirm names the pin's own audience and never a difference, since a difference would tell its writer who reads a page hidden from them, and whether it appears would too: "Everyone in the party who can open this map and its page will see this pin." A DM's confirm also names the members who newly see the pin, only when the old link and the new one are each none or a page that DM reads. The history row records "Pin The Docks: link changed" and never who gained the pin.

### 5.5 Place on a map

Every page's menu has **Place on a map** for anyone who may place a pin on some map: a DM, and a Player on any map they read (D-261222-516). It opens a sheet of the maps the person can place on, by title with their small files, with a search field from 10 maps up, then opens the chosen map in placing mode with the pin linked to the page, its icon from the page's type, and the words "Place The Docks on World map. Move the map under the pin, then Place here." A DM's pin starts as **Only you**, a Player's as their last note choice. **Linked from** on the page then lists "Pin on World map" for each pin its viewer reads that links it, which opens the map centered on the pin, so a place leads to its map as its map leads to it. It shows the first 50 such pins with the count of those its viewer reads, "Pins on maps (240)", and **Show all** reads the rest in pages (D-261222-549).

### 5.6 Players' own pins

A Player places their own pins, with **Add pin** on any map they read and **Place on a map** from any page they read, and writes them alone (D-261222-517). Their audiences are a note's: **Only me** ("Only me. Not even the DM sees this."), **Me and the DM**, **The party** and chosen players, starting at their last note choice in the campaign from `note_choices`, which each change of a pin's audience updates as a note's does, and a pin's picker says "Only those who can open this map see it." on a map the party does not read. Others see "Bree's pin" in the card and "Your pin" for its owner. A Viewer places none, as they write no notes (D-261222-226). A Player made a Viewer still reads their own pins and writes none, and a Player made a DM keeps their own pins and writes them, as milestone 6 keeps a promoted DM's notes. A DM never changes an own pin's text, place or audience. Own pins keep no history (D-261222-208) and count against their owner's caps, 100 a map and 1,000 a campaign over the maps the member reads now, and 3,000 a campaign over every map.

**Its owner's map (D-261222-534, D-261222-535).** Others read an own pin only while its owner still reads its map, so no pin stays on a map its owner cannot open. When a DM hides a map from Bree, her pins leave every other screen at once, which hints to Cal that she lost the map. That is a difference from milestone 6's notes, which stay on a page hidden from their author, and it follows from the next rule: a map deleted for good takes every own pin on it. The box that deletes a map always says "Players' pins on this map are deleted too." with no count, since a count would take in pins only their owners read. A pin on a map hidden from its owner counts in neither of those caps, so there a hidden map and a deleted one look alike to its owner. Any hiding can leave a member past 1,000 own pins in a campaign, a DM's or another Player's who hides their own map, so a ceiling bounds what a member stores: 3,000 own pins **placed** in the campaign and not removed by the member, counted in `map_pins_placed` and kept through a departure until the seat ends (D-261222-564). It falls only when the member removes a pin of theirs, or deletes an owned map of theirs with their pins on it, which they see go. A map hidden, shown again or deleted by someone else, and a DM's take-down, never move it, so a hidden map and a deleted one give the same answer, and nothing counts pins their owner cannot read. At the ceiling a placement answers `409 map_pin_limit` with "You've placed 3,000 pins in this campaign. Remove some of yours to place more."

A member whose pins sit on maps hidden from them cannot remove those, so the DMs have the way out: **Let them place more pins**, in a member's menu in Members, sets that member's count to `least(3000, greatest(their pins on the maps they read now, their pins that exist - 3000))`, both read in one statement under the count's row lock. It deletes nothing, shows no number and refuses nothing. A seat holds at most 6,000 own pins: their pins less their count never pass 3,000, since a placement leaves that difference alone, a removal or another's deletion only lowers it, and the reset leaves it at 3,000 or less. A map hidden and one deleted answer alike after it while at most 3,000 of the member's pins stand on maps hidden from them, since the reset then gives the pins on the maps they read in both cases. Past that the two can differ in what the member may place next, which needs an earlier reset and a DM's press, and Appendix K and the assurance case say so. The member learns nothing until they place a pin. One way out is enough for a case this rare, so a member's own removal of all their pins at once is not offered: it would throw away the pins they can use. 100 a map still holds, and a map already past a lowered cap keeps its pins and refuses new ones. Section 7 gives the most rows and bytes these allow.

**Take it down (D-261222-539).** A DM removes a member's shared pin they read with **Take it down** in its card. `hoard_take_down_pin()` makes it its owner's **Only me**, marked with `taken_down_at`, so the DMs and every other reader lose it at once and its owner keeps it, with "A DM took this pin down. Only you can see it." in its card. The DM gets **Undo** in the toast's few seconds, through `hoard_undo_take_down_pin()`, while the pin is unchanged since. After that no DM reads it again unless its owner shares it, which clears the mark. Pins differ from milestone 6's take-down of notes in two ways: a pin has no trash, so it stays on the map as its owner's only-me pin, and no DM restores it later.

### 5.7 Scale, paths and travel time

**The scale (D-261222-514).** A DM picks **Set scale** in the map's menu: two handles appear on the map with a line between them, the DM drags each to the ends of a distance they know, a scale bar or two towns, and types it in miles or feet. One scale a map. Its two points and its distance go to the map's writers alone, since the points can be two places the DM knows, and every other reader gets only the map's width in miles or feet, `{unit, perWidth}`, rounded to 6 significant digits, which gives every length a reader measures and no place. A map with no scale shows no distances, with "Set the map's scale to see distances." for its writers.

**Paths (D-261222-513).** A DM picks **Draw path** and taps points along the way, each tap a point with the running length beside the last, **Undo point** taking one back, and taps the last point again or **Done** to finish. A path has a label, a color and a solid, dashed or dotted line, so its style, not its color alone, tells two paths apart, and starts as **Only you**. Its card shows its length and travel times, and its writers **Edit**, **Who sees this…** and **Delete**. Points are dragged to change a path, and the change is written when let go.

**Travel time (D-261222-515)** follows SRD 5.2.1's Travel Pace table: slow 2 miles an hour and 18 a day, normal 3 and 24, fast 4 and 30. A path's card shows, for each pace, **On foot or by wagon**, since the SRD has travelers in wagons choose a pace as normal, and **On horseback, with one hour at a gallop each day**, which adds a day's one hour at twice the pace, the SRD's burst that a mount can take before it needs a rest. Every reader's length comes from one calculation, the map's writers included (D-261222-566): the sum of the path's segments times `perWidth` at 6 significant digits, rounded to 5 significant digits before anything is shown or timed. So a writer and a Player see the same length and the same times, and a calibrated length of up to 5 digits comes back exactly as the DM typed it, at the smallest and the largest scales alike, since the ratio's error stays under half a step of the fifth digit. A time is whole days by the day's distance, then the rest in hours rounded up, worked in integers on the rounded length so a rest of exactly zero takes no hours, and a rest of 8 hours or more counts as one more day, so no longer path ever shows a shorter time. A time under an hour at that pace shows in minutes, rounded up, so a path of any positive length takes at least a minute, and a path measured in feet shows minutes at 200, 300 and 400 feet a minute. The card's caption is "A day's travel is 18, 24 or 30 miles." The DM picks the pace in play, since terrain and roads are the DM's call. [Appendix J](#appendix-j-travel-times) has the table and a worked path.

**Measure (D-261222-521)** is for every reader of a map with a scale: tap points as a path is drawn, or mark them by keyboard, read the length and the travel times, and close it. It writes nothing and leaves the device.

### 5.8 Live maps

Pins, paths and the scale are rows, not live documents (D-261222-511). Each write is a hold of its map on the campaign's executor: the route reads its caller's role, then the hold runs the write's transaction, which sets `hoard.hold`, takes the map's lock, checks the caps and reads a new target under the writer's scope, and after its commit, still inside the hold, sends `marks` to the views that changed. Every other route and job that writes what a mark's reading depends on sets `hoard.hold` too, and sends its own marks or has none to send: the holds below, a campaign's creation, the purge, the sweeps, the pack job and an account's deletion.

**Reading the set (D-261222-544).** `opened` for a page with a map carries only the map's own facts: its image and levels, its scale as section 5.7 shapes it for that viewer, the viewer's right to place pins, whether the campaign is archived, and whether this socket's view of the map was admitted (below). The marks come over HTTP from `GET .../maps/:pageId/marks`, pins by ID and then paths by ID after a cursor (`id > cursor`), in pages of at most 500 marks and 256 KiB, so a cursor naming a mark the viewer cannot read and one deleted behave the same. Each page counts in the request limiter's 600 a minute a session and takes one of the server's map read connections, given back after the page, and a page that waited 10 seconds for one answers `503 busy`. On a `429` the tab waits the time it names, on `503 busy` a random 1 to 5 seconds, then goes on from its cursor. The read follows milestone 7's rules for its live log ([m7-sessions.md section 5.6](m7-sessions.md#56-the-log-live)) by name. A tab with a socket sends its first read after `opened`. A removed ID leaves the screen at once, and no page of a read that was out brings it back. Other changes wait in a buffer of 500 until the whole set is in, then apply over it. A `reset` clears the drawn marks at once and reads again, and the tab drops every page of a read that began before it. A reconnect or a full buffer reads again too, and clears the drawn marks when the first page arrives or the read fails, so a weak link does not blank the map at each reconnect. At every cap with every seat held, 104,900 pins on one map, a DM reads 80,050 marks in 161 pages in 2.5 seconds on a busy machine, at 500 members with no seat held 37,550 in 77 pages in at most 1.3 seconds and a Player 12,604 in 27 pages in at most 1 second, and at the default 50 members a DM 3,875 and a Player 1,317 marks in under 0.15 seconds ([Appendix F](#appendix-f-measured-numbers)).

**Marks read again each hour (D-261222-547).** Each tab reads its set again at a random minute of each hour, by the reconnect's rule and so without clearing the screen, and at once on becoming visible when that read is overdue. So a mark that a wrong hold left on a screen has an end, and the server keeps nothing for it.

**Map views (D-261222-573).** A **view** is an account with its preview on one map, shared by that account's sockets on the map, and the server counts distinct views. Every socket may always hold one map view, and another is admitted only while distinct views stay at 400 or fewer. At each way in, a socket's arrival, its first view, a preview's change and a move, while distinct views pass 400 the server closes the newest view whose every socket holds another view too, on all of those sockets, and never one that some socket holds as its only one. One always exists, since milestone 5's 400 sockets hold at most 400 views that are some socket's only one. The closed view's `marks` still waiting in a running hold are dropped, since that view may be another campaign's. So the server holds at most 400 views, the number measured, and two maps side by side in Sessions' columns each draw their pins while the server has room. A map page whose view was not admitted, or was closed, shows the picture with **Show pins here**, which moves one of the socket's views to it, the one it opened last. The page it leaves takes its marks off the screen at once and stays open and live, with **Show pins here** of its own. A view also closes with its page.

**Changes (D-261222-545).** `marks` carries changes, `reset` and the archive's flag, nothing else. For a hold, `hoard_marks_affected()`, a definer read with no policy, returns the IDs of the pins and paths on open maps that the write can affect:
- the pins and paths the write names,
- every pin that links a page whose readers, trash, shown name, type or cover the write changes, and every pin that links a page that an account's deletion, a pass or the purge removes or passes to the DMs,
- every own pin of an account that joins, leaves, changes role or is deleted, and every pin and path whose reader list, read through the current Players, holds only accounts the write changes, since no form names a reader and only a list that empties of current Players changes a form (D-261222-569). A name kept for a cleanup still open counts for nothing here, as in the form, so a list of a leaver and a name already gone empties with the leave (D-261223-44),
- for the purge, read before it runs, every pin that links a page in the trash and the departed accounts' own pins.

For each view with such a map open, the hold reads those IDs alone under the view's policies with a limit of 501 and no order, so the read stops at its 501st mark, once on the state before the write and once after the commit, keeps an ID and an 8-byte keyed hash of each mark's form in ID order in one buffer a view between the two, and sends the difference, `put` for each mark new or changed in that view's form and `remove` for each gone, or nothing at all when there is none. A role change, a removal or a leave reads for each view only what P can let it read: the changed accounts' own pins and, of the pins and paths whose lists' current Players are only changed accounts, every one for a DM and the view's own for anyone else, where a view's own are its viewer's, so a DM's preview of a Player reads that Player's pins. After the commit it reads the accounts' pins and the IDs it read before, since a list the change empties falls back to the DMs and widens nothing (D-261222-570). A hold of the campaign writes first and has its views read the state before on the map read pool while its transaction stays open, as a map's own change does below, since its write, a pass and the first 2,000 rows of the account's reader lists among it, can take seconds (D-261222-576). `reset` goes only to a view whose own role, seat or reading of the map changed, the previews of a changed account among them, and to a view whose read failed in the hold, after the commit, so a write never aborts for a read and nothing goes out when it rolls back (D-261222-574). A guard bounds the reads for faults: a hold stops reading views after the first read that fails by time or by connection, the pool's wedge the guard is for, or after 30 seconds of reads on one clock over both phases. A read that fails by an error of its own gets its view a `reset` and the other views go on. After the commit each view without a completed comparison gets `reset`, one read only before the write included. Late answers are dropped and not waited for. Ordinary holds stay far inside it, the longest at the caps 12 to 14.5 seconds in all. A `reset` carries the map's facts again, `map`, `scale`, `canPlace` and `archived`. A view whose map's facts cannot be read after the commit either gets `reset` without them: the tab clears the marks and opens the page again, as after a reconnect, and its `opened` brings the facts. A view whose right to write the map changed without a `reset`, a DM's when a leaver's map passes to the DMs, gets `map` and `scale` again. An archive or a reopen sends `archived` alone, and the tab shows every mark read-only while it holds, so `canPlace` and a mark's `canEdit` leave the archive out. They leave the trash out too: a map in the trash is read-only by the page's own `mode`, so a **Restore**, whose hold sends only the pins of owners who lost or gained the map, leaves them right. A map closed under a reader by `gone` takes its marks with it.

**Names, covers and joins (D-261222-575).** A route keeps the widest hold any milestone gives it, and 7b adds its recheck of map views inside that hold and never lowers it. So a real name's hide keeps main's narrowing hold of the campaign, **Change type** keeps milestone 6's narrowing hold of the page, and a write of a page's title, type, real name or either cover that holds less, every route that adds or drops a cover's use included, such as removing a cover or deleting an image that is one, runs as that page's hold when a pin links the page. Each view gets the new form of the linking pins it reads. A map set, replaced or removed on a Map page with no cover counts as a cover's write, since such a page shows its map's small file wherever a cover shows, so the pins that link the page get their new form too, and the outside count moves for it as for a cover. A page no pin links is written under the hold its route already takes, or none, and its transaction sets `hoard.hold` all the same, and after it commits the executor looks again and sends `put` if a pin links the page now. **Duplicate** of a map is a hold with no reads, since nobody has the copy open. A display name's write is one transaction for all the account's campaigns, which sets `hoard.hold`. After its commit each campaign's executor runs one task that reads the forms of the account's pins and sends `put` to the views that read them, so a view opened later, or a join between the write and a campaign's task, reads the new name. A join or a rejoin is a campaign hold that reads the account's own pins before and after and the pins that link the pages its pass removes. A first join reads nothing, since the account has no pin there.

**One change with many marks (D-261222-546).** A member links a page from one own pin a map (D-261222-542), so one page's change touches on one map at most a pin for each seat, the DMs' 500 and the 5,000 passed ones, 6,500 at 500 members with every seat held. A view that reads more than 500 affected marks instead has Postgres count them and sum a 60-bit hash of their forms and nothing else, read under the view's policies and keyed by a random value the hold draws for itself, before and after, and gets `reset` when the count or the sum differs and nothing when both are equal. So the server's one thread builds no form it does not send. Otherwise a message holds at most 500 changes and splits at milestone 5's 1 MiB frame. At 500 members with no seat held and 400 views on one map, a pin's hold read the views twice in 0.9 to 1.6 seconds, a page's reveal linked by about 600 pins in 3.2 seconds, and a role change of a Player named alone in 12,450 lists in 4.2 seconds, while the campaign's other tasks waited. At every cap with every seat held, on a machine whose other work kept a pin's hold at 2.5 to 5.4 seconds, a page's reveal that 6,044 pins link, 5,000 of them passed, took 12 to 14.5 seconds, and a leave of a Player named alone in 13,034 lists 8.7 seconds, with every list rewritten in its transaction. Both are longer than the gate below allows a change made in play, and it allows them ([Appendix F](#appendix-f-measured-numbers)).

**How long a hold may take (D-261223-33).** A change of a map or a pin that people make in play stays under 5 seconds at every cap. A leave, a removal, a role change, a deletion, the purge, showing or hiding a page that thousands of passed pins link, and a request of **Delete these pins** at its 5,000 may take longer at the caps: Appendix F gives the measured figures with the load they were taken at, and no single statement may take more than 15 of the pool's 30 seconds, which a test at the caps checks. Meanwhile that campaign's other writes wait, and past 10 seconds its other holds answer `busy`, as milestone 5's queue has them, so nobody's words are lost and the tab retries. Another campaign meets it only at the 3 holds that may keep a transaction open: a fourth such hold waits for a place before it begins, with its own campaign's executor free for that campaign's other tasks meanwhile. A first join reads nothing and takes no place. The guard above ends every hold's reads within 30 seconds of a fault. If those longer holds ever matter, the first thing to try is reading each big view's after state first, against a snapshot of the state before, so only a view that reads more than 500 affected marks both before and after takes the count and sum.

**A map's own audience, readers or trash (D-261222-560).** Others read a member's own pin only while its owner reads the map, so such a change can move every own pin on it. The hold writes, and with its transaction still open `hoard_map_owners()` gives the owners of shared own pins who read the map, read inside the transaction before the write and after it. Each view that keeps the map then reads the pins of the owners who lost it, on the map read pool, which still sees the state before the commit, and gets `remove` for each. The hold commits, and each such view reads the pins of the owners who gained it and gets `put` for each. A view that reads more than 500 of either gets `reset`, and one that reads none gets nothing. Views that lose the map get `gone`, and views whose account gains it had none and read nothing. So the rule has one copy, the policies', and no set can differ from what the write did. No timeout ends the open transaction meanwhile ([section 6](#6-locks-and-races), item 8), and at most 3 such holds on the server keep one open at a time. At every cap with every seat held, the world map narrowed for half its Players held the campaign 2.9 seconds with 400 views on 4 connections, and three such holds at once, one in each of three campaigns and sharing the server's 400 views, 3.5 seconds, while a pin's hold took 3.2 to 4.6 seconds on the busy machine. At 500 members with no seat held it took 2.5 to 4.1 seconds, and at the default 50 members 0.8 to 1.3 seconds ([Appendix F](#appendix-f-measured-numbers)).

**The map read pool (D-261222-568).** Map reads have a pool of their own of 4 connections beside the app's 10, so the app's role holds 14, and the container's database connections go from milestone 5's 22, its owner pool and short-lived clients among them, to 26. Holds' reads go first, then the marks route's pages, each kind taking turns between campaigns, and each gives its connection back after each view or page. So a campaign whose views all read their sets again slows its own reads, not another campaign's. At most 3 holds on the server keep a transaction open for map reads at a time, so while they read they hold at most 3 of the app's 10 connections, and a fourth waits before it begins. A hold's buffers take at most 24 bytes a mark and 501 marks a view: about 4.6 MiB for the server's 400 views. Milestone 5's memory table gains the row and the 4 connections' socket buffers, 0.5 MiB, and counts the app's role's 14 connections within the container's 26, as docs/operations.md does.

| Write | Hold | What the marks recheck does |
| --- | --- | --- |
| A pin or path placed, changed, moved, deleted, taken down or put back, the scale set or removed | The map | Each view gets the mark's new form or its `remove`, and the scale in its own form |
| A pin's or path's audience or link changed | The map | The same, and 5b's `revealed` for a widening |
| A page's audience narrowed or widened, **Hide again**, **Reveal now**, a trash or **Restore** of a page that pins link | The page | Each view on a map with pins linking it gets the difference |
| The same for a map | The map | Views that keep the map get `remove` for the pins of owners who lost it and `put` for those of owners who gained it, and views that lose it get `gone` |
| A map set, replaced or removed | The page, narrowing when the map is replaced or removed, since its readers lose the old image's use | Each view gets `map` with the new image's facts, or null, and the pins and paths keep their fractions. On a Map page with no cover, each view on a map with pins linking the page also gets their new form, as for a cover's write |
| A title, type, real name or cover written, of a page that pins link | The hold its route takes already, main's campaign hold for a real name's hide and milestone 6's page hold for **Change type**, both narrowing, else the page | Each view gets the new form of the linking pins it reads |
| The same of a page no pin links | The hold its route takes already, or none, with `hoard.hold` set | After the commit the executor looks again and sends `put` if a pin links the page now |
| A display name written | One transaction, then one task in each campaign | Each view that reads the account's pins gets their new form |
| **Duplicate** of a map | The new page | Nothing: nobody has the copy open |
| **Delete now** of a page that pins link, the purge | The page, the campaign for the purge | Their writers' pins turn `{gone: true}`, and other views get `remove` |
| A join or a rejoin | The campaign | Each view gets the difference for the account's own pins and for the pins linking the pages its pass removes. A first join reads nothing |
| A role change, a removal, a leave, a handover | The campaign | The changed account's views get `reset` or close, and every other view gets the difference for that account's own pins and for the pins and paths whose lists' current Players are only changed accounts, and `map` and `scale` where its right to write the map changed |
| A batch of a reader cleanup after a leave | None, with `hoard.hold` set | Nothing: every reader of a list already reads it through the current Players, so no view's read changes (D-261223-44) |
| An archive and a reopen | The campaign | `archived` to each view, never `reset` |
| An account deleted | Each campaign where it holds a seat, as a member or by a departure's row | As a departure, then its pins pass, and the pins that link any page the deletion or the pass removes, its Journal and only-me pages and its trash, turn `{gone: true}` for their writers and `remove` for other views |
| **Preview as** started or ended | None | The tab reads the set again as the preview, or back |
| A write no hold made | None | Each campaign's minute task sends `reset` to every open map view |

A pack made or failed moves no hold: an open map asks for its facts as section 5.2 has it.

**Writes no hold made (D-261222-561).** Appendix E's trigger raises one count for the whole server, the one row of `mark_outside_writes`, at every change to an input that P or a mark's form reads, only when the transaction has not set `hoard.hold`: the map rows, a page's owner, audience, readers, trash and take-down while it holds marks or a pin links it, its title, type, real name and covers while a pin links it, a use of part `map` always, on its own page and on the pages that link it, a member's role, a departure's row, and the display name of an account that owns pins. An update counts only when such a column changed, and a transaction raises the count once, so an operator's statement over thousands of rows updates the one row once. Every hold, every route that sends its own marks and every job that writes them sets `hoard.hold`, so what moves the count is the operator's own work on the database, or a route that forgot its hold. Each minute each campaign's executor runs one task that reads the count and, when it differs from the value the campaign noted, sends `reset` to every open map view of the campaign and notes the new value. The executor notes the value before it answers the campaign's first map view `opened`, so the first check clears nothing. So within a minute of an outside write every open map view on the server reads its set again, and an outside revocation reaches every open map within the minute milestone 5 promises. A `reset` tells only that the operator wrote something somewhere on the server, nothing about any campaign, mark or audience. The row keeps the name of the table that moved it last for the warn line, and no ID. Its read took under 3 ms at every size ([Appendix F](#appendix-f-measured-numbers)).

### 5.9 History, sessions and previews

A DM pin's and a path's every change of audience, a change of a pin's link among them, is a row of `reveals` with item `pin` or `path`, so **History** on the map lists "Pin The Docks shared with the party", and **Who knows what** lists the DM pins and paths each Player reads on each DM map they read, built in the projection (D-261222-522). Own pins stay out of history, **Who knows what** and **Save for Session 12**, as milestone 6's items do. The map's pins and paths keep their own newest 500 changes, apart from the page's own 500, since the trim's `seq` is one number the page's rows share: `hoard_trim_history()` trims by rank within each group (D-261222-543). Milestone 7's **Save for Session 12** appears in every DM pin's and path's **Reveal…** panel, as in every other, and the audience module ticks the item when a reveal makes it. `widens()`, `narrows()`, `hoard_new_for_you()` and the history words learn `linked`.

**New for you (D-261222-541).** A widening that gives a member a DM pin or path they did not read sends 5b's `revealed` for the map, "New for you: World map", and milestone 6's **New for you** lists "A pin on World map · Revealed to the party" from its `reveals` row. A change of link admits readers with no widening of the audience, and its `reveals` row, `link_changed`, holds the same readers on both sides, so `hoard_new_for_you()` counts it as a widening to every viewer the pin's audience admits: a DM pin's entry carries the newest of its audience's widenings and its link's changes, and a member who gains the pin by a moved link never sees the reveal's older date or no entry at all. The cost is that a member who read the pin all along sees it as new again at a change of link, which they see on the map anyway, since the row cannot say who gained it (D-261222-538, FABLE-79). A shared own pin is news through milestone 6's shares table, `item_shares.pin_id`, as a shared note is: left out of previews and removed by a narrowing. A row is written at an own pin's insert and at a change of its audience, readers or link, since a new link can reach new readers, each judged by who reads the pin under P just before and just after the write. A pin reaches the whole party when a Viewer would read it under P: the pin, its map and its link, if any, are all `party`, and none is in the trash. A map or a linked page narrows and widens with no write of the pin, so a write first brings its rows into step: any row whose readers did not all read the pin just before the write gives way to rows with its date for those of them who did. So a `party` row found while the pin did not reach the whole party gives each Player who read the pin just before a `reader` row with its date and goes, and a `reader` row whose recipient did not read the pin just before goes. Then a write after which the pin reaches the whole party and did not before writes one `party` row with its time. One after which it no longer does and did before gives each Player who still reads it a `reader` row with the `party` row's date, then deletes the `party` row, and with no `party` row it writes nothing. Any other write gives a `reader` row with its time to each reader it reaches who did not read the pin just before, and an insert is judged by the state after it alone. A reader's date is the earliest row they read, so an old reader keeps theirs, a Viewer or a new reader takes the new one, and a notice goes only to those for whom the new row is the earliest. No policy changes for this, since only a Player ever reads a pin as a chosen reader and a Viewer reads exactly what the whole party reads (OPUS-65, ASTRA-57, ASTRA-59, OPUS-82, FABLE-80, Appendix I). A reader cleanup's batch writes no row and sends no notice, since it changes nobody's reading, and the share trigger returns at once when the batch's `hoard.forgetting` is set. The purge's backstop deletes a pin's row once its recipient no longer reads the pin under P. A pin that appears because its page or its map was shown adds no entry of its own, since the page is the news: the list leaves out a pin's entry when its page or its map last widened to that viewer after the pin did, so no older date tells them the pin was there before. The list shows a pin only while the viewer reads it under P.

**Preview as** reads the map, its tiles and its marks as the previewed Player or the party, through `withReadOnlyScope()` and the tiles' `preview` query, and shows no own pin of theirs that is only me and no pin the DM does not read without the preview.

### 5.10 Duplicate, the trash and departures

**Duplicate** of a page with a map copies its map use, its DM pins and paths, each starting as **Only you**, and its scale. A copied pin keeps its link only where the copier reads the target, else it keeps its label, or goes when it has none, as milestone 4's copies start narrow (D-261222-523). No member's own pin is copied. A map in the trash reads only to its writers, so its pins and paths go with it for everyone else, and come back with **Restore**. Nothing is written on a map in the trash. **Delete now** and the purge delete the map's pins, own pins among them, its paths and scale with its page, and the map's use, whose image the sweep takes after 48 hours. A page that pins link, deleted for good, leaves those pins with their writers alone (section 1). A campaign's deletion takes everything with it, whichever of a pin's map and its target goes first.

**Departures (D-261222-534, D-261222-536).** While a departure's row holds the leaver's seat, the leaver counts as reading the party's maps and their own, so their shared pins there stay up, and their pins on chosen maps leave at once, since a chosen map's list counts its owner only while they are a Player now, whether or not their reader cleanup has taken their name out yet (D-261223-44). The row alone decides, with no clock and no `freed_at`, so what others read never changes between the row's 30 days or a freed seat and the purge that deletes it. The seat ends in the transaction that deletes the row, the purge's, a freed seat's rejoin's, an account's deletion's or `finish-restore`'s, each under the campaign's lock as milestone 6 has them, and in that same transaction `hoard_pass_to_dms()` passes the leaver's own pages first and then calls `hoard_pass_map_pins()` with the maps that were theirs, so `own_maps` is never empty while those maps still count as theirs. `finish-restore` deletes again an account deleted after the backup before the server starts, so no map view is open to hear of it. A member back inside a held seat deletes the row too and passes nothing, since they hold their pins again. A pin passes to the DMs, its owner cleared and its audience kept, only when it is shared, not taken down, sits on a DMs' map its owner still reads at that moment, the leaver's own maps that just passed counting as theirs, and links nothing or a page the DMs read. Every other own pin of theirs is deleted: only-me and taken-down pins, pins on a map hidden from them, whose pins had already left every screen, and pins whose page the DMs cannot read or that is gone. So no pin comes back to a screen it had left, and none is left that nobody can write. Leave's box says, beside milestone 6's words, "Your shared pins on the DMs' maps pass to them 30 days after you leave, unless you rejoin, and your other pins are deleted then.", and the account deletion box "Your shared pins on the DMs' maps pass to them. Your other pins are deleted." Each passed pin keeps `passed_at`. A pass never refuses, so it may leave a map past 500 DM pins, and only new pins are refused then.

**Passed pins bound at the door (D-261222-563).** Every pin that qualifies passes, whatever else the map holds, since a cap at the pass would let hidden pins decide whether a visible one survives (ASTRA-35). The bound sits at the join instead, as milestone 6's does for passed storage: while the campaign holds more than 5,000 passed pins, `hoard_map_passed_full()` says so and neither a join nor an invite's redemption takes a new member, and nobody rejoins a freed seat, with milestone 6's `409 campaign_storage` and its words. A freed seat's rejoin runs its pass first, as milestone 6 orders it, and the term reads the count after it, so a refusal undoes the pass, pins included, with the join until the hourly purge makes it. A DM's invites then say "This campaign holds more than 5,000 pins passed from former members. Delete some on its maps to let new members join." On each map the DMs find them by the **Pins** list's filter **Passed from former members** and delete them with **Delete these pins**, which deletes its passed pins alone, at most 5,000 a request, each request one hold of the map that checks the DM's right again and answers how many it deleted and whether more remain. The tab asks again until none remain and shows the sum, or what was deleted so far when a request fails, so no request outlasts a proxy's wait however many passed pins a map holds (FABLE-59, ASTRA-52, OPUS-70). Leaving, removal and account deletion are never refused. So a campaign holds at most 5,000 passed pins plus what the seats present when the door last opened bring, each within its own caps below, and a map at most its 500 pins, the 5,000 and 100 for each of those seats.

### 5.11 Same answers

A cap on visible rows counts only rows its asker reads, under the policies: a map's DM pins and paths, which every DM reads, for a DM, and a member's own pins on the maps they read for that member, so those caps never depend on a hidden pin or a hidden map. The ceiling on own pins counts the member's placed counter instead, which a hiding or another's deletion never moves, so `409 map_pin_limit` is the same either way, with one accepted condition: after a DM's **Let them place more pins**, a member with more than 3,000 of their pins on hidden maps in all can be allowed a different number next as the map is hidden or deleted ([Appendix K](#appendix-k-same-answers), D-261222-564). A pin or a **Place on a map** whose target is missing, of another campaign or one its writer cannot read answers `400 target_refused` alike. Every pin, path and map route answers a hidden map, pin or path as a missing one. A map's `marks`, its counts and the order of `]` and `[` are the same for a Player whether or not hidden pins and paths lie on it, its tiles are the same files for everyone who reads it, and a hidden pin's write moves no time a Player reads: a pin keeps its own times, and the map page's time moves only for its title, fields, body and map. [Appendix K](#appendix-k-same-answers)'s pairs are the twins' cases.

## 6. Locks and races

1. **Order.** Milestone 5's: the campaign's executor, then milestone 4's order, the budget locks, the campaign's lock, the cap's lock, then rows, the map page's first, then its pins or paths in ID order, then any target page read under the writer's scope, never locked, and last the `page_bytes` rows that the count ending a DM's write moves, in milestone 6's order, the DMs' first. A pin's write takes its map page's row lock through `hoard_lock_page()`, which a Player placing their own pin takes too though they cannot update the page, so two writes on one map run one after the other even outside the executor. The cap of each member's own pins in a campaign takes `hoard_page_cap_lock()` with the owner as milestone 3's page cap does.
2. **Two writers on one pin.** The last write wins, as a cover's does, and each writer's card follows the `marks` that arrive. A write to a pin deleted meanwhile answers `404`, and the card closes with "That pin isn't here anymore."
3. **A pin written while its target is hidden.** Both are holds on the one executor, so the pin's write reads the target after the hide or before it, never between, and the hide's recheck finds the pin either way.
4. **A map replaced while a reader pans.** The `marks` that follow carry the new image's facts in `map`, the viewer swaps levels at its next frame, and pins keep their fractions.
5. **A take-down and its owner's change.** Both take the map's lock. The take-down reads the clock once and sets `taken_down_at` and `updated_at` from that one value, since two reads differed in 4,239 of 200,000 rows in a review's probe. **Undo** puts the audience back only while the pin's `updated_at` is still the take-down's, so a change by its owner in between ends **Undo**, and the owner's sharing after it clears the mark. In the probe 2,000 rounds of take-down and **Undo** found the pin unchanged every time.
6. **A leave and a pass.** The transaction that ends the seat deletes the departure's row, passes the leaver's pages, then their pins, under the campaign's lock, and judges each pin's map after the pages have passed, so a pin on a map the leaver owned passes with it.
7. **A map upload and the page's trash or a role change.** The upload holds its intake slot and checks the page's W again at its commit, as 4b's does, so a map set after its writer lost the page is refused `403 read_only`, and its image is swept 48 hours on.
8. **A hold with its transaction open.** A hold that changes a map's audience, readers or trash keeps its transaction open while the views read the losers' pins, and a hold of the campaign while they read the state before its write, on the map read pool, which reads committed rows and so the state before the write. At most 3 such holds on the server keep a transaction open at a time, and a fourth waits before it begins, so they hold at most 3 of the app's 10 connections. Its row locks stay held meanwhile, which only the campaign's own writes wait for, and they wait on the executor anyway. No timeout ends the transaction: the pool pins `idle_in_transaction_session_timeout` and `transaction_timeout` to 0, and its `query_timeout` of 30 seconds bounds one statement, never the wait between two.
9. **An outside write during a hold.** A hold's transaction never moves the count, and a write outside any hold moves it whether a hold runs or not, so the minute's task catches it before, during or after an unrelated hold. The task's read, its `reset`s and its noting are one task on the executor, and the executor notes the value before the campaign's first `opened`, so no outside write falls between a noting and the views it should clear.
10. **A name written while a pin is placed.** A title write that found no linking pin looks again after its commit on the executor, so a pin placed meanwhile, whose own hold read the old title or the new one, ends with the new form. A display name's write commits before any campaign's task reads the forms, so a join or a newly opened view between the two reads the new name either way.
11. **A reader cleanup's batch beside a write (D-261223-44).** A batch runs under the campaign's lock as a membership change does, so a pin's or path's write that adds a reader meanwhile meets what it meets beside a membership change. A write that keeps a name already in its row and the batch that removes it meet on the row's lock: the batch removes the name after the write commits, or the write finds it gone and its check refuses it as added. A batch changes nothing a view reads, so a hold that reads before and after it finds no difference from it, and a rejoin as a Player meets `429 busy` until the last batch commits.

The randomized test for section 12's Live maps row runs the real routes, the executor and the tab's own code that applies messages: pin and path writes from several sockets with audience changes of maps, pins, paths and the pages pins link, trash, **Restore**, **Delete now**, the purge of several accounts, role changes, removals, leaves, joins, both rejoins, passes, an account's deletion, name and cover writes, archives, previews, reconnects, views moved by **Show pins here**, and a failed read before and after the commit, over random delays, with the 501 and the 500 lowered so both sides of each are reached. After every step each socket's marks, as its messages leave them, equal a fresh read, `projectMarks()` for its viewer, nothing reached a socket after the hold of a write that took it away, and no message, answer or count carried a pin, path, label, position or target its viewer could not read when it was sent. Every catalog entry that declares a hold and every job that sets `hoard.hold` is driven by it or listed with the reason it cannot change a mark, and a source test fails for one that is neither.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| A map upload | 32 MiB within 110 seconds, at 32 KiB a second after its first 10, 4b's slots and queue | `413 too_large`, `408 too_slow`, `503 busy` |
| Waiting originals | 2 an account, 8 on the server, 256 MiB together, each 24 hours at most | `503 busy`, or the pack `failed` |
| A map's pixels | 4b's header limits by encoding unchanged: 100 MP for JPEG and PNG, a progressive JPEG's coefficients and an interlaced PNG's whole copy within 200 MiB, 40 MP for GIF, 32 MP for lossy WebP, 10,240 px a side for PNG and GIF, the output fit inside 8,192 px | `422 image_too_big` |
| A pack job | one at a time on the server, steps of 4b's 30 seconds in fresh children under milestone 5's decode gate, 2 tries, the uploader's hourly new images by its seconds | the pack `failed`, the map at 2,048 px |
| A map's files | the full, phone and small files and a pack of at most 320 tiles and 64 MiB, counted in the DMs' image budget | `409 image_space` for the upload, the pack `failed` with `space` |
| DM pins | 500 a map | `409 map_pin_limit` with `cap: "map"` |
| A member's own pins | 100 a map and 1,000 a campaign over the maps the member reads, 3,000 placed in a campaign and not removed by the member, and one a map for each page it links | `409 map_pin_limit` with `cap: "member"`, `409 map_pin_exists` |
| Passed pins | none at the pass. More than 5,000 in a campaign closes the door to new members and freed seats' rejoins | milestone 6's `409 campaign_storage` at a join or an invite's redemption |
| DM marks' bytes | 256 a DM pin, 128 a path and 8 a point, and 64 a scale, in the DMs' `PAGE_BYTES_DMS` with their other parts, and an owned map's scale in the row its own parts count in | `409 page_space` with `cap` for a write that adds counted bytes past the row's limit, `507 storage_full` under the free-disk stop |
| Paths | 50 a map, each 2 to 500 points | `409 map_path_limit`, `400 invalid_body` |
| A label | 80 code points, one line, `storable()` | `400 invalid_body` |
| Writes | pins, paths, the scale and the map count in `page:writes`, 120 a minute a session | milestone 3's `429` |
| Tiles | `images:read`, 3,000 a minute a session, and 96 decoded on a device | the browser's cache keeps what it read |
| The marks read | pages of 500 marks and 256 KiB, a buffer of 500 changes while it runs | the buffer full: drop and read again |
| `marks` | 500 changes a message within milestone 5's 1 MiB frame, a view that reads more than 500 affected marks a count and a sum in Postgres instead | `reset` |
| Map reads | a pool of their own of 4 connections beside the app's 10, 14 for the app's role and 26 in the container with milestone 5's 22, holds first, then the marks read, each kind taking turns between campaigns and given back after each view or page, and at most 3 holds keeping a transaction open on the server | `503 busy` for a marks read that waited 10 seconds, retried after a random delay, and a fourth such hold waiting before it begins with its executor free |
| Map views | one a socket always, more while the server's views and sockets with none stay at 400 or fewer | the picture with **Show pins here** |
| A hold's marks | an ID and an 8-byte keyed hash a mark a view between its two reads, at most 501 a view, in one buffer | a view past 500 has Postgres take a count and a sum |
| Writes no hold made | one count for the server, read each minute by each campaign's task | `reset` to every open map view |

**The most rows and bytes.** A campaign holds at most 3,000 own pins for each seat, and at most 6,000 for a seat whose member a DM let place more, with members and held seats together up to twice `MEMBERS_PER_CAMPAIGN`, as milestone 3's join allows. It holds the passed pins of the paragraph above, which come out of those seats' own, and 500 DM pins on each DM map, which count in the DMs' budget. A pin's row came to about 350 bytes with an 80-character label and no reader, and 8,304 bytes with a list of 498 readers, of which 7,988 are the list, plus its index entries, about 10 KB in all. At the default 50 members that is at most 300,000 own pins in 100 seats and about 450 MB. At 500 members it is 3 million and, with every list full, about 30 GB, which docs/operations.md gives beside `MEMBERS_PER_CAMPAIGN`, and twice that only where a DM let every member place more. One map holds at most its 500 DM pins, 5,000 passed ones and 100 for each of 1,000 seats, 105,500. A placement under the free-disk floor answers milestone 3's `507 storage_full`, as a page's growth does.

## 8. Screens

They follow ux-pass.md section 2 and milestones 3 to 6: phones first, 44 px targets, labels that never wrap, color never alone, and one primary action an area in crest yellow. [Appendix C](#appendix-c-screen-states-and-words) gives each state's words.

- **A Map page with no map:** for its writers, **Add the map** with "A map up to 8,192 pixels across, as a JPEG, PNG, WebP or GIF up to 32 MB.", and **Use the cover as the map** when it has a cover. For readers, the cover as today, or "No map yet."
- **The map in the page:** the still picture on a phone, the stage on a fine pointer, with the zoom buttons and **Full screen** at one corner and the toolbar above: **Add pin**, **Draw path** for DMs, **Measure** once a scale is set, **Pins**, and a menu with **Labels**, **Set scale**, **Replace map** and **Describe map**. On a phone the toolbar becomes the full-screen viewer's bottom bar, with **Done** at its top.
- **While the pack is made:** "Making the full-size map…" over the map's full file, which pans and zooms from the start, and the tiles fill in when they arrive. A failed pack shows its writers "This map shows at 2,048 pixels. Add it again for full detail." and its readers nothing.
- **The pin's card**, **the path's card**, **Place on a map**'s sheet and placing mode, **Set scale**'s handles and field, and the **Pins** list: every pin, path and the scale the viewer reads on the map, by label or title, with its icon, its kind and, for its writers, its audience in words, sorted by label, drawn as a window of rows with its count announced, "1,240 pins", each row opening that mark's card and centering the map on it. For the map's DMs, a filter **Passed from former members** shows only the pins that passed, with their count, and **Delete these pins** deletes every one of them on the map, 5,000 a request, the tab asking again until none remain.
- **Refusals and changes under you:** a pin that leaves while its card is open closes it with "That pin isn't here anymore.", a map closed under a reader shows the words a missing page shows, and a write while offline says "Pins and paths need a connection." and keeps the card open.

The browser tests take each new state at 320, 360, 390 and 768 px and at 1,280 px, at 85% and 130% interface size, with an 80-character label and a 40-character display name, and fail on sideways overflow, a wrapped label and a `securitypolicyviolation` event.

## 9. Logs

A map's processing is one info line with the image's ID, its sizes, the pack's tiles and bytes and the job's time ([Appendix D](#appendix-d-log-lines)). Each pin, path and scale write is one line with the campaign, map and item IDs, the action and the caller's account ID. No label, coordinate, icon, color, target, distance or file name is ever logged, since a coordinate says where a hidden place is, and `marks` messages are never logged, as milestone 5's are not. The log canaries plant a pin label, a path label and a hidden page's title as a pin's target, send them through every map route and message, and find none in any line.

## 10. Where the code comes from

- **RaccoonVTT at `8f2aff5f790f`, as a model, copying no file** (D-261222-129): the camera's math and its limits (`client/lib/camera.ts`), the pinch from the second finger's baseline, the wheel's factors and the Safari pinch guard (`client/canvas/Stage.tsx`), the pin's 28 px marker with its 44 px target and its link that follows the page's readers (`client/features/pins/rules.ts`, `shared/model.ts`'s `Pin`), the ruler's stops and its length (`client/features/measure/ruler.ts`), and the map kind's 32 MiB, 180 seconds and 8,192 px (`server/assets/kinds.ts`, `client/features/scenes/upload.ts`). Its map is one image of up to 8,192 px drawn by Konva, and Hoard's departs from it ([Appendix G](#appendix-g-departures-from-raccoonvtt)).
- **The pipeline:** 4b's modules, copied from RaccoonVTT under build-plan.md's one exception, gain the map recipe in Hoard's own `server/images/decoder.ts`, with sharp 0.35.6's `tile()`, which is libvips's `dzsave`. No new dependency.
- **Hoard:** 4b's upload, intake, queue, `projectImage()`, serving and sweep, the covers' use and its route's shape, milestone 4's audience module, picker and history, milestone 5's holds and `deliver()`, milestone 6's note audiences and their words, and milestone 7's checklist.
- **Icons:** Lucide's path data (ISC), already shipped and credited, and nothing from game-icons.net in this milestone, since its CC BY 3.0 icons each need their author's credit and policies.md puts the credits test in milestone 9.

## 11. Hooks for later milestones

[Appendix I](#appendix-i-hooks-for-later-milestones) says where search, export and import, regions, the marked-up map, **Show now**, fog, layers, hexes, the timeline, ships and RaccoonVTT's pins hook into this milestone.

## 12. Tests

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 7's, the format stays 1, the new tables' grants and policies and no others, each check (a pin's label or `had_target`, `linked` only on a DM pin with a link, `author` only with an owner, its owner never among its readers, the take-down columns together, `passed_at` only on a DM pin and only from the pass, a path's points), the keys with their campaign refusing another campaign's pin in history, checklist and shares, two pins' shares to one recipient, the column trigger, the reader-list trigger on pins and paths refusing a duplicate, a null, another campaign's member and a member who is not a Player, and `lock_not_available` while a membership change holds the campaign's lock, the history trim by group, a campaign's deletion with a pin's map deleted first and with its target deleted first, an image on a passed page in each of the pass's four callers, the purge, a freed seat's rejoin, an account's deletion and `finish-restore`, with both budget rows of `image_bytes` equal to a recount after it, the SQL this note gives extracted from it and applied whole, and the catalog, no-scope and policy-text tests | integration |
| Map pipeline | Each format at 8,192 px and past it, turned, progressive, interlaced and transparent, answers after the three files and then makes a pack of the right levels and tiles in its steps, 2,048 px and under makes no pack, the header limits refuse as 4b's do, 32 MiB plus one byte answers `413`, a slow body `408`, the waiting originals' bounds `503 busy`, a live upload going before the next step, a crash, a restart and a backup at each step, 2 tries then `failed`, 24 hours then `failed`, `hoard_finish_pack()` with the image gone, with another end first, past the budget and with an account, a job only for an image a DMs' page uses as its map, the 10 minutes after its use goes failing `unused`, a use lost during a job stopping it with no try, the 24 hours from the upload, a full server's new upload taking an unused place, a job passed over while either allowance is spent and a started job running to its end, every step as the app's role through its definer and each refusing an image of another campaign and a stale job, `image_bytes` equal to a recount of the budget's images after a pack made, refused for space, rolled back and deleted, an upload never attached failing `unused` after 10 minutes and giving up its place after 60 seconds, the original deleted before the end commits and an upload of the same bytes right after a failure keeping its own original, the start-up sweep under the row lock, the upload's answer within 95 seconds against a 125-second proxy with a pack step running and the gate full, the largest turned level in a 450 MiB cgroup, an open map gaining its tiles with no navigation for a reader and for a writer, each failure's words for its writers alone, `map_readd`, reuse starting a job in place, an owned page's map making no pack, a cover's use and never a true cover for **Use the cover as the map**, and every output WebP without metadata | integration |
| The pack's index | `readPackIndex()` refuses every count, offset and length past the file, fast-check over corrupted packs, and serves each tile's exact bytes | unit |
| Serving tiles | A reader of the map use gets each tile, a reader of only a cover or body use of the image, a non-reader, a missing image, an old pack name, a pack not yet made, a tile outside the pack and another campaign's image get one `404` with `no-store`, the headers, a preview's `no-store` and its query refused elsewhere, and `images:read` | integration |
| Every route every role | Each new route and the audience route's new items under every role, as a member of another campaign, in an archived campaign and previewed | integration |
| Pins in the projection | fast-check builds campaigns with maps, DM and own pins of every audience, targets of every audience in and out of the trash and deleted, roles, promotions, departures and previews, and checks that each viewer's marks are exactly section 5.1's rule, that a writer who cannot read a target gets `{gone: true}`, that every pin a preview reads is one the DM reads without it, that P's owner clause equals `hoard_member_reads_page()` and the owner's own session for every member and map, and that no answer or message carries a hidden pin's ID, label, position, icon, target, title or count | integration |
| Twins | Twin campaigns that differ only in hidden pins, paths, targets and their audiences answer every map route, `opened`, `marks`, **Linked from**, **Place on a map**'s list, history, **Who knows what** and the caps byte for byte alike for each Player and Viewer and for their previews | integration |
| Live maps | The marks read under every role and preview and in the twins, a hide, an insert and a move between every two pages of a read, the buffer's rules, each row of section 5.8's table with `hoard_marks_affected()` naming every mark whose form changed for a view that kept its map, `reset` only to the views it names, the count and sum when a view reads more than 500 with twins of 501 marks read and none changed for a linked page, a name, a role and a reader list, the sum moving for each field of a form and for nothing else a view reads, with twins of a pin with a null label and of one with no link, and equal forms giving equal sums past the 500 marks for a target hidden from a DM and then deleted for good, an alias changed for a reader of the real name, and a leaver's own pin, whose author the sum follows to null, a coverless Map page's map moving a linking pin's form and its page's own cover leaving the map out, a map's own change and a hold of the campaign read with their transaction open and a fourth such hold waiting while 3 read, `hoard_map_owners()` held equal to `hoard_member_reads_page()` for each owner over random states, a role change read under P for each view, a list of two accounts emptied in one hold, a list of a leaver and a name whose cleanup is still open emptied by the leave, a failed read's `reset` after the commit and nothing on a rollback, the guard stopping the reads after a first failure by time or by connection and after 30 seconds on one clock over both phases, a read that fails by an error of its own resetting its own view while the others' reads go on, with `reset` after the commit to every view without a completed comparison, one read only before the write among them, a late answer dropped, and a `reset` without the map's facts opening the page again, a `reset` carrying `map`, `scale`, `canPlace` and `archived` and the tab dropping a read begun before it, `map` and `scale` sent again when the right to write changed, a reopen leaving `canPlace` as it was, a **Restore** of a map from the trash leaving `canPlace` and `canEdit` right, the hourly read and the overdue one on becoming visible, a second view admitted below 400 and refused at it with **Show pins here** moving the one view and its old page clearing its marks, distinct views held at 400 at a socket's arrival, its first view, a preview's change and a move, with views shared by two sockets of one account, the newest view whose every socket holds another closed on all of them, no socket's only view ever closed, and its `marks` pending in a running hold dropped, the holds of a title, type, real name and cover of a linked page and of a map set on a linked Map page with no cover, the look again after a write that found no linking pin with a pin placed between, a display name's write in two campaigns with open pins in both and a join between the write and the second campaign's task, a join's and a rejoin's hold, each input that P or a form reads changed by SQL outside a hold moving the count, a use of part `map` among them, and a Player removed or their role changed by SQL, the leave's own cleanup call inside, among them, an operator's statement that updates 100,000 pins raising it once, and each route of the catalog run on a page that a pin links and that holds marks, as an account that owns pins, together with a campaign's creation, the purge, the sweeps, the pack job and an account's deletion, leaving it still, a value noted before the first `opened` so the first minute clears nothing, an outside write sending `reset` to every view on the server, the Socket twins with an operator's write to a hidden pin in one and to a pin of another campaign in the other answering alike, a cascaded delete, the archive's flag, a reconnect's clearing, `503 busy` after 10 seconds and its retry, the hashed bytes' test vector, and the randomized test of section 6 with its named invariants | integration |
| Holds at the caps | Every cap with every seat held and 400 views: a pin's write and a map's own change, alone and three at once, each within a ratio of a control hold run in the same test, and a leave, a removal, a role change, an account's deletion, the purge, a page's reveal that 5,000 passed pins link and a request of **Delete these pins** at 5,000 with no statement over 15 seconds. The figures under 5 seconds are a record of a run by hand before a release | integration |
| A leave in two steps | A Player named in 300,000 lists of pins and paths over many maps leaving, removed, or made a Viewer or a DM, each answering with the membership ended and at most 2,000 rows cleaned in its transaction, and their account's deletion opening the cleanup rows and cleaning none in its own, the rest in batches after it with no statement over 15 seconds and `hoard.hold` and `hoard.forgetting` set, and every list holding only current Players once all are through. A batch that fails logs one warning with the campaign's and the account's IDs. `hoard_clean_map_readers()` raising in a preview and for an account that is a Player there now, never answering 0. The catalog test by column finding `map_pins.readers`, `map_pins.down_readers` and `map_paths.readers` among the columns the cleanup cleans. The randomized access test with the cleanup cut off between any two batches by a leave, a rejoin, a role change and an account's deletion: nobody reads more than the model allows, every view's held marks equal a fresh read, a form never counts a name whose cleanup is open, a batch sends no marks, writes no share row and changes no view's read, and a rejoin as a Player meets `429 busy` until the cleanup is through and then starts in no list. A DM hiding a secret and a pin from Y while L's cleanup is open, with `from` as the screen showed it, answering at once with no `409 audience_changed` and writing no stale name into history. Two connections, the second already waiting on the campaign's lock when the first commits, since one started afterwards passes with the fault in: a rejoin against the last batch, a rejoin against the leave's own commit, two runners of one cleanup with a rejoin and a new share between them, the new share kept, an audience change against a batch, a take-down and its **Undo** against a batch, and a removal beside the account's deletion | integration |
| Writers | A DM pin only by a DM on a DM map, an own pin only by a Player or the map's owner, never by a Viewer, in a preview, in an archived campaign or on a map in the trash, a new target only one the writer reads, a writer moving, relabelling, unlinking and deleting a pin whose page they cannot read, a promoted DM keeping their pins, a Player made a Viewer writing none, `hoard_lock_page()` whole, each of milestone 6's NW and S branches and 7b's, a promoted DM moving their own pin on a member's map, a note on another page, a preview and a map in the trash, a DM never changing an own pin, the take-down and its **Undo** in 2,000 rounds, no take-down of an only-me pin or one whose page the DM cannot read, and the DMs reading a promoted DM's own pin on a map a DM took down | integration |
| Players' own pins | The four audiences, NR's preview rule inside the target test, `note_choices`, the caps over the maps the member reads, one pin a map for each page, no history, a map hidden from its owner taking their pins off every other screen, a deleted map taking them, and the links and confirm of section 5.4 with its twin | integration |
| DM marks' bytes | A DM map's pins, paths and scale in its `dm_bytes` and an owned map's scale in its own, in a count, a recount and after a pass, each with twins where the party edits the map and where it does not, a pass taking the DMs' budget past its limit, a new pin, a path's added points and a scale refused with `page_space` at a full row with growth accepted and not stored counted, and under the free-disk stop with `storage_full`, and a move, a relabel, an audience change, a take-down and a deletion passing on a row a pass left past its limit | integration |
| Scale, paths and travel | Distance invariant under the map's size, the SRD table's numbers for every pace and mode, every day and hour boundary and the 8-hour rest, a rest of exactly zero taking no hours, a fast-check over random maps, lengths and scales, the schema's smallest and largest included, that a calibrated length of up to 5 digits measures back as typed, that a longer path never shows a shorter time and that a positive path takes at least a minute, one calculation giving a writer and a Player the same length, minutes under an hour, feet in minutes, segment sums, and a reader's answers carrying no scale point | unit, integration |
| History and sessions | `reveals` rows for DM pins and paths and for a change of link, none for own pins, 600 pin changes leaving the page's own 500, **Save for Session 12** and its tick, `revealed`, **New for you** for a DM pin and a shared own pin, no entry for a pin shown by its page or map, and none in a preview, and a pin's share row read by its recipient only while they read the pin under P, again when its map is shown again, and never in a preview, a row at a change of link, and for a `party` pin on a `party` map whose link moves from a chosen page that X reads: to a chosen page that X and Y read, Y taking a row of its own while X keeps their date, to a `party` page, one `party` row, X keeping their date and Y and a Viewer taking the new one with a notice, and the way back, each Player who still reads it taking a `reader` row with the `party` row's date and the `party` row gone, a member whose reader row was left from before the linked page narrowed under them taking the new date and a notice when a change of link gives the pin back, and a `party` row at t1, the linked page then narrowed to X with no write of the pin, and the link moved to a page X and Y read, Y's entry carrying the move's time with a notice and X keeping t1. The same moves on a DM `party` pin and a `linked` pin, Y's entry carrying the link change's time and never the reveal's. A member sharing a pin while its linked page is in the trash writing no `party` row | integration |
| Duplicate, trash and deletion | **Duplicate**'s narrow copies and kept links, the trash and **Restore**, **Delete now** and the purge of a target with a labelled party pin on it, a map's deletion taking own pins, campaign and account deletion, and a departure with pins on the party's map, the leaver's own map and a chosen map, the row's 30 days and a freed seat still holding them up, then the transaction that ends the seat, the purge's, a freed seat's rejoin's and an account's deletion's, passing only what section 5.10 says with `passed_at` and bringing back nothing, and a rejoin inside a held seat passing nothing | integration |
| Passed pins and the ceiling | 5,000 passed pins letting a member join and 5,001 refusing a new member and a freed seat's rejoin with `campaign_storage`, the rejoin's pass run before the count, leaving, removal and account deletion never refused, the app never setting `passed_at`, `passed: true` in the form for a DM pin's writers alone, the Pins list's filter, and **Delete these pins** deleting a map's passed pins and no other, by a DM who writes and refused for a Player, 12,000 passed pins on one map going in three requests of at most 5,000 with `more` true twice, the sum shown, the DM's right checked again at each request and a failure halfway showing what was deleted so far, and the count of pins placed: raised by each placement and refused past 3,000 with its words, lowered by the member's own removal once however often it is sent and by their own map's deletion, kept by a hiding, a showing, another's deletion of the map and a take-down, so twin campaigns where a DM hides the map in one and deletes it in the other answer alike before and after **Let them place more pins**, with 2,900 of the member's pins on other maps and 100 on that map and with exactly 3,000 on maps hidden from them, the reset setting `least(3000, greatest(pins on maps read now, pins that exist - 3000))` and never refused, a seat reaching 6,000 own pins through resets, hides and placements and never passing it, the reset refused for a Player, a preview and an account outside the campaign, the row read by its member alone, kept through a held seat and a rejoin into it, and gone at the seat's end, and a campaign's and an account's deletion with own pins on an owned map | integration |
| Logs | The canaries of section 9 through every route and message | integration |
| Backups | A backup holds each map's pack beside its three files and no original, its whole-file check reads a pack's header, a restore puts all four back and fails every pending job with `restore`, and the sweep deletes an orphan pack no row names | integration |
| Viewer | The camera's zoom about a point, its clamps, the level for each zoom and device, the tiles for a view, the 64 in view and the coarser level past them, and the eviction order, as unit tests, and in the browser touch pans and pinches through CDP, a pinch while the page is zoomed going to the browser, a plain wheel scrolling the page and Ctrl or Cmd with it zooming, every key, placing, drawing and the scale by keyboard, the buttons, the full-screen overlay, reduced motion, interface sizes, and no blank tile while a level loads, in Chromium and in WebKit for the camera's math, the page's own zoom and the gesture guard | unit, browser |
| Flows end to end | A DM adds a map, places pins, links another map, sets the scale, draws a path and reveals a pin, a Player sees it arrive live, places their own pin and uses **Place on a map** and **Measure**, a hide takes a pin away live, and a Viewer and **Preview as** see exactly their projection | browser |
| Narrow screens | Every state of section 8 at each width and size | browser |
| A real phone | Before the first release, not holding a merge: the steps in docs/operations.md's release list, an iPhone in Safari and an Android phone in Chrome, opening a map, pinching, zooming the page and back, placing a pin and drawing a path | by hand |

## 13. Build plan

Nine commits in one reviewed stack, each with its tests, its docs (FEATURES.md, docs/operations.md, the assurance case's claims it makes true) and its rows of section 12. Every commit with a screen checks it at phone width. Commit 3 settles every pin's ownership and lifecycle in the schema, and no route writes an own pin before commit 8. If review grows the stack, commits 1 and 2 can land as 7b-1 before the rest.

1. `feat(maps): give a page a map up to 8,192 px with its tile pack made in the background`, with the map columns, part `map`, the upload's map limits and its waiting originals, the pack job and its steps, `hoard_finish_pack()`, the pack file and `readPackIndex()`, the map route, the tile route, the sweep, mover, backup and restore of packs, **Use the cover as the map**, **Duplicate** of a map's use, the still map in the page and the map in lists, and the Schema (map part), Map pipeline, pack index, Serving tiles and Backups rows.
2. `feat(maps): pan and zoom a map by touch, mouse and keyboard`, with the stage, the levels and tiles, the full-screen overlay, the gestures, the interface size, the WebKit project, and the Viewer row.
3. `feat(maps): keep pins and paths under row-level security and the per-viewer projection`, with the three tables, their policies, triggers and definer steps, `hoard_clean_map_readers()` as the branch of main's reader cleanup for pins and paths, main's `hoard_check_readers()` taking the two tables with lists, `projectMarks()`, the twins and the property test, and the Schema, Pins in the projection and Twins rows for reads.
4. `feat(maps): place pins that open a page or another map, live for every reader`, with the DM pin routes, holds, the marks read, `marks` and `hoard_marks_affected()`, the map read pool, the map views and **Show pins here**, the count of writes no hold made and its minute task, the hourly read, the holds of names, covers and joins, the readers route, the pin's card, count buttons and the **Pins** list, and the Live maps, Writers and Logs rows for DM pins.
5. `feat(maps): give pins and paths audiences with history, sessions and new for you`, with the audience route's items, a link's change as an audience change, history and its trim by group, **Who knows what**, **Save for Session 12**, `revealed` and **New for you**, and the History and sessions row.
6. `feat(maps): duplicate, trash and delete maps with their pins`, with **Duplicate**'s pins, the trash, **Restore**, **Delete now**, the purge, a target deleted for good, campaign and account deletion and reader lists at a departure, and the Duplicate, trash and deletion and A leave in two steps rows.
7. `feat(maps): place a page on a map and list its pins in linked from`, with **Place on a map**, its picker and placing mode, **Linked from**'s paged rows, and their twins.
8. `feat(maps): let players pin their own notes on a map`, with own pins, their four audiences, caps and one pin a page, the owner clause's screens, **Take it down** and its **Undo**, the pass at a seat's end, `item_shares` for **New for you**, and the Players' own pins row.
9. `feat(maps): set a map's scale and draw paths with distance and travel time`, with the scale and its two shapes, paths and their audiences, **Measure**, the travel table, keyboard placing for paths and the scale, the path's twins and canaries, the Scale, paths and travel row, Flows end to end and Narrow screens, and the As built section.

## 14. Choices the sources leave open

The sources fix the map's size, pins and their rule, **Place on a map**, own pins and paths with paces. They leave open how the map is stored and drawn, the pin's audience choices beyond "starts as only you", who writes what, a target that goes, the scale's units, which travel modes and how a mount's hour counts, the names beside milestone 6's **Pin**, the pinch beside its interface size, the caps, live delivery, and how maps meet covers, sessions and history. Section 15 decides each as the owner would, from the sources, RaccoonVTT and earlier decisions.

## 15. Decisions

- **D-261222-501. Paths with distance and travel time are in milestone 7b, where D-261211-7 moved them.** Why: build-plan.md's 7b row and mvp.md section 10's MVP list name "paths with distance and travel time". Fog, layers, regions and hexes stay later as D-261211-6 has them.
- **D-261222-502. A map is a use of part `map` of an image of the map recipe: 4b's three files and one pack of 512 px WebP tiles for the levels above 2,048 px, with the pack's size in new columns.** Rejected: widening `assets.width` and `height` to 8,192, which every reader of the full file's size would misread. One WebP of 8,192 px as RaccoonVTT keeps, which RaccoonVTT measured at 330 to 1,370 MiB to encode and a phone decodes into 256 MiB. A folder of tile files, 320 files a map for the mover, the trash and the backup's list. Why: the pack's steps peaked at 310 MiB of the memory the gate counts (Appendix F), a phone loads only the tiles its screen needs, and one file a size keeps 4b's file handling.
- **D-261222-503. A map on a DMs' page takes 32 MiB within 110 seconds, inside the server's 120-second limit on receiving a request, with 4b's header limits by encoding unchanged, each measured at its bound, and the output fit inside 8,192 px. Only the DMs' budget makes packs.** Rejected: 4b's 10 MiB, which an 8,192 px JPEG of a detailed map passes at 24.7 MiB. 180 seconds, which the server's 120-second request limit cuts. Raising WebP's 32 MP limit, unmeasured. Packs in a member's 2 MiB, which one pack can fill. Why: RaccoonVTT's map limits, the probe's sizes, and a request limit that bounds every slow client.
- **D-261222-504. Maps use 4b's one decoder, its queue and milestone 5's decode gate unchanged, and every pack step runs in a fresh child that ends after it.** Rejected: a decoder or gate of their own. A child kept across map jobs, which grew to 327 MiB at rest and peaked at 630 MiB over eight maps. One pass that decodes and turns, which took 498 MiB for a valid progressive turned JPEG. Why: every step over 4b's whole limit matrix peaked at 383 MiB of the memory the gate counts and took at most 11.8 seconds, under the gate's 450 MiB, so the container's 1,024 MiB stays (D-261208-136), and RaccoonVTT ends its child for the same reason.
- **D-261222-505. The viewer is Hoard's own in the page's DOM: tiles as images under one transform, pins as buttons and paths as SVG, with no new dependency.** Rejected: Konva, RaccoonVTT's canvas, whose pins would need a second DOM for keyboards and screen readers. Leaflet and OpenSeadragon, each a dependency with its own events and styles. Why: pins must be buttons with names, policies.md asks for few dependencies, and 512 px tiles decode in milliseconds where RaccoonVTT's one large `<img>` froze a page for 470 ms.
- **D-261222-506. Only the full-screen map viewer, a fixed overlay, takes a pinch, and not while the page itself is zoomed. A map in the page takes mouse and trackpad alone, its plain wheel scrolling the page and Ctrl or Cmd with the wheel zooming it. A phone's page shows a still map that opens the viewer, and the stage cancels the root's zoom for its pointer math while drawing its marks at the interface size.** Rejected: a stage in the page that takes one-finger drags or every wheel, which traps a phone's scrolling and a mouse's. A two-finger rule, which every user must learn. Why: milestone 6's D-261222-230 rests on no screen stopping a pinch, which holds for every page and for a reader who zoomed the page, and a larger interface still gives larger pins. Appendix I gives the words milestone 6's note needs for it.
- **D-261222-507. Map pins keep the word "pin" in the interface, as RaccoonVTT and mvp.md say, and their code names never meet milestone 6's Pin: `map_pins`, `map_paths`, `map_scales`, routes under `.../maps/:pageId/`, `map_pin_limit`, `map_path_limit` and log lines starting `map`.** Rejected: "marker", World Anvil's word, which no source of Hoard's uses. Renaming milestone 6's **Pin**. Why: the map's own words, **Add pin** and **Place on a map**, never stand where milestone 6's **Pin** and **Pinned** do, and distinct code names keep errors and logs unambiguous.
- **D-261222-508. A DM pin has its own audience, Only you, The party, chosen players or Whoever can open its page, starts as Only you, and reaches a viewer only when they read the map, its audience admits them and they read its linked page.** Rejected: a pin with no audience of its own, which would show where a place is the moment its page is shared. An audience with no `linked` choice, which makes every place a DM reveals a second reveal on the map. Why: mvp.md's "it starts as only you" and its rule, build-plan.md's "pin audiences that follow the linked page", and Foundry's and Saga20's rule.
- **D-261222-509. A DM pin sits on a DM page and is every DM's. An own pin is a Player's, or an owned map's owner's, on any map they read, and stays theirs whatever their role becomes. DM pins and paths count in the map's bytes, and an own pin in no budget (D-261222-535).** Rejected: DMs' own pins with a note's audiences, which nothing asks for. Why: milestone 4's writers by role, and milestone 6's hook row, "a player's own pin takes a note's four audiences".
- **D-261222-510. A pin whose linked page a viewer cannot read does not exist for them, unless they write it, who see it with `target: {gone: true}`, alike for a page hidden from them and one deleted for good. A page deleted for good leaves its pins with their writers alone.** Rejected: a marker with its label and no link for every reader, which tells a player a hidden place lies there. Deleting every pin with its target, which destroys a member's writing they could not see, as milestone 6 refuses for notes. Deleting only the pins left with nothing to show, which let a labelled pin on a hidden page reach the party when the purge deleted that page. Why: mvp.md's "hiding a page hides its pins" and milestone 6's notes on pages their author cannot open.
- **D-261222-511. Pins, paths and the scale are rows written over HTTP as holds of their map, read over HTTP in pages after `opened`, and sent live as `marks` changes built per view.** Rejected: one Yjs document a map, which would put a hidden pin's place in a document its readers sync, against the assurance case's rule for the shared document. A document a pin, thousands of documents against milestone 5's four pages a socket. Why: milestone 7's log entries take the same path, and one-tap writes need no merge.
- **D-261222-512. Every hold that may change who reads a pin reads, for each view on an affected map, the affected marks it can read before and after, or for a map's own change the pins of the owners who lost or gained it once, and sends the difference.** Rejected: recomputing only the changed page's sockets, which would leave a hidden place's pin on an open map. Recomputing every open map's whole set for every socket, about five seconds a hold at the caps. Why: the assurance case's "at once on every membership, role or audience change", at a cost bounded by what the write touches.
- **D-261222-513. Paths are DMs', on DM pages, with Only you, The party or chosen players, starting as Only you.** Rejected: players' own paths and a path's link to a page. Why: mvp.md has "The DM draws a path", and a path reveals like a pin.
- **D-261222-514. One scale a map, two points the DM marks and their distance in miles or feet, for the map's writers. Every other reader gets the map's width in miles or feet to 6 significant digits.** Rejected: kilometers and a grid's cell size. The points for every reader, which can mark two places the DM knows. A second table of the ratio alone under the map's R, kept by a trigger that a map's replacement would also have to rewrite. Why: mvp.md's "marking a known distance", the 2024 rules' miles and feet, and readers need only the ratio to measure. The projection sends each its shape, and the twins and canaries check that no reader's answer carries a point.
- **D-261222-515. Travel times follow SRD 5.2.1: slow 18, normal 24 and fast 30 miles a day at 2, 3 and 4 miles an hour, on foot or by wagon alike, on horseback with one hour at a gallop each day, in whole days by the day's distance and the rest in hours rounded up, a rest of 8 hours or more counting as a day, minutes under an hour, and feet in minutes.** Rejected: terrain's maximum pace and forced marches, which the DM decides at the table. A day of 8 hours, which is false at slow and fast pace and let 17.9 miles show as 9 hours and 18 as one day. More than one gallop a day, which the SRD allows after a Short or Long Rest but which assumes rests the DM decides. Ships, whose own speeds the SRD gives, left for later. Why: mvp.md names slow, normal and fast, on horseback and by wagon, the SRD has wagons choose a pace as normal and mounts move twice the distance for one hour before a rest, and no longer path should show a shorter time.
- **D-261222-516. Every page's menu has Place on a map, and Linked from lists the pins that link a page.** Rejected: Place pages only, and a location field that places its page (Obsidian Leaflet), a second place to keep true. Why: mvp.md's Place page is the main case, a pin links "a page or another map", and the way back from a page to its map belongs where backlinks already are.
- **D-261222-517. A Player's own pin follows a note: four audiences from their last choice, written by its owner alone, no history, passed to the DMs at a seat's end under D-261222-536, and taken down by a DM under D-261222-539.** Rejected: rules of its own beyond those decisions. Why: mvp.md's "with a note's audiences" and milestone 6's hook row.
- **D-261222-518. A map shows under the title where the whole cover did, the cover stays its own, a Map page with no cover shows its map's small file in lists, and Use the cover as the map adds a map use of the cover's image.** Rejected: dropping the cover from Map pages, and a second copy of the picture. Why: the covers note's hook, which left the cover "for a crest or a view".
- **D-261222-519. 24 pin icons from Lucide's path data and 8 colors, with a teardrop for a DM pin, a circle for an own pin and an audience badge for writers.** Rejected: uploaded pin icons, and game-icons.net before milestone 9's credits test. Why: exploration.md's icon rule, color never alone, and no art Hoard did not credit.
- **D-261222-520. Labels show from a quarter of the map's base size, on hover and focus, and always with Labels on.** Rejected: always on, which crowds a world map, and never, which hides names on a phone. Why: LegendKeeper's choice of always, on hover or by zoom, kept to one switch.
- **D-261222-521. Measure, for every reader of a map with a scale, writes nothing.** Rejected: DMs only. Why: players plan routes, and RaccoonVTT's ruler is everyone's.
- **D-261222-522. A DM pin's and a path's audience changes, a pin's change of link among them, are history rows, Who knows what entries, Save for Session items, `revealed` notices and New for you rows. Own pins keep no history and stay out of Who knows what and Save for Session.** Rejected: pins outside history. Why: milestone 4's "every change of an audience", milestone 7's "every Reveal… panel", and milestone 6's rule for owned items.
- **D-261222-523. Duplicate copies the map, its DM pins and paths as Only you and its scale, keeping a link only where the copier reads the target, and copies no own pin.** Why: milestone 4's narrow copies (D-261206-48) and milestone 6's notes, which **Duplicate** never copies.
- **D-261222-524. 500 DM pins a map, 100 own pins a member a map, 1,000 a campaign over the maps they read and 3,000 placed in a campaign, 50 paths a map of at most 500 points, labels of 80 code points.** Rejected: RaccoonVTT's 200 a scene, small for a world map. Smaller caps sized to fit one message, needless now that nothing sends the whole set at once. Why: every collection needs a bound (the assurance case's Collections), and at 500 members with no seat held, 49,900 pins on one map, a DM reads the whole set in 77 pages in at most 1.3 seconds ([Appendix F](#appendix-f-measured-numbers)).
- **D-261222-525. Tiles serve one request each with 4b's year-long private caching, from the pack through a checked index kept for 64 packs, at an address that carries the pack's name.** Rejected: signed tile addresses, which outlive a hide, and a grant a view. Why: 4b's serving, which already follows each reader's access at every request, and a pack made again must never be hidden behind a year-old cached tile.
- **D-261222-526. Pin and path writes need a connection, and no device copy keeps them.** Rejected: queuing writes offline. Why: they are rows behind holds, not documents that merge, and milestone 5's device copies hold documents.
- **D-261222-527. Pin coordinates are millionths of the map's width and height.** Rejected: pixels of the deepest level. Why: a replaced map keeps every place, and no coordinate tells a map's pixels.
- **D-261222-528. A map shows on any page that has one, and only Map pages offer Add the map.** Rejected: refusing **Change type** away from Map. Why: exploration.md's "a type adds fields and a place in the index, never a new kind of screen", and no change of type should lose a map.
- **D-261222-529. A map's description is its text for screen readers, at most 300 code points, empty allowed.** Why: 4b's images and covers.
- **D-261222-530. The map's limits and the pin's icons and colors are constants in `shared/maps.ts`, with no new setting.** Rejected: settings for map size and caps. Why: 4b's and milestone 5's limits are constants, and maps count in `IMAGE_BYTES_DMS`.
- **D-261222-531. A pin records that a link was set in `had_target`, which the route that sets or clears a link writes, and every check that once named `target_id` names it.** Rejected: `hoard_unpin_page()`, which deleted only some pins before their page's deletion. A trigger that derives `had_target` from `target_id`, which the foreign key's own update would clear. Why: a pin whose page is gone must stay as narrow as while its page was hidden, a campaign's deletion must pass whichever of a pin's map and its target goes first, and a probe of both orders passed. So a pin with no label keeps its link until it has one, and **Undo** of a pin whose page is gone brings back its label alone.
- **D-261222-532. A DM's preview of a member reads that member's shared own pins only inside the target test.** Rejected: a preview clause beside the target test, which showed a DM the place of a member's only-me page. Why: the property that every pin a preview reads is one the DM reads without it, as milestone 6's previews keep.
- **D-261222-533. Changing and deleting a pin test the writer's kind alone, and a trigger tests a target only when a write sets a new one.** Rejected: one predicate for insert, update and delete, which left a pin whose page its writer lost unmovable, unlinkable and undeletable. Why: a writer keeps every write but **Open** on their own pin, as milestone 6's notes do.
- **D-261222-534. Others read an own pin only while its owner reads its map, judged by the owner's role now, and while a departure's row holds a leaver's seat the leaver counts as reading the party's maps and their own, the row alone deciding.** Rejected: a pin left on a map its owner cannot open, whose owner could neither see nor delete it. The owner's role when the pin was placed, which hid a promoted DM's pins on chosen maps. Why: nobody's pin should stay where they cannot reach it, and it leaves one hint, named here: when a map is hidden from Bree, her pins leave everyone's screen at once, which tells Cal she lost the map. P reads the owner's role from two sets a statement, and a property test holds it equal to `hoard_member_reads_page()`. The row decides with no clock and no `freed_at`, so nothing others read changes between the 30 days and the purge that ends the seat (OPUS-26, ASTRA-30, FABLE-38).
- **D-261222-535. Own pins count in no byte budget, their caps count only pins on maps their owner reads now, and they go with a deleted map.** Rejected: 256 bytes an own pin in its owner's budget, which moved when a map hidden from its owner was deleted and so told them of the deletion. Caps over every map, which would tell a member when a hidden map is deleted. Keeping own pins after their map's deletion, as milestone 6 keeps notes, with nowhere to show them. Why: the member sees a hidden map and a deleted one alike. The cost, named here: any hiding, a DM's or a Player's of their own map, can leave a member past 1,000 stored own pins, so D-261222-564's ceiling bounds them, and section 7 gives the most rows and bytes this allows.
- **D-261222-536. At a seat's end a member's own pin passes to the DMs only when it is shared, not taken down, on a DMs' map its owner still reads after their own pages have passed, and linking nothing or a page the DMs read. The rest are deleted.** Rejected: passing every shared pin, which brought back pins that had left every screen and made DM pins on members' maps that no DM could write. Why: no pin comes back unshared, every pin left has a writer, and milestone 6's pages pass first so pins on the leaver's own maps follow them. The pass runs in the transaction that ends the seat by deleting the departure's row, with the pages' pass, in each of milestone 6's four callers, `finish-restore` among them, so `own_maps` is never empty while those maps still count as the leaver's.
- **D-261222-537. `hoard_lock_page()` keeps milestone 6's branches, NW with a note named and S with none, and admits too, with no note named, a member who may place their own pin on the map.** Rejected: a lock of the map row by update, which a Player cannot take on a DM's map. A 7b helper that dropped milestone 6's branches, which refused a promoted DM's own pin on a member's map (OPUS-27). Why: every pin write on one map runs in one order, and milestone 6's step already locks for a writer with no update right. Appendix E writes the helper whole and the probe tests every branch.
- **D-261222-538. A change of a pin's link is a change of its audience, through the audience route, with a confirm that names only the pin's own audience.** Rejected: a link as an ordinary field, which widened a shared pin outside the audience module. A confirm naming who newly gains the pin, which told its writer who reads a page hidden from them. Why: who reads a pin follows its link, and the assurance case lets nobody learn a page's readers by a write.
- **D-261222-539. A DM removes a member's shared pin by Take it down: it becomes its owner's Only me, marked, with Undo for the DM in the toast's seconds while it is unchanged.** Rejected: a hard delete, which destroyed a member's writing. Milestone 6's trash and a DM's later restore, which a pin, with no trash of its own, would need a second place for. Why: milestone 6's take-down keeps the item for its owner and away from everyone else, and these are its two named differences.
- **D-261222-540. Deleting a pin commits at once, and Undo places it again with a new ID as Only you or Only me.** Rejected: a delayed delete, which kept the pin on Players' screens during the toast. Putting it back in its old audience, which would widen with no step. Why: history and checklist items go with the deleted pin, so the new one must start narrow.
- **D-261222-541. A DM pin or path is news through its own audience's change, and a shared own pin through milestone 6's shares table. A pin shown by its page or its map adds no entry of its own.** Rejected: entries for pins that appear with their page, which carried an older date that told a Player the pin had been there before. Why: the page is the news, and milestone 6's **New for you** reads each kind from where its audience lives. A change of a pin's link counts as a widening to every viewer the pin's audience admits, since its `reveals` row holds the same readers on both sides and cannot say who gained the pin (FABLE-79).
- **D-261222-542. A member links a page from at most one own pin a map.** Rejected: any number, which let one page's change touch thousands of pins on an open map. Why: one page's change then touches at most a pin a member and the DMs' own on each map, and two pins for one page help no one.
- **D-261222-543. A map's pins and paths keep their own newest 500 history rows, trimmed by rank apart from the page's own 500.** Rejected: one 500 for the page, which revealing each of 550 pins once would empty of the page's own changes. Why: milestone 4's trim of 500 a page, kept for each group.
- **D-261222-544. `opened` carries only the map's own facts, and the marks are read over HTTP in pages of 500 marks and 256 KiB after it, under milestone 7's rules for its log.** Rejected: the whole set in `opened`, 18.7 MB for a DM at 500 members with no seat held, far past milestone 5's 1 MiB frame. Pages read outside the executor with no rule, which could bring back a pin a `remove` took away. Why: a set of any size then travels in bounded pieces, and milestone 7 already settled how a read and live changes meet.
- **D-261222-545. A hold reads, for each view on a map it can change, only the marks `hoard_marks_affected()` names that the view can read, with a limit of 501 and no order, before and after, keeping an ID and an 8-byte keyed hash a mark, and sends the difference or nothing. `reset` goes only to a view whose own role, seat or reading of the map changed or whose read failed, carrying the map's facts again, and an archive sends a flag.** Rejected: rebuilding every open map's whole set for every view in each hold, 0.4 to 1.3 seconds a view at 500 members. A `reset` to every view on any change, which makes every reader read the set again. Why: a hold costs what its write touches: a pin's hold read 400 views twice in 0.9 to 1.6 seconds on 4 connections at 500 members.
- **D-261222-546. A view that reads more than 500 affected marks has Postgres count them and sum a keyed hash of their forms, under its policies, before and after, and gets `reset` only when the count or the sum differs. The key is a random value each hold draws for itself. `hoard_marks_sum()` in Appendix E is that SQL: one jsonb array a mark of its form and nothing else, so a null hashes as JSON null and no mark is skipped. A new field of the form joins the sum, and nothing joins that the form does not hold.** Rejected: hashing the raw target and both titles beside the form, which moved the sum when a page hidden from a DM was deleted for good while the pin's form stayed `{gone: true}`, so past 500 marks a `reset` told the DM of the deletion, and moved it at an alias's change for a reader of the real name (ASTRA-54, OPUS-72). Hashing the raw display name, which kept a former member's name in the sum where the form gives none (FABLE-77). sending the difference however large, past milestone 5's frame and a send buffer. A `reset` to every view above a size, whose reads cost more: 400 views reading their sets again took 145 seconds on 4 connections at 500 members. The server building and hashing the forms, 5,051 for each of 399 views when 5,000 passed pins link a page, about 2 million on its one thread, which held the campaign 21 to 28 seconds. The server's own key, which a slow statement's log line would carry. Why: a page's reveal linked by about 600 pins held the campaign 3.2 seconds at 500 members, and a role change of a Player named alone in 12,450 lists 4.2 seconds. With every seat held the reveal of a page that 5,000 passed pins link took 12 to 14.5 seconds with the sums in Postgres, on a machine where a pin's hold took up to 5.4, which section 5.8's gate allows a page's reveal, and the server's thread stayed free ([Appendix F](#appendix-f-measured-numbers)).
- **D-261222-547. Each tab reads its marks again once an hour at a random minute, without clearing the screen, and at once on becoming visible when that read is overdue.** Rejected: a check that read one part of 16 of each view a minute and compared it with sums of keyed hashes the server kept for each view, which caught a hold that computed its affected marks wrongly within 16 minutes, at the cost of sums, parts, baselines and a doubled wait on the server. Why: a mark kept by a wrong hold still has an end, nothing is kept on the server, and the randomized test of section 6 checks the holds themselves.
- **D-261222-548. A device draws at most 300 marks, those in view, and pins close together past that show as one count button that zooms in, or opens their list where zoom cannot separate them.** Rejected: drawing every mark, thousands of buttons on a phone. Why: the page stays light, and the **Pins** list keeps every mark in words.
- **D-261222-549. Linked from shows the first 50 pins a viewer reads that link the page, with their count and a paged Show all.** Rejected: every pin, unbounded. Why: one page can be pinned by every member on every map.
- **D-261222-550. A map's upload answers after 4b's three files, and its pack is made afterwards from the kept original, one job at a time on the server, its steps waiting for live uploads.** Rejected: making the pack inside the upload, a 120-second job that the front end's read time and the server's request limit cut, and that let a few accounts hold the one decoder. Why: the map shows at once at 2,048 px, uploads never wait behind more than one step, and a restart resumes the queue the pending rows keep.
- **D-261222-551. The pack is made in steps, each in a fresh child under 30 seconds: an unturned 8-bit copy on the images volume, then each level's tiles from it by a child that loads libvips's own format alone.** Rejected: one pass, whose progressive decode and turn sat in memory together at 498 MiB. A copy in `/tmp`, a 64 MiB tmpfs. Why: over 4b's whole limit matrix the copy peaked at 300 MiB and a level at 310 MiB of the memory the gate counts, each step under 12 seconds against 4b's 30, and only the copy's child parses the uploaded file.
- **D-261222-552. The original waits on the images volume for at most 24 hours from the upload, bounded at 2 an account and 8 on the server, never served or backed up, and the privacy text says it holds the camera's location data until then.** Rejected: keeping it in `tmp/`, which is per instance and swept. A table of jobs, which the image rows already are. Why: a pending job must survive a restart, and an unprocessed file must have a bound and an end.
- **D-261222-553. The pack is one file with a RIFF-style header and a checked index, named with a random part the row keeps, written before its row commits.** Rejected: a folder of tile files, 320 files a map for the mover, the trash and the backup's list. A name by image ID alone, which a pack made again would share. Why: the backup's whole-file check reads its length, a crash leaves only an orphan the sweep finds, and a new pack is a new address.
- **D-261222-554. The tile route needs a use of part `map` that the viewer reads, or a writer of the image's budget.** Rejected: 4b's I, which serves an image's files to readers of any use, so a picture in a party page's body would give the party a DMs' map at 8,192 px. Why: tiles are a map's alone.
- **D-261222-555. A device that redraws a refused map says the size it can send.** Rejected: halving it without a word. Why: a 67 MP WebP or an 8,192 px progressive 4:4:4 JPEG comes out 4,096 px on iOS, and the DM should know to add it from a computer.
- **D-261222-556. The DMs' image budget stays 336 MiB, which holds about 15 detailed maps, and operations.md names the setting to raise.** Rejected: raising the default, which every server's disk pays for. Why: most campaigns hold a few maps, and the setting exists.
- **D-261222-557. A device draws at most 64 tiles in the view and keeps at most 32 outside it, and a window that would need more draws the next coarser level.** Rejected: 96 tiles counting those in view, which a 5K or 6K screen passes at the base level, dropping tiles it shows. Why: a device's tile memory stays under about 96 MiB whatever its screen, and the coarser level is sharp enough on a screen that large.
- **D-261222-558. In the viewer the arrow keys move the map under a center cross and Enter marks the point under it, for a pin, a path's point and the scale's two ends, and paths and the scale join the Pins list.** Rejected: keys only for pins, which left paths and the scale to a pointer. Why: every action on a map needs a keyboard path, as ux-pass.md's rules ask.
- **D-261222-559. The browser tests add a WebKit project for the camera's math, the page's own zoom and the gesture guard, and a check on a real iPhone and Android phone is a step of the first release, not of a merge.** Rejected: Chromium alone, which never runs Safari's gesture events. A phone check before every merge, which no CI can run. Why: Safari is the phone browser the gestures target, and its engine runs in CI.
- **D-261222-560. A hold that changes a map's own audience, readers or trash writes first, reads the owners who read the map inside its open transaction before and after the write, and has each view that keeps the map read the losers' pins before the commit and the gainers' after it.** Rejected: a count and a sum of every own pin on the map for each view before and after, 14.5 seconds a pass on 8 connections and a hold of about 29 seconds at 500 members. A set of owners worked out before the transaction from the proposed audience, a second copy of the rule that needed a `reset` to every view whenever the result differed. Why: the rule has one copy, and at every cap with every seat held the change held the campaign 2.9 seconds on 4 connections, and three at once in three campaigns 3.5 seconds, under the 5 seconds allowed a hold, once each view's read stopped at its 501st pin and views that lost or gained the map read nothing ([Appendix F](#appendix-f-measured-numbers)).
- **D-261222-561. Writes no hold made raise one count for the whole server in one row, and each minute each campaign's executor reads it in one task and, at a new value, sends `reset` to every open map view of the campaign and notes the value, noted first before the campaign's first map view is opened. Every hold, every route that sends its own marks and every job that writes what a mark reads sets `hoard.hold`. A transaction raises it once, and a use of part `map` counts on its own page and on the pages that link it (FABLE-68).** Rejected: a count a campaign, whose `reset` told which campaign an operator wrote in, and its upsert in campaign order. A sequence, which moves before its write commits. Comparing every view's sums at a new value, with per-view sums kept and paged. A count that holds raise too, which a hold could use to hide an outside change. Trusting every route to declare its hold, which one that forgot would break unseen. Why: outside writes are rare, an operator's command or SQL by hand, so a `reset` to every view is cheap, tells a member only that the operator worked on the server, and reaches every open map within the minute milestone 5 promises. A member can neither cause it nor learn what changed.
- **D-261222-562, amended to match milestone 6's merged note. A DM map's pins, paths and scale count among its DMs' parts, `dm_bytes`, in every count, recount and pass, and an owned map's scale among its own, and a write that adds counted bytes meets milestone 6's one rule for room.** Rejected: the map's own parts, which moved a DM map's marks into the party's row while the party edits it (ASTRA-23). Why: the marks are the DMs' parts as secrets are, and milestone 6 keeps the DMs' parts in their row whatever the party edits. A pass never refuses, so passed pins may put the DMs' budget past its limit, as milestone 6's passed parts do. Milestone 6's D-261222-263 checks every growth against what is stored plus what is accepted and not stored, and never refuses a write that adds nothing counted, so a budget a pass filled refuses new marks alone.
- **D-261222-563. Every pin that qualifies passes, and a campaign holding more than 5,000 passed pins takes no new member, by a join or an invite's redemption, and no freed seat's rejoin, with milestone 6's `campaign_storage` answer, the pass run before the count.** Rejected: a cap of 1,000 at the pass, which let hidden pins decide whether a visible one survives (ASTRA-35). No bound, which let leaves and rejoins grow a map past 500 DM pins without end (ASTRA-18). Why: milestone 6 bounds passed storage at the door, and leaving is never refused.
- **D-261222-564. A member places at most 3,000 own pins in a campaign that they did not remove themselves, counted in a table of its own by campaign and account, beside the 1,000 over the maps they read. Only its triggers and a DM's **Let them place more pins** write it, which sets it to `least(3000, greatest(the member's pins on the maps they read now, their pins that exist - 3000))`, both read in one statement under the count's row lock, and refuses nothing. Its row is kept through a held seat and goes when the seat ends.** Rejected: no ceiling, which let two members store 100 pins on each of 300 maps and hide them (FABLE-49). A ceiling over the pins that exist, which a member at it could use to tell a hidden map from a deleted one (M7B-R3-07, FABLE-58). A column beside the seat in milestone 6's tables. A second way out, the member removing all their pins at once, which throws away the pins they can use (ASTRA-46). A reset refused while 3,000 or more of the member's pins exist, which told a hidden map from a deleted one at that threshold, to the member by what they could place next (ASTRA-50, FABLE-64). The pins on readable maps alone, unbounded, which past 3,000 readable pins wrote more than the count's check allows (OPUS-68, FABLE-72). A reset that works once a seat, which leaks nothing but leaves the DM a button that does nothing the second time. The member removing pins from maps they cannot read, which asks a person to clean up what they may not see. Why: every collection needs a bound, and a count that no hiding and no deletion by another moves cannot tell them apart. The trigger lowers the count with the row it removes, so a retry never lowers it twice, and a rejoin into a held seat finds its count. The member's pins less their count never pass 3,000, so a seat holds at most 6,000. The cost, named in Appendix K and the assurance case: once more than 3,000 of a member's pins stand on maps hidden from them, which needs an earlier reset, a hidden map and a deleted one can differ in what the member may place after a DM's press.
- **D-261222-565. A pack job runs only for a pending image that a DMs' page uses as its map now, and one with no such use for 10 minutes, counted from the upload when nothing uses it yet, fails `unused`. The original is `waiting/<image>.orig`, renamed and deleted only under the image's row lock, before the job's end commits. Every pack spends the campaign's allowance and its requester's, a job starts only while both have room, and a started job runs to its end.** Rejected: a job for an image no page uses, which spent the decoder and a place for nothing (OPUS-30). Keeping it the full 24 hours, which let parked uploads hold the server's 8 places (FABLE-51). Deleting the original after the end commits, which could delete a new upload's original of the same bytes (FABLE-50). A step that waits while an allowance is spent, which let one account stall every campaign's packs for an hour (FABLE-56). Why: 10 minutes covers a slow answer to the sheet, and every pack has a payer while its requester exists.
- **D-261222-566. Every reader's length and times come from one calculation: the segments times `perWidth` at 6 significant digits, rounded to 5 significant digits first, with the days, hours and minutes worked in integers.** Rejected: the writers' own exact distance, which could show a DM and a Player different times. Rounding to hundredths of a unit, which kept no digit of a short length in miles. Why: the ratio's error stays under half a step of the fifth digit, so a calibrated length of up to 5 digits comes back as typed at every scale, a rest of zero is exactly zero, and everyone sees the same answer (ASTRA-29, OPUS-45).
- **D-261222-567. A write that names a target is refused with `target_refused` unless its writer reads that page now, the present link included, before any comparison.** Rejected: testing only a new target, which let a writer tell a hidden page from a deleted one by setting the link it already had (FABLE-40). Why: what a writer may name follows what they read now, and an edit with no target keeps working.
- **D-261222-568. Map reads have a pool of their own of 4 connections beside the app's 10: holds first, then the marks route's pages, each kind taking turns between campaigns and giving its connection back after each view or page. At most 3 holds on the server keep a transaction open for map reads at a time, and a marks page waits up to 10 seconds for a connection before `503 busy`, which the tab retries after a random delay.** Rejected: 4 of the app's own 10, where holds that keep a transaction open while they wait for a read could take every connection (ASTRA-43, OPUS-53). 8 connections, which left 2 for every other request while a hold ran. No cap, where one campaign's reads could take the pool. Why: an open transaction never waits on a read that waits on it, 7 of the app's connections stay free for routes and milestone 5's stores, the container's database connections go from milestone 5's 22 to 26, which its memory table counts with their 0.5 MiB of socket buffers (ASTRA-53), and on 4 connections three map holds at once at every cap, sharing the server's 400 views, took 3.5 seconds.
- **D-261222-569. No mark's form names a reader. A chosen pin's form says `you` to a reader it names who is a Player now, and its card loads the names of the readers who are Players now through a route of its own under P, for the pin's writers and, for an own pin, the DMs.** Rejected: names in the form, which made every change to a reader list or a display name a change to the forms of the writers and the DMs, and put every list that names an account into that account's role change. Why: only a list that an account's change empties of current Players then changes a form, so a role change reads the lists of that account alone. A name kept until its cleanup runs counts for nothing in a form (D-261223-44): in a randomized test of leaves, rejoins, role changes and deletions between batches, a form that counted it gave a DM `chosen` where a read gave `dms`, and a former Player turned DM still saw `you`.
- **D-261222-570. A role change, a removal or a leave reads, for each view, only what P can let that view read: the changed accounts' own pins and, of the lists whose current Players are only changed accounts, every one for a DM and the viewer's own for anyone else, a DM's preview of a Player reading that Player's.** Two accounts changed in one hold, as in a purge, empty a list that names both, so the test is that the list's current Players are some and all among the accounts, which a list of one account alone also meets (M7B-R3-04, OPUS-52). A name whose cleanup is still open is no current Player, so a list of a leaver and such a name empties with the leave (D-261223-44). Rejected: every view reading every affected ID, 10.5 to 16.9 seconds at 500 members for a Player named alone in 12,450 lists, and a read by the account alone, 12.5 seconds. Why: 4.2 seconds at 500 members, since a view other than a DM's reads only its own pins of those lists ([Appendix F](#appendix-f-measured-numbers)).
- **D-261222-571. A made pack's bytes reach the DMs' `image_bytes` through 4b's trigger, which moves the difference on an update of `assets.bytes` as well as an insert or a delete. It does not fire on a change of `owner_id`, and milestone 6's pass moves `image_bytes` itself when it moves an image to the DMs' budget.** Rejected: moving the budget by hand in `hoard_finish_pack()`, a second writer of one row's arithmetic that the next change to an image's bytes could miss. A trigger that refused every change of owner, which made every pass of a shared page's image fail, and with it the purge, a freed seat's rejoin, an account's deletion and `finish-restore` (OPUS-62, ASTRA-49, FABLE-63). A trigger that moved both rows on a change of owner, which would count the bytes twice beside milestone 6's merged pass. Why: the budget stays equal to a recount whatever writes the bytes, a deletion takes off what was added (ASTRA-36, M7B-R3-01), and one place does each piece of arithmetic. Nothing in the database watches `owner_id`, so a test for each of the pass's four callers compares both budget rows with a recount.
- **D-261222-572. Every step of a pack's life is a definer the app's role runs, under the image's row lock, refusing an image outside `hoard_campaign_id()`, and naming its job by `pack_since`.** Rejected: grants on the pack columns, which let any route write any state. Steps that trust the image's ID alone, which let a late step of an earlier job end a newer one and delete its original. Why: the app's role holds no update on `assets` (ASTRA-37), and a job's start time tells one job of an image from the next.
- **D-261222-573. The server counts distinct map views, an account with its preview on one map. Every socket may always hold one, and another is admitted only while distinct views stay at 400 or fewer. At a socket's arrival, its first view, a preview's change and a move, while distinct views pass 400, the server closes the newest view whose every socket holds another view too, on all of them, never one that some socket holds as its only one, and drops its `marks` still waiting in a hold. A page whose view was not admitted or was closed shows the picture with **Show pins here**, which moves the socket's view opened last to it, and a view that closes takes its marks off the screen at once.** Rejected: one map a socket, which took the pins from the second of two maps side by side in Sessions' columns, ordinary use (OPUS-57). Milestone 5's four pages a socket each with a view, 1,600 views, four times what was measured. Admitting extra views while there was room and never closing one, which let later sockets' first views take the server past 400, to about 700 (ASTRA-51, OPUS-63). Closing the newest extra view of one socket, which frees nothing while another socket holds the same view (OPUS-69). Why: the server holds at most 400 views, the number every hold was measured with, and a second map draws its pins whenever there is room. Milestone 5's 400 sockets hold at most 400 views that are some socket's only one, so a view to close always exists.
- **D-261222-574. A view whose read fails in a hold gets `reset` after the commit, the write never aborts for it, and nothing goes out when the write rolls back. A guard for faults stops a hold's reads after the first read that fails by time or by connection, or after 30 seconds of reads on one clock over both phases, while a read that fails by an error of its own resets its own view alone and the others go on, and after the commit each view without a completed comparison gets `reset`, one read only before the write included. Late answers are dropped and not waited for, and a view whose map's facts cannot be read either gets `reset` without them, which makes the tab open the page again.** Rejected: aborting the write, which lets one slow view refuse every write on the map. Sending the `reset` before the commit, which a rollback would leave wrong. No bound on reads in series, which a wedged pool would stretch to about 50 minutes for 400 views at 30 seconds each, the transaction and the campaign's lock held throughout (FABLE-70). Stopping at any failed read, which lets one view whose read errors by itself reset every view after it at every hold for as long as it stays open (FABLE-76). A bound of 10 seconds, which the holds at the caps, 12 to 14.5 seconds, would meet in ordinary use, so a Player whose marks did not change would see the map blank whenever a DM changes a page that only hidden pins link (OPUS-71). Why: a write's outcome never depends on a reader's connection, the view still ends with a fresh read (OPUS-50, OPUS-61), and every hold's reads end within 30 seconds of a fault. Such a `reset` tells a member only that the server had trouble during a change in their campaign, and nothing about what changed (Appendix K).
- **D-261222-575, amended in the reconciling of milestones 6 to 8 (M678-SOL-05). A title, type, real name or cover write of a page a pin links is that page's hold, or the wider one its route takes already, which 7b never lowers, a map set, replaced or removed on a Map page with no cover counting as a cover's write, a display name's write is one transaction that sets `hoard.hold` and then one task in each campaign, **Duplicate** of a map is a hold with no reads, and a join or rejoin is a campaign hold that reads the account's own pins and the pins linking the pages its pass removes.** Rejected: leaving these to the count of writes no hold made, which then moved at every rename and sent `reset` to every view. A wait of ten times the hold's cost before the count's comparison. Why: only an operator's own work moves the count, and each write still reaches every open map with its new forms. A write that found no linking pin sets `hoard.hold` too and looks again after its commit (OPUS-46, OPUS-49, OPUS-55, OPUS-56, ASTRA-45). A Map page with no cover shows its map's small file wherever a cover shows, so its map is that page's cover for the pins that link it (OPUS-64).
- **D-261222-576. A hold of the campaign, for a join, a rejoin, a role change, a removal, a leave, a handover or an account's deletion, writes first and has its views read the state before on the map read pool while its transaction stays open, as a map's own change does, and commits once they are done. It counts among the 3 holds D-261222-568 lets keep a transaction open.** Rejected: the reads before the transaction, which add their time to the write, a pass and up to 2,000 rows of the account's lists among it. Why: at every cap with every seat held, a leave of a Player named alone in 13,034 lists took 14.0 seconds with the reads first and 8.7 with them beside its transaction of 6.3 seconds, when that transaction still rewrote every list naming the account ([Appendix F](#appendix-f-measured-numbers)).
- **D-261223-33 (recorded here). A change of a map or a pin made in play stays under 5 seconds at every cap. A leave, a removal, a role change, a deletion, the purge, showing or hiding a page that thousands of passed pins link, and a request of **Delete these pins** may take longer at the caps, with no single statement over 15 of the pool's 30 seconds. The suite gates the holds at the caps as a ratio to a control hold in the same run, and the figures under 5 seconds are a record of a run by hand.** Rejected: skipping the reader-list check on lists that only lost names, and a lower bound on the lists that can name one member or on the passed pins that link one page. A gate of 5 seconds in the suite, which the control itself passed under load, 2.48 to 5.43 seconds (FABLE-66). Reading each big view's after state first, against a snapshot of the state before, is not built and is the first thing to try if these holds ever matter. Why: that campaign's other writes wait, its other holds answer `busy` past 10 seconds and are retried, another campaign meets it only as a fourth hold waiting for one of the 3 places with its executor free, no one's words are lost, and a table of six never comes near the caps (FABLE-65, [Appendix F](#appendix-f-measured-numbers)). A leave's whole cleanup is no longer one statement: D-261223-44 bounds it.
- **D-261223-44 (recorded here, for every milestone). A leave ends the membership first, then opens the cleanup's row and makes one call that takes the account out of at most 2,000 rows of reader lists in the same transaction, and the rest in batches of 2,000 after the commit, and nobody becomes a Player there again while their cleanup is open. An account's deletion only opens the cleanup rows, and each call does nothing once its row is gone. Pins' and paths' lists are a branch of main's `hoard_clean_readers()`, `hoard_clean_map_readers()`, with no trigger of their own, found with `@>` through GIN indexes. The branch raises in a preview and for a current Player. 7b takes main's `hoard_check_readers()` as it stands and adds its two tables. `chosen` asks for the role Player now, every reader of a list reads it through the current Players, the audience route's comparison and history included, and a list with none left is the DMs'.** Rejected: a cap on the pins of a campaign low enough for one query, about 20,000 lists in all, which one large campaign's map passes. A cap on the lists that may name one Player, whose refusal would count pins the asker cannot read and tell them how often others named that Player. Cleaning in batches before the seat's own statement, with the leaver marked as leaving, under which a crash halfway leaves a member who still belongs without some of their shares, where cleaning after leaves only names nobody can use. Lists that name a membership instead of an account, which changes what every list on main holds. Why: rewriting the lists that named one Player ran at 1,100 to 5,900 rows a second on a busy machine, 34 to 181 seconds at 200,000 pins and 197 to 367 at 500,000, past the pool's 30 seconds, and the caps allow 300,000 such lists at the default 50 members ([Appendix F](#appendix-f-measured-numbers)). A leave must never fail because of what others drew. A batch changes nothing any view reads, so it is no hold of the maps it touches, and the caps on pins need no word about a leave.

## Appendix A. Routes and messages

Under `/api/campaigns/:id/`. IDs are lowercase version 4 UUIDs, coordinates whole millionths from 0 to 1,000,000, strings `storable()`, and every body a strict zod object in `shared/maps.ts`. Every write declares its hold in the route catalog, the map page for each route here, as narrowing where its write can take a mark or the map from anyone, a pin's or path's deletion, its take-down, **Delete these pins** and the map's removal or replacement, as milestone 5's catalog has it (m5-coediting.md, As built), and meets `x-hoard-preview` with `400 previewing`.

| Route | Who | Body, then answer | Slow limits |
| --- | --- | --- | --- |
| `POST .../pages/:pageId/images?map=1` (4b's) | a writer of the page | the map's bytes as `image/*`, at most 32 MiB within 110 seconds on a DMs' page, then `200 {image: {id, width, height, phone, still, pack}}` after the three files, `pack` `{width, height, state: "pending"}` or null | `images:new`, an intake slot, a waiting original's place |
| `POST .../maps/:pageId/map` | a writer of the page | `{map: {image, description}}` to set or describe it, `{map: {cover: true, description}}` for **Use the cover as the map**, which takes the page's ordinary cover chosen under its lock and never its true cover, `{map: null}` to remove it, then `200 {map}`. An image whose pack failed `unused` answers `409 map_readd` | `page:writes` |
| `GET .../maps/:pageId/map` | a reader of the page, previewable | `200 {map}`, the page answer's `map`, so an open map learns its pack is made, or the page's `404` | the request limiter's 600 a minute a session |
| `GET .../images/:imageId/tiles/:pack/:level/:col/:row` | a member who reads a use of part `map` of the image, or a writer of its budget with no preview, previewable by its `preview` query | the tile's WebP, or `404 not_found` with `no-store` | `images:read` |
| `POST .../maps/:pageId/pins` | a DM pin: a DM, on a DM map. An own pin: a Player who reads the map, or the map's owner | `{own, x, y, icon, color, label?, target?}`, then `200 {pin}` | `page:writes` |
| `POST .../maps/:pageId/pins/:pinId` | its writers | `{x?, y?, icon?, color?, label?}`, a null label clearing it, then `200 {pin}` | `page:writes` |
| `DELETE .../maps/:pageId/pins/:pinId` | its writers | `200 {}` | `page:writes` |
| `POST .../members/:accountId/pins-placed` | a DM who writes, no preview, for a member of the campaign | `{}`, then `200 {}` | |
| `DELETE .../maps/:pageId/pins/passed` | a DM who writes the map, checked at each request | `200 {deleted, more}`, at most 5,000 of the map's passed pins deleted in one hold of the map, `more` true while others remain, which the tab asks again for | `page:writes` |
| `POST .../maps/:pageId/pins/:pinId/take-down` | a DM who reads the member's shared pin | `{undo?: true}`, then `200 {}`, or `404 not_found` once **Undo** has passed | `page:writes` |
| `POST .../maps/:pageId/paths` | a writer of the DM map | `{points, color, line, label?}`, then `200 {path}` | `page:writes` |
| `POST .../maps/:pageId/paths/:pathId` | the map's writers | `{points?, color?, line?, label?}`, then `200 {path}` | `page:writes` |
| `DELETE .../maps/:pageId/paths/:pathId` | the map's writers | `200 {}` | `page:writes` |
| `POST .../maps/:pageId/scale` | a writer of the map | `{scale: {a: {x, y}, b: {x, y}, distance, unit}}` or `{scale: null}`, then `200 {scale}` | `page:writes` |
| `POST .../pages/:pageId/audience` (milestone 4's) | a pin's or path's writers | `item` gains `{kind: "pin", id, target?}` and `{kind: "path", id}`, `target` a page ID or null to change or clear a pin's link (section 5.4), and `audience` gains `linked` for a DM pin with a link | `page:writes` |
| `POST .../sessions/clues` (milestone 7's) | a DM | the item gains `pin` and `path` | as milestone 7's |
| `GET .../pages/:pageId` (milestone 3's) | reader | gains `map: {image, width, height, phone, pack, description}` or null, `pack` `{name, width, height}` once made, `{state: "pending"}` while it is made, `{state: "failed", reason}` for its writers, the reason one of Appendix C's, or null | |
| `GET .../maps/:pageId/marks` | a reader of the map, previewable | `?after=pin:<id>` or `?after=path:<id>`, then `200 {pins, paths, next}`, at most 500 marks and 256 KiB, pins by ID then paths by ID, `next` the cursor or null. `503 busy` when no map read connection came within 10 seconds | the request limiter's 600 a minute a session |
| `GET .../maps/:pageId/pins/:pinId/readers` and `.../paths/:pathId/readers` | a pin's writers and, for an own pin, the DMs, under P, previewable as the DM alone | `200 {readers: [{id, name}]}`, the chosen readers who are Players now, named for the card, or `404 not_found` for anyone else | the request limiter's |
| `GET .../pages/:pageId/linked-from` (milestone 3's) | reader | gains `pins: [{map: {id, title}, pin}]` and `pinCount`, the first 50 pins it reads that link the page, and `?pins_after=<id>` for the rest in pages of 50 | |
| `POST .../pages/:pageId/duplicate` (milestone 4's) | writer | the copy gains the map, its DM pins and paths as only you, and its scale | |

**What a reader receives.** A pin is `{id, kind, x, y, icon, color, label, target, author?, audience?, canEdit}`: `kind` `"dm"` or `"own"`, `label` the writer's text or null, `target` `{id, type, title, cover}` as the viewer reads the page, its `title` the true title where the viewer reads it and otherwise the title, and its `cover` the one the viewer sees, the true cover, else the cover, else a Map page's map's small file, as `COVER` in server/pages/project.ts orders the first two, `{id, width, height, x, y}` with its focus, a map's at its center, since the card draws it as a list does, or null, `{gone: true}` for its writers when they cannot read it or it was deleted, or null with no link, `author` for an own pin `"you"`, the owner's display name while they are a member now, or null for a former member, `audience` `{kind, you?}` for a DM pin's writers and for every reader of an own pin, its list read through the current Players so a chosen list with none left gives `dms`, `you` for a chosen reader who is a Player now, `takenDown: true` for its owner while a DM's take-down holds, and `passed: true` for a DM pin's writers when it passed from a former member's seat. No form names a reader: the card loads its readers' names when it opens, through the readers route (D-261222-569). A path is `{id, points, color, line, label, audience?, canEdit}`, `audience` `{kind}` for its writers alone. The bytes a form is hashed from come from one function in `shared/maps.ts`, with a test vector. The scale is `{a, b, distance, unit}` for the map's writers, `{unit, perWidth}` for every other reader, `perWidth` to 6 significant digits, or null.

**Messages.** `opened` (milestone 5's) gains `map: {image, width, height, levels, scale, canPlace, archived, view}` for a page with a map, the map's own facts and no mark, `canPlace` without the archive or the trash, and `view` false when the socket's view of the map was not admitted. `marks` is a subscription message, `{t: "marks", page, map?, archived?, pins?: {put, remove}, paths?: {put, remove}, scale?}`, `{t: "marks", page, reset: true, map, scale, canPlace, archived}`, or `{t: "marks", page, reset: true}` when the map's facts could not be read, which makes the tab open the page again, or `{t: "marks", page, view: false}` when the socket's view of that page closed, sent after each hold that changes what a view reads on the map and by each campaign's minute task, to each socket of that view, never logged. A message holds at most 500 changes. An archive or a reopen sends `archived` alone. The client sends one new message, `{t: "show_pins", page}`, for a page it has open, which moves the socket's map view opened last there: the page it leaves gets `view: false`, and the page it names gets `reset`.

## Appendix B. Error codes

| Code | Status | Words |
| --- | --- | --- |
| `too_large` (a map) | 413 | "That map is over 32 MB. Save it as a JPEG and try again." |
| `image_too_big` (4b's) | 422 | 4b's words |
| `busy` (4b's) | 503 | 4b's words, retried for 60 seconds |
| `no_map` | 409 | "This page has no map yet." |
| `map_readd` | 409 | "This picture's full-size version was dropped while it waited. Add the file again." |
| `map_pin_limit`, `cap: "map"` | 409 | "This map has 500 pins, the most it can hold. Delete one first." |
| `map_pin_limit`, `cap: "member"` | 409 | "You have 100 pins on this map, the most you can place. Delete one first.", or "You have 1,000 pins in this campaign, the most you can place.", or at the ceiling "You've placed 3,000 pins in this campaign. Remove some of yours to place more." |
| `campaign_storage` (milestone 6's) | 409 | milestone 6's words for the join, and for a DM's invites "This campaign holds more than 5,000 pins passed from former members. Delete some on its maps to let new members join." |
| `map_pin_exists` | 409 | "You already have a pin for this page here." with the pin's ID |
| `map_path_limit` | 409 | "This map has 50 paths, the most it can hold. Delete one first." |
| `page_space` (milestone 6's) | 409 | for a DM's pin, path or scale with `cap: "campaign"` "The DMs' pages are out of room. Delete or shorten some DM pages, pins or paths first.", and for an owned map's scale milestone 6's words for its `cap` |
| `target_refused` | 400 | "That page isn't available to link. Choose another." |
| `invalid_body` | 400 | "That couldn't be saved. Try again." |
| `not_found`, `read_only`, `page_in_trash`, `image_space`, `previewing`, `storage_full` | as before | as before |

## Appendix C. Screen states and words

| Screen | State | Words |
| --- | --- | --- |
| Map page | no map, for a writer | **Add the map**, "A map up to 8,192 pixels across, as a JPEG, PNG, WebP or GIF up to 32 MB.", **Choose a file**, "Or paste a picture or its address.", **Use the cover as the map** |
| | no map, for a reader | "No map yet." |
| | making the pack | "Making the full-size map…" |
| | pack failed, for a writer alone | by its reason: `tries` and `restore` "This map shows at 2,048 pixels. Add it again for full detail.", `space` "This map shows at 2,048 pixels. The DMs' image storage is full, so its full-size version wasn't made. Delete some images, then add it again.", `detail` "This map shows at 2,048 pixels. It's too detailed to store at full size. Add a smaller or simpler version for full detail.", `unused` "This map's full-size version was dropped while it waited. Add the file again for full detail." |
| | redrawn by the device | "Your device can send this map at 4,096 pixels across. Add it from a computer for full detail." |
| | still map on a phone | the map with its pins, "Tap to explore the map." for a screen reader's name |
| Map viewer | stage | "Map: World map. Arrow keys move, plus and minus zoom, brackets go from pin to pin." |
| | status after a change | "World map, zoom 50%, 12 pins in view" |
| | toolbar | **Add pin**, **Draw path**, **Measure**, **Pins**, **Zoom in**, **Zoom out**, **Fit**, **Full screen**, **Done**, and the menu's **Labels**, **Set scale**, **Replace map**, **Describe map** |
| | offline write | "Pins and paths need a connection." |
| | no scale, for a DM | "Set the map's scale to see distances." with **Set scale** |
| Add pin | placing | "Move the map under the pin, then Place here.", **Place here**, **Cancel**, and by keyboard "Arrow keys move the map. Enter places the pin." |
| Place on a map | the sheet | "Place The Docks on a map", the maps by title, "No maps you can place on yet." when there are none |
| | placing | "Place The Docks on World map. Move the map under the pin, then Place here." |
| Pin card | reader | the label or title, the type, **Open**, "Bree's pin" or "Your pin" for an own pin |
| | writer | **Edit**, **Move**, **Who sees this…**, **Delete**, then "Pin deleted." with **Undo**, then "Put back as Only you." or "Put back as Only me." |
| | a DM on a member's shared pin | **Take it down**, then "Pin taken down. Only Bree can see it now." with **Undo** |
| | its owner, taken down | "A DM took this pin down. Only you can see it." |
| | gone | "That pin isn't here anymore." |
| | a link the writer cannot read, or deleted | "The page this pin opens isn't available." in place of **Open** |
| | link change confirm | "Everyone in the party who can open this map and its page will see this pin.", or the chosen players' words, **Change link**, **Cancel** |
| Delete page | a map | milestone 3's box, and "Players' pins on this map are deleted too." |
| Members | a member's menu, for a DM | **Let them place more pins**, its box "Bree can place pins again, counting only the pins on maps Bree can open now. Use this when Bree has placed 3,000 and some are on maps hidden from Bree.", **Let them place more**, **Cancel**, then "Bree can place more pins." |
| Leave | the box | milestone 6's words, and "Your shared pins on the DMs' maps pass to them 30 days after you leave, unless you rejoin, and your other pins are deleted then." |
| Account deletion | the box | milestone 6's words, and "Your shared pins on the DMs' maps pass to them. Your other pins are deleted." |
| Pin editor | fields | **Label**, "Shown on the map. Leave empty to use the page's name.", **Opens**, **Icon**, **Color** |
| Picker | a DM pin | **Only you**, **The party**, **Choose players**, **Whoever can open The Docks** with "Follows who can open The Docks.", and under each "Players see this pin only if they can also open The Docks." |
| | an own pin | milestone 6's note choices and lines |
| | a map the party does not read | "Only those who can open this map see it." |
| Path | drawing | "Tap points along the way. Tap the last point again to finish.", **Undo point**, **Done**, **Cancel**, and the running length |
| | card | "112 miles", then **On foot or by wagon**: "Slow 6 days, 2 hours · Normal 4 days, 6 hours · Fast 3 days, 6 hours", **On horseback, with one hour at a gallop each day**: "Slow 5 days, 5 hours · Normal 4 days, 1 hour · Fast 3 days, 2 hours", and "A day's travel is 18, 24 or 30 miles." |
| | keyboard | "Move the map under the cross. Enter adds a point, Backspace takes one back." |
| Set scale | handles | "Drag the two ends to a distance you know, then enter it.", **Distance**, **Miles** or **Feet**, **Save scale**, **Remove scale** |
| Measure | | "Tap points to measure. Nothing is saved.", the length and times, **Done** |
| Replace map | another shape | "This map has another shape. Pins and paths keep their places by fraction and may need moving." |
| Linked from | a pin row | "Pin on World map", and past 50 "Pins on maps (240)" with **Show all** |
| Map viewer | a count button | "12 pins", named "12 pins here. Zoom in to see them." |
| Pins list | heading | "1,240 pins" |
| | a DM's filter | **Passed from former members**, "312 pins passed from former members", **Delete these pins**, its box "Delete the 312 pins passed from former members on World map? This can't be undone.", **Delete pins**, **Cancel**, then "312 pins deleted.", or when a request fails "Deleted 5,000 of 12,000 pins passed from former members. Try again to delete the rest." |
| History | a pin's change | "Pin The Docks shared with the party", "Path Old Road shown to Bree" |
| New for you | a pin | "A pin on World map · Revealed to the party · Dec 4" |

## Appendix D. Log lines

| Line | Level | Fields |
| --- | --- | --- |
| `map made` | info | `campaign`, `image`, `width`, `height`, `mapWidth`, `mapHeight`, `ms`, after the three files |
| `map pack step` | info | `image`, `step` (`copy`, `level`), `level`, `ms`, `peakMiB` |
| `map pack made` | info | `campaign`, `image`, `tiles`, `packBytes`, `ms` |
| `map pack failed` | warn | `campaign`, `image`, `reason` (`space`, `detail`, `tries`, `unused`, `restore`), `tries` |
| `map set` | info | `campaign`, `page`, `image` or null, `account` |
| `map pin changed` | info | `campaign`, `page`, `pin`, `action` (`placed`, `changed`, `deleted`, `taken down`, `put back`), `own`, `account` |
| `map path changed` | info | `campaign`, `page`, `path`, `action`, `account` |
| `map scale set` | info | `campaign`, `page`, `account` |
| `map pins passed` | info | `campaign`, `account`, `passed`, `deleted`, at a seat's end |
| `map hold marks` | info | `campaign`, `page`, `views`, `difference`, `reset`, `ms`, after a hold's marks recheck that read more than one view |
| `map outside write` | warn | `campaign`, `views`, `table`, when a campaign's minute task finds a new count of writes no hold made and sends `reset` to its open map views, `table` the one that moved the count last |
| `map pack refused` | warn | `image`, `reason`, when `readPackIndex()` refuses a pack the child wrote, whose tiles then answer `404` |

No line holds a label, a coordinate, an icon, a color, a target, a distance, a unit or a file name.

## Appendix E. The schema's security SQL

Written out in full after section 1's tables. The probe extracted section 1's SQL and this appendix's from this note and applied all of it as the schema's owner to main's schema with milestone 6's R, its notes and shares and milestone 7's checklist, and ran every row of section 5.1 and section 2's table, and each check of section 12 that SQL decides, as the app's role ([Appendix F](#appendix-f-measured-numbers)). RLS is enabled on each table, as on every campaign table, so the definer steps owned by the schema's owner pass it.

```sql
alter table map_scales enable row level security;
alter table map_pins enable row level security;
alter table map_paths enable row level security;
alter table mark_outside_writes enable row level security;

-- The members whose own pins others read on a map, by the owner's role: the campaign's DMs, and those who read
-- the party's maps, its Players, Viewers and those whose seat a departure's row still holds. Each is one set a
-- statement, so P reads an owner's role from a hashed set, never once a row.
create or replace function hoard_map_dms() returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select account_id from public.campaign_members where campaign_id = public.hoard_campaign_id() and role = 'dm' $$;
create or replace function hoard_map_party() returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select account_id from public.campaign_members
         where campaign_id = public.hoard_campaign_id() and role in ('player', 'viewer')
        union all
        select account_id from public.page_owner_departures where campaign_id = public.hoard_campaign_id() $$;
-- The campaign's Players now, through which every reader of a pin's or path's list reads it (D-261223-44): a name
-- kept until its reader cleanup runs is nobody's, so a chosen list with no current Player reads as the DMs'.
create or replace function hoard_map_players() returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select account_id from public.campaign_members where campaign_id = public.hoard_campaign_id() and role = 'player' $$;

-- Whether a member reads a page, R as that member's own session reads it with no preview: the definer steps below
-- and the property test that P's owner clause matches it read this.
create or replace function hoard_member_reads_page(account uuid, page uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (
    select 1 from public.pages m
      left join public.campaign_members cm on cm.campaign_id = m.campaign_id and cm.account_id = account
     where m.campaign_id = public.hoard_campaign_id() and m.id = page
       and (m.owner_id = account
         or (cm.role = 'dm' and m.audience <> 'author' and (m.owner_id is null or m.trashed_at is null or m.taken_down_at is not null))
         or (m.trashed_at is null and m.audience = 'party'
             and (cm.role in ('player', 'viewer')
                  or exists (select 1 from public.page_owner_departures d where d.campaign_id = m.campaign_id and d.account_id = account)))
         or (m.trashed_at is null and m.audience = 'chosen' and cm.role = 'player' and account = any (m.readers)))) $$;

-- P. The map under the pages policies, its owner still reading it for an own pin, then its writers, or its target
-- readable (or never set) and its audience admitting the viewer, a preview of its owner among them. A chosen map's
-- list counts its owner only while they are a Player now, as hoard_member_reads_page() has it, since a name stays in
-- the list until its reader cleanup runs (D-261223-44).
drop policy if exists map_pins_read on map_pins;
create policy map_pins_read on map_pins for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages m where m.campaign_id = map_pins.campaign_id and m.id = map_pins.page_id
                and (map_pins.owner_id is null or m.owner_id = map_pins.owner_id
                  or (m.audience <> 'author' and (m.owner_id is null or m.trashed_at is null or m.taken_down_at is not null)
                      and map_pins.owner_id in (select hoard_map_dms()))
                  or (m.trashed_at is null and m.audience = 'party' and map_pins.owner_id in (select hoard_map_party()))
                  or (m.trashed_at is null and m.audience = 'chosen' and map_pins.owner_id = any (m.readers)
                      and map_pins.owner_id in (select hoard_map_players()))))
  and ((owner_id is null and (select hoard_viewer_role()) = 'dm')
    or (owner_id = (select hoard_account_id()) and (select hoard_preview()) = ''
        and (select hoard_role(hoard_campaign_id())) is not null)
    or ((not had_target
         or exists (select 1 from pages t where t.campaign_id = map_pins.campaign_id and t.id = map_pins.target_id))
        and (audience = 'linked'
          or (audience <> 'author' and (select hoard_viewer_role()) = 'dm')
          or (audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer'))
          or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any (readers))
          or (owner_id = (select hoard_viewer_id()) and (select hoard_preview()) <> '' and audience <> 'author')))));

-- Placing a pin: a DM pin by a DM on a DM map, an own pin by its owner, a Player or the map's owner, on a map they
-- read outside the trash, never in a preview or an archived campaign. The target is the trigger's.
drop policy if exists map_pins_make on map_pins;
create policy map_pins_make on map_pins for insert with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
  and taken_down_at is null
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm'
        and exists (select 1 from pages m where m.campaign_id = map_pins.campaign_id and m.id = map_pins.page_id
                      and m.owner_id is null and m.trashed_at is null))
    or (owner_id = (select hoard_account_id())
        and exists (select 1 from pages m where m.campaign_id = map_pins.campaign_id and m.id = map_pins.page_id
                      and m.trashed_at is null
                      and ((select hoard_role(hoard_campaign_id())) = 'player' or m.owner_id = (select hoard_account_id()))))));

-- Changing and deleting a pin: its writers by kind alone, whatever its target, a promoted DM keeping their own.
drop policy if exists map_pins_change on map_pins;
create policy map_pins_change on map_pins for update using (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
  and exists (select 1 from pages m where m.campaign_id = map_pins.campaign_id and m.id = map_pins.page_id and m.trashed_at is null)
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm') or owner_id = (select hoard_account_id())))
  with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm') or owner_id = (select hoard_account_id())));
drop policy if exists map_pins_delete on map_pins;
create policy map_pins_delete on map_pins for delete using (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
  and exists (select 1 from pages m where m.campaign_id = map_pins.campaign_id and m.id = map_pins.page_id and m.trashed_at is null)
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm') or owner_id = (select hoard_account_id())));

-- A new target must be one the writer reads now. A target kept, cleared or cleared by its page's deletion passes,
-- so a writer moves, relabels, unlinks and deletes a pin whose page they no longer read. Only the take-down steps
-- set the mark and only the pass sets passed_at, and its owner's sharing clears the mark. Runs as invoker, and
-- passes at once for the table's owner, so the foreign key's action and the definer steps pass.
create or replace function hoard_map_pin_columns() returns trigger language plpgsql
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if current_user = (select r.rolname from pg_class c join pg_roles r on r.oid = c.relowner where c.oid = tg_relid) then
    return new;
  end if;
  if new.target_id is not null and (tg_op = 'INSERT' or new.target_id is distinct from old.target_id)
     and not exists (select 1 from public.pages t where t.campaign_id = new.campaign_id and t.id = new.target_id) then
    raise exception 'that page is not available to link' using errcode = 'check_violation', constraint = 'map_pins_target_readable';
  end if;
  if tg_op = 'INSERT' then
    if new.taken_down_at is not null or new.down_audience is not null or cardinality(new.down_readers) > 0
       or new.passed_at is not null then
      raise exception 'only the take-down step and the pass mark a pin' using errcode = 'insufficient_privilege';
    end if;
  elsif old.taken_down_at is not null and new.audience <> 'author' then
    new.taken_down_at := null;
    new.down_audience := null;
    new.down_readers := '{}';
  end if;
  return new;
end $$;
drop trigger if exists map_pin_columns on map_pins;
create trigger map_pin_columns before insert or update on map_pins for each row execute function hoard_map_pin_columns();

-- Paths: DMs' alone, on DM maps.
drop policy if exists map_paths_read on map_paths;
create policy map_paths_read on map_paths for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages m where m.campaign_id = map_paths.campaign_id and m.id = map_paths.page_id)
  and ((select hoard_viewer_role()) = 'dm'
    or (audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer'))
    or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any (readers))));
drop policy if exists map_paths_make on map_paths;
create policy map_paths_make on map_paths for all using (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
  and (select hoard_role(hoard_campaign_id())) = 'dm'
  and exists (select 1 from pages m where m.campaign_id = map_paths.campaign_id and m.id = map_paths.page_id
                and m.owner_id is null and m.trashed_at is null))
  with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
  and (select hoard_role(hoard_campaign_id())) = 'dm'
  and exists (select 1 from pages m where m.campaign_id = map_paths.campaign_id and m.id = map_paths.page_id
                and m.owner_id is null and m.trashed_at is null));

-- The scale: read with the map, written by the map's writers (the DMs of a DM map, the owner of an owned one).
drop policy if exists map_scales_read on map_scales;
create policy map_scales_read on map_scales for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages m where m.campaign_id = map_scales.campaign_id and m.id = map_scales.page_id));
drop policy if exists map_scales_make on map_scales;
create policy map_scales_make on map_scales for all using (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
  and exists (select 1 from pages m where m.campaign_id = map_scales.campaign_id and m.id = map_scales.page_id
                and m.trashed_at is null
                and ((m.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or m.owner_id = (select hoard_account_id()))))
  with check (
  (select hoard_no_preview()) and campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
  and exists (select 1 from pages m where m.campaign_id = map_scales.campaign_id and m.id = map_scales.page_id
                and m.trashed_at is null
                and ((m.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
                  or m.owner_id = (select hoard_account_id()))));

-- The server's count, read by each campaign's minute task, which runs with no account.
drop policy if exists mark_outside_writes_read on mark_outside_writes;
create policy mark_outside_writes_read on mark_outside_writes for select using ((select hoard_account_id()) is null);

-- Milestone 6's share times whole, with a pin as a third kind of item: a pin's row reads to its recipient, with no
-- preview, only while they read the pin under P, as a page's reads under R and a note's under NR.
drop policy if exists item_shares_read on item_shares;
create policy item_shares_read on item_shares for select using (
  campaign_id = (select hoard_campaign_id()) and (select hoard_preview()) = ''
  and ((recipient = 'reader' and reader_id = (select hoard_account_id()) and (select hoard_role(hoard_campaign_id())) = 'player')
    or (recipient = 'party' and (select hoard_role(hoard_campaign_id())) in ('player', 'viewer'))
    or (recipient = 'dms' and (select hoard_role(hoard_campaign_id())) = 'dm'))
  and (exists (select 1 from pages p where p.campaign_id = item_shares.campaign_id and p.id = item_shares.page_id)
    or exists (select 1 from page_notes n where n.campaign_id = item_shares.campaign_id and n.id = item_shares.note_id)
    or exists (select 1 from map_pins mp where mp.campaign_id = item_shares.campaign_id and mp.id = item_shares.pin_id)));

-- The page's row lock, milestone 6's hoard_lock_page() whole, with 7b's branch. It refuses an asker with no seat,
-- who cannot write or is in a preview. With a note named, it admits milestone 6's NW of that note on this page:
-- its author, any DM once it passed to the DMs, or a DM or Player while the party edits it on a party page outside
-- the trash. With no note, it admits S of the page, a DM on a DMs' page or on an owned page the DMs read outside
-- the trash, which takes in a promoted DM's own pin on a member's map, and 7b's writer of an own pin: a Player or
-- the map's owner who reads it outside the trash.
create or replace function hoard_lock_page(page uuid, note uuid) returns boolean language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  me uuid := public.hoard_account_id();
  role text := public.hoard_role(public.hoard_campaign_id());
  m record;
  n record;
begin
  if not public.hoard_no_preview() or me is null or role is null or not public.hoard_can_write() then
    return false;
  end if;
  select owner_id, audience, trashed_at into m from public.pages where campaign_id = public.hoard_campaign_id() and id = page;
  if not found then return false; end if;
  if note is not null then
    select author_id, audience, trashed_at, party_edits into n from public.page_notes
     where campaign_id = public.hoard_campaign_id() and id = note and page_id = page;
    if not found or not (n.author_id is not distinct from me or (n.author_id is null and role = 'dm')
                         or (n.party_edits and m.audience = 'party' and m.trashed_at is null and role in ('dm', 'player'))) then
      return false;
    end if;
  elsif not ((role = 'dm' and (m.owner_id is null or (m.audience <> 'author' and m.trashed_at is null)))
             or (m.trashed_at is null and (role = 'player' or m.owner_id is not distinct from me)
                 and public.hoard_member_reads_page(me, page))) then
    return false;
  end if;
  perform 1 from public.pages where campaign_id = public.hoard_campaign_id() and id = page for no key update;
  return true;
end $$;

-- The owners of the shared own pins on a map who read it, as the caller's transaction sees it. A hold that changes
-- a map's audience, readers or trash reads it before and after its write in the same transaction (section 5.8). It
-- applies hoard_member_reads_page()'s clause to every owner in one pass, which the property test holds equal to it.
create or replace function hoard_map_owners(map uuid) returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select o.owner_id
          from (select distinct p.owner_id from public.map_pins p
                 where p.campaign_id = public.hoard_campaign_id() and p.page_id = map
                   and p.owner_id is not null and p.audience <> 'author') o
          join public.pages m on m.campaign_id = public.hoard_campaign_id() and m.id = map
          left join public.campaign_members cm on cm.campaign_id = m.campaign_id and cm.account_id = o.owner_id
         where m.owner_id = o.owner_id
            or (cm.role = 'dm' and m.audience <> 'author' and (m.owner_id is null or m.trashed_at is null or m.taken_down_at is not null))
            or (m.trashed_at is null and m.audience = 'party'
                and (cm.role in ('player', 'viewer')
                     or exists (select 1 from public.page_owner_departures d
                                 where d.campaign_id = m.campaign_id and d.account_id = o.owner_id)))
            or (m.trashed_at is null and m.audience = 'chosen' and cm.role = 'player' and o.owner_id = any (m.readers)) $$;

-- Whether a DM, as themselves, reads an own pin now: P's DM branch with no policy, for the take-down step.
create or replace function hoard_dm_reads_pin(pin uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (
    select 1 from public.map_pins p join public.pages m on m.campaign_id = p.campaign_id and m.id = p.page_id
     where p.campaign_id = public.hoard_campaign_id() and p.id = pin and p.owner_id is not null and p.audience <> 'author'
       and m.audience <> 'author' and (m.owner_id is null or m.trashed_at is null or m.taken_down_at is not null)
       and public.hoard_member_reads_page(p.owner_id, p.page_id)
       and (not p.had_target
            or exists (select 1 from public.pages t where t.campaign_id = p.campaign_id and t.id = p.target_id
                         and t.audience <> 'author' and (t.owner_id is null or t.trashed_at is null or t.taken_down_at is not null)))) $$;

-- Take it down: a DM who writes and reads a member's shared pin makes it its owner's Only me, marked, keeping its
-- audience for Undo, its list through the current Players, so no name whose reader cleanup is open is copied
-- (D-261223-44). Undo, in the toast's seconds, puts the audience back while the pin is unchanged, which the one time
-- both columns take tells, again with only current Players.
create or replace function hoard_take_down_pin(pin uuid) returns boolean language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  map uuid;
  at timestamptz;
begin
  if not public.hoard_no_preview() or public.hoard_role(public.hoard_campaign_id()) is distinct from 'dm'
     or not public.hoard_can_write() then
    return false;
  end if;
  select page_id into map from public.map_pins where campaign_id = public.hoard_campaign_id() and id = pin;
  if not found then return false; end if;
  perform 1 from public.pages where campaign_id = public.hoard_campaign_id() and id = map for no key update;
  if not public.hoard_dm_reads_pin(pin) then return false; end if;
  at := clock_timestamp();
  update public.map_pins
     set down_audience = case when audience = 'chosen' and not (readers && array(select public.hoard_map_players()))
                              then 'dms' else audience end,
         down_readers = array(select r from unnest(readers) r where r in (select public.hoard_map_players())),
         audience = 'author', readers = '{}', taken_down_at = at, updated_at = at
   where id = pin;
  return true;
end $$;
create or replace function hoard_undo_take_down_pin(pin uuid) returns boolean language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  map uuid;
  kept uuid[];
begin
  if not public.hoard_no_preview() or public.hoard_role(public.hoard_campaign_id()) is distinct from 'dm'
     or not public.hoard_can_write() then
    return false;
  end if;
  select page_id into map from public.map_pins where campaign_id = public.hoard_campaign_id() and id = pin;
  if not found then return false; end if;
  perform 1 from public.pages where campaign_id = public.hoard_campaign_id() and id = map for no key update;
  select array(select r from unnest(p.down_readers) r
                where exists (select 1 from public.campaign_members cm
                               where cm.campaign_id = p.campaign_id and cm.account_id = r and cm.role = 'player'))
    into kept from public.map_pins p
   where p.id = pin and p.taken_down_at > clock_timestamp() - interval '30 seconds' and p.updated_at = p.taken_down_at;
  if not found then return false; end if;
  update public.map_pins
     set audience = case when down_audience = 'chosen' and cardinality(kept) = 0 then 'dms' else down_audience end,
         readers = case when down_audience = 'chosen' then kept else '{}' end,
         down_audience = null, down_readers = '{}', taken_down_at = null, updated_at = clock_timestamp()
   where id = pin;
  return true;
end $$;

-- Reader lists and a leave (D-261223-44). A member who leaves or stops being a Player leaves the pins' and paths'
-- lists through this branch of main's hoard_clean_readers(), which takes them out of at most 2,000 rows in the
-- leave's own transaction and the rest in batches after its commit, and nothing on campaign_members of its own. Until
-- then a list may keep their name, which reads nothing: P's chosen branch asks for the role player now, and every
-- form, count and route reads a list through the current Players, so a list with none left is the DMs'. So a batch
-- changes nothing a view reads and sends no marks. The app's loop sets hoard.hold for the batches after the commit,
-- never this function or hoard_clean_readers(), since the leave's own call runs inside the leave's transaction, and
-- a removal or a role change an operator makes by SQL must still raise the count of outside writes. An emptied
-- chosen list falls back to dms (Only you on a DM pin, Me and the DM on an own pin). It writes no history and no
-- updated_at. It reads each list through the GIN indexes. Only hoard_clean_readers() calls it, with what is left of
-- the call's 2,000 rows, under the campaign's lock and while the account's cleanup row is open, the leave's own call
-- included, since the membership's trigger opens the row before it calls, and it answers how many it changed. Main's
-- last look, which alone deletes the cleanup's row, tests these three lists too. In a preview, as every writing
-- definer, and for someone who is a Player there now it raises, never letting the call read as done.
create or replace function hoard_clean_map_readers(c uuid, a uuid, budget int) returns int language plpgsql
  security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  done int := 0;
  n int;
begin
  if not public.hoard_no_preview()
     or exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = a and m.role = 'player') then
    raise exception 'hoard_clean_map_readers() cleans no list in a preview or of a current Player'
      using errcode = 'insufficient_privilege';
  end if;
  update public.map_pins p
     set readers = array_remove(p.readers, a),
         audience = case when p.audience = 'chosen' and cardinality(array_remove(p.readers, a)) = 0
                         then 'dms' else p.audience end
   where p.id in (select id from public.map_pins
                   where campaign_id = c and cardinality(readers) > 0 and readers @> array[a] limit greatest(budget, 0));
  get diagnostics n = row_count;
  done := done + n;
  update public.map_pins p
     set down_readers = array_remove(p.down_readers, a),
         down_audience = case when cardinality(array_remove(p.down_readers, a)) = 0 then 'dms' else p.down_audience end
   where p.id in (select id from public.map_pins
                   where campaign_id = c and cardinality(down_readers) > 0 and down_readers @> array[a]
                   limit greatest(budget - done, 0));
  get diagnostics n = row_count;
  done := done + n;
  update public.map_paths p
     set readers = array_remove(p.readers, a),
         audience = case when p.audience = 'chosen' and cardinality(array_remove(p.readers, a)) = 0
                         then 'dms' else p.audience end
   where p.id in (select id from public.map_paths
                   where campaign_id = c and cardinality(readers) > 0 and readers @> array[a] limit greatest(budget - done, 0));
  get diagnostics n = row_count;
  return done + n;
end $$;

-- Main's reader-list check, hoard_check_readers(), as it stands when 7b is built, with map_pins and map_paths added
-- to the tables it accepts, the one change commit 3 makes to it, as milestone 6 adds its own: every ID a write adds
-- is a current Player of its campaign and a list holds each once, the added IDs checked under the campaign's lock in
-- shared mode, only tried, so a membership change cannot commit between the check and the write. A name the row
-- already held may be someone's whose reader cleanup is still open (D-261223-44), which reads nothing, and no copy
-- carries it. A batch sets hoard.forgetting, so a list that only lost the leaver passes.
drop trigger if exists map_pins_readers_players on map_pins;
create trigger map_pins_readers_players before insert or update of readers, campaign_id on map_pins
  for each row execute function hoard_check_readers();
drop trigger if exists map_paths_readers_players on map_paths;
create trigger map_paths_readers_players before insert or update of readers, campaign_id on map_paths
  for each row execute function hoard_check_readers();

-- hoard_trim_history() with its trim by group: the rest of milestone 4's function is unchanged.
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
  if new.pin_id is null and new.path_id is null then
    delete from public.reveals where id in (
      select id from public.reveals where page_id = new.page_id and pin_id is null and path_id is null
       order by seq desc offset 500);
  else
    delete from public.reveals where id in (
      select id from public.reveals where page_id = new.page_id and (pin_id is not null or path_id is not null)
       order by seq desc offset 500);
  end if;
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

-- hoard_pass_to_dms()'s branch for pins, run in the transaction that ends the seat, after the leaver's pages have
-- passed: a pin passes as a DM pin, in the audience it had, only while it sits on a DMs' map its owner still reads
-- (P's owner clause, the leaver's own maps that just passed counting as theirs), is shared, not taken down, and links
-- nothing or a page the DMs read. Every other pin of theirs is deleted. `own_maps` are the maps that were the
-- leaver's before this call. A seat's end is a departure's row deleted, the member long gone from campaign_members,
-- or an account's deletion, the member still in it.
create or replace function hoard_pass_map_pins(c uuid, account uuid, own_maps uuid[], mode text)
  returns table (passed int, deleted int) language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  n_passed int;
  n_deleted int;
  at timestamptz := clock_timestamp();
begin
  if not public.hoard_no_preview() or mode not in ('departure', 'account') then
    raise exception 'hoard_pass_map_pins() takes a mode, departure or account, with no preview'
      using errcode = 'insufficient_privilege';
  end if;
  with passing as (
    select p.id from public.map_pins p join public.pages m on m.campaign_id = p.campaign_id and m.id = p.page_id
     where p.campaign_id = c and p.owner_id = account and p.audience <> 'author' and p.taken_down_at is null
       and m.owner_id is null
       and (m.id = any (own_maps)
         or (m.audience <> 'author' and exists (select 1 from public.campaign_members cm
                                                 where cm.campaign_id = c and cm.account_id = account and cm.role = 'dm'))
         or (m.trashed_at is null and m.audience = 'party')
         or (mode = 'account' and m.trashed_at is null and m.audience = 'chosen' and account = any (m.readers)
             and exists (select 1 from public.campaign_members cm
                          where cm.campaign_id = c and cm.account_id = account and cm.role = 'player')))
       and (not p.had_target
            or exists (select 1 from public.pages t where t.campaign_id = c and t.id = p.target_id
                         and t.audience <> 'author' and (t.owner_id is null or t.trashed_at is null or t.taken_down_at is not null)))
  ), moved as (
    update public.map_pins p
       set owner_id = null, passed_at = at, updated_at = at
      from passing where p.id = passing.id
    returning p.id
  )
  select count(*) into n_passed from moved;
  delete from public.map_pins where campaign_id = c and owner_id = account;
  get diagnostics n_deleted = row_count;
  delete from public.map_pins_placed where campaign_id = c and account_id = account;
  return query select n_passed, n_deleted;
end $$;

-- Whether the statement runs as a table's owner, which a foreign key's cascade and every definer step do, and the
-- app's role never does. An invoker function, so a trigger's WHEN reads the writer's role.
create or replace function hoard_acting_as_owner(t regclass) returns boolean language sql stable
  set search_path = pg_catalog
  as $$ select c.relowner = (select r.oid from pg_roles r where r.rolname = current_user) from pg_class c where c.oid = t $$;

-- The 3,000 ceiling's count moves here alone (section 5.6). A placement raises it, and past 3,000 the table's check
-- refuses it. It falls with the row it removes: for the member's own removal, a delete by the app's role, which only
-- a pin's owner may make, and for their pins on a map of theirs when that map goes, which they see go. A cascade and
-- the pass run as the table's owner, so no hiding, take-down or deletion of a map that is not theirs moves it, and a
-- hidden map and a deleted one leave the same count.
create or replace function hoard_pins_placed_moved() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid = 'public.map_pins'::regclass and tg_op = 'INSERT' then
    insert into public.map_pins_placed as n (campaign_id, account_id, placed) values (new.campaign_id, new.owner_id, 1)
      on conflict (campaign_id, account_id) do update set placed = n.placed + 1;
  elsif tg_relid = 'public.map_pins'::regclass and tg_op = 'DELETE' then
    update public.map_pins_placed set placed = greatest(placed - 1, 0)
     where campaign_id = old.campaign_id and account_id = old.owner_id;
  elsif tg_relid = 'public.pages'::regclass and tg_op = 'DELETE' then
    -- A campaign's or an account's deletion takes the row with it, and an update meanwhile would fail its key.
    update public.map_pins_placed n
       set placed = greatest(n.placed - (select count(*) from public.map_pins p
                                          where p.campaign_id = old.campaign_id and p.page_id = old.id
                                            and p.owner_id = old.owner_id), 0)
     where n.campaign_id = old.campaign_id and n.account_id = old.owner_id
       and exists (select 1 from public.campaigns where id = old.campaign_id)
       and exists (select 1 from public.users where id = old.owner_id);
    return old;
  else
    raise exception 'hoard_pins_placed_moved() runs only as the triggers on map_pins and pages'
      using errcode = 'insufficient_privilege';
  end if;
  return null;
end $$;
drop trigger if exists map_pins_placed_added on map_pins;
create trigger map_pins_placed_added after insert on map_pins
  for each row when (new.owner_id is not null) execute function hoard_pins_placed_moved();
drop trigger if exists map_pins_placed_removed on map_pins;
create trigger map_pins_placed_removed after delete on map_pins
  for each row when (old.owner_id is not null and not hoard_acting_as_owner('public.map_pins'))
  execute function hoard_pins_placed_moved();
drop trigger if exists pages_pins_placed_gone on pages;
create trigger pages_pins_placed_gone before delete on pages
  for each row when (old.owner_id is not null) execute function hoard_pins_placed_moved();

-- Let them place more pins, a DM's action on a member's row (section 5.6). The count becomes the member's own pins on
-- the maps they read now, but never below their pins that exist less 3,000 and never above 3,000, so their pins less
-- their count stay at 3,000 or less and a seat holds at most 6,000. While at most 3,000 of their pins stand on maps
-- hidden from them it gives the first, so what they may place next tells a hidden map from a deleted one no more than
-- before (Appendix K). It deletes nothing and refuses nothing. A DM who writes, with no preview, for a member of the
-- campaign, both counts read in one statement under the count's row lock that every placement takes.
create or replace function hoard_reset_pins_placed(account uuid) returns void language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  c uuid := public.hoard_campaign_id();
begin
  if not public.hoard_no_preview() or not coalesce(public.hoard_can_write() and public.hoard_role(c) = 'dm', false)
     or not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = account) then
    raise exception 'hoard_reset_pins_placed() takes a member, from a DM who writes' using errcode = 'insufficient_privilege';
  end if;
  insert into public.map_pins_placed (campaign_id, account_id) values (c, account) on conflict do nothing;
  perform 1 from public.map_pins_placed where campaign_id = c and account_id = account for update;
  update public.map_pins_placed
     set placed = (select least(3000, greatest(count(*) filter (where public.hoard_member_reads_page(account, p.page_id)),
                                               count(*) - 3000))
                     from public.map_pins p where p.campaign_id = c and p.owner_id = account)
   where campaign_id = c and account_id = account;
end $$;

alter table map_pins_placed enable row level security;
drop policy if exists map_pins_placed_read on map_pins_placed;
create policy map_pins_placed_read on map_pins_placed for select using (
  campaign_id = (select hoard_campaign_id()) and account_id = (select hoard_account_id()) and (select hoard_preview()) = '');

-- The join's term for passed pins (section 7): true while the campaign holds more than 5,000, read after the pass a
-- freed seat's rejoin runs first, so the join answers 409 campaign_storage. It reads at most 5,001 index rows.
create or replace function hoard_map_passed_full(c uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.map_pins where campaign_id = c and passed_at is not null offset 5000) $$;

-- The marks a hold can change on the maps open on sockets (section 5.8), read before the hold's transaction with no
-- policy. The hold names what its write touches: `pages` whose readers, trash or shown name change, `accounts` that
-- leave, are removed or change role, and the pins and paths it writes. A reader list's change shows in a form only
-- when it empties of current Players, since no form names a reader and a name kept for an open reader cleanup counts
-- for nothing (D-261223-44), so only the lists whose current Players are all among those accounts count, however
-- many of them one hold changes. Such a list names one of them, which the cheap && finds first. For the purge,
-- `pages` are the pages it will delete and `accounts` the departures it will pass, read before it. A map's own
-- audience, readers or trash are hoard_map_owners()'s.
create or replace function hoard_marks_affected(open_maps uuid[], pages uuid[], accounts uuid[], marks uuid[])
  returns table (map uuid, kind text, id uuid) language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ with players as (select array(select public.hoard_map_players()) as ids)
        select p.page_id, 'pin', p.id from public.map_pins p, players
         where p.campaign_id = public.hoard_campaign_id() and p.page_id = any (open_maps)
           and (p.id = any (marks) or p.target_id = any (pages) or p.owner_id = any (accounts)
             or (cardinality(p.readers) > 0 and p.readers && accounts
                 and not exists (select 1 from unnest(p.readers) r where r = any (players.ids) and r <> all (accounts))))
        union all
        select a.page_id, 'path', a.id from public.map_paths a, players
         where a.campaign_id = public.hoard_campaign_id() and a.page_id = any (open_maps)
           and (a.id = any (marks)
             or (cardinality(a.readers) > 0 and a.readers && accounts
                 and not exists (select 1 from unnest(a.readers) r where r = any (players.ids) and r <> all (accounts)))) $$;

-- The count and sum a view takes when it reads more than 500 affected marks (section 5.8, D-261222-546), run as the
-- app's role in the view's scope, so it reads under the view's own policies. Each mark hashes its form and nothing
-- else, in one jsonb array, so a null label or no link hashes as JSON null and sum() skips no mark. The rule: a new
-- field of the form joins the sum, and nothing joins that the form does not hold. So the target is the form's: none
-- with no link, gone when the viewer cannot read it or it was deleted, and otherwise its ID, type, one title (the
-- true title where the viewer reads it, else the title) and the one cover the viewer sees with its focus (the true
-- cover, else the cover, else a Map page's map, as COVER orders the first two). The author is the form's: you, the
-- name while the owner is a member now, or nothing. A list counts only through the current Players, and audience,
-- takenDown and passed go in only for a viewer whose form has them, as null for anyone else. canEdit follows from the
-- kind, the owner and the view's role, which a change of role resets. key is the hold's random value, used for that
-- hold alone.
create or replace function hoard_marks_sum(map uuid, pins uuid[], paths uuid[], key text)
  returns table (n bigint, s numeric) language sql stable
  set search_path = pg_catalog, public, pg_temp
  as $$ with players as (select array(select public.hoard_map_players()) as ids),
        viewer as (select public.hoard_viewer_id() as id, public.hoard_viewer_role() as role),
        forms as (
          select jsonb_build_array('pin', p.id, p.owner_id is null, p.x, p.y, p.icon, p.color, p.label,
                   case when not p.had_target then null
                        when t.id is null then jsonb_build_array('gone')
                        else jsonb_build_array(t.id, t.type,
                               coalesce((select tv.value #>> '{}' from public.page_true_values tv
                                          where tv.page_id = t.id and tv.part = 'title'), t.title),
                               (select jsonb_build_array(c.asset_id, i.width, i.height, c.focus_x, c.focus_y)
                                  from public.asset_uses c
                                  join public.assets i on i.campaign_id = c.campaign_id and i.id = c.asset_id
                                 where c.page_id = t.id and (c.part in ('true_cover', 'cover') or (c.part = 'map' and t.type = 'map'))
                                 order by case c.part when 'true_cover' then 0 when 'cover' then 1 else 2 end limit 1)) end,
                   case when p.owner_id is null then null
                        when p.owner_id = viewer.id then 'you'
                        when exists (select 1 from public.campaign_members m
                                      where m.campaign_id = p.campaign_id and m.account_id = p.owner_id) then u.display_name end,
                   case when p.owner_id is not null or viewer.role = 'dm' then
                     jsonb_build_array(case when p.audience = 'chosen' and not (p.readers && players.ids) then 'dms'
                                            else p.audience end,
                                       p.audience = 'chosen' and viewer.role = 'player' and viewer.id = any (p.readers)) end,
                   case when p.owner_id = viewer.id and p.taken_down_at is not null then true end,
                   case when p.owner_id is null and viewer.role = 'dm' and p.passed_at is not null then true end) as f
            from public.map_pins p cross join players cross join viewer
            left join public.users u on u.id = p.owner_id
            left join public.pages t on t.campaign_id = p.campaign_id and t.id = p.target_id
           where p.campaign_id = public.hoard_campaign_id() and p.page_id = map and p.id = any (pins)
          union all
          select jsonb_build_array('path', a.id, a.points, a.color, a.line, a.label,
                   case when viewer.role = 'dm' then
                     case when a.audience = 'chosen' and not (a.readers && players.ids) then 'dms' else a.audience end end)
            from public.map_paths a cross join players cross join viewer
           where a.campaign_id = public.hoard_campaign_id() and a.page_id = map and a.id = any (paths))
        select count(*), coalesce(sum(('x' || left(md5(key || f::text), 15))::bit(60)::bigint::numeric), 0) from forms $$;

-- A write no hold made to what P or a mark's form reads raises the server's one count, which each campaign's executor
-- reads each minute (section 5.8). Every hold's transaction, and every route and job that sends its own marks, sets
-- hoard.hold, so none of them moves it, and a write whose route forgot moves it. An update counts only when a column
-- that P or a form reads changed. A page's owner, audience, readers, trash and take-down count while it holds marks
-- or a pin links it, and its title, type, real name and covers only while a pin links it. A use of part map counts
-- always, since its own page may be open and a Map page with no cover shows it where a cover shows. A display name
-- counts while its account owns a pin. A campaign being deleted counts nothing. A transaction raises the count once:
-- the first raise sets hoard.outside_noted, so an operator's statement over many rows updates the one row once
-- rather than once a row, whose versions inside one transaction would cost about N squared over 2 checks.
create or replace function hoard_note_outside_write() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  r record;
  page uuid;
  linked_only boolean := false;
begin
  if coalesce(current_setting('hoard.hold', true), '') <> ''
     or coalesce(current_setting('hoard.outside_noted', true), '') <> '' then
    return null;
  end if;
  if tg_op = 'DELETE' then
    r := old;
  else
    r := new;
  end if;
  if tg_table_name = 'users' then
    if old.display_name is distinct from new.display_name
       and exists (select 1 from public.map_pins p where p.owner_id = r.id) then
      update public.mark_outside_writes set writes = writes + 1, last_table = tg_table_name where id;
      perform set_config('hoard.outside_noted', '1', true);
    end if;
    return null;
  elsif tg_table_name = 'pages' then
    if (old.owner_id, old.audience, old.readers, old.trashed_at, old.taken_down_at)
       is not distinct from (new.owner_id, new.audience, new.readers, new.trashed_at, new.taken_down_at) then
      if (old.title, old.type) is not distinct from (new.title, new.type) then
        return null;
      end if;
      linked_only := true;
    end if;
    page := r.id;
  elsif tg_op = 'UPDATE' and (to_jsonb(old) - 'updated_at') = (to_jsonb(new) - 'updated_at') then
    return null;
  elsif tg_table_name = 'page_true_values' then
    if r.part <> 'title' and (tg_op <> 'UPDATE' or old.part <> 'title') then return null; end if;
    page := r.page_id;
    linked_only := true;
  elsif tg_table_name = 'asset_uses' then
    if r.part = 'map' or (tg_op = 'UPDATE' and old.part = 'map') then
      page := null;
    elsif r.part not in ('cover', 'true_cover') and (tg_op <> 'UPDATE' or old.part not in ('cover', 'true_cover')) then
      return null;
    else
      page := r.page_id;
      linked_only := true;
    end if;
  end if;
  if page is not null and not (exists (select 1 from public.map_pins where target_id = page)
                               or (not linked_only
                                   and (exists (select 1 from public.map_pins where campaign_id = r.campaign_id and page_id = page)
                                        or exists (select 1 from public.map_paths where campaign_id = r.campaign_id and page_id = page)
                                        or exists (select 1 from public.map_scales where page_id = page)))) then
    return null;
  end if;
  if not exists (select 1 from public.campaigns where id = r.campaign_id) then
    return null;
  end if;
  update public.mark_outside_writes set writes = writes + 1, last_table = tg_table_name where id;
  perform set_config('hoard.outside_noted', '1', true);
  return null;
end $$;
do $$
declare
  t record;
begin
  for t in select * from (values
      ('map_pins', 'insert or update or delete'), ('map_paths', 'insert or update or delete'),
      ('map_scales', 'insert or update or delete'),
      ('pages', 'update of owner_id, audience, readers, trashed_at, taken_down_at, title, type'),
      ('page_true_values', 'insert or update or delete'), ('asset_uses', 'insert or update or delete'),
      ('campaign_members', 'insert or update of role or delete'), ('page_owner_departures', 'insert or delete'),
      ('users', 'update of display_name')) as v (tab, events) loop
    execute format('drop trigger if exists %I on %I', t.tab || '_outside_write', t.tab);
    execute format('create trigger %I after %s on %I for each row execute function hoard_note_outside_write()',
                   t.tab || '_outside_write', t.events, t.tab);
  end loop;
end $$;

-- 4b's trigger that moves an image's counted bytes into its budget's row, whole, moving the difference on an update
-- of bytes too, which a pack's end makes. The rest is 4b's: the writer's transaction, nothing in the cascade of an
-- account's or a campaign's deletion, any table but assets refused. It does not fire on a change of owner: milestone
-- 6's pass moves an image to the DMs' budget and moves image_bytes itself in the same step, so one place does that
-- arithmetic, and the four callers' tests hold both rows equal to a recount. No grant or definer changes campaign_id.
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
  elsif tg_op = 'INSERT' then
    a := new;
    delta := new.bytes;
  else
    a := new;
    delta := new.bytes - old.bytes;
    if delta = 0 then
      return null;
    end if;
  end if;
  if exists (select 1 from public.campaigns where id = a.campaign_id)
     and (a.owner_id is null or exists (select 1 from public.users where id = a.owner_id)) then
    insert into public.image_bytes as b (campaign_id, owner_id, bytes) values (a.campaign_id, a.owner_id, delta)
      on conflict (campaign_id, owner_id) do update set bytes = b.bytes + excluded.bytes;
  end if;
  return null;
end $$;
drop trigger if exists assets_bytes_moved on assets;
create trigger assets_bytes_moved after insert or delete or update of bytes on assets
  for each row execute function hoard_image_bytes_moved();

-- Whether a DMs' page uses an image as its map now, for the pack's steps below.
create or replace function hoard_image_is_dms_map(image uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.asset_uses u join public.pages g on g.campaign_id = u.campaign_id and g.id = u.page_id
                        where u.asset_id = image and u.part = 'map' and g.owner_id is null) $$;

-- The upload's step for a map past 2,048 px on a DMs' page, by a DM who writes, in the upload's transaction: under
-- the image's row lock it starts the pack's job, or starts it again for an image whose job failed in a way the same
-- bytes can get past, and answers what the upload does with its original: 'started' keeps it as the waiting one,
-- and 'pending', 'made' or 'failed' (a pack past 64 MiB, which the same bytes would make again) delete it. A job's
-- start time names it, so a late step of an earlier job changes nothing, and is kept to the millisecond, which a
-- JavaScript Date holds. Its 10 minutes start at once unless a DMs' page uses the image as its map already (section
-- 5.2).
create or replace function hoard_start_pack(image uuid, base_width int, base_height int) returns text language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  a record;
  at timestamptz := date_trunc('milliseconds', clock_timestamp());
begin
  if not public.hoard_no_preview()
     or not coalesce(public.hoard_can_write() and public.hoard_role(public.hoard_campaign_id()) = 'dm', false)
     or least(base_width, base_height) < 1 or greatest(base_width, base_height) <= 2048
     or greatest(base_width, base_height) > 8192 then
    raise exception 'hoard_start_pack() takes a map past 2,048 px from a DM who writes' using errcode = 'insufficient_privilege';
  end if;
  select pack_state, pack_error, map_width, map_height into a from public.assets
   where campaign_id = public.hoard_campaign_id() and id = image and owner_id is null for update;
  if not found then
    raise exception 'hoard_start_pack() takes an image of the DMs'' budget in the campaign' using errcode = 'insufficient_privilege';
  end if;
  if a.map_width is not null and (a.map_width <> base_width or a.map_height <> base_height) then
    raise exception 'an image''s map size is its own' using errcode = 'invalid_parameter_value';
  end if;
  if a.pack_state in ('pending', 'made') then
    return a.pack_state;
  end if;
  if a.pack_state = 'failed' and a.pack_error = 'detail' then
    return 'failed';
  end if;
  update public.assets
     set map_width = base_width, map_height = base_height, pack_state = 'pending', pack_error = null, pack_tries = 0,
         pack_since = at, pack_by = public.hoard_account_id(),
         pack_unused_since = case when public.hoard_image_is_dms_map(image) then null else at end
   where id = image;
  return 'started';
end $$;

-- A pending pack waits for a DMs' page that uses its image as the map. The last such use gone starts its 10 minutes,
-- and a new one stops them (section 5.2).
create or replace function hoard_map_use_moved() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  image uuid := case when tg_op = 'DELETE' then old.asset_id else new.asset_id end;
begin
  if tg_relid is distinct from 'public.asset_uses'::regclass then
    raise exception 'hoard_map_use_moved() runs only as the trigger on asset_uses' using errcode = 'insufficient_privilege';
  end if;
  if (case when tg_op = 'DELETE' then old.part else new.part end) <> 'map' then
    return null;
  end if;
  update public.assets a
     set pack_unused_since = case when public.hoard_image_is_dms_map(a.id) then null
                                  else coalesce(a.pack_unused_since, clock_timestamp()) end
   where a.id = image and a.pack_state = 'pending';
  return null;
end $$;
drop trigger if exists asset_use_map_moved on asset_uses;
create trigger asset_use_map_moved after insert or delete on asset_uses for each row execute function hoard_map_use_moved();

-- The pack queue, read by the server's job with no account: each pending image on the server, oldest first, with its
-- job's start time, its campaign and who asked, whose allowances the job spends, its size, its tries, and since when
-- no DMs' page has used it as its map (null while one does). A caller with an account reads nothing.
create or replace function hoard_pending_packs()
  returns table (image uuid, campaign uuid, pack_by uuid, since timestamptz, unused_since timestamptz,
                 map_width int, map_height int, tries smallint)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select a.id, a.campaign_id, a.pack_by, a.pack_since, a.pack_unused_since, a.map_width, a.map_height, a.pack_tries
          from public.assets a
         where a.pack_state = 'pending' and public.hoard_account_id() is null
         order by a.pack_since, a.id $$;

-- The job's steps below run in the image's campaign's scope with no account and no preview, and an image outside it
-- reads as gone.
-- A step killed, past its time or cut short by a restart counts a try, for the job its start time names. The second
-- fails the job with 'tries', in the transaction that deletes the original before it commits. Answers 'pending' or
-- 'failed', 'stale' for another job or one that ended, or 'gone'.
create or replace function hoard_pack_try(image uuid, since timestamptz) returns text language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  a record;
begin
  if not public.hoard_no_preview() or public.hoard_account_id() is not null or public.hoard_campaign_id() is null
     or image is null or since is null then
    raise exception 'hoard_pack_try() takes a job in its campaign''s scope, with no account' using errcode = 'insufficient_privilege';
  end if;
  select pack_state, pack_since, pack_tries into a from public.assets
   where campaign_id = public.hoard_campaign_id() and id = image for update;
  if not found then return 'gone'; end if;
  if a.pack_state is distinct from 'pending' or a.pack_since <> since then return 'stale'; end if;
  if a.pack_tries + 1 < 2 then
    update public.assets set pack_tries = pack_tries + 1 where id = image;
    return 'pending';
  end if;
  update public.assets
     set pack_state = 'failed', pack_error = 'tries', pack_tries = 2, pack_since = null, pack_unused_since = null
   where id = image;
  return 'failed';
end $$;

-- A pending job with no DMs' page using its image as the map for `idle` fails with 'unused': after 10 minutes, or
-- after 60 seconds when a new upload needs its place. Under the row lock, so a use set meanwhile keeps the job.
-- Answers 'failed', 'in_use', 'stale' or 'gone'.
create or replace function hoard_fail_unused_pack(image uuid, since timestamptz, idle interval) returns text
  language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  a record;
begin
  if not public.hoard_no_preview() or public.hoard_account_id() is not null or public.hoard_campaign_id() is null
     or image is null or since is null or idle is null then
    raise exception 'hoard_fail_unused_pack() takes a job in its campaign''s scope, with no account'
      using errcode = 'insufficient_privilege';
  end if;
  select pack_state, pack_since, pack_unused_since into a from public.assets
   where campaign_id = public.hoard_campaign_id() and id = image for update;
  if not found then return 'gone'; end if;
  if a.pack_state is distinct from 'pending' or a.pack_since <> since then return 'stale'; end if;
  if a.pack_unused_since is null or a.pack_unused_since > clock_timestamp() - idle then return 'in_use'; end if;
  update public.assets
     set pack_state = 'failed', pack_error = 'unused', pack_since = null, pack_unused_since = null
   where id = image;
  return 'failed';
end $$;

-- The pack job's end, in the transaction that deletes the original before it commits. Under the image's row lock,
-- then its budget's, it records a made pack within the DMs' image budget, or else a failure, only for the pending job
-- its start time names, and answers the state it leaves: 'made', 'failed', 'already_made', 'already_failed', 'stale'
-- for another job, or 'gone'. A failure names its reason, 'space' when the pack did not fit, and 'unused' is the step
-- above's alone. A made pack's bytes reach image_bytes through the trigger above.
create or replace function hoard_finish_pack(image uuid, since timestamptz, pack text, size int, budget bigint, failure text)
  returns text language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  a record;
  counted bigint;
begin
  if not public.hoard_no_preview() or public.hoard_account_id() is not null or public.hoard_campaign_id() is null
     or image is null or since is null or (pack is null) = (failure is null)
     or (pack is not null and (size is null or size <= 0 or budget is null))
     or failure not in ('space', 'detail', 'tries', 'restore') then
    raise exception 'hoard_finish_pack() takes a made pack or a failure in its campaign''s scope, with no account'
      using errcode = 'insufficient_privilege';
  end if;
  select campaign_id, owner_id, pack_state, pack_since into a from public.assets
   where campaign_id = public.hoard_campaign_id() and id = image for update;
  if not found then return 'gone'; end if;
  if a.pack_state = 'made' then return 'already_made'; end if;
  if a.pack_state is distinct from 'pending' then return 'already_failed'; end if;
  if a.pack_since <> since then return 'stale'; end if;
  if pack is not null then
    counted := ((size + 4095) / 4096) * 4096;
    if coalesce((select bytes from public.image_bytes where campaign_id = a.campaign_id and owner_id is null for update), 0)
       + counted <= budget then
      update public.assets
         set pack_state = 'made', pack_name = pack, pack_bytes = size, bytes = bytes + counted,
             pack_since = null, pack_unused_since = null
       where id = image;
      return 'made';
    end if;
    failure := 'space';
  end if;
  update public.assets
     set pack_state = 'failed', pack_error = failure, pack_since = null, pack_unused_since = null
   where id = image;
  return 'failed';
end $$;

-- A restore fails every pending job with 'restore', since the backup holds no original: by the restore with no
-- account, no campaign and no preview, as one statement that changes no image's bytes.
create or replace function hoard_fail_packs_restored() returns int language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  n int;
begin
  if not public.hoard_no_preview() or public.hoard_account_id() is not null or public.hoard_campaign_id() is not null then
    raise exception 'hoard_fail_packs_restored() runs with no account and no campaign' using errcode = 'insufficient_privilege';
  end if;
  update public.assets
     set pack_state = 'failed', pack_error = 'restore', pack_since = null, pack_unused_since = null
   where pack_state = 'pending';
  get diagnostics n = row_count;
  return n;
end $$;

drop function if exists hoard_finish_pack(uuid, text, int, bigint, text);

-- The app's grants, by the role's name as db/schema.sql gives them. Trigger functions take none.
do $$
declare
  app text := current_setting('hoard.app_role');
  f text;
begin
  execute format('revoke all on map_scales, map_pins, map_paths, mark_outside_writes from %I', app);
  execute format('grant select, insert, delete on map_scales, map_pins, map_paths to %I', app);
  execute format('grant select on mark_outside_writes to %I', app);
  execute format('revoke all on map_pins_placed from %I', app);
  execute format('grant select on map_pins_placed to %I', app);
  execute format('grant update (ax, ay, bx, by, distance, unit, updated_at) on map_scales to %I', app);
  execute format('grant update (audience, readers, target_id, had_target, label, icon, color, x, y, updated_at) on map_pins to %I', app);
  execute format('grant update (audience, readers, label, color, line, points, updated_at) on map_paths to %I', app);
  execute format('grant insert (pin_id, path_id, link_changed) on reveals to %I', app);
  foreach f in array array['hoard_lock_page(uuid, uuid)', 'hoard_take_down_pin(uuid)', 'hoard_undo_take_down_pin(uuid)',
                           'hoard_map_dms()', 'hoard_map_party()', 'hoard_map_players()', 'hoard_map_owners(uuid)',
                           'hoard_marks_affected(uuid[], uuid[], uuid[], uuid[])', 'hoard_marks_sum(uuid, uuid[], uuid[], text)',
                           'hoard_start_pack(uuid, int, int)', 'hoard_pending_packs()', 'hoard_pack_try(uuid, timestamptz)',
                           'hoard_fail_unused_pack(uuid, timestamptz, interval)',
                           'hoard_finish_pack(uuid, timestamptz, text, int, bigint, text)', 'hoard_fail_packs_restored()',
                           'hoard_reset_pins_placed(uuid)'] loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to %I', f, app);
  end loop;
  foreach f in array array['hoard_member_reads_page(uuid, uuid)', 'hoard_dm_reads_pin(uuid)', 'hoard_map_passed_full(uuid)',
                           'hoard_pass_map_pins(uuid, uuid, uuid[], text)', 'hoard_map_pin_columns()', 'hoard_clean_map_readers(uuid, uuid, int)',
                           'hoard_note_outside_write()', 'hoard_map_use_moved()', 'hoard_image_is_dms_map(uuid)',
                           'hoard_image_bytes_moved()', 'hoard_pins_placed_moved()'] loop
    execute format('revoke all on function %s from public, %I', f, app);
  end loop;
end $$;
```

## Appendix F. Measured numbers

**The map recipe on Linux** (2026-12-22): node 24.21.0 on Debian bookworm, sharp 0.35.6 as Hoard pins it, `concurrency(1)`, `cache(false)`, `failOn: "warning"` and 4b's limits, each step in a fresh process in a container of 1,024 MiB and 1 CPU, in two passes over 4b's whole limit matrix: every encoding at its pixel limit, progressive JPEG and interlaced PNG at their 200 MiB bounds, every orientation that turns, CMYK, grey, palette, 16-bit, transparent and animated files, and files of noise up to 32 MiB. Each step's cell gives its peak in MiB as anonymous memory, sampled every 5 ms, then resident memory from `VmHWM`. Anonymous memory is what milestone 5's gate counts. The rest of the resident peak is file pages: the libraries and, in a level, the mapped copy, which the kernel reclaims and the gate leaves out. Times ran on a machine shared with other work, so they are upper bounds for CI to measure again.

| Input | MiB | Three files | The copy | Levels | Slowest step (s) | Tiles | Pack (MiB) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| JPEG 10,000², 4:2:0, turned | 0.6 | 66 / 111 | 62 / 107 | 243 / 444 | 2.4 | 320 | 0.2 |
| JPEG 10,000², 4:4:4, turned | 1.1 | 66 / 110 | 62 / 107 | 242 / 444 | 2.5 | 320 | 0.2 |
| JPEG 10,000², CMYK, turned | 1.5 | 68 / 113 | 72 / 118 | 246 / 445 | 3.8 | 320 | 0.2 |
| JPEG 65,500 × 1,526, 4:4:4 | 1.1 | 39 / 83 | 65 / 110 | 32 / 76 | 0.2 | 24 | 0.0 |
| Progressive JPEG 8,360², 4:2:0 | 0.4 | 252 / 296 | 255 / 299 | 56 / 292 | 2.7 | 320 | 0.2 |
| Progressive JPEG 8,360², 4:2:0, orientation 5 | 0.4 | 246 / 292 | 255 / 300 | 243 / 444 | 2.9 | 320 | 0.2 |
| Progressive JPEG 8,360², 4:2:0, orientation 6 | 0.4 | 247 / 291 | 255 / 300 | 242 / 444 | 2.7 | 320 | 0.2 |
| Progressive JPEG 8,360², 4:2:0, orientation 7 | 0.4 | 247 / 291 | 255 / 300 | 241 / 444 | 2.8 | 320 | 0.2 |
| Progressive JPEG 8,360², 4:2:0, orientation 8 | 0.4 | 247 / 291 | 255 / 300 | 241 / 444 | 2.5 | 320 | 0.2 |
| Progressive JPEG 5,912², 4:4:4, turned | 0.4 | 256 / 301 | 232 / 277 | 141 / 260 | 1.4 | 180 | 0.1 |
| Progressive JPEG 10,000², grey, turned | 0.6 | 218 / 264 | 228 / 274 | 246 / 445 | 2.2 | 320 | 0.2 |
| Progressive JPEG 5,120², CMYK, turned | 0.4 | 258 / 304 | 236 / 282 | 117 / 211 | 1.6 | 125 | 0.1 |
| Progressive JPEG 65,500 × 532, 4:4:4 | 0.4 | 232 / 277 | 245 / 290 | 23 / 68 | 0.5 | 24 | 0.0 |
| Progressive JPEG 8,192², 4:2:0, painted, turned | 8.9 | 238 / 291 | 231 / 284 | 249 / 444 | 6.2 | 320 | 9.8 |
| Progressive JPEG 5,912², 4:4:4, painted, orientation 8 | 11.1 | 256 / 311 | 233 / 288 | 145 / 260 | 3.3 | 180 | 8.1 |
| JPEG 8,192², 4:4:4, detailed, turned | 22.3 | 106 / 150 | 38 / 105 | 248 / 444 | 6.2 | 320 | 15.5 |
| PNG 10,000², RGB, turned | 1.3 | 130 / 174 | 61 / 105 | 245 / 444 | 2.8 | 320 | 0.2 |
| PNG 10,240 × 9,765, RGBA, turned | 1.9 | 187 / 232 | 96 / 140 | 310 / 548 | 3.0 | 320 | 0.2 |
| PNG 10,000², 16-bit RGB | 2.5 | 183 / 227 | 99 / 143 | 57 / 289 | 2.9 | 320 | 0.2 |
| PNG 10,240 × 9,765, 16-bit RGBA, turned | 4.1 | 265 / 309 | 165 / 209 | 308 / 548 | 6.0 | 320 | 0.2 |
| Interlaced PNG 10,000², grey | 0.1 | 144 / 189 | 127 / 172 | 58 / 294 | 2.2 | 320 | 0.2 |
| Interlaced PNG 10,240 × 6,826, RGB, turned | 0.9 | 292 / 336 | 245 / 289 | 166 / 316 | 1.6 | 224 | 0.1 |
| Interlaced PNG 10,240 × 6,826, palette | 0.1 | 293 / 337 | 245 / 288 | 52 / 222 | 1.6 | 224 | 0.1 |
| Interlaced PNG 7,240², RGBA, turned | 1.0 | 314 / 358 | 229 / 273 | 261 / 460 | 2.4 | 289 | 0.1 |
| Interlaced PNG 10,240 × 5,120, RGBA | 1.0 | 331 / 375 | 267 / 311 | 85 / 257 | 1.4 | 160 | 0.1 |
| Interlaced PNG 10,240 × 3,410, 16-bit RGB | 0.9 | 303 / 346 | 267 / 311 | 51 / 158 | 0.7 | 120 | 0.1 |
| Interlaced PNG 5,120², 16-bit RGBA, turned | 1.1 | 302 / 346 | 235 / 278 | 150 / 260 | 1.9 | 125 | 0.1 |
| Interlaced PNG 10,240 × 2,560, 16-bit RGBA | 1.1 | 383 / 427 | 300 / 344 | 80 / 188 | 0.7 | 80 | 0.0 |
| GIF 10,000 × 4,000 | 0.0 | 287 / 331 | 240 / 284 | 74 / 220 | 0.7 | 144 | 0.1 |
| GIF 10,240 × 3,906 | 0.0 | 311 / 355 | 241 / 285 | 76 / 217 | 0.8 | 144 | 0.1 |
| GIF 10,240 × 3,906, 3 frames | 0.1 | 308 / 353 | 241 / 285 | 75 / 217 | 1.0 | 144 | 0.1 |
| WebP 8,000 × 4,000 | 0.1 | 46 / 90 | 258 / 310 | 51 / 184 | 1.1 | 160 | 0.1 |
| WebP 8,192 × 3,906, painted | 6.5 | 63 / 113 | 263 / 317 | 52 / 184 | 3.0 | 160 | 6.8 |
| WebP 8,000 × 4,000, 3 frames | 0.2 | 46 / 91 | 263 / 311 | 51 / 187 | 1.3 | 160 | 0.1 |
| WebP 8,000 × 4,000, alpha uncompressed | 30.6 | 88 / 161 | 270 / 346 | 83 / 249 | 1.5 | 160 | 0.1 |
| WebP 16,383 × 1,953, alpha uncompressed | 30.6 | 64 / 136 | 104 / 179 | 62 / 137 | 0.6 | 40 | 0.0 |
| PNG 8,192², RGBA, 64 px noise repeated | 3.2 | 217 / 261 | 44 / 88 | 124 / 415 | 11.8 | 320 | 50.3 |
| WebP 8,192 × 3,906, noise at quality 90 | 23.0 | 58 / 127 | 263 / 335 | 64 / 194 | 3.7 | 160 | 21.2 |

- **Every step stays under the gate.** The memory the gate counts peaked at 383 MiB in 4b's own three files, for an interlaced 16-bit transparent PNG, 300 MiB in a copy and 310 MiB in a level, under the 450 MiB milestone 5 reserves. A level's resident peak reached 548 MiB with up to 300 MiB of it the mapped copy.
- **Every step stays under 30 seconds.** The slowest took 11.8 seconds: the base level of a 3.2 MiB PNG whose 8,192 px are a 64 px square of transparent noise repeated, which deflate packs small and WebP cannot. Its pack came to 50.3 MiB, the largest, under the 64 MiB cap. An 8,192 px JPEG of noise stayed past 32 MiB down to quality 50, so the 45.9 MiB one of the first probe stands for it: one pass made its pack of 42.3 MiB in 13 seconds at 202 MiB. That probe's packs were 2.4 MiB for a painted map and 21.3 MiB for a detailed one.
- **One pass.** The whole recipe in one process, as the first draft had it, peaked at 470 and 486 MiB resident, 414 and 441 anonymous, for turned progressive JPEGs at 4b's bounds, and a review measured 498 MiB. So the decode and the turn are separate steps (D-261222-551).
- **One 8,192 px WebP**, RaccoonVTT's single map file, peaked at 411 MiB for the painted JPEG and 728 MiB for the detailed one, and the transparent PNG was killed at the container's 1,024 MiB. So a single file does not fit beside the server, and tiles, each encoded alone, do (D-261222-502).
- **A long-lived decoder.** Eight map recipes in one process, as 4b's child was kept for 5 minutes until milestone 5a (m5-coediting.md, D-261225-4), left 59, 140, 207, 251, 268, 377, 308, 315 and 327 MiB at rest after each and peaked at 630 MiB, against at most 353 MiB for each in a fresh process. So the child ends after each pack step (D-261222-504), as RaccoonVTT's ends after every job for the same reason (338 MiB idle after eight maps there).

**The pack's layout.** `HMAP`, the length of the rest of the file as RIFF counts a chunk's, a format byte, the level count (1 or 2), then for each level from the base its width, height, columns and rows, then for each tile in level, row and column order its offset from the data's start and its length, each a 32-bit little-endian number, then the tiles. A pack of 320 tiles has an index of about 2,600 bytes. `readPackIndex()` refuses a count past 2 levels or 256 tiles a level, a level whose columns and rows do not cover its size in 512 px tiles, and any offset plus length past the file.

**A view's tiles.** A decoded 512 px tile takes 1 MiB. A phone 390 × 844 CSS px at 3 device pixels a CSS pixel covers 1,170 × 2,532 device pixels: at most 4 by 6 tiles at the base level, 24 in view, and with one ring 6 by 8, 48, so 24 in view and 24 of the ring's kept outside it. A desktop at 2,560 × 1,440 covers at most 6 by 4, 24 in view, 48 with the ring. A 5K screen at 5,120 × 2,880 would cover 11 by 7, 77 in view, and a 6K one at 6,016 × 3,384 13 by 8, 104, past the 64 in view, so both draw the half level at the base level's own size until zoomed in past it. So a device holds at most 64 tiles in view and 32 outside it, 96 MiB, whatever its screen.

**The policies and the live marks** (2026-12-22): Postgres 17 with `jit = off` as the app's pool pins it, as the app's role `hoard_test_app` under RLS, on a machine shared with other work, so times are upper bounds. The campaign fills every cap but held seats, seeded in batches of at most 10,000 rows under the shared lock: 500 members (2 DMs, 494 Players, 4 Viewers), 5,000 DM pages (half the party's, a fifth chosen, the rest DM only) and 494 owned pages, a world map with 500 DM pins of every audience, 100 of them linking one page, and 100 own pins of each Player, a quarter only me, 49,900 in all, a second map with 500 DM pins and 4,500 own pins as the default 50 members fill it, and 50 paths of 500 points on each. Each time is the range over three runs unless its row says otherwise.

| Read | Marks | Time |
| --- | --- | --- |
| A DM's whole set at 500 members, in pages of 500 marks and 256 KiB | 37,550 in 77 pages, 18.7 MB | 1.04 to 1.25 s, a page 12 to 13 ms at the median and 46 ms at most |
| A Player's whole set at 500 members | 12,604 in 27 pages, 4.8 MB | 0.61 to 1.00 s |
| A Viewer's whole set at 500 members | 12,513 in 27 pages | 0.42 to 0.67 s |
| A DM's preview of that Player | 12,562 | 0.42 to 0.48 s |
| A DM's whole set at 50 members | 3,875 in 9 pages | 105 to 131 ms |
| A Player's whole set at 50 members | 1,317 in 4 pages | 43 to 56 ms |
| A Player's paths | 17 of 50, 122 KB | 10 to 18 ms |
| `hoard_marks_affected()` for a pin, a page's reveal, a map's hide and a leave | 1, 546, 49,400 and 212 IDs | 23 to 54 ms |

- The largest page came to 254,530 bytes as JSON, under the route's 256 KiB, and the largest pin to 559 bytes.
- **JIT.** With Postgres's JIT on, a database's default, each page read spent about 30 ms compiling the policies, and a DM's whole set took 61 seconds in pages of 200. The app's pool pins `jit = off` (`server/db.ts`), so the rows above are what the app sees.

**Holds on 4 connections** (2026-12-22): the same Postgres and role on the SQL extracted from this note, at 50, 200 and 500 members, 2 of them DMs and 4 Viewers. Each campaign has a world map shared with the party, with 500 DM pins of every audience, 100 own pins of each Player, every chosen one chosen for one Player alone, and 5,000 passed pins, 54,900 pins at 500 members, and a hidden map whose own pins are a quarter only me, half the DMs and a quarter chosen for a random Player, so most views read few of them. 400 views, every member and then the DMs' previews, repeated where a campaign has fewer, read on 4 connections, and the hold runs on a fifth. The machine ran other work, so the 1-minute load average stands beside each figure, every figure was taken under a load of 20, and a control row, one pin's hold read by the 400 views twice, ran between the measures.

| Measure | 50 members | 200 members | 500 members |
| --- | --- | --- | --- |
| Control: a pin's hold, 400 views read twice, 8 runs | 0.90 to 1.62 s (9.5 to 13.9) | 1.00 to 1.75 s (10.3 to 12.9) | 0.92 to 1.60 s (8.7 to 13.6) |
| The world map narrowed for half the Players, then widened | 0.93 and 1.00 s (10.4) | 2.24 and 2.09 s (11.2) | 2.48 and 2.57 s (13.4, 12.8) |
| The hidden map narrowed, then widened | 0.82 and 1.25 s (10.4, 10.3) | 1.62 and 2.11 s (11.2, 11.0) | 3.40 and 4.09 s (12.8) |
| `hoard_map_owners()` of the world map, once | 4.7 ms (9.5) | 13.9 ms (10.5) | 30 ms (11.3) |
| A page's reveal to the DMs, linked by every Player's pin and 100 DM pins | 1.57 s (13.4) | 1.81 s (11.0) | 3.15 s (10.1) |
| A Player named alone in 1,200, 4,950 and 12,450 lists made a Viewer, each view reading under P | 1.64 s (9.9) | 2.47 s (10.7) | 4.16 s (12.1) |
| The same, each view reading every affected ID | 2.35 s (10.3) | 5.01 s (10.9) | 10.48 s (11.5) |
| The same, each view reading by the account alone | 3.18 s (9.9) | 6.48 s (10.5) | 12.47 s (11.4) |
| The count of writes no hold made, read once | 1.7 ms (11.3) | 2.7 ms (12.9) | 2.8 ms (13.6) |
| The join's term for passed pins, once | 0.5 ms (9.5) | 1.0 ms (10.5) | 2.9 ms (11.3) |
| A `reset` to 400 views after the narrowing, each reading its whole set in pages of 500 | not measured | not measured | 145 s for 7.09 million marks (9.8) |

- Every hold stayed under 5 seconds at every size, so the caps stand and no campaign's other writes wait longer. Each view read once: the losers' pins with the hold's transaction open, or the gainers' after its commit. In the world map's narrowing every view read more than 500 of them and got `reset`, in the hidden map's 2 to 6 of 400 did.
- A first run read the owners' set with `hoard_member_reads_page()` for each owner and the losers' whole forms, and the world map's narrowing took 7.2 seconds at 500 members (10.7). Reading the set in one pass and the losers' IDs alone gave the rows above.
- A role change reading every affected ID for every view took 16.9 seconds at 500 members in the first run (9.4) and 10.5 in the second. Under P a view other than a DM's reads only its own pins of those lists, so each read is small.

**Holds at every cap with every seat held** (2026-12-23): the same Postgres and role on the SQL extracted from this note, in three campaigns, each of 500 members (2 DMs, 494 Players and 4 Viewers) and 500 held seats. Each world map holds 104,900 pins: 500 DM pins of every audience, 100 of them linking page 0, 100 own pins of each seat, a quarter of each audience, the first linking page 0 and the chosen ones naming one Player alone in half of them and two Players in the rest, and 5,000 passed pins shared with the party, each linking page 0. The server's 400 views, every member and then the DMs' previews, read on the map read pool's 4 connections, and three holds at once share them, since the server holds at most 400 views. The machine's other work kept its 1-minute load above 20 for over an hour, from before the first measure to after the last, so each figure was taken at the load beside it, with a control row, one pin's hold read by the 400 views twice, in the same minutes.

| Measure | Time (load) |
| --- | --- |
| Control: a pin's hold, 400 views read twice, 11 runs | 2.48 to 5.43 s (31.8 to 74.7) |
| The world map narrowed for half the Players, then widened, the 201 views that keep it reading | 2.87 and 3.11 s (32.6) |
| Three narrowings at once, one in each campaign, the 400 views split between them, then three widenings | 3.49 and 2.80 s, each hold 2.59 to 3.44 s (32.1) |
| The narrowing with each view's read in ID order and every view reading, in a first run | 24.5 s (22.8) |
| Page 0 hidden from the party, linked by 6,044 pins, each view reading 5,050 or 5,051 of them, the count and sum taken by the server from the forms | 28.1 and 20.9 s (39.9, 30.3) |
| The same, the count and sum taken in Postgres | 12.0 and 14.5 s (42.1, 47.6) |
| Page 0 shown to the party again, the sums by the server, then in Postgres | 7.5 and 7.0 s (41.0, 30.1), 7.1 and 5.8 s (41.2, 68.9) |
| A Player named alone in 13,034 lists and beside one other Player in about 12,000 more leaving: the transaction alone | 6.3 and 6.8 s (40.1, 41.3) |
| The leave's hold, the views reading before its transaction | 14.0 s (41.1) |
| The same, the views reading beside its open transaction | 8.7 s (40.1) |
| A DM's whole set of the world map, 80,050 marks in 161 pages | 2.5 s (38.5) |
| The same with the pins' page index on the page and ID alone, in a first run | 17.4 s (26.7) |

- The map's own changes stayed under 5 seconds, alone and three at once, as section 5.8's gate asks of a change made in play. The page's reveal and the leave took longer, at loads where the cheapest hold took up to 5.4 seconds, as the gate allows them (D-261223-33).
- Each view's read carries no order, so it stops at its 501st mark. In ID order the planner read every one of the losers' 74,700 pins under the view's policies and sorted them, 120 to 520 ms a view at a load of 20, against 25 to 70 ms with no order. With that, and with views that lost or gained the map reading nothing, the narrowing went from 24.5 seconds to 2.9.
- The pins' and paths' page indexes lead with the campaign, which every read under the policies names. On the page and ID alone the planner read half the campaign's pins by its key for a page from the middle of the world map and sorted them, 1.8 seconds a page.
- In the reveal every view read more than 500 of page 0's pins. The server built and hashed 5,051 forms for each, about 2 million on its one thread, and Postgres's count and sum of the same columns under the same policies, measured with `md5()`, took about half the time and left the server's thread free.
- The leave's transaction is nearly all the rewrite of the reader lists of about 25,000 pins with their row triggers: alone at a load of 20, the pins' update took 3.6 of the 5.3 seconds of the membership's delete, 1.4 of them in the reader-list check and 0.6 in the column trigger. With the views reading the state before beside that transaction, as a map's own change does, the hold took 8.7 seconds where it took 14.0 (D-261222-576). Since D-261223-44 the leave's transaction rewrites at most 2,000 rows of lists, and the next measure is why.

**A leave's reader lists over the whole campaign** (2026-12-23): the same Postgres 17 and the note's triggers and indexes, on a server with `shared_buffers` at 128 MB and `work_mem` at 4 MB, in one campaign of 1,000 Players and a DM with 1,000 maps. Lists of 2, 20 and 200 accounts named the leaver in 50,000, 200,000 and 500,000 own pins spread over the maps, beside 200,000 lists that did not name them. Each leave was one membership delete in a transaction that set `hoard.hold`, timed with the whole rewrite of the lists as the trigger made it then, once with `= any (readers)` and once with `readers @> array[...]` over GIN indexes on `readers` and `down_readers`, then rolled back. The `@>` form ran second on the same table. The machine's other work kept its 1-minute load between 38 and 72, given beside each figure. The run of lists of 200 stopped after its first leave, since the curve had settled the question.

| Lists naming the leaver, of k accounts | `= any (readers)` | `readers @> array[...]` |
| --- | --- | --- |
| 50,000, k = 2 | 39.6 s, 1,263 a second (72.2) | 35.0 s, 1,429 a second (67.9) |
| 200,000, k = 2 | 127.3 s, 1,571 a second (69.7) | 181.2 s, 1,104 a second (60.2) |
| 500,000, k = 2 | 347.3 s, 1,440 a second (52.9) | 196.8 s, 2,541 a second (41.6) |
| 50,000, k = 20 | 8.8 s, 5,685 a second (39.0) | 9.7 s, 5,170 a second (38.3) |
| 200,000, k = 20 | 34.0 s, 5,885 a second (39.4) | 58.2 s, 3,440 a second (37.9) |
| 500,000, k = 20 | 244.6 s, 2,044 a second (47.3) | 366.6 s, 1,364 a second (44.4) |
| 50,000, k = 200 | 43.9 s, 1,140 a second (38.4) | not run |

- The rewrite ran at 1,100 to 5,900 lists a second, so one statement passes 15 seconds at about 16,000 to 88,000 lists naming one account. A batch of 2,000 then takes 0.3 to 1.8 seconds, a figure worked out from these whole rewrites and not measured on the calls of 2,000 themselves, which also pass the index's entries of rows earlier batches cleaned until vacuum takes them, or scan the table where the planner chooses to. A campaign reaches that well inside the caps: each seat's 3,000 own pins can name one Player, about 300,000 lists at the default 50 members and 3 million at 500, before the DM pins and paths. No cap on pins fits one query, whatever the index, so the leave goes in two steps (D-261223-44).
- Nearly all the time is the rows' own work. In the plans at 50,000 lists of 2, the reader-list check took 7.7 to 9.0 seconds, the column trigger 3.5 to 4.4 and the outside-write trigger 0.2, of 24 to 29 seconds. Past 200,000 the table outgrew the buffers and the rate fell.
- `@>` reads only the lists that name the account, by a bitmap of the GIN index, where `= any` filters every list of the campaign that has readers: the scan of 250,000 lists took 0.82 to 0.84 seconds and the index's 0.17 to 0.29, about 3 microseconds saved for each list that does not name the account. Where most lists name it the two forms are equal within the load's noise, the second run coming out at 0.6 to 1.7 times the first.
- Main's lane measures the calls themselves: the first and the last batch of a leave at 50,000 secrets with autovacuum off. If the last is much slower, the cleanup collects the IDs once after the leave and its batches work off that list by key, and the map branch takes the same shape.

## Appendix G. Departures from RaccoonVTT

| RaccoonVTT | Hoard | Why |
| --- | --- | --- |
| One map file of up to 8,192 px, a 4,096 px file for phones and a 512 px thumb | 4b's three files and a pack of 512 px tiles for the levels above 2,048 | memory (Appendix F) and a phone that loads only its screen's tiles |
| A transparent map capped at 6,144 px | 8,192 px with or without transparency | tiles encode alone, one level a step (Appendix F) |
| The map made in its upload, in one child | 4b's three files in the upload, then the pack in the background, each step in a fresh child | the front end's read time, the one decoder shared with live uploads, and the copy and its turn never in one process |
| Konva drawing the map and pins on a canvas | the page's DOM, pins as buttons | keyboards and screen readers |
| A pin visible to all or the DM, and to players only when its page is readable and its cell is not fogged | a pin's own audience of four or five, its page's readers as its ceiling, and own pins | mvp.md's rule and a note's audiences |
| A ruler in feet on a grid | a scale in miles or feet set by two points, paths kept with their audience, travel times | region maps have no grid |
| Arrow keys move tokens | arrow keys pan | a notes map has no tokens |

## Appendix H. The assurance case's requirements

| Requirement | Where this note builds it |
| --- | --- |
| What you can expect 1: no map pin or image outside a viewer's audience leaves the server, nor anything that points at it | P, `projectMarks()`, section 5.1, the property test and the twins (commit 3) |
| What you can expect 2: only me is for its author alone | P's writers clause, the preview inside the target test with its `audience <> 'author'`, a take-down to Only me, own pins' tests (commit 8) |
| What you can expect 3: every read and change checked, access lost at once | the write policies and `requireWriter()`, holds and rechecks (section 5.8, commit 4) |
| What you can expect 6: limits on every document, upload and collection | section 7 |
| What you can expect 8: images checked, decoded by a short list, re-encoded | 4b's pipeline with the map recipe (commit 1) |
| What you can expect 9: CSP, no HTML from user text | labels as text nodes, tiles same-origin under `img-src 'self'`, the browser test's `securitypolicyviolation` check (commit 2) |
| Authorization: named IDs belong to the campaign and are readable | a pin's target read under the writer's scope, `target_refused` (commit 4) |
| Authorization: one audience module | pins' and paths' audiences and a pin's link through `server/audiences/`, its source test (commit 5) |
| Authorization: reader lists hold current Players | `hoard_check_readers()` on both tables, `hoard_clean_map_readers()` as a branch of main's `hoard_clean_readers()`, and every reader of a list reading it through the current Players (commit 3) |
| Projection: things that point at a page reach a viewer only when they read both | P's target clause with `had_target`, section 5.4 (commit 3) |
| Projection: labels around hidden content | no count, legend or gap for hidden pins, the **Pins** list from the projection (commit 4) |
| Projection: counts and sort positions | caps over the asker's rows, `]` and `[` over read pins (section 5.11) |
| Projection: timestamps | a pin's own times, the map's time untouched (section 5.11) |
| Projection: View as | `withReadOnlyScope()`, the tiles' `preview` query (section 5.9) |
| Projection: Who knows what, history | section 5.9 (commit 5) |
| Projection: images served only to readers | part `map`'s files under I, its tiles only to readers of a map use and its budget's writers (commit 1) |
| Edits, copies and audiences: copies start narrow | **Duplicate** (section 5.10) |
| Edits: only a note's author changes its audience | own pins, a DM's take-down only to Only me (section 5.6) |
| Rich text: no colors outside a fixed list | `PIN_COLORS` (D-261222-519) |
| Live co-editing: audiences in rows, never in a document | pins as rows (D-261222-511) |
| WebSocket: every message checked and authorized, rechecked every 60 seconds and at once | `marks` as a subscription message, holds over the affected IDs, the count of writes no hold made with its `reset` to every open map view, and each tab's hourly read (section 5.8) |
| Uploads and quotas: the pipeline's limits and intake | the map's limits and the waiting originals' bounds (section 7). The intake's "body of at most 10 MiB within 60 seconds" gains the map's 32 MiB within 110 seconds when commit 1 makes it true |
| Uploads and quotas: collections bounded | section 7's caps |
| Personal data: export and deletion | deletion and departures (section 5.10), the original's location data gone within 24 hours (section 5.2), export in milestone 10 |
| Trash | section 5.10 |
| Backups: every image file | the pack in the backup's file list (commit 1) |
| Logs: no note text, canaries | section 9 |
| Search indexed per audience | milestone 8 (Appendix I) |

## Appendix I. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Search (milestone 8) | A pin is a passage of part `pin`: its label as words and its linked page as an `l` key, tagged for exactly the viewers P admits, the map's readers, for an own pin only while its owner reads the map, its audience's and its linked page's readers together, with a `linked` pin taking the intersection of the two pages' readers, a pin whose page is gone tagged for its writers alone, and a writer who cannot read the target finding the pin by its label alone. A pin's write writes or deletes its passage in its own transaction, and a recheck's change of who reads a target retags the pins linking it. A pin's result opens its map at the pin. Paths join only by their labels, under their audience |
| Export and import (milestone 10) | A member's export holds each map its projection reads as its full file and its pack's tiles, `images/<id>/<level>/<col>_<row>.webp`, never one 8,192 px file, which the app container cannot encode (Appendix F), with the pins and paths it reads. An import makes a pack from the tiles through the pipeline, one tile at a time |
| v1: regions | A region is a closed path with a fill and a link, read under P's rule, as mvp.md asks |
| v1: the marked-up map | A second use, part `map_dms`, read by the DMs alone, drawn over the players' map by a switch |
| v1: **Show now** | Opens a map on its readers' screens through `deliver()`, from milestone 7's session |
| Later: fog, layers, hexes, the timeline, ships | Fog as DM regions that hide the pins beneath for their readers, layers as a pin's group, travel by ship from the SRD's vessel speeds |
| Later: RaccoonVTT | A RaccoonVTT pin that opens a Hoard page through the bridge's API tokens |

**For the build**, the words main's notes and code, and the notes designed beside this one, need from it:

- **The assurance case** (docs/assurance-case.md): its accepted answers gain that the operator's own work on the database can be seen to have happened, since a write no hold made sends `reset` to every open map view on the server within the minute, the same whatever campaign, mark or audience it touched (D-261222-561). They gain that a `reset` after a hold's reads failed or ran out of time tells a member that the server had trouble during a change in their campaign, and nothing about what changed (D-261222-574). They gain that once more than 3,000 of a member's own pins stand on maps hidden from them, which needs an earlier **Let them place more pins**, the next press can tell that member a hidden map from a deleted one by what they may place after it (D-261222-564). Its claim that a hidden map and a deleted one answer alike carries that condition.
- **Main's leave in two steps** (D-261223-44, built on main before milestone 6's notes): `hoard_clean_readers(campaign, account)` calls `hoard_clean_map_readers(campaign, account, rows left)` as its branch for pins' and paths' lists once 7b's tables exist, within the call's 2,000 rows. The app's loop sets `hoard.hold` in each batch's transaction after the commit, since a batch changes nothing a view reads and sends no marks, and neither `hoard_clean_readers()` nor its branch sets it: the leave's own call runs inside the leave's transaction, where a removal or a role change an operator makes by SQL must still raise the count of outside writes. The refusal of a new Player while a cleanup is open takes the campaign's lock before it reads and covers a rejoin, an invite, a role change, a hand-over and `finish-restore` alike, so 7b's join and rejoin holds meet `429 busy` before they read. The membership's trigger, after the row, opens the cleanup's row first and makes one call, so there is one path and every call runs while its row is open. Each call of `hoard_clean_readers()` takes the campaign's lock, reads its cleanup row in a statement of its own, since under READ COMMITTED a read in the statement that waited for the lock sees the state from before the wait, and does nothing when the row is gone. The refusing trigger reads the same way. The process runs one queue with one loop a cleanup, and a refused rejoin moves its cleanup to the front of it and starts no second loop. An account's deletion only opens the rows. An account's deletion signals the membership's trigger with the mark `users.deleting`, which can never be committed (D-261223-45), since its `users` row still stands when the memberships go, and in each campaign passes to the DMs first, then ends the membership, then calls `hoard_forget_account()`, since the pass asks for the member's role and after the membership's delete would delete what it should pass on. The audience route reads a stored list through the current Players before it compares `from`, decides whether anything changed, or writes history, for pins and paths as for pages, and `realNameRevealed()` does the same. The readers a page's, a secret's and a true value's audience name in server/pages/project.ts join on membership today and ask for the role Player as well, so a Player made a Viewer or a DM leaves those chips at once and not at their batch. The cleanup's branches cover notes, `item_shares`' reader rows and `note_choices` (milestone 6), `session_log` (milestone 7), pins and paths (7b), search rows (milestone 8) and secret stamps, and the last call also finds no stamp. A catalog test holds it by column, not by table: every `uuid[]` column is cleaned by the function or stands on a list with its reason, so `map_pins.down_readers` is cleaned beside `readers`, and `reveals.from_readers` and `to_readers` stand on the list as history. Main reads its own lists through partial indexes by campaign of the lists with readers, `page_secrets_readers` and `page_true_values_readers` among them, and 7b's GIN indexes are on its own new tables. The batches set `hoard.forgetting`, so `hoard_check_readers()` passes a list that only lost the leaver and the share triggers of milestone 6 and 7b return at once. In a preview `hoard_clean_readers()` and each branch raise an error, and the cleanup's row goes only when a last look of main's function finds no list of any branch and no stamp naming the account, so no count decides it. A failed batch logs one warning with the campaign's and the account's IDs, and docs/operations.md says how to find a cleanup open for more than an hour, so a lasting `429 busy` has a cause someone can see. No trigger of 7b's own watches `campaign_members` for a leave.
- **Milestone 4b's images** (the schema on main): `hoard_image_bytes_moved()`, written whole in Appendix E, moves `image_bytes` by the difference on an update of `assets.bytes`, and its trigger fires on `insert or delete or update of bytes`, never on a change of owner, which milestone 6's pass makes and moves `image_bytes` for itself, as its merged note says (D-261222-571). This milestone's commit that adds `pack_by` also adds to `hoard_named_campaigns()`, which milestone 6 grows, an image whose `pack_by` is the account, since the account's deletion sets that column null, so it takes that campaign's lock first as it does for an image's maker, and to `hoard_forget_account()` setting `pack_by` null in its campaign, as it sets an image's maker null.
- **Milestone 5** ([m5-coediting.md](m5-coediting.md)):
  - Every hold's transaction sets `hoard.hold` before its first write, `set_config('hoard.hold', '1', true)`, so Appendix E's trigger leaves the count of writes no hold made alone. So does every route and job that sends its own marks or has none to send: a campaign's creation, a title, type, real name or cover write of a page no pin links, a display name's write, the purge, the sweeps, the pack job and an account's deletion (D-261222-561, D-261222-575).
  - A hold may read between its write and its commit: a map's own change reads the losers' pins, and a hold of the campaign the state before its write, on the map read pool with its transaction open, at most 3 such holds on the server at a time (D-261222-560, D-261222-576).
  - The holds of names, covers and joins: a title, type, real name or cover write of a page a pin links runs as that page's hold, or inside the wider hold its route takes already, such as the campaign's narrowing hold of a real name's hiding, which this milestone never lowers, and one of a page no pin links looks again on the executor after its commit. A display name's write is one transaction for all the account's campaigns, then one task in each campaign's executor, in that order. A join or a rejoin is a campaign hold (D-261222-575).
  - A view whose read fails in a hold gets `reset` after the commit, the write never aborts for it, and a rollback sends nothing. A hold stops reading views after the first read that fails by time or by connection, or 30 seconds of reads on one clock over both phases, a read that fails by an error of its own resetting its own view alone, and each view without a completed comparison gets `reset` after the commit, late answers dropped (D-261222-574). A `reset` carries `map`, `scale`, `canPlace` and `archived`, or none of them when they cannot be read, and then the tab opens the page again.
  - Past 10 seconds in the queue a hold answers `busy` as section 5.8's longer holds run. A fourth hold that would keep a transaction open for map reads waits for one of the 3 places before it begins, with its campaign's executor free meanwhile, and a first join takes no place (D-261223-33).
  - A socket holds one map view always and more while distinct views stay at 400 or fewer. At a socket's arrival, its first view, a preview's change and a move, while distinct views pass 400, the server closes the newest view whose every socket holds another view too, on all of them, never a socket's only view, and drops its pending `marks`. `opened` says whether the view was admitted, the client's `show_pins` moves the socket's view opened last, and `marks` with `view: false` closes it (D-261222-573).
  - The memory table gains the live maps row: a hold's buffers of 24 bytes a mark and at most 501 marks a view, about 4.6 MiB for the server's 400 map views, and the 4 map read connections' socket buffers, 0.5 MiB. It and docs/operations.md keep milestone 5's classes of connection: the app's role holds 14 connections, the app's 10 and the map reads' 4, and the container's database connections go from milestone 5's 22, the owner pool and short-lived clients among them, to 26.
  - Map reads get a pool of their own of 4 connections beside the app's 10, holds first, then the marks route's pages, each kind taking turns between campaigns, and a page that waited 10 seconds answers `503 busy` (D-261222-568).
  - Each minute each campaign's executor runs one task that reads `mark_outside_writes`, sends `reset` to the campaign's open map views at a new value and notes it, and the executor notes the value before it answers the campaign's first map view `opened`.
- **Milestone 6** ([m6-players.md](m6-players.md)):
  - D-261222-230's reason names this milestone's full-screen map viewer as the one place a pinch is taken, never while the page itself is zoomed ([m6-players.md section 15](m6-players.md#15-decisions)).
  - Its Appendix I's Maps row says what a member's own map pin is and keeps it apart from milestone 6's **Pin** ([m6-players.md Appendix I](m6-players.md#appendix-i-hooks-for-later-milestones)).
  - Its section 2 names this milestone's widening of `hoard_lock_page()`, which Appendix E here writes whole (D-261222-537, [m6-players.md section 2](m6-players.md#2-row-level-security)).
  - Its section 2 runs `hoard_pass_to_dms()` in the transaction that deletes the departure's row or the account's in all four callers, passes first in an account's deletion, and calls `hoard_pass_map_pins()` after it, and Appendix C here gives the pins' sentences for its Leave and account deletion boxes (D-261222-534, D-261222-536, [m6-players.md section 2](m6-players.md#2-row-level-security)).
  - Its section 5.9 names the join rule's term for passed pins, `hoard_map_passed_full(c)`, which this milestone adds to section 7's Joining row, the join's definer, the invite's redemption, `campaign_storage` and the DMs' invite words (D-261222-563, [m6-players.md section 5.9](m6-players.md#59-departures-hand-overs-and-account-deletion)).
  - Its section 2 names the map bytes this milestone adds to `hoard_count_page()`, every recount and the pass (D-261222-562, [m6-players.md section 2](m6-players.md#2-row-level-security)).
  - Its section 5.9 names the hold around an account's deletion that section 5.8's table here gives ([m6-players.md section 5.9](m6-players.md#59-departures-hand-overs-and-account-deletion)).
  - `item_shares` takes `pin_id` into the count of item columns and into the key milestone 6 names for it, `item_shares_one`, with a reader named only for a reader's row, as Appendix E's do-block writes them ([m6-players.md Appendix E](m6-players.md#appendix-e-the-schemas-security-sql)). `item_shares_read` gains the pin's branch that Appendix E writes whole. `hoard_record_shares()` also fires after an own pin's insert and after an update of its `audience`, `readers`, `target_id` or `had_target`, a take-down's included, since a new link can reach new readers (D-261222-538), reading who reads it before and now under P, and its `on conflict` names that key already, so no share write fails once it widens (FABLE-69). A write first brings the pin's rows into step, since a map or a linked page narrows and widens with no write of the pin: any row whose readers did not all read the pin just before the write gives way to rows with its date for those of them who did, so a `party` row found while the pin did not reach the whole party becomes a `reader` row for each Player who read it, and a `reader` row whose recipient did not read it goes. Then a write after which the pin reaches the whole party, as a Viewer would read it under P, with the pin, its map and its link all `party` and none in the trash, and did not before writes one `party` row with its time, and the rows of readers who read it just before stay. A write after which it no longer reaches the whole party and did before gives each Player who still reads it a `reader` row with the `party` row's date, then deletes the `party` row, and with no `party` row writes nothing. Any other write gives a `reader` row with its time to each reader it reaches who did not read the pin just before, and an insert is judged by the state after it alone. A reader's date is the earliest row they read, and a notice goes only to those for whom the new row is the earliest. So no row shows a date from before a member could read the pin, an old reader keeps theirs when a change of link brings in others, and a Viewer gets their entry with no change to the policy, since only a Player ever reads a pin as a chosen reader and a Viewer reads exactly what the whole party reads (OPUS-65, ASTRA-57, ASTRA-59, OPUS-82, FABLE-80). Rejected: a `party` row only when the map and the link reach the whole party before and after, which a `party` pin's link moving from a chosen page that X reads to a `party` page breaks, since X could read it before and Y only now. Rows for each reader alone, which leaves a Viewer no entry unless the policy lets a Viewer read a `reader` row. The purge's backstop, which deletes the rows whose recipient no longer reads their item, gains the pin's branch, read under P, and **New for you** takes a shared own pin as a note, left out when its page or map widened to the viewer after it (D-261222-541). The share trigger returns at once when `hoard.forgetting` is set, as milestone 6's does ([m6-players.md section 2](m6-players.md#2-row-level-security)), so a reader cleanup's batch writes no pin's row either. Nothing is lost: a batch changes nobody's reading, the cleanup has its own branch for the leaver's rows, and a stale row goes at the pin's next write or by the purge's backstop (FABLE-78, FABLE-84). `hoard_new_for_you()` returns a pin's or a path's ID in milestone 6's `item_id` with `item` `pin` or `path`, and it and the history words learn `pin`, `path` and `linked`. It counts a pin's `link_changed` row as a widening to every viewer the pin's audience admits, so a DM pin's entry carries the newest of its audience's widenings and its link's changes, at the cost that a member who read the pin all along sees it as new again at a change of link (FABLE-79).
  - Its Appendix E keeps **Take it down**'s shape for a pin and leaves its two differences to D-261222-539 here ([m6-players.md Appendix E](m6-players.md#appendix-e-the-schemas-security-sql)).
- **Milestone 7** ([m7-sessions.md](m7-sessions.md)): its Appendix H's Maps row holds this note's words for it, `session_clues`' items `pin` and `path`, **Save for Session 12** on pins and paths, their `reveals.session_id` and **Open beside** with a map.
- **Milestone 8** ([m8-search.md](m8-search.md)): its assumption for 7b (Scope's milestone 7b item) should read P as section 2 has it: the map readable, for an own pin its owner still reading the map by their role now or by a departure's row alone, then its writers, or its target readable or never set (`had_target` false) and its audience admitting the viewer, a DM's preview of the owner inside the target test, and a DM reading a pin on a member's map that is taken down even in the trash. A pin whose page is gone is read by its writers alone, and a DM removes a member's shared pin only by **Take it down** to its owner's only me. Its retag triggers should also fire on `had_target`, and retag a map's own pins when that map's audience, readers or trash change, when their owner's role changes, when they leave, and when a pin passes, its owner cleared and `passed_at` set, which makes it a DM pin.

## Appendix J. Travel times

SRD 5.2.1's Travel Pace table, with the mount's hour, in `shared/travel.ts`:

| Pace | Feet a minute | Miles an hour | Miles a day on foot or by wagon | Miles a day on horseback |
| --- | --- | --- | --- | --- |
| Slow | 200 | 2 | 18 | 20 |
| Normal | 300 | 3 | 24 | 27 |
| Fast | 400 | 4 | 30 | 34 |

A path's length is the sum of its segments in the map's own proportions, each scaled by `perWidth`, the map's width in miles or feet at 6 significant digits, for every reader, its writers included, and then rounded to 5 significant digits, so a map replaced by another size of the same picture gives the same length and every reader the same one. With a day's distance `D` and a pace of `p` miles an hour, a length `L` takes `floor(L / D)` days and a rest `r = L - D × floor(L / D)`, which takes `ceil(r / p)` hours on foot or by wagon. On horseback a day is `D + p` miles, and a rest takes 1 hour when `0 < r <= 2p`, else `1 + ceil((r - 2p) / p)` hours, since each day starts with its hour at twice the pace. A rest of 8 hours or more counts as one more day with no hours. A time under an hour at that pace shows in minutes, `ceil(60 × L / p)` on foot or `ceil(60 × L / 2p)` on horseback, rounded up. Lengths show to one decimal under 10 miles and whole above, in feet whole, and travel in feet shows minutes, rounded up. The days, hours and minutes are worked in integers on the 5-digit length, so a rest of zero takes zero hours. A property test over random maps, lengths and scales, the schema's smallest and largest among them, checks that a calibrated length typed with up to 5 digits measures back as typed, that a longer path never shows a shorter time, and that a positive path takes at least a minute. In the probe, 2,000,000 random maps, scale points and distances of up to 5 digits from 0.01 to 100,000 all measured back as typed, the largest error 4.99 millionths of the length against the 5 millionths that half a step of the fifth digit allows at its tightest.

A path of 112 miles: on foot or by wagon, slow 6 days and 2 hours, normal 4 days and 6 hours, fast 3 days and 6 hours. On horseback, slow 5 days and 5 hours, normal 4 days and 1 hour, fast 3 days and 2 hours. At the slow pace on foot 14 miles is 7 hours, and 14.1 to 18 miles is 1 day, never 9 hours. A path of 1,500 feet: slow 8 minutes, normal 5, fast 4.

## Appendix K. Same answers

| Pair | Answers alike |
| --- | --- |
| A map with DM pins hidden from a Player, and one without them | the same `marks`, `opened`, counts, **Pins** list, order of `]` and `[`, and caps for that Player |
| A pin linking a page hidden from a Player, and no pin | the same, and the same **Linked from** for every other page |
| A pin hidden again, and a pin deleted | the same `remove` in `marks` |
| A target missing, of another campaign, or unreadable, for a new pin, **Place on a map** or a link set again to the page a pin already names, hidden or deleted | one `400 target_refused`, before the stored link and the one-pin-a-page rule are read |
| A pin, path or map that is missing, of another campaign, or unreadable, at any map route | one `404 not_found` |
| A map with other members' only-me pins, and one with none | the same answers to every member but their owners, the DMs included |
| A pin's target hidden from its writer, and deleted for good, with another Player still reading the hidden one | the same `target: {gone: true}`, card, writes, confirm words and history for its writer |
| A map hidden from a member, and deleted, for that member's caps | the same counts and `map_pin_limit`, since the visible caps count only the maps the member reads and the ceiling counts pins placed and not removed by the member, which neither a hiding nor another's deletion moves. After a DM's **Let them place more pins** they stay the same while at most 3,000 of the member's pins stand on maps hidden from them, since the reset then gives the pins on the maps they read in both cases. Past that the two can differ in what the member may place next. Getting there needs an earlier reset and more than 3,000 of their pins on hidden maps in all, and the difference tells the member one bit about a map they once read. This is accepted |
| A view's `reset` after a hold's reads failed or ran out of time | the same `reset` whatever changed in the campaign, which tells a member that the server had trouble during a change there, and nothing about what changed |
| A member's pins, for a DM's **Let them place more pins** | `200 {}` always, whatever the member holds, **Only me** ones included |
| A Player's own pins cap, with other members' pins on the map, and without | the same `map_pin_limit` |
| A tile of a map a member reads, for two readers | the same bytes and headers |
| An operator's write to a pin hidden from a member, and to a pin of another campaign | the same `reset` to every open map view on the server within the minute, which tells that the operator wrote and nothing more |
