# Milestone 3: pages

Status: design, 2026-12-02, in review, with round 6's fixes in. TipTap on the server and the policies at 5,000 pages were probed on 2026-12-02 ([Appendix A](#appendix-a-measured-numbers)). It builds on milestone 2 (`main` at `c0b007a6`, with the raccoon-core v0.3.0 sync on top). Round 6 of its review is in: the owner decisions it relies on, D-261202-1 to D-261202-30, are in section 15, where D-261202-25 amends D-261202-2 and D-261202-15 and replaces D-261202-20, D-261202-26 amends D-261202-8, D-261202-27 amends D-261202-6, D-261202-29 replaces D-261202-28, and D-261202-30 amends D-261202-2 and D-261202-25, letting a DM end the 30 days early.

[build-plan.md](build-plan.md) gives the milestone as "Page types and fields, the editor for one person at a time, `@` and `[[` links with stub pages, Linked from, the sidebar index, autosave and the trash". The features come from [mvp.md section 3](mvp.md#3-pages-types-and-fields) and [section 4](mvp.md#4-editor-and-linking), with the parts of sections 5, 6, 13, 18 and 19 that pages touch. The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 1, 2, 3, 6, 8, 9 and 10, its sections Authorization on every row, The projection and its side channels, Rich text and links, Uploads and quotas (the bounds), Personal data and Logs, and [development.md](../development.md)'s property tests for the editor schema, for permissions and for the visibility projection. Every new table follows [m2-campaigns.md section 2](m2-campaigns.md#2-row-level-security)'s template for later tables and its Appendix G row for this milestone, user text bound for `jsonb` follows D-261201-99, and milestone 2's locks, limits and same-answer rules carry over unless this note says otherwise. RaccoonVTT at `282963d130ec` is the model for drafts and saves (its journal) and for text cleaning, and [Appendix E](#appendix-e-departures-from-raccoonvtt) lists every place this design departs from it.

## Scope

- **In:** pages of the eleven types, each with its starting fields and **Other names**, the Status marks, the page with its title, body and properties panel, **New page**, **Change type**, the sidebar index with counts and a list for each type, the rich text editor for one person at a time with autosave and its statuses, copies kept on the device while offline, undo and redo, paste from a word processor or as Markdown, outside links, `@` and `[[` mentions, page links on typed text, stub pages made from the menu, name matching, **Linked from** with the sentence around each link, hover previews, the trash with **Restore**, **Delete now** and the purge after 30 days, Day one's step 2, separate caps and byte budgets for DM pages and for each member's only-me pages, the 30-day clock on a departed member's only-me pages and the seat they keep meanwhile, which a DM can free at once, and who reads and writes which page before audiences exist.
- **Out**, each with its hook in [Appendix H](#appendix-h-hooks-for-later-milestones): every audience beyond the two of section 5.1, secrets, alias names, DM-only field values, **Preview as** and **Duplicate** (milestone 4, D-261202-10), images with their uploads and fetches by address (milestone 4b, D-261202-26), co-editing, presence and Yjs (milestone 5), notes, the Journal, party pages, **Pin**, **Favorite**, the homes and the Notes tab (milestone 6), the session lane and the session tabs (milestone 7), **Mentioned without a link**, search and the jump box (milestone 8, D-261202-9), the Stat block tab (milestone 9), export and Markdown import (milestone 10), and templates, custom fields and types, relationships, links to headings and version history (v1).
- **Fixed by J** (mvp.md sections 3, 4, 18 and 19, ux-pass.md and the assurance case): everything in a campaign is a page with one of eleven types, Person, Place, Faction, Item, Quest, Session, Lore, Creature, Character, Handout and Map, and a type adds fields and a place in the index, never a new kind of screen. Fields hold text, a number, a choice, a real date or links to pages, each type starts with a few, and an empty field shows only to people who can edit the page. A Status of Dead, Missing or Destroyed marks the page's name in links and lists. Tabs sit under the title, and the properties panel holds the fields, the audience and **Linked from**, after the text on a phone. The sidebar index lists the types, each with its colored mark beside its name and a count of the pages the reader can see. **Delete** moves a page to the trash for 30 days, **Restore** brings it back with its links, which read as plain text meanwhile, and a DM deletes any page while a player deletes their own. The editor has headings, bold, italic, lists, checklists, quotes, tables, dividers and links, a `/` menu of blocks, a formatting bar above a phone's keyboard, the last row's hint, autosave with **Saved**, **Saving…** and **Offline, saved on this device**, and undo and redo of your own edits with Ctrl+Z and Ctrl+Shift+Z. `@` or `[[` and a few letters lists the matching pages the writer can read, each with its type, and a name with no page offers **Create Person "Mira"** with a type to pick, a DM's stub starting as only you and a player's as only me, as the create row says. Names match whatever their case, accents, apostrophes and spacing, Other names match too, a link shows the page's current title while text typed for a link stays as typed, and a link to a page the reader cannot see is plain text with nothing to click. A laptop previews a link's page on hover and a phone opens it on a tap. **Linked from** lists every page that links here with the sentence around each link. Outside links open only `https:` and `mailto:` addresses. Pasting from a word processor or as Markdown keeps headings, lists, tables and links. Rich text is stored as ProseMirror documents, never HTML, and checked on the server against a closed schema, TipTap runs with `injectCSS: false`, and logs never hold page text.

## 1. Data model

These go into `db/schema.sql` after milestone 2's tables, with the policies, grants and functions of section 2 ([Appendix D](#appendix-d-the-schemas-security-sql)). Every table is new and no release has shipped, so the database format stays 1.

```sql
create table if not exists pages (
  id uuid primary key,
  campaign_id uuid not null references campaigns on delete cascade,
  type text not null check (type in ('person', 'character', 'creature', 'place', 'faction', 'item',
                                     'quest', 'session', 'lore', 'handout', 'map')),
  title text not null,                    -- pageTitle()'s form: 1 to 80 code points with a visible character
  title_keys text[] not null check (cardinality(title_keys) <= 16),  -- matchKey() of the title from each word start
  audience text not null check (audience in ('dms', 'author')),       -- milestone 4 widens the list (section 5.1)
  owner_id uuid references users on delete cascade,   -- an only-me page's author: deleting the account deletes it
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),       -- the newest change to its title, type, fields or body
  body jsonb not null,                    -- the checked ProseMirror document (section 5.4), at most 256 KiB
  body_rev int not null default 0,        -- raised by one with every save of the body
  body_save uuid,                         -- the save that set body_rev, so a retry whose answer was lost reads as done
  text_bytes int not null default 0,      -- the bytes it counts against its audience's budget (section 7)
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
  sentence text not null,                 -- the sentence around the link for Linked from, at most 300 code points
  sentence_at int not null,               -- where the link's own words start in it, in UTF-16 units
  sentence_len int not null,
  detached_at timestamptz,                -- set when a save drops the handle, cleared when a save brings it back
  primary key (source_page_id, id),
  foreign key (campaign_id, source_page_id) references pages (campaign_id, id) on delete cascade,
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

-- The bytes each audience's pages count in a campaign (D-261202-29), moved only by the trigger on pages.
create table if not exists page_bytes (
  campaign_id uuid not null references campaigns on delete cascade,
  owner_id uuid references users on delete cascade,  -- null for the DMs' pages, else the only-me pages' owner
  bytes bigint not null default 0,
  unique nulls not distinct (campaign_id, owner_id)
);
```

**Titles and names.** `pageTitle()` in `shared/pages.ts` takes `campaignName()`'s rule: trimmed and NFC, 1 to 80 code points (core's `MAX_NAME`), well formed, no control or format character and at least one visible character, with `pageTitleProblem()` naming which rule failed for the page's words (D-261202-21). Other names take the same rule, at most 10 of them. A title or name pasted into its field first passes RaccoonVTT's `cleanTitle()`, so a pasted line break becomes a space and text direction marks go.

**Bodies.** A body is TipTap's ProseMirror JSON, `{"type": "doc", "content": [...]}`, over the closed schema of [Appendix C](#appendix-c-the-editors-schema): paragraphs, three heading levels, bulleted, numbered and check lists, quotes, dividers, line breaks, tables, and page mentions, with the marks bold, italic, outside links and page links. It never holds HTML, a page's ID or an image (D-261202-3, D-261202-26). Milestone 5 adds the Yjs state beside `body` and keeps `body` as the snapshot that previews, **Linked from**, search and export read, so no stored page is rewritten.

**Fields.** A field is a row of `page_fields`, present only when it has a value (D-261202-5). Its kind decides its value's shape: text (1 to 200 code points on one line), a whole number within the field's bounds, a choice (the value's key, such as `"dead"`), a date (`YYYY-MM-DD`, a real date from 0001-01-01 to 9999-12-31), pages (1 to the field's most of `{link, text}`, a handle into `page_links` and the title as written), and names (Other names). [Appendix B](#appendix-b-page-types-and-fields) gives each type's fields, and `shared/pageTypes.ts` holds them for the client and the server. Every string in a value, keys included, passes core's `storable()` before the write, and a data error (SQLSTATE class 22) is never retried (D-261201-99).

**Links.** A mention or page link in a body, and a page in a pages field, holds a random handle, the `id` of a `page_links` row of that source page that names its target, so a page's ID never sits in text that every reader of the source receives (D-261202-4). A handle is unique within its source only and resolves by its source, so no save's answer depends on another page's handles (M3-ASTRA-04). The row also keeps the sentence around the link for **Linked from**. A row whose handle a save dropped stays detached for 30 days, so an undo brings the link back (section 5.7). A handle with no row of its source is a dead link and reads as its stored text, and so is one whose row lost its target: deleting a page for good sets `target_page_id` to null in every link to it and deletes no other page's row, so a page's links and counted bytes change only by its own writes (D-261202-29).

**Keys for matching.** `matchKey()` in `shared/pages.ts` upper-cases then lower-cases a name, so `ß` reads as `ss`, decomposes it (NFKD), drops marks and keeps only letters and digits, so "Ser Aldríc", "ser aldric" and "SER  ALDRIC" all give `seraldric` and "Mira’s Rest" gives `mirasrest` ([Appendix A](#appendix-a-measured-numbers)). A name's keys are the key of the whole name and of each later word start, words being runs of letters, digits and apostrophes, at most 16 keys: "Ser Aldríc of Vel" keeps `seraldricofvel`, `aldricofvel`, `ofvel` and `vel`. Titles keep theirs in `title_keys` and Other names in their field row's `match_keys`, so milestone 4 can give a DM-only name's keys that row's audience (D-261202-12).

## 2. Row-level security

**Two audiences until milestone 4 (D-261202-1).** A page's `audience` is fixed when it is made, from its maker's role: a DM's page is `dms`, read and changed by every DM of the campaign, which the page shows as **Only you**, and a Player's page is `author`, read and changed by its `owner_id` alone, never a DM, which it shows as **Only me**. A Viewer makes nothing and reads only the `author` pages it made as a Player before its role narrowed. No route changes a page's audience in this milestone, so no page is ever stored readable by a role that milestone 4's rules would refuse. Milestone 4 adds the party and chosen players as new values and rows, and its migration reads `dms` as DM only and `author` as only me.

**Policies.** Each table has row-level security on and the template's `campaign_id = (select hoard_campaign_id())`, every function in the `(select ...)` form (Appendix D). The pages policies use two predicates, written apart from commit 1 although in this milestone they admit the same members: R, who reads (`dms` for a DM, `author` for its owner while a member), and W, who writes (`dms` for a DM, `author` for its owner, and `hoard_can_write()` either way). Milestone 4 widens R alone, so sharing a page with the party never lets the party write it (SEC-03).

| Table | Read | Insert | Update | Delete |
| --- | --- | --- | --- | --- |
| `pages` | R | a writer, `created_by` the actor, `dms` from a DM, `author` from a Player with `owner_id` the actor | W: `type`, `title`, `title_keys`, `body`, `body_rev`, `body_save`, `text_bytes`, `updated_at`, `trashed_at`, `trashed_by` | W |
| `page_fields` | its page's R | its page's W | its page's W: `value`, `match_keys`, `updated_at` | its page's W |
| `page_links` | its source page's R | its source page's W | its source page's W: `sentence`, `sentence_at`, `sentence_len`, `detached_at` | its source page's W |
| `page_owner_departures` | the actor's own rows | none: a trigger on `campaign_members` writes it | none | none |
| `page_bytes` | the DMs' row for a DM, an owner's own row while a member | none: a trigger on `pages` writes it | none | none |

`hoard_can_write()` is `security definer` with the template's settings: the actor is a DM or Player of the scope's campaign and the campaign is not archived. The child tables read their page through `exists (select 1 from pages ...)`, which runs under the pages policies too. Column privileges keep `campaign_id`, `audience`, `owner_id` and `created_by` fixed after the insert, and a link's source and target fixed for its life, except that deleting the target sets it to null. Two definer triggers write the tables the app's role cannot: `hoard_record_departure()`, after a member row is deleted, takes the campaign's lock and records or renews that account's departure under a new ID (section 5.11), and `hoard_page_bytes_moved()`, after a page's insert, delete or change of `text_bytes`, moves the difference into its audience's `page_bytes` row (section 7). `hoard_free_seat(departure)` frees a held seat in the scope's campaign, for a DM or for the account itself, leaving that account's `author` pages there to the next purge, and `hoard_held_seats()` lists the held seats to a DM alone (section 5.11, D-261202-30), and milestone 2's `hoard_join_campaign()`, made again in Appendix D, gains the two seat bounds of section 5.11 and ends the joining account's own departure. The hourly cleanup's `hoard_purge_due()` and `hoard_purge_campaign()` run with no scope (section 5.10). Every definer function that acts for an actor refuses a missing actor, campaign or argument before anything else, the purge's refuse a missing campaign, and each makes the checks that depend on a lock after taking it and acts only when a check is true, never when it is null (M3-ASTRA-15, SEC-14). No function counts pages, since each cap counts only rows its asker reads (section 5.2). The catalog test checks the new definer functions as it checks every one, and commit 1 renames its scratch table, named `pages` today, and adds the five tables to `rls.itest.ts`, whose no-scope test then reads each table's grants: it expects 0 rows where a policy filters and a permission error where the app's role holds no privilege, as for every write to `page_owner_departures` and `page_bytes` (OPUS-7, M3-ASTRA-11, SEC-11).

**A link's target.** The read policy of `page_links` follows the source alone, so a save can keep, detach and delete every link of its page, those whose target its writer cannot read among them. The page ID in `target_page_id` reaches a device only through `server/pages/project.ts`, which joins the target under the pages policies and drops it when null, unreadable or in the trash, and the source test that keeps `pages` reads in `project.ts` covers `page_links` too. A route that names a page, as a link's target, a field's value or a path, reads it under the policies first and answers a page it cannot read as a missing one, since foreign keys bypass the policies. Whether milestone 4 adds the target's audience to the read policy is its choice (Appendix H).

**The projection's first part.** `server/pages/project.ts` builds every answer that carries page content, field by field from an allowlist, never by spreading a row: a page, a list, the counts, a link map, **Linked from**, a preview, the matches and the trash. Milestone 4 grows it into the per-viewer projection, so no route of this milestone reads `pages` or `page_links` for an answer anywhere else. Its property test starts in commit 2 (section 12). A query that joins pages under the policies starts from its selective side, since the planner cannot see the policies' values and estimated 4,445 readable pages at 23 (Appendix A).

**Requests.** Every page route runs in one `withScope()` transaction in campaign scope and starts with `requireMember()`, as milestone 2's do. A path's page ID that is not a UUID, a page in another campaign, a page the actor cannot read and a missing page answer one `404 not_found`. A route that writes starts instead with `requireWriter()`, which answers a Viewer `403 read_only` where `requireMember()` would say `dm_only`, then takes the campaign's lock in shared mode and checks the write right again (section 6), and answers a member of an archived campaign `409 campaign_archived`, except that the body save first answers a retry already applied (section 5.5).

## 3. Settings

`server/config.ts` gains these, checked at boot, the numbers digits only. The commit that adds each also adds it to `.env.example`, to docs/operations.md and to the `hoard` service's `environment` in `docker-compose.server.yml`.

| Variable | Default | Check |
| --- | --- | --- |
| `PAGES_PER_CAMPAIGN` | `5000` | 100 to 100,000. A campaign's DM pages, the trash included (D-261202-15, D-261202-25) |
| `PAGES_PER_PLAYER` | `100` | 1 to 10,000. Each member's only-me pages in a campaign, the trash included (D-261202-25) |
| `NEW_PAGES_PER_DAY` | `500` | 1 to 10,000, per account for DM pages and apart for only-me pages, stubs included |
| `PAGE_BYTES_DMS` | `268435456` | 1 MiB to 64 GiB. The bytes a campaign's DM pages count, 256 MiB by default, the trash included (D-261202-29) |
| `PAGE_BYTES_PER_PLAYER` | `2097152` | 1 MiB to 1 GiB. The bytes each owner's only-me pages in a campaign count, 2 MiB by default, the trash included (D-261202-29) |
| `DATABASE_DISK_DIR` | unset | A folder on the database's disk, checked at boot, whose free space every write that can grow page text reads first, cached 10 seconds (section 7). Unset, the app's own folder, right while both share one disk, as in RaccoonVTT |

## 4. Routes

Every route is under `/api/campaigns/:id/`, answers `Cache-Control: no-store`, passes the CSRF check and the everyday limiter, and takes only `application/json`, as in milestone 2. Bodies are zod schemas from `shared/pages.ts`. "Writer" means a DM or Player of an open campaign who may write the page. The routes that write a page take one more limit, `page:writes`, 120 a minute per session (section 7).

| Route | Who | Body, then answer | Slow limits |
| --- | --- | --- | --- |
| `GET /api/campaigns/:id` (milestone 2's) | member | gains `pageCounts: {person: n, ...}`, the readable pages not in the trash | |
| `GET .../pages?type=&sort=&after=` | member | `{pages: [{id, title, type, status, otherName, updatedAt}], after}`, 100 at a time, by `name` or `changed`, `after` being the last row's page ID, whose place the server reads under the policies | |
| `POST .../pages` | DM or Player | `{type, title}`, then `201 {page}` | `pages:new:dms` or `pages:new:only-me` |
| `GET .../pages/:pageId` | reader | `{page: {id, type, title, audience, fields, body, bodyRev, links, updatedAt, canEdit, trashed}}` | |
| `POST .../pages/:pageId/body` | writer | `{baseRev, saveId, doc, newLinks: {handle: pageId}}`, then `200 {bodyRev, links}` | `page:writes` |
| `POST .../pages/:pageId/properties` | writer | `{title?, otherNames?, fields?: {key: value or null}}`, then `200 {properties, links}`, without the body | `page:writes` |
| `POST .../pages/:pageId/type` | writer | `{type}`, then `200 {properties, links, dropped: [key]}` | `page:writes` |
| `POST .../pages/match` | member | `{q, types?}`, then `{pages: [{id, title, type, status, name}]}`, at most 8 | |
| `GET .../pages/:pageId/preview` | reader | `{preview: {title, type, status, otherNames, excerpt}}`, never for a page in the trash | |
| `GET .../pages/:pageId/linked-from` | reader | `{links: [{pageId, title, type, status, sentence, at, length}], more}` | |
| `DELETE .../pages/:pageId` | writer | `204`, moving it to the trash | `page:writes` |
| `POST .../pages/:pageId/restore` | writer | `200 {page}`, also for a page already out of the trash | `page:writes` |
| `GET .../trash` | member | `{pages: [{id, title, type, trashedAt, trashedBy, purgeAt}]}`, the trashed pages the actor can read, newest first | |
| `DELETE .../trash/:pageId` | writer | `204`, or `409 not_in_trash` | `page:writes` |
| `POST .../leave` (milestone 2's) | member | gains `deletePrivatePages?`, which frees the leaver's seat once they are out, so the next purge deletes their only-me pages here (section 5.11) | |
| `GET .../members` (milestone 2's) | member | gains `heldSeats: [{id, displayName, until}]` for a DM, one for each departure not freed, empty for anyone else (section 5.11) | |
| `DELETE .../held-seats/:departureId` | DM | `204` whatever happened, freeing that departure's seat at once, and the next purge deletes that account's only-me pages here (D-261202-30) | |

`links` in an answer is the link map: `{handle: {pageId, title, type, status, part}}` for each attached handle of the page whose target the reader can read outside the trash, `part` being `body` or the field's key, so the editor resolves the body's marks against `body` entries alone and a body mark naming a field's handle reads as dead text (OPUS-24). The match route takes its text in the body, never the URL, and the list's cursor is a page ID, so neither typed names nor titles reach proxy logs. `shared/apiErrors.ts` gains 9 codes, in [Appendix I](#appendix-i-error-codes).

## 5. Flows

### 5.1 Pages before audiences

A DM reads and writes every `dms` page and no `author` page but their own. A Player reads and writes their own `author` pages and nothing else, since no page is shared with the party until milestone 4. A Viewer writes nothing and, with no shared page, reads only `author` pages left from a time it was a Player. A member whose role changes keeps reading by the new role at their next request: a Player made a DM reads every `dms` page and keeps their own `author` pages, which stay only me, and a DM made a Player loses the `dms` pages, including those they wrote. The chip under each title says which audience the reader is looking at: **Only you** for a `dms` page, with "Only you and the other DMs see this page." in the properties panel when the campaign has more than one DM (D-261202-22), and **Only me** for an `author` page, with "Only you see this page. Not even the DM sees it." Day one's hint reads as Appendix G gives it, with "Only you and the other DMs see a new page." in a campaign of more than one DM, until milestone 4 brings sharing.

### 5.2 Making a page

**New page**, from the index, a type's list or Day one, asks for a name and a type, the type starting at the list's own or at Person. The route runs `requireWriter()`, reserves the account's daily budget for the page's audience (`pages:new:dms:<account>` for a DM, `pages:new:only-me:<account>` for a Player), takes the campaign's lock in shared mode and reads the role again, then takes the cap's lock (`hoard_page_cap_lock()`, one key for a campaign's DM pages and one for each owner's only-me pages in it) and counts under the policies: a DM counts the campaign's `dms` pages against `PAGES_PER_CAMPAIGN`, and a Player their own `author` pages here against `PAGES_PER_PLAYER` (`409 page_limit`). So no refusal depends on a row its asker cannot read, a Player can never fill the DM's room, and the campaign holds at most its cap plus one for each seat (D-261202-25, section 5.11). It then inserts the page with the audience its maker's role gives, an empty body (one empty paragraph) and `title_keys`, sets its counted bytes as every write does (section 7), and logs `page created`. The page opens with the cursor in its body. A stub from the `@` menu takes the same route (section 5.7). Day one's step 2 makes a page of its name and type, says "Maren Vosk is added." with **Open**, and counts as done once the campaign has a page outside the trash that the DM can read.

### 5.3 Properties: title, other names, fields and type

The title is the page's heading, a single-line field for a writer that saves on Enter, on blur and 1 second after typing stops. Fields and **Other names** sit in the properties panel and save each change at once. Each goes through the properties route, which runs `requireWriter()` and the shared campaign lock first, then reads the page `for no key update`, so two changes to one page serialize on its row without blocking a link's foreign key check. A Viewer's or an archived campaign's read gets no row, so the checks before it answer first and a row missing after them means a race, which reads why. The route checks each key against the page's type and each value against its kind, and writes the row, last write winning, with `updated_at` raised and the page's counted bytes set again (section 7), answering the properties and the link map without the body. A pages field takes `[{pageId}]`: each target must be readable, of a type the field allows (Appendix B) and in the campaign, or the route answers `400 link_refused` naming the field, and the route writes a `page_links` row with a new handle for each, its sentence the field's label and the names, "Location: Saltmere", and deletes the field's old rows. A value of `null` deletes the field's row and its links. An empty field shows only to a writer, as **Add** beside its label. A field whose key the page's type no longer has, sent from an older screen or a device copy, is refused with `400 invalid_body` and named in the words of Appendix G.

**Change type**, in the page's menu, asks first when fields would go: "Make Saltmere a Place? Status and Factions don't belong to a Place, so they're removed." The route keeps each field whose key the new type has with the same kind and a value that fits it, such as a Status the new type also lists, deletes the rest with their links, logs `page type changed` and answers the keys it dropped (D-261202-17). Other pages' pages fields that name the changed page keep it, even where the field does not take its new type, which is accepted: the link still names a page its reader may read.

### 5.4 The editor

The editor is TipTap 3 on ProseMirror, only its MIT packages. `shared/editor/extensions.ts` lists the extensions without their React parts, and both sides build the ProseMirror schema from it with TipTap's `getSchema()`, so the client and the server check one schema, which a test pins node by node, mark by mark and attribute by attribute, so a TipTap update that changes it fails until it is bounded on purpose. Hoard's own Link, ordered list and table cell extensions drop the attributes TipTap 3 adds beyond Appendix C, a link's `target`, `rel`, `class` and `title`, a list's `type` and a cell's `align`, so pasted formatting never reaches a stored body. The schema loads on the server under Node 24 with no DOM (Appendix A). TipTap runs with `injectCSS: false`, and its styles ship in `client/editor.css`, so `style-src 'self'` holds. Every TipTap content call takes JSON, never a string, since TipTap parses a string, `''` included, with `DOMParser`, which Trusted Types refuses, and a source test checks it (OPUS-11).

**The server's check (`checkBody()` in `shared/editor/check.ts`)**, which the client also runs before it sends: the document's JSON is at most 256 KiB (D-261202-15). An iterative walk, so no recursion meets a deep document, bounds its depth at 20 and its nodes at 20,000, checks every string, keys included, with core's `storable()`, and counts at most 500 handles. Each node and mark then passes a strict zod schema of its own: a closed list of types, each attribute bounded, and no `style`, `class` or attribute Appendix C does not list. Then `Node.fromJSON()` and `check()` apply the schema's content rules, any throw answering `400 invalid_body`, and every check above runs again on the canonical `toJSON()`, which the server stores. The order matters: ProseMirror drops an unknown attribute without a word, checks no attribute's value, accepts U+0000, and overflows the stack between about 1,600 and 3,000 levels deep (Appendix A). The canonical form fills in every default attribute, about 15 percent larger than a sample as sent, and joins adjacent text nodes with the same marks, so a text node has no bound of its own beyond the document's, since the editor joins typed text into one node too, and a test holds that every stored body passes `checkBody()` again, with such text nodes as a case (M3-ASTRA-03, OPUS-14).

**Writing.** A page a reader may write is always editable, so a tap places the cursor. The formatting bar holds **Undo**, **Redo**, the text style (paragraph or heading 1 to 3), bold, italic, bulleted, numbered and check lists, quote, link, table and divider. It sits above the body on a laptop and above the keyboard on a phone, following the visual viewport, and scrolls sideways when it does not fit. `/` at the start of a line or after a space opens the same blocks as a menu, and a table gets a small menu for adding and removing rows and columns. The last row reads "Click any text to edit it. Type / for blocks, @ to link a page" with **Add text**, which adds a paragraph at the end and moves the cursor there, and "Tap" for "Click" on a touch screen. A page in the trash, a page in an archived campaign, every page a Viewer opens and every page in a browser without Web Locks (D-261202-27) render read only, without the bar, the row or `/`.

**Undo and redo** are ProseMirror's history, TipTap's UndoRedo: Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y (⌘ on a Mac), and the bar's buttons. A save leaves the history alone, and loading another version of the body, the newer page after a conflict or another tab's edits, starts a new history, so undo takes back only your own edits. An undo that brings back a link a save had dropped finds its row detached and the next save attaches it again (section 5.7).

**Outside links.** A link opens only an `https:` address with a host or a `mailto:` address, at most 2,000 characters, checked as it is typed or pasted, on save and on the server, and stored as the `URL` parser's `href`. Links render with `rel="noopener noreferrer"` and `target="_blank"`. Typed text becomes a link only when it starts with `https://` or `mailto:` (TipTap's `shouldAutoLink`), so "readme.md" and "example.com" stay text. A tap on a link shows its address with **Open**, **Edit** and **Remove**.

**Paste.** HTML on the clipboard, as a word processor puts there, goes through ProseMirror's own parser into the schema, which drops everything outside it: headings 4 to 6 become heading 3, lists, tables, bold, italic (inline-styled ones from Docs and Word included) and allowed links stay, and other formatting, images and unknown elements go. Text without HTML is read as Markdown by core's `parseMarkdown()` with its `journal` option, so headings, lists, quotes, a pipe table, bold, italic and `https:` links come through, a list item starting `[ ]` or `[x]` becomes a checklist item, and anything outside that subset stays as typed (D-261202-14). Ctrl+Shift+V pastes text alone as paragraphs. A pasted image is dropped, with "Images can't go in a page yet." in the status line, until milestone 4b. A paste that would take the page past its bounds is refused whole with "That's too much to paste into one page." ProseMirror parses pasted HTML in a detached document through a Trusted Types policy of its own, `ProseMirrorClipboard`, so the Content Security Policy's `trusted-types` names it beside `hoard-turnstile` (D-261202-13). The bundle holds one copy of `prosemirror-view`, since a second's `createPolicy()` would throw, and the browser tests fail on any `securitypolicyviolation` through every editor flow (section 12).

### 5.5 Autosave and conflicts

**Saving.** The body saves 1 second after typing stops, and every 5 seconds while it goes on, one save at a time per page. A save carries the revision it started from (`baseRev`), a new random `saveId`, the document and the new links' targets (`newLinks`, section 5.7), and the tab keeps it unchanged as the pending save until it is answered: edits made meanwhile wait for the next save, and a retry resends the pending save exactly (OPUS-2). The route checks the body first, outside any transaction, then runs one transaction. It takes the campaign's lock in shared mode, reads the membership and the role again, a Viewer answering `403 read_only`, and reads the page under the policies, none answering `404 not_found` (section 6). A page whose `body_save` is this `saveId` at `baseRev + 1` then answers `200` with a link map projected now, as the first try did, before the archive, the trash or any new target is read, so a lost answer stays a success whatever happened since (OPUS-2, SEC-09). Next an archived campaign answers `409 campaign_archived` and a page in the trash `409 page_in_trash`, each new link's target is read under the policies, the free-disk check runs (section 7), the update `where body_rev = baseRev and trashed_at is null` raises `body_rev` and sets `body_save` and `updated_at`, the link sync runs (section 5.7), and the page's counted bytes are set again (section 7). Each statement checks that it touched the rows it expected. When one did not, the transaction rolls back and reads why in the same order, and any other revision answers `409 page_changed` with the current `bodyRev`.

**The status** beside the breadcrumb reads **Saved** only while the body the server stored last equals the editor's, **Saving…** while a save is due, in flight or waiting to retry, and **Offline, saved on this device** while the browser has no connection and the edits wait on the device (section 5.6). No answer, a network error, a `5xx` (`507 storage_full` among them, section 7), an answer that is not JSON and a `429` are temporary: saves retry after 2, 4, 8, then every 30 seconds, after `Retry-After` when an answer gives one, and at once when the browser comes back online or the tab becomes visible (OPUS-3). Any other `4xx` is a refusal and reads **Not saved**, with a line above the body that says why and what to do ([Appendix G](#appendix-g-screen-states-and-words)): a page changed elsewhere, a page moved to the trash, an archived campaign, a role that no longer writes, a link to a page that is gone, a page past its size, or its audience's bytes spent (`409 page_space`). Autosave stops for that page until the person acts, and the edits stay on the device meanwhile. A size note shows from 75 percent of 256 KiB, as RaccoonVTT's journal does. Until commit 4 builds the device copies, the offline status reads **Offline** alone.

**One person at a time (D-261202-6, D-261202-27).** Two people or two devices that edit one page meet the revision check: the first save wins and the second answers `409 page_changed`. The editor then keeps its text and asks: **Keep my version** saves it from the newer revision, still by compare-and-set, so a save that lands meanwhile conflicts again, and **Use the newer page** loads that page after a confirm step, deleting this device's changes. The editor needs Web Locks: the tab that opens a page for editing holds a lock named for the account and the page, and only that tab writes, sends or deletes the page's copy on the device. Another tab opening the page shows it read only with "This page is open for editing in another tab." and **Edit here**, a handoff the holder takes part in (M3-ASTRA-02). Asked on a BroadcastChannel, the holding tab cancels its timers, writes its latest edits and its pending save to the copy at once, then releases the lock and says "Editing moved to another tab.", and the new tab takes the lock and resends that pending save before anything else. When that write fails, or the holder has not answered within 2 seconds, as a frozen tab cannot, the holder keeps the lock and the new tab offers **Discard and edit here**, which takes the lock from it (`steal`) after a confirm step that says the other tab's newest changes are lost. Each tab that takes the lock writes a holder token of its own into the copy, and every copy write checks the token first, so a frozen tab that resumes with a write queued writes nothing (OPUS-29). The final check of a holder token or an epoch ticket and the storage write it guards run together under one short Web Lock, `hoard.storage`, which no tab steals and inside which nothing waits on the network: epoch publication and invalidation, holder replacement, and every copy write and deletion take it, so no tab writes between another's check and its write (M3-ASTRA-16). Until commit 4 builds the copies, the holder finishes its pending save and then releases, or the new tab falls back to **Discard and edit here**. A browser without Web Locks opens every page read only, with words that say why. When a tab becomes visible again with nothing unsaved, it reads the page again and shows a newer body, so a laptop left open does not meet a conflict at its first keystroke. There is no server-side lock on a page and no polling.

### 5.6 Copies kept on the device

Edits that the server has not yet acknowledged are kept in `localStorage` under `hoard.draft.<account>.<page>` (D-261202-7): the campaign, the sign-in epoch below, the pending save exactly as sent, and apart from it the edits since, a body, its new links' targets, and the title, Other names and fields changed while offline. The tab holding the page's lock writes the copy 300 ms after a change and deletes it once a save that carried its last change is acknowledged and no refused field value waits in it. A copy holds only what the person typed and what the server sent them, and never the link map of another page. When `setItem()` throws, the copy it would have replaced stays as it was.

- **The sign-in epoch (SEC-02, SEC-08, SEC-12).** The epoch is the account's ID, the session's ID (`auth_sessions.id`, random for each sign-in and never the cookie's token), which `GET /api/account` returns, and a random mark made each time it is written. Sign-in writes it to `localStorage`, and so does a tab that starts and finds none, while a running tab never writes it. Every request that can adopt session state, startup's `GET /api/account` and sign-in among them, first takes a ticket: the stored epoch, or its absence, and the tab's own count of invalidations, which every local and cross-tab signal raises, as main's `loadSession()` fence then does across tabs. An answer whose ticket no longer matches is dropped and the account read again. One that matches writes a new epoch only into an empty slot or over another session's epoch the ticket saw, and adopts this session's as stored, so initialization never replaces a newer epoch, and a republication after a sign-out that failed on the server, whose session stays, still gets a new mark that no older tab holds. The ticket's last check and the write run under `hoard.storage` (section 5.5). Sign-out, a sign-in as another account and account deletion remove it and say so on a BroadcastChannel, with the `storage` event as the fallback. On that signal each tab cancels its pending writes and timers and clears its editors' memory, and only then is storage cleared. Every copy write, send and replay checks first that the stored epoch is the one it started under: a missing or different one, after `Clear-Site-Data` or a later sign-in of the same or another account, ends every open editor without writing. A tab that starts after a later sign-in of the same account still sends copies written under an earlier epoch, since each was written while its epoch stood.
- **Sending.** When the app starts signed in, when the browser comes back online and when a tab becomes visible, it sends each of the account's copies whose page answers, the pending save first, then the edits since, in the order they were written, as autosave does. A tab sends a copy only while it holds that page's lock, taking it when no tab holds it. A copy that meets a conflict stays, and the header says "1 page not saved" with a link to it. A background send that meets `link_refused` turns those links into plain text in the copy and sends again, with a line the page shows at its next opening. A field value the page's type no longer has stays in the copy apart from the rest, which then sends, and the page shows it at its next opening with **Copy my text** and **Discard**, so it is never dropped without a word (M3-ASTRA-10).
- **A role that no longer writes.** A `403 read_only`, for a Player made a Viewer who still reads their own page, keeps the copy and shows the page read only with "You can't edit this page any more. Your unsaved changes are kept on this device." and **Copy my text** and **Discard my changes** (OPUS-9).
- **Deleting.** A page read, a campaign read and a save that answer `404` delete that page's or that campaign's copies. **Sign out** removes the epoch, then deletes every copy before it calls the server, beside the `Clear-Site-Data` the server sends, and asks first when any exist: "Changes to 2 pages aren't saved yet. Signing out deletes them from this device." A sign-in as another account deletes the copies of every other account. A session that ended elsewhere (`401 no_session`) keeps them only when this device neither signed out nor switched accounts since, so the same person signs in again and they send.
- **Bounds.** At most 20 pages keep copies. When the device refuses a write or the 21st page would need one, the status reads "Offline, and this device couldn't keep a copy. Keep this page open until you're back online."

### 5.7 Links, mentions and stubs

**The menu.** `@`, or `[[`, opens a menu at the cursor, which stays open across spaces (`allowSpaces`) until the person picks a row, presses Escape, or, after `[[`, types `]]`. Each letter typed asks the match route again 150 ms later, canceling the request before it. The route computes `matchKey()` of the text and returns up to 8 readable pages outside the trash whose title keys or Other names keys start with it, an exact key first, then a title's start, then a later word, then Other names, then the shorter title, each row with its type's mark and label and its Status mark, and an Other name shown as "Mira Vell · also Harbormaster". An empty key lists the 8 pages changed last. A page the writer cannot read never matches, so a name that only a hidden page has offers the create row, as the assurance case asks for mention suggestions and stubs.

**Mentions.** Choosing a page inserts a `pageMention` node, an inline atom holding a new handle (`crypto.randomUUID()`) and `text`, the title or Other name as chosen. The editor keeps the handle's target in the save's `newLinks`. For a reader whose link map holds the handle, the mention shows the target's current title, with its Status mark, as a link styled in cream, and a tap opens the page. For any other reader, or once the target is in the trash, it shows its `text` as plain text with nothing to click. Selected text linked to a page through the bar's link control gets a `pageLink` mark with a handle the same way, and keeps the words the writer typed.

**The create row.** The menu's last row, shown unless a match's key equals the text's, reads **Create Person "Mira"** beside its audience chip, **Only you** for a DM and **Only me** for a Player, with a type picker that starts at the type made last on this device, else Person. Choosing it calls `POST .../pages` with the text as the title (section 5.2), then inserts the mention. Offline, the row reads "Connect to the internet to make a page."

**Syncing links on save.** The handles in the saved body are the mentions' and page link marks', and each resolves only among this page's rows (M3-ASTRA-04). A handle with an attached row of this page's body is kept, its sentence rewritten when it changed. A handle with a detached row of this page's body is attached again, its sentence rebuilt, without the writer knowing its target, so an undo after a save or **Keep my version** brings back a link the writer could not read (OPUS-4). A reattach that finds its row gone treats the handle as dead and runs the save once more, never answering `409` for it (OPUS-22). A handle whose row is one of this page's fields' is a dead link in the body, never in its link map's `body` entries, a `newLinks` entry for it is ignored, and a unique violation (`23505`) answers `400 link_refused` with its handles, never a `500` (OPUS-24). A handle in `newLinks` with no row here needs a target the writer can read in this campaign, in the trash or not, or the save answers `400 link_refused` with the handles, and the editor turns those links into plain text, says "Mira Vell isn't available, so its link became plain text." and saves again. A `newLinks` entry whose handle the body does not hold is ignored. Every other handle is a dead link and stays as it is. A row whose handle left the body is detached: its sentence is cleared and `detached_at` set, and the purge deletes it 30 days on, with at most 500 detached rows a page, the oldest deleted first. Copying a mention or a page link within Hoard carries the target's page ID in the clipboard's HTML (`data-hoard-page`), which the device could read, and pasting it makes a new handle with that target in `newLinks`. One copied with no readable target pastes as its text.

**Sentences.** The save segments each block holding a link once, a paragraph, heading, list item, table cell or check item, with each mention as its stored text, using `Intl.Segmenter`, and takes every link's sentence from that one pass: the one holding the link, joined to its neighbors while under 80 characters, cut to 300 code points around the link with "…" at a cut end. `sentence_at` and `sentence_len` mark the link's own words. Every stored sentence, a field link's and a link's own words used as one included, is cut to 300 code points and charged against the page's 128 KiB of UTF-8, the fields' first, then the body's in document order: a link past what is left keeps as much of its own words as fits, and an empty sentence once nothing does, which **Linked from** shows by its page alone (M3-ASTRA-09, SEC-10). The 500 handles are the body's, and a page's pages fields add at most 6 links more (Appendix B), which never detach. A segmentation per link took 566 ms for one 231,659-byte body with 600 links where one pass per block took 1.49 ms (Appendix A, OPUS-5).

### 5.8 Linked from and hover previews

**Linked from**, in the properties panel, lists each readable page outside the trash, other than this one, that links here from its body or a field through an attached link, by title, with its type and Status marks and the sentence of each link, the link's words in bold, at most 3 sentences a page, and "Linked from 12 pages" above. It reads the target's `page_links` rows first, as a materialized step, then joins their sources under the policies, so a sentence reaches only readers of the page it came from, at most 500 pages, then "and 40 more pages". Joining from the sources took 162 ms for a page that 1,904 pages link, and the links first took 6.7 ms (Appendix A). Empty, it says "No page links here yet. Type @ on another page to link this one."

**Hover previews.** On a device that can hover, resting the pointer on a mention or page link for 400 ms, or focusing it with the keyboard, shows a card from the preview route: the type, the title with its Status mark, Other names, and the first 280 characters of the body as plain text, or "Nothing written yet." The card is built from the page as the reader may read it and never from an outside site, and the client keeps each preview for 60 seconds. On a touch screen a tap opens the page.

**Status marks.** A page whose Status is Dead or Destroyed shows its name with a line through it and the skull or broken-shield icon, and one that is Missing with the question-mark icon, in links, mentions, lists, the menu, previews and **Linked from**, each read out to a screen reader as "Mira Vell, dead". The mark comes from the link map and the list rows, so it follows what each reader receives.

### 5.9 The index and the lists

The index gains **Characters** and **Lore**, in the order Sessions, Quests, Characters, People, Places, Factions, Items, Lore, Bestiary, Maps and Handouts (D-261202-18), and **Trash** below **Settings** for DMs and Players. Each type's count is the readable pages outside the trash, from `pageCounts`, which the shell reads with the campaign on each move. A type's list, at `/c/<id>/<section>`, shows its pages 100 at a time by name, or by last change with **Last changed**, each with its Status mark, its first Other name and "Changed 3 days ago", with **New person** (the type's word) as the area's primary action for a DM or Player. Its empty words are milestone 2's for a writer, and "Nothing is shared yet." for a Viewer. A page lives at `/c/<id>/pages/<pageId>`, **New page** at `/c/<id>/pages/new` and the trash at `/c/<id>/trash`, and the breadcrumb is the campaign, the type and the title.

### 5.10 The trash

**Delete page**, in the page's menu, moves it to the trash at once, setting `trashed_at` and `trashed_by`, logs `page trashed`, and opens the type's list with "Saltmere is in the trash." and **Undo**, which restores it. A DM may delete any `dms` page and a Player their own pages, as the write policy allows. A trashed page leaves the counts, the lists, the menu, **Linked from** and every link map, so links to it read as plain text, while its rows, its links and the links to it stay. **Restore** clears `trashed_at`, so every link to and from the page works again (D-261202-16), and a restore of a page already out of the trash answers `200` as well, so a second tap on **Undo** does no harm.

The trash lists the trashed pages the actor can read, newest first, for DMs and Players: the title, the type, "Deleted Dec 2 by Bree · deleted for good Jan 1", **Restore** and **Delete now**, whose confirm step says links to it become plain text. **Delete now** deletes the page, its fields and its links, and logs `page deleted`. Opening a trashed page shows it read only, with "This page is in the trash. It's deleted for good on Jan 1." and **Restore**. The hourly cleanup, which also runs once a minute after boot so a restart never puts it off a full interval (M3-ASTRA-18), asks `hoard_purge_due()` for the campaigns with something to purge, in ascending ID order, and calls `hoard_purge_campaign()` for each in a transaction of its own, again while a call reports that either of its batches, 1,000 pages and 5,000 detached link rows, was full (M3-ASTRA-12, SEC-13). Each call takes that campaign's lock exclusively before it touches a row, then deletes pages trashed over 30 days ago, archived campaigns included, departed owners' only-me pages (section 5.11), the departure rows of members again and link rows detached over 30 days ago, setting their pages' counted bytes again, and the cleanup logs `pages purged` with the campaign and the count (OPUS-22, M3-ASTRA-07, SEC-06). Trashed pages count toward their cap. In an archived campaign the trash shows without its buttons.

### 5.11 Deleting a campaign or an account, and leaving

Deleting a campaign cascades to its pages, fields, links and departure rows in the same transaction, as milestone 2's deletion does. Deleting an account, by **Delete account** or the admin command, deletes its `author` pages through `owner_id`'s cascade, in the trash or not, with their fields and links, and sets `created_by` and `trashed_by` to null on the rest, which stay for the campaign's DMs (D-261202-2). Its `lockMemberCampaigns()` also locks the campaigns where the account has a departure row, in the same ascending order, so its cascade and the purge never cross (OPUS-22). A link to a deleted page keeps its row with no target, a dead link.

**Leaving and removal (D-261202-25, D-261202-29).** Deleting a member row, by a leave or a removal, fires `hoard_record_departure()`, which records that account's departure, or sets `departed_at` to now when a row is there, whether or not the account owns only-me pages here. The app's role cannot write the table, so no departure can be planted early to cut a later one's 30 days short or to block a leave (OPUS-21). A rejoin with any role ends the departure in `hoard_join_campaign()`, as the next paragraph says. Until the purge deletes the row, or the seat is freed, the departed account keeps its seat: a join counts the members and the other accounts' departures not freed against `MEMBERS_PER_CAMPAIGN`, and the members and all the other accounts' departures, freed ones whose pages wait for the purge included, against twice that, both under the campaign's lock and refusing unless the check is true. A join past either bound answers milestone 2's `409 campaign_full` with its words, so the joiner never learns which bound it met, and a campaign holds at most twice `MEMBERS_PER_CAMPAIGN` owners' budgets at once, however long the purge fails or waits (M3-ASTRA-18). 30 days after the row's `departed_at`, the purge deletes the account's `author` pages here, in the trash or not, with their fields and links, then the row. Until then the pages are read by no one, and they count against their owner's own cap and budget if they rejoin. **Leave** says so to anyone who owns only-me pages here, a promoted Player included, with a box, "Delete my private pages here now", whose `deletePrivatePages` frees the leaver's seat in the leave's transaction once the member row is gone. **Remove** tells the DM the same, without saying whether the member owns any.

**Freeing a seat (D-261202-30).** Members shows a DM the held seats from `hoard_held_seats()`, a definer function that answers a DM of the scope's campaign alone and returns each departure not freed, by its own ID, random and new at each departure, with its account's display name and the day its seat frees, never a page or a count of pages (M3-ASTRA-14, SEC-15). Each has **Free this seat now**, whose step warns "Anything Corin kept private in this campaign is deleted for good. You can't undo this." The route, `DELETE .../held-seats/:departureId`, calls `hoard_free_seat()`, which refuses a missing campaign, actor or ID, takes the campaign's lock, then finds that departure, not freed and of an account still no member, and goes on only when its own account or a DM of the campaign asks, a check made after the lock that must be true (M3-ASTRA-15, SEC-14). It marks the departure freed, in the same time whatever the account owns, and the route answers `204` whatever happened, so a stale or repeated request touches nothing, not even a later departure of the same account, and the DM learns nothing, timing included, about whether any page existed (OPUS-31). A freed departure holds no seat, and the next purge deletes that account's only-me pages here, in the trash or not, with their fields and links, then the row. A rejoin before that purge deletes them in its own transaction before its member row goes in, so they never come back, while a rejoin over a departure not freed keeps them. Leave's box frees the departure its own transaction just made, as the leaver, who reads that row as their own. Freeing works in an archived campaign, as removal does, and logs `seat freed`.

### 5.12 Same answers

| Flow | What is the same | How |
| --- | --- | --- |
| Any page route | `404 not_found`, one body and headers, for a page in another campaign, one the actor cannot read, a missing one and a path that is no UUID | The page is read under the policies first |
| A link or a pages field | `400 link_refused` for a target that is missing, unreadable or in another campaign | One read under the policies |
| A save | The same answer whatever any other page's handles are | A handle resolves among its own source's rows only |
| Making a page | `409 page_limit` and the daily `429` whatever pages the asker cannot read | Each cap and budget counts only the asker's own audience (D-261202-25) |
| A write that grows page text | `409 page_space` whatever pages the asker cannot read | Each byte budget counts only its audience, and a page's count changes only by its own writes (section 1's links) |
| Joining | `409 campaign_full`, one answer for both bounds, whatever pages departed members own | A departure counts whether or not it owns pages, and both bounds count rows, never pages (D-261202-29, M3-ASTRA-18) |
| Held seats and freeing one | The same list, and the same `204` in the same time, whatever pages the departed account owned | `hoard_held_seats()` reads only departure rows, and `hoard_free_seat()` only marks a departure, leaving its pages to the purge (D-261202-30, OPUS-31) |
| The menu, previews, counts and lists | Nothing of a page the reader cannot read | Every query runs under the policies, through `project.ts` |

`409 page_changed`, `page_in_trash` and `not_in_trash` reach only someone who can read the page, and no answer depends on a row its asker cannot read, as the assurance case's Errors, limits and timing asks.

## 6. Locks and races

1. Every page mutation, the body save, properties, **Change type**, trash, restore, **Delete now** and creation, takes the campaign's lock in shared mode (`lockCampaignShared()` in `server/campaigns/scope.ts`, `pg_advisory_xact_lock_shared(hoard_campaign_lock(campaign))`) before any page lock, then reads the actor's write right again. Mutations never wait for each other on it, though creations at one cap wait on the cap's lock and writes in one audience on its `page_bytes` row at their end, while role changes, removals, leaves, freed seats, archives and campaign deletions, which take the same lock exclusively, wait for the mutations in flight and they for those. So a mutation that holds the lock stays authorized to its commit, and one that starts after the change is refused (M3-ASTRA-01, SEC-01, OPUS-20). The order is milestone 2's with two additions: budget locks, the campaign's lock, the cap's lock, then rows, a page's before its audience's `page_bytes` row.
2. Making a page takes the cap's lock under the campaign's and counts under it, so two creations at a cap make one page and one `409`.
3. A body save is a compare-and-set on `body_rev`. Two saves from one base make one `200` and one `409 page_changed`, a retry of an applied save answers `200` by its `saveId` before the archive, the trash and its targets are read, and a save after a trash answers `409 page_in_trash`. Every statement of a mutation checks that it touched the rows it expected, the page row and the link rows it read, and when one did not the transaction rolls back and reads why (section 5.5), so no body commits beside stale links.
4. The properties route, **Change type**, trash, restore and **Delete now** then read the page `for no key update`, so they serialize on its row while a link's foreign key check, which takes `for key share`, never waits on them. **Delete now** and the purge delete the row, which sets the target of every link to it to null, and wait for those checks, and a link whose target went meanwhile fails its foreign key (`23503`), which answers `400 link_refused`. The purge runs one campaign a transaction, in ascending ID order, and takes that campaign's lock exclusively before it touches a row, so it never holds two campaigns' locks or waits on a lock while holding a row, and no mutation of that campaign is in flight meanwhile: a restore, a save that links a trashed page or reattaches a detached row, and a rejoin each finish before it or start after it. **Delete account** locks the campaigns of its departure rows too (section 5.11), so its cascade waits for the purge or the purge for it (OPUS-22, M3-ASTRA-07, SEC-06).
5. A page inserted by an account being deleted waits on its foreign key's `for key share` and fails once the account is gone, which answers `401 no_session`, as milestone 2's creation does. A deadlock (`40P01`) answers `429 busy`.

The randomized test for section 12's Saves row runs bodies, properties, trash, restore, **Delete now**, the purge, role changes, removals, leaves, freed seats, account deletions and archives over two app instances, and checks that every `200`'s body is the stored one until the next `200`, that `body_rev` rises by one per accepted save, that every attached link row's handle is in its source after each commit, that each page's `text_bytes` equals `hoard_page_bytes()` and each `page_bytes` row the sum of its audience's `text_bytes` after every commit, account and campaign deletions, Leave's box, **Delete now**, **Free this seat now**, freed departures' pages awaiting the purge, and the purge included (OPUS-27), and that **Linked from** and the link map never carry an unreadable or trashed page. A two-connection test pauses a save between its body update and its link sync while another connection removes, demotes or archives, and finds the change waits for the save. A client model test runs autosave against random answers, losses, delays, temporary answers (`5xx`, `429` with `Retry-After`, an answer that is not JSON), conflicts and tab changes, and checks that one save per page is in flight at most, that a retry resends the pending save unchanged, that each save's base is the last acknowledged revision, and that **Saved** shows only when the stored body equals the editor's, with cases for a lost answer followed by a reload and for **Edit here** during a save. From commit 4 it also checks that a copy on the device exists whenever an edit is unacknowledged.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| DM pages | `PAGES_PER_CAMPAIGN`, 5,000 a campaign, the trash included | `409 page_limit` with `max` and `cap: "campaign"` |
| Only-me pages | `PAGES_PER_PLAYER`, 100 for each owner in each campaign, the trash included | `409 page_limit` with `max` and `cap: "player"` |
| New pages | `NEW_PAGES_PER_DAY`, 500 a day per account for DM pages (`pages:new:dms:<account>`) and 500 for only-me pages (`pages:new:only-me:<account>`) | `429 rate_limited` with `limit: "pages:new"` |
| Page writes | 120 a minute per session on every route marked `page:writes`, in memory as the everyday limiter is | `429 rate_limited` |
| A body | 256 KiB of JSON, depth 20, 20,000 nodes, 500 link handles, tables of 100 rows and 20 columns (Appendix C) | `400 page_too_big` for the size, `400 invalid_body` for the rest |
| Page text | `PAGE_BYTES_DMS`, 256 MiB a campaign for DM pages, and `PAGE_BYTES_PER_PLAYER`, 2 MiB for each owner's only-me pages in each campaign, the trash included | `409 page_space` with `max` and `cap`, for a write that grows its audience's total past it |
| Seats | `MEMBERS_PER_CAMPAIGN`, 50 members and departures not freed, and twice that, 100, counting freed departures until the purge | milestone 2's `409 campaign_full` for either |
| Free disk | 2 GiB on the database's disk | `507 storage_full` before any statement, for a write that would grow page text |
| A page's links | 500 attached in the body and 6 in fields, 500 detached for 30 days at most, sentences of 300 code points and 128 KiB a page in all | the oldest detached row goes, and later sentences shrink to what fits, then to empty |
| A request | the save route's body limit 384 KiB, the others milestone 1's 64 KiB | `413 bad_request`, as main answers |
| Fields | text 200 code points, Other names 10, a pages field its own most (1 or 5), 20 fields a page | `400 invalid_body` |
| Linked from | 500 pages, 3 sentences each | "and 40 more pages" |
| Device copies | 20 pages | the status's words (section 5.6) |

**Storage (OPUS-12, D-261202-29).** A page counts the UTF-8 bytes of its stored body's text, of its field values and of its link rows, each row its sentence and 256 bytes more for the row and its index entries, which the probe measured at about 228 (382 bytes a link row, 154 of them sentence, Appendix A). `hoard_page_bytes()` sums them under the policies, each write of a page ends by storing the sum in `text_bytes`, and the trigger on `pages` adds the difference to its audience's `page_bytes` row in the same transaction. The route then reads that row: when the write made it larger and it is now past its budget, the transaction rolls back with `409 page_space`, so a write that shrinks a page always passes. The free disk is read before any statement that can grow storage, with RaccoonVTT's `hasFreeDisk()`, cached 10 seconds: under 2 GiB free, the route computes in one read the count the write would store, by `hoard_page_bytes()`'s rule from the body, fields and sentences it is about to write, and answers `507 storage_full` before any write when that count is larger than the stored one, as uploads stop, while a write that keeps or shrinks a page's count runs (M3-ASTRA-13). A new page always grows its audience's count. **Free this seat now** and Leave's box free the seat at once and leave the pages to the next purge, whose deletions bring the owner's row to 0 before it deletes the row (OPUS-31). Until then a freed departure's pages stay counted beside a new member's budget, and since a purge can fail or wait, the second join bound of section 5.11 holds the campaign to twice `MEMBERS_PER_CAMPAIGN` owners' budgets whatever the cleanup does (M3-ASTRA-18). So at the defaults its page text is at most 256 MiB plus 100 times 2 MiB, 456 MiB, which leaves 568 MiB of the 1 GiB of storage per campaign for milestone 4b's uploads. Postgres compresses bodies, the probe's 34.5 MB in 9.8 MB, while a page's row, keys and field rows add up to about 8 KiB outside the count, about 120 MiB at the page caps, so page text stays well inside its 1 GiB. Milestone 4b decides how uploads share the same 1 GiB (Appendix H). docs/operations.md gives the sum `PAGE_BYTES_DMS` + 2 × `MEMBERS_PER_CAMPAIGN` × `PAGE_BYTES_PER_PLAYER`, so a server's owner who raises a setting sees the new bound. The everyday limiter's 600 requests a minute per session stays, and autosave sends at most 12 saves a minute for a page.

## 8. Screens

They follow ux-pass.md section 2 and milestone 2's section 8: one crest-yellow action per area, phones first, 44 px targets and 16 px fields, labels that never wrap, and errors under their field and in a status line. Page titles end in an ellipsis in lists, the breadcrumb, menus and Linked from, and a page heading keeps the title whole with `text-wrap: balance`. [Appendix G](#appendix-g-screen-states-and-words) gives each screen's states and words.

- **The page:** the breadcrumb with the save status beside it, the title, the type's mark and label and the Status mark, the audience chip, the body with its hint row, and the properties panel at the right from 1,024 px, else after the body: **Details** (the fields), **Other names**, **Who sees this** and **Linked from**. The page's menu (⋯, "Page actions") holds **Change type** and **Delete page**. There is one tab, the body, so no tab row shows (D-261202-11).
- **New page:** **Name** and **Type**, the audience line, and **Create page**.
- **The editor:** the formatting bar, the `/` menu, the `@` menu with its create row, the link popover and the table menu, and the status line's words.
- **A type's list**, **the trash** and **the index** with its counts, as sections 5.9 and 5.10 say.
- **Hover previews**, 320 px wide at most, beside the link, never covering it.
- **Day one's step 2**, wired, and the sign-out step with unsaved copies.
- **Leave** and **Remove**, milestone 2's steps, with the departure words, Leave's box for anyone who owns only-me pages, and Members' held seats for DMs with **Free this seat now** and its warning.
- **A page read only** in a browser without Web Locks, with a copy its owner can no longer save, and in a tab whose **Edit here** the other tab could not hand over, each with its words.

The browser tests take every screen and state at 320, 360, 390 and 768 px and at 1,280 px for the panel, with an 80-character title, a 40-character display name and a body that holds every node, and fail on sideways overflow, a wrapped label, and a formatting bar that covers the cursor on a phone.

## 9. Logs

Every event is one info line with IDs only, written after its transaction commits ([Appendix J](#appendix-j-log-lines)): pages made, type changes, pages trashed, restored and deleted, the purge's count per campaign, the private pages a leave deleted, the seats freed, and the new limit families. A save writes no line. No line holds a title, an Other name, body or field text, a sentence, a match's text, a link's address or a URL a page holds. The log canaries add each of those, planted in every route, the menu and the purge.

## 10. Where the code comes from

**From RaccoonVTT at `282963d130ec`**, each file's header naming that commit and its source path ([Appendix F](#appendix-f-files-copied)): `wellFormed()`, `wellFormedDeep()` and `cutText()` from `shared/storable.ts`, which the client runs on typed and pasted text before it checks it, `cleanTitle()` from `client/features/journal/draft.ts` for titles and names, and the size note's words and rounding, `kib()` and `sizeNote()`, from the same file, and `hasFreeDisk()` from `server/assets/quota.ts` with `checkDatabaseDisk()` from `server/config.ts` for the free-disk stop. Its pending-save rules (`client/features/journal/pendingSave.ts`) shape autosave's, as Appendix E says.

**From core v0.3.0, unchanged:** `core/rules/text.ts` (`storable()`, `whole()`, `MAX_NAME`) and `core/client/markdown.ts` (`parseMarkdown()` with `journal`).

**New:** the tables, policies and functions, `server/pages/` (the routes' work, `project.ts`, link sync and sentences), `shared/pages.ts`, `shared/pageTypes.ts`, `shared/editor/`, the editor and its menus, autosave and the device copies, the page, list, trash and New page screens. The new dependencies are TipTap 3's MIT packages, `@tiptap/core`, `@tiptap/pm`, `@tiptap/react`, `@tiptap/starter-kit`, `@tiptap/extension-link`, `@tiptap/extension-list`, `@tiptap/extension-table`, `@tiptap/extension-mention` and `@tiptap/suggestion`, all at one exact version, 3.34.0 (published 2026-11-13, which Appendix A's probe loaded) or a later 3.x one published at least 14 days before commit 3, since RaccoonVTT has none of them. ProseMirror's packages come through `@tiptap/pm`, which resolved `prosemirror-view` to 1.44.0, then 8 days old, so commit 3 holds every package in the lockfile to 14 days with pnpm's `minimumReleaseAge` of 20,160 minutes in `pnpm-workspace.yaml`. pnpm checks the age when it resolves, so the check runs at the install that changes the lockfile. An urgent security fix younger than that goes in through `minimumReleaseAgeExclude`, naming the exact package version and its advisory, and comes out once that version is 14 days old, which commit 3 writes into docs/development.md's Dependabot paragraph (OPUS-17).

**Candidates for raccoon-core later**, not edited here: `matchKey()`, `checkBody()`'s walk and the Markdown-to-ProseMirror step.

## 11. Hooks for later milestones

[Appendix H](#appendix-h-hooks-for-later-milestones) says where audiences, secrets, alias names, DM-only values, **Duplicate**, images, co-editing, notes, the Journal, party pages, **Pin**, **Favorite**, sessions, search, **Mentioned without a link**, stat blocks, export and the v1 features hook into this milestone.

## 12. Tests

Unit tests are `*.test.ts`, integration tests `*.itest.ts`, property tests `*.prop.test.ts` or `*.prop.itest.ts`, and browser tests `e2e/*.e2e.ts`, as in milestone 2.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 2's, the format stays 1, and the checks refuse an `author` page without an owner, a `dms` page with one, a field or link naming a page of another campaign, more than 16 title keys and more than 160 name keys, while one handle in two sources is allowed, and a link keeps its row with a null target when its target is deleted for good | integration |
| Catalog and no scope | The five tables in `rls.itest.ts` with row-level security on, the catalog test's scratch table renamed, the new definer and trigger functions checked as every one is, PUBLIC execute revoked on each (OPUS-28), each definer function that acts for an actor run directly as the app's role with no actor and with no campaign in scope touching nothing, the maintenance functions with their explicit arguments, a valid campaign purging with no scope and a NULL one touching nothing, and the trigger functions through the statements that fire them (M3-ASTRA-19, SEC-16), and a connection with no scope reading none of their rows and meeting a permission error for each statement the app's role holds no privilege for, as every write to `page_owner_departures` and `page_bytes`, with and without a transaction that set the settings first (M3-ASTRA-11, SEC-11) | integration |
| Page access | Random campaigns, members of each role, role changes, archives and pages of both audiences against a model: a DM reads and writes every `dms` page and only their own `author` pages, a Player only their own, a Viewer writes nothing, another campaign's member reads nothing, R and W are separate predicates, a departure row goes in only when a member row is deleted, and a stale one written 31 days early neither shortens a later removal's 30 days nor blocks Leave (OPUS-21), the column privileges refuse a change to `audience`, `owner_id`, `campaign_id` or a link's target, and a child row follows its page | property, integration |
| Projection | From commit 2, grown in commits 5 and 6: random campaigns, roles, role changes, removals, archives, trash states, both audiences, readable sources with unreadable targets and references into other campaigns. Every output of `project.ts`, the page answer, fields, link map, lists, counts, matches, previews, trash and **Linked from**, equals an independent visibility model's for every viewer, and a change confined to rows a viewer cannot read changes none of that viewer's answers (M3-ASTRA-06, SEC-05, OPUS-6) | property, integration |
| Every route, every role | Each page route as DM, Player, Viewer, a member of another campaign, signed out and with a made-up ID, and a Player naming a DM's page: one `404 not_found`, `403 read_only` for a Viewer's write | integration |
| Personal data | No page route's answer, to any role, holds an email address, with a canary address on every account | integration |
| Caps and departures | A Player's `409 page_limit` and daily `429` answer the same whatever DM pages and other owners' pages exist, a removed Player's pages never block the DM, parallel creations at each cap set to its least make exactly one more, the purge deletes a departed owner's pages 30 days on with a shifted clock and not after a rejoin, a rejoin racing the purge, **Delete my private pages here now** as a Player and as a Viewer in an archived campaign freeing the seat, **Free this seat now** as a DM in an open and an archived campaign, refused to a Player and a Viewer, freeing the seat at once with the same answer in the same time whatever pages the account owned, the next purge deleting those pages, a rejoin after a freed departure deleting them before its member row and one after a departure not freed keeping them (OPUS-31), `hoard_free_seat()` run directly as the app's role by a non-member, with no actor, with no campaign in scope and by a DM demoted while it waits for the lock, each touching nothing (M3-ASTRA-15, SEC-14), a stale departure ID after a rejoin and a new departure answering `204` and touching nothing (SEC-15), `hoard_held_seats()` returning nothing to a non-DM and the same list whatever private pages exist (M3-ASTRA-14), a departed owner holding a seat for 30 days whether or not they own pages, a join past the seats answering `409 campaign_full`, joins that go on while the cleanup fails or is put off stopping at twice `MEMBERS_PER_CAMPAIGN` with the same answer, and the cleanup's run after boot (M3-ASTRA-18), each byte budget refusing on its own audience's bytes alone and never a write that shrinks a page, `text_bytes` equal to `hoard_page_bytes()` after every write, a deletion for good leaving other pages' counts alone, and the free-disk stop with `statfs()` stubbed, a low-disk answer running no statement that grows storage and a shrinking write still passing (M3-ASTRA-13) | integration |
| Titles and keys | `pageTitle()` over the name rule's cases, `cleanTitle()` on pasted breaks, `matchKey()` over case, accents, apostrophes, spacing, `ß`, ligatures and scripts without case, and keys from each word start | unit, property |
| Editor schema | Random documents inside the schema pass and round-trip through `toJSON()`, every stored body passes `checkBody()` again, adjacent text nodes with the same marks included, random mutations (an unknown node, mark or attribute, a `style` or `class`, an `http:` or `javascript:` link, a lone surrogate, U+0000, past each bound, 100,000 levels deep) are refused and never make the check throw, random pasted HTML and Markdown yield only schema content, the client's and server's schemas equal the pinned one, and a source test finds no TipTap content call with a string | property, unit |
| Saves | Revisions, two saves from one base, a retry whose answer was lost, answered by its `saveId` before the trash and the archive are read, the trash, an archive, a role change and a removal mid-edit, a size past 256 KiB, `link_refused` for a missing, unreadable and other-campaign target, dead handles kept, a data error never retried, the properties route as a Viewer and in an archived campaign, where `for no key update` finds no row, a lost answer followed by its target's purge, by a trash and by an archive answering `200` with a link map projected now (SEC-09), a reattach whose row went, a handle naming a field's row and a `23505` never a `500`, section 6's two-connection pause test, then its randomized test | integration, property |
| Handles | One save against two databases, the second with an unreadable source holding the same handle, answers the same (M3-ASTRA-04). An undo after a save and **Keep my version** bring a dropped link back through its detached row, for a co-DM who cannot read the target too, and detached rows past 30 days or past 500 a page go | integration |
| Sentences | One segmentation pass per block, the 128 KiB budget charged with every fallback and every field link, astra's 500 mentions of 80 four-byte characters and sol's 500 page links of 300 characters staying within it, and a 256 KiB body with 500 links in one paragraph saving within a time bound set on CI's runner | unit |
| Autosave model | Section 6's client model test, with the status words and the retry steps | property |
| Device copies | Written within 300 ms by the lock's holder alone, the pending save resent first after a reload, deleted on acknowledgment, sent at start and on `online` in order under the page's lock, a background send's `link_refused` and dropped field with their lines, the read-only state on `403` keeping the copy, deleted on a `404` page or campaign, at sign out and on another account's sign-in, kept on a `401` only with no local sign-out or switch since, the 20-page bound, a refused `setItem()` keeping the older copy, a background tab with a pending copy write and a late save answer during a sign-out and during an account switch writing nothing back (SEC-02), a suspended tab across a sign-out, `Clear-Site-Data` and a later sign-in of the same and of another account writing nothing when it resumes (SEC-08), a delayed `GET /api/account` across a sign-out and then a sign-in of the same and of another account, and a sign-out that failed on the server, never republishing an old epoch (SEC-08, SEC-12), **Edit here** inside the 300 ms window, while `setItem()` throws and with a frozen holder whose queued write meets the new holder's token (M3-ASTRA-02, OPUS-29), every final check of a token or ticket interleaved with another tab's write under `hoard.storage`, and a late acknowledgment after a takeover deleting nothing (M3-ASTRA-16), and an offline field edit kept apart after a type change on another device and a background send (M3-ASTRA-10) | unit, browser |
| Links | A mention and a page link resolve to the current title after a rename, read as their stored text for a reader without the target and while it is in the trash, come back on restore, become dead on purge and **Delete now**, the link map never carries an unreadable or trashed target, copying a mention or a page link between pages makes new handles, and a body mention reusing a field's handle renders as text (OPUS-24) | integration, unit |
| Menu and stubs | Matches by every key rule, never a page the actor cannot read or one in the trash, the order, an empty key's recent pages, "@Ser Ald" across a space, `[[` closing at `]]`, the create row's audience by role, and a stub made from it | integration, browser |
| Linked from | Only readable sources outside the trash and attached links, body and field links, the sentence and the bold span, the 3-sentence and 500-page bounds, no self-link, the access checks on the links-first query, and a page that 2,000 pages link, whose plan reads its links before the pages | integration, unit |
| Types and fields | Each type's fields, each kind's bounds, choices and real dates, the Status marks in every place section 5.8 names, **Change type** keeping and dropping fields, a pages field's target type, a field the type no longer has, and another page's pages field naming a page whose type changed | integration, unit |
| Counts and lists | Counts of readable pages outside the trash for each role, both orders, a cursor that is a page ID, and a Viewer's empty words | integration |
| Trash | Delete and **Undo**, who may delete, restore with links, a restore of a page out of the trash answering `200`, **Delete now**, the purge as the app's role with no scope at 30 days with a shifted clock in an open and an archived campaign, an account's deletion taking its `author` pages, one of them linked from a `dms` page, and leaving the rest with no author, a campaign's deletion leaving no page, departure or `page_bytes` row, and the purge, one campaign a transaction in ascending order, beside a restore, saves that link trashed pages and reattach rows, and an account deletion, each pair finishing with no deadlock (OPUS-22), and a backlog of no expired pages and more than 5,000 expired detached link rows drained in one cleanup run (M3-ASTRA-12, SEC-13) | integration |
| Limits | Both caps and both daily budgets under the app's role, `page:writes`, the save route's `413 bad_request` | integration |
| Logs | Canary titles, Other names, body and field text, sentences, match text and link addresses through every flow, none in the captured log | integration |
| CSRF | Every new route that changes anything, and the match route, refuse a cross-site request and `text/plain` | integration |
| Browser protections | The policy names `ProseMirrorClipboard` and `trusted-types` refuses any other name. The bundle holds one `prosemirror-view`. No `securitypolicyviolation` or Trusted Types error happens through typing, `/`, the table menu, **Add text**, copy, cut, paste and drag, a Docs and a Word paste keep inline-styled bold and italic, and hostile clipboard HTML runs no script, sends no request and renders no attribute, with Turnstile on and off. Outside links render with `rel="noopener noreferrer"` and `target="_blank"` and are checked when typed and when pasted, and "readme.md" and "example.com" typed stay text (OPUS-11, OPUS-14, OPUS-18) | unit, browser |
| Flows end to end | A DM makes pages from New page and Day one, writes with the bar and `/`, pastes from HTML and Markdown, links with `@` and `[[`, makes a stub, renames it and sees the link change, reads Linked from, deletes, undoes, restores, and deletes for good. A Player makes an only-me page the DM never sees and leaves with the box ticked, a Viewer sees nothing, an edit made offline in the browser's offline mode saves on reconnect, two tabs pass the lock, a browser with Web Locks removed opens the page read only, and two browsers meet a conflict and keep both choices | browser |
| Narrow screens | Every screen and state of Appendix G at the four widths, the panel at 1,280 px, the bar above a phone's keyboard | browser |

## 13. Build plan

One commit per creation point. Each carries its tests and updates FEATURES.md, docs/operations.md, `.env.example`, the `hoard` service's environment in `docker-compose.server.yml` (commit 2 adds `PAGES_PER_CAMPAIGN`, `PAGES_PER_PLAYER`, `NEW_PAGES_PER_DAY`, `PAGE_BYTES_DMS`, `PAGE_BYTES_PER_PLAYER` and `DATABASE_DISK_DIR`, with docs/operations.md's sum of section 7) and the assurance case's claims it makes true, from "must" to "does", with links.

1. `feat(db): page, field and link tables under row-level security`, with the departure and `page_bytes` tables, R and W written apart, `hoard_can_write()`, `hoard_page_cap_lock()`, `hoard_page_bytes()` and the trigger that moves its counts, the links' null target, the policies and grants, with the trigger functions in the functions loop, `lockCampaignShared()`, the catalog test's scratch table renamed and the five tables in `rls.itest.ts` with its grant-aware no-scope test, `shared/pageTypes.ts`, and the cascade tests for accounts and campaigns
2. `feat(pages): make pages of every type, with fields, and find them in the index and its lists`, with `requireWriter()` and the shared lock in every mutation, the page, list and New page screens, the title, Other names and every field kind but pages fields, **Change type**, the counts in the campaign's answer, Characters and Lore in the index, Day one's step 2, `project.ts` and its property test, the six settings, both caps, both daily budgets, both byte budgets and the free-disk stop, `page:writes`, and the body's one possible value, an empty paragraph, drawn without TipTap
3. `feat(editor): write pages in a rich text editor that saves as you type`, with the TipTap packages under `minimumReleaseAge` and docs/development.md's Dependabot paragraph, the schema without `pageMention` and `pageLink`, `checkBody()` with its check of the canonical form, the save route with its revisions and save IDs, autosave and its statuses with "Offline" alone, temporary answers, conflicts, the Web Lock with **Edit here**'s handoff, whose holder finishes its pending save before it releases until copies exist, and the read-only page without it, the bar, `/`, outside links, undo and redo, paste, JSON-only content calls, and the Content Security Policy's `ProseMirrorClipboard`, with the assurance case's Browser protections paragraph rewritten, not only turned from "must" to "does"
4. `feat(editor): keep unsaved edits on the device while offline and send them on reconnect`, with the pending save, the sign-in epoch across tabs with the session's ID in `GET /api/account`, its mark and the tickets that fence session answers, the holder token, the `hoard.storage` lock, sending under the page's lock, refused field values kept apart, the read-only state that keeps a copy, the deletions at sign out, on another account's sign-in and on a `404`, the sign-out step, and the model test's copy invariant
5. `feat(links): link pages with @ and [[, make stub pages there, and see what links here`, with `pageMention` and `pageLink` in the schema and its pinned test, handles per source, detached rows, link sync with dead handles that name a field's row, and one-pass sentences with their budget, the match route with spaces and `]]`, the create row, pages fields, **Linked from** reading links first, previews and the Status marks in links, and the projection property test grown to link maps, matches, previews and **Linked from**
6. `feat(pages): delete pages to a trash that keeps them 30 days, and restore them with their links`, with the trash screen, **Undo**, a restore that answers twice the same, **Delete now**, `hoard_purge_due()` and `hoard_purge_campaign()` purging the trash, detached links and departed owners' pages one campaign a transaction, the departure trigger, both seat bounds and the rejoin's delete in `hoard_join_campaign()`, the cleanup's run after boot, **Delete account** locking its departed campaigns, `hoard_held_seats()` and `hoard_free_seat()` with the departures' IDs and freed marks, Members' held seats, **Free this seat now** and Leave's box, Leave's, Remove's and Members' words, the trashed page's view, and the projection property test grown to the trash

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: `PAGES_PER_PLAYER`'s 100 (3), the title saves on Enter, blur and a pause (5.3), the timings of autosave and its retries (5.5), a tab returning to view reads the page again (5.5), empty-key matches list recent pages (5.7), the type picker starts at the last type made (5.7), the sentence's length and the 128 KiB of sentences a page (5.7), the 30 days and 500 rows a detached link is kept (5.7), a deleted page's links kept with no target (1), the 256 bytes a link row counts and the free-disk read every 10 seconds (7), the departure written by a trigger and a seat held until the purge deletes its row (5.11), the session's ID as the sign-in epoch, with a random mark at each write (5.6), the account's ID as a held seat's handle and Leave's box freeing the seat through the same function (5.11), the 2 seconds a tab waits for **Edit here**'s handoff (5.5), the preview's delay and length (5.8), the lists' page size and orders (5.9), **Undo** after a delete in place of a confirm step (5.10), and **Delete now** in the trash (5.10). It also adds these beyond mvp.md's list: **Change type**, **Delete now**, **Edit here** across tabs, the conflict choice and Leave's box.

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions, on 2026-12-02. D-261202-25 to 30 are the owner's own, from rounds 2 to 4 of this note's review, and amend or replace the earlier ones each names. Each names what it rejected and why.

- **D-261202-1. Pages before audiences.** A page stores one of two audiences from its maker's role, `dms` (a DM's **Only you**, every DM) or `author` (a Player's **Only me**, its owner alone), no route changes it, and a Viewer reads nothing shared (section 5.1). Rejected: a party audience now, before milestone 4's projection and property tests exist to keep links, counts and sentences from leaking, and an audience read from the maker's current role, which would hand a demoted DM's pages to the party's side. Why: milestone 4 then only widens, and no stored page was ever readable by someone its rules refuse.
- **D-261202-2, amended by D-261202-25 and D-261202-30. Only-me pages go with the account and stay through a leave** (section 5.11). Since D-261202-25, a leave or a removal starts a 30-day clock on them, which a rejoin stops, and since D-261202-30 a DM can end it early by freeing the seat. `owner_id` cascades, so **Delete account** deletes them at once without code of its own. Rejected: deleting them when the member leaves or is removed, which lets a DM's removal destroy a player's private work, and `set null`, which leaves pages nobody can read. Why: mvp.md section 1 deletes only-me content with the account, and a removal is often undone with a new invite.
- **D-261202-3. The body is ProseMirror JSON in `pages.body`**, checked by an iterative walk, strict zod per node and the schema, stored canonical (sections 1 and 5.4). Rejected: HTML, which the assurance case forbids, Markdown, which loses tables and checklists, and Yjs from now, which is milestone 5's. Why: milestone 5 adds its state beside the JSON, which stays the snapshot everything else reads.
- **D-261202-4. Links hold random handles**, `page_links` rows name the targets, and each reader receives a link map of the targets they can read (sections 1 and 5.7). Rejected: a page ID in the body with per-reader stripping, which a co-DM's save would turn into lost links, which cannot work once milestone 5 sends every reader the same bytes, and which would erase links to a trashed page that **Restore** must bring back. Why: the body stays the same for every reader, and the target leaves the server only for readers of it.
- **D-261202-5. Fields are rows** of `page_fields`, and a pages field's values are handles too (section 1). Rejected: one `jsonb` column on `pages`. Why: milestone 4's DM-only values need rows of their own, which policies can hide, and field links then feed **Linked from** with the body's.
- **D-261202-6, amended by D-261202-27. One person at a time is a revision check, a save ID and a tab lock** (section 5.5). Since D-261202-27, a browser without Web Locks opens pages read only. Rejected: an edit lease on the server, which needs a heartbeat, so polling, and leaves stale locks, and last write wins, which loses text. Why: no edit is ever lost without the person choosing, and milestone 5 replaces it.
- **D-261202-7. Unsaved edits wait in `localStorage`**, deleted at sign out, at another account's sign-in and on any `404`, at most 20 pages (section 5.6). Rejected: IndexedDB, which adds an async store for at most 20 small copies, and memory only, which loses offline edits at a reload. Why: mvp.md section 19 asks for edits kept offline, and the assurance case's Copies kept on a device asks for those deletions.
- **D-261202-8, amended by D-261202-26. Images land in milestone 4**, now milestone 4b, their own, right after it, with the upload pipeline, fetches by address through the egress proxy's public port, alt text and storage, and build-plan.md's row 4b says so. The schema has no image node, and a pasted image is dropped with words. Rejected: this milestone, which doubles its size and would design the rule that an image shows only to readers of a page or block using it before blocks have audiences, and a milestone of its own numbered among the rest, which renumbers every later reference, so D-261202-26 made it 4b. Why: that rule is a projection rule, and milestone 4's property tests already name images.
- **D-261202-9. Mentioned without a link waits for milestone 8.** Rejected: a scan of every readable body now. Why: it is a text search, which must match only text the reader can read once secrets exist, and milestone 8 builds that index.
- **D-261202-10. Duplicate lands in milestone 4, Pin and Favorite in milestone 6.** Rejected: all three now. Why: a copy must start every secret and field value narrow, which needs milestone 4's audiences, and both lists show on the homes milestone 6 builds.
- **D-261202-11. One tab, so no tab row**, until milestone 6 adds Notes and milestone 9 the Stat block, with the **+** (section 8). Rejected: a row with one tab. Why: a row that switches nothing teaches nothing, and the assurance case's labels rule wants tabs only where a reader has something to read.
- **D-261202-12. Names match by `matchKey()` from each word start**, through a route that takes the text in its body (sections 1 and 5.7). Rejected: Postgres `unaccent`, an extension the app would need on every server, and matching on the device from a full list of titles, which costs a phone a download per campaign. Why: one function in `shared/` runs on both sides, and keys per row let milestone 4 hide a DM-only name's keys.
- **D-261202-13. The Content Security Policy names ProseMirror's `ProseMirrorClipboard` policy**, and Trusted Types stays on (section 5.4). Rejected: dropping `require-trusted-types-for`, and a paste handler of Hoard's own with its own policy, which still needs a policy and loses ProseMirror's paste handling. Why: the policy writes pasted HTML only into a detached document, which runs no script and loads nothing, before the schema reads it.
- **D-261202-14. Markdown paste reads through core's parser**, with checklist items added (section 5.4). Rejected: TipTap's Markdown package and its parser. Why: core's parser builds a tree, never HTML, and adds no dependency.
- **D-261202-15, amended by D-261202-25. The bounds:** 256 KiB a body, 5,000 pages a campaign, 500 new a day, 120 page writes a minute (section 7). Since D-261202-25 the 5,000 are DM pages, beside 100 only-me pages for each member, and section 7 restates the storage bound with link rows. Rejected: RaccoonVTT's 32 KiB journal page, which a session's notes outgrow. Why: a campaign's text stays within a bound an owner can compute and lower, and the assurance case asks every document and collection for a bound.
- **D-261202-16. The trash:** 30 days, **Delete now**, the purge in archived campaigns too, trashed pages counted toward the cap, and links to a trashed page kept and allowed (section 5.10). Rejected: no **Delete now**, which keeps a page a person wants gone for 30 days, and pausing the purge while archived, which keeps deleted text without end. Why: mvp.md's 30 days, and data goes when its owner deletes it.
- **D-261202-17. Change type lands here**, dropping the fields the new type lacks after a confirm (section 5.3). Rejected: a fixed type, which leaves a stub made in the wrong type during play to be deleted and made again, losing its links. Why: the `@` menu makes stubs quickly, so wrong types happen.
- **D-261202-18. The index gains Characters (`#e38cf2`) and Lore (`#c3e66b`)**, in the order of section 5.9, and the Trash row. Rejected: leaving them out until their milestones. Why: they are two of mvp.md's eleven types, and their hues sit apart from the nine already there.
- **D-261202-19. Each type's fields and Status values** are Appendix B's. Rejected: fields only for Person, mvp.md's example. Why: "Each type starts with a few", and Status needs values for each type that marks its name.
- **D-261202-20, replaced by D-261202-25. The page cap counts every page of the campaign** through a definer function, and its refusal is an accepted channel (sections 5.2 and 5.12). Rejected: a cap per account, which lets a campaign of 50 members hold 50 times as much. Why: the cap bounds a campaign's storage, and the refusal says only that the campaign is full.
- **D-261202-21. Page titles and Other names take the campaign name's rule**, 1 to 80 code points with a visible character (section 1). Rejected: a looser rule for titles. Why: titles appear in lists and links to other members, as names do.
- **D-261202-22. The chip says Only you, and the panel names the other DMs** when there are any (section 5.1). Rejected: "Only DMs" in the chip, which breaks the glossary. Why: DMs read each other's pages, as the assurance case's What you cannot expect says, and a co-DM should not learn it by surprise.
- **D-261202-23. Previews and excerpts come from the server's page**, never an outside site (section 5.8). Rejected: previews of outside links. Why: the assurance case's Outbound requests says the app never fetches an outside page to preview it.
- **D-261202-24. Viewers get `403 read_only` at every writing route**, and read only what they wrote as Players (sections 2 and 5.1). Rejected: `403 dm_only`, whose words say a DM can do it. Why: a Player can, so the refusal should say the Viewer's role writes nothing.
- **D-261202-25, amended by D-261202-30. Page caps are split by who can read them, and a departed member's only-me pages are deleted 30 days after they leave, unless they rejoin.** `dms` pages count against the campaign's cap, and each owner's `author` pages count against a per-owner cap in that campaign (`PAGES_PER_PLAYER`, 100 by default, sized with section 7's storage bound). The daily new-page limit splits the same way. A leave or removal starts a 30-day clock on that owner's only-me pages in that campaign. A rejoin stops it, and the purge deletes them when it runs out. **Leave** says so and offers "Delete my private pages here now". **Remove** tells the DM the same. Amends D-261202-2 and D-261202-20. Rejected: the shared cap with an exception written into the assurance case, which breaks "Errors, limits and timing" (the assurance case's projection section) and tells a Player the hidden count again and again. Also rejected: leaving departed owners out of the count, which lets join, fill and leave cycles grow storage without bound (astra, sol). Also rejected: deleting at once on removal, since a removal is often undone with a new invite. Why: nobody's refusal then depends on rows they cannot read, a Player can never block the DM, storage stays bounded, and private work a person can no longer reach does not stay forever. Resolves OPUS-1, M3-ASTRA-05, SEC-04 and the owner side of risk 8 and 10, and answers Opus's questions 1 and 3.
- **D-261202-26. Images become their own milestone, 4b, right after milestone 4.** It covers upload, paste and fetch by address, re-encoding, storage, quotas and the serving rule on top of milestone 4's projection. Duplicate stays in milestone 4. Rejected: images inside milestone 4, which already holds audiences, secrets, aliases and the projection. Also rejected: renumbering 5 to 10, which churns every milestone reference in m1, m2 and the assurance case. Why: all three reviewers recommend it, and the image pipeline is its own attack surface (hostile decoding, outgoing fetches, quotas) that deserves its own review. Answers Opus's question 2 and risk 7. Commit 2 of this note changes build-plan.md's rows to match.
- **D-261202-27. The editor needs Web Locks, and without them a page opens read only, with words that say why.** Rejected: the fallback of separate draft keys per tab, which needs its own handoff and replay rules for browsers the app does not otherwise support. Why: every browser the app requires for `Sec-Fetch-Site` has Web Locks (Opus), and two tabs writing one copy lose work (M3-ASTRA-02).
- **D-261202-28** was replaced by D-261202-29 in round 3 of this note's review.
- **D-261202-29. Page text keeps the 1 GiB per campaign, split by audience, and a departed member keeps their seat for 30 days.** Replaces D-261202-28. The DMs' pages share one byte budget (`PAGE_BYTES_DMS`, 256 MiB by default), and each owner's only-me pages in a campaign have their own (`PAGE_BYTES_PER_PLAYER`, 2 MiB by default). The counted bytes are a page's canonical body, its field values and its link rows, each row its sentence plus 256 bytes for the row and its index entries, kept as running totals updated in the same transaction as each write. A departed owner keeps their seat in `MEMBERS_PER_CAMPAIGN` until the 30 days of D-261202-25 end or they rejoin, whether or not they own any pages, so a campaign holds at most 50 owners' budgets at once, and at most 100 with freed departures that wait for the purge (section 5.11's second bound, round 6), and 256 MiB plus 100 times 2 MiB, 456 MiB, leaves 568 MiB of the 1 GiB for milestone 4b's uploads. Saves that grow stored text stop when the volume has under 2 GiB free, as uploads do. Milestone 4b decides how uploads share these budgets, inside the same 1 GiB. The page-count caps of D-261202-25 stay. Rejected: D-261202-28's reading of the 1 GiB as uploads only, which changes a quota the owner set in mvp.md and leaves page text near 6 GiB a campaign before departures (Opus). Also rejected: 768 MiB and 5 MiB, which fill the 1 GiB with text alone, so milestone 4b would have to lower them under campaigns that already use them. Also rejected: one shared byte budget, which tells a Player the size of pages they cannot read. Also rejected: a budget of joins per month instead of held seats, which still lets retained pages pile up past the bound (astra and sol counted about 2.5 TiB from 60 joins an hour over 30 days). Why: it keeps the owner's 1 GiB, no refusal depends on rows the person cannot read, and the seat rule bounds retained owners without looking at their pages. The assurance case's quota paragraph goes back to "1 GiB of storage per campaign", now saying page text counts by audience. Answers OPUS-23, M3-ASTRA-08 and SEC-07.
- **D-261202-30. A DM can free a held seat at once, which deletes that account's only-me pages in this campaign.** Members' held-seat line offers **Free this seat now** for each departed account, with a warning that names no page and says nothing about whether any exist: "Anything Corin kept private in this campaign is deleted for good. You can't undo this." A leaver who picks "Delete my private pages here now" frees their seat at once the same way. Rejected: holding every seat for the full 30 days, which lets a leaked multi-use invite (50 uses, 60 joins an hour) close a campaign to its real players for a month after the strangers are removed. Also rejected: no held seat for a removal within 24 hours of joining, which is arbitrary and misses a leak noticed on day two. Why: the DM who notices strangers can recover at once, a real player removed by mistake keeps their 30 days unless the DM chooses otherwise with a clear warning, and deleting reads nothing, so "Only me" still holds. Answers OPUS-26.

## As built

Where the build departs from this note, commit by commit, and why.

### Commit 1: page, field and link tables under row-level security

- **Appendix D's functions land in the commits section 13 gives them.** This commit adds `hoard_can_write()`, `hoard_page_cap_lock()`, `hoard_page_bytes()`, `hoard_page_bytes_moved()` and its trigger `pages_bytes_moved`, and every table, index, policy and grant. `hoard_record_departure()` and its trigger, `hoard_free_seat()`, `hoard_held_seats()`, `hoard_purge_due()`, `hoard_purge_campaign()` and the new `hoard_join_campaign()` wait for commit 6, which section 13 gives them, so until then no departure row is written and joins count members alone, as milestone 2's do. `page_owner_departures` is here, read only by its policy, and the tests seed its rows as the owner.
- **No trigger function takes a grant, and each runs for its own table alone** (review round 1, M3-B1-SEC-01). Appendix D put `hoard_page_bytes_moved()` and `hoard_record_departure()` in the functions loop, which grants the app's role execute, as milestone 2's `hoard_keep_a_dm()` was. A trigger fires whatever its writer may execute, so the grant served no trigger, and with it the app's role, which can make temporary tables, could attach `hoard_page_bytes_moved()` to a temporary copy of `pages` and insert a made-up row naming any campaign, which the function, running as the owner, would add to that campaign's `page_bytes` row. So the loop grants `hoard_can_write()`, `hoard_page_cap_lock()` and `hoard_page_bytes()`, and a second loop revokes all on `hoard_keep_a_dm()` and `hoard_page_bytes_moved()` from PUBLIC and from the app's role by name, which takes back the grant milestone 2's schema gave a database it set up. Each of the two also refuses at its top, with SQLSTATE `42501`, when `TG_RELID` is not its own table, before it reads `NEW` or `OLD`, so a role that could attach it still changes nothing. Commit 6's `hoard_record_departure()` takes the same two steps for `campaign_members`. The catalog test fails any function returning `trigger` that the app's role can execute, and app-role tests attach each function to a temporary copy of its table and find the attempt refused and every row as it was.
- **Two indexes beyond section 1**, `page_owner_departures_account` on `(account_id)` and `page_bytes_owner` on `(owner_id) where owner_id is not null` (review round 1, OPUS-7), so deleting an account finds its rows in both without a scan, as milestone 2's `campaign_members_account` does for its table.
- **The policies Appendix D elides** (`fields_make`, `fields_change`, `fields_delete`, `links_make`, `links_change` and `links_delete`) keep the child's `campaign_id = (select hoard_campaign_id())` and put all of W, applied to `p`'s columns, inside the `exists` on `pages`, which the pages read policy filters too, so a child row's write needs its page's R and W.
- **A test reads the policies' own text** from `pg_policies`: no read policy calls `hoard_can_write()`, and every write policy holds all of W, a field's and a link's applied to their page. In this milestone R and `hoard_can_write()` together admit exactly W's members, so a child's write policy that read its page under R alone would pass every test of what each role can do, and only its text tells it apart until milestone 4 widens R.
- **The catalog test checks every function in `public`**, not only the definers, for PUBLIC's execute, so `hoard_page_bytes()` and `hoard_page_cap_lock()`, which are not definers but sit in the functions loop, are held to it, and so is any later function. Milestone 2's schema already passed. Its scratch tables are `scratch_plain` and `scratch_rows`, so neither `pages` nor milestone 6's notes collide with them.
- **The no-scope test also inserts into each table**, beside milestone 2's read, update and delete: where the app's role holds an insert privilege, the policy refuses the row, and where it holds none, Postgres refuses the statement. Both are SQLSTATE `42501`, so `refusalOf()` in `server/itesting.ts` tells them apart by the routine that raised each, `ExecWithCheckOptions` or `aclcheck_error` on Postgres 17, which no `lc_messages` translates as it does the message, and every page test uses it.
- **The Page access row's departure clauses wait for commit 6**: a departure row going in only when a member row is deleted, and a stale one neither shortening a later removal's 30 days nor blocking Leave, need its trigger. Here the no-scope test shows the app's role holds no write privilege on `page_owner_departures` at all, and departures seeded as the owner show its read policy: an account reads its own in every scope, and no DM reads another's. The rest of the row is `server/pages/access.prop.itest.ts`, with random role changes, removals and archives between its checks.
- **Appendix A's access checks run as SQL** in `server/pages/access.itest.ts`, the match and **Linked from** among them, since `project.ts` and their routes come in commits 2 and 5. The check of `hoard_purge_trash()`, which round 3 replaced, is left to commit 6's purge.
- **Test helpers.** `insertPage()` and `EMPTY_BODY` in `server/itesting.ts` seed pages as the owner, and `server/fixtures/schema-m2.sql`, milestone 2's `db/schema.sql` word for word, is the database the Schema row applies this one to.
- **`shared/pageTypes.ts`** holds each type's label, section, slug and fields, with each field's kind, its choices and their Status marks, and a pages field's most and target types. A choice's key is its label in lower case with `_` for a space, so Very rare is `very_rare`. The index's colors and empty words stay in `client/lib/sections.ts` for commit 2, which adds Characters and Lore there.
- **FEATURES.md is unchanged.** Nothing a DM or a player sees changes in this commit, and no setting is added, so docs/operations.md, `.env.example` and `docker-compose.server.yml` are unchanged too.
- **Section 12 rows.** This commit covers the Schema row, the Catalog and no scope row's parts for these functions (the joining, seat and purge functions come with commit 6), the Page access row but its departure clauses, and the Trash row's cascades for deleting an account and a campaign, as `server/pages/schema.itest.ts` runs them through `deleteAccount()` and `deleteCampaign()` as the app's role.

## Appendix A. Measured numbers

Measured on 2026-12-02. The first four use Node 26 on the design machine, which the build checks again on Node 24, the app's runtime. The probes from "TipTap on the server" on use Node 24.21.0 and Postgres 17.11.

- **Match keys.** `matchKey()` as section 1 gives it:

  | Name | Key |
  | --- | --- |
  | Ser Aldríc, ser aldric, SER  ALDRIC | `seraldric` |
  | Mira's Rest, Mira’s rest | `mirasrest` |
  | Straße, STRASSE | `strasse` |
  | İstanbul | `istanbul` |
  | ﬁnn (a ligature) | `finn` |
  | Café-Noir | `cafenoir` |
  | Ⅻ Legion | `xiilegion` |
  | 東京 | `東京` |

- **A body's size.** 200 paragraphs of 99 characters, 19,800 characters in all, are 33,426 bytes of TipTap JSON as plain paragraphs (1.69 bytes a character) and 49,026 bytes with a bold name in each (2.48). So 256 KiB holds about 105,000 to 155,000 characters of prose, 17,000 to 26,000 words.
- **Sentences.** `Intl.Segmenter` with `en` splits "Mira met Corin at the docks. She paid him 5 gp! Then Dr. Vell arrived." into 4 sentences, breaking after "Dr.", which is why section 5.7 joins a short sentence to its neighbors.
- **Depth.** `JSON.parse()` reads 100,000 nested arrays without an error, so the parser bounds no depth, and `checkBody()`'s iterative walk must, before any recursive check sees the document.
- **ProseMirror's paste.** prosemirror-view's `src/clipboard.ts`, read on its main branch and again in 1.44.0's `dist/index.js`: `readHTML()` makes a `div` in a document from `document.implementation.createHTMLDocument()`, which has no browsing context, so nothing in it runs or loads, and sets its `innerHTML` through `maybeWrapTrusted()`, which takes the default policy when one exists and otherwise creates one named `ProseMirrorClipboard` that passes the string through. In 1.44.0 the document is `document.implementation.createHTMLDocument("title")` and the HTML goes into its `body`. Under today's `trusted-types 'none'` that creation throws, so pasting HTML would fail (D-261202-13).
- **TipTap on the server** (probe scripts and output in the design review's folder, outside the repository). TipTap 3.34.0, published 2026-11-13 under MIT, `@tiptap/core`, `pm`, `starter-kit`, `extension-link`, `extension-list`, `extension-table`, `extension-mention`, `suggestion` and `react`, installed with `pnpm add --ignore-scripts` in an empty folder and run under Node 24.21.0, CI's pin, with type stripping. The packages load and `getSchema()` builds the note's schema with `window` and `document` undefined, so the server needs no DOM. They resolved prosemirror-model 1.25.13, prosemirror-view 1.44.0 (published 2026-11-24), prosemirror-tables 1.8.5, prosemirror-state 1.4.4 and linkifyjs 4.4.0.
- **TipTap's attributes.** With the defaults, `orderedList` carries `start` (1) and `type` (null), `tableCell` and `tableHeader` carry `colspan` (1), `rowspan` (1), `colwidth` (null) and `align` (null), `taskItem` carries `checked` (false), `heading` carries `level` (1), and `link` carries `href` (null), `target` (`"_blank"`), `rel` (`"noopener noreferrer nofollow"`), `class` (null) and `title` (null). `tableRow` holds `(tableCell | tableHeader)*`, so the schema alone passes an empty row. With Link, the ordered list and both cells extended to drop `type`, `align`, `target`, `rel`, `class` and `title`, `getSchema()` gave exactly Appendix C's attributes.
- **What ProseMirror's own check lets through.** `Node.fromJSON()` and `check()` accepted, and `toJSON()` kept, a heading of level 9 and of `"<script>"`, a cell with `colspan` 9,999, a `javascript:` link, a link with `class` `"evil"`, `rel` `"opener"` and `target` `"_self"`, and text holding U+0000. They dropped an unknown attribute on a paragraph without a word. They refused an unknown node, an unknown mark, an empty text node, and `link` beside `pageLink`, so `pageLink`'s `excludes` works both ways. Zod per node and `storable()` bound what the schema does not.
- **Recursion and the canonical form.** `fromJSON()`, `check()` and `toJSON()` survived about 1,600 nested quotes and overflowed the stack at 3,000 on Node 24's default stack. A sample holding every node was 1,147 bytes as sent and 1,316 as `toJSON()` wrote it, every default attribute filled in.
- **The policies at 5,000 pages.** A throwaway database on the development server, Postgres 17.11, took main's `db/schema.sql`, then section 1's tables and Appendix D's SQL written out in full, seeded as the owner: campaign 1 with 2 DMs, 2 Players and a Viewer, 5,000 pages (4,500 DM pages, 250 only-me pages for each Player, 30 percent of them People), 5,328 field rows (1,056 of them Other names) and 24,599 link rows (4.7 a page, at most 49), and campaign 2 with 200 pages. "Mira Vell" is linked from 1,904 pages, a stress case. Bodies: median 4.2 KB, 99th percentile 148 KB, 34.5 MB in all, which `pages` stores in 9.8 MB, since the generator repeats phrases that compress better than real text. `page_links` takes 9.2 MB and `page_fields` 1.4 MB. Each query ran 5 times, warm, as the app's role in a transaction that set the scope as `withScope()` does, and every policy's functions ran once a statement, as InitPlans. Medians, as a DM unless named:

  | Query | Median |
  | --- | --- |
  | The index's counts, 11 types | 1.79 ms, 1.13 ms as a Player |
  | A type's list, 100 by name, and by last change | 1.30 ms, 1.09 ms |
  | A page's row, and its fields | 0.08 ms, 0.10 ms |
  | The link map of a page with 42 links | 0.87 ms |
  | Linked from, 4 links | 0.21 ms |
  | Linked from, 1,904 linking pages, joined from the sources | 162 ms |
  | The same with `page_links_target` on `(campaign_id, target_page_id, source_page_id)` | 10.7 ms |
  | The same reading the links first, materialized (section 5.8) | 6.7 ms |
  | The match query, keys `m`, `mira`, `vel` and `zzzq` | 6.1 to 6.4 ms |
  | `hoard_page_count()`, the cap's count before D-261202-25 replaced it with counts under the policies | 0.34 ms |
  | The trash list, 55 pages | 0.12 ms |
  | A body save's update | 0.35 ms |

- **Measured by the review.** Reading the note's own sources, astra found `Fragment.fromJSON()` joins two adjacent 9,000-unit text nodes with the same marks into one of 18,000 that `check()` accepts, which is why `checkBody()` checks the canonical form again. Sol timed one 231,659-byte body with 600 links on Node 26.12.1: a segmentation per link took about 566 ms, and one pass per block 1.49 ms (section 5.7). The probe's link rows average 154 bytes of sentence and about 382 bytes with their row and indexes, the basis of the 256 bytes a link row counts (section 7). In round 3, astra built a 234,526-byte body whose 500 mentions of 80 four-byte characters hold 160,000 bytes of mention text, and sol one of 206,059 bytes whose 500 page links of 300 characters hold 150,000, both past 128 KiB, which is why every fallback sentence is charged (section 5.7).
- **Why Linked from was slow.** The planner estimated the policy-filtered scan of campaign 1's pages at 23 rows against 4,445, since the policies' values are unknown when it plans, so it looped over every readable page and probed the links index 4,445 times. Reading the target's links first avoids that, and the wider `page_links_target` serves both the read and the foreign key's cascade.
- **Access, read as the app's role.** No scope read 0 pages, fields and links. A DM read 4,500 pages and 0 only-me pages. Player 1 read its 250 pages, 0 DM pages, 0 of Player 2's, and nothing for a DM page or Player 2's page named by ID, and Player 2 nothing of Player 1's. The Viewer read 0. A DM of campaign 1 naming campaign 2, and campaign 2's DM naming campaign 1, read 0. Player 1's update of a DM page and delete of Player 2's page touched 0 rows, and it read 0 field rows of a DM page. A Player's DM page, a Viewer's only-me page and a DM's only-me page failed with "new row violates row-level security policy", a Player's own only-me page went in, and a DM's change of `audience` or of a link's `target_page_id` failed with "permission denied". A link from campaign 1 to a page of campaign 2 failed its foreign key with the words a missing page gets, "is not present in table", and no key values. The match found a Player's page for that Player and not for a DM. **Linked from** for Player 1's page, which 5 DM pages link, listed none of them to Player 1, and for Mira, which 10 of Player 1's pages link, none of those to a DM. A DM page linking Player 1's page showed another DM the raw link row and no entry in the link map, as section 2's "A link's target" expects. `hoard_purge_trash()`, the purge as one function before round 3 split it by campaign, deleted the 5 pages trashed 40 days ago and none of the 50 trashed 10 days ago.

## Appendix B. Page types and fields

Every type also has **Other names** (`other_names`, up to 10 names by the title's rule). A pages field names the types its targets may have. A Status value in bold marks the name (section 5.8).

| Type | Section, `slug` | Fields: key, label, kind |
| --- | --- | --- |
| Person | People, `people` | `status` Status: Alive, **Dead**, **Missing**. `location` Location: 1 Place. `factions` Factions: up to 5 Factions |
| Character | Characters, `characters` | `status` Status: Alive, **Dead**, **Missing**. `class` Class and level: text. `played_by` Played by: text. `location` Location: 1 Place. `factions` Factions: up to 5 Factions |
| Creature | Bestiary, `bestiary` | `status` Status: Alive, **Dead**, **Missing**. `found_in` Found in: up to 5 Places |
| Place | Places, `places` | `status` Status: Standing, **Destroyed**. `part_of` Part of: 1 Place |
| Faction | Factions, `factions` | `status` Status: Active, Disbanded, **Destroyed**. `leaders` Leaders: up to 5 People or Characters. `based_in` Based in: 1 Place |
| Item | Items, `items` | `status` Status: Intact, **Missing**, **Destroyed**. `rarity` Rarity: Common, Uncommon, Rare, Very rare, Legendary, Artifact. `held_by` Held by: 1 Person or Character. `location` Location: 1 Place |
| Quest | Quests, `quests` | `status` Status: Rumor, Active, Done, Failed, Abandoned. `giver` Quest giver: 1 Person or Character. `location` Location: 1 Place |
| Session | Sessions, `sessions` | `number` Number: a whole number from 0 to 10,000. `date` Date: a real date |
| Lore | Lore, `lore` | Other names only |
| Handout | Handouts, `handouts` | `from` From: 1 Person, Character or Faction |
| Map | Maps, `maps` | `shows` Shows: 1 Place |

The index's marks: milestone 2's nine colors stay, Characters takes `#e38cf2` and Lore `#c3e66b`. Their empty words: "No characters yet. Add the party's characters, and the rivals who mirror them." and "No lore yet. Add the histories, gods and legends behind the campaign."

## Appendix C. The editor's schema

`shared/editor/extensions.ts` configures TipTap 3's StarterKit with `code`, `codeBlock`, `strike`, `underline`, `link` and `orderedList` off, and heading levels 1 to 3, and adds Link and the ordered list extended to drop the attributes Appendix A lists, the list package's task list and task item, the table package with both cells extended to drop `align`, and `PageMention`, which extends Mention with the attributes below and two suggestion triggers, `@` and `[[`. Its `Link` sets `openOnClick: false`, `autolink: true` with a `shouldAutoLink` that takes only text starting `https://` or `mailto:`, `defaultProtocol: "https"` and `isAllowedUri` to section 5.4's rule, and `PageMention`'s suggestions set `allowSpaces`, the `[[` one ending at `]]`. Dropcursor, Gapcursor, TrailingNode, ListKeymap and UndoRedo add no schema. Every attribute TipTap 3 gives these nodes and marks is listed here with its bound, and a test fails on one it adds that is not.

| Node | Holds | Attributes and bounds |
| --- | --- | --- |
| `doc` | blocks | none |
| `paragraph`, `blockquote`, `bulletList`, `listItem`, `taskList`, `horizontalRule`, `hardBreak` | as TipTap 3 defines them | none |
| `heading` | inline content | `level`: 1, 2 or 3 |
| `orderedList` | list items | `start`: a whole number from 0 to 100,000. No `type` |
| `taskItem` | a paragraph, then blocks | `checked`: true or false |
| `table`, `tableRow` | rows, cells | none. 1 to 100 rows, 1 to 20 columns |
| `tableHeader`, `tableCell` | blocks | `colspan` 1 to 20, `rowspan` 1 to 100, `colwidth` null or `colspan` whole numbers from 20 to 2,000. No `align` |
| `text` | | 1 UTF-16 unit or more, bounded by the document alone, no control character but tab, well formed, no U+0000 |
| `pageMention` | an inline atom | `link`: a UUID version 4. `text`: 1 to 200 code points, no control character |

| Mark | Attributes and bounds |
| --- | --- |
| `bold`, `italic` | none |
| `link` | `href` alone: an `https:` URL with a host or a `mailto:` URL, at most 2,000 characters, as `URL`'s `href`. The renderer sets `target="_blank"` and `rel="noopener noreferrer"` itself |
| `pageLink` | `link`: a UUID version 4. It excludes `link`, which ProseMirror applies both ways |

A whole document: at most 256 KiB of JSON, depth 20, 20,000 nodes and 500 distinct handles. Each string, keys included, passes core's `storable()`, and every check runs again on the canonical form.

## Appendix D. The schema's security SQL

After the tables of section 1, in the same run as milestone 2's Appendix C, with each policy and trigger dropped and made again. R and W below stand for the read and write predicates, each written out in full in every policy that uses it, and in this milestone they admit the same members (section 2):

- R: `campaign_id = (select hoard_campaign_id()) and ((audience = 'dms' and (select hoard_role(hoard_campaign_id())) = 'dm') or (audience = 'author' and owner_id = (select hoard_account_id()) and (select hoard_role(hoard_campaign_id())) is not null))`
- W: `campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and ((audience = 'dms' and (select hoard_role(hoard_campaign_id())) = 'dm') or (audience = 'author' and owner_id = (select hoard_account_id())))`

```sql
create or replace function hoard_can_write() returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.campaign_members m join public.campaigns c on c.id = m.campaign_id
                        where m.campaign_id = public.hoard_campaign_id() and m.account_id = public.hoard_account_id()
                          and m.role in ('dm', 'player') and c.archived_at is null) $$;
-- The cap's lock: one key for a campaign's DM pages, one for each owner's only-me pages in it (section 5.2).
create or replace function hoard_page_cap_lock(c uuid, owner uuid) returns bigint language sql immutable
  as $$ select ('x' || encode(substr(sha256(convert_to('raccoon-hoard page cap ' || c::text || ' '
                 || coalesce(owner::text, 'dms'), 'UTF8')), 1, 8), 'hex'))::bit(64)::bigint $$;
-- Free this seat now, by a DM, and Leave's box, by the account itself once it is out (D-261202-30). It marks one
-- departure freed, in constant time, and the next purge deletes the pages (OPUS-31). It refuses missing input
-- first, checks after the lock, and goes on only when the check is true, never null (M3-ASTRA-15, SEC-14). A
-- stale or freed ID matches nothing (SEC-15). Returns the freed account for the log, or null.
create or replace function hoard_free_seat(departure uuid) returns uuid language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  c uuid := public.hoard_campaign_id();
  actor uuid := public.hoard_account_id();
  departed uuid;
begin
  if c is null or actor is null or departure is null then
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
-- Members' held seats, to a DM of the scope's campaign alone: departures not freed, never a page (M3-ASTRA-14).
create or replace function hoard_held_seats() returns table (id uuid, display_name text, until timestamptz)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select d.id, u.display_name, d.departed_at + interval '30 days'
          from public.page_owner_departures d join public.users u on u.id = d.account_id
         where d.campaign_id = public.hoard_campaign_id() and d.freed_at is null
           and (public.hoard_role(public.hoard_campaign_id()) = 'dm') is true
         order by d.departed_at, d.id $$;
-- A page's counted bytes (section 7), under the policies: its body's text, its field values, and each link
-- row's sentence with 256 bytes for the row and its index entries.
create or replace function hoard_page_bytes(page uuid) returns int language sql stable
  as $$ select (octet_length(p.body::text)
              + coalesce((select sum(octet_length(f.value::text)) from public.page_fields f where f.page_id = p.id), 0)
              + coalesce((select sum(octet_length(l.sentence) + 256) from public.page_links l
                           where l.source_page_id = p.id), 0))::int
          from public.pages p where p.id = page $$;
-- Moves a page's change of counted bytes into its audience's row, in the writer's transaction, except in the
-- cascade of an account's or a campaign's deletion, which deletes that row (D-261202-29).
create or replace function hoard_page_bytes_moved() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  p public.pages;
  delta bigint;
begin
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
-- Records a departure whenever a member row goes by a leave or a removal, never in the cascade of an account's
-- or a campaign's deletion, and renews one already there under a new ID, keeping a freed mark, as milestone 2's
-- hoard_keep_a_dm() tells them apart and takes the campaign's lock before it reads (D-261202-25, OPUS-21).
create or replace function hoard_record_departure() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(old.campaign_id));
  if exists (select 1 from public.campaigns where id = old.campaign_id)
     and exists (select 1 from public.users where id = old.account_id)
     and not exists (select 1 from public.campaign_members where campaign_id = old.campaign_id and account_id = old.account_id) then
    insert into public.page_owner_departures (campaign_id, account_id, id) values (old.campaign_id, old.account_id, gen_random_uuid())
      on conflict (campaign_id, account_id) do update set id = excluded.id, departed_at = now();
  end if;
  return null;
end $$;
drop trigger if exists campaign_member_departs on campaign_members;
create trigger campaign_member_departs after delete on campaign_members
  for each row execute function hoard_record_departure();
-- The hourly cleanup, with no scope: the campaigns with something to purge, in ascending ID order, then each in a
-- transaction of its own, whose lock it takes before any row, so it never holds two campaigns' locks (section 6).
create or replace function hoard_purge_due() returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select campaign_id from public.pages where trashed_at < now() - interval '30 days'
        union select campaign_id from public.page_links where detached_at < now() - interval '30 days'
        union select d.campaign_id from public.page_owner_departures d
               where d.freed_at is not null or d.departed_at < now() - interval '30 days'
                  or exists (select 1 from public.campaign_members m
                              where m.campaign_id = d.campaign_id and m.account_id = d.account_id)
        order by 1 $$;
-- At most 1,000 pages and 5,000 detached link rows a call. The cleanup calls again while either count is full.
create or replace function hoard_purge_campaign(c uuid) returns table (pages_deleted bigint, links_deleted bigint)
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  n bigint;
  sources uuid[];
begin
  if c is null then
    return;
  end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  delete from public.page_owner_departures d where d.campaign_id = c and d.freed_at is null
     and exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = d.account_id);
  delete from public.pages where id in (
    select p.id from public.pages p where p.campaign_id = c
       and (p.trashed_at < now() - interval '30 days'
         or (p.audience = 'author' and p.owner_id in (select d.account_id from public.page_owner_departures d
                                                     where d.campaign_id = c
                                                       and (d.freed_at is not null or d.departed_at < now() - interval '30 days'))))
     order by p.id limit 1000);
  get diagnostics n = row_count;
  delete from public.page_owner_departures d where d.campaign_id = c
     and (d.freed_at is not null or d.departed_at < now() - interval '30 days')
     and not exists (select 1 from public.pages p where p.campaign_id = c and p.audience = 'author' and p.owner_id = d.account_id);
  delete from public.page_bytes b where b.campaign_id = c and b.owner_id is not null and b.bytes = 0
     and not exists (select 1 from public.campaign_members m where m.campaign_id = c and m.account_id = b.owner_id);
  with gone as (delete from public.page_links where (source_page_id, id) in (
                  select l.source_page_id, l.id from public.page_links l
                   where l.campaign_id = c and l.detached_at < now() - interval '30 days' limit 5000)
                returning source_page_id)
  select array_agg(distinct source_page_id), count(*) into sources, links_deleted from gone;
  update public.pages set text_bytes = public.hoard_page_bytes(id) where id = any(sources);
  pages_deleted := n;
  return next;
end $$;
-- Milestone 2's hoard_join_campaign(), made again. Under the campaign's lock, a join is refused at cap members
-- and other accounts' departures not freed, and at twice cap counting freed ones, whose pages wait for the purge,
-- with one error for both (D-261202-29, M3-ASTRA-18). It refuses missing input first and joins only when the
-- check is true. Before its insert it ends the joiner's own departure, deleting its only-me pages here first when
-- that departure was freed, so they never come back, and keeping them when it was not (OPUS-31).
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
  if actor is null or invite is null or c is null or cap is null then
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
  delete from public.page_owner_departures d where d.campaign_id = c and d.account_id = actor;
  update public.campaign_invites i set uses = i.uses + 1 where i.id = invite;
  insert into public.campaign_members (campaign_id, account_id, role) values (c, actor, granted);
  return query select invite, granted, true;
end $$;

alter table pages enable row level security;
create policy pages_read on pages for select using (R);
create policy pages_make on pages for insert with check (
  campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and created_by = (select hoard_account_id())
  and ((audience = 'dms' and owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
    or (audience = 'author' and owner_id = (select hoard_account_id()) and (select hoard_role(hoard_campaign_id())) = 'player')));
create policy pages_change on pages for update using (W) with check (W);
create policy pages_delete on pages for delete using (W);

alter table page_fields enable row level security;
create policy fields_read on page_fields for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_fields.campaign_id and p.id = page_fields.page_id));
-- fields_make (insert), fields_change (update, using and check) and fields_delete: the same exists, with W
-- applied to p's columns. The pages read policy runs inside it too.

alter table page_links enable row level security;
create policy links_read on page_links for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_links.campaign_id and p.id = page_links.source_page_id));
-- links_make, links_change and links_delete: the same exists on the source, with W applied to p's columns.

alter table page_owner_departures enable row level security;
-- Read by Delete account's lockMemberCampaigns(), in account scope. Only the trigger writes.
create policy departures_read on page_owner_departures for select using (account_id = (select hoard_account_id()));

alter table page_bytes enable row level security;
create policy bytes_read on page_bytes for select using (
  campaign_id = (select hoard_campaign_id())
  and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
    or (owner_id = (select hoard_account_id()) and (select hoard_role(hoard_campaign_id())) is not null)));

-- In the grants block, after a revoke all on the five tables:
--   select, delete on pages, page_fields, page_links
--   pages: insert (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, text_bytes),
--          update (type, title, title_keys, body, body_rev, body_save, text_bytes, updated_at, trashed_at, trashed_by)
--   page_fields: insert (campaign_id, page_id, key, value, match_keys), update (value, match_keys, updated_at)
--   page_links: insert (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len),
--               update (sentence, sentence_at, sentence_len, detached_at)
--   page_owner_departures, page_bytes: select alone
-- and in the functions loop, which revokes PUBLIC's execute on each (OPUS-28): hoard_can_write(),
-- hoard_page_cap_lock(uuid, uuid), hoard_page_bytes(uuid), hoard_page_bytes_moved(), hoard_record_departure(),
-- hoard_purge_due(), hoard_purge_campaign(uuid), hoard_free_seat(uuid) and hoard_held_seats(), the two trigger
-- functions there as milestone 2's hoard_keep_a_dm() is.
```

## Appendix E. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| Pages | Journal pages of plain text blocks in the room's snapshot, sent as ops over the socket | Rows of rich text, saved over HTTP with a revision | Hoard filters rows per viewer, and mvp.md asks for rich text |
| Saving | **Save** sends the whole draft as one op, and the dialog closes once the server takes it | Autosave as you type, one save in flight, each carrying every edit since the last | mvp.md asks for autosave and its statuses |
| A pending save | The draft locks until the answer (`pendingSave.ts`) | Typing goes on, the next save carries it, and a lost answer is matched by its save ID | A lock while typing would drop keystrokes, and the save ID makes a retry safe |
| Unsaved edits | In the dialog's memory, closing asks first, and the store sends queued ops again after a reconnect | On the device until the server takes them, deleted at sign out | mvp.md section 19 keeps offline edits across a reload |
| Size | 32 KiB a journal page | 256 KiB a body | A session's notes and lore outgrow 32 KiB |
| Who reads | Only the DM, everyone, or one player and the DM | DMs, or the author alone, until milestone 4 | Section 5.1 |
| Secrets | A block flagged secret inside the page, its reveal kept by the server | None here, and apart from the body in milestone 4 | The assurance case's Security decision 1 |
| Links | `https:` links in the journal's Markdown | Page mentions and page links by handle, and `https:` and `mailto:` links | mvp.md section 4 |

## Appendix F. Files copied

| Hoard file | From RaccoonVTT `282963d130ec` | What changes |
| --- | --- | --- |
| `shared/wellFormed.ts` | `shared/storable.ts` | `wellFormed()`, `wellFormedDeep()` and `cutText()` only, since core's `rules/text.ts` holds `whole()` and `storable()` |
| `shared/pages.ts`, in part | `client/features/journal/draft.ts` | `cleanTitle()`, unchanged |
| `client/lib/pageSize.ts` | `client/features/journal/draft.ts` | `kib()` and `sizeNote()`'s words and rounding, measured on a body's JSON against 256 KiB |
| `server/disk.ts` | `server/assets/quota.ts`, `server/config.ts` | `hasFreeDisk()` and `checkDatabaseDisk()`, reading `DATABASE_DISK_DIR` or the app's own folder |

## Appendix G. Screen states and words

Every screen can also meet milestone 1's busy, lost connection and shared words, and milestone 2's archived banner. A page whose read answers `404` says "This page isn't available. It may have been deleted." with **Back to** and its type's list.

| Screen | Primary action | States, with their words |
| --- | --- | --- |
| The page's status | None | "Saved", "Saving…", "Offline, saved on this device" ("Offline" alone until commit 4), "Not saved". Retrying after a busy server: "Saving…" with "Trying again in 30 seconds." beside it. In the header: "1 page not saved", "2 pages not saved", each linking to the page. The device full: "Offline, and this device couldn't keep a copy. Keep this page open until you're back online." The server short of space: "Saving…" with "The server is short of space, so your changes wait on this device." |
| The page, above the body | One per state | Conflict: "This page changed somewhere else while you were writing. Your version is kept on this device." with **Keep my version** and **Use the newer page**, whose step reads "Load the newer page and delete your changes?" with **Delete my changes**. Trashed meanwhile: "Bree moved this page to the trash while you were writing. Restore it to keep your changes." with **Restore page**. Archived meanwhile: "This campaign was archived while you were writing, so your last changes aren't saved. They stay on this device until a DM reopens it." Access lost: "This page isn't available to you any more, so your unsaved changes were deleted from this device." Role narrowed: "You can't edit this page any more. Your unsaved changes are kept on this device." with **Copy my text** and **Discard my changes**. A field dropped: "Status isn't part of a Place any more, so your change to it wasn't saved. It's kept on this device." with **Copy my text** and **Discard**. Out of room, for a DM: "This campaign's DM pages hold 256 MiB, the most this server allows, so this change isn't saved. Delete pages for good from the trash to make room." For a Player: "Your pages only you can read here hold 2 MiB, the most this server allows, so this change isn't saved. Delete some for good to make room." No Web Locks: "This browser can't edit pages. Open this page in a current Chrome, Edge, Firefox or Safari to edit it." Too big: "This page is 260.4 KiB, over the 256 KiB a page may hold. Move some of it to a page of its own." Near it: "This page is 200.0 KiB of the 256 KiB a page may hold." A link gone: "Mira Vell isn't available, so its link became plain text." An image pasted: "Images can't go in a page yet." Too much pasted: "That's too much to paste into one page." Another tab: "This page is open for editing in another tab." with **Edit here**, then "Editing moved to another tab." When the other tab can't hand over: "The other tab couldn't keep its newest changes on this device." with **Discard and edit here**, whose step reads "Edit here and lose the other tab's newest changes?" with **Edit here anyway**, after which the other tab says "Editing moved to another tab. Your newest changes here weren't kept." |
| The page, title and chips | None | The hint row: "Click any text to edit it. Type / for blocks, @ to link a page" with **Add text** ("Tap" on a touch screen). **Only you**, and in the panel "Only you see this page." or "Only you and the other DMs see this page." **Only me**, and "Only you see this page. Not even the DM sees it." Title refused: New page's name words. Page actions: **Change type**, **Delete page**. Change type's step: "Make Saltmere a Place? Status and Factions don't belong to a Place, so they're removed." with **Change type**. Deleted: "Saltmere is in the trash." with **Undo**, then "Saltmere is back." |
| Properties panel | **Add** beside an empty field (a writer) | Headings "Details", "Other names", "Who sees this" and "Linked from 3 pages". Other names: **Add a name**, "Up to 10 names." A pages field picks from the `@` menu limited to its types, its create row included. Linked from, empty: "No page links here yet. Type @ on another page to link this one." More: "and 40 more pages" |
| New page | **Create page** | "Name", placeholder "Mira Vell", and "Type". The audience: "Only you see a new page." or "Only you and the other DMs see a new page." for a DM, and "Only you see a new page. Not even the DM sees it." for a Player. Empty: "Give the page a name." Long: "Use at most 80 characters." Blank: "Use at least one letter, number or symbol." Other characters: "Use letters, numbers, spaces, punctuation and symbols only." Cap, for a DM: "This campaign has 5,000 DM pages, the most this server allows. Delete pages you no longer need, and delete them for good from the trash." For a Player: "You have 100 pages only you can read in this campaign, the most this server allows. Delete some you no longer need, and delete them for good from the trash." Daily: "You've made 500 pages today, the most this server allows. Try again tomorrow." Out of room: the page's words above, without "so this change isn't saved". Short of space: "The server is short of space, so pages can't be made right now. Try again later." Offline: "Connect to the internet to make a page." |
| `@` menu | The highlighted row | A row: "Mira Vell" and "Person", or "Mira Vell · also Harbormaster". Create: **Create Person "Mira"** with its chip. No text yet: "Recent" above the 8 pages. Offline: "Connect to the internet to find or make a page." Failed: "Pages couldn't load. Keep typing to try again." |
| Formatting bar, `/` menu, table menu | None | "Undo", "Redo", "Text style" with "Text", "Heading 1", "Heading 2" and "Heading 3", "Bold", "Italic", "Bulleted list", "Numbered list", "Checklist", "Quote", "Link", "Table", "Divider". `/` with no match: "No block matches." Table: "Add row above", "Add row below", "Add column left", "Add column right", "Delete row", "Delete column", "Delete table" |
| Link popover | **Save link** | "Address or page", hint "An https:// or mailto: address, or a page's name." Refused: "Use an address that starts with https:// or mailto:." Long: "Use an address of at most 2,000 characters." On a link: the address, **Open**, **Edit** and **Remove** |
| A type's list | **New person** (the type's word) | "People", "12 pages", **Name** or **Last changed**. A row: the title, its Status word, "also Harbormaster", "Changed 3 days ago". More: **Show more**. Empty: milestone 2's words for a writer, and "Nothing is shared yet." for a Viewer |
| Trash | None | "Trash", "Deleted pages stay here for 30 days, then they're deleted for good." A row: "Deleted Dec 2 by Bree · deleted for good Jan 1", or "by a former member", with **Restore** and **Delete now**. Its step: "Delete Saltmere for good? Links to it become plain text. This can't be undone." with **Delete for good**, a danger button. Done: "Saltmere is restored." and "Saltmere is deleted for good." Empty: "The trash is empty." |
| A page in the trash | **Restore** | "This page is in the trash. It's deleted for good on Jan 1." |
| Hover preview | None | The type, the title, "Also Harbormaster", the excerpt, or "Nothing written yet." Failed: "The preview couldn't load." |
| Day one, step 2 | **Add page** | "Maren Vosk is added." with **Open**. Hint: "Only you see a new page. Type @ and a new name on any page to add one as you write.", or "Only you and the other DMs see a new page. ..." in a campaign of more than one DM. Refusals: New page's words |
| Sign out | **Sign out anyway** | "Changes to 2 pages aren't saved yet. Signing out deletes them from this device." or "Changes to Mira Vell aren't saved yet. ..." with **Sign out anyway** and **Stay** |
| Leave campaign | as milestone 2 | For anyone who owns only-me pages here: "Your 12 pages only you can read here stay for up to 30 days after you leave, unless you rejoin, and are deleted sooner if a DM frees your seat." with a box, unticked, "Delete my private pages here now" |
| Remove (Members) | as milestone 2 | Adds "Any pages only Corin can read here are deleted 30 days after the removal, unless Corin rejoins. Corin's seat stays taken until then, unless you free it from Members." |
| Members | as milestone 2 | For DMs, when departures hold seats: "3 seats are held for members who left in the last 30 days." Each: "Corin · held until Jan 1" with **Free this seat now**, whose step reads "Free Corin's seat now? Anything Corin kept private in this campaign is deleted for good. You can't undo this." with **Free seat**, a danger button. Done: "Corin's seat is free." |

The page words, beside ux-pass.md's glossary and milestone 2's:

| Say | Not |
| --- | --- |
| Page | Entry, article, note (notes are milestone 6's) |
| Trash, Restore | Bin, recycle, undelete |
| Delete now, deleted for good | Purge, permanently delete |
| Other names | Aliases, AKA (alias names are milestone 4's) |
| New page, Change type | Create entry, convert |

## Appendix H. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Audiences, secrets, alias names, DM-only values and Preview as (milestone 4) | Its prerequisite is the split of section 2: it widens R alone, and W stays who may write, with tests that a Player reads a shared DM page but cannot change its body, fields or links (SEC-03). `pages.audience` gains values and audience rows, and the migration reads `dms` as DM only and `author` as only me. Secrets get rows and bodies of their own, and `page_links` a source for them, so a link inside a secret is read under the secret's audience, and a link inside a field under that field value's. A DM-only field value is a row of its own with an audience and its own `match_keys`, so `page_fields`' key `(page_id, key)` widens. Alias titles add keys per audience. A mention's stored `text` reaches every reader of its source, so the menu then stores the title the target's widest audience reads, and v1's spoiler check lists mention texts too. `updated_at` counts every part, so "Changed…" and the Last changed order come from the parts each reader can read. Secrets keep their place by a Yjs relative position, so milestone 4 builds `body_ydoc` first or carries positions through whole-body saves, its choice. Whether `page_links`' read policy adds the target's audience is its choice too. Each new audience gets a byte budget of its own, or a share of one, inside the 1 GiB, so no refusal depends on pages its asker cannot read (D-261202-29). The projection property test of commit 2 grows to every new output. A Status mark comes from the value its reader sees |
| Duplicate (milestone 4) | It copies the body with new handles and the fields into a new page of its maker's narrowest audience, with no secrets revealed, no reveals and no notes |
| Images (milestone 4b) | An `image` node joins the schema with an asset ID and alt text, `asset_uses` rows follow `page_links`' pattern of handles per source, serving checks a readable use through milestone 4's projection, the paste handler's drop gives way to the upload, and the egress proxy opens its public port (D-261202-26). Uploads share the 1 GiB per campaign with page text, which takes at most 456 MiB at the defaults and leaves 568 MiB, by the audiences `page_bytes` counts, and milestone 4b decides how: charging those rows, or budgets of their own within it (D-261202-29) |
| Co-editing (milestone 5) | A `body_ydoc` column beside `body`, built from the JSON with `y-prosemirror` on first open, unless milestone 4 built it, while `body` stays its snapshot. Each update passes `checkBody()` on a scratch copy, `body_ydoc` counts in `text_bytes`, link sync runs on the snapshot, and the revision check, the tab lock and the device copies give way to Yjs and its offline store, which the sign-in epoch and sign out clear. Presence joins the status line |
| Notes, the Journal, party pages, Pin, Favorite and the homes (milestone 6) | A Player's `author` pages gain the player's audiences, Notes join as a tab with the tab row and **+**, and party pages are an audience the party writes, which widens W for those pages alone. Pins and favorites are rows per page that go with it. **Played by** becomes a member. The Journal's pages per session count against `PAGES_PER_PLAYER` and `PAGE_BYTES_PER_PLAYER`, so it revisits both defaults (OPUS-25) |
| Sessions (milestone 7) | Session pages keep Number and Date and gain their tabs and the lane. The log's `@` uses the match route and the create row |
| Search, the jump box and Mentioned without a link (milestone 8) | Search indexes the body's text, the title and Other names per audience, the jump box ranks by the same keys, and **Mentioned without a link** finds a page's keys in readable text |
| Stat blocks (milestone 9) | The Stat block tab on Creature, Character and Person, in rows of its own under D-261201-99 |
| Export and import (milestone 10) | The export writes each body as Markdown with mentions as `[[Title]]` and fields as front matter, from the exporter's projection. Markdown import parses into the schema through `checkBody()`, each page starting as its maker's narrowest audience |
| v1 | Templates set a new page's fields and body, custom fields add keys to a type, relationships make a pages field fill both pages, links to headings add an anchor to a mention, and version history keeps snapshots of `body` per audience |
| The admin page (later) | It counts pages per campaign and never shows a body |

## Appendix I. Error codes

| Code | Status | When |
| --- | --- | --- |
| `read_only` | 403 | A Viewer at a route that writes pages |
| `page_limit` | 409 | A new DM page past `PAGES_PER_CAMPAIGN` or a new only-me page past `PAGES_PER_PLAYER`, with `max` and `cap` |
| `page_changed` | 409 | A body save from an older revision, with `bodyRev` |
| `page_in_trash` | 409 | A write to a page in the trash, other than restoring it or deleting it for good |
| `not_in_trash` | 409 | **Delete now** on a page outside the trash |
| `page_too_big` | 400 | A body over 256 KiB of JSON, with `bytes` and `max` |
| `page_space` | 409 | A write that grows its audience's page text past `PAGE_BYTES_DMS` or `PAGE_BYTES_PER_PLAYER`, with `max` and `cap` |
| `storage_full` | 507 | A write that grows page text while the database's disk has under 2 GiB free |
| `link_refused` | 400 | A new link or a pages field naming a page that is missing, unreadable, in another campaign or of a type the field does not take, with `links` (the handles) or `field` |

`not_found` answers a page the caller cannot read, `campaign_archived` a write to a page of an archived campaign, and `bad_request` (413) a request over its route's body limit.

## Appendix J. Log lines

| Message | Fields |
| --- | --- |
| `page created` | `campaignId`, `pageId`, `accountId`, `type` |
| `page type changed` | `campaignId`, `pageId`, `accountId`, `type`, `from` |
| `page trashed`, `page restored` | `campaignId`, `pageId`, `accountId` |
| `page deleted` | `campaignId`, `pageId`, `accountId`, for **Delete now** |
| `pages purged` | `campaignId`, `count`, one line for each campaign, written only when it is over 0 |
| `member left` | milestone 2's fields, and `seatFreed: true` when Leave's box was ticked |
| `seat freed` | `campaignId`, `accountId` (the DM, or the leaver), `freedAccountId`, `departureId` |
| `rate limited` | milestone 1's line, with the families `pages:new` and `page:writes` |
