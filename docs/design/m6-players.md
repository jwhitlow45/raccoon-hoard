# Milestone 6: players

Status: design, 2026-12-22, revised after review round 1. It builds on main at `1dec2e22`, where milestones 3, 4, 4b and 4c are built (pages, the editor, audiences, the per-viewer projection, **Preview as**, **Who knows what**, **Duplicate**, images, secrets, alias names and true values) and milestone 5's design is merged and being built (live documents, the campaign's executor, holds and rechecks, device copies as Yjs differences). Every page body, secret and note this milestone adds or opens to new writers is a live document under [m5-coediting.md](m5-coediting.md)'s rules, and this note says only where those rules change. The owner decisions it relies on are D-261222-201 to D-261222-248 in [section 15](#15-decisions). The design was probed once, on a campaign of 5,600 pages, 20,000 notes and 50,000 history rows ([Appendix F](#appendix-f-measured-numbers)).

[build-plan.md](build-plan.md) gives the milestone as "Player notes and their audiences, the journal, party pages, Pin and Favorite, the DM's and players' homes, and the interface size and easy-read font settings". J asked for it in the first request: "I'd love this to allow sign up from players and dms so the dm can have a public version of notes for players and a private one. Player should also be able to create public snd private notes etc" ([exploration.md](exploration.md#what-was-asked)). The features come from [mvp.md section 6](mvp.md#6-player-features) in full, the parts of sections 1, 3, 5, 13, 14, 17, 18 and 19 that name notes, the Journal, party pages, **Pin**, **Favorite**, the homes, the interface size and the easy-read font, and [exploration.md section 4](exploration.md#4-the-visibility-model)'s table and rules with its decision 2 ("Only me" means the player alone, never the DM). The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 1, 2, 3, 6 and 10, its threat model's Player row, Authorization on every row, The projection and its side channels, Edits, copies and audiences, Live co-editing, Uploads and quotas, Personal data and Logs. [Appendix H](#appendix-h-the-assurance-cases-requirements) maps each requirement to the part of this note that builds it, or to the later milestone that does. The hook rows each earlier note left for this milestone are met here: [m1-accounts.md](m1-accounts.md#appendix-g-hooks-for-later-milestones)'s and [m2-campaigns.md](m2-campaigns.md#appendix-g-hooks-for-later-milestones)'s rows on only-me notes and account deletion, [m3-pages.md Appendix H](m3-pages.md#appendix-h-hooks-for-later-milestones)'s milestone 6 row, [m4-audiences.md Appendix H](m4-audiences.md#appendix-h-hooks-for-later-milestones)'s Players row with M4-SEC-17, OPUS-11, OPUS-15 and M4C1-OPUS-10, [m4b-images.md Appendix I](m4b-images.md#appendix-i-hooks-for-later-milestones)'s Players row, and [m5-coediting.md Appendix I](m5-coediting.md#appendix-i-hooks-for-later-milestones)'s Players row. RaccoonVTT at `8f2aff5f790f` is the model for the interface size (`client/features/device/settings.ts`, `fit.ts` and `layout.ts`), copying no file.

## Scope

- **In, milestone 6a (what players write):** a Player's own pages with the four audiences **Only me**, **Me and the DM**, **The party** and chosen players, set by their owner alone. Notes on any page a member can read, each its own row and live document with its own audience, written by its author and, when its author says so, by the party. The **Journal**: a twelfth page type, **Journal entry**, with a Session field, and its list. Party pages: any page the party reads can let the party edit its text with **The party can edit**. A Player's own Character page with its D&D Beyond link, to which the DMs add secrets and DM-only values that its owner never reads. Live editing by writers who do not read every document of a page, with the changes to milestone 5's access table, guard, stores, revisions and cursors that this needs. Shared content passing to the DMs when its owner's seat ends. The budgets, caps and projection, twin and property tests grown to all of it, above all that no DM reads an only-me page or note by any path.
- **In, milestone 6b (homes and settings):** **Pin** (DMs) and **Favorite** (every member), the sidebar's **Pinned**, **Favorites** and **Party notes** rows, the DM's home and the player's home with **New for you**, the phone's bottom bar for Players and Viewers (**Home**, **Browse**, **Party notes**, **Journal**), and the interface size and easy-read font, stored per account and applied on every screen.
- **Out**, each with its hook in [Appendix I](#appendix-i-hooks-for-later-milestones): the session lane, **Start session**, the home's next session and last recap, "since the last session" as **New for you**'s start, **What you missed** and a session's list of Journal entries (milestone 7), search over notes and the Journal and the jump box (milestone 8), a member's export with their own notes and Journal (milestone 10), players' pins on maps (milestone 7b), images in notes (later), and from v1 **Ask the DM**, character goals and hooks, the loot ledger, **Save to my Journal**, **Suggest a quest**, the D&D Beyond import, version history, in-app notifications and the admin page's view of a campaign.
- **Fixed by J** (mvp.md sections 1, 3, 5, 6, 13, 14, 17, 18 and 19, exploration.md section 4 and its decision 2, ux-pass.md and the assurance case): a player writes notes on any page they can read and picks who reads each one, **Only me**, **Me and the DM**, **The party** or chosen players. "Only me" is for its author alone, never the DM, and the picker says so: "Only me. Not even the DM sees this." Who may read a note is set apart from who may edit it, so a note the party reads can stay editable by its author alone, and only a note's author changes either, so a DM cannot widen a player's note. DMs write notes too, with the same audiences. The Journal is a player's own pages, each with its own audience, starting as only me, and an entry can be tied to any session, one already played included. Party pages are pages the whole party edits, made by a DM or a player with **The party can edit**, and a player who edits one changes its text, never its audience, its secrets or its DM-only fields. A player makes their own Character page, edits its text and fields and links their D&D Beyond sheet, and a DM can add secrets and DM-only fields to it that the player never sees. A DM reads and changes everything in the campaign except players' "only me" notes and Journals. **Preview as** never shows Bree's only-me notes or Journal. Deleting an account deletes its only-me notes and Journal at once, and the campaign content it wrote stays for the DMs. A player deletes their own notes and Journal pages and the party pages they made. **Duplicate** copies no notes. **Pin** is for DMs and puts a page on the home of everyone who can read it, and **Favorite** adds a page to your own list. The DM's home shows the next session, recent changes, open quests and pinned pages, and a player's home shows **New for you**, the last recap, the people they've met and the places they've been, active quests and pinned pages. A phone gives a player **Home**, **Browse**, **Party notes** and **Journal**. The interface size is 85%, 100%, 115% or 130%, and the easy-read font is Atkinson Hyperlegible or OpenDyslexic, credited in CREDITS.md. Every view built from other content is built from the viewer's projection. Logs never hold note text.

## 1. Data model

These go into `db/schema.sql` in milestone 6a's commit 1, with the grants and policies of section 2 ([Appendix E](#appendix-e-the-schemas-security-sql)), except the users' look columns, which go in with milestone 6b's commit 9. No release has shipped, so the database format stays 1 (D-261206-9).

```sql
-- Pages: an owned page gains audiences, any page the party reads can let the party edit its text, and a page's
-- DMs' parts are counted apart from its own (sections 1 and 7).
alter table pages add column if not exists party_edits boolean not null default false;  -- The party can edit its body
alter table pages add column if not exists dm_bytes integer not null default 0;          -- its secrets' and true values' bytes, the DMs'
alter table pages add column if not exists cut_rev integer not null default 0;           -- the room's number for the last DM's removal of a top-level block
alter table page_secrets add column if not exists store_rev integer not null default 0;  -- the secret's own stores
-- pages_type_check gains 'journal', pages_check becomes (audience <> 'author' or owner_id is not null), and new checks:
-- party_edits only on audience 'party' outside the trash, and no owner among its own readers (Appendix E).

create table if not exists page_notes (
  campaign_id uuid not null references campaigns on delete cascade,
  page_id uuid,                            -- null once its page is deleted for good, when only its author reads it
  id uuid primary key,                     -- made by the server
  author_id uuid references users on delete cascade,  -- sets who reads and edits it, null once it passes to the DMs
  audience text not null check (audience in ('author', 'dms', 'party', 'chosen')),
  readers uuid[] not null default '{}',    -- the chosen Players of 'chosen', never its author
  party_edits boolean not null default false,  -- The party can edit, as its author set it, in force on a party page
  body jsonb not null,                     -- the checked note document, at most 64 KiB
  ydoc bytea, ydoc_id uuid, ydoc_structs integer, ydoc_build_structs integer,  -- milestone 5's columns, for a note
  store_rev integer not null default 0,
  text_bytes integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),  -- the newest change to its body
  trashed_at timestamptz,
  unique (page_id, id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete set null (page_id),
  check ((audience = 'chosen') = (cardinality(readers) > 0) and cardinality(readers) <= 500),
  check (audience <> 'author' or author_id is not null),
  check (not party_edits or audience = 'party')
);
create table if not exists note_links (    -- a link or mention inside a note, keyed by the note, gone with it
  campaign_id uuid not null, note_id uuid not null references page_notes on delete cascade, id uuid not null,
  target_page_id uuid, label text, sentence text not null, sentence_at int not null, sentence_len int not null,
  marks jsonb, detached_at timestamptz,
  primary key (note_id, id),
  foreign key (campaign_id, target_page_id) references pages (campaign_id, id) on delete set null (target_page_id));
-- page_links' key becomes one handle space per document: the body and the fields share one, and each secret and
-- each true value has its own, unique nulls not distinct (source_page_id, source_secret, source_value, id).
alter table page_bytes add column if not exists party boolean not null default false;  -- the party's row with owner_id null, and a
                                                     -- member's party row with their ID (section 7)
-- page_bytes' unique key on (campaign_id, owner_id) is dropped by name and replaced by
-- unique nulls not distinct (campaign_id, owner_id, party), checked by a second run of the file.
create table if not exists dm_part_charges (  -- the DMs' parts of an owned page the DMs no longer see, charged 30 days
  campaign_id uuid not null references campaigns on delete cascade,
  page_id uuid not null,                   -- no foreign key: the charge outlives the page's deletion
  bytes integer not null check (bytes >= 0), ends_at timestamptz not null,
  primary key (campaign_id, page_id));
alter table assets add column if not exists passed_at timestamptz;  -- set when its owner's shared pages passed to the DMs
-- assets' unique key on (campaign_id, owner_id, sha256) becomes a unique index on the same columns where passed_at is null.

create table if not exists page_pins (     -- a DM page on the homes of its readers, in the DMs' order
  campaign_id uuid not null, page_id uuid not null primary key, place integer not null check (place between 0 and 19),
  pinned_by uuid references users on delete set null, pinned_at timestamptz not null default now(),
  unique (campaign_id, place) deferrable initially deferred,
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade);
create table if not exists page_favorites (  -- a member's own list
  campaign_id uuid not null, account_id uuid not null, page_id uuid not null, added_at timestamptz not null default now(),
  primary key (account_id, page_id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (campaign_id, account_id) references campaign_members (campaign_id, account_id) on delete cascade);
create table if not exists note_choices (    -- the picker's memory of a member's last note audience
  campaign_id uuid not null, account_id uuid not null,
  audience text not null check (audience in ('author', 'dms', 'party', 'chosen')), readers uuid[] not null default '{}',
  party_edits boolean not null default false,
  primary key (campaign_id, account_id),
  foreign key (campaign_id, account_id) references campaign_members (campaign_id, account_id) on delete cascade);

-- Milestone 6b's commit 9:
alter table users add column if not exists ui_scale smallint not null default 100 check (ui_scale in (85, 100, 115, 130));
alter table users add column if not exists easy_font boolean not null default false;
```

- **Owned pages.** `owner_id` says who writes a page and `audience` who else reads it, as milestone 4 set out, and an owned page may now be `dms` (**Me and the DM**), `party` or `chosen` as well as `author` (D-261222-207). Its owner alone changes its audience, through the audience module, as a DM changes a DM page's. A DM who was a Player keeps the pages they own, and these rules apply to them as to any owner.
- **Notes.** A note belongs to a page and to its author, whatever the author's role, and shows in the page's **Notes** tab, never inside its body (D-261222-202). Its audience is one of the four, for a DM as for a Player, with **Me and the DM** shown to a DM as **The DMs** (D-261222-203). Only its author sets its audience, its readers and **The party can edit**, moves it to the trash and restores it (D-261222-204). Its body is a document of the page body's schema without images or secrets, at most 64 KiB, 2,000 nodes and 50 handles, so a note stays a note (D-261222-225). A note belongs to its campaign, so a campaign's deletion takes its notes whatever their pages. A link or mention in it is a `note_links` row, keyed by the note and its handle and gone with the note, so no page's count, handle space or deletion ever meets a note's links (D-261222-234).
- **Journal entries.** `journal` is the twelfth type, **Journal entry**, listed as **Journal** with slug `journal`, with Other names and one field, `session` Session: 1 Session page (D-261222-209). Its index mark is `#f2c46d` with an open book icon, and its empty words are "No journal entries yet. Write what happened, tied to the session it happened in."
- **The Character type** gains `dndbeyond` D&D Beyond: a D&D Beyond character, a new field kind that stores the character's number alone, 1 to 12 digits, read from any `https://www.dndbeyond.com/characters/<number>` or `https://www.dndbeyond.com/profile/<name>/characters/<number>` address pasted into it, and shown as **Open in D&D Beyond**, a link to `https://www.dndbeyond.com/characters/<number>` (D-261222-218). On a Character page with an owner, **Played by** shows the owner's display name to the page's readers, and its text field shows only on a DM's Character page.
- **Bytes and revisions.** `dm_bytes` keeps a page's DMs' parts, its secrets, true values, their link rows and image uses, order changes, stamps and deleted secrets' rows, apart from its own parts in `text_bytes`, so each counts against the right budget (section 7, D-261222-211). The split survives every move, a narrowing, party editing, a hand-over and a departure, which move each column on its own and never fold one into the other, and commit 1 counts every existing page again into the two columns before party editing can be turned on, since milestone 5's `text_bytes` holds the secrets too (D-261222-237). `body_rev`, now raised by the body's own stores alone, each secret's and each note's `store_rev`, and `cut_rev` are the revisions tabs see from now on, each guarding its own document's stores, so no number a writer receives moves for a store of a document they do not read (section 5.8, D-261222-214, D-261222-243).
- **Pins, favorites and the picker's memory** are rows per page and per member that go with the page, and with the member's row when they leave or are removed (section 5.10). `note_choices` keeps the last audience a member gave a note in that campaign, its readers cleaned by `hoard_forget_reader()` as every reader list is.
- **The look** is two columns on the account, read with it and written by its own route (section 5.12).

## 2. Row-level security

Milestone 4's three predicates stay apart, R grows two clauses, and two new ones say who writes part of a page without writing all of it. Each reads the viewer functions as milestone 4's do ([Appendix E](#appendix-e-the-schemas-security-sql)).

- **R, who reads a page,** gains two changes (D-261222-207). The DMs read an owned page that is not **Only me** only outside the trash, since a page in the trash reads only to those who write it by role, and its owner is the one writer of an owned page: `(audience <> 'author' and viewer_role = 'dm' and (owner_id is null or trashed_at is null))`. A DM's preview of Bree reads Bree's own pages that are not only me: `(owner_id = viewer_id and preview <> '' and audience <> 'author' and trashed_at is null)`, which the DM reads anyway, so **Preview as** shows Bree's page as Bree's device has it, minus only-me pages alone. Every other clause is milestone 4's, so the owner reads their own pages in every audience and no preview reads an only-me page.
- **W, who writes a page,** is milestone 4's and still decides its title, type, fields, cover, audience, **The party can edit**, **Duplicate** and trash.
- **B, who writes its body,** is W, or a DM or Player who can write in the campaign when the page lets the party edit it: `party_edits and audience = 'party' and trashed_at is null`. A Viewer never writes. B covers the body, its link rows and its image uses, and nothing else of the page (D-261222-210).
- **S, who writes its DMs' parts** (secrets, true values, their links and uses, order changes, stamps and deleted secrets), is a DM who can write: on a page with no owner, as milestone 4c has it, and on an owned page only when it is a Character page that the DMs read, `type = 'character' and audience <> 'author' and trashed_at is null` (D-261222-218). So the DMs never write an owned page's body, and no Player writes a DMs' part of any page.
- **Notes** have their own read predicate, NR: a note's author reads it while a member and with no preview, wherever its page stands, and anyone else reads it outside the trash when they read its page and its audience admits them as a page's would, the DMs every audience but only me, and a DM's preview of Bree reads Bree's own notes that are not only me. A note passed to the DMs reads as a DM page's part. Its body is written by its author, by a DM once it passed to the DMs, or, with **The party can edit** while the note is the party's outside the trash and its page is too, by every DM and Player who reads it (NW). So the setting stays as its author left it when the page leaves the party or enters the trash, takes effect again when the page comes back, and nobody else ever changes it (D-261222-235). Its audience, readers, **The party can edit**, trash and **Delete now** are its author's alone, or any DM's once it passed to them (NA), never a reader's or editor's (D-261222-204).

| Table | Read | Insert | Update | Delete |
| --- | --- | --- | --- | --- |
| `pages` | R | milestone 4's: `dms` from a DM, `author` from its owner | W for every granted column. B for the body's columns alone, and S for none: an invoker trigger, `hoard_page_columns()`, holds an actor who is not W to those columns | W |
| `page_links` | milestone 4's | a body row by B, a field row by W, a secret's or true value's row by S | the same split | the same split |
| `note_links` | NR of its note, R of the note's page and milestone 4's test of its target | NW of its note | the same | the same |
| `asset_uses` | milestone 4b's | the body's by B, the cover's by W, a secret's and the real cover's by S | none | the same split |
| `page_secrets`, `page_true_values`, `secret_order_changes`, `secret_stamps`, `page_deleted_secrets` | milestone 4c's and 5's | S | S | S |
| `page_notes` | NR | its author, who can write and reads its page with no preview | NW for its body's columns, and NA for the rest, held to that by `hoard_note_columns()` | NA |
| `page_pins` | its page under R | a DM who can write, on a page with no owner | the same | the same |
| `page_favorites` | the member's own rows on pages they read, with no preview | the member, on a page they read | none | the member |
| `note_choices` | the member's own row, with no preview | the member | the member | the member |
| `page_bytes` | milestone 3's rows, and the party's row for every DM and Player | none: the triggers write it | none | none |
| `reveals` | milestone 4's, and only rows of a page the viewer reads | milestone 4's on a page with no owner, and S on an owned page's DMs' parts | none | none |

**Counting and placing through definer steps (D-261222-217).** A writer who does not read every part of a page still has to count its bytes exactly and keep its secrets placed. `hoard_count_page(page)` and `hoard_count_note(note)` replace the sum `hoard_page_bytes()` read under the policies: each refuses an actor who is not B or S of the page, or NW of the note, counts every part with no policy, writes `text_bytes` and `dm_bytes` itself and returns the two numbers, which never leave the server, so the app's role loses `update` on both columns. `hoard_secret_anchors(page)` returns each secret's ID and anchor to a body writer, and `hoard_place_secrets(page, ids, ats, places)` writes each secret's index and place, both refusing an actor who is not B, so a store run as a party editor places every secret it cannot read and learns nothing of them: no text, audience or reader, and the anchors and indexes stay on the server. Every other writer of the counts is named with its column: the bytes triggers move whole columns between budgets, `hoard_forget_reader()` takes a departing reader's stamps off `dm_bytes`, the purge counts pages again through an inner step with no actor check that only the owner's functions can call, and `hoard_pass_to_dms()` and the alias's step of section 7 write both columns as they change them.

**The column triggers and the row lock (D-261222-233).** `hoard_page_columns()` and `hoard_note_columns()` run as invoker and return at once when `current_user` owns the table, read from `pg_class` by `tg_relid`, so every definer step and every foreign key's action passes and the app's role never does. No setting is read, since the app's role can set one. For the app's role, an actor who holds B or NW alone changes only the body's columns, `body`, milestone 5's state columns, `body_rev` and `cut_rev` on a page and their like on a note, an allow-list that refuses any column added later, and for every actor revisions only rise and `updated_at` never goes before its old value or past `clock_timestamp()`, so a path that must lower a revision runs as the owner. Every route that needs W tests W by name, never by whether its row lock returned a row, since B's policy now returns one to a party editor. A writer with no update right on the page, a note's writer or a DM writing the DMs' parts of an owned page, locks the page's row through `hoard_lock_page()`, a definer step that checks the asker's right first, as `hoard_lock_images()` does for images.

**Reader lists follow the members.** `hoard_forget_reader()` takes a departing Player out of every note's readers and every `note_choices` row in the campaign as it does pages', secrets' and true values', and an emptied list falls back to **Me and the DM** on a note as on an owned page, which keeps every reader left, since the DMs read every audience but only me. It writes no history and moves no time. The column triggers let it through, since it runs as the schema's owner, and the tests hold that for leaving, removal, promotion, demotion and account deletion with the member a chosen reader of a DM page, an owned page and a note, and for the deletion of a DM who is a page's `trashed_by`.

**A page's notes when it leaves the party or is deleted (D-261222-235).** A definer trigger on `pages` moves the bytes of its notes that the party can edit out of the party's budget into their authors' when the page leaves the party or enters the trash, and back when it returns, and a `before delete` trigger, which **Delete now**, the purge and every cascade meet, deletes the page's notes that have no author, which only the DMs read and which no one could reach on no page. Notes with an author stay, on no page.

**Shared content passes to the DMs.** `hoard_pass_to_dms(campaign, account)` runs inside `hoard_purge_campaign()` for each departure whose 30 days ended or whose seat was freed, and inside `deleteAccount()` for each of the account's campaigns, under the campaign's lock and before the account's rows go. It deletes the account's only-me pages and notes there, its notes left on no page and everything in its trash, and sets the owner of each of its other pages, and the author of each of its other notes, to null, so what the party or the DMs read stays as a DM page or a DM note with its audience. Their `text_bytes` move to the DMs' budget and their `dm_bytes` stay there, and the images the passed pages use move to the DMs' image budget, each keeping its ID and row, since its ID is in bodies and states, marked passed so it leaves the unique key, with `image_bytes` moved in the same step. Neither budget refuses a pass, and either may then stand past its limit (D-261222-238, [section 5.9](#59-departures-hand-overs-and-account-deletion), D-261222-219). The app's role cannot run it or change an owner or author. `hoard_named_campaigns()` grows to the notes an account wrote, the pins it made, its favorites and picker rows and the rows of the shares table naming it, so an account's deletion takes every campaign's lock it needs. `hoard_purge_due()` and `hoard_purge_campaign()` learn notes trashed over 30 days ago, note links detached over 30 days ago with their notes counted again, and the other rows section 7 bounds by age, each with a cap a call, 1,000 notes and 5,000 links as for pages, so a campaign whose only due rows are notes is purged too.

**Reads of only me (OPUS-15).** Each query that reads `audience = 'author'` is sorted: `projectOnlyMePages()`, Leave's count and the departure deletes in `hoard_purge_campaign()` and `hoard_join_campaign()` mean private items and stay on `author`, counting only-me notes beside pages, while `createPage()`'s cap count means owned pages and moves to `owner_id`. `hoard_owns_only_me()` in `pages_make` and `assets_make` already reads `owner_id`, so it means "owns a page here" and keeps working for a promoted DM.

**Requests.** As milestone 4's. A write route reads its asker's right for the part it writes: W for the page's properties and audience, B for the body, S for a DMs' part, NW and NA for a note. A part the asker reads but cannot write answers `403 read_only`, and one they cannot read `404 not_found`, decided before any revision, trash state or count is read, as milestone 4's OPUS-4 has it. The source test grows to `page_notes`, `page_pins`, `page_favorites` and `note_choices`, so no file but `project.ts` reads them for an answer, and the policy-text test finds B, S, NW and NA in the policies that name them and no viewer function in any write policy.

## 3. Settings

`server/config.ts` gains or changes these, checked at boot, the numbers digits only, each added to `.env.example`, docs/operations.md and the `hoard` service's `environment` in `docker-compose.server.yml` by the commit that first reads it.

| Variable | Default | Check |
| --- | --- | --- |
| `PAGES_PER_PLAYER` | `300`, was `100` | 1 to 10,000. Each member's own pages in a campaign, Journal entries included, the trash included (D-261222-229) |
| `PAGE_BYTES_PER_PLAYER` | `2097152`, unchanged | 1 MiB to 1 GiB. Each member's own pages and their notes in a campaign, outside the party's budget, the trash included, and apart, the same again for the pages and notes they own that the party can edit |
| `PAGE_BYTES_DMS` | `234881024`, was `268435456` | 1 MiB to 64 GiB. The DM pages' own parts outside the party's budget, and every page's DMs' parts, 224 MiB by default |
| `PAGE_BYTES_PARTY` | `33554432` | 1 MiB to 1 GiB. The own parts of every page and note the party can edit in a campaign, 32 MiB by default, so the budgets still sum to 1 GiB with history and images, and [Appendix K](#appendix-k-storage-at-its-worst) gives the most a campaign can hold (D-261222-211) |
| `NOTES_PER_MEMBER` | `1000` | 1 to 100,000. Each member's notes in a campaign, the trash included |
| `NEW_NOTES_PER_DAY` | `500` | 1 to 10,000. New notes an account makes in a day, a daily budget apart from its pages' |

The constants are in `shared/notes.ts` and `shared/home.ts`: 100 notes a page for each author, the trash included, 20 notes a subscription follows at once, 20 pins a campaign, 100 favorites a member counted over the pages they read, and the home's list sizes (section 7).

## 4. Routes and messages

Under `/api/campaigns/:id/`, with milestone 3's headers, limits and session check, and milestone 5's hold declared for each route that changes data in the route catalog. The routes marked previewable take `x-hoard-preview` as milestone 4's do. [Appendix A](#appendix-a-routes-and-messages) gives each body and answer, and [Appendix D](#appendix-d-error-codes) the new codes.

| Route | Who | What | Hold |
| --- | --- | --- | --- |
| `POST .../pages/:pageId/audience` (milestone 4's) | W | an owned page takes all four audiences, and every page `partyEdits` | the page |
| `GET .../pages/:pageId/notes?after=` | a reader, previewable | the notes the viewer reads, oldest first, 50 at a time | |
| `POST .../pages/:pageId/notes` | a DM or Player who reads the page | a new note, empty, in the audience the request names or the member's last | the page |
| `POST .../notes/:noteId/audience` | NA | the note's audience, readers and `partyEdits`, with `from` | the page |
| `POST .../notes/:noteId/trash`, `.../restore`, `DELETE .../notes/:noteId` | NA | the trash, **Restore** and **Delete now**, the last from the trash only | the page |
| `GET .../my-notes?after=` | a member | the asker's own notes, newest first, for the Journal | |
| `PUT .../pins/:pageId`, `DELETE .../pins/:pageId`, `POST .../pins/order` | a DM | pin, unpin, and the pins' order | none |
| `PUT .../favorites/:pageId`, `DELETE .../favorites/:pageId` | a member | add or remove a favorite | none |
| `GET .../home` | a member, previewable | the home of the viewer's role (section 5.11) | |
| `GET /api/campaigns/:id` (milestone 2's) | a member, previewable | gains `sidebar`: the pinned pages and favorites the viewer reads and the count of party pages | |
| `GET .../pages?type=` (milestone 3's) | a reader, previewable | a Journal entry's row gains the session it names | |
| `POST /api/account/look` | an account | `{scale, easyFont}` | none |

The socket keeps milestone 5's messages and protocol, raised to its next version, so an older tab reloads once nothing is unsaved: `follow` names the notes a subscription follows, an `edit` may name a note's document, `opened` and `stored` carry each document's own `rev`, `mode` may name one document, and `update` adds and removes notes ([Appendix A](#appendix-a-routes-and-messages)).

## 5. Flows

### 5.1 Who reads and writes what

The table is the whole rule, R, W, B, S, NR, NW and NA as section 2 writes them. "Party" means every Player and Viewer, and a note, to anyone but its author, or a DMs' part also needs its page readable, as a secret does.

| Item | The DMs | Its owner or author | Other Players | Viewers |
| --- | --- | --- | --- | --- |
| A DM page | read and write | | its audience reads | the party's read |
| A page or note **The party can edit** | write the body | write all of it | write the body | read |
| An owned page or a note, **Only me** | nothing, a co-DM's own included | read and write | nothing | nothing |
| **Me and the DM** (**The DMs** for a DM's note) | read | read and write | nothing | nothing |
| **The party** | read | read and write | read | read |
| Chosen players | read | read and write | those chosen read | nothing |
| The DMs' parts of a Character page | read and write | never, unless revealed | by each part's audience | the party's read |

A Player's page differs from a DM's only in who holds it. It takes every type and field. Its owner alone writes its properties, sets its audience, moves it to the trash and restores it, and it waits in its owner's trash, where no DM reads it, since a page in the trash reads only to those who write it by role. It counts against its owner's cap and budget, it stays its owner's through a hand-over and a role change, and when its owner's seat ends it is deleted if only me and becomes a DM page otherwise (section 5.9). A DM page is every DM's, whoever made it.

### 5.2 Sharing a page or a note

The chip under an owned page's title, and on each note card, is a button for its owner: **Only me**, **Me and the DM**, **The party sees this page** or **Shared with Corin**. It opens milestone 4's picker with the owner's four choices, each with its line: "Only me. Not even the DM sees this.", "You and the DMs.", "Every player and viewer, and the DMs.", and for chosen players a box per Player and "The players you tick, and the DMs." Under **The party** a box reads **The party can edit** with "Players can change its text. Only you choose who sees it." A widening says "Corin sees it right away. You can hide it again, but anyone who read it will remember." and a narrowing "Hide it from Corin? Anyone who already read it may remember it." ([Appendix C](#appendix-c-screen-states-and-words)). A DM's picker for a DM page is milestone 4's, gaining the same box under **The party**. A note never reaches past its page's readers, so on a page the party does not read, its picker adds "Only those who can open this page read it." under every choice.

The audience route of milestone 4 serves owned pages and the note route notes, each under its hold of the page. It reads the item under its lock, answers a reader who is not its owner `403 read_only`, refuses an owner among the readers and `partyEdits` on any audience but the party's as `400 invalid_body`, checks each reader as a current Player under the lock (`409 readers_changed`), and answers `409 audience_changed` when `from` is stale. A note's party editing takes effect only while its page is the party's outside the trash. The route writes no history for an owned page or a note (D-261222-208), and updates `note_choices` with a note's new audience. Turning party editing on moves the item's own bytes into the party's budget and, for an item with an owner or author, into that member's party row too, and it is the one move that can be refused: `409 page_space` with `cap: "party"` when either passes its limit, or with the asker's own `cap` while their own budget, or the DMs' for a DM, stands past its limit (D-261222-237). Every other move only moves bytes and is never refused: turning party editing off, a narrowing, a widening, a move to the trash and a **Restore** take the bytes to the budget they now belong in, which may then stand past its limit until it shrinks, and narrowing a page from the party turns off the page's own party editing, while section 2's trigger moves its party notes' bytes to their authors in the same transaction and leaves their setting as their authors chose.

**Widening from Only me (M4-SEC-17).** Milestone 4c's rewrite of a hidden name left only-me pages as they were, since only their owner reads them. So the first write that widens an owned page or a note from **Only me** first sets, under its hold, every attached link row's label in it to its target's page row title, the name every reader of the target reads, and every detached row's label to null, so an undo that brings one back removes its mention under milestone 5's label rule rather than show an old name (followups OPUS-41). An attached row whose target was deleted for good refuses the widening with `409 link_refused` and its handles until the writer removes that link, since no safe name for it can be found. The hold relabels the documents in a loaded room, and the stored JSON, as milestone 5's hide relabels them (its section 5.7), before any new reader opens them. From then on milestone 4c's rewrite reaches the item, through its definer step, while it is not only me (D-261222-228). A mention of the owner's own only-me page keeps that page's title, which the owner wrote and sees in what they share.

### 5.3 Notes

Every page gains a **Notes** tab after its others, shown on every page to every DM and Player who reads it, so the tab tells no one that a note exists, and to a Viewer only when they read a note there, as milestone 4's labels around hidden content ask. It lists the notes the viewer reads, oldest first, 50 at a time, each a card with its author ("By Bree", "By you" or "By a former member"), its audience chip, its time and its text. **Add a note** at the end makes an empty note in the audience the member last gave one in this campaign, **Only me** the first time, opens its editor, and shows the chip beside it so the audience is never a surprise. The tab's subscription follows the notes on screen, the newest 20 when it opens and those scrolled to after, and a note in edit stays followed, so a note's text changes live for everyone reading it (section 5.7). `@` and `[[` work in a note as in a body, matching pages its author reads, and a stub made there takes its maker's own audience. Each link in a note is a `note_links` row, so **Linked from** lists a note's sentence, "Note on Mira Vell", to those who read the note and its page alike, and an author whose page was hidden or deleted sees neither.

A note keeps its own time and moves no page's time (D-261222-206). **Duplicate** copies no notes and never party editing, so a copy starts narrow as milestone 4 has it. Its author moves it to the trash from its menu, where it waits 30 days in their **Trash** beside their pages, with **Restore** and **Delete now**, and the hourly purge deletes it after. A note stays its author's whatever happens to its page (D-261222-205). When the page is hidden from its author, moved to the trash or deleted for good, the note shows in their Journal under "On a page you cannot open now", read only, with its text, **Copy** and **Move to trash**, and its other readers keep reading it exactly while they read the page. Deleting a page for good leaves its notes on no page, read by their authors alone, so an author sees the same whether a page was hidden from them or deleted, and a DM's **Delete now** never destroys a player's writing they could not see. A note on no page counts against its author as before, takes no party editing, and goes when its author's seat does. A note with no author, which passed to the DMs, goes with its page when the page is deleted, since only the DMs read it (D-261222-235).

### 5.4 The Journal and party pages

**Journal** in the sidebar, and the phone's **Journal** tab, open the Journal entries' list. It groups the entries the viewer reads under the Session each names, the highest Number first, then "Not tied to a session", the viewer's own first in each group, with **Yours** and **Everyone's** to filter, and ends with "Your notes", the asker's own notes, newest first, each under its page's title as they read it. **New entry** opens **New page** with the type set to Journal entry and the Session field set to the highest-numbered Session page the writer reads, which they may change to any other, one already played included. A Player's entry starts as only me and a DM's as only you, as every new page does.

**Party notes** in the sidebar and on the phone's bar lists the pages the party can edit that the viewer reads, by their last change. **New party page**, for DMs and Players, makes a page of the type picked, Journal entry first, that the party reads and edits, in one transaction under the page's hold, so it is the one new page that does not start narrow, by the request's own words (D-261222-210). It meets the same refusals as turning party editing on. A party editor writes the body: the title, Other names, fields, cover, type, audience, party editing and trash stay with the page's writers, the editor shows them read only, and **Duplicate** stays a writer's. A party editor adds no image, since an image belongs to one budget and the page's is not theirs, and pastes only images the page already uses (D-261222-212). On a DM's party page the body holds secrets its party editors cannot read: their edits around a secret leave it in place, as milestone 4c promised for any reader, and their typing is guarded as section 5.7 says. A page in the trash stops letting the party edit it, so the party's budget only ever holds what every Player reads.

### 5.5 A player's Character page

A Player makes their Character page with **New page**, as any page, so it starts as only me and is theirs, and the home lists it under "Your character". Its fields are milestone 3's, with **Played by** showing its owner, and **D&D Beyond**, where a pasted character address keeps the character's number alone and anything else answers "Paste the address of a D&D Beyond character, such as https://www.dndbeyond.com/characters/123456." **Open in D&D Beyond** opens the sheet in a new tab with `rel="noopener noreferrer"` and no referrer. The server never fetches it: importing a public character's numbers is v1's.

While its owner shares it with the DMs in any audience, the DMs hold S on it. A DM places an empty secret between two of its blocks with **Add a secret**, writes in it, reveals it and hides it again, deletes it, and gives a field a DM-only value, through milestone 4c's routes and milestone 5's documents, but never changes its body, title or fields and never sets an alias, since the title is its owner's (D-261222-218). So **Make secret** is not offered there, and the DM's editor keeps the owner's text read only around the secrets it writes, with the body's mode read and each secret's edit. Its owner reads none of it unless revealed to them, and their edits around a secret leave it in place. The DMs' parts of an owned page hold no image, by the schema and in the words, since the page's image budget is its owner's and a use the DMs read would tell them of its deletion (D-261222-218).

When the page leaves the DMs' sight, its owner making it only me or moving it to their trash, its DMs' parts are read by no one, and a `dm_part_charges` row keeps their bytes, and those of its notes with no author, charged to the DMs' budget for 30 days from that moment. The page coming back within the 30 days brings the parts back with no new charge and no refusal. At the end the purge deletes the parts, if the page still exists, and the row with them, at the same time whether the page exists or not. So the DMs' budget moves only at the moments the DMs see the page go or come back, and 30 days after, and never tells them the page was deleted (D-261222-239). The DM's screen says so where a secret or a DM-only value is placed on a player's page: "If its owner makes the page Only me or deletes it, this is deleted after 30 days." A Character page with no owner is a DM page, written as milestone 4c has it.

### 5.6 The projection, Preview as and Who knows what

`project.ts` stays the one module that builds every answer with content, under the viewer's policies:

- **The page** gains `owner`, the owner's display name, for a reader of an owned page who is not its owner, shown as "By Bree", and `partyEdits`. `canEdit` stays W with no preview, and `canEditBody` and `canEditSecrets` give B and S, all false in a preview. Its `audience` takes milestone 4's shape, with the readers by name for its owner too, who chose them.
- **Notes**, per note: its ID, `author` (`"you"`, a display name, or null for a former member), its audience in the same shape, the chosen readers by name for its author and the DMs, `you` for a chosen reader and the kind for anyone else, `partyEdits`, `canEdit` (NW), `canChange` (NA), its stored text and its time.
- **Lists, counts, matches, Linked from and the trash** follow R, NR and O as milestone 4's do, so an owned page joins its readers' lists and counts, a Journal entry's row carries the Session it names as its reader reads it, and the trash holds the asker's own notes.
- **Preview as Bree** reads through the same predicates, so it shows Bree's own pages and notes that are not only me, never her only-me pages or notes, never her favorites, her `onlyMePages` stays 0, and her home is built as hers is, from what the preview reads.
- **History and Who knows what** list the DMs' own items alone: DM pages and their parts, and the DMs' parts of Character pages, and a row of a page the DM no longer reads, such as a Character page made only me again, drops out of both. No owned page's or note's audience is recorded, so the DMs never learn when something was only me, and a Player cannot fill the campaign's history allowance to trim the DMs' (D-261222-208).
- **Only me against every DM path.** No DM reads another member's only-me page or note: the policies hold it for the page, its fields, links, uses, bytes and history rows and for the note and its links, so `project.ts` and every query under it, the socket's `projectLive()`, its rechecks and the 60-second check never see one. **Preview as** reads no only-me item, history and **Who knows what** hold no owned item, **Duplicate** copies no notes and opens no page its maker cannot read, presence shows the body's mode alone, the held seats show a name and a date, never what the seat holds, and milestone 10's export of a campaign takes none (Appendix I).
- **New for you** (6b) reads `reveals` for the viewer alone through a definer function that returns, for each item whose change widened it to the viewer, its key and the time, never another reader, then keeps only what the viewer reads now (section 5.11).

### 5.7 Live documents with writers who do not read every document

Milestone 5 had every writer of a page read all of it. Party editors, the owner of a Character page that holds the DMs' secrets, and note writers on pages they cannot write end that, as its Appendix I foresaw, and these rules keep what such a writer sees, and every answer they get, the same whatever they cannot read.

- **Modes per document.** The access table keeps, for each subscription, each document it holds with its own mode: the body in edit mode under B, each secret it reads in edit mode under S, and each note it follows in edit mode under NW, each in read mode otherwise, a preview's all read. An edit that names a document in read mode answers `read_only`, as milestone 5's mode number does for a page. `opened`, `update.notes.add` and every `mode` that turns a document to edit carry that document's whole metadata, its history ID, its state or what the tab lacks, its mode, its client ID and, in edit mode, its `rev`, `actionRev` and stored state vector, so a note first followed or first written has the base a device copy needs before its first `stored` (D-261222-248).
- **Rooms and memory (D-261222-245).** A room holds the body and each document that one of its subscriptions holds, loading the body and each secret at the first open that reads it, under that reader's scope through `projectLive()`, and a note's document at its first edit, not at its follow. Until someone types in it, a followed note is sent from its stored state as milestone 5 sends a reader's documents, through a place, and costs the room nothing. A store writes only documents the room holds, so a room that Players opened holds no secret until a DM opens the page. Each document counts in one pool by its kind: the body of a DM page and the DMs' parts of every page in the DM pages' share, the body of an owned page and every note, whatever its page, in the owners' reserve, and each counts against the floor and shares of each account with an edit subscription on that document and no other account. So the DMs' parts of a Player's Character page never move the owners' reserve, and a Player's only-me notes never move the DM pages' share. Floors stay reserved up front, so every account keeps its floor, and a writer's `busy` above it stays milestone 5's accepted load answer, which follows the load of its pool and never its content (D-261222-21). [Appendix F](#appendix-f-measured-numbers) redoes milestone 5's memory table with notes, 20 follows and the bounds of section 7.
- **Notes in edits.** An `edit` that names a note's document names no other document and no secret change, else `invalid`, so a note never takes part in a secret action. A note's corrections are a body's: labels under its editor's scope, refused targets to text, and no image. An edit that takes body blocks into a secret on a page with an owner answers `invalid`, whoever sends it, so no DM can take an owner's words, though a DM holds B and S on a party-editable Character page.
- **The guard for anyone but a DM (D-261222-213, D-261222-242).** Milestone 5's merge-loss guard refuses an edit that names an item of a block a secret action took and lets one meet a plain deletion, and its relays mark a secret action to writers. Only a DM can make a secret, so for every subscription without S, a relay of a DM's edit that adds or removes a top-level block of the body carries the same fields whether the block was typed, pasted, deleted, made secret or moved out of a secret, never `rev` or any field a secret action alone sets. When it removes a block, it clears that tab's undo and redo stacks for the body with one line, "Undo was cleared because the page changed.", and leaves the same guard record as a secret action, the IDs of every struct in the blocks it removed, so an edit from that subscription whose `seen` predates the relay and names such an item answers `stale`, and a copy's edit is checked against the body's `cut_rev` where a DM's is checked against `secret_rev`. The tab that made the removal keeps its own stacks. A Player's own removals, a Backspace joining two paragraphs included, clear nobody's undo and leave milestone 5's plain record, since no Player's edit can be a secret action. A subscription gets a relay only when a document it holds changed, so **Delete secret** and a move between two secrets send a Player nothing, not even a relay number. Guard records are kept for each document apart, 2 minutes and at most 128 KiB for the body, 128 KiB for the secrets together and 16 KiB for each note, the oldest of each going first, counted in the room's estimate in its document's pool, so typing in a hidden secret or an only-me note never takes a record a Player's edit needs (D-261222-244). The rule follows the writer's role, never whether the page holds a secret now, so no answer changes when a secret comes or goes. The cost is a `stale` where a DM's edit would merge and, on a party page, a co-editing DM's removed paragraph clearing each Player's undo for the body, which the tab meets as milestone 5's "the page changed" line.
- **Places a writer cannot see.** A Player's Enter at the end of the block before a hidden secret leaves the secret's anchor where it was, after that block, as milestone 4c's fallback has it, and the server writes no correction a Player could see. When a Player's open or edit builds the body again from JSON, after a hide's rewrite or at a compaction, every secret's anchor is built again from its `at` and written through `hoard_place_secrets()`, which takes anchors too, so no secret, loaded or not, loses its place. Each document has its own handle space, the body with the fields, each secret, each true value and each note, so a handle two documents hold is two rows and nothing is renewed between documents: a writer never sees a handle change for something hidden, and no hidden document's state is cleared to renew one (D-261222-236). A Player's new mention of a page they cannot read is refused for them alone, and a handle brought back whose row they cannot label, its stored label possibly a name hidden from them, is removed with milestone 4c's line and **Copy my text**, never labeled from a title they cannot read (M4C1-OPUS-10).
- **Stores (D-261222-217, D-261222-246).** A timed store writes one writer's kind of documents, the body, a page's secrets or one note, each guarded by its own revision, `body_rev` for the body and each secret's and note's `store_rev`, so no store needs a right on a document it does not write. A secret action stays one atomic store of the body and every secret it joins, run as the DM who made it, stored before it is relayed as milestone 5's D-261222-17 has it. A store runs as the newest accepted editor of its documents who may still write them, else a writer of them with a subscription in edit mode, else any current DM for a DM page's body or secrets, the owner for an owned page's body, and the author for a note, or any DM once it passed to them. With none, the room unloads and logs the loss, milestone 5's D-261222-19, which now also names a note whose author left. A body store run as anyone but a DM writes the body's link rows and image uses through `hoard_sync_body()`, a definer step that never drops or relabels a row because its editor cannot read the row's target, still detaches the row of a handle the body no longer holds, refreshes the sentence of every row still attached, adds a new handle's row with the target the room checked when it accepted the edit that added it, under that editor's scope, and returns no target, label or count. A new image is checked under the scope of the editor who added it the same way. A writer with no update right on the page locks its row through `hoard_lock_page()` (section 2).
- **Client IDs (D-261222-247).** A name in `open` or in a copy proves nothing, so the server gives each tab, in `opened` and wherever a document first reaches it, the client ID it writes that document under: the first 53 bits of an HMAC-SHA-256, under a key kept with the server's other secrets that survives a restart, of the account, the document's history ID and a counter the server draws at random for that open, drawn again if the ID is already in the document's state. The tab sets it on its Yjs document, and a device copy keeps each counter beside the changes made under it. The room takes a new struct only under an ID it computes again for the sender's own account, from the counter of the sender's subscription or one a copy names, so no ID is stored and a copy checks the same way days later. A struct under the server's own client ID, which its corrections use, is `invalid`. A struct under another account's ID, which a tab can bring back after a restart lost an edit no store took, answers `stale` of the waiting kind, never `invalid`, until its own writer's tab sends it: the tab sends again as a copy's edit, with backoff, for 2 minutes, the guard's record lifetime, then keeps the person's document as kept text with **Copy my text**, milestone 5's D-261222-162. If that writer never returns, the text they typed that no store took is lost, and so are the waiting tab's own edits made on top of it, apart from what its **Copy my text** holds. This narrows milestone 5's rule that such edits come back from any writer who saw them. No tab ever receives another's counter. Yjs 13.6.33 and y-prosemirror 1.3.7 carry a 53-bit ID through every path milestone 5 uses (Appendix F).
- **Copies and undo per document (D-261222-248).** A tab keeps or drops each document's copy and undo stacks on its own. On `gone` for the page, a demotion and `update.notes.remove`, it drops the documents its person no longer reads and keeps the rest, so an author who loses the page keeps their note's unsent text, read only in their Journal under "On a page you cannot open now" with **Copy my text**, and a DM made a Player keeps the body and their notes and loses only the secrets.
- **Presence and cursors (D-261222-215).** Presence's mode is the body's, "editing" under B and "reading" otherwise, so writing a note shows no one anything, and milestone 5's D-261222-12 still decides who sees whom. A cursor reaches only subscriptions in edit mode on its document: party editors see each other's and the DMs see theirs, a DM's cursor in a body never reaches a Player, since one that left the body where a secret sits would show where it is (milestone 5's D-261222-122), and in a note every editor sees every other's, the DMs' too, since a note holds no secret.

The holds of milestone 5's section 5.9 grow:

| Write | Hold | What the recheck does |
| --- | --- | --- |
| An owned page's audience changed, or **The party can edit** on or off | The page | as milestone 5's audience rows, and each party editor's body turns to edit or to read |
| A note made, its audience or party editing changed, trashed, restored or deleted | The page | each socket that gains the note and follows it gets it in `update.notes.add`, each that loses it gets `update.notes.remove`, and each whose mode on it changed gets `mode` |
| A departure's content passing to the DMs | The campaign, inside the purge's or the deletion's | the owner's sockets are already closed, and each item's DM writers gain edit mode at their next open |

### 5.8 Revisions, stores and Keep my version

Milestone 5 sends each writer the page's `body_rev`, `actionRev` and the documents' `secret_rev`, which move with a store of any document, so a party editor watching them would see a secret stored. From milestone 6 every revision a tab sees is a document's own (D-261222-214, D-261222-243): `body_rev`, now raised only by stores of the body, and each secret's and each note's `store_rev`. `body_rev` and `cut_rev` take their numbers from one counter in the room, which starts at the larger stored one when the room loads. A relay of a DM's edit that removes a top-level block of the body takes the next number as the room's `cut_rev`, and a store of the body takes the next number as `body_rev` and writes both. So two removals whose stores were both refused for room take n + 1 and n + 2, the next store that works takes n + 3 and keeps `cut_rev` n + 2, and a copy's `rev`, which only ever comes from `stored`, is below `cut_rev` exactly when the copy predates a removal it has not seen. If the room is lost before a store, the removals are lost with their numbers, and no copy holds one. `opened`, `stored` and `update.notes.add` carry each document's `rev`, and a copy keeps one for each document it holds. A secret's `secret_rev`, and a deleted secret's `deleted_rev`, count that secret's own stores and reach the DMs alone. `actionRev` is per document: `secret_rev` and `deleted_rev` for a DM, `cut_rev` for anyone else, matching the guard.

**Keep my version** writes nothing into the page when any document the copy holds has an `actionRev` past the copy's `rev` for it, as milestone 5's D-261222-27 has it for the whole page, so a party editor's offline copy meets the same words after a DM's **Make secret** as after a deletion. A note stays per document, since it joins no secret action. From a subscription without S, an edit's `add`, `delete`, `move` or part that names any document it does not hold gets one answer, `invalid`, before any lookup, so a hidden secret's existence or deletion never shows, while a DM's copies keep milestone 5's answers for a deleted secret. What a full budget or disk shows a writer through `unstored`, the DMs' budget behind a DM party page's body included, is milestone 5's named channel (D-261222-35). Device copies of milestone 5's format meet its conflict words once, since the protocol's version rises.

### 5.9 Departures, hand-overs and account deletion

- **Leaving and removal.** The member keeps their seat for 30 days as milestone 3 has it. Their only-me pages and notes are read by no one, and everything they shared is still read by its audience, written by no one but the party where the party edits it. A rejoin within the 30 days finds it all theirs again. When the 30 days end, or a DM or the member frees the seat, the hourly purge runs `hoard_pass_to_dms()`: the only-me pages and notes go with everything in their trash, and every other page and note of theirs becomes the DMs', in the audience it had, read and written as a DM page or a DM note, "By a former member", with the images it uses (D-261222-219, D-261222-238). Leave's box says "Your 12 only-me pages and notes here are deleted 30 days after you leave, unless you rejoin. What you shared stays with the campaign's DMs.", counting only the member's own rows.
- **Account deletion** does the same at once, in each campaign, under the campaigns' locks milestone 2's deletion already takes, before the account's row goes, so the foreign keys' cascade meets only what it should delete, as mvp.md section 1 asks.
- **Joining while the DMs' storage is past twice its limit.** Passing never refuses, so it may leave the DMs' text or image budget past its limit. While either stands past twice its limit, the campaign takes no new member, and a join or an invite's redemption answers `409 campaign_storage`: "This campaign can't take new members right now. Ask its DM." A member back within their 30 days holds their seat and is no new member. Leaving, removal, freeing a seat and account deletion are never refused, so each seat can pass to the DMs at most what it holds, and [Appendix K](#appendix-k-storage-at-its-worst) gives the most a campaign can then hold (D-261222-238).
- **Role changes.** A Player made a Viewer keeps owning their pages and notes, reads them all and writes none. A Player made a DM keeps them too, as milestone 4's promoted DM does. A DM made a Player or Viewer keeps their own notes, which they wrote, those on pages they can no longer open listed in their Journal, and the DM pages they wrote stay the DMs'.
- **Handing a campaign on** changes no owner and no author. The member who becomes a DM keeps their own pages, and the DM who leaves departs as above.

### 5.10 Pin, Favorite and the sidebar (6b)

**Pin** in a DM page's menu, for DMs, puts the page at the end of the campaign's pinned list, and **Unpin** takes it off. A pin is only ever on a page with no owner, so every DM reads every pin and a pin's count depends on nothing hidden from them (D-261222-220). The sidebar's **Pinned** rows give a DM **Move up** and **Move down** in each row's menu, by touch and keyboard alike, which the route writes as the whole new order. Each member sees, in the DMs' order, the pinned pages they read outside the trash, with no place numbers, so nothing says a pinned page sits between two they read. **Favorite** in every page's menu, for every member, Viewers and archived campaigns included, since it writes only the member's own list, adds the page to their **Favorites**, sorted by the title they read. A favorite of a page later hidden from them stays, counts for nothing and comes back if the page is shared again, so the cap of 100 counts only favorites of pages they read and a full list says nothing about hidden pages. A preview shows no favorites, which are Bree's own as her only-me pages are.

The sidebar opens with **Pinned** and **Favorites**, each left out when empty, then **Party notes** with its count, then the types with **Journal** among them, then milestone 4's rows. On a phone the same rows lead the **Browse** tab.

### 5.11 The homes and the phone's bar (6b)

`GET .../home` builds the viewer's home in one read-only transaction through `project.ts`, so every row is one the viewer reads, titled and marked as they read it, and a preview builds Bree's home as Bree's own reads would ([Appendix C](#appendix-c-screen-states-and-words) gives each section's words).

- **A DM's home**, below Day one while it shows: **Pinned**, **Recent changes**, the 10 newest changes the DM reads, pages by their time for the DM and notes as rows of their own ("Note on Mira Vell, by Bree"), merged by time, and **Open quests**, Quest pages whose Status the DM reads as Rumor or Active, by last change. Milestone 7 adds the next session with **Start session** at the top.
- **A Player's home:** **Your character**, their own Character pages outside the trash, or **Make your character's page** when there is none. **New for you**, up to 20 items the DMs revealed or shared to them in the last 30 days, newest first, each "Mira Vell · Shared with you · Dec 4" or "A secret on The Docks · Revealed to the party · Dec 2" with **Open**: a definer function returns, from `reveals`, the key and time of each change that widened an item to the viewer and nothing else, and `project.ts` keeps those the viewer reads now (D-261222-221). Then **People you've met** and **Places you've been**, the Person and Place pages they read, 12 each by last change, with **See all**, **Active quests**, Quest pages whose Status they read as Active, and **Pinned**. Milestone 7 adds the last recap, and starts **New for you** at the viewer's last session.
- **A Viewer's home** is a Player's without **Your character**.

A home is read when it opens and when its tab is shown again, as the lists are, and milestone 5b's `revealed` puts its item at the top of **New for you** at once. Titles, fields and true values changing live, and a feed of changes, stay out, as milestone 5 left them.

On a phone, Players get a bar at the foot of every campaign screen with **Home**, **Browse**, **Party notes** and **Journal**, and Viewers the first three, each a 44 px target with an icon over its label, above the home bar's inset. **Browse** opens the index as a screen. DMs keep the **Menu** button until milestone 7 gives them a bar with their session tabs (D-261222-222).

### 5.12 Interface size and the easy-read font (6b)

Account settings gain **Look**: **Interface size**, four radio buttons, 85%, 100%, 115% and 130%, and **Easy-read font**, a switch with a sample line drawn in that font. A change applies at once and is saved to the account by `POST /api/account/look`. When that fails the change stays on this device, with "Not saved to your account." and **Try again**. The account's answer carries `look`, so every device the person signs in on draws their look from the first screen after sign-in, and the device keeps the last look it applied in `localStorage` as `hoard.look`, so the first paint before the account answers, and the signed-out screens, draw in it too. Sign-out leaves it, as it leaves the theme, since it is a reading preference and holds no campaign content (D-261222-223).

- **Size** is CSS `zoom` on the app's root with `--hoard-ui` set to the scale, as RaccoonVTT zooms its chrome: layout widths read the window over the scale, so the narrow layout and the index move with it, a size in viewport units divides by `--hoard-ui`, and a field that would draw under 16 px at 85% takes 16 px over the scale, so iOS never zooms into it. Every size up to 130% shows as chosen, so no fitting is needed, and every screen must lay out in 246 px, a 320 px phone at 130%. The editor's caret, selection, menus, tooltips and previews read their positions through the zoom, which the browser tests check by clicking into text at 85% and 130%.
- **The easy-read font** is Atkinson Hyperlegible Next (D-261222-224), subset to Inter's ranges and served from the app's origin as two variable WOFF2 files, upright and italic, weights 200 to 800, under the SIL Open Font License 1.1 with its license beside them, credited in CREDITS.md and on the About page. When on, a root attribute swaps it for Inter in the interface and in page text, and times, counts and modifiers keep the monospace. A browser fetches its files only once some text uses it, so no one else pays for them.

### 5.13 Same answers

Each of these answers alike whatever the asker cannot read, and section 12's twin test holds each ([Appendix J](#appendix-j-same-answers)):

- A note that is missing, in another campaign, or one the asker cannot read answers one `404 not_found`, and `follow` ignores each alike.
- The Notes tab shows to every DM and Player on every page they read, and its count is of the notes the viewer reads.
- A budget refusal comes from a budget whose contents its asker reads whole or wrote and alone can change: the party's for party editing, the member's own for their pages and notes, the DMs' for DM pages and the DMs' parts. A cap counts only the asker's own rows, the pins of DM pages, or the favorites of pages they read.
- A party editor's `stale`, `read_only` and every other answer of the socket follow their role and what they read, never whether a block went into a secret (section 5.7).
- A chosen reader of an owned page or a note learns that it is shared with them, never who else reads it.
- A note's author sees it in the Journal alike whether its page was hidden from them, moved to the trash or deleted for good, and their budget counts it alike.
- **New for you** and both homes list only what their viewer reads now.

## 6. Locks and races

1. **Order.** Milestone 5's, with a note's row after its page's row, notes in ID order, and `page_bytes` rows in the order the DMs', the party's, then each member's by account ID, which `hoard_count_page()`, `hoard_count_note()` and the bytes triggers keep. The pins of a campaign are locked in place order under the campaign's lock in shared mode, and their unique place is checked at commit, so a reorder swaps places in one statement.
2. **Audiences.** An owned page's and a note's audience change goes through `server/audiences/`, under the campaign's lock in shared mode and the page's row lock, then the note's, as a DM page's does, so two tabs of one owner changing it at once serialize and the later wins. A narrowing of a page from the party, its move to the trash and its deletion take its notes' rows in ID order through section 2's triggers in the same transaction.
3. **Departures.** `hoard_pass_to_dms()` runs where the purge and the account's deletion already hold the campaign's lock exclusively, so no write to an item it passes runs beside it, and milestone 5's hold of the campaign covers its sockets.
4. **Stores and definer steps.** A body store run as a party editor takes the page's row, then its secrets' rows through `hoard_place_secrets()` in ID order, as a DM's store takes them, so it waits for a DM's secret write or the write waits for it. A note's store and a DM's write of an owned page's DMs' parts take the page's row through `hoard_lock_page()` first, so each waits for the page's narrowing or the narrowing waits for it, as probed (Appendix F).
5. **The randomized test.** Milestone 5's Races test grows to party editors, note writers, owners, DMs writing the DMs' parts of a Character page, follows, notes made, shared, trashed and restored, party editing turned on and off, owned pages shared and hidden, and departures passing content, over random delays. After every step it checks milestone 5's invariants and these: no socket holds a note or secret its viewer could not read when it was sent, no Player's answer differs between two runs that differ only in documents that Player cannot read, each page's `text_bytes` and `dm_bytes` and each note's `text_bytes` equal what the counting steps return, and each budget's row equals the sum of what it counts.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| A member's notes in a campaign | `NOTES_PER_MEMBER`, 1,000, the trash included | `409 note_limit` with `max` and `cap: "member"` |
| A member's notes on one page | 100, the trash included | `409 note_limit` with `cap: "page"` |
| New notes | `NEW_NOTES_PER_DAY`, 500 an account a day | `429` with `limit: "notes:new"` |
| A note | 64 KiB of JSON, 2,000 nodes, 50 handles, and milestone 5's history bound | `refused` with `too_big` or `invalid` |
| Notes a subscription follows | 20 | the oldest follow drops |
| A member's own pages | `PAGES_PER_PLAYER`, 300, Journal entries included | `409 page_limit` with `cap: "player"` |
| Page text | the DMs' `PAGE_BYTES_DMS`, 224 MiB, each member's `PAGE_BYTES_PER_PLAYER`, 2 MiB, and apart the same 2 MiB for the party content they own, and the party's `PAGE_BYTES_PARTY`, 32 MiB | `409 page_space` with `max` and `cap`, and `unstored` with `page_space` for a live store |
| A page a writer without S can write the body of | the body's own 256 KiB, 500 handles and 100 images, and the secrets together 256 KiB, 250 handles and 50 images, none on an owned page | `refused` with `too_big` or `invalid`, and a DM's turning party editing on `400 page_too_big` with `part: "secrets"` |
| The 30-day charges | one row an owned page, gone with its 30 days | none |
| Joining | none while the DMs' text or image budget stands past twice its limit | `409 campaign_storage` |
| Pins | 20 a campaign | `409 pin_limit` |
| Favorites | 100 a member, over the pages they read | `409 favorite_limit` |
| The home | 10 recent changes, 10 open or active quests, 12 people, 12 places, 20 new items, 20 pins | the list ends with **See all** where a list exists |
| Writes | notes, audiences and pins count in `page:writes`, favorites and the look in the everyday limiter | milestone 3's `429` |

**Budgets (D-261222-211, D-261222-237).** Each part of a page or note counts against one budget, and each budget holds only what its asker reads whole or wrote and alone can change: the DMs' budget the own parts of DM pages and the DMs' parts of every page they read, with the 30-day charges of section 5.5, each member's budget their own pages' and notes' own parts, and the party's budget the own parts of every page and note the party can edit, which every DM and Player reads. A member's party row counts, beside the party's, the party content that member owns, which every DM and Player reads too. So no budget refusal tells anyone of a page, note or secret they cannot read, the side channel milestone 3's D-261202-29 rules out, a party editor's refusal never says how much a fellow player keeps only for themselves, and there is no campaign total, since a ceiling that counted only-me bytes would let a DM fill known text up to it and measure them (M6-SOL-08). Moves only move bytes and are never refused, and a budget past its limit refuses only growth, as milestone 4's recount does. Turning party editing on and making a party page are the one move that can be refused, and they are while their asker's own budget stands past its limit, so a member's narrowing can hold at most twice their own budget and the DMs' at most their budget and the party's. Passing to the DMs and the join rule of section 5.9 bound the rest. At the defaults the budgets sum to 1 GiB with history and images as before, and [Appendix K](#appendix-k-storage-at-its-worst) gives the most a campaign can hold, tested by repeated cycles of filling and narrowing, of sharing, leaving and rejoining with new images, and of hiding and filling again.

**Bounds a hidden secret moved (D-261222-240).** No page passes milestone 4c's 512 KiB, since milestone 5's memory budget holds no larger page ([Appendix F](#appendix-f-measured-numbers)). On a page whose body a writer without S can write, a page the party can edit or a Player's Character page, the secrets together hold at most 256 KiB, 250 handles and 50 images, beside the body's own 256 KiB, 500 handles and 100 images. That is checked on a DM's secret write and when a DM turns party editing on, and both askers read every part. A writer without S is checked against the body's own bounds alone, so no refusal they meet follows a secret. Where an alias's longer names have taken a page past a bound, a DM's write is refused only when it grows the page.

**Hidden names in what players write (D-261222-241).** Milestone 4c's rewrite of a hidden name reaches owned pages and notes through a definer step, `hoard_alias_sources()`, which rewrites every source that is not only me, a page in its owner's trash and a note on a page the DM cannot read included, and returns no source to the DM. An alias is never refused, for a budget or a size bound, by a source that anyone but a DM can write or that has an owner or an author: owned pages, notes and party pages. Such a source may stand past its bound by the longer names alone, at most 319 bytes a mention, and after that only growth by its own writers is refused. A Player who fills a party page that mentions Mira cannot stop the DM hiding her name, and the DM's answer never tells them a source exists. Appendix F measured the worst grown page against milestone 5's room bounds: growth never makes the densest page.

## 8. Screens

They follow ux-pass.md section 2 and milestones 3 to 5: phones first, 44 px targets, labels that never wrap, and color never alone. [Appendix C](#appendix-c-screen-states-and-words) gives each state's words.

- **The audience picker** for an owner's page and for a note, with the four choices and **The party can edit**, and the chips: amber with a lock for **Only me**, no tint with an eye for **The party**, blue with an eye for chosen players and for **Me and the DM**, named in words beside the color, and "Shared with you" for a chosen reader.
- **The Notes tab** with its cards, **Add a note**, each card's chip, menu and live editor, and on a phone the cards stack full width with the chip on its own line.
- **The Journal** with its session groups, **Yours** and **Everyone's**, "Your notes" and "On a page you cannot open now", and **Party notes** with **New party page**.
- **A Character page** with **Played by**, **Open in D&D Beyond**, and for a DM the secrets and DM-only values placed in its owner's text.
- **Pinned** and **Favorites** in the sidebar, **Pin**, **Unpin**, **Move up**, **Move down** and **Favorite** in the menus.
- **The homes**, each section with its empty words, and the phone's bar.
- **Look** in account settings.

The browser tests take each new state at 320, 360, 390, 768 and 1,280 px, each at 100% and at 130%, the phone widths at 85% too, with the easy-read font on and off, a 40-character display name and five notes on a page, and fail on sideways overflow and a wrapped label.

## 9. Logs

One info line each, with IDs and kinds only: `note made` (campaign, page, note, audience kind), `note audience changed`, `note trashed`, `note restored`, `note deleted`, `party editing changed` (page or note, on or off), `content passed to the DMs` (campaign, departure, counts of pages and notes passed and deleted), `pin changed` and `favorite limit reached`. Milestone 5's lines name a note's document as `note`. No note text, title, display name, label or look is ever logged, and the log canaries send a note's text, a note's mention label, an owned page's title and a display name through every new route and message and find none of them in any line.

## 10. Where the code comes from

- **RaccoonVTT at `8f2aff5f790f`, as a model, copying no file:** the interface size's sizes, its CSS `zoom` with a custom property for viewport units, and its rule for fields under 16 px (`client/features/device/settings.ts`, `fit.ts` and `layout.ts`).
- **Atkinson Hyperlegible Next** from the `googlefonts/atkinson-hyperlegible-next` repository at a pinned release, checked against a pinned SHA-256 and subset with fonttools by a script beside the one that made Inter's files, under the SIL Open Font License 1.1. No dependency joins the app.
- **Hoard:** milestone 4's audience module and picker, `hoard_forget_reader()`, the purge and departures, milestone 4c's secret and true value routes, milestone 5's access table, rooms, holds, guard, stores and device copies, and milestone 3's lists, trash and New page.

## 11. Hooks for later milestones

[Appendix I](#appendix-i-hooks-for-later-milestones) says where sessions, search, maps, export and the v1 features hook into this milestone, and the **Assumes from other milestones** list at its end says what this note takes from milestones 7 and 8 as they are designed beside it.

## 12. Tests

Milestones 3 to 5's suites and file names. The property tests use fast-check with milestone 4's model of who reads what grown to owned pages, notes, party editing, pins and favorites, and every route and message test runs as a DM, a Player, a chosen Player, a Viewer, a DM previewing each, a member of another campaign and a stranger.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 5's, the format stays 1, the new tables' and columns' grants and policies and no others, each check (party editing only on the party outside the trash, no owner or author among its readers, only me only with an owner, the journal type), the party's `page_bytes` row, `note_links` and `page_links`' key per document, a campaign's deletion taking every note, and the catalog and no-scope tests over every new table, definer function and trigger, each refusing a missing actor, campaign or argument first | `server/pages/notesSchema.itest.ts`, `rls.itest.ts`, `catalog.itest.ts` |
| Only me, by every path | A property test over random campaigns with owned pages and notes in every audience, run for every DM and every DM preview, finds no other member's only-me page or note, nor its ID, title, text, link row, count, byte count, time or existence, in any answer of any route, any socket message, the history, **Who knows what**, **New for you**, the homes, the sidebar, the trash, the counts, the matches, **Linked from**, a **Duplicate** of any page they can open, and the departures and held seats a DM reads. A DM's direct queries under the policies read none of their rows, and a DM made a Player then a DM again reads none | `server/pages/onlyMe.prop.itest.ts`, `server/http/twins.prop.itest.ts` |
| Access | R, W, B, S, NR, NW and NA held to their predicates for every role and preview, each write refused by the database whatever a route checks: a party editor changing a title, field, cover, type, audience, party editing, trash, secret or true value, a DM writing an owned page's body or a DMs' part of an owned page that is only me or no Character page, a Player writing a DMs' part, a reader or editor of a note changing its audience or readers, a DM widening a Player's note, a Viewer writing a note, and a favorite or pin of a page the asker cannot read. The invoker triggers pass every definer step and foreign key's action: leaving, removal, promotion, demotion and account deletion with the member a chosen reader of a DM page, an owned page and a note, and the deletion of a DM who is a page's `trashed_by`. As a B-only editor they refuse a title, audience, `secret_rev` or party editing, a lowered `body_rev` and an `updated_at` past the clock. Every route that needs W refuses a party editor, though the row lock returns the page to them, and `hoard_lock_page()` locks for a note's writer and a DM on an owned Character page and refuses anyone else OPUS-11's cap test: a Player who reads other owners' pages finds only their own counted | `server/pages/access.itest.ts`, `access.prop.itest.ts`, `server/notes/access.itest.ts` |
| Projection | `project.prop.itest.ts` compares every answer, notes, owned pages' audiences and bylines, `canEditBody` and `canEditSecrets`, Journal rows with their sessions, the sidebar, the homes and **New for you**, with the model for every viewer, and finds that a change to rows a viewer cannot read changes none of that viewer's answers | `server/pages/project.prop.itest.ts` |
| Twins and catalogs | Every new route and message for every viewer against twin campaigns that differ only in rows the viewer cannot read (another member's only-me notes, notes on pages hidden from the viewer, a Character page's DMs' secrets, other members' favorites, pins of pages hidden from the viewer, budgets filled by only-me pages), with the same status, body, headers and rate-limit spend. The route, message and source catalogs fail a new route, message or table left out | `server/http/twins.prop.itest.ts`, `server/live/twins.prop.itest.ts`, `routes.itest.ts`, `projectSource.test.ts` |
| Preview as | A preview of Bree answers as Bree's own reads do, field by field, without her only-me pages and notes and her favorites, on every route and over the socket, home included | `server/http/preview.prop.itest.ts` |
| Owners' audiences | The four audiences on an owned page and a note, each reader a current Player and never its owner, `partyEdits` only on the party's, `from`, Undo, no history row, the hold's recheck, and a narrowing from the party ending the page's and its notes' party editing in one transaction. The first widening from only me relabels every attached row to its target's page row title and nulls every detached row's label, refuses an attached dead row with `409 link_refused`, and after an alias and its target's deletion shares the private source safely (M4-SEC-17, OPUS-41), in a loaded room and in stored JSON alike | `server/http/ownerAudiences.itest.ts` |
| Notes | The tab's rule, **Add a note** in the remembered audience, follows of 20 and the oldest dropped, live edits by author and party editors, the trash, **Restore**, **Delete now** and the purge, every note on a page hidden from its author, in the trash or deleted for good listed alike in their Journal and counted alike, a deleted page's notes left on no page and read by their authors alone, **Delete now**, the purge and a campaign's deletion of a page holding a party-edited note, an authored note and one with no author (the first two stay on no page with their links, the last goes), party editing left as its author set it through a narrowing and back, a note's links in **Linked from** for readers of the note and its page alone, a purge whose only due rows are notes and note links, each cap, and `my-notes` | `server/http/notes.itest.ts`, `e2e/notes.e2e.ts` |
| Journal and party pages | The type and its Session field, the list's groups and filters, **New entry**'s session, **New party page** in one transaction, a party editor's pasted foreign image removed by milestone 5's correction, the trash ending party editing, and the party's budget | `server/http/journal.itest.ts`, `e2e/journal.e2e.ts` |
| Character pages | **D&D Beyond** takes each address form and keeps the number alone, and refuses other hosts, `http:`, user info, a port, a path past the number, non-ASCII digits, `javascript:` and a number past 12 digits. The link's `rel`, target and referrer, **Played by** from the owner, S only while the page is shared with the DMs, no alias and no **Make secret** for a DM, no image in the DMs' parts, `dm_bytes` in the DMs' budget, and the 30-day charge: made only me, trashed, deleted for good and shared again within and after the 30 days, the DMs' budget the same at every step whether the page was deleted or not, and the parts gone at the 30 days | `shared/pageTypes.test.ts`, `server/http/characters.itest.ts` |
| Budgets | Each part counted in its budget by `hoard_count_page()` and `hoard_count_note()` as exactly under a Player's scope as under a DM's, the split kept through a hand-over of a party-editable Character page holding hidden secrets, commit 1's count of existing pages with secrets before any party editing, `page_bytes`' new key on a second run, each refusal from the asker's own budget alone (twins), every move never refused and a budget past its limit refusing only growth, turning party editing on refused while the asker's own budget stands past its limit, the join refused past twice the DMs' text or image limit and a rejoin within 30 days let in, repeated cycles of filling and narrowing, of sharing, leaving and rejoining with new images, and of hiding and filling again staying within Appendix K, passed images keeping their IDs beside a DMs' copy of the same bytes, the body's own bounds for a writer without S beside 256 KiB of secrets, a DM's alias never refused by an owned page, a note or a party page past its bound, and docs/operations.md's sums | `server/pages/caps.itest.ts`, `server/notes/bytes.itest.ts`, `server/pages/departures.itest.ts` |
| Live writers | Modes per document with each document's whole metadata on `opened`, `update.notes.add` and `mode`, rooms that load the body and secrets at their first reader and a note at its first edit, heap charged by pool and by the documents each account holds, an edit naming a note and anything else refused `invalid`, an edit taking an owner's body blocks into a secret refused `invalid` for a DM too, per-document revisions and `actionRev`, one counter for `body_rev` and `cut_rev` with two removals whose stores were refused, then a store that works, and the room lost before a store, **Keep my version** for a party editor after a deletion and after a **Make secret** alike and writing nothing into the page past any document's `actionRev`, one answer to a subscription without S for any document it does not hold, timed stores per document and a secret action's one store, `hoard_sync_body()` keeping a DM's mention of a page the party editor cannot read through a typo fix, anchors built again after a Player's first open after an alias and a compaction a Player sets off, client IDs given by the server and a struct under another account's ID waiting, a struct under the server's own ID refused, copies and undo per document through `gone`, a demotion and a note's removal, handles per document, cursors and presence by mode, and the protocol's new version | `server/live/writers.itest.ts`, `server/live/clientIds.itest.ts`, `e2e/partyPages.e2e.ts` |
| The guard for anyone but a DM | A property test drives a party editor's edits, undo and resyncs against a DM's typing, pasting, deletions, **Make secret**, moves out of a secret, **Delete secret** and moves between secrets over random interleavings, with stores refused for room, and finds every answer, message, field and undo state the editor receives equal between the twins that differ in which of those the DM did, and no message at all for **Delete secret** or a move between secrets. A Player's own Backspace clears nobody's undo. Typing in a hidden secret or an only-me note evicts no record a Player's edit needs | `server/live/blindGuard.prop.itest.ts` |
| Races | Section 6's randomized test with its invariants | `server/live/races.prop.itest.ts` |
| Departures | A leave and a removal keeping the seat, a rejoin finding everything, the purge and a freed seat passing shared pages and notes to the DMs and deleting only-me ones, an account's deletion doing so at once, Leave's count, and each role change | `server/pages/departures.itest.ts`, `server/http/seats.itest.ts` |
| Pins and favorites | DMs alone pin, only pages with no owner, 20, the order and its swaps, each member's list under R with no place numbers, favorites for Viewers and in archived campaigns, the cap over readable pages, none in a preview | `server/http/pins.itest.ts`, `e2e/sidebar.e2e.ts` |
| Homes | Each role's sections from the projection, **New for you**'s definer returning only the viewer's own widenings and nothing of other readers, an item hidden again dropping out, the 30 days, each empty state, and the phone's bar | `server/http/home.itest.ts`, `e2e/home.e2e.ts` |
| Look | The route's bounds, the account's answer, every screen drawn at each size with the font on and off, the device's copy used before the account answers and on signed-out screens, a click into page text placing the caret at 85% and 130%, fields at 16 px at 85%, the font files fetched only when used, CREDITS.md's entries, and the Content Security Policy unchanged | `server/http/account.itest.ts`, `client/lib/look.test.ts`, `e2e/look.e2e.ts` |
| Screens | Section 8's states at each width, size and font, with no overflow and no wrapped label | `e2e/*.e2e.ts` |
| Logs | Each new line, and the canaries finding no note text, label, title or display name in any line | `server/log.test.ts`, `server/http/logCanaries.itest.ts` |

## 13. Build plan

One commit per creation point, each with its tests, FEATURES.md, docs/operations.md, `.env.example`, the `hoard` service's environment in `docker-compose.server.yml` and the assurance case's claims it makes true, from "must" to "does", with links. The milestone is nine commits, two of them reworking milestone 5's live core, too much for one review, so it is two stacks, each its own reviewed pull request, as milestone 5 was (D-261222-201): 6a of six commits, then 6b of three, built on 6a.

**Milestone 6a:**

1. `feat(db): keep notes, party editing and players' audiences under row-level security`, with section 1's tables, columns and checks, `note_links` and `page_links`' key per document, R's two clauses, B, S, NR, NW and NA, the invoker column triggers, `hoard_lock_page()`, the triggers that move a page's notes' bytes and delete its notes with no author, the counting and placing definer steps, `hoard_forget_reader()` over notes and `note_choices`, `hoard_pass_to_dms()` in the purge, the purge and `hoard_named_campaigns()` over notes, `page_bytes`' new key and rows and every existing page counted again into `text_bytes` and `dm_bytes`, `dm_part_charges`, passed images, `reveals` read only for pages the viewer reads, and the Schema and Access rows.
2. `feat(audiences): let players share their own pages and keep what they shared after they go`, with the owner's picker, the first widening's relabel, no history for owned pages, **Preview as** reading Bree's shared pages, **Who knows what** of the DMs' items alone, departures passing to the DMs with their images, the join rule, account deletion's step, Leave's box, the alias's definer step over owned pages, `PAGES_PER_PLAYER` at 300, and the Only me, Projection, Twins, Preview as, Owners' audiences and Departures rows for pages.
3. `feat(notes): write notes on any page you can read, each with its own audience`, with the note routes, the Notes tab, the picker's memory, notes as live documents with modes per document and their whole metadata, `follow`, rooms that load each document for its first reader and a note at its first edit, heap charged by pool and by what an account holds, per-document guard records, per-document revisions and the protocol's version, since a note's writer on a DM page must never receive the page-wide `rev` (FABLE-23), client IDs from the server, copies and undo per document, note stores, `note_links`, the trash, `my-notes`, `NOTES_PER_MEMBER` and `NEW_NOTES_PER_DAY`, and the Notes row and the other rows grown to notes.
4. `feat(live): let the party edit a page's text with secrets it cannot see`, with **The party can edit** on pages and notes, **New party page**, the party's budget and each member's party row with their refusals, the DMs' new default, the bounds of a page a writer without S can write, the guard's rule for anyone but a DM with the one counter for `body_rev` and `cut_rev`, relays alike for every block a DM adds or removes, stores per document and a secret action's one store, `hoard_sync_body()` and the anchors built again, cursors and presence by mode, and the Budgets, Live writers, guard and Races rows.
5. `feat(pages): keep a journal of entries tied to the sessions they tell`, with the type, its Session field, the Journal's list and "Your notes", **New entry**, and the Journal and party pages row.
6. `feat(pages): give each player a character page the DMs can keep secrets on`, with S on owned Character pages, `dm_bytes`, the 30-day charges, the **D&D Beyond** field, **Played by**, and the Character pages row, and the As built section's 6a part.

**Milestone 6b:**

7. `feat(pages): pin pages for everyone and keep favorites of your own`, with the pins, favorites, the sidebar's rows and the Pins and favorites row.
8. `feat(home): open each campaign on a home built for your role`, with both homes, **New for you**, the phone's bar and the Homes row.
9. `feat(account): choose an interface size and an easy-read font`, with the look's columns and route, the zoom, the font's files, script, license and credits, and the Look row, and the As built section's 6b part.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the notes' caps, 1,000 a member, 100 a page and 500 a day, and their 64 KiB (3, 7), notes oldest first in the tab and newest first in the Journal (5.3, 5.4), 20 follows a subscription (5.3), the Journal's mark `#f2c46d` with an open book, its groups and **New entry**'s session (1, 5.4), **Me and the DM** drawn blue with an eye, as the audience other named people read, since amber means its author alone (8), the home's list sizes and **New for you**'s 30 days (5.11), 20 pins and 100 favorites (7), favorites by title and pins in the DMs' order (5.10), the bar's icons over labels (5.11), and the look's sample line (5.12).

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions, on 2026-12-22. Each names what it rejected and why.

- **D-261222-201. Milestone 6 is two reviewed stacks, 6a (what players write) and 6b (homes and settings), in one design note.** Rejected: one stack of nine commits. Why: four of 6a's commits change milestone 5's live core and the projection's rules for a new kind of writer, which deserve a review of their own, and 6b's pins, homes and look are reviewed best apart, as milestone 5's split into 5a and 5b was (D-261222-101).
- **D-261222-202. A note is a row of its own with its own document, listed in the page's Notes tab, never placed in the body.** Rejected: a note as a page of its own, which would put notes in every list, count and cap meant for pages, and a note anchored in the body as a secret is, which would give its writers a place in a document they may not write and a position in a body that other readers share. Why: mvp.md section 3 gives a page a Notes tab, m3-pages.md Appendix H says notes join as a tab, and the assurance case makes each note its own Yjs document.
- **D-261222-203. Every author's notes take the same four audiences, start as only me, and the picker remembers each member's last choice in each campaign on the server. The DMs read every audience but only me, chosen players included, and the picker says so.** For a DM, **Me and the DM** reads as **The DMs**, and **Only me** hides a note from the other DMs too. Rejected: giving DM notes only a DM page's three audiences, and chosen players that leave the DMs out. Why: mvp.md gives DMs "the same audiences", ux-pass.md rule 2 starts everything at its narrowest and has the picker remember each person's choice, mvp.md section 1 lets the DMs read everything but only-me content, and milestone 4's R already gives them every audience but `author`, so the words must say it.
- **D-261222-204. Only a note's author sets its audience, its readers and whether the party edits it, and only its author trashes or deletes it. A note stays its author's whatever their role.** A note passed to the DMs at its author's departure is the DMs'. Rejected: per-person editor lists, and letting a DM delete a Player's note. Why: the assurance case says nobody else who reads or edits a note, a DM included, may add or remove a reader or an editor, the party is the one wider set of editors mvp.md names, and a DM who must remove a note can hide or delete its page.
- **D-261222-205. A note stays its author's whatever happens to its page: hidden from them, in the trash or deleted for good, it shows in their Journal, and deleting a page leaves its notes on no page, read by their authors alone, while its notes with no author go with it (D-261222-235).** Rejected: notes that vanish with their page's access, which loses a player's writing without a word, and notes deleted with their page, under which an author who saw a note leave their Journal would learn that a page hidden from them was deleted rather than hidden, and their budget would tell the same. Why: a page a player cannot read must answer as a missing one does, and a note is its author's own text, which shows nothing of the page's content.
- **D-261222-206. A note keeps its own time and moves no page's time, and Recent changes lists notes as rows of their own.** Rejected: a note's change moving its page's time for its readers. Why: the probe measured the DM's ten most recent pages at 12 ms and 290 buffers as milestone 4c reads them, and at 53 ms and 69,722 buffers once each page's time also read its newest readable note, a cost every list and count sorted by change would pay (Appendix F), while a row of its own also says what changed.
- **D-261222-207. An owned page takes Me and the DM, The party and chosen players, set by its owner alone. The DMs read it outside its owner's trash only, and a DM's preview of its owner reads it when it is not only me.** Rejected: owned pages fixed at only me, and the previews that leave out a player's shared pages. Why: mvp.md section 6 gives a player's pages their own audiences, m4-audiences.md Appendix H planned the check's change, D-261206-32 keeps the trash to those who write a page by role, and **Preview as** must show what Bree's device receives, apart from her only-me content.
- **D-261222-208. Owned pages and notes keep no history in `reveals`, and history, Who knows what and New for you cover the DMs' items alone.** Rejected: history rows for every audience change. Why: a history the DMs read would tell them when a page was only me, which the assurance case's item 2 forbids, and a Player who could write rows into the campaign's 32 MiB would trim the DMs' own history. A player's share is the player's, not a reveal of the DMs' story.
- **D-261222-209. A Journal entry is a twelfth page type with a Session field, and the Journal is that type's list with the asker's notes below it.** Rejected: a page-level session on every owned page, and a journal table apart from pages. Why: "everything is a page with a type", a type adds fields and a place in the index, never a new kind of screen, and a pages field to a Session page reuses links, audiences and Linked from, so milestone 7 lists a session's entries from link rows.
- **D-261222-210. The party can edit is a setting of a page or note the party reads: every DM and Player then writes its text and nothing else, the database refusing anything more, and New party page makes one shared from the start. The trash, or a narrowing from the party, ends it on a page, and a note's setting stays its author's, in force while the note and its page are the party's (D-261222-235).** Rejected: party editors who write titles and fields, where a Player renaming a DM's page would change the alias the party sees. Why: mvp.md section 5 says a player who edits a party page changes its text, never its audience, secrets or DM-only fields, the assurance case asks the database to hold that, and mvp.md section 6's **The party can edit** is the explicit act that shares it.
- **D-261222-211, amended by D-261222-237. Three budgets: the DMs' (224 MiB) for DM pages and the DMs' parts of the pages they read, each member's own (2 MiB) for their pages and notes, and the party's (32 MiB) for what the party edits.** Rejected: counting a party page against its owner's budget, which would let a fellow player's refusal tell how much the owner keeps only for themselves, and leaving shared items in no budget, which leaves a campaign's storage unbounded. Why: D-261202-29 rules out a refusal that depends on what its asker cannot read, and the defaults still sum to 1 GiB a campaign, while Appendix K gives the most a campaign can hold.
- **D-261222-212. A party editor adds no image to a page they do not own.** Rejected: milestone 4b's option of the editor's own image budget on party pages. Why: a use joining two budgets breaks milestone 4b's rule that no use joins two budgets, and a departed editor's purge would then remove pictures from a page the party keeps. Milestone 5's correction already removes an image the page's budget cannot use.
- **D-261222-213, amended by D-261222-242. For an edit by anyone but a DM, the merge-loss guard reads every removal of a top-level block by a DM's edit as a secret action.** Rejected: milestone 5's guard for every writer, under which a party editor's `stale` after a **Make secret** and merge after a deletion would show that a block went into a secret. Why: mvp.md promises a reader no gap, marker or count of a secret, and a role-based rule is the same on a page with no secret, so no answer changes when one is added.
- **D-261222-214, amended by D-261222-243. Every revision a tab sees counts one document's own stores, `body_rev` among them now that it counts the body's alone.** Rejected: hiding the page's revisions from writers who do not read every document, which would leave their device copies without a base. Why: milestone 5's Appendix I says `rev`, `actionRev`, `storedSv` and `secret_rev` must not tell a Player writer when a secret action happened or a secret was stored, and per-document numbers keep one protocol for every writer.
- **D-261222-215. Presence shows the body's mode, a Player's cursor reaches every other editor of its document, a DM's cursor in a body never reaches a Player, and every editor of a note sees every other's cursor in it.** Rejected: DM cursors shown to party editors. Why: D-261222-122 keeps a DM's cursor from showing where a secret sits, a note holds no secret, and showing note writing as editing would tell co-readers that a note they cannot read is being written.
- **D-261222-216, amended by D-261222-245. A room loads each document for its first reader, a note at its first edit, and charges an account only for the documents it holds, and a subscription follows at most 20 notes.** Rejected: rooms that always load every document, and following every note of a page. Why: a Player's open must never read or be charged for a secret, and a busy page's notes would otherwise make a reader load hundreds of documents.
- **D-261222-217, amended by D-261222-246. Counting a page's bytes, placing its secrets and building their anchors again run through definer steps that refuse anyone but the page's writers and return numbers and positions alone.** Rejected: counting under the policies as milestone 3 did, which miscounts for a writer who reads part of a page, and stores run as a DM for party editors, which would put a DM's scope on a Player's edit. Why: milestone 5's store runs as the newest writer, who may now be a Player, and byte counts and anchors must be exact whoever runs it.
- **D-261222-218. On an owned Character page shared with the DMs, the DMs add secrets and DM-only values, which hold no image, and never change its body, title or fields. D&D Beyond stores the character's number alone, and Played by is the page's owner.** Rejected: letting DMs make a player's own text secret, a free address field, and a member field kind for Played by. Why: mvp.md section 6 lets a DM add secrets and DM-only fields that the player never sees, not change the player's writing, a number cannot carry a hostile address, and an owner is already the page's player. An image there would sit in the owner's budget, which a DM cannot add to, and its uses, which the DMs read, would tell them of the page's deletion (M6D-OPUS-15).
- **D-261222-219, amended by D-261222-238. When a departed member's seat ends, or their account is deleted, their only-me pages and notes and everything in their trash are deleted and everything else they wrote becomes the DMs', in the audience it had, with its images.** Rejected: deleting shared content with its author, and passing it at once when they leave. Why: mvp.md section 1 keeps campaign content they wrote "for the campaign's DMs to keep or delete" and deletes only-me notes and the Journal, and the 30-day seat already lets a returning player find their work.
- **D-261222-220. Pins are DMs' and only on DM pages, 20 a campaign, shown in the DMs' order to each member who reads them. Favorites are every member's own, Viewers' too, 100 counted over the pages they read, sorted by title, never in a preview.** Rejected: pins on players' pages, and favorites only for those who write. Why: mvp.md section 3 makes Pin the DMs' start page for players, a pin on a page its owner can make only me would let its cap tell the DMs it still exists, and a favorite writes nothing anyone else reads.
- **D-261222-221. A home is built per role from the projection. New for you lists, from `reveals`, the DMs' widenings to the viewer in the last 30 days that the viewer still reads, through a definer that returns keys and times alone.** Milestone 7 moves its start to the viewer's last session. Rejected: a stored read state per member, and listing other members' shares. Why: the assurance case builds every such view from the projection, `reveals` holds other readers' IDs that a player must never receive, and owned items keep no history (D-261222-208).
- **D-261222-222. A phone's bar comes for Players and Viewers now, and for DMs with milestone 7's session tabs.** Rejected: a DM's bar of guessed tabs now. Why: mvp.md section 19 gives the bar the tabs of sections 6 and 7, and the DMs' are section 7's.
- **D-261222-223. The interface size and the easy-read font are the account's, kept on the device too for the first paint and the signed-out screens.** Rejected: RaccoonVTT's per-device setting. Why: a person who needs larger or easier text needs it on every device and from the first screen of a new one, and a look holds no campaign content, so keeping it after sign-out costs nothing a shared device would expose but that preference.
- **D-261222-224. The easy-read font is Atkinson Hyperlegible Next, from its googlefonts repository under the SIL Open Font License 1.1.** Rejected: OpenDyslexic, and the 2020 Atkinson Hyperlegible. Why: Atkinson Hyperlegible Next keeps the original's letterforms made to be told apart for low vision, adds weights from 200 to 800 in one variable file and Latin Extended for over 150 languages, so Inter's subset and every weight the look uses carry over, while studies of readers with dyslexia found OpenDyslexic no faster or more accurate to read. The Braille Institute's own download asks for its own agreement, so the files come from the repository's OFL release.
- **D-261222-225. A note's document is the body's schema without images or secrets, at most 64 KiB, 2,000 nodes and 50 handles.** Rejected: the full body schema. Why: a secret inside a note would need a second audience inside an audience, images in notes need a budget rule of their own, and 64 KiB is a secret's bound, enough for a long note.
- **D-261222-226. Viewers write no notes. The Notes tab shows on every page to every DM and Player, and to a Viewer only where they read a note.** Rejected: a tab shown only when a note exists. Why: a Viewer writes nothing, as mvp.md section 1 says, and a tab whose presence followed hidden notes would tell its reader they exist, as the assurance case's labels around hidden content forbid.
- **D-261222-227. A note moved to the trash waits 30 days in its author's Trash, as a page does.** Rejected: deleting a note at once with a short undo. Why: ux-pass.md rule 8's forgiving trash applies to everything a person writes.
- **D-261222-228. The first widening of an owned page or a note from only me relabels its links to their targets' page row titles and nulls its detached labels, and refuses a link to a page deleted for good.** Rejected: widening with the labels as stored, and refusing for detached dead rows. Why: M4-SEC-17 requires the relabel since milestone 4c's rewrite skipped only-me pages, and OPUS-41 found that a detached row cannot be removed, while a null label makes its undo remove the mention.
- **D-261222-229. `PAGES_PER_PLAYER` rises to 300, and each member's 2 MiB of page text and 2 MiB of images stay.** Rejected: raising the bytes too. Why: m3-pages.md's OPUS-25 asked to revisit both once the Journal adds an entry a session, 100 sessions of entries and a player's stubs pass 100 pages, and 2 MiB holds hundreds of entries while the budgets still sum to 1 GiB a campaign. Notes hold no images, so `IMAGE_BYTES_PER_PLAYER`, which milestone 4b asked to revisit with them, needs no change.
- **D-261222-230. The interface size zooms every screen, the signed-out ones included, at 85%, 100%, 115% or 130% only, with no fitting.** Rejected: RaccoonVTT's unzoomed home and join pages and its larger fitted sizes. Why: Hoard has no map that stops a pinch, so every screen can honor the size, mvp.md names exactly these four, and 130% on a 320 px phone leaves a 246 px layout that the browser tests hold.
- **D-261222-231. A DM made a Player keeps the notes they wrote, a Player made a DM keeps their pages, and handing a campaign on changes no owner or author.** Rejected: passing a demoted DM's notes to the DMs. Why: a note is its author's (D-261222-204), and what a demoted DM wrote they already know, while their reading follows NR like anyone's.
- **D-261222-232. An owned page shows its owner as "By Bree" to its readers.** Rejected: an owned page with no byline. Why: a player's shared page is their writing, a reader needs to know whose view it gives, and its readers are those its owner chose.
- **D-261222-233. The column triggers run as invoker and pass at once for the table's owner, the app's role holds a B or NW actor to an allow-list of the body's columns with rising revisions and a bounded `updated_at`, routes test W by name, and a definer step locks a page for a writer with no update right on it** (review round 1: M6D-ASTRA-11, FABLE-1, M6D-OPUS-1, 5 and 11). Rejected: round 0's definer triggers, which read the session's actor inside every definer step and refused `hoard_forget_reader()`'s own updates, so leaving, removal, demotion and account deletion failed, a setting read as a bypass, which the app's role can set, a test of `current_user` against the app's role's name, which only the schema run knows, and a list of refused columns, which let a party editor set `secret_rev` or a future time. Why: the owner test is the one fact the app's role cannot change, and `pg_class` gives it with no setting.
- **D-261222-234. A note belongs to its campaign, and its links are rows of `note_links`, keyed by the note and its handle and gone with it** (M6D-ASTRA-07, 08, 09, M6-SOL-06, M6D-OPUS-3). Rejected: `page_links` rows with `source_note`, which a page's count summed into the DMs' or the party's budget, which shared a handle space with the page's secrets, and which the page's deletion took from a note that stays, and a note tied to its campaign only through its page, which a campaign's deletion left behind. Why: a note outlives its page (D-261222-205), so everything it holds must too, and nothing of an only-me note may move a count anyone else reads.
- **D-261222-235. A note's party editing stays as its author set it and takes effect only while the note and its page are the party's outside the trash, and triggers on `pages` move a page's notes' bytes as it leaves or rejoins the party and delete its notes with no author before it is deleted** (M6-SOL-01, 07, FABLE-4, M6D-OPUS-2, 18). Rejected: clearing the setting on other authors' notes, which the assurance case's "Only a note's author changes its audiences" forbids and which failed the page's deletion on the old check, and a step routes call, which the purge and a campaign's cascade never meet. Why: a `before delete` trigger is met by **Delete now**, the purge and every cascade alike, and a note the DMs alone read through its page has no reader once the page is gone.
- **D-261222-236. Each document has its own handle space: `page_links`' key gains the secret and the true value, and notes keep theirs in `note_links`** (M6D-OPUS-14). Rejected: renewing a handle in a hidden secret by a definer step, which must clear an unloaded secret's state and history and so sends the DMs' device copies to the conflict words, and renewing the arriving handle in the body, which shows a Player that the handle lives on in a part they cannot read. Why: two rows under one handle in two documents cost nothing. Milestone 4c's code, which keys a page's labels by handle alone, keys them by document from commit 1.
- **D-261222-237. Storage has no shared ceiling: every bound reads only what its asker reads whole or wrote and alone can change, the `text_bytes` and `dm_bytes` split survives every move, each member's party content has a row of 2 MiB beside the party's 32 MiB, and turning party editing on, or making a party page, is the one move that can be refused, also while the asker's own budget stands past its limit** (review round 1: M6D-ASTRA-12, 13, M6-SOL-02, 03, 04, 08, M6D-OPUS-23, 26, FABLE-25). Rejected: round 0's text, under which a narrowing could hold a party's worth of bytes again and again and a hand-over folded hidden secrets into a party page's count, and the planned campaign total, whose ceiling counted only-me bytes, so a DM filling known text up to it could measure them. Why: a member's party content is read by everyone, so its row's refusal tells nothing, and refusing the one move that adds to a budget past its limit stops the fill and narrow cycle at twice a budget.
- **D-261222-238. Passing to the DMs moves text and images to the DMs' budgets with no refusal, an image keeping its ID and row and leaving the unique key, a departed member's trash is deleted, and while the DMs' text or image budget stands past twice its limit the campaign takes no new member** (M6D-ASTRA-10, 19, M6D-OPUS-10, 28, FABLE-18). Rejected: leaving images in the departed member's budget, which the purge and the account's cascade deleted under the pages the DMs keep, merging duplicates by hash, which leaves an image node naming an ID that is gone, and refusing a departure, which would hold a member in a campaign they want to leave. Why: an image's ID is in bodies, states and addresses, and a gate on joining bounds what repeated departures can pass without refusing anyone who goes.
- **D-261222-239. The DMs' parts of an owned page that leaves the DMs' sight stay charged to the DMs' budget for 30 days from that moment, and are then deleted with the charge, whether the page still exists or not** (M6-SOL-05, M6D-OPUS-18). Rejected: taking them off the budget at once, which left hidden parts unbounded across owned pages, deleting them at once, which loses the DMs' work to a passing narrowing, and charging them until the page's deletion, which tells the DMs of the deletion. Why: the budget then moves only when the DMs see the page go or come back, and at a fixed time after, and the charge outlives the page as a row of its own.
- **D-261222-240. No page passes 512 KiB: on a page whose body a writer without S can write, the secrets together hold 256 KiB, 250 handles and 50 images beside the body's own bounds, and a writer without S meets the body's bounds alone** (M6D-ASTRA-01, FABLE-17, M6D-OPUS-8). Rejected: the whole document's bounds for every writer, whose refusal told a party editor how large the hidden secrets are, and a page that may stand past them after a Player's write, which by milestone 5's own figures fits neither the DM pages' share nor a workspace. Why: both askers of the secrets' bound, a DM writing a secret and a DM turning party editing on, read every part, and milestone 5's memory table stands.
- **D-261222-241. A DM's alias reaches owned pages and notes through a definer step and is never refused by a source anyone but a DM can write or that has an owner or author, which may stand past its bound by the longer names alone** (M6D-OPUS-12, 29). Rejected: milestone 4c's refusal of the whole alias for any source past a bound or a budget, under which a Player filling a party page could stop a DM hiding a name, and a refusal for a shared page in its owner's trash told the DM it still existed. Why: a label is at most 80 code points, so the growth is bounded, and Appendix F found the grown pages below milestone 5's densest.
- **D-261222-242. For every subscription without S, a relay of a DM's edit that adds or removes a top-level body block carries the same fields whatever made it, a removal clears that tab's undo for the body with one line and leaves a secret action's guard record, a Player's own removals clear nobody's undo, and a subscription gets a relay only when a document it holds changed** (review round 1: M6D-OPUS-6, 31, FABLE-8, 12, 26, M6D-ASTRA-02). Rejected: round 0's rule, which left `update.rev` marking a secret action to party editors and their undo able to put taken words back, and the planned rule for every removal, under which each Backspace by one Player cleared everyone's undo. Why: only a DM can make a secret, so a Player's removal can never be one, and every relay a Player could compare, a block typed, pasted, deleted, made secret or moved out of one, now reads alike.
- **D-261222-243. `body_rev` and `cut_rev` share one counter in the room, `body_rev` guards the body alone, a deleted secret's `deleted_rev` counts its own stores, **Keep my version** writes nothing into the page when any document of the copy passed its `actionRev`, and a subscription without S meets one answer for any document it does not hold** (M6D-ASTRA-02, FABLE-9, 14, 24, M6D-OPUS-21, 22). Rejected: `body_store_rev` beside `body_rev`, the same number once `body_rev` guards the body alone, a `cut_rev` raised only by a store, which a removal relayed unstored after a refused store never reached, and **Keep my version** per document, under which a DM's copy could write over a secret that gained a block from an action. Why: one counter orders removals and stores alike, and a copy's `rev`, taken only from `stored`, then compares exactly.
- **D-261222-244. Guard records are kept for each document apart, 128 KiB for the body, 128 KiB for the secrets together and 16 KiB for each note, in their documents' pools** (M6D-ASTRA-03, M6D-OPUS-6). Rejected: milestone 5's one pool a room, in which typing in a hidden secret or an only-me note could take a record a Player's pending edit needs and answer it `stale` in one twin only. Why: a document's records are read only for edits to that document, so one document's traffic then evicts only its own.
- **D-261222-245. A note's document loads into the room at its first edit, notes count in the owners' reserve whatever their page, and the DMs' parts of an owned page count in the DM pages' share** (FABLE-15, M6D-OPUS-13). Rejected: loading a note at its follow, under which 20 follows a page for every author could fill the 30 MiB owners' reserve with notes no one types in, and charging a room's other documents by its page's kind, which put only-me notes in the DM pages' share and the DMs' secrets in the owners' reserve. Why: a followed note sent from storage costs a place for a moment and no room, and Appendix F's table holds every account's floor and milestone 5's shares with these pools.
- **D-261222-246. Each document's own revision guards its stores, a secret action stays one atomic store as the DM who made it, and a body store run as anyone but a DM writes link rows and uses through a definer step that keeps every row its editor cannot read** (M6D-ASTRA-04, 05, 06, M6D-OPUS-7, 9, 11, 20, FABLE-16, 24). Rejected: round 0's split of every store by kind, which split a secret action's one transaction, a body store syncing rows under its editor's policies, which dropped the DMs' mentions of pages the editor cannot read and told the editor so, and anchors only a DM's store builds, which a Player's first open after an alias left unplaced. Why: milestone 5's D-261222-17 keeps a secret action atomic, and nothing a store writes may depend on what its editor can read.
- **D-261222-247. The server gives each tab its client ID, a keyed hash of the account, the history and a counter drawn for that open, takes a struct only under an ID it computes again for the sender's account, and answers a struct under another account's ID with the waiting `stale` until its own writer sends it** (FABLE-13, M6D-OPUS-30). Rejected: a client ID claimed in `open` or recorded in a copy, which a hostile client can claim for another writer, the first account that used an ID owning it, which needs a stored table and refused recovery after a restart, a counter the server counts up, which a restart could hand out twice and so give two tabs one ID, which Yjs merges into corrupt text, and a 32-bit ID with a stored MAC, kept only as the fallback had Yjs not carried 53 bits. Why: Appendix F's probe carried 53-bit IDs through every path milestone 5 uses, a keyed hash needs no storage, and a writer's own text after a restart can wait for them without letting anyone write in their name.
- **D-261222-248. A tab keeps or drops each document's copy and undo on its own, and every message that gives a tab a document in edit mode gives its whole metadata** (M6D-ASTRA-14, 15). Rejected: dropping a page's whole copy on `gone`, which lost an author's unsent note they may still read, and `update.notes.add` without `rev` or the stored state vector, which left a first-followed note no base for its device copy. Why: milestone 5's copy is per document already, and its first base must come from the server.

## Appendix A. Routes and messages

Bodies are checked by strict zod objects in `shared/notes.ts`, `shared/pages.ts`, `shared/home.ts` and `shared/accounts.ts`. IDs are lowercase version 4 UUIDs, every string is `storable()`, and a note's audience is `{kind, readers?}` with `kind` one of `author`, `dms`, `party` and `chosen`.

| Route | Body | Answer |
| --- | --- | --- |
| `POST .../pages/:pageId/audience` | milestone 4's, an owned page's `audience` any of the four, and `partyEdits?` | `200 {audience, partyEdits}`, or `400 invalid_body`, `403 read_only`, `404 not_found`, `409 audience_changed`, `readers_changed`, `link_refused` (with `handles`) or `page_space` (`cap: "party"`) |
| `GET .../pages/:pageId/notes?after=` | | `200 {notes: [{id, author, audience, partyEdits, canEdit, canChange, body, createdAt, updatedAt}], after}`, 50 at a time, oldest first, `after` a note ID whose place is read under NR |
| `POST .../pages/:pageId/notes` | `{audience?}`, the member's remembered one when absent | `201 {note}`, or `409 note_limit`, `429` (`notes:new`), `403 read_only` for a Viewer, `404 not_found` |
| `POST .../notes/:noteId/audience` | `{audience, partyEdits, from?}` | as the page's route, for NA |
| `POST .../notes/:noteId/trash`, `.../restore` | | `200 {note}` or `204`, `409 note_limit` on a restore past a cap |
| `DELETE .../notes/:noteId` | | `204`, from the trash only, else `409 not_in_trash` |
| `GET .../my-notes?after=` | | `200 {notes: [{id, page: {id, title, type} or null, audience, body, updatedAt}], after}`, newest first, `page` null for a page the asker cannot open |
| `PUT .../pins/:pageId`, `DELETE .../pins/:pageId` | | `204`, or `409 pin_limit`, `403 dm_only`, `404 not_found` |
| `POST .../pins/order` | `{pages: [id]}`, the whole order, at most 20 | `204`, or `409 pins_changed` when the set differs |
| `PUT .../favorites/:pageId`, `DELETE .../favorites/:pageId` | | `204`, or `409 favorite_limit`, `404 not_found` |
| `GET .../home` | | `200 {role, sections}`, each section the rows of section 5.11 with each page's ID, viewer's title, type, Status mark and cover |
| `GET /api/campaigns/:id` | | gains `sidebar: {pinned: [page], favorites: [page], partyPages: n}` |
| `POST /api/account/look` | `{scale: 85 or 100 or 115 or 130, easyFont: boolean}` | `200 {look}` |

**Socket messages.** Milestone 5's Appendix A, with these changes, and the protocol version one higher:

| `t` | From | Change |
| --- | --- | --- |
| `follow` | client | new: `page`, `notes` (at most 20 note IDs). Replaces the subscription's followed notes, counted as an `open` against its rates and budget. An ID the viewer cannot read is ignored as a missing one is |
| `edit` | client | `parts[].doc` may be `note:<id>`, and such an edit names one note and no `secrets`. A copy's edit carries `rev` per document and the counters of the opens whose changes it holds. From a subscription without S, a name of any document it does not hold answers `invalid` before any lookup |
| `opened` | server | each document carries its history ID, state, `mode` and client ID and, in edit mode, its `rev`, `actionRev` and stored state vector, and the page-wide `rev`, `actionRev` and `body_rev` go |
| `update` | server | gains `notes?`: `add`, each with the whole metadata `opened` gives a document, and `remove` (IDs). To a subscription without S it carries no `rev` and no field a secret action alone sets, and it goes only when a document that subscription holds changed |
| `stored` | server | each document carries its own `rev`, and the page-wide `rev` goes |
| `mode` | server | gains `doc?`, the one document whose mode changed, and for a document turned to edit its whole metadata |
| `presence` (5b) | server | a person's mode is their body's |

## Appendix B. Log lines

| Line | Level | Fields |
| --- | --- | --- |
| `note made` | info | `campaign`, `page`, `note`, `audience` (the kind) |
| `note audience changed` | info | `campaign`, `page`, `note`, `from`, `to` (kinds), `partyEdits` |
| `note trashed`, `note restored`, `note deleted` | info | `campaign`, `page`, `note` |
| `party editing changed` | info | `campaign`, `page`, `note?`, `on` |
| `content passed to the DMs` | info | `campaign`, `departure` or `deletion`, `pagesPassed`, `notesPassed`, `pagesDeleted`, `notesDeleted` |
| `pin changed` | info | `campaign`, `page`, `pinned` |
| `favorite limit reached` | info | `campaign`, `account` |

Milestone 5's lines name a note's document as `note` with its ID. No line carries a note's text, a title, a label, a display name, a reader's ID or the look.

## Appendix C. Screen states and words

| Where | State | Words |
| --- | --- | --- |
| The picker, an owner's | **Only me** | "Only me. Not even the DM sees this." |
| | **Me and the DM** | "You and the DMs." For a DM's note: **The DMs**, "Every DM of this campaign." |
| | **The party** | "Every player and viewer, and the DMs." with **The party can edit**: "Players can change its text. Only you choose who sees it." |
| | Chosen players | "The players you tick, and the DMs." and with none to tick, "No players yet." |
| | a note on a page the party does not read | "Only those who can open this page read it." under every choice |
| | A widening | "Corin sees it right away. You can hide it again, but anyone who read it will remember." |
| | A narrowing | "Hide it from Corin? Anyone who already read it may remember it." |
| | A refused widening | "A link here points to a page that was deleted. Remove that link, then share again." |
| The chips | an owner's or author's | **Only me**, **Me and the DM**, **The party sees this**, **Shared with Corin**, **The party can edit** |
| | a chosen reader's | **Shared with you** |
| The Notes tab | empty, for a writer | "No notes yet. Notes are yours: pick who reads each one." with **Add a note** |
| | a card | "By Bree", "By you", "By a former member", and the time |
| | trash | "Note moved to the trash." with **Undo** |
| | at a cap | "You have 100 notes on this page. Move some to the trash to add more." |
| The Journal | empty | "No journal entries yet. Write what happened, tied to the session it happened in." with **New entry** |
| | groups | "Session 12: The Sunken Temple", "Not tied to a session", "Your notes", "On a page you cannot open now" |
| Party notes | empty | "No party pages yet. Make one the whole party can write in, such as a list of leads." with **New party page** |
| | a party editor's properties | "Only Bree and the DMs change this page's name and fields." or "Only the DMs change ..." |
| A Character page | **Played by** | "Bree" |
| | a DM's secret or DM-only value on a player's page | "If its owner makes the page Only me or deletes it, this is deleted after 30 days." |
| | **D&D Beyond** | **Open in D&D Beyond**, and for a bad paste "Paste the address of a D&D Beyond character, such as https://www.dndbeyond.com/characters/123456." |
| Pin and Favorite | menus | **Pin**, **Unpin**, **Move up**, **Move down**, **Favorite**, **Remove from favorites** |
| | at a cap | "20 pages are pinned. Unpin one first." and "You have 100 favorites. Remove one first." |
| A DM's home | sections | **Pinned**, **Recent changes**, **Open quests**, and "Nothing changed yet." and "No open quests." |
| A Player's home | sections | **Your character** or **Make your character's page**, **New for you** ("Nothing new in the last 30 days."), **People you've met**, **Places you've been**, **Active quests**, **Pinned**, each empty one "Nothing here yet." |
| The phone's bar | tabs | **Home**, **Browse**, **Party notes**, **Journal**, at 246 px too |
| Look | settings | **Interface size**: **85%**, **100%**, **115%**, **130%**. **Easy-read font**, "Atkinson Hyperlegible Next: easier to tell apart, as in Il1 and O0." A failed save: "Not saved to your account." with **Try again** |
| Joining | past twice the DMs' limits | "This campaign can't take new members right now. Ask its DM." |
| Leave | the box | "Your 12 only-me pages and notes here are deleted 30 days after you leave, unless you rejoin. What you shared stays with the campaign's DMs." |
| **Delete now** | on a page | milestone 3's words and "Notes written on it stay with their authors." |

## Appendix D. Error codes

| Code | Status | When |
| --- | --- | --- |
| `note_limit` | 409 | A new or restored note past `NOTES_PER_MEMBER` (`cap: "member"`) or 100 on the page (`cap: "page"`), with `max` |
| `pin_limit` | 409 | A 21st pin |
| `pins_changed` | 409 | An order whose set is not the campaign's pins now |
| `favorite_limit` | 409 | A 101st favorite of pages the member reads |
| `not_in_trash` | 409 | **Delete now** of a note outside the trash |
| `page_space` | 409 | gains `cap: "party"`, and for turning party editing on the asker's own `cap` while their own budget stands past its limit |
| `page_too_big` | 400 | gains `part: "secrets"`, the secrets' 256 KiB on a page a writer without S can write |
| `campaign_storage` | 409 | A join or an invite's redemption while the DMs' text or image budget stands past twice its limit |
| `link_refused` | 409 | gains the first widening's dead links, with `handles` |

## Appendix E. The schema's security SQL

The policies keep milestone 4's `(select ...)` form, and every definer function and trigger keeps the template's settings, refuses a missing actor, campaign or argument first, refuses a table not its own, and acts only when its checks are true, never null.

```sql
-- Checks, each added by name once (pages_check is milestone 3's unnamed check).
alter table pages drop constraint if exists pages_check;
alter table pages add constraint pages_owner_check check (audience <> 'author' or owner_id is not null);
alter table pages add constraint pages_party_edits_check check (not party_edits or (audience = 'party' and trashed_at is null));
alter table pages add constraint pages_owner_reader_check check (owner_id is null or not (owner_id = any(readers)));
alter table page_notes add constraint page_notes_author_reader_check check (author_id is null or not (author_id = any(readers)));

-- R.
create policy pages_read on pages for select using (
  campaign_id = (select hoard_campaign_id())
  and ((owner_id = (select hoard_account_id()) and (select hoard_preview()) = '' and (select hoard_role(hoard_campaign_id())) is not null)
    or (audience <> 'author' and (select hoard_viewer_role()) = 'dm' and (owner_id is null or trashed_at is null))
    or (trashed_at is null
        and ((owner_id = (select hoard_viewer_id()) and (select hoard_preview()) <> '' and audience <> 'author')
          or (audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer'))
          or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(readers))))));

-- B beside W's pages_change: permissive policies add, so an update passes W or B, and the trigger below keeps B to the body.
create policy pages_party_body on pages for update
  using (campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
         and party_edits and audience = 'party' and trashed_at is null
         and (select hoard_role(hoard_campaign_id())) in ('dm', 'player'))
  with check (campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
              and party_edits and audience = 'party' and trashed_at is null
              and (select hoard_role(hoard_campaign_id())) in ('dm', 'player'));

-- Only W changes a page's properties. Run as invoker, so the schema's owner, which every definer step and every
-- foreign key's action runs as, passes at once, and the app's role passes as W or, through B, with the body alone.
create or replace function hoard_page_columns() returns trigger language plpgsql security invoker
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if current_user = (select pg_get_userbyid(c.relowner) from pg_class c where c.oid = tg_relid) then
    return new;
  end if;
  if tg_relid is distinct from 'public.pages'::regclass then
    raise exception 'hoard_page_columns() runs only as the trigger on pages' using errcode = 'insufficient_privilege';
  end if;
  if new.updated_at < old.updated_at or new.updated_at > clock_timestamp() then
    raise exception 'a page''s time is the server''s' using errcode = 'insufficient_privilege';
  end if;
  if new.body_rev < old.body_rev or new.cut_rev < old.cut_rev or new.secret_rev < old.secret_rev then
    raise exception 'a revision only rises' using errcode = 'insufficient_privilege';
  end if;
  if (old.owner_id is null and public.hoard_role(old.campaign_id) = 'dm') or old.owner_id = public.hoard_account_id() then
    return new;
  end if;
  -- B alone: every column but the body's stays, so a column added later is refused too.
  if (to_jsonb(new) - array['body', 'body_ydoc', 'ydoc_id', 'ydoc_structs', 'ydoc_build_structs', 'body_rev', 'cut_rev',
                               'updated_at'])
        is distinct from
        (to_jsonb(old) - array['body', 'body_ydoc', 'ydoc_id', 'ydoc_structs', 'ydoc_build_structs', 'body_rev', 'cut_rev',
                               'updated_at']) then
    raise exception 'only the page''s writers change this' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger pages_columns before update on pages for each row execute function hoard_page_columns();

-- S, over a page p read through the pages policies, in every policy of page_secrets, page_true_values,
-- secret_order_changes, secret_stamps, page_deleted_secrets, and page_links' and asset_uses' rows of a secret or value.
--   (select hoard_can_write()) and (select hoard_role(hoard_campaign_id())) = 'dm'
--   and (p.owner_id is null or (p.type = 'character' and p.audience <> 'author' and p.trashed_at is null))

-- NR.
create policy notes_read on page_notes for select using (
  campaign_id = (select hoard_campaign_id())
  and ((author_id = (select hoard_account_id()) and (select hoard_preview()) = '' and (select hoard_role(hoard_campaign_id())) is not null)
    or (trashed_at is null and audience <> 'author'
        and exists (select 1 from pages p where p.campaign_id = page_notes.campaign_id and p.id = page_notes.page_id)
        and ((select hoard_viewer_role()) = 'dm'
          or (audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer'))
          or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(readers))
          or (author_id = (select hoard_viewer_id()) and (select hoard_preview()) <> '')))
    or (author_id is null and (select hoard_viewer_role()) = 'dm'
        and exists (select 1 from pages p where p.campaign_id = page_notes.campaign_id and p.id = page_notes.page_id))));

-- A note's author makes it, on a page they read outside the trash, with no preview.
create policy notes_make on page_notes for insert with check (
  campaign_id = (select hoard_campaign_id()) and author_id = (select hoard_account_id()) and (select hoard_preview()) = ''
  and (select hoard_can_write()) and trashed_at is null
  and exists (select 1 from pages p where p.campaign_id = page_notes.campaign_id and p.id = page_notes.page_id and p.trashed_at is null));

-- NA for every granted column, and the party's NW for the body's columns alone (hoard_note_columns(), as hoard_page_columns()).
create policy notes_change on page_notes for update
  using (campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
         and (author_id = (select hoard_account_id()) or (author_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')))
  with check (campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
              and (author_id = (select hoard_account_id()) or (author_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')));
-- The party's NW: the note's setting, the note and its page the party's outside the trash, and the page read.
create policy notes_party_body on page_notes for update
  using (campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
         and party_edits and audience = 'party' and trashed_at is null
         and (select hoard_role(hoard_campaign_id())) in ('dm', 'player')
         and exists (select 1 from pages p where p.campaign_id = page_notes.campaign_id and p.id = page_notes.page_id
                       and p.audience = 'party' and p.trashed_at is null))
  with check (campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
              and party_edits and audience = 'party' and trashed_at is null
              and (select hoard_role(hoard_campaign_id())) in ('dm', 'player'));
create trigger page_notes_columns before update on page_notes for each row execute function hoard_note_columns();

-- A note's links read under its note and its page, so an author's Linked from shows nothing of a page hidden from them
-- or deleted, and under milestone 4's test of their target. They are written by the note's writers.
create policy note_links_read on note_links for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from page_notes n join pages p on p.campaign_id = n.campaign_id and p.id = n.page_id
               where n.id = note_links.note_id)
  and (target_page_id is null or exists (select 1 from pages t where t.campaign_id = note_links.campaign_id
                                                                 and t.id = note_links.target_page_id)));
-- note_links_write, for insert, update and delete: NW of its note, the clauses of notes_change or notes_party_body
-- read against that note's row and its page's.
-- hoard_note_columns() is hoard_page_columns() for page_notes: NA passes, a party editor changes body, ydoc, ydoc_id,
-- ydoc_structs, ydoc_build_structs, store_rev and updated_at alone, and for every actor store_rev only rises and
-- updated_at stays between its old value and the clock.
create policy notes_delete on page_notes for delete using (
  campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and trashed_at is not null
  and (author_id = (select hoard_account_id()) or (author_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')));

-- Pins, favorites and the picker's memory.
create policy pins_read on page_pins for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_pins.campaign_id and p.id = page_pins.page_id));
create policy pins_write on page_pins for all
  using (campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and (select hoard_role(hoard_campaign_id())) = 'dm'
         and exists (select 1 from pages p where p.campaign_id = page_pins.campaign_id and p.id = page_pins.page_id and p.owner_id is null))
  with check (campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and (select hoard_role(hoard_campaign_id())) = 'dm'
              and exists (select 1 from pages p where p.campaign_id = page_pins.campaign_id and p.id = page_pins.page_id and p.owner_id is null));
create policy favorites_read on page_favorites for select using (
  campaign_id = (select hoard_campaign_id()) and account_id = (select hoard_account_id()) and (select hoard_preview()) = ''
  and exists (select 1 from pages p where p.campaign_id = page_favorites.campaign_id and p.id = page_favorites.page_id));
create policy favorites_make on page_favorites for insert with check (
  campaign_id = (select hoard_campaign_id()) and account_id = (select hoard_account_id()) and (select hoard_preview()) = ''
  and exists (select 1 from pages p where p.campaign_id = page_favorites.campaign_id and p.id = page_favorites.page_id));
create policy favorites_delete on page_favorites for delete using (
  campaign_id = (select hoard_campaign_id()) and account_id = (select hoard_account_id()) and (select hoard_preview()) = '');
create policy note_choices_own on note_choices for all
  using (campaign_id = (select hoard_campaign_id()) and account_id = (select hoard_account_id()) and (select hoard_preview()) = '')
  with check (campaign_id = (select hoard_campaign_id()) and account_id = (select hoard_account_id()) and (select hoard_preview()) = '');

-- History reads only for a page its reader reads, so a Character page made only me again drops out of the DMs' view.
create policy reveals_read on reveals for select using (
  campaign_id = (select hoard_campaign_id()) and (select hoard_viewer_role()) = 'dm'
  and exists (select 1 from pages p where p.campaign_id = reveals.campaign_id and p.id = reveals.page_id));
```

**Definer functions.**

- `hoard_count_page(page uuid) returns table (own int, dms int)` refuses an actor who is neither W, B nor S of the page, read with no policy, then counts milestone 4c's and 5's parts with no policy, the page's own (its body, state, page-wide fields, and the link rows and uses with no secret or value, never a note's) apart from its DMs' (secrets and their states, true values, their link rows and uses, order changes, stamps and deleted secrets' rows), writes `text_bytes` and `dm_bytes`, and returns them. `hoard_count_note(note uuid) returns int` does the same for a note's body, state and link rows for an actor in its NW.
- `hoard_page_bytes_moved()` moves `text_bytes` into the party's row, and the owner's party row for an owned page, when `party_edits`, else into the owner's or the DMs' row, and `dm_bytes` into the DMs' row while the DMs read the page. When an owned page leaves the DMs' sight it writes a `dm_part_charges` row of its `dm_bytes` and its authorless notes' bytes, ending in 30 days, and leaves the DMs' row as it was, since nobody writes those parts while they are hidden. When the page comes back inside the 30 days it deletes the charge and the DMs' row stays, and at the page's deletion both stay until the charge ends, when the purge takes it off the DMs' row. It fires at an insert, a delete, and an update of `text_bytes`, `dm_bytes`, `party_edits`, `owner_id`, `audience` or `trashed_at`, and never refuses. Every `on conflict` on `page_bytes`, this trigger's first, names the new key. `hoard_note_bytes_moved()` moves a note's bytes into the party's row and its author's party row while its party editing is in force, else into its author's row or, once passed, the DMs'.
- `hoard_alias_sources(c uuid, target uuid, title text)`, run by the alias's write under the campaign's lock, rewrites the labels and sentences of every owned page and note that links to the target and is not only me, through the same planning as milestone 4c's rewrite, writes both counts, never refuses for a source with an owner or author or one the party edits, and returns only the count of sources rewritten.
- `hoard_lock_page(page uuid, note uuid) returns boolean` reads the page with no policy, refuses an asker who is not NW of the named note on it, or, with no note, not S of the page, and otherwise locks its row `for no key update` and returns true, so a note's store or a DMs' part's write serializes with the page's narrowing as a body writer's does.
- `hoard_page_notes_moved()`, after an update of a page's `audience` or `trashed_at`, moves the bytes of its notes whose party editing is in force before or after into the party's row or their authors' as they change, in ID order, and `hoard_page_notes_deleting()`, `before delete` on `pages`, does the same for the page going and deletes its notes with no author, so every path to a page's deletion meets it.
- `hoard_secret_anchors(page uuid) returns table (id uuid, anchor bytea, at int, place int)` and `hoard_place_secrets(page uuid, ids uuid[], ats int[], places int[]) returns int` refuse an actor who is not B of the page, and write only `at`, `place` and, when either moved, `updated_at`, as a DM's store does.
- `hoard_pass_to_dms(c uuid, account uuid) returns table (pages_passed int, notes_passed int, pages_deleted int, notes_deleted int)` runs only inside `hoard_purge_campaign()` and the account's deletion, deletes the account's `author` pages and notes and its notes on no page in the campaign, sets `owner_id` and `author_id` to null on the rest, keeps each page's `text_bytes` and `dm_bytes` apart, and sets `passed_at` on the images the passed pages use, moving their `image_bytes` to the DMs' row in the same step. `hoard_join_campaign()` and the invite's redemption refuse a new member while the DMs' `page_bytes` or `image_bytes` row stands past twice its limit, read inside the definer with no policy, and the purge deletes each `dm_part_charges` row whose 30 days ended, with the DMs' parts of its page if it still exists, 1,000 a call.
- `hoard_new_for_you(since timestamptz) returns table (page_id uuid, item text, secret_id uuid, value_id uuid, field_key text, at timestamptz)` reads the viewer's role and ID once, then each item's newest change since `since` whose audience widened to admit that viewer, the party for a Player or Viewer, or a chosen list naming a Player, and returns no reader, audience or actor.

The app's role gains `select, insert, update (audience, readers, party_edits, body, ydoc, ydoc_id, ydoc_structs, ydoc_build_structs, store_rev, updated_at, trashed_at), delete` on `page_notes`, `update (party_edits, cut_rev)` on `pages`, `update (store_rev)` on `page_secrets`, `select, insert, update, delete` on `note_links`, `select, insert, update (place), delete` on `page_pins`, `select, insert, delete` on `page_favorites`, `select, insert, update` on `note_choices`, `update (ui_scale, easy_font)` on `users`, and `execute` on the definer functions above but `hoard_pass_to_dms()`, and loses `update (text_bytes)` on `pages`.

## Appendix F. Measured numbers

Probed on 2026-12-23 against `db/schema.sql` at `1dec2e22` in the dev container's Postgres 17, as the app's role under the policies, with a `probe_notes` table holding section 2's note read policy and a `probe_new_for_you()` holding `hoard_new_for_you()`'s body. The campaign: one DM, six Players and a Viewer, 5,000 DM pages (3,000 the party's, 1,000 only you, 1,000 shared with two Players), 600 owned pages, all only me, 20,000 notes on party pages by the DM and the six Players (6,858 only me, 5,142 the DMs', 6,000 the party's, 2,000 shared with one Player, at most 7 on a page), and 50,000 history rows over 180 days, 8,333 of them in the last 30. Times are the median of six warm runs of `explain (analyze, buffers)`, taken on the shared 24 GB machine with a load average near 50 from other lanes, so they are upper bounds, and the buffer counts are exact.

| Query | DM | Player | Viewer | DM previewing a Player |
| --- | --- | --- | --- | --- |
| The ten pages changed last, by milestone 4c's viewer time | 12.2 ms, 290 buffers | 10.9 ms, 310 | | |
| The same, with each page's time also taking its newest readable note | 53.1 ms, 69,722 buffers | 55.5 ms, 67,946 | | |
| The Notes tab of the busiest page | 0.94 ms | 1.15 ms | 0.95 ms | |
| The ten newest notes the viewer reads | 3.8 ms | 4.9 ms | 2.6 ms | 4.3 ms |
| **New for you**: the 20 newest widenings to the viewer in 30 days, kept to pages they read | | 10.1 ms | 9.9 ms | 10.8 ms |

- So a note keeps its own time (D-261222-206): the DM's **Recent changes** of ten pages and ten notes reads in about 16 ms, while folding notes into every page's time would multiply the buffers of every list sorted by change by 240.
- `hoard_new_for_you()` must read the viewer's role and ID once, in a materialized first step: the first probe, which called the viewer functions for each history row, took 0.7 to 11 seconds over the same 8,333 rows, under a heavier load. Its scan is a range of milestone 4's `reveals_campaign` index, 400 buffers, and the build keeps that shape.
- The first runs, at a load average near 70 and before the database's virtual machine was given more memory, measured every query 10 to 30 times slower. The build measures again on the CI machine.

**Round 1's live probes, 2026-12-22**, with yjs 13.6.33, y-prosemirror 1.3.7 and prosemirror-model 1.25.13, the versions milestone 5 builds on, and Hoard's own editor schema and `checkBody()`:

- **53-bit client IDs:** 78 of 78 checks passed for IDs of 2^53 - 1, 2^53 - 2, a random 53-bit value and 2^32 + 5 beside a 32-bit control: builds from JSON, typing, marks, deleting and adding blocks through `updateYFragment`, two rounds of undo and redo, version 1 and 2 updates both ways with a 32-bit document, state vectors, `mergeUpdates`, `diffUpdate`, `encodeStateVectorFromUpdate`, `parseUpdateMeta`, relative positions through bytes and JSON and y-prosemirror's absolute positions, and snapshots, every ID read back exact. Past 2^53 the number itself fails, not Yjs, so an ID is at most 2^53 - 1. A document given an ID whose structs it then received had its ID replaced at random by Yjs, with only a console warning, and two documents that typed under one ID merged into corrupt text, so each open draws a new counter and the server checks the ID is absent from the state (D-261222-247).
- **The alias's longer names:** a mention is 89 to 90 bytes of JSON and 3 structs, and a label grown to 80 four-byte characters adds 319 bytes a mention. A 256 KiB body of 2,912 mentions grew 4.54 times, to 1,191,067 bytes, with its structs unchanged at 8,737 and a fresh state of 1,199,650 bytes, under milestone 5's compaction bound of 4 times its JSON, so it does not compact on its build. A 64 KiB note of 727 mentions grew to 297,402 bytes. A relabel in a loaded room adds one struct a mention, inside milestone 5's struct bound. By milestone 5's formula the densest shape costs about 115 bytes of estimate a byte of JSON and a grown mention about 83, so growth never makes the densest page.

**Milestone 5's memory table with notes, 20 follows and section 7's bounds.** By milestone 5's formula, structs at twice their build count plus 128 a document times 704 bytes, plus twice each state at 4 times its JSON plus 16 KiB, plus each document's records, which reproduces its 29.0 MiB and 69.5 MiB:

| What it must hold | Pool | Estimated heap |
| --- | --- | --- |
| A floor's room, milestone 5's: 80 ordinary paragraphs and the body's 128 KiB of records | the account's floor | 512 KiB |
| A floor's room with a note: 70 ordinary paragraphs and a note of four, 477 KiB by their states with the body's 128 KiB and the note's 16 KiB of records, 440 KiB at a first build | the account's floor | 477 KiB |
| The densest valid owner page at its bound, milestone 5's | owners' reserve | 29.0 MiB |
| A 256 KiB body of mentions grown 4.54 times by an alias | owners' reserve, or the DM pages' share on a DM page | 21.1 MiB |
| The densest page a writer without S can write: a 256 KiB body and 256 KiB of secrets in 100, with 128 KiB of records each | DM pages' share for a party page. On a Player's Character page the body's 29.0 MiB in the owners' reserve and the secrets' 40.6 MiB in the DM pages' share | 69.6 MiB |
| The same page with its body grown by an alias | the same | 60.4 MiB |
| The densest valid DM page, milestone 5's, with the secrets' 128 KiB of records beside the body's | DM pages' share | 69.6 MiB |
| A note at its bound, 64 KiB of the densest shape, 4,978 structs built, with 16 KiB of records | owners' reserve | 7.3 MiB |
| 20 followed notes no one types in | none, their states sent through a place, at most 20 times 272 KiB, one at a time | 0 |
| 20 notes an account types in at once: ordinary ones of four paragraphs, or the densest at their bound | owners' reserve above the account's floor | 0.7 MiB, or 146 MiB, past the reserve |

So milestone 5's shares stand unchanged: the DM pages' 72 MiB holds the densest page any writer can make, 69.6 MiB, and the owners' 30 MiB holds the densest owner page or four of the densest notes at their bound, while about 900 ordinary notes typed at once fit. A note's edit past the reserve answers `busy` and turns that note to read mode, as milestone 5's writer past a share does, and floors are reserved up front, so every account keeps its own. The largest workspace stays milestone 5's 98.3 MiB, since no page passes 512 KiB.

## Appendix G. Departures from RaccoonVTT

| RaccoonVTT | Hoard | Why |
| --- | --- | --- |
| The interface size is the device's, in `rvtt.uiScale` | the account's, with the device keeping the last look for its first paint | D-261222-223 |
| Six sizes, those past 130% fitted to the window | the four mvp.md names, always shown as chosen | D-261222-230 |
| Only the room's chrome and dialogs zoom, and Home and Join take a pinch | every screen zooms, since no Hoard screen stops a pinch | D-261222-230 |
| No easy-read font | Atkinson Hyperlegible Next as a choice of the account | D-261222-224 |

## Appendix H. The assurance case's requirements

| Requirement | Where this note builds it |
| --- | --- |
| What you can expect 1: each person sees only what their audience allows, notes included, and nothing that points at it | Sections 2 and 5.6, and section 12's Only me, Projection and Twins rows |
| What you can expect 2: an only-me note is for its author alone, no DM, member or admin view | R and NR (section 2), no history for owned items (D-261222-208), previews (5.6), departures (5.9), and the admin page's hook (Appendix I) |
| What you can expect 3: every read and change checked against membership, role and audience, and a removed member losing access at once | Section 2's predicates and column triggers, and milestone 5's holds grown in section 5.7 |
| What you can expect 6 and Uploads and quotas: every collection bounded | Section 7: notes, pins, favorites, owned pages, the three budgets and each member's party row, and the most a campaign holds in Appendix K |
| What you can expect 10 and Personal data: deleting an account deletes its only-me notes and Journal at once | Section 5.9 and `hoard_pass_to_dms()`. Export is milestone 10's (Appendix I) |
| What you cannot expect: the DMs read all but only-me notes and journals, and a member who leaves loses only-me pages 30 days later | Sections 5.1 and 5.9. The claim gains that shared content passes to the DMs |
| Threat model: a Player writes notes, edits party pages and picks their notes' audiences | Sections 2, 5.2 and 5.4 |
| Authorization: a player who edits a party page never changes its audience, secrets or DM-only fields | B, S and `hoard_page_columns()` (section 2), and the Access row |
| Authorization: every audience change goes through one module, with its history | Section 5.2. The claim gains that owned items keep no history (D-261222-208) |
| Authorization: reader lists hold only current Players and follow the members | `hoard_forget_reader()` over notes and `note_choices` (section 2) |
| Authorization: an image's use stays in its page's budget | Party editors add no images (D-261222-212) |
| Projection: Preview as without the Player's only-me notes and journal | Section 5.6 and the Preview as row |
| Projection: views built from other content, both homes and New for you | Sections 5.6 and 5.11 |
| Projection: groupings, a pinned list or sidebar section never stands in for an audience | Section 5.10 |
| Projection: labels around hidden content | The Notes tab's rule (5.3, D-261222-226) |
| Projection: things that point at a page | Pins and favorites under R (5.10) |
| Projection: timestamps | Notes keep their own time (D-261222-206) |
| Projection: who else reads a page | The audience shapes of section 5.6 |
| Projection: errors, limits and timing | Section 7's budgets and caps, and section 5.13 |
| Projection: presence per document | Section 5.7 |
| Edits, copies and audiences: only a note's author changes its audiences | NA (section 2) and section 5.2 |
| Edits, copies and audiences: copies start narrow, with no notes | Section 5.3 |
| Live co-editing: each page body, secret and note its own document | Sections 1, 5.3 and 5.7 |
| The owner's access: the admin page never shows only-me notes or journals | v1's hook (Appendix I) |
| Logs: never note text | Section 9 |

## Appendix I. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Sessions (milestone 7) | A Journal entry names a Session page in its `session` field, so a session lists its entries from `page_links` rows with `source_part = 'session'`, each under its entry's audience. The DM's home gains the next session and **Start session** above **Pinned**, a player's home the last recap and **What you missed**, and **New for you** starts at the viewer's last session, which `hoard_new_for_you(since)` takes. The DMs' phone bar takes their session tabs. `reveals` gains its session as milestone 4 planned |
| Maps (milestone 7b) | A player's own pin takes a note's four audiences and its owner's budget, and a pin reaches a viewer only when they read its page, as pins and favorites do here |
| Search (milestone 8) | Indexes owned pages under R and notes as items of their own under NR, with each note's page, so an only-me note matches for its author alone, Journal entries as pages, and `my-notes` for the asker's own notes |
| Export (milestone 10) | A member's export is their projection plus every page and note they own, only-me ones and notes on pages they cannot open included. A DM's export holds no only-me page or note. An import makes notes and owned pages its placeholders' |
| v1 | **Ask the DM** as a note-like thread whose audience is one player and the DMs. Character goals and hooks as the player's notes and the DMs' secrets on the Character page. **Save to my Journal** copies a revealed handout into a new Journal entry that starts as only me. Version history of owned and party pages for their writers. In-app notifications from **New for you**'s widenings. The D&D Beyond import from the stored number through the egress proxy. The admin page, which never shows an only-me page or note. Images in notes |

**Assumes from other milestones.**

- Milestone 5 is built as its note says, 5a and 5b, so this note's per-document modes, revisions and the guard's rule change its protocol and checks rather than designing them.
- Milestone 7 keeps each session a page of type Session, with its lane, states and plan beside it, so a pages field can name one and its Number orders the Journal. If milestone 7 gives sessions a table of their own, its first commit moves the `session` field's target and the Journal's grouping to it.
- Milestone 7 gives **New for you** its start, the viewer's last session, and the homes their session cards.
- Milestone 8 indexes notes and owned pages under NR and R, so search never matches an only-me note or page for anyone but its author.

## Appendix J. Same answers

| Pair | Answers alike |
| --- | --- |
| A note that is missing, of another campaign, or one the asker cannot read, at any note route | one `404 not_found`, same body and headers |
| A `follow` naming such a note | ignored, no message either way |
| A page with only-me notes of others, and one with none | the same Notes tab, count and answers to every DM and Player but their authors |
| A Player's write to a party page while a DM's secret sits in it, and with none | the same answers, budgets and guard results (section 5.7) |
| A budget filled by a member's only-me pages, and one empty | the same answers to every other member |
| A DM page pinned and hidden from a Player, and none | the same pinned list for that Player, with no place numbers |
| A favorite of a page hidden from its member, and none | the same favorites, and the same cap |
| A Character page made only me, and one deleted for good | the same history, **Who knows what**, lists, counts and budget for the DMs, then and 30 days on |
| A DM's alias where an owned page, a note or a party page the DM cannot read would pass its bound, and where none would | the same answer, the alias stored |
| A chosen reader of a note with one other reader, and with five | the same **Shared with you** |

## Appendix K. Storage at its worst

At the defaults the budgets sum to 1 GiB, as milestone 4b's D-261208-106 set: the DMs' 224 MiB, the party's 32 MiB and 2 MiB of text for each of the 100 seats that `MEMBERS_PER_CAMPAIGN`'s 50 members and their held seats allow, the DMs' 336 MiB and 2 MiB of images a seat, and 32 MiB of history, 1,024 MiB. A member's party row of 2 MiB counts inside the party's 32 MiB, so it adds nothing. Honest use stays inside that sum. Moves are never refused (D-261222-237) and passing never is (D-261222-238), so a campaign can hold more, and these are the most it can hold:

| Part | How it is bounded | At the defaults |
| --- | --- | --- |
| A seat's text | its own budget's 2 MiB grown to its limit, and at most its party row's 2 MiB narrowed back into it, after which it can turn no party editing on | 4 MiB, 400 MiB for 100 seats |
| The DMs' own text | 224 MiB grown to its limit, and the party's 32 MiB narrowed back, after which the DMs turn no party editing on | 256 MiB |
| The DMs' text with what passed to them | a join only while the DMs' text is at most twice 224 MiB, so after the last join the seats then held pass only what they hold, already counted above | 448 MiB, with 32 MiB of party pages beside it |
| Text in all | 448 MiB, the party's 32 MiB and 400 MiB in the seats | 880 MiB |
| Images | the DMs' at most twice 336 MiB at the last join, and 2 MiB a seat | 872 MiB |
| History | milestone 4's 32 MiB of `reveals` and its trim, the DMs' alone | 32 MiB |
| A campaign | | 1,784 MiB, about 1.74 GiB |

The 30-day charges hold bytes already counted in the DMs' text and add none, the passed images keep their bytes, and nothing in the table can be repeated: a seat's 4 MiB move to the DMs only once its holder leaves, and a new holder joins only while the DMs stand under twice their limits. The tests fill and narrow party pages over and over, share, leave and rejoin with new images, and hide and fill a Character page's secrets again, and find every budget and the campaign within these numbers.
