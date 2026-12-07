# Milestone 4: who sees what

Status: draft for its design review, round 5, 2026-12-07. It builds on milestone 3 (`main` at `be027ed8`), whose pages, R and W split, `project.ts` and device copies it extends, and splits the build plan's milestone 4 in two (D-261206-1): milestone 4 builds audiences on pages, the per-viewer projection, sharing and hiding again with each page's history, **Preview as**, **Who knows what**, **Duplicate** and two follow-ups of milestone 3, and milestone 4c, built after milestone 4b's images, builds secrets, alias names and DM-only field values on the same model. One review covers this whole note, and each milestone is its own reviewed stack. The owner decisions it relies on, D-261206-1 to D-261206-34 from its design, D-261206-35 to D-261206-42 from round 1 of its review, D-261206-43 to D-261206-45 from round 2, D-261206-46 and D-261206-47 from round 3 and D-261206-48 and D-261206-49 from round 4, are in section 15, where D-261206-40 replaces D-261206-25, D-261206-42 replaces D-261206-27, D-261206-35, D-261206-43 and D-261206-46 amend D-261206-24, D-261206-43 and D-261206-46 amend D-261206-35, D-261206-46 and D-261206-47 amend D-261206-43, D-261206-48 amends D-261206-17, D-261206-49 amends D-261206-46, D-261206-36 and D-261206-37 amend D-261206-13, D-261206-38 amends D-261206-12, D-261206-44 amends D-261206-26 and D-261206-38, and D-261206-39 amends D-261206-16. Each round's other dispositions are cited by their findings' IDs. The Yjs anchors of section 1 were probed on 2026-12-06 ([Appendix A](#appendix-a-measured-numbers)).

[build-plan.md](build-plan.md) gives the milestone as "Audiences, secrets stored apart from the body, alias names, DM-only field values, the per-viewer projection, Preview as, reveals and their history, Who knows what, Duplicate, and the property tests". The features come from [mvp.md section 5](mvp.md#5-secrets-reveals-and-who-sees-what), with the parts of sections 1, 3, 4, 6, 7, 13, 14, 17 and 19 that audiences touch, and from [exploration.md section 4](exploration.md#4-the-visibility-model)'s nine rules. The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 1 to 3, its sections Authorization on every row, The projection and its side channels, Edits, copies and audiences, Live co-editing (for what milestone 5 inherits) and Logs, its Security decision 1, and [development.md](../development.md)'s property tests for the projection and for permissions. [Appendix G](#appendix-g-the-assurance-cases-requirements) maps every requirement of the assurance case that names audiences, secrets, the projection, alias or true names, field values, reveals, **Preview as**, **Linked from**, mentions, counts, hidden pages, history or exports to the part of this note that builds it, or the milestone that does. Milestone 3's tables, locks, limits and same-answer rules carry over unless this note says otherwise, and its [Appendix H](m3-pages.md#appendix-h-hooks-for-later-milestones) rows for milestone 4 and **Duplicate** are each met here. RaccoonVTT at `282963d130ec` is the model for one projection per viewer and its tests (`shared/project.ts`, read for a viewer that owns nothing in `server/http/playerView.ts`, and `server/rooms/projection.itest.ts`, `previews.twin.test.ts` and `secretDoor.random.test.ts`), and [Appendix F](#appendix-f-departures-from-raccoonvtt) lists where Hoard departs from it.

## Scope

- **In, milestone 4:** the audiences of a DM's page, **Only you**, **The party** and chosen players (**Shared with Bree**), kept on the page with its list of readers, and the change that reads milestone 3's `dms` as only you and `author` as only me. The per-viewer projection over every answer that carries page content, with viewer functions in the policies so that **Preview as** reads through the same policies as the player's own device. Players and Viewers reading what is shared with them, read only. The audience chip as a button, the audience picker that shares a page and hides it again, each change recorded with its time and who made it, and **Undo**. A page's history and **Who knows what**, for DMs. **Preview as** a Player or a Viewer, with its banner. **Duplicate**. The property tests: the projection against a model for every viewer, the twin test through every route, the route catalog that fails a route left out of them, and canaries. The DMs' cap and byte budget counted by who writes a page rather than its audience. Milestone 3's follow-ups M4-NAMES-BASE (a base for Other names across writers) and M4-HELD-CROSS-TAB (a held name and another tab's refused sign-out).
- **In, milestone 4c:** secrets stored apart from the body, each with its own audience, body and links, kept in place by a Yjs relative position into the body's Yjs state, which the server builds at each save, with **Add a secret**, `/secret`, **Make secret**, **Delete secret**, the secret borders and the chips that count them. Alias names and DM-only field values, stored as true values apart from the values every reader of the page sees, with their own keys, so a real name never matches for a reader who sees the alias, Status marks that follow the value each reader sees, and stored mention texts kept to names every reader may see. **Reveal…** and **Hide again** on a secret, a real name and a field value, with each item's history. **Duplicate**, **Preview as** and **Who knows what** grown to cover them, and the property tests grown to every new output.
- **Out**, each with its hook in [section 11](#11-hooks-for-later-milestones): images and their serving rule (milestone 4b serves an image to readers of a page that uses it, and 4c adds a secret as a use), live delivery of a change and the reveal notice, Yjs documents for secrets and co-editing (milestone 5), a Player's own audiences, notes, party pages that players write, **New for you** and the homes (milestone 6), sessions, the session a reveal happened in and **Save for Session 12** (milestone 7), search, the jump box and **Mentioned without a link** (milestone 8), export and import (milestone 10), and the v1 spoiler check, **Why can't Bree see this?**, **Split into secrets**, folded secrets on the DM's phone, **Don't notify**, **Reset reveals** and version history per audience.
- **Fixed by J** (mvp.md sections 1, 3 to 6, 13, 14 and 18, exploration.md section 4 and its decision 2, ux-pass.md and the assurance case): everything has an audience, **Only you** for the DM and **Only me** for a player, **The party**, and chosen players shown as **Shared with Bree**, each in words with its color and icon, amber with a lock, no tint with an eye, and blue with an eye, never color alone. "Only me" is for its author alone, never the DM. A DM's new page starts as only you. A row of chips under each title says who sees what, the first a button that changes it. A reader outside a secret's audience receives nothing of it, no gap, marker or count, a revealed secret reads as ordinary text, and a secret keeps its place when the text around it changes, falling back to the nearest position left. Alias names show players another title until the DM reveals the real one, and the real name never matches their search. A field can show players one value and the DM another, or stay DM only. **Reveal…** asks the party or chosen players, says what happens, and offers **Reveal now**, **Save for Session 12** or **Cancel**. Each reveal is recorded with its time and its session, **Hide again** says plainly that readers may remember, and revealing always asks who. **Preview as** shows exactly what that player's device receives, from the server, with its banner and editing off, a Viewer's preview shows what the party reads, and no preview shows a player's only-me notes. **Who knows what** is for DMs only. A page a player cannot read does not exist for them. A player who edits a party page never changes its audience, secrets or DM-only fields. **Duplicate** starts narrow, with no reveals and no notes. The server filters and the device never hides, through one projection per viewer built from an allowlist and tested with random campaigns.

## 1. Data model

These go into `db/schema.sql` after milestone 3's tables, in the same run, with the policies, functions and triggers of section 2 ([Appendix B](#appendix-b-the-schemas-security-sql)). No release has shipped, so the database format stays 1 (D-261206-9). Milestone 4c's tables, `page_secrets`, `page_true_values` and `secret_order_changes`, and its new columns are in [Appendix K](#appendix-k-milestone-4cs-tables).

```sql
-- Milestone 4.
alter table pages add column if not exists readers uuid[] not null default '{}';  -- the chosen players of 'chosen'
-- A do block replaces milestone 3's pages_audience_check, by name and only when its text differs, with
--   check (audience in ('author', 'dms', 'party', 'chosen'))
-- and adds pages_readers_check once:
--   check ((audience = 'chosen') = (cardinality(readers) > 0) and cardinality(readers) <= 500)

-- Every change of an audience, written with the change (section 5.5).
create table if not exists reveals (
  campaign_id uuid not null,
  page_id uuid not null,
  id uuid primary key,
  item text not null default 'page' check (item in ('page', 'secret', 'title', 'field')),  -- the last three are 4c's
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

-- The bytes a campaign's history counts against its allowance (D-261206-44), moved only by the trim trigger.
create table if not exists history_bytes (
  campaign_id uuid primary key references campaigns on delete cascade,
  bytes bigint not null default 0
);
```

**Audiences (D-261206-2).** `owner_id` says who writes a page and `audience` who else reads it. A DM's page has no owner, every DM writes it, and its audience is `dms` (**Only you**), `party` (**The party**) or `chosen` (**Shared with Bree**, the players in `readers`). A Player's page has its owner and stays `author` (**Only me**) in this milestone, which milestone 3's check `(audience = 'author') = (owner_id is not null)` keeps, and milestone 6 relaxes it when a Player's pages gain their own audiences. A secret and a true value take `dms`, `party` or `chosen` the same way, and their readers are their page's readers who are also theirs. "Only you" means every DM of the campaign, as D-261202-22 has it (D-261206-4).

| Audience | DMs | The owner | Players | Viewers |
| --- | --- | --- | --- | --- |
| `author`, **Only me** | no | yes, while a member | no | no |
| `dms`, **Only you** | yes | | no | no |
| `party`, **The party** | yes | | yes, outside the trash | yes, outside the trash |
| `chosen`, **Shared with Bree** | yes | | those in `readers`, outside the trash | no |

**Readers are always current Players (D-261206-3).** `readers` holds account IDs, deduplicated and sorted, never a DM's or a Viewer's. A trigger on `campaign_members` takes an account out of every list in its campaign when it leaves, is removed or stops being a Player, and an item whose list empties falls back to `dms` (section 2). A rejoin or a role change back to Player starts in no list. A list is an array on the row, not rows of their own, so each policy reads it without a join and a list can never outlive its member's last role.

**The change from milestone 3 (D-261206-9).** The run adds `readers` with its empty default, replaces the audience check and rewrites every pages policy in one transaction under the schema's lock, before the app's pool opens. Every stored page keeps its value: `dms` reads as only you and `author` as only me under the new policies exactly as under the old, and `party` and `chosen` exist only once a route writes them, so no stored page is ever readable by anyone the new rules refuse, before, during or after the change. A milestone 3 build started on the changed database runs milestone 3's schema again, whose policies give a `party` or `chosen` page to no one, the DMs included, so going back fails closed.

**History (D-261206-11).** A row of `reveals` records each change of an audience: the item, the audience and readers before and after, who made it and when. Milestone 7 adds the session a change happened in. A row is never changed. `seq` numbers a page's rows in the order their changes took the page's lock (OPUS-30). A row goes with its page, with its secret in 4c, and once it falls past its page's newest 500 or the campaign's 32 MiB, deleted by the change that pushed it out (D-261206-38, D-261206-44). A departure's removal from reader lists writes no row (section 5.1).

**Secrets, 4c (D-261206-18 to D-261206-21).** A secret is a row of `page_secrets` with its own audience, readers and body, a ProseMirror document over milestone 3's schema without the secret node, checked by `checkBody()`. It is always a top-level block of its page. Its place is a Yjs relative position into the page body's Yjs state, `pages.body_ydoc`, which the server builds from the body at each save of a page that holds or held a secret, pointing after the top-level block before it, with `assoc` −1, or at the start. `at` is the index that position resolves to in the stored body, written with it, and `place` orders the secrets at one index. In this milestone every save comes from a DM who sees every secret, so each save writes every anchor afresh, and `at` is what reads use. `body_ydoc` never leaves the server in this milestone. Milestone 5 keeps `body_ydoc` and the anchors as they are and resolves the anchors itself, so no stored secret is rewritten (section 5.9).

**True values, 4c (D-261206-22, D-261206-23).** The page row's `title` and the `page_fields` rows hold what every reader of the page reads. A row of `page_true_values` holds a narrower value of one part, the title or a field, with its own audience, at most one per part. A reader's value of a part is the true value when they read it, and the page-wide one otherwise. So an alias is the page row's title, and the real name is the true value of `title`, read by the DMs and by those it was revealed to. A field that stays DM only has a true value and no page-wide row. `keys` hold the true title's `matchKey()` keys, or each true Other name's, so the policies that hide the value hide its keys.

**Links, 4c.** A link inside a secret, or in a true value's pages field, is a `page_links` row of the page with `source_secret` or `source_value` set, so its row, its target and its sentence are read under that item's audience (section 2). Handles stay unique within their page, so a handle moves between the body and a secret with its row.

**Counted bytes (D-261206-26, D-261206-44).** A history row counts 256 bytes and 16 for each ID in its two reader lists (D-261206-38) in its campaign's `history_bytes`, an allowance of 32 MiB apart from every page budget. In 4c `hoard_page_bytes()` also counts each secret's body and each true value's value, `body_ydoc`'s length, each order change and the link rows of both with their sentence marks. Every one of them is written by DMs on a DM's page, so it counts against `PAGE_BYTES_DMS`, which every DM reads whole, as D-261202-29 asks.

## 2. Row-level security

**R widens and W stays (D-261206-5).** The pages policies keep milestone 3's two predicates apart and add a third, O, the page's writers by role whatever the archive, which the link and trash rules read. R and O read the viewer functions of the next paragraph, and W the actor alone.

- R, who reads: `campaign_id = (select hoard_campaign_id()) and ((owner_id = (select hoard_account_id()) and (select hoard_preview()) = '' and (select hoard_role(hoard_campaign_id())) is not null) or (audience <> 'author' and (select hoard_viewer_role()) = 'dm') or (trashed_at is null and ((audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer')) or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(readers)))))`
- O, who writes by role: `(owner_id is null and (select hoard_viewer_role()) = 'dm') or (owner_id = (select hoard_account_id()) and (select hoard_preview()) = '')`
- W, who writes: `campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and ((owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm') or owner_id = (select hoard_account_id()))`

W reads `owner_id is null` where milestone 3 read `audience = 'dms'`, which admits the same pages today and keeps a shared page the DMs'. `CAN_EDIT` in `project.ts` and the policy-text test's pattern of W move with it in commit 1 (OPUS-3). A page in the trash reads only to O, so a Player or Viewer never sees a shared page in the trash, its trash date or who moved it there, and meets it as missing (D-261206-32). No Player gains a write: a Player writes their own only-me pages, as in milestone 3 (SEC-03). A secret's and a true value's read policy is its page's R and its own audience read the same way, so neither ever reaches past its page's readers, and their writes are the page's W for a DM.

**Viewer functions (D-261206-13).** `hoard_viewer_role()` and `hoard_viewer_id()` are definer functions that read the setting `hoard.preview`. Unset, they are the actor's role and account. Set to an account's ID, they are `player` and that account, but only while the actor is a DM of the scope's campaign and that account a Player there, and set to `party` they are `viewer` and null, only for a DM. Anything else reads as no one. `hoard_preview()` returns the setting, `''` when unset. `setScope()` sets it to `''` beside the account and campaign at the start of every transaction, so a value stored on the app's role never reaches a read (OPUS-12), and the server sets it only to a lower-case UUID or `party`. Only the content tables' read policies use them: a preview never reads the actor's own only-me pages, writes nothing, and reads the campaign, members, invites and budgets as the actor does. Every check runs once a statement at read committed, so a DM demoted while a preview reads gets nothing from the next statement on (D-261206-37).

**Policies.** As milestone 3's, with these changes ([Appendix B](#appendix-b-the-schemas-security-sql)):

| Table | Read | Insert | Update | Delete |
| --- | --- | --- | --- | --- |
| `pages` | R | a DM's page as `dms`, as milestone 3's, and an `author` page whose owner is the actor: a Player's, and a DM's only while they own one there, so **Duplicate** keeps a promoted DM's only-me page theirs and no other DM makes one (OPUS-17, D-261206-45) | W: milestone 3's columns, and `audience` and `readers` | W |
| `page_fields` | its page's R | its page's W | its page's W | its page's W |
| `page_links` | its source's R and, in 4c, its source item's, and for a reader who is not O of the source only a row whose target is null or readable (D-261206-7) | its source's W | its source's W: milestone 3's columns, and in 4c `source_secret`, `source_value` and `sentence_marks` | its source's W |
| `reveals` | `hoard_viewer_role() = 'dm'` | a DM writer of the page, `by_id` the actor | none | none: its trigger trims (D-261206-44) |
| `history_bytes` | none | none | none | none: only the trigger writes it |
| `page_secrets`, `page_true_values` (4c) | the page's R and their own audience | the page's W, for a DM | the page's W, for a DM: every column but `campaign_id`, `page_id`, `id` and a true value's `part` | the page's W, for a DM |
| `secret_order_changes` (4c) | both its secrets' read policies | the page's W, for a DM | the page's W, for a DM: `changed_at` | the page's W, for a DM |

The column grants let the app's role change `pages.audience` and `readers` for the first time, and the checks above keep a DM's page off `author` and a Player's on it. Every change of either goes through `server/audiences/` (section 5.2), which writes the history row in the same transaction, and a source test fails any other file that names them in an update. A delete policy on `reveals` that counted its rows would read `reveals` under its own read policy, which Postgres refuses as infinite recursion, as the owner's probe showed (OPUS-25). So `hoard_trim_history()`, a definer trigger after each insert on `reveals`, trims history, refuses any table but its own, and the app's role holds no delete there. `pages_make` asks whether a DM owns an only-me page through `hoard_owns_only_me()`, a definer function, for the same reason.

**Reader lists follow the members.** `hoard_forget_reader()`, a definer trigger after a delete or a change of role on `campaign_members`, refuses any table but its own and acts only while the campaign exists, as milestone 3's triggers do (OPUS-9), takes the campaign's lock, and when the row was a Player's and is no longer one, removes that account from every `readers` in the campaign, setting an emptied `chosen` to `dms`, and in 4c does the same in `page_secrets` and `page_true_values`. It writes no history row and touches no `updated_at`.

**Requests.** As milestone 3's. A write to a page its asker reads but cannot write answers `403 read_only`, and one they cannot read `404 not_found`, so a Player at a shared page's write route learns nothing they could not read (D-261206-6). Postgres checks every row-locking read against the update policy, so each write path's lock misses a page outside W: `lockPage()`, the body save's lock with its applied-save check (`applied()`) and `whyNotSaved()`, `lockForTrash()`, the audience route and **Duplicate**'s read of its source. Each reads a miss again under R alone and answers `403 read_only` before it reads any revision or trash state (OPUS-4). The body save checks O on the row `readPage()` read under R before `applied()`, so a reader who is not O meets `403 read_only` with no `bodyRev`, and then runs `applied()`, the archive, the trash and W's lock in milestone 3's order, so a DM's retry already applied still answers `200` in an archived campaign (OPUS-26, M4D-ASTRA-12, M4-SEC-13). The catalog test checks the new definer functions and the triggers, the no-scope test covers `reveals` and `history_bytes` and in 4c the three new tables, and the policy-text test of milestone 3's As built still finds `hoard_can_write()` in no read policy and all of W in every write policy, and now finds no viewer function in any insert, update or delete policy (OPUS-14).

## 3. Settings

None. Each new bound is fixed (section 7), as milestone 3's per-page bounds are. Each new row but history counts against `PAGE_BYTES_DMS`, and history has its own fixed allowance (D-261206-44).

## 4. Routes

Under `/api/campaigns/:id/`, with milestone 3's headers, limits and session check. The routes that read page content also take `x-hoard-preview`, an account ID or `party` (section 5.4), which a non-DM meets as `403 dm_only`. A global hook holds the list of those routes and answers the header anywhere else with `400 previewing`, so a new route refuses it without code of its own (OPUS-13).

| Route | Who | Body, then answer | Slow limits |
| --- | --- | --- | --- |
| `GET /api/campaigns/:id` (milestone 2's) | member, previewable | `pageCounts` as the viewer reads them, and in a preview the viewer's `role` and `onlyMePages: 0` (D-261206-36) | |
| `GET .../pages`, `GET .../pages/:pageId`, `.../preview`, `.../linked-from`, `POST .../pages/match` (milestone 3's) | reader, previewable | as before, through the per-viewer projection. The page's `audience` becomes `{kind, readers?, you?}` (section 5.3), and `bodyRev` is null unless `canEdit` | |
| `POST .../pages/:pageId/audience` | a DM writer | `{audience, readers?}`, in 4c with `item`, then `200 {audience}` | `page:writes` |
| `GET .../pages/:pageId/history` | DM | `{changes: [{id, item, secretId?, key?, at, by, from, to}]}`, newest first, at most 500 | |
| `GET .../who-knows-what?member=&after=` | DM | `{members: [{id, displayName, role}]}`, or for `member`, an account ID or `party`, `{entries: [...], after}`, 100 at a time (section 5.5) | |
| `POST .../pages/:pageId/duplicate` | writer | `201 {page}` | `pages:new:*`, `page:writes` |
| `POST .../pages/:pageId/properties` (milestone 3's) | writer | gains `otherNamesBase`, and in 4c `alias`, `trueValues` and `trueNamesBase`, answering `409 names_changed` with the stored list (section 5.8) | `page:writes`, and in 4c `names:hide` for a write that hides a name |
| `POST .../pages/:pageId/body` (milestone 3's, 4c) | writer | `doc` may hold secrets, and gains `deleted: [secretId]` (section 5.9) | `page:writes` |

In 4c the page answer gains `secrets: [{id, at, body, updatedAt, audience?, readers?, you?}]` and every title, Status and Other name in any answer is the viewer's (section 5.10), and a match row gains `text`, the target's page-wide title or the page-wide Other name it was picked by, which the server keeps as the label at the save only when it is one of those (section 5.11). `shared/apiErrors.ts` gains the codes of [Appendix D](#appendix-d-error-codes).

## 5. Flows

### 5.1 Who reads what, and when members change

The table in section 1 is the whole rule. A Player reads their own only-me pages, the party's pages and those shared with them, the last two read only. A Viewer reads the party's pages and any only-me pages left from a time it was a Player. A DM reads and writes every DM page and reads no Player's only-me page. A change of membership takes effect at the member's next request, as milestone 2's do, and [Appendix I](#appendix-i-membership-changes) gives what each one does: a member who stops being a Player leaves every reader list at once, and a rejoin or a role change back starts in none. A reader list is never put back. A DM who wants a returning player to read what they read before shares it again from **Who knows what**, which lists what they read before as "may remember" (section 5.5).

### 5.2 Sharing a page and hiding it again

A DM's chip under the title is a button: **Only you**, **The party sees this page** or **Shared with Bree** ("Shared with Bree and Corin", then "Shared with 3 players"). It opens the audience picker, which is the **Reveal…** panel for a page: **Only you**, **The party** and **Chosen players**, with each Player by display name as a box to tick, the picked audience's line, and **Share** for a widening or **Hide again** for a narrowing as the area's primary action. A widening says "Bree sees it the next time Bree opens a page or comes back to the app. You can hide it again, but anyone who read it will remember." (D-261206-10), and a narrowing "Hide Mira Vell from Corin? Anyone who already read it may remember it." A change that does both, from Bree to Corin, is a widening. In a campaign with no Players, **The party** and **Chosen players** say "No players yet. Invite them from Members." A Player and a Viewer see the chip as words, **The party sees this page** or **Shared with you**, never the other readers (D-261206-14).

The route, `POST .../pages/:pageId/audience`, runs `requireWriter()` and the campaign's shared lock, reads the page `for no key update` under W, a Player meeting `403 read_only` as section 2 says, and refuses an `author` page with `400 invalid_body`. It checks under the lock that every reader is a Player of the campaign, refusing with `409 readers_changed` and the IDs that are not, since a member change waits for the lock and so cannot land between the check and the write. A change to the audience the page has answers `200` with no write and no history row, so the same request sent twice records one change. Otherwise `server/audiences/` updates `audience` and `readers`, inserts the history row, numbered one past the page's highest `seq` under its lock, whose trigger keeps the page's newest 500 changes and the campaign's history within its 32 MiB (section 7), and ends with `storeBytes()`. History counts against no page budget, so no audience change meets `409 page_space` for its row, and a narrowing skips the free-disk stop too, since the allowance bounds what it adds. Nothing is promised once the database's disk is truly full (D-261206-38, D-261206-44). It logs `audience changed`. `updated_at` stays, since sharing changes nothing a reader reads in the page (section 5.3). The page shows "Shared with the party." or "Hidden from Corin." with **Undo**, which sends the audience before it, a change of its own with its own history row, as ux-pass.md rule 8 asks.

Two DMs who change one page's audience at once serialize on its row, and the later wins, both in the history. A Player removed while a share waits for the lock is refused, and one removed after it leaves the list through the trigger.

### 5.3 The per-viewer projection

`server/pages/project.ts` stays the one module that builds every answer carrying page content, and every query in it runs under the policies for the viewer of section 2, so one module and one set of predicates decide what each viewer receives: the actor, or the member or the party a DM previews. Each output reads per viewer:

- **The page:** its title, type, fields, body and link map as R lets the viewer read them. `canEdit` is W with no preview, so a preview answers it false, as the previewed Player's own answer would (D-261206-36). `bodyRev` and every other writer's field go only with `canEdit`, so a reader never sees a revision move for a change they cannot see, which secrets bring in 4c (D-261206-15). `audience` takes its shape from `hoard_viewer_role()`: `{kind, readers: [{id, displayName}]}` for a DM, `{kind: "chosen", you: true}` for a chosen reader and `{kind}` otherwise. `trash` goes only to O. `updatedAt` is the newest change among the parts the viewer reads: the page row's `updated_at` in milestone 4, and in 4c the greatest of it, each readable secret's, each readable true value's and each order change between two secrets the viewer reads (section 5.9). No audience change moves it (section 5.12).
- **Lists, counts, the menu's matches, previews and Linked from:** milestone 3's queries under the new R, so a shared page joins a Player's lists, counts, menu and **Linked from**, and a page hidden again leaves them at the next read. In 4c each title, Status mark and Other name in them is the viewer's, and the "changed" order uses the viewer's `updatedAt`.
- **Text that names a page (4c):** every mention's and pages field entry's text, the excerpt and each **Linked from** sentence carry the title the viewer reads for each target they read, rewritten before the answer leaves, and for any other target its stored text, which names no hidden name (section 5.11, D-261206-35, D-261206-43).
- **The trash:** the trashed pages O reads, so a Player's holds only their own.
- **History and Who knows what:** DMs alone, through `reveals`' read policy.
- **Answers to a device copy's sender:** a copy belongs only to a writer, so its reads and writes answer as above.
- **Refusals:** every refusal a Player or Viewer can meet is milestone 3's or section 5.13's, each deciding on rows the asker reads.

**How a change reaches a device (D-261206-10).** Milestone 4 pushes nothing, as milestones 2 and 3 do not. A reader's device reads again when it moves within the campaign, when its tab is shown again, and at each page it opens, so a share shows there and a hide takes the page away at the next of those. Milestone 5's WebSocket delivers a change at once with its notice, and milestone 6's player home lists it under **New for you**.

**How a route that skips the projection is caught.** Three tests, section 12's Projection, Twins and Route catalog rows. Milestone 3's source test grows to every content column and table of this note, so no server file but `project.ts` reads a title, body, field value, reader list, history row, secret or true value for an answer. Its allowlist names the reads a write may make for its own decisions and no more: `server/audiences/` reading an audience and its readers to write history, `storedFields()` and the link sync reading what a write changes, and in 4c the split reading the secrets a save keeps (OPUS-14). The twin test runs every catalog route for every viewer against two databases that differ only in rows that viewer cannot read and requires the same status, body, headers and rate-limit spend. The route catalog test reads every route Fastify registers and fails when one is in neither the twin test's catalog nor the list of routes that carry no page content, so a new route is tested or the suite fails (OPUS-21).

### 5.4 Preview as

**Preview as…** in a DM's page menu lists each Player by display name and **A Viewer** ("What the party sees"). Choosing one puts the tab in preview: a banner across the campaign's screens reads "Previewing as Bree. This is exactly what Bree sees. Editing is off while you preview" with **Back to DM view**, and every read the page, the lists, the index's counts, previews and **Linked from** make carries `x-hoard-preview`. The banner says "Previewing as a Viewer. This is exactly what the party sees. ..." for a Viewer. The editor, the menus that change anything, Trash, Members and **Who knows what** are hidden while it lasts, the page draws read only, and nothing waiting on the device sends. The preview lives in the tab's memory, so a reload or **Back to DM view** ends it, and a tab never starts in one. Entering and leaving it start a new read generation in the tab, as a role change does, so an answer to a read sent before the switch is dropped (OPUS-24). Only the read helpers send the header, and the device copies' sender and every queued write wait while a preview lasts, so no copy or write meets `400 previewing` (OPUS-13). A previewed answer updates only the preview's view: the tab's role, its handling of a role change, `stuck` marks and D-261206-42's deletion read only answers sent without the header, and the page screen neither takes up nor writes a device copy while a preview lasts (OPUS-27).

The server runs a previewed read on the same route and through the same `project.ts` as Bree's own device would, in one transaction begun `read only` at read committed, as Bree's own reads run (D-261206-37): `requireMember()` as the DM, a non-DM answering `403 dm_only`, a check that the account is a Player of the campaign (`409 not_a_player` otherwise, which the DM reads in Members), then `hoard.preview` set for the rest of it. Every output then comes from the viewer (D-261206-36): `canEdit` false with no `bodyRev` or other writer's field, the audience output shaped by `hoard_viewer_role()`, `trash` by O, the link map and lists under R, and the campaign's answer with the viewer's `role` and `onlyMePages: 0`, since a preview never reads only-me pages. So the answer is Bree's own projection without her only-me pages, which section 12's Preview row checks field by field for every random campaign, every field but `onlyMePages`. A write route that meets the header answers `400 previewing`, and the read-only transaction refuses any statement that writes.

### 5.5 A page's history and Who knows what

The panel's **Who sees this** shows a DM the page's audience and its history, newest first: "Shared with the party · Dec 6, 9:41 pm · Corin", "Hidden from Bree · Dec 7 · Bree may remember", up to 500 changes. **Who knows what** (D-261206-16, D-261206-39), in the index below Members for DMs, lists each Player, then **The party** for what every Player and Viewer reads. Opening one lists what that member reads now, from the current audiences, reader lists and trash, never from history, each with the date of the change that gave it, "Mira Vell · Shared with Bree · Dec 4" or "The Docks · Shared with the party · Dec 2", or "Shared before the history kept" once that change was trimmed from the page's 500 or the campaign's allowance. Then it lists what they read before and no longer do, from history, "Ledger · Hidden from Bree · Dec 5 · may remember", with **Share again**. Both come 100 at a time, newest first. A change to the party counts for every Player and Viewer, those who joined later included, since they read it now, and a Player's list names their own changes and the party's, so a DM sees at a glance what Bree alone knows. It reads as the DM, under the policies, and in 4c it lists secrets, real names and field values with their pages.

### 5.6 Duplicate

**Duplicate**, in the page's menu for a writer, makes a new page of the maker's narrowest audience, `dms` for a DM and `author` for a Player, and a copy of an only-me page stays `author` with the same owner, so a promoted DM's private page stays private (OPUS-17). It takes **New page**'s path: the route steps, cap, daily budget, byte budget and free-disk check of the copy's audience (milestone 3 section 5.2). Its title is the writer's title with " (copy)", the title cut to fit 80 code points, its type the same, its body the source's with a new handle for each link, and its page-wide fields with new handles for pages fields. Every copied link, in the body or a pages field, gets a `page_links` row of the copy under its new handle: one whose target its writer reads keeps that target, and any other, its target deleted for good or one the writer cannot read, gets a dead row, its target null, with the source row's label in 4c. So every handle in a copy has a row, its labels are the source's already-safe ones, and its later saves keep them (D-261206-48, OPUS-35). It has no readers, no history and no detached links. In 4c each secret and each true value is copied with a new ID and audience `dms`, the alias stays the alias, and no reveal is copied (D-261206-17). The route logs `page duplicated` and the new page opens.

### 5.7 Device copies, held names and offline saves

Only a writer keeps a copy, and a Player writes only their own pages, so sharing and hiding change no Player's copies. A DM's copy of a DM page meets a narrowing of their own role: a removal answers `404`, which deletes it as milestone 3 does, and a demotion to Player answers the page read only, which in milestone 4 keeps milestone 3's "You can't edit this page any more" with **Copy my text**, as the assurance case's "keeps the reader's own text, read only" says. In 4c an account that stops being a DM loses every copy it keeps of a DM page, whatever the copy holds, since text another DM moved into a secret after the copy was made carries no mark of it (D-261206-42). Each copy records whether it was written for a DM page, and the page screen, the background sender, a pending save, held property writes and every other tab delete such copies at their next read of the campaign or the page, with "You're not a DM here any more, so your unsaved changes to this page were deleted from this device." Copies of the account's own only-me pages stay, and the assurance case's sentence then covers those alone. A secret moved by a DM's edit moves in the copy's document, which the next save sends whole, and a copy built on an older revision meets milestone 3's conflict. In 4c a background send that meets `link_refused` for a mention no longer turns it into plain text: the copy waits, marked, until the DM opens the page and decides (section 5.11, D-261206-46). Held names and offline property writes work as milestone 3 built them, with M4-HELD-CROSS-TAB's fix: `EpochKeeper.heard()` tells its listeners of a loss it sees while this tab holds no epoch, so a name held before the tab adopted its epoch, and the module's held names map, go when another tab's sign-out is refused (D-261206-29).

### 5.8 Other names across writers

M4-NAMES-BASE closes the loss D-261202-41 accepted (D-261206-28). A write of Other names carries `otherNamesBase`, the list the screen last read. Under the page's row lock, a stored list equal to the base is written over, one equal to the sent list answers `200` with no write, and any other answers `409 names_changed` with the stored list. The page's store then applies this screen's edits since the base (`namesEdits(base, intended)`) once to the stored list, in order, adds and removes by `matchKey()`, cut to 10, and sends again. A second `names_changed` shows the stored list with "Other names changed on another device. Check them, then add yours again." A device copy's list carries its base too, so a replay after another device's change merges rather than writes over. In 4c a true Other names list takes `trueNamesBase` the same way.

### 5.9 Secrets (4c)

**The DM's document.** A DM edits a page with its secrets in one editor and one document: the body's top-level blocks with each secret as a `secret` node among them, `{type: "secret", attrs: {id}, content: block+}`, allowed only at the top level and holding no secret. The save sends that document whole, as milestone 3's does, with its base revision, so one compare-and-set covers the body and every secret, and `body_rev` counts both, which only writers see. A reader's device never holds this document.

**The split.** `checkBody()` checks the whole document first: at most 512 KiB, 100 secrets, 64 KiB of JSON for each secret's content and 500 handles across it, with milestone 3's depth and node bounds counted inside each secret as in the body. Then the server walks the top level once: each block goes to the public body, and each secret records its `at`, the number of public blocks before it, and its `place`, the number of secrets already at that index. The public body, an empty paragraph when none is left, and each secret's body pass `checkBody()` again on their own. In the save's transaction, after milestone 3's steps and the page's lock, the server first sets every generated label in the public body and each secret (section 5.11, D-261206-46), then checks the public body, each secret and the whole document against their limits again, since a label it sets can be longer than the one sent, and answers `400 page_too_big` for any past them (M4-SEC-15, D-261206-47). So every write below stores the server's labels within the bounds. A secret already stored has its body, `at`, `place` and anchor updated, its `updated_at` raised when its body or its `at` changes, its place among the blocks its readers read, and never for its audience or because other secrets came, went or moved around it and changed its `place` (M4D-ASTRA-07, M4-SEC-12). Two secrets that share an `at` before and after the save and whose order it swapped get a `secret_order_changes` row for the pair, stamped now, and a pair that no longer shares an `at` loses its row, since the secret that moved has a newer time of its own. So a swap moves a reader's page time only when that reader reads both secrets (section 5.3). A page holds at most 4,950 pairs, one for each two of its 100 secrets, each counted 64 bytes. A new ID is a new secret, audience `dms`, and must be a UUID version 4, which the editor makes with `crypto.randomUUID()` (OPUS-23). A stored secret the document does not hold stays, at its old index cut to the body's length and after the others there, unless the save names it in `deleted`, so no save, a stale or broken one included, deletes a secret by leaving it out (D-261206-20). Under the page's lock the server then checks the state the save leaves, its submitted, kept and deleted secrets together: 100 secrets, 512 KiB in all and 500 handles unique across the page, so saves that keep leaving out the secrets they replace cannot grow past the bounds (M4D-ASTRA-05). The server then builds `body_ydoc` (D-261206-19) from that public body with `y-prosemirror` and writes each anchor, `Y.createRelativePositionFromTypeIndex(fragment, at, -1)`, encoded, so the JSON, `body_ydoc` and the anchors hold the same text on both paths that write them, a save and the rewrite of section 5.11, since a widening writes no text (M4-SEC-11). `pages.updated_at` rises only when the public body changed. The link sync then runs per source, the body and each secret. A deleted secret's links go with it through their foreign key, and **Undo** brings them back as new links, the editor sending their targets in `newLinks` as a paste does (OPUS-19).

**How a secret moves.** In this milestone only DMs write DM pages, and a DM's document holds every secret, so a secret moves as any block moves in the editor and each save stores where it is: text typed around it pushes it along, and deleting the blocks around it leaves it where they were. The anchors are written for milestone 5, which keeps `body_ydoc` as the body's Yjs document. There a writer who cannot see a secret, as a player on a party page in milestone 6, deletes text through Yjs, and an anchor whose block is deleted resolves to that block's place, the nearest position left, as the probe showed (Appendix A). A secret is deleted only by **Delete secret** on it (D-261206-31), which asks "Delete this secret? Its reveal history goes with it." and puts its ID in the next save's `deleted`, and the editor refuses any other step that would remove a secret node. **Undo** puts it back as a new secret with the same body, only you.

**What a reader receives.** The page answer carries the public body and `secrets`, those the viewer reads, ordered by `at`, then `place`, each with its `at`, its body and its `updatedAt`, never its `place`. The client splices each in at its index. A secret the viewer cannot read leaves no gap, no index left out and no count: `at` counts public blocks only, and the order says nothing of secrets between. The DM receives every secret with its audience and readers. A secret revealed to the party reads to the party as ordinary text, and one shared with chosen players shows each of them a blue dashed border with "Shared with you" (D-261206-21). Previews take their excerpt from the viewer's spliced document, and **Linked from** reads a link inside a secret only for its readers.

**Writing secrets.** **Add a secret**, in the last row, adds an empty secret after the last block with the cursor in it. `/secret` adds one after the block holding the cursor's top-level block. **Make secret**, in the formatting bar while text is selected, moves the top-level blocks the selection touches into a new secret, a list or a table moved whole, since a list split around a secret leaves its readers a seam, two lists or a skipped number (D-261206-41). A secret only the DMs read has an amber dashed border labeled **Only you**, one shared with chosen players a blue one labeled **Shared with Bree**, and one the party reads a plain border labeled **The party sees this**, each with **Reveal…** and the secret's menu. A secret whose audience reaches past the page's readers says so: "Bree sees this once Bree can read the page."

### 5.10 Alias names and DM-only field values (4c)

**An alias.** **Use an alias**, in a DM's **Who sees this**, asks for the title players see. The properties route, given `alias`, makes the page's current title the true value of `title`, audience `dms`, with its keys, makes the alias the page row's title and keys, and in the same transaction rewrites every stored label that links to the page (section 5.11), logging `alias set`. The step is refused whole when a rewritten source would pass a document limit or the DMs' budget, with words of its own (Appendix C, D-261206-47), while hiding the page itself is never refused (OPUS-32). Everyone but the DMs then reads the alias, those who read the page already included, and the step says "Players who read Mira Vell see The Harbormaster from now on. Anyone who already read her name may remember it." (D-261206-23). A DM's heading shows the real name, and changing it changes the true value, with a chip **Players see The Harbormaster**. **Remove alias** gives the page its real name back, as a reveal to every reader of the page with its history row, after a step that says so when anyone but the DMs reads it. Revealing the real name to the party widens the true value's audience and keeps the alias, so every reader reads the real name while **Hide again** and **Undo** narrow it back to the alias with nothing to rebuild (D-261206-40).

**A DM-only value.** Each field of a DM's page offers **Add a value only you see**, which writes the field's true value, audience `dms`, beside or instead of the page-wide one: Status Alive for the party, Dead for the DMs, or a Location only the DMs read. The panel shows the DM both, "Status: Alive · Only you: Dead". A field with only a true value shows to its readers alone, its label included. A reveal widens the true value's audience and keeps the page-wide value, so after a reveal to the party every reader reads the true value, and **Hide again** and **Undo** narrow it back with nothing to rebuild (D-261206-40).

**Per viewer.** Every title, Status mark, Other name and field value in any answer is the viewer's: the true value when R reads it, else the page-wide one, in SQL as `coalesce` over a join the policies filter. So the Status mark follows the value each reader sees, a death the DM keeps secret marks nothing for players, and the menu's matches read title keys and Other names keys from the page row, `page_fields` and readable true values alone, so a real name or a hidden Other name never matches for a reader who sees the alias. A list's name order and cursor use the viewer's title. Changing a true value raises its own `updated_at`, never the page's.

### 5.11 Names in text (4c)

**Labels belong to the server (D-261206-46).** A mention's text and a pages field entry's text are generated labels, which every reader of the source receives, so no client sets one. Each link row of a mention or a pages field entry keeps its label in `page_links.label`. On every save, from any editor, device copy or retry, and on every properties write of a pages field, the server sets each generated label itself before it checks or stores anything: a handle the page already stores, attached or detached, takes its row's label, which stays right after the target is deleted for good, and a new handle whose target the writer reads takes the target's page-wide Other name that equals the sent text by `matchKey()`, else its page row title, so a name picked from the menu stays as chosen, as milestone 3 promised (D-261206-49, OPUS-38). Any other mention handle, one with no row of the page, answers `400 link_refused`, where milestone 3 kept it as a dead link with the client's text. **Duplicate** gives every copied link a row (section 5.6), and 4c's run gives each rowless mention already stored a dead row labeled with its stored text (Appendix K), so no stored page meets this refusal. Neither the editor nor a device copy turns a refused mention into plain text: the editor holds the save with "A link here points to a page that isn't available, so your changes aren't saved. Remove the link to save them." and **Remove link**, which deletes the mention, and a copy waits, marked, as milestone 3's refused copies do, until the DM decides. A page link's text was typed, so it still becomes plain text as in milestone 3, and typed text stays as typed, under the plain-text rule, which the v1 spoiler check covers.

**Hiding a name (D-261206-43).** A text written before an alias would still name the real name to a member who joins, rejoins or is promoted later, and to every reader of a source once a party page with an alias is hidden again. So a write that hides a name, setting or changing an alias or a true Other names list, sets the label of every link row that targets the page, attached or detached, to its page-wide title in the same transaction, and with it each mention's text and each pages field entry's in every source's body, secrets, fields and true values, raising no revision and no `updated_at`. A stored label is then always a page-wide name of its target, its title or a page-wide Other name, never a name held in `page_true_values`, whatever that row's audience, so **Hide again** of a revealed real name needs no rewrite (OPUS-31). A source with secrets gets its `body_ydoc` and anchors built again, and every link row of each source its sentence and `sentence_marks`, since a sentence carries its neighbors' labels, so a row stored before 4c gets its marks then (M4-SEC-10). An only-me page is left as it is: only its author reads it, who wrote the label while reading that name, and the DM's transaction cannot write it. The step takes the campaign's lock exclusively, in place of the properties route's shared mode, as a role change does, so every write in flight finishes first. Its fan-out is at most the campaign's DM pages, `PAGES_PER_CAMPAIGN`, 5,000 by default, taken 100 sources at a time in the one transaction, and Appendix A bounds its time. Each rewritten source is checked as a save is, its public body, each secret and its whole document against their limits, and its bytes, its link rows' labels included, detached ones too, against the DMs' budget and the free-disk stop. Any source past one refuses the whole step, so no alias is stored half applied or oversized and no label is cut to fit (M4D-ASTRA-13, D-261206-47). The `names:hide` limit of section 7 bounds how often a DM can hold the campaign's writes.

**Per viewer.** `project.ts` still rewrites, before any answer leaves the server, every mention's text, every pages field entry's text, the hover excerpt and each **Linked from** sentence to the title the viewer reads for each target they read, the alias or the real name once it was revealed to them, using `sentence_marks` to reach the other mentions in a sentence (D-261206-35). A target the viewer cannot read shows its stored label, and a row whose marks are null its stored labels, all page-wide names (OPUS-28, M4D-ASTRA-10). A widening writes no text, since every stored label is already the server's. Milestone 5 turns the rewrite into an update of each live document and retires the read-time rewrite (Appendix H).

### 5.12 Reveals of secrets, names and values (4c)

**Reveal…** on a secret, on the alias chip and on a field's true value opens the same panel as a page's: **The party** or **Chosen players**, the line of section 5.2, **Reveal now** and **Cancel**, and **Save for Session 12** from milestone 7. **Hide again** narrows with its own words, on the true value's row for a real name or a value (D-261206-40). The audience route takes `item` (`{page}`, `{secret: id}`, `{title}` or `{field: key}`) and runs the steps of section 5.2 on that row, under the page's row lock, recording `item`, `secret_id` or `field_key` in history. A reveal to someone who cannot yet read the page says "Bree can't read this page yet, so Bree sees this once you share the page." The chips under a DM's title count by audience: "1 secret only you see", "2 shared with Bree", "Real name only you see", "1 value only you see". **Who knows what** and each item's history read the same rows. An audience change, of a page, a secret or a true value, never moves a content time, so a reader's answer stays the same when only a co-reader is added or removed (D-261206-14, M4-SEC-12). A reveal reaches its new reader as new content in their answer, from milestone 5 through its notice and from milestone 6 under **New for you**.

### 5.13 Same answers

[Appendix J](#appendix-j-same-answers) lists, flow by flow, what answers the same whatever rows the asker cannot read, and how. Every refusal of this note's routes reaches a DM, who reads every row it decides on, or a writer on their own audience.

## 6. Locks and races

1. The audience route, **Duplicate** and, in 4c, the save with secrets keep milestone 3's lock order: budget locks, the campaign's lock in shared mode, the cap's lock for a new page, then rows: a page's, then its campaign's `history_bytes` row, then history rows, then its audience's `page_bytes` row. Role changes, removals, leaves and archives take the campaign's lock exclusively, so a reader checked under the shared lock stays a Player until the change commits, and `hoard_forget_reader()` runs inside the membership change, after every share that started before it. In 4c a write that hides a name takes the campaign's lock exclusively in place of shared mode, never after it, since two DMs who each held it shared and then asked for it exclusively would deadlock, so it rewrites while no other write of the campaign runs (section 5.11).
2. An audience change and a body save on one page serialize on its row (`for no key update`). A change of audience touches neither `body_rev` nor `updated_at`, so an open editor's next save neither conflicts with it nor undoes it. In 4c a secret's or a true value's audience change touches no `updated_at` either, and locks the page's row first, then its own, as a save does, so the two never deadlock.
3. **Duplicate** reads its source `for share` after its cap's lock, so the copy's body, fields and links come from one state of the page while a save of it waits.
4. A previewed read is one `read only` transaction at read committed, as the player's own reads are, so the viewer functions see a demotion committed mid-request from the next statement on, which a two-connection test interleaves (D-261206-37).
5. A names write compares its base under the page's row lock, so two writes from one base make one write and one `409 names_changed`.
6. A history row's `seq` is one past its page's highest, read under the page's row lock, so replay and the trim follow the order in which the changes took that lock, whatever order they began in, and `at` is `clock_timestamp()` after the lock, for display (OPUS-30, M4-SEC-14). Every path that touches history takes rule 1's order: the campaign's lock, the page's row, the campaign's `history_bytes` row, then history rows (M4D-ASTRA-11, M4-SEC-04). An audience change's trigger locks `history_bytes` after the page's row. **Delete now**, and a save whose `deleted` names a secret, lock `history_bytes` after the page's row and before their delete cascades into history, through `hoard_lock_history()`, a definer trigger before each delete on `pages` and `page_secrets` that locks that row and nothing else, since the app's role holds no privilege there and the after-delete trigger comes too late (M4D-ASTRA-16). The purge and a campaign's deletion hold the campaign's lock exclusively, and **Delete account** locks every campaign whose rows its cascade writes, which `hoard_named_campaigns()` now finds through `reveals.by_id` too, so clearing a former DM's name from history runs under that lock (OPUS-34). `hoard_trim_history()` adds the new row's bytes, deletes the page's changes past its newest 500 by `seq`, then while the campaign is past 32 MiB deletes its oldest by `at`, waiting for any row it meets, never skipping one. Every other transaction that holds a history row of the campaign holds its `history_bytes` row or its exclusive lock, so the trim waits only at that row, and a holder that rolls back leaves its rows for the trim to delete. A delete trigger subtracts every deleted row's bytes. So at every commit a page holds at most 500 changes and a campaign at most 32 MiB of history, and the purge trims nothing (D-261206-38, D-261206-44).

Milestone 3's randomized saves test grows to shares, hides, Undo, previews and membership changes over two app instances, and checks after every commit that each page's audience and readers equal the replay of its history by `seq` with departed and demoted players taken out, that each campaign's `history_bytes` equals the sum of its rows' counted bytes and stays within 32 MiB, that every `readers` holds only current Players, that each page's `text_bytes` equals `hoard_page_bytes()` and each `page_bytes` row its audience's sum, and that no answer to any member carries a page outside the model. In 4c it adds saves with secrets and `deleted`, secret and true value audience changes, and checks that a stored secret goes only through `deleted` or its page and that every anchor resolves in `body_ydoc` to its `at`.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| A reader list | The campaign's Players, 500 at most, the largest `MEMBERS_PER_CAMPAIGN` allows | `409 readers_changed` for an ID that is not a Player |
| History | The newest 500 changes a page, and 32 MiB a campaign, each change counted 256 bytes and 16 for each reader ID, outside every page budget (D-261206-44) | The change that makes a page's 501st deletes its oldest, and one that takes the campaign past 32 MiB deletes the campaign's oldest until it fits, in its own transaction. Never refused. 32 MiB holds about 130,000 changes with no reader IDs, or about 18,000 with 49 on each side, so a large campaign keeps fewer than 500 a page. Only "may remember" entries age out: **Who knows what** still lists current access exactly (D-261206-39) |
| Audience changes | `page:writes`, 120 a minute per session | `429 rate_limited` |
| **Duplicate** | New page's cap, daily budget, byte budget and free disk | milestone 3's `409 page_limit`, `429`, `409 page_space`, `507 storage_full` |
| **Who knows what** | 100 entries a request | `after` |
| Secrets (4c) | 100 a page, 64 KiB of JSON each, the DM's document 512 KiB, the public body 256 KiB, 500 handles across them all, each checked on the state a save leaves (M4D-ASTRA-05) | `400 page_too_big` for a size, `400 invalid_body` for the rest |
| A save's request (4c) | 768 KiB | `413 bad_request` |
| True values (4c) | One for the title and one for each field, each within its field's bounds | `400 invalid_body` |
| Order changes (4c) | One for each two secrets of a page, 4,950 at most, 64 bytes each | Kept by the save, never refused |
| Hiding a name (4c) | `names:hide`, 20 an hour per account, beside `page:writes`, since each holds the campaign's writes while it rewrites | `429 rate_limited` |

**Caps and budgets (D-261206-8, D-261206-26, D-261206-44).** Milestone 3's code chose a DM page's cap and budget by `audience = 'dms'`, which a shared page would leave: `createPage()`'s count and `capOf()` in `server/pages/pages.ts`. Both now read `owner_id is null`, as the trigger on `pages` already does, so a page counts against the DMs' cap and budget whatever its audience, and a test that shares pages at the cap kills either mutant. Every row 4c adds, a secret, a true value, an order change, `body_ydoc` and each link row's label, a detached row's included, is written by DMs on a DM's page and counts in that page's `text_bytes`, so against `PAGE_BYTES_DMS`, which every DM reads whole. `body_ydoc` takes about 0.9 bytes for each byte of the body's JSON (Appendix A), so a page with secrets counts its body about twice. History counts against none of them: it has an allowance of its own, 32 MiB a campaign, kept by its trigger (section 6, rule 6), so the bound holds at every commit and no audience change waits for space. Charging history to the DMs' budget with narrowings exempt cannot bound it: a DM who fills the budget, then hides 5,000 pages from 49 players one at a time, adds about 243 MiB past it (M4-SEC-04, D-261206-44). A narrowing skips the free-disk stop too, while a widening meets it. A save's growth, the free-disk check and the alias check of D-261206-47 count labels the same way, so an alias that grows only detached labels meets the budget and the stop (M4D-ASTRA-17, M4-SEC-16). 4c's run counts every stored label once and records totals past a budget, which then refuses only growth (Appendix K). So at the defaults a campaign's page text is at most 456 MiB and its history 32 MiB, 488 MiB, which leaves 536 MiB of the 1 GiB for milestone 4b's images, and docs/operations.md's sum gains the 32 MiB. Both numbers hold for a campaign within its budgets: one whose total already sat past a budget when 4c's run recounted it, or when the server's owner lowered a budget, keeps what it holds and refuses only growth, so its page text can sit above 456 MiB, and its images then meet the 1 GiB with less than 536 MiB left, until its pages shrink (M4D-ASTRA-18).

**A Player's cap (D-261206-30).** OPUS-11's test needs a Player who reads another owner's page. Neither milestone lets one: a shared page has no owner, and a Player's pages stay only me. So the test stays with milestone 6, as milestone 3's Appendix H says, and section 12's Sharing row checks that a Player who reads shared DM pages still counts only their own toward their cap.

## 8. Screens

They follow ux-pass.md section 2 and milestones 2 and 3: one crest-yellow action per area, phones first, 44 px targets and 16 px fields, labels that never wrap, chip rows that scroll sideways, and every audience in words with its color and icon. [Appendix C](#appendix-c-screen-states-and-words) gives each state's words.

- **The chips under the title:** for a DM the audience chip as a button, and in 4c the counts of secrets, values and a hidden real name by audience. For a Player and a Viewer the chip as words, and nothing about what they do not read.
- **The audience picker** (a sheet on a phone, a popover from 1,024 px): the three audiences, the Players to tick, the line for a widening or a narrowing, **Share** or **Hide again**, **Cancel**, and for a DM the page's history below. It is the **Reveal…** panel of every item in 4c (D-261206-33).
- **The page's menu:** **Preview as…**, **Duplicate**, **Change type** and **Delete page** for a DM, **Duplicate**, **Change type** and **Delete page** for a Player's own page.
- **The preview banner,** fixed under the header on every campaign screen while it lasts, with **Back to DM view**, and the **Preview as** list.
- **Who knows what,** in the index for DMs, below Members: the members, then one member's changes.
- **A shared page read by a Player or a Viewer:** the read-only body, the panel without empty fields, the chip as words.
- **In 4c:** secret blocks with their borders, labels, **Reveal…** and menus, **Add a secret** in the last row, `/secret`, **Make secret** in the bar, **Use an alias** and **Remove alias**, **Add a value only you see**, and the panel's two values.

The browser tests take each new screen and state at 320, 360, 390 and 768 px and at 1,280 px, with an 80-character title, a 40-character display name and five chosen players, and fail on sideways overflow and a wrapped label.

## 9. Logs

Every event is one info line with IDs only, after its transaction commits ([Appendix E](#appendix-e-log-lines)): an audience change with its item, the audiences before and after and the number of readers, a duplicate, and in 4c an alias set, with the number of sources it rewrote, or removed. A preview, a history read and **Who knows what** write nothing, and a save still writes no line. No line holds a title, an alias, a real name, a field value, a secret's text or a reader's display name. The log canaries add an alias, a real name, a DM-only value and a secret's text through every route.

## 10. Where the code comes from

**From RaccoonVTT at `282963d130ec`:** no file. Its model is followed as a pattern: one projection per viewer that every read path takes (`shared/project.ts`), a viewer that owns nothing for what the party sees (`server/http/playerView.ts`'s table display, here the `party` preview), and the twin test that drives two rooms differing only in what a player cannot see and checks the player's frames stay equal (`server/rooms/previews.twin.test.ts`, `previews.random.itest.ts`).

**New in milestone 4:** the viewer functions, `hoard_owns_only_me()`, `hoard_forget_reader()`, the `reveals` table and policies, `history_bytes` with `hoard_trim_history()`, its delete trigger and `hoard_lock_history()`, `server/audiences/`, the projection's audience output, history and **Who knows what** in `project.ts`, the preview's transaction in `server/campaigns/scope.ts`, the routes, the audience chip, picker, banner and screens, and the route catalog with the twin and canary tests.

**New in milestone 4c:** the tables, the secret node in `shared/editor/`, the split and the anchors in `server/pages/secrets.ts`, true values in `server/pages/pages.ts` and `project.ts`, names in text in `server/pages/links.ts`, and the editor's secret blocks. Its dependencies, on the server only, since the client keeps sending JSON until milestone 5: `yjs` 13.6.33 (published 2026-09-23), `y-prosemirror` 1.3.7 (2025-07-03) and its peer `y-protocols` 1.0.6, each pinned exactly under `minimumReleaseAge`, with `lib0` in the lockfile. RaccoonVTT has none of them. Appendix A's probe loaded them under Node with no DOM.

## 11. Hooks for later milestones

[Appendix H](#appendix-h-hooks-for-later-milestones) says where images, co-editing, players' audiences and party pages, sessions, search, export and the v1 features hook into this note.

## 12. Tests

Milestone 3's suites and file names. Rows marked 4c belong to milestone 4c's commits.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 3's (`server/fixtures/schema-m3.sql`), the format stays 1, and the checks refuse an `author` page with readers, a `chosen` one without, readers on `dms` or `party`, 501 readers, a history row of another campaign's page and two rows of one page with one `seq`. 4c: once to milestone 4's, and the checks of Appendix K's tables, a pair of secrets out of order among them, the run's dead row, labeled with its stored text, for each rowless mention a stored body holds, whose page then saves (OPUS-35), and the run's recount of labels on a campaign whose budget is already full recording its totals and refusing only the next growing write (M4-SEC-16) | integration |
| Migration | A milestone 3 database with DM and only-me pages, fields and links in two campaigns: after the run, every member, a departed one included, reads exactly the pages, fields and links they read before, and an old build's schema run afterwards gives a `party` page to no one | integration |
| Catalog and no scope | `reveals` and `history_bytes`, and in 4c `page_secrets`, `page_true_values` and `secret_order_changes`, in `rls.itest.ts`, the viewer functions, `hoard_owns_only_me()`, `hoard_forget_reader()`, `hoard_trim_history()` and `hoard_lock_history()` checked as every definer is, each trigger attached to a temporary copy of its table refused, `hoard_lock_history()` returning no counter value, the app's role refused any privilege on `history_bytes` and any delete on `reveals` (OPUS-25), no scope reading none of the new rows, and the policy-text test finding W on `owner_id is null` in every write policy, `CAN_EDIT` equal to it, and no viewer function in any insert, update or delete policy (OPUS-3, OPUS-14) | integration |
| Page access | Random campaigns, roles, role changes, removals, rejoins, hand-overs, archives, trash states and pages of every audience against a model: R, O and W for every role, a Player and a Viewer writing nothing shared, the column grants refusing a DM's page made `author` and a Player's widened, a preview setting read as no one unless the actor is a DM, a DM who owns no only-me page there refused one while a promoted DM's **Duplicate** of their own passes (D-261206-45), and after every step every reader list holding only current Players, an emptied `chosen` read as `dms` | property, integration |
| Projection | From commit 1, grown in each commit: every output of `project.ts` for every viewer, each member, each Player previewed and the party, equals an independent model's, and a change confined to rows a viewer cannot read changes none of that viewer's outputs. 4c adds secrets, true values, the viewer's titles, Status marks and Other names, and `updatedAt` from readable parts and readable order changes | property, integration |
| Twins | Commit 2's harness, seeded through `ownerPool()`: every route in the catalog, for every viewer, against two databases that differ only in rows that viewer cannot read, giving the same status, body and headers but `Date` and the same spend against every rate limit, with RaccoonVTT's twin pattern (OPUS-22, OPUS-23) | property, integration |
| Route catalog | Every route Fastify registers is in the twin test's catalog or on a list of routes that carry no page content, static files and account routes among them, each with its reason, so a new route anywhere fails until it is placed (OPUS-21) | integration |
| Canaries | Hidden titles, bodies, field values, sentences, reader IDs and history, and in 4c secret text, aliases' real names and DM-only values, in rows each viewer cannot read, found in no answer of any catalog route for that viewer. In 4c, a member who joins, rejoins or is promoted after an alias, and every reader of a source after a party page with an alias is hidden again, reads no real name in any body, pages field, excerpt, sentence or `body_ydoc`, nor does any reader after a party reveal of the real name, a DM's save and **Hide again** followed by the target hidden (D-261206-35, D-261206-43, OPUS-31) | integration |
| Sharing | The audience route as each role and another campaign's member, a widening, a narrowing, both, the same audience twice writing one change, `readers_changed`, an archive, **Undo**, the DMs' cap and budget counting shared pages, a Player who reads shared pages counting only their own (D-261206-8, D-261206-30), as the app's role, a page below 500 changes trimming nothing, the 501st change deleting the oldest in its own transaction and a direct delete of a history row refused (OPUS-25), each row counting its reader lists at 500 readers each toward the campaign's 32 MiB and never toward `PAGE_BYTES_DMS`, narrowing at the full allowance across many pages deleting the campaign's oldest changes while every member's current access stays as it was, two changes that begin and take the page's lock in opposite orders replayed in lock order by `seq` (M4-SEC-14), with two connections a share at the full allowance waiting on a **Delete now** that holds history rows and rolls back, with no later write, and committing within 32 MiB, **Delete account** racing a share, and a secret's deletion that rolls back (M4D-ASTRA-11, M4-SEC-04), and as the app's role **Delete now** and a save that deletes a secret each racing an audience change, the before-delete trigger taking `history_bytes` first (M4D-ASTRA-16), and narrowing passing with the DMs' budget full and the free-disk stop on while a widening meets the stop (D-261206-38, D-261206-44) | integration |
| Read only | A Viewer meets `403 read_only` at every write route whatever the page. A Player meets it at every write route of a page they read, a party page's body save included, before its applied-save check and `whyNotSaved()` (OPUS-26), trash, restore, **Delete now**, the audience route and **Duplicate** included, with no `bodyRev` in any refusal and nothing of the page's body, fields, links, audience or history changed, and meets `404 not_found` at a page they cannot read, while a DM's save already applied still answers `200` in an archived campaign and one not applied `409 campaign_archived`, as `pageBody.itest.ts` checks today (SEC-03, OPUS-4, OPUS-8) | integration |
| Trash | A shared page in the trash answers a Player and a Viewer `404`, leaves their lists, counts and menu, and stays out of their trash, while the DMs' trash is unchanged | integration |
| Members | Leave, removal, each role change, hand-over, rejoin and account deletion take the account out of every reader list in the same transaction, write no history, raise no `updated_at`, a campaign deleted with chosen pages leaves no row, a share waiting for the lock is refused after a removal (OPUS-9), and **Delete account** of a former DM named only in history locks that campaign and clears `by_id` while a share there waits (OPUS-34), with `hoard_named_campaigns()`'s self, other-account and no-scope tests extended to an account named only in history, which only the account itself and the owner learn of (M4D-ASTRA-15) | integration, property |
| Preview | For every random campaign, a preview as each Player equals that Player's own answers through every previewable route, field by field, without their only-me pages, `onlyMePages` alone apart, and as `party` a Viewer's, `canEdit` false and no `bodyRev` included (D-261206-36). A non-DM's header answers `403 dm_only`, an upper-case ID reads as its lower-case form, the header at any other route `400 previewing`, a Player removed `409 not_a_player`, and a write inside the transaction fails. Two connections interleave a demotion between a preview's statements, and the next reads nothing (D-261206-37). A DM's answer that lands after a preview starts, and a preview's that lands after it ends, are dropped, and no copy or queued write is sent while it lasts (OPUS-13, OPUS-24) | property, integration, browser |
| History and Who knows what | Each change's row, DMs alone reading them, a member's current access in **Who knows what** equal to the model's for every member of random campaigns, the party's changes counted for a Player who joined later, a still-shared item whose sharing change was trimmed or taken by the allowance listed with its label, and **Share again** (D-261206-39, OPUS-20) | integration, property |
| Duplicate | A narrow copy with new handles and a row for each, readable targets linked, a target deleted for good and one the copier cannot read each a dead row, then a save of the copy's body and a write of its pages field passing with those rows kept (OPUS-35), page-wide fields, no readers or history, its cap, budgets and disk, a save to the source while it copies, and an only-me page's copy staying `author` with the same owner, a promoted DM's included (OPUS-17). 4c: secrets and true values copied as only you, the alias kept, each dead row carrying the source row's label (D-261206-48) | integration |
| Names base | A stored list equal to the base written, equal to the sent list unwritten, any other `409 names_changed`, the store's one merge and its second refusal, and a copy's replay after another device's change merging, with a two-device model test | integration, property |
| Held names across tabs | A name held before a tab adopts its epoch goes when another tab's sign-out is refused, in the store and the module's map (M4-HELD-CROSS-TAB) | unit, browser |
| Device copies | A DM demoted to Player keeps a copy of a shared page read only, and one removed loses it. A DM with a kept copy enters and leaves a preview, in 4 and 4c, and the copy, its `stuck` marks and the tab's role stay as they were (OPUS-27). 4c: an account that stops being a DM loses every copy of a DM page, a plain one another DM's secret made stale included, through the page screen, the background sender, a pending save, held property writes and another tab, and keeps its own only-me pages' copies (D-261206-42). 4c: a copy whose send meets `link_refused` for a mention keeps it as a mention, waits marked and is never turned into text (D-261206-46) | unit, browser |
| Secrets (4c) | Random DM documents with secrets split and spliced back equal to themselves, a reader's spliced document equal to the DM's without the secrets they cannot read, no `place` and no count to a reader, each check's bound on the state a save leaves, saves that keep leaving out the secrets they replace refused at the bounds (M4D-ASTRA-05), `deleted`, a secret left out kept at its index, a UUID that is not version 4 refused, the editor refusing any step that removes a secret but **Delete secret**, **Undo** restoring its links, a whole list or table moved by **Make secret** (D-261206-41), a secret's time moving when the DM moves it among public blocks and not when another secret comes or goes beside it (M4D-ASTRA-07), two secrets a reader reads swapping at one index moving that reader's page time, the same swap with only one of them readable moving nothing, and an audience change of a secret or a true value moving no reader's time (M4-SEC-12), and anchors that resolve to `at` after each save. Milestone 5's anchor cases of Appendix A run on Hoard's full schema with the fragment `prosemirror` (OPUS-18) | property, integration, browser |
| True values (4c) | Every title, Status mark, Other name and field value in every answer is the viewer's, a real name and a hidden Other name never matching for a viewer of the alias, for the title and every field kind a reveal to the party, then Hide again from everyone, Hide again from one player, a reveal to chosen players and **Undo** each leaving the page-wide value and the alias as they were (D-261206-40), **Remove alias**, and a true value's change leaving the page's `updatedAt` | property, integration |
| Names in text (4c) | Every mention, pages field entry, excerpt and sentence, with its other mentions' marks, carrying the viewer's title for a target they read and the stored label for one they cannot, the menu's `text`. A client's forged label for a kept handle and for a new one, from the editor, a device copy and a retry, stored as the server's. A new mention picked by a page-wide Other name storing that name, and one whose text matches none storing the title, a true Other name included (D-261206-49). An alias, then the target deleted for good, then a save from the old editor and from an old device copy, storing the alias. A party reveal of the real name, a DM's save meanwhile, then **Hide again**, leaving no stored label with the real name (OPUS-31). A rowless mention handle answering `link_refused`, and the editor holding the save until **Remove link**. An alias rewriting every label that targets the page, attached or detached, in bodies, secrets, fields, true values and `body_ydoc`, and every sentence of each source, with no revision or `updated_at` raised and typed link text kept, and a save that waited on the campaign's lock storing the alias after it. A sentence written before 4c, then an alias, then **Linked from** for a neighbor target without a save of the source (OPUS-28). Decoding `body_ydoc` giving the stored public body after an alias (M4-SEC-11). A label's growth refused at each boundary, the public body's 256 KiB, a secret's 64 KiB and the document's 512 KiB, as `page_too_big` at a save and as the whole alias refused with its words, nothing stored, an alias refused at a full budget with its own words (M4D-ASTRA-13, M4-SEC-15, OPUS-32), and an alias that grows only detached labels refused at a full budget and with the disk stop on (M4D-ASTRA-17, M4-SEC-16) (D-261206-35, D-261206-43, D-261206-46, D-261206-47) | integration, unit |
| Reveals (4c) | The audience route for each item, its history row and key, the chips' counts, and a reveal to a reader who cannot yet read the page | integration |
| Saves | Section 6's randomized test, and in 4c the save with secrets past each bound and as a data error, and the alias step's rewrite interleaved with saves of its sources | property, integration |
| Every route, every role | Each new route as DM, Player, Viewer, another campaign's member, signed out, with a made-up ID and previewing | integration |
| Logs, CSRF | The canaries of section 9 through every new flow, and every new route that changes anything refusing a cross-site request and `text/plain` | integration |
| Flows end to end | A DM shares a page with the party and with Bree, Bree reads it read only, the DM hides it again and undoes that, reads its history and **Who knows what**, previews as Bree and as a Viewer and goes back, and duplicates a page. 4c: the DM adds secrets with **Add a secret**, `/secret` and **Make secret**, deletes and undoes one, sets an alias and a DM-only Status, and reveals each to Bree, who sees only those | browser |
| Narrow screens | Every state of Appendix C at the four widths and 1,280 px | browser |

## 13. Build plan

One commit per creation point, each with its tests, FEATURES.md, docs/operations.md where it changes and the assurance case's claims it makes true, from "must" to "does", with links, and each docs sentence it makes stale (OPUS-11). No commit adds a setting.

**Milestone 4**, on the bookmark `m4-audiences`, eight commits:

1. `feat(db): page audiences and their history under row-level security`, with `readers`, the audience values, the viewer functions, `setScope()` clearing `hoard.preview`, R, O and W rewritten with `CAN_EDIT` and the policy-text test's pattern, `pages_make` for an owner's `author` copy with `hoard_owns_only_me()` (D-261206-45), the link rows' target filter, `reveals` with `seq`, its checks, policies and grants, `history_bytes`, `hoard_trim_history()` and the delete trigger (D-261206-44), the lock order of section 6, rule 6, with `hoard_lock_history()` before each delete on `pages` and its grants (M4D-ASTRA-16) and `hoard_named_campaigns()` finding `reveals.by_id` under its caller guard (OPUS-34, M4D-ASTRA-15), `hoard_forget_reader()` with its campaign guard and its trigger, `createPage()` and `capOf()` by owner, docs/operations.md's sum gaining history's 32 MiB, `server/fixtures/schema-m3.sql` with the Schema, Migration, Catalog and no scope and Page access rows, the Projection row grown to audiences seeded as the owner, and the sentences it makes stale: the assurance case's "cannot change a page's campaign, audience, owner or maker" and its page text counted "by audience", and schema.sql's comment saying the first
2. `test(pages): run every route for every viewer against twin campaigns`, with the twin harness seeded through `ownerPool()`, the route catalog over every route Fastify registers and the canaries, over milestone 3's routes and pages of every audience seeded as the owner, so sharing lands with its tests (OPUS-22) and the Twins, Route catalog and Canaries rows
3. `feat(pages): share a page with the party or chosen players`, with `server/audiences/`, the audience route, its history rows, their trim and **Undo**, `read_only` on every write path with the body save's O check before `applied()` (OPUS-26), the trash for O alone, `bodyRev` with `canEdit`, the page's audience output, the chip as a button, the picker with each Player, the readers' read-only page and words, the page's history in the panel, Day one's hint, each new route in the catalog, and the Sharing, Read only, Trash and Members rows
4. `feat(pages): see who knows what`, with the route, the screen in the index and **Share again**
5. `feat(pages): preview a page as a player or a viewer`, with the header, its global hook, its read committed transaction, the viewer's outputs, the read generation, the held sends, previewed answers kept to the preview's view (OPUS-27), the banner and the list, the Preview row and the Device copies row's preview case, and server/db.ts's reason for `default_transaction_deferrable` checked, which still holds since no BEGIN names an isolation level
6. `feat(pages): duplicate a page`, with a row for every copied link, dead where the copier cannot read the target (D-261206-48)
7. `fix(pages): keep an Other name another device added when this one saves`, M4-NAMES-BASE
8. `fix(pages): drop a held name when another tab's sign-out is refused`, M4-HELD-CROSS-TAB

**Milestone 4c**, after milestone 4b, on its own bookmark:

1. `feat(db): secrets and true values under row-level security`, with both tables and `secret_order_changes`, the link rows' sources, sentence marks and `label` filled from the stored labels, `body_ydoc`, history's new columns, the policies, the trigger grown, `hoard_lock_history()` on `page_secrets`, `hoard_page_bytes()` grown with each link row's label, the run's dead rows for rowless mentions (OPUS-35) and its recount (M4-SEC-16), and the Schema, Catalog and no scope and Page access rows grown
2. `feat(secrets): keep secrets in a page that only their audience reads`, with the dependencies, the secret node, the whole-document check and the check of the state a save leaves, the split, `deleted`, version 4 IDs, the anchors, the readers' secrets, a secret's time and its order changes, the limits checked again before `body_ydoc` is built, the link sync per source, **Add a secret**, `/secret`, **Make secret** with whole lists, **Delete secret** and **Undo** with its links, the borders, excerpts and **Linked from** from secrets, **Duplicate** copying them, a former DM's copies, and the Secrets and Device copies rows
3. `feat(pages): give a page an alias and a field a value only you see`, with the properties route's `alias`, `trueValues` and `trueNamesBase`, the viewer's titles, Status marks and Other names everywhere, the match's keys and `text`, labels set by the server on every save, with the editor's and the copies' refused mentions waiting for the DM (D-261206-46), the rewrite of stored labels when a name is hidden with its exclusive lock, its limit checks and refusals (D-261206-47), `names:hide` and Appendix A's measurement (D-261206-43), names in text rewritten per viewer, the panel's values, **Duplicate** copying them, and the True values and Names in text rows
4. `feat(reveals): reveal and hide again a secret, a real name or a field value`, with the route's `item`, Hide again and **Undo** on a true value's row, the panel on each item, the chips' counts, each item's history and **Who knows what** grown, and the Reveals row

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the 500 readers a list holds (1), a list kept as an array (1), the 256 bytes and 16 for each reader ID a change counts (1), the words of a widening before milestone 5 (5.2), a change of both directions counted as a widening (5.2), the same audience twice writing nothing (5.2), **Undo** after a share (5.2), the preview held in the tab's memory (5.4), **Who knows what** below Members and 100 entries at a time (5.5), the copy's " (copy)" (5.6), the secret's bounds (7), the 64 bytes an order change counts (5.9), the 100 sources the rewrite takes at a time (5.11), the editor's **Remove link** for a refused mention (5.11), `names:hide`'s 20 an hour (7), a secret only you see restored by **Undo** after its deletion (5.9), and the chips' words (Appendix C). It adds **Share again** in **Who knows what**, beyond mvp.md's list.

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions, on 2026-12-06. D-261206-35 to D-261206-42 are the owner's dispositions of round 1 of this note's review, D-261206-43 to D-261206-45 of round 2 and D-261206-46 and D-261206-47 of round 3, all on 2026-12-07, and amend or replace the earlier ones each names. Each names what it rejected and why.

- **D-261206-1. Milestone 4 splits in two: milestone 4 builds audiences on pages, and milestone 4c, after milestone 4b, builds secrets, alias names and DM-only field values.** Milestone 4 delivers the owner's first ask, a public and a private version of the DM's notes, with the projection, the property tests, **Preview as**, **Who knows what**, **Duplicate** and milestone 3's two follow-ups, in eight commits since round 1 gave the twin harness its own (OPUS-22). Milestone 4c adds the finer grain in four, on the same tables, functions, panel and tests. Images stay milestone 4b, right after milestone 4 as D-261202-26 placed them, serving an image to readers of a page that uses it, and 4c adds a secret as a use. Rejected: one stack of twelve commits, past the nine one review carries well, with secrets as heavy as milestone 3's editor and device copies together. Also rejected: 4c before 4b, which reads out of order and breaks D-261202-26's "right after milestone 4". Also rejected: renaming images, which the brief keeps at 4b. Why: each stack ships something whole and stays reviewable, and the generic picker and history built for pages take the new items without rework.
- **D-261206-2. An audience is a value and a list of readers on the item's own row, and `owner_id` says who writes.** Rejected: rows in an `audience_members` table, which every policy must join, with one table or one untyped key per kind of item, and an `audiences` table each item points to, a join for every page in every list. Why: each policy reads the row it checks, a list is bounded by the campaign's members, and keeping "who writes" in `owner_id` lets a shared page stay the DMs' without a new column.
- **D-261206-3. Reader lists hold only current Players, kept so by a trigger, and are never put back.** Leaving, removal and any role change away from Player take an account out of every list, and an emptied `chosen` becomes `dms`. Rejected: keeping a departed player's places for a rejoin, which hands a removed person everything again through any later invite, and keeping them while filtering by role, a state the DM cannot see that comes back by itself. Why: "A removed member, or one whose role narrows, loses access at once" stays true after a rejoin, and **Who knows what** shows the DM what to share again.
- **D-261206-4. Only you means every DM of the campaign**, the chip still saying **Only you** and the panel naming the other DMs, as D-261202-22 has it. Rejected: a DM's own audience apart from the other DMs. Why: mvp.md section 1 makes co-DMs equals who read each other's secrets.
- **D-261206-5. R widens to party and chosen pages outside the trash, W stays who writes by owner, and a Player gains no write.** Rejected: letting a Player edit a page shared with them, which is milestone 6's party pages. Why: SEC-03 and milestone 3's split, built for this.
- **D-261206-6. A write to a page its asker reads but cannot write answers `403 read_only`.** Rejected: `404 not_found`, which contradicts a page the asker just read, and `403 dm_only`, whose words promise a DM can. Why: the asker reads the page, so the refusal tells them nothing new, and D-261202-24 already words it for a role that writes nothing.
- **D-261206-7. A link row reaches a reader who does not write its source only when its target is null or readable.** Rejected: leaving `page_links`' read policy on the source alone, which milestone 3 kept while only writers read a page's links. Why: Players now read DM pages, and a target's ID is a pointer to a page they cannot read, which the assurance case's "Things that point at a page" keeps from them even if a query outside `project.ts` slipped through.
- **D-261206-8. The DMs' cap and byte budget follow `owner_id is null`, not `audience = 'dms'`.** Rejected: leaving `createPage()`'s count and `capOf()` on the audience, which lets shared pages escape the cap and checks a shared page's writes against a Player's 2 MiB. Why: who writes a page decides whose room it takes, as the trigger on `pages` already reads.
- **D-261206-9. The database format stays 1, and the change keeps every stored value.** Rejected: raising the format, which matters only once a release has shipped, and rewriting `dms` and `author` to new names. Why: no release has shipped, the old values mean what they meant, and an older build fails closed on the new values.
- **D-261206-10. Milestone 4 pushes nothing: a reader sees a change at their next read, and the words say so.** Rejected: a narrow push now, Server-Sent Events or a socket, which designs a second live channel's authorization, limits and reconnection a milestone before milestone 5's WebSocket and its checks, and polling, which mvp.md section 19 rules out. Why: the WebSocket is milestone 5's with its per-message checks, and words that promise "right away" before then would be false. Milestone 5 makes the reveal notice true and changes the words, and milestone 6 lists reveals under **New for you**.
- **D-261206-11. Every change of an audience goes through one module, `server/audiences/`, which writes the history row in the same transaction, and a source test keeps every other file from writing an audience.** Until milestone 7, a row records its time and who made it and no session, and **Save for Session 12** waits for milestone 7's plan. Rejected: a trigger that writes history from any update, which records a member's departure as a hide and cannot tell a reveal from a collapse. Why: one path, as `project.ts` is one path for reads, with the history and the change committed together.
- **D-261206-12, amended by D-261206-38. A history row counts 128 bytes against the DMs' budget, a narrowing never meets `409 page_space`, and the purge keeps the newest 500 changes a page.** Rejected: uncounted history, which grows without bound under a rate limit, and refusing a hide for space, which keeps a page shared because the campaign is full. Why: storage stays bounded and hiding always works.
- **D-261206-13, amended by D-261206-36 and D-261206-37. Preview as keeps the DM as the actor and reads through viewer functions in the content policies, in one read-only transaction, on the same routes, with a header.** Rejected: setting the actor to the previewed player, which would read their only-me pages and let any slip write as them, a separate preview projection, which is not "the same server path", and rendering the preview from the DM's data on the device, which the assurance case forbids. Why: the preview then equals what the player's device receives by construction, minus only-me pages, and nothing it runs can write.
- **D-261206-14. A chosen player reads "Shared with you", never who else it is shared with.** Rejected: naming the other readers, which tells Bree what the DM told Corin. Why: who else knows is part of what the DM reveals, and the DM can say it at the table.
- **D-261206-15. `bodyRev` goes only to a writer.** Rejected: sending it to every reader, which in 4c counts secret edits a reader cannot see. Why: a reader never needs it, and a number that moves for hidden changes is a side channel.
- **D-261206-16, amended by D-261206-39. Who knows what lists, per Player and for the party, the changes that gave or took access, newest first, each saying whether the member reads it now.** Rejected: a single list of current access, which loses "may remember" and grows with every shared page. Why: mvp.md asks for when, and what was hidden again matters as much as what is shared.
- **D-261206-17, amended by D-261206-48. Duplicate is for a page's writers, starts as its maker's narrowest audience, and turns links its maker cannot read into plain text.** Since round 1 a copy of an only-me page stays only me with the same owner, a promoted DM's included (OPUS-17). Rejected: letting a Player duplicate a DM page they read into their own pages, which copying text by hand already does, and copying reveals. Why: the assurance case's "Copies start narrow", and a link names only pages its writer reads.
- **D-261206-18. A secret is a top-level block.** Rejected: secrets inside lists and tables, and inline secrets inside a paragraph. Why: a top-level block maps to one child of the body's Yjs fragment, so an anchor needs no ProseMirror mapping, and a block a player cannot see reads the same whether it sits between paragraphs or list items.
- **D-261206-19. Milestone 4c builds `body_ydoc` at each save of a page with secrets and anchors each secret by a Yjs relative position, and keeps `at` beside it for reads.** Rejected: carrying JSON positions through whole-body saves until milestone 5, which must then rewrite every stored secret's anchor at each page's first open, with both forms alive for pages nobody opens. Why: milestone 5 builds on the stored state and anchors as they are, and the probe measured the build at 3.8 ms and a resolve at 3.2 ms for a body larger than 256 KiB, 3.83 ms and 3.54 ms in the owner's rerun (Appendix A).
- **D-261206-20. A DM edits a page and its secrets in one document, which the server splits, and a save deletes a secret only by naming it.** Rejected: secrets edited apart from the body in this milestone, which needs a second revision check and anchors the editor cannot see, and deleting a secret a save leaves out, which lets a stale or broken save delete one. Why: one editor and one compare-and-set in the one-editor world of milestone 3, and the assurance case's "Deleting a secret is an action of its own".
- **D-261206-21. A reader receives their secrets in order with their index and nothing else of where they sit, a secret revealed to the party reads as ordinary text, and one shared with chosen players shows them "Shared with you" with its border.** Rejected: a `place` counted over every secret, which shows how many hidden secrets sit at an index, and plain text for chosen readers too, which lets Bree read a private clue aloud by mistake. Why: no gap, marker or count, and mvp.md's ordinary text for the party.
- **D-261206-22. Narrower values live in `page_true_values`, one table for real names and field values, and `page_fields` keeps its key.** Rejected: widening `page_fields`' key to `(page_id, key, audience)`, as milestone 3's Appendix H suggested, which leaves the title apart and makes every field read pick a row, and an alias column on `pages`, which every reader of the page would receive. Why: one table and one policy hide every narrower value, and the page row and `page_fields` keep meaning what every reader reads.
- **D-261206-23. The alias is the page row's title and the real name a true value, and a new alias hides the real name from everyone but the DMs.** Rejected: the real name on the page row with the alias apart, which sends the real name to every reader of the page, and keeping current readers in the real name's audience, which makes an alias added late hide nothing. Why: the policies then keep the real name, and the step tells the DM who may remember.
- **D-261206-24, amended by D-261206-35, D-261206-43 and D-261206-46. A stored mention text is a name every reader of its target may read, normalized at each save and widening without raising a revision.** Rejected: storing the name as picked, which puts a real name in text every reader of the source receives, rewriting every page that names a page when its alias is set, which rewrites hundreds of bodies and meets every open editor, and a different text for each reader, which milestone 5's shared documents cannot carry. Why: what is stored is safe for every reader, a reader of the target still sees their own title from the link map, and milestone 5 replaces the save-time step with its own update when a name is hidden.
- **D-261206-25, replaced by D-261206-40. A real name or a value revealed to the party replaces the page-wide one, a revealed real name keeps the alias as an Other name when there is room, and a reveal to chosen players keeps both.** Rejected: keeping a page-wide value nobody can see again, and dropping the alias, by which players found the page. Why: a value with no reader is dead weight, and the `@` menu still finds "Harbormaster".
- **D-261206-26, amended by D-261206-44. Secrets, true values, `body_ydoc` and history count against the DMs' budget, and a page holds 100 secrets of 64 KiB, in a DM's document of 512 KiB.** Rejected: budgets of their own, which a Player could not be refused by anyway, and no per-page bound. Why: D-261202-29's rule holds, since every DM reads every row it counts, and every collection has a bound.
- **D-261206-27, replaced by D-261206-42. In 4c a demoted DM's copy that holds a secret, an alias, a real name or a DM-only value is deleted at the page's next answer, with words.** Rejected: milestone 3's read-only copy with **Copy my text**, which keeps on the device what its reader no longer reads. Why: mvp.md section 19 drops what a device kept when its access narrows, and the typed text it loses was written as a DM.
- **D-261206-28. M4-NAMES-BASE lands in milestone 4 as its own commit.** Rejected: waiting for 4c's properties. Why: D-261202-41 named milestone 4, and 4c's true Other names then take the same base.
- **D-261206-29. M4-HELD-CROSS-TAB lands in milestone 4 as its own commit.** Rejected: leaving it to milestone 5, which replaces the copies. Why: milestone 5 keeps the sign-in epoch, and the fix is small.
- **D-261206-30. OPUS-11's cap test stays with milestone 6.** Rejected: a test now, which cannot kill the mutant while no Player reads another owner's page. Why: neither milestone 4 nor 4c lets one, as section 7 says.
- **D-261206-31. Delete secret is the only way a secret goes, after a confirm step, and Undo brings it back as only you.** Rejected: deleting a secret with the text around it, and bringing back its audience on Undo, which would re-share it without the DM choosing. Why: the assurance case's rule, and nothing reaches a wider audience by accident.
- **D-261206-32. A page in the trash reads only to its writers by role.** Rejected: letting readers open a trashed shared page, which shows them its trash date and who deleted it. Why: a page a player cannot use does not exist for them, as mvp.md section 5 says.
- **D-261206-33. The audience picker is the Reveal… panel of every item.** Rejected: a picker for pages and a panel for the rest. Why: the assurance case's "One audience picker everywhere".
- **D-261206-34. A preview lasts across the campaign's screens in one tab, until Back to DM view or a reload.** Rejected: a preview of one page, which checks nothing of the lists and links around it, and a preview in the address, which a shared link or a reload would carry. Why: ux-pass.md's first moderated task is to check what a player sees, and a tab that never starts in a preview is the safe default.
- **D-261206-35, amended by D-261206-43 and D-261206-46. Every mention text, pages field text, hover excerpt and Linked from sentence is rewritten per viewer in `project.ts` before it leaves the server, to the title that viewer reads for the target.** Amends D-261206-24. The save-time step stays, so stored bytes converge, and milestone 5's server-side update takes both over. A stored sentence keeps where its other mentions sit (`sentence_marks`), so the rewrite reaches them, and a target the viewer cannot read keeps its author's text, as milestone 3's links do. Rejected: rewriting every linking source in the alias's transaction, which fans one write out to every source and still leaves a window for any text path the rewrite misses, and D-261206-24's premise that every reader of a source already had its old text, which a member who joins, rejoins or is promoted after an alias breaks. Why: a read-time rewrite is right for every reader whatever the history, and `excerptOf()` already walks the JSON. Answers OPUS-1, M4D-ASTRA-01 and M4-SEC-01.
- **D-261206-36. In a preview every output comes from the viewer.** `canEdit` is W with no preview, so `bodyRev` and every writer-only field are absent, the audience output's shape follows `hoard_viewer_role()`, and the campaign's answer gives the viewer's role and `onlyMePages: 0`, since a preview never reads only-me pages, which the equality test leaves out by name. Amends D-261206-13. Rejected: keeping the DM's campaign answer and comparing `pageCounts` alone, which leaves "by construction" untrue. Why: the preview must be what the player's device receives. Answers OPUS-2 and M4-SEC-02.
- **D-261206-37. A preview runs `read committed, read only`, as the player's own reads run, so a DM demoted mid-request reads nothing from the next statement on.** Amends D-261206-13, and a two-connection test interleaves it. Rejected: keeping repeatable read and weakening the claim, which makes the preview a different path from the player's. Why: the same server path is the point of **Preview as**, and the claim then holds. Answers OPUS-5, M4D-ASTRA-04 and M4-SEC-03.
- **D-261206-38, amended by D-261206-44. A history row counts its reader lists and a fixed overhead, and each page keeps its newest 500 changes at every moment.** Amends D-261206-12. A row counts 256 bytes and 16 for each ID in its two lists, as `hoard_page_bytes()` counts a link row's sentence and overhead. The change that makes a page's 501st row deletes its oldest in the same transaction, under a delete policy that admits only rows past the newest 500, so the hourly trim is a backstop whose full batch calls the purge again. A narrowing is never refused for space and skips the free-disk stop too, since the per-page bound limits its rows, and nothing is promised once the database's disk is truly full. Rejected: D-261206-12's fixed 128 bytes and hourly trim. Why: the stated bound must hold at every moment. Answers M4D-ASTRA-06, M4-SEC-04 and OPUS-16.
- **D-261206-39. Who knows what lists current access from current rows, the audiences, reader lists and trash, and reads history only for dates and "may remember", labeling an item whose dating change was trimmed.** Amends D-261206-16. Rejected: deriving access from history. Why: the list must never say "Nothing is shared with Bree yet" while she reads something. Answers M4D-ASTRA-08 and M4-SEC-08.
- **D-261206-40. A party reveal widens the true value's audience to the party and keeps the page-wide value and the alias, so Hide again and Undo narrow that row back with nothing to rebuild.** Replaces D-261206-25. Each reader reads the true value when they read it, else the page-wide one. Rejected: D-261206-25's collapse into the page-wide value, and asking the DM for a value at **Hide again**. Why: nothing the DM wrote is lost, and **Hide again** stays one action. Answers OPUS-6, M4D-ASTRA-03 and M4-SEC-05.
- **D-261206-41. Make secret on part of a list moves the whole list, as it moves a table.** Rejected: splitting the list with rules that leave no seam. Why: two lists, or a list numbered on past a hidden item, is a marker, and moving the whole list is simple to test. Answers OPUS-7.
- **D-261206-42. In 4c, when an account stops being a DM, its device copies of DM pages are deleted whatever they hold, and copies of its own only-me pages stay.** Replaces D-261206-27. Each copy of a DM page carries a mark, and the page screen, the background sender, pending saves, property writes and other tabs each delete such copies, and the assurance case's "keeps the reader's own text, read only" then covers an account's own pages alone. Rejected: D-261206-27's inspection of a copy for secret nodes or true values. Why: text another DM moved into a secret after the copy was made carries no marker. Answers M4D-ASTRA-02 and M4-SEC-07.
- **D-261206-43, amended by D-261206-46 and D-261206-47. A write that hides a name rewrites, in the same transaction, every stored generated label that links to the page, to its page-wide title, with no revision raised.** Amends D-261206-35 and D-261206-24. Setting or changing an alias, or moving a page-wide Other name into the true value, rewrites each mention's text and each pages field entry's in every source's body, secrets, fields and true values, builds again the `body_ydoc` and anchors of a source with secrets, and recomputes every link row's sentence and marks in each source, since a sentence carries its neighbors' labels. The step takes the campaign's lock exclusively, so no save in flight can write an older label back and each later save normalizes after its own lock. Only-me pages stay as their author wrote them. D-261206-35's per-viewer rewrite stays for targets the viewer reads, and a label the writer typed as link text stays as typed. The fan-out is at most `PAGES_PER_CAMPAIGN`, 5,000 by default, and Appendix A bounds its time. Rejected: keeping the stored text for a target the viewer cannot read, the lane's round 1 choice, which shows the real name to a member who joins later and, once a party page with an alias is hidden again, to every reader of its sources. Also rejected: a neutral text for such a target, which marks where a hidden link sits. Why: once the alias commits, no stored generated label holds the real name, whoever reads it and whatever is hidden later. Answers M4D-ASTRA-01, M4-SEC-01, OPUS-28, M4D-ASTRA-10, M4-SEC-10 and M4-SEC-11.
- **D-261206-44, its trim amended in round 3. History has an allowance of its own, 32 MiB a campaign inside the 1 GiB and outside every page budget, kept by a definer trigger that also keeps each page's newest 500 changes.** Amends D-261206-38 and D-261206-26. After each insert on `reveals`, `hoard_trim_history()` deletes the page's changes past its newest 500 by `seq`, then the campaign's oldest while its total, kept in `history_bytes`, is past 32 MiB, so both bounds hold at every commit, Hide again is never refused, and the purge trims nothing. Round 3 dropped the lane's `skip locked`, which left the allowance passed for good when a holder rolled back, for one lock order on every path that touches history (section 6, rule 6, M4D-ASTRA-11, M4-SEC-04, OPUS-34). The trigger replaces D-261206-38's delete policy, which Postgres refuses as infinite recursion through `reveals`' own read policy (OPUS-25), and the app's role holds no delete on `reveals`. `seq`, one past the page's highest under its lock, orders replay and the trim, and `at` is the clock after the lock (OPUS-30, M4-SEC-14). Page text then takes at most 456 MiB at the defaults and history 32 MiB, which leaves 536 MiB for milestone 4b's images. **Who knows what** still lists current access from current rows. Rejected: charging history to the DMs' budget with narrowings exempt, D-261206-38's rule, under which a DM who fills the budget and then hides pages adds about 243 MiB past it. Why: an exempt write against a budget cannot bound it, and hiding must never wait for space. Answers M4D-ASTRA-11, M4-SEC-04, OPUS-25, M4D-ASTRA-09 and M4-SEC-09.
- **D-261206-45. A DM may insert an only-me page only while they already own one in the campaign, so only a promoted DM's Duplicate makes one.** `pages_make` asks through `hoard_owns_only_me()`, a definer function, since a policy on `pages` that reads `pages` would recurse as D-261206-38's delete policy on `reveals` did. Rejected: refusing **Duplicate** of an only-me page for a DM and keeping milestone 3's policy, which leaves a promoted DM no way to copy their private page. Why: it keeps D-261206-4, no DM audience apart from the other DMs, with the smallest widening. Answers OPUS-29.
- **D-261206-46, amended by D-261206-49. A generated label is never taken from a client: on every save the server sets each one itself.** Amends D-261206-43, D-261206-35 and D-261206-24. A handle the page already stores takes the label its link row holds, `page_links.label`, which D-261206-43's rewrite keeps as the target's page-wide title, so it stays right after the target is deleted for good. A new handle with a target the writer reads takes that target's page row title. So a stored label is always a page row title, never a name held in `page_true_values`, whatever that row's audience, and **Hide again** of a real name needs no rewrite (OPUS-31). A mention handle with no row is refused, and no client turns a refused mention into plain text by itself: the editor holds the save until the DM removes the link, and a device copy waits with words, as milestone 3's refused copies do. A widening writes no text, and text the DM types stays as typed, under the plain-text rule. Rejected: patching the deleted-target case alone, the third fix in three rounds to the same area, and invalidating old editor snapshots and device copies, which loses the DM's edits. Why: no path from a client can store a hidden name in a generated label, whatever the client held. Answers M4-SEC-01 and OPUS-31.
- **D-261206-47. An alias, set or changed, that would take any source past a document limit or the DMs' budget is refused whole, with words that name the limit and not the source.** Amends D-261206-43. Every path that sets labels, a save and the rewrite, checks the public body, each secret and the whole document against their limits after the labels are set and before it stores JSON or Yjs state. A save answers `400 page_too_big`, and an alias says "This name is too long for a page that mentions it. Try a shorter name." or, at a full budget, "There isn't room to change the links to Mira Vell. Free some space, then try again.", while hiding a page is never refused. Rejected: storing the oversized source, which breaks `checkBody()`'s bounds, and cutting the label, which writes a name the DM did not choose. Why: an alias is rare and short, and the refusal is atomic. Answers M4D-ASTRA-13, M4-SEC-15 and OPUS-32.
- **D-261206-48. Duplicate gives every copied link a row of the copy: a link whose target the copier reads keeps it, and any other gets a dead row, its target null, with the source row's label.** Amends D-261206-17. So every handle in a copy has a row and later saves keep it, body and pages fields alike, from milestone 4 on. 4c's schema run gives every rowless mention handle already stored, milestone 3's dead links included, a dead row whose label is its stored text, counted by the recount of Appendix K. Rejected: keeping an unreadable target on the copy's row, which would let a copier make links to pages they cannot read. Also rejected: milestone 3's rowless dead link, which D-261206-46 refuses at the copy's next save. Why: the copy saves like any page, and its labels are the source's already-safe ones. Answers OPUS-35.
- **D-261206-49. A new handle's label is the target's page-wide Other name that equals the sent text by `matchKey()`, else the target's page row title.** Amends D-261206-46. Rejected: always the title, which changes what milestone 3 promised, the name as chosen. Why: page-wide Other names live with the page row, never in `page_true_values`, so D-261206-46's property and **Hide again**'s "no rewrite" still hold, and D-261206-43's rewrite still sets every label to the title at a hide. Answers OPUS-38.

## As built

Where the build departs from this note, commit by commit, and why.

### Commit 1: page audiences and their history under row-level security

- **`hoard_viewer_id()` casts the preview only behind its own test.** Appendix B's text compares `m.account_id = public.hoard_preview()::uuid` in the `else` branch. Postgres plans a definer SQL function's query at its first call and reads a stable expression's value while it plans, before any branch of the `case` is taken, so with no preview the cast of `''` failed and every read under the pages policies failed with it. The comparison now reads `case when public.hoard_preview() ~* '<the UUID pattern>' then public.hoard_preview()::uuid end`, which plans to null for anything that is not a UUID. The access tests read every viewer function with no preview, with `''` excluded, with text, with a UUID in either case and with a Viewer's, a DM's and a stranger's ID.
- **`CAN_EDIT` reads W's null as false.** W's `owner_id = (select hoard_account_id())` is null for a page with no owner, so for a Player or Viewer who reads a shared page W is null, not false. A policy reads null as false, but `canEdit` would have answered `null`. `CAN_EDIT` is `coalesce(W, false)`, and the policy-text test reads it through a temporary view's `pg_get_viewdef()`, where Postgres writes it the way it writes `pages_change`, and finds W inside the `coalesce` exactly as the policy holds it, beside a check for each member that `CAN_EDIT` names exactly the pages an update touches.
- **A DM's page made `author` meets R before the check.** An update that reads a column applies the select policy to the new row too, so a DM page set to `author`, which no DM reads, is refused by R (`42501`) before `pages_check` (`23514`) would refuse it. A Player's page widened passes R and W and meets the check. The tests expect each refusal as it comes, as the Page access row's "column grants refusing a DM's page made `author` and a Player's widened" asks.
- **`storeBytes()` picks its budget by owner with `capOf()`.** `capOf()` takes the owner, so `storeBytes()`, its one other caller, passes `ownerId` and no longer takes the page's audience, and `server/pages/body.ts` drops the audience from its one call. `createPage()`'s count for a Player stays `audience = 'author' and owner_id = $2`, which milestone 6 sorts with the other `author` reads (Appendix H, OPUS-15).
- **The trim's loop stops on a missing total.** Its exit reads `coalesce(total, 0) <= 33554432`, so a total that is gone, which only the campaign's deletion leaves and the campaign's exclusive lock keeps from meeting a trim, deletes nothing more rather than every change of the campaign. Every other guard reads as the note gives it.
- **Names the note leaves open.** `hoard_history_gone()` runs as the statement trigger `reveals_gone`, and the grants block revokes all on `reveals` and `history_bytes` before it grants `reveals`' select and insert columns, so no grant a database kept from an earlier run survives. `hoard_lock_history()` keeps Appendix B's `to_regclass('public.page_secrets')`, so 4c attaches it to `page_secrets` unchanged. The `create table` of `pages` keeps milestone 3's audience check, which the do block replaces once on every database, a fresh one included.
- **The changes tests make stand in for commit 3's route.** `server/audiences/` and the audience route are commit 3's, so `server/pages/history.itest.ts` makes each change as section 5.2 orders it, in SQL as the app's role: the campaign's shared lock, the page's row `for no key update` under W, `seq` one past the page's highest, the update and the history row. The race tests section 12 names for history and deletes run on two connections that way: two changes that take the page's lock in the other order than they began, a change at the full allowance waiting on a **Delete now** that holds history rows and rolls back, **Delete now** beside a change that already holds the total, its trigger taking `history_bytes` before its cascade reaches a history row, which a third connection proves by locking every one of the page's changes with `nowait`, and **Delete account** of a former DM named only in history waiting on the campaign's lock while a change there holds it. A secret's deletion is 4c's.
- **The page answer's `audience` is the stored value until commit 3.** Commit 3 gives it the shape of section 5.3, with `bodyRev` and `trash` for writers alone. Until then no route writes `party` or `chosen`, so only pages seeded as the owner carry them, and the projection test's model expects the stored value. `shared/pages.ts`'s `Audience` keeps milestone 3's two values for the same reason.
- **Test helpers.** `insertPage()` in `server/itesting.ts` takes `audience` and `readers` and names `readers` only when given, so the Migration row seeds milestone 3's database with it too. `server/fixtures/schema-m3.sql` is milestone 3's `db/schema.sql` word for word. Milestone 3's `server/pages/schema.itest.ts` expected `party` to fail the audience check, and now expects a shared page with an owner and an audience outside the four to.
- **Section 12 rows.** This commit covers the Schema and Migration rows (`server/pages/audienceSchema.itest.ts`), the Catalog and no scope row (`server/campaigns/catalog.itest.ts`, `rls.itest.ts` and the policy-text tests of `server/pages/access.itest.ts`), the Page access row (`access.itest.ts` and `access.prop.itest.ts`, with previews, hand-overs, rejoins, shares and trash moves among its random steps), and the Projection row grown to every audience seeded as the owner, with shares and reader changes among the changes a viewer cannot read (`server/pages/project.prop.itest.ts`). Of rows later commits finish, it covers the Sharing row's history clauses as SQL (the 500 a page, the counted bytes at 500 readers a side outside every page budget, narrowing at the full allowance across many pages, a direct delete refused, and the races above) and its caps and budgets (`server/pages/caps.itest.ts`), the Members row's trigger clauses through the membership functions (leave, removal, each role change, hand-over, rejoin, account deletion, no history and no `updated_at` written, a campaign deleted with chosen pages, and `hoard_named_campaigns()` for an account named only in history), and the History row's "DMs alone reading them". The route clauses of those rows, a share refused after a removal waiting for the lock (OPUS-9) among them, are commit 3's.
- **Appendix A's timings** are recorded there, under "Measured by commit 1". **Who knows what** has no query until commit 4, which measures its two cases then.

## Appendix A. Measured numbers

**Yjs anchors**, measured on 2026-12-06 on the design machine with Node 26.12.1, `yjs` 13.6.33, `y-prosemirror` 1.3.7 and `prosemirror-model` 1.25.13, installed with `--ignore-scripts` in an empty folder outside the repository, over ProseMirror's basic schema, whose paragraphs and bold marks Hoard's schema shares. Each body is that many top-level paragraphs of 116 characters with a bold name. The build is `prosemirrorJSONToYDoc()`, the state `Y.encodeStateAsUpdate()`, the anchor `Y.createRelativePositionFromTypeIndex(fragment, n / 2, -1)` encoded, on the fragment named `prosemirror`, which Hoard pins, and the resolve a fresh `Y.Doc` given the state, then `Y.createAbsolutePositionFromRelativePosition()`, each the mean of 5 runs. `y-prosemirror` loaded with no DOM.

| Paragraphs | Body JSON | Build | State | Anchor | Decode and resolve |
| --- | --- | --- | --- | --- | --- |
| 10 | 2,326 bytes | 0.52 ms | 2,035 bytes | 9 bytes | 0.22 ms |
| 200 | 46,316 bytes | 0.77 ms | 41,287 bytes | 9 bytes | 0.54 ms |
| 1,700 | 395,016 bytes | 3.76 ms | 358,487 bytes | 10 bytes | 3.20 ms |

Deleting the block before an anchor at index n resolved it to n − 1, the deleted block's place, and inserting a block at the start after that resolved it to n again, one further on. Turning the fragment back into a ProseMirror document gave every block back. So a state takes about 0.9 bytes for each byte of the body's JSON, and a 256 KiB body builds and resolves in a few milliseconds. The owner's rerun of the same script on 2026-12-07 measured 3.83 ms to build and 3.54 ms to resolve the largest body, with the same positions.

The probe shows the two steps together and no more. Milestone 4c rewrites every anchor at each save, so only milestone 5 relies on Yjs's rule, and before it does, the Secrets row runs these on Hoard's full schema: an insert before the anchor with the block before it intact, which resolves to n + 1, an insert at the anchor's own index, which lands after the secret, a run of deleted blocks, an anchor at the start, and a split or a change of type of the block before it through `y-prosemirror`, which may replace that block's element (OPUS-18).

**For the build to measure**, as the app's role on a throwaway database with milestone 3's 5,000-page campaign of Appendix A, half its DM pages shared with the party and a tenth with chosen players: the index's counts, a type's list by name and by last change, the link map, **Linked from** for the page 1,904 pages link and the match query as a DM, a Player and a Viewer, before and after the new R and the link rows' target filter, each against milestone 3's medians. **Who knows what** for a Player with 2,500 changes, and for a member with 20 changes in a campaign of 50,000, which plans a GIN index on `from_readers` and `to_readers` if it passes the bound (OPUS-20). An audience change at the campaign's full 32 MiB, deleting its oldest changes. In 4c, a list by name with the viewer's title and by last change with the viewer's `updatedAt` (OPUS-23), **Linked from** for 500 pages with every sentence's marks rewritten, and a save of a 256 KiB document with 100 secrets, against milestone 3's save. Commit 1 of each milestone records them in its As built, and a query past twice its milestone 3 median gets an index or a rewrite before the commit lands.

**Measured by commit 1**, on 2026-12-06, on the development server's Postgres 17.11, on a database of the lane's own. Milestone 3's design probe's `seed.mjs` made its 5,000-page campaign: 4,500 DM pages, 250 only-me pages for each of two Players, 5,328 field rows and 24,599 link rows, "Mira Vell" linked 3,056 times from 1,904 pages, and the busiest DM page holding 42 links. Under milestone 3's `db/schema.sql` the probe read through `project.ts` as the app's role, in a transaction that set the scope as `withScope()` does, as DM 1, Player 1 and the Viewer. Then milestone 4's schema ran on the same database, and the DM pages were shared as this appendix asks: 2,251 with the party, Mira Vell and the busiest page among them, 449 with chosen Players (Player 1, or Players 1 and 2), and 1,800 kept only you. Each statement `project.ts` sent was recorded and run again under `explain (analyze)` 6 times, the first dropped as a warm-up, and the table gives the median execution time of each, summed over a call's statements, with the rows the last statement returned. The probe script and its output are kept outside the repository.

| Query | Milestone 3, DM | Milestone 4, DM | Milestone 4, Player | Milestone 4, Viewer |
| --- | --- | --- | --- | --- |
| The index's counts, 11 types | 1.41 ms | 1.72 ms | 1.42 ms | 1.30 ms |
| A type's list, 100 by name | 3.59 ms | 4.07 ms | 3.78 ms | 2.63 ms |
| The same by last change | 4.33 ms | 3.90 ms | 3.43 ms | 2.54 ms |
| The link map of the page with 42 links | 0.26 ms, 39 entries | 0.41 ms, 39 | 0.95 ms, 30 | 0.73 ms, 27 |
| Linked from, Mira Vell | 8.60 ms | 12.44 ms | 12.19 ms | 10.40 ms |
| The match query, keys `m`, `mira`, `vel` and `zzzq` | 6.50 to 8.70 ms | 6.49 to 8.46 ms | 5.18 to 6.53 ms | 4.31 to 5.38 ms |

Under milestone 3 the Player read only their own 250 pages, 0.58 to 2.07 ms for each query, and the Viewer nothing, so the DM's row is the one each viewer's is set against. Against it no query passes twice its median but the link map for a reader who is not O of the page, 0.95 ms against 0.26 ms. The plan reads the page's 42 link rows by `page_links_pkey` and runs the target filter of D-261206-7 once for each, an index lookup of the target under R, which is the filter itself, so no index or rewrite takes it back short of dropping the filter, and the whole stays under a millisecond. The DM's own link map, which the filter skips through O, moved from 0.26 ms to 0.41 ms. Every viewer's other queries stay within 1.5 times the DM's milestone 3 time. Milestone 3's design probe timed its own SQL on another run, and the statements `project.ts` sends ran here at 0.3 to 2.8 times its medians under the same schema, so these figures compare with each other rather than with that appendix. **An audience change at the full allowance**, 2,064 changes of 16,256 bytes each over 344 pages, 33,552,384 bytes, then a change of a page to 500 chosen readers, taking the campaign past 32 MiB and deleting its oldest change, took 3.34 ms as a whole (the campaign's lock, the page's lock, `seq`, the update and the history row with its trigger), median of 5 runs after a warm-up, each rolled back. **Who knows what** has no query until commit 4, which measures its two cases.

**The rewrite's bound (D-261206-43).** Commit 3 of milestone 4c measures on the CI machine an alias set on the page 1,904 pages link in milestone 3's campaign, and the worst case the bounds allow: a page linked from all 5,000 DM pages, the default `PAGES_PER_CAMPAIGN`, whose bodies and secrets fill the DMs' 256 MiB, each source holding a secret so its `body_ydoc` is built again, about 1 ms for each 100 KB by the table above (OPUS-33). Every write of the campaign waits for the step, so that worst case must finish within 5 seconds. Past that, the commit makes it cheaper before it lands, by rewriting the labels in SQL or in larger batches. A server that raises `PAGES_PER_CAMPAIGN`, to 100,000 at most, lengthens the step in proportion, and docs/operations.md says so beside the setting.

## Appendix B. The schema's security SQL

R, O and W are section 2's, written out in full in every policy that uses them. Milestone 4:

```sql
-- The preview a DM set for this transaction (section 5.4), '' when none.
create or replace function hoard_preview() returns text language sql stable
  as $$ select coalesce(current_setting('hoard.preview', true), '') $$;
-- The account the content policies read for: the actor, or the Player a DM of the scope's campaign previews.
-- Null for the party's preview, and for a preview anyone else set. The server sends the ID in lower case, and the
-- match here takes either case, so an ID the route took never reads as no one (OPUS-13).
create or replace function hoard_viewer_id() returns uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select case
         when public.hoard_preview() = '' then public.hoard_account_id()
         when public.hoard_preview() !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then null
         when (public.hoard_role(public.hoard_campaign_id()) = 'dm') is not true then null
         else (select m.account_id from public.campaign_members m
                where m.campaign_id = public.hoard_campaign_id() and m.account_id = public.hoard_preview()::uuid
                  and m.role = 'player') end $$;
-- The role the content policies read for, on the same terms.
create or replace function hoard_viewer_role() returns text language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select case
         when public.hoard_preview() = '' then public.hoard_role(public.hoard_campaign_id())
         when (public.hoard_role(public.hoard_campaign_id()) = 'dm') is not true then null
         when public.hoard_preview() = 'party' then 'viewer'
         when public.hoard_viewer_id() is not null then 'player' end $$;

drop policy if exists pages_read on pages;
create policy pages_read on pages for select using (R);
-- Whether the actor owns an only-me page in the scope's campaign. A policy on pages that read pages itself would
-- recurse through pages_read, so pages_make asks through this (D-261206-45).
create or replace function hoard_owns_only_me() returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.pages
                        where campaign_id = public.hoard_campaign_id() and owner_id = public.hoard_account_id()) $$;
drop policy if exists pages_make on pages;
create policy pages_make on pages for insert with check (
  campaign_id = (select hoard_campaign_id()) and (select hoard_can_write()) and created_by = (select hoard_account_id())
  and ((audience = 'dms' and owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
    or (audience = 'author' and owner_id = (select hoard_account_id())
        and ((select hoard_role(hoard_campaign_id())) = 'player' or (select hoard_owns_only_me())))));
-- A Player's own page, or a copy by a promoted DM who owns one (OPUS-17).
-- pages_change (using and check) and pages_delete use W.
-- fields_read keeps milestone 3's text, and fields_make, fields_change and fields_delete use W on p.

drop policy if exists links_read on page_links;
create policy links_read on page_links for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_links.campaign_id and p.id = page_links.source_page_id
                and ((p.owner_id is null and (select hoard_viewer_role()) = 'dm')
                  or (p.owner_id = (select hoard_account_id()) and (select hoard_preview()) = '')
                  or page_links.target_page_id is null
                  or exists (select 1 from pages t where t.campaign_id = page_links.campaign_id
                                                    and t.id = page_links.target_page_id))));
-- links_make, links_change and links_delete use W on the source, as in milestone 3.

alter table reveals enable row level security;
drop policy if exists reveals_read on reveals;
create policy reveals_read on reveals for select using (
  campaign_id = (select hoard_campaign_id()) and (select hoard_viewer_role()) = 'dm');
drop policy if exists reveals_make on reveals;
create policy reveals_make on reveals for insert with check (
  campaign_id = (select hoard_campaign_id()) and by_id = (select hoard_account_id())
  and exists (select 1 from pages p where p.campaign_id = reveals.campaign_id and p.id = reveals.page_id
                and p.owner_id is null and (select hoard_can_write())
                and (select hoard_role(hoard_campaign_id())) = 'dm'));
alter table history_bytes enable row level security;  -- no policy and no grant: only the triggers below write it

-- Keeps each page's newest 500 changes, and the campaign's history within its 32 MiB (D-261206-38, D-261206-44).
-- A delete policy that counted reveals would read reveals under reveals_read, which Postgres refuses as infinite
-- recursion (OPUS-25), so this runs as the owner after each insert, refuses any table but reveals, and the app's role
-- holds no delete there. It locks the campaign's total before it deletes anything. Every other transaction that holds
-- a history row of the campaign holds that total or the campaign's exclusive lock (section 6, rule 6), so the trim
-- waits only for the total, and a holder that rolls back leaves its rows for the loop below.
create or replace function hoard_trim_history() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  oldest uuid;
begin
  if tg_relid is distinct from 'public.reveals'::regclass then
    raise exception 'hoard_trim_history() runs only as the trigger on reveals' using errcode = 'insufficient_privilege';
  end if;
  insert into public.history_bytes as h (campaign_id, bytes)
    values (new.campaign_id, 256 + 16 * (cardinality(new.from_readers) + cardinality(new.to_readers)))
    on conflict (campaign_id) do update set bytes = h.bytes + excluded.bytes;
  delete from public.reveals where page_id = new.page_id and seq <= new.seq - 500;
  loop
    exit when (select bytes from public.history_bytes where campaign_id = new.campaign_id) <= 33554432;
    select id into oldest from public.reveals where campaign_id = new.campaign_id and id <> new.id
     order by at, id limit 1 for update;
    exit when oldest is null;
    delete from public.reveals where id = oldest;
  end loop;
  return null;
end $$;
drop trigger if exists reveal_added on reveals;
create trigger reveal_added after insert on reveals for each row execute function hoard_trim_history();
-- hoard_history_gone(), the same kind of definer with the same guard, runs after each delete on reveals for the
-- statement, with its deleted rows as a transition table, and subtracts their bytes from their campaigns' totals:
-- the trim's own deletes, a page's or a secret's deletion and a campaign's alike. A campaign already gone has no row.
-- Locks the campaign's history_bytes row before a page's deletion cascades into its history, so Delete now keeps
-- section 6's order (page, history_bytes, history rows) though the app's role holds no privilege on the table and
-- hoard_history_gone() runs too late (M4D-ASTRA-16). It locks that row and nothing else, reads no value out, and
-- refuses any table but pages and, in 4c, page_secrets. A campaign with no history has no row, and nothing to lock.
create or replace function hoard_lock_history() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.pages'::regclass
     and tg_relid is distinct from to_regclass('public.page_secrets') then
    raise exception 'hoard_lock_history() runs only as the trigger on pages and page_secrets' using errcode = 'insufficient_privilege';
  end if;
  perform 1 from public.history_bytes where campaign_id = old.campaign_id for update;
  return old;
end $$;
drop trigger if exists page_deleting on pages;
create trigger page_deleting before delete on pages for each row execute function hoard_lock_history();
-- hoard_named_campaigns(account) adds a branch with its own copy of the caller guard every branch carries
-- (M4D-ASTRA-15), so Delete account locks a campaign where only history names it before its cascade clears by_id
-- (OPUS-34), and no other caller learns of it:
--   union select r.campaign_id from public.reveals r
--          where (account = public.hoard_account_id() or session_user = current_user) is true and r.by_id = account

-- Takes a Player who leaves, is removed or stops being a Player out of every reader list in the campaign,
-- an emptied list falling back to only you (D-261206-3). It writes no history and no updated_at. It runs as the
-- owner, so it refuses any table but campaign_members, and the app's role may not execute it. It acts only while the
-- campaign exists, as hoard_keep_a_dm() and hoard_record_departure() do, so a campaign's deletion never depends on
-- the order of its cascades (OPUS-9).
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
  update public.pages
     set readers = array_remove(readers, old.account_id),
         audience = case when audience = 'chosen' and cardinality(array_remove(readers, old.account_id)) = 0
                         then 'dms' else audience end
   where campaign_id = old.campaign_id and old.account_id = any(readers);
  return null;
end $$;
drop trigger if exists campaign_member_forgotten on campaign_members;
create trigger campaign_member_forgotten after delete or update of role on campaign_members
  for each row execute function hoard_forget_reader();

-- hoard_page_bytes(), hoard_purge_due() and hoard_purge_campaign() stay milestone 3's: history counts in its own
-- total, and its trigger trims it.
-- server/campaigns/scope.ts's setScope() sets hoard.preview to '' beside the account and campaign (OPUS-12).

-- In the grants block: pages gains update (audience, readers). reveals: select, and insert (campaign_id, page_id,
-- id, item, from_audience, from_readers, to_audience, to_readers, by_id, seq), and no delete. history_bytes: none.
-- The functions loop takes hoard_preview(), hoard_viewer_id(), hoard_viewer_role() and hoard_owns_only_me(), and the
-- trigger loop revokes all on hoard_forget_reader(), hoard_trim_history(), hoard_history_gone() and
-- hoard_lock_history().
```

Milestone 4c, beside the tables of [Appendix K](#appendix-k-milestone-4cs-tables):

```sql
-- A secret or a true value: its page's R, then its own audience read as R reads a page's.
create policy secrets_read on page_secrets for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = page_secrets.campaign_id and p.id = page_secrets.page_id)
  and ((select hoard_viewer_role()) = 'dm'
    or (audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer'))
    or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(readers))));
-- secrets_make, secrets_change and secrets_delete: campaign_id = scope and exists (pages p ... p.owner_id is null
-- and W on p). page_true_values takes the same four with its own name.

-- An order change reads only to a viewer who reads both its secrets (M4-SEC-12).
create policy order_changes_read on secret_order_changes for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from page_secrets s where s.page_id = secret_order_changes.page_id and s.id = first_id)
  and exists (select 1 from page_secrets s where s.page_id = secret_order_changes.page_id and s.id = second_id));
-- order_changes_make, order_changes_change and order_changes_delete take the secrets' write rule.

-- links_read adds, beside its exists on the source page:
--   and (source_secret is null or exists (select 1 from page_secrets s
--          where s.page_id = page_links.source_page_id and s.id = page_links.source_secret))
--   and (source_value is null or exists (select 1 from page_true_values v
--          where v.page_id = page_links.source_page_id and v.id = page_links.source_value))

-- hoard_forget_reader() runs its update on page_secrets and on page_true_values too, and page_secrets gets the
-- trigger secret_deleting, before delete for each row, on hoard_lock_history(), so a save's `deleted` locks
-- history_bytes before it cascades into history (M4D-ASTRA-16).
-- hoard_page_bytes(page) adds each secret's octet_length(body::text), each true value's octet_length(value::text),
-- octet_length(body_ydoc), 64 for each order change, and each link row's octet_length(sentence_marks::text) and
-- coalesce(octet_length(label), 0) beside its sentence, a detached row's included, since a rewrite can grow its label
-- alone (M4D-ASTRA-17, M4-SEC-16).
-- Grants: page_secrets select, delete, insert (every column), update (audience, readers, body, anchor, at, place,
-- updated_at). page_true_values select, delete, insert (every column), update (value, keys, audience, readers,
-- updated_at). secret_order_changes select, delete, insert (every column), update (changed_at). page_links insert and
-- update gain source_secret, source_value, sentence_marks and label, pages update gains body_ydoc,
-- and reveals insert gains secret_id and field_key.
```

## Appendix C. Screen states and words

Every screen can also meet milestone 3's words. A page that answers `404` after it was hidden says milestone 3's "This page isn't available. It may have been deleted."

| Screen | Primary action | States, with their words |
| --- | --- | --- |
| The chips, for a DM | None | **Only you**, **The party sees this page**, **Shared with Bree**, **Shared with Bree and Corin**, **Shared with 3 players**, each a button. 4c: "1 secret only you see", "2 secrets only you see", "1 shared with Bree", "Real name only you see", "1 value only you see", **Players see The Harbormaster** |
| The chips, for a reader | None | **The party sees this page**, **Shared with you**, **Only me** for a Player's own page |
| Who sees this, in the panel | None | For a DM: "Only you see this page.", "Only you and the other DMs see this page.", "Every player and Viewer sees this page.", "Bree, Corin and the DMs see this page." For a reader: "Every player in this campaign sees this page.", "The DM shared this page with you." History: "Shared with the party · Dec 6, 9:41 pm · Corin", "Hidden from Bree · Dec 7 · Bree may remember", "by a former member". None yet: "Not shared yet." |
| The audience picker | **Share** or **Hide again** | "Who sees Mira Vell". **Only you**, "Only you see it." or "Only you and the other DMs see it." **The party**, "Every player and Viewer sees it." **Chosen players**, a box for each Player. Widening: "Bree sees it the next time Bree opens a page or comes back to the app. You can hide it again, but anyone who read it will remember." ("The party sees it the next time each player opens a page or comes back to the app. ...") Narrowing: "Hide Mira Vell from Corin? Anyone who already read it may remember it." No players: "No players yet. Invite them from Members." Done: "Shared with the party.", "Shared with Bree.", "Hidden from Corin.", each with **Undo**, then "Mira Vell is back as it was." Refused: "Bree isn't a player here any more. Pick again." **Cancel** |
| Who knows what | None | "Who knows what", "What each player can read, and what was hidden from them again." Rows: "Bree · Player", "The party · every player and Viewer". A member's list, under "Reads now": "Mira Vell · Shared with Bree · Dec 4", "The Docks · Shared with the party · Dec 2", "The Old Mill · Shared before the history kept". Under "No longer reads": "Ledger · Hidden from Bree · Dec 5 · may remember" with **Share again**. Empty: "Nothing is shared with Bree yet." More: **Show more** |
| Preview as | The highlighted row | Menu: **Preview as…**. List: "Preview as", each Player, "A Viewer · what the party sees". No players: "No players yet. Preview as a Viewer to see what the party sees." |
| The preview banner | **Back to DM view** | "Previewing as Bree. This is exactly what Bree sees. Editing is off while you preview", "Previewing as a Viewer. This is exactly what the party sees. Editing is off while you preview". Ended: "Bree isn't a player here any more, so the preview ended." |
| Duplicate | None | Menu: **Duplicate**. Done: "Mira Vell (copy) is added." Refused: New page's words |
| A write refused as read only | None | "You can read this page but not change it." |
| Other names | as milestone 3 | A second refusal: "Other names changed on another device. Check them, then add yours again." |
| Day one, step 2 | as milestone 3 | "Only you see a new page. Share it from the chip under its title when the party should read it." ("Only you and the other DMs see a new page. ...") |
| Secrets (4c) | None | Labels **Only you**, **Shared with Bree**, **The party sees this**, and for a chosen reader "Shared with you". The last row: "Click any text to edit it. Type / for blocks, @ to link a page" with **Add text** and **Add a secret**. `/` row: "Secret". Bar: **Make secret**. A secret's menu: **Reveal…**, **Delete secret**, whose step reads "Delete this secret? Its reveal history goes with it." with **Delete secret**, a danger button, then "Secret deleted." with **Undo**. Past the page: "Bree sees this once Bree can read the page." Bounds: "This page holds 100 secrets, the most a page may hold.", "This secret is 70.2 KiB, over the 64 KiB a secret may hold." A demoted DM's copy: "You're not a DM here any more, so your unsaved changes to this page were deleted from this device." A refused mention, in the editor and at a waiting copy's opening: "A link here points to a page that isn't available, so your changes aren't saved. Remove the link to save them." with **Remove link** |
| Alias and values (4c) | **Use alias** | **Use an alias**, "Title players see", placeholder "The Harbormaster", step: "Players who read Mira Vell see The Harbormaster from now on. Anyone who already read her name may remember it.", and when other pages link to it, "Links to Mira Vell on 12 pages will show The Harbormaster too." Refused: "This name is too long for a page that mentions it. Try a shorter name.", "There isn't room to change the links to Mira Vell. Free some space, then try again." Too many in an hour: milestone 3's words for `429`. **Remove alias**, step: "Players who read this page see Mira Vell from now on." **Add a value only you see**, a row "Status: Alive · Only you: Dead" |
| Reveal… (4c) | **Reveal now** | "Reveal this secret", "Reveal her real name", "Reveal Status", with the picker's lines. Not yet readable: "Bree can't read this page yet, so Bree sees this once you share the page." |

The words, beside ux-pass.md's glossary and milestone 3's:

| Say | Not |
| --- | --- |
| Shared with you | Revealed to you, granted |
| Hide again | Unshare, revoke, unreveal |
| Alias, the title players see | Fake name, AKA |
| Real name | True title |
| A value only you see | True value, DM-only field |
| Who knows what | Access report, permissions |

## Appendix D. Error codes

| Code | Status | When |
| --- | --- | --- |
| `read_only` | 403 | Milestone 3's, and now a write to a page its asker reads but cannot write |
| `readers_changed` | 409 | An audience naming an account that is not a Player of the campaign, with `ids` |
| `previewing` | 400 | `x-hoard-preview` on a route outside the global hook's list of routes that read page content |
| `dm_only` | 403 | Milestone 2's, and now `x-hoard-preview` from a member who is not a DM (OPUS-13) |
| `not_a_player` | 409 | A preview of an account that is not a Player of the campaign |
| `names_changed` | 409 | `otherNamesBase` or, in 4c, `trueNamesBase` that is not the stored list, with `names` |

A secret past its bounds answers milestone 3's `page_too_big` with `part: "secret"` or `invalid_body`, and an alias whose labels would take a source past a limit `page_too_big` with `part: "links"` (D-261206-47).

## Appendix E. Log lines

| Message | Fields |
| --- | --- |
| `audience changed` | `campaignId`, `pageId`, `accountId`, `item`, `from`, `to`, `readers` (a count), and in 4c `secretId` or `key` |
| `page duplicated` | `campaignId`, `pageId`, `fromPageId`, `accountId` |
| `alias set` (4c) | `campaignId`, `pageId`, `accountId`, `rewritten` (the number of sources whose labels it rewrote) |
| `alias removed` (4c) | `campaignId`, `pageId`, `accountId` |

## Appendix F. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| The projection | `projectState(state, viewer)`, a function over the room's snapshot | Queries in `project.ts` under row-level security, with the viewer in the policies | Hoard keeps rows and filters them in Postgres (exploration.md section 7) |
| What the party sees | A table display, a viewer that owns nothing | The `party` preview | The same idea, in the policies |
| Secrets | Objects in the room's snapshot with a visibility, left out by the projection | Rows of their own with an audience, anchored by a Yjs position into the body's state | Milestone 5 sends every reader the same body bytes |
| Twin tests | Two rooms in one process, ephemeral frames compared | Two databases, every catalog route compared over HTTP | Hoard's projection is SQL behind routes |
| Delivery | Pushed over the socket at once | At the reader's next read until milestone 5 | D-261206-10 |

## Appendix G. The assurance case's requirements

| Requirement | Where it is met |
| --- | --- |
| What you can expect 1: a page, secret block, DM-only field value or true name outside a viewer's audience, and links, backlinks, counts and timestamps that point at it | Pages: sections 2 and 5.3. Secrets, values and names: 4c, sections 5.9 to 5.11. Search results: milestone 8. Notifications: milestone 5's live updates and v1. History: section 5.5 for DMs, version history v1. Exports: milestone 10. Notes: milestone 6. Log entries: milestone 7. Map pins and images: 4b and later |
| What you can expect 2: only me | R's owner clause, which no preview reads (sections 2 and 5.4) |
| What you can expect 3: a removed or narrowed member loses access at once | Section 5.1 and `hoard_forget_reader()` |
| Authorization: an ID the request names, a member in an audience or a secret in an update, belongs to the campaign and the caller | Readers checked under the lock (5.2), secret IDs unique within their page (5.9), and no generated label taken from a client (5.11, D-261206-46) |
| Reading and writing are separate rights (SEC-03) | Section 2, the Read only row |
| A row the caller cannot read answers as a missing one | Section 5.13 |
| Projection: links and mentions, an alias wherever its reader sees the title | Sections 5.10 and 5.11: labels set by the server alone (D-261206-46), rewritten when a name is hidden within the document limits (D-261206-43, D-261206-47), and per viewer for targets the viewer reads (D-261206-35) |
| Projection: backlinks per source block, a link inside a secret stays secret | Section 1's links and Appendix K, the link rows' read policy |
| Projection: search per audience, a true name never matching | Milestone 8 for search. The menu's matches: section 5.10 |
| Projection: mention suggestions, the quick switcher and stubs | Sections 5.3 and 5.10. The jump box: milestone 8 |
| Projection: counts, tags, sort positions and activity | Section 5.3. Tags: v1. Activity: milestone 6 |
| Projection: timestamps | `updatedAt` from readable parts and order changes between secrets the viewer reads, and no audience change moving it (5.3, 5.9, 5.12) |
| Projection: notifications, digests and emails | Milestone 5's live updates, then v1 |
| Projection: history per audience | Section 5.5. Version history: v1 |
| Projection: View as | Section 5.4, previewed answers kept to the preview's view |
| Projection: exports and printouts | Milestone 10 and v1, from each member's projection |
| Projection: images | Milestone 4b, then 4c for secrets |
| Projection: errors, limits and timing | Sections 5.13 and 7 |
| Projection: presence, the shared document | Milestone 5. The body holds no marker of a secret: section 5.9 |
| Projection: views built from other content | **Who knows what** for DMs (5.5). Homes and **New for you**: milestone 6 |
| Projection: groupings and labels around hidden content | Counts per type under R (5.3). A field read by no one shows no label, and secret chips go to DMs alone (5.10, section 8) |
| Projection: things that point at a page | The link rows' target filter (D-261206-7) and Status marks from the reader's value (5.10) |
| Projection: copies kept on a device | Section 5.7 |
| Edits: a player's edit cannot delete a secret | Section 5.9, with anchors for milestone 6's writers |
| Edits: only a note's author changes its audiences | Milestone 6. Here only DMs change a DM page's audience (W) |
| Edits: copies start narrow | Section 5.6 |
| Edits: a spoiler check | v1, reading stored mention texts and plain text |
| Live co-editing: audiences, roles and anchors in rows the server writes | Section 1 and Appendix K |
| Live co-editing and WebSocket: a widened or narrowed audience starts or ends a subscription | Milestone 5 |
| Secure design principles: one projection, an allowlist, the narrowest start, one picker, View as | Sections 5.3, 5.4 and 5.6, D-261206-33 |
| Uploads and quotas: every collection has a bound | Section 7, history in its own 32 MiB a campaign at every commit (D-261206-44, section 6, rule 6) |
| Logs | Section 9 |
| Security decision 1: a secret's place kept off the page body | Sections 1 and 5.9, Appendix K |

## Appendix H. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Images (milestone 4b) | `asset_uses` rows follow `page_links`' pattern of handles per source, read under R, so an image serves to readers of a page that uses it. Milestone 4c adds `source_secret` to them as it does to links. Uploads take what page text and history leave of the 1 GiB, 536 MiB at the defaults for a campaign within its budgets, and less for one whose recounted or grandfathered total sits past a budget (section 7, D-261206-44, M4D-ASTRA-18) |
| Co-editing (milestone 5) | `body_ydoc` is built on first open for a page without secrets, and kept as stored for one with them, whose anchors resolve as they are. Each secret gets a Yjs document of its own, built from its JSON. A connection syncs only the documents R and the secret's audience let its viewer read, and an audience change starts or ends subscriptions. A change reaches devices at once, the reveal notice shows, and the panel's widening words say "right away, with a notice". D-261206-43's rewrite becomes a server update to each document that links the page, sent to its open connections, and the server keeps D-261206-46: an update from a client that changes a generated label is refused or set back to the row's label, and section 5.11's read-time rewrite retires, since every reader then receives the same bytes (D-261206-35). Before it relies on the anchors, Appendix A's anchor cases run on Hoard's schema with the fragment `prosemirror` (OPUS-18). `bodyRev` retires with the revision check |
| Players (milestone 6) | A Player's pages gain **Me and the DM** (`dms` with an owner), **The party** and chosen players, and the check `(audience = 'author') = (owner_id is not null)` becomes `audience <> 'author' or owner_id is not null`. R already gives the DMs every audience but `author`. Only a page's owner changes its audience, which W already says. Party pages widen W for the party on those pages alone. A secret or a DM-only value on a Player's Character page counts against the DMs' budget through a count of its own, not the page's `text_bytes`, which its owner cannot read whole. D-261206-43's rewrite reaches a Player's shared pages, which the DM reads under R but cannot write under W, through a definer step decided there and scoped to that write: it sets those pages' labels and nothing else. A Player's page shared for the first time first has its retained generated labels, attached and detached, set to their targets' page row titles through D-261206-46's server-owned labels, before any other reader can read it, since the rewrite left only-me pages as they were. A label whose safe value cannot be found, its target deleted, refuses the share until its writer removes that link, rather than being kept. Its test: an alias, then the target deleted, then the private source shared (M4-SEC-17). OPUS-11's cap test. Each query that reads `audience = 'author'` is sorted then (OPUS-15): `projectOnlyMePages()`, Leave's count, and the departure deletes in `hoard_purge_campaign()` and `hoard_join_campaign()` mean private pages and stay on `author`, while `createPage()`'s count toward a Player's cap means owned pages and moves to `owner_id`. **New for you** reads `reveals`. Pins and favorites follow R |
| Sessions (milestone 7) | `reveals` gains `session_id`. **Save for Session 12** puts the item on that session's plan, and the session's **Reveal** tab lists its changes |
| Search (milestone 8) | The index keeps each page's public text, each secret and each true value apart, under their audiences, the jump box matches the viewer's keys, and **Mentioned without a link** reads only text the viewer reads |
| Export (milestone 10) | A member's export is their projection. A DM's carries audiences, readers as placeholders and history. An import starts every page, secret and value as only you, but for the placeholders' reveals the assurance case allows |
| v1 | The spoiler check lists stored mention texts and plain text that name hidden pages or real names. **Why can't Bree see this?** reads R's clauses. **Split into secrets**, folded secrets on the DM's phone, **Don't notify**, **Reset reveals**, which clears reader lists and history in a copy, and version history per audience |

## Appendix I. Membership changes

| Change | What it does to audiences |
| --- | --- |
| A Player leaves or is removed | Out of every reader list at once. Their only-me pages wait 30 days as in milestone 3 |
| A Player made a Viewer | Out of every reader list. Reads the party's pages and their own only-me pages, read only |
| A Player made a DM, as by a hand-over | Out of every reader list. Reads every DM page. Their only-me pages stay only me |
| A DM made a Player or a Viewer | Reads only the party's pages as a Viewer, and as a Player those too and what a DM shares with them later |
| A Viewer made a Player, or a rejoin | Starts in no reader list |
| An account deleted | Its member rows go, which takes it out of every list, and its only-me pages go as in milestone 3 |
| An archive | Reads stay, and no audience changes until a DM reopens it (`409 campaign_archived`) |

A reader list is never put back (D-261206-3).

## Appendix J. Same answers

| Flow | What is the same | How |
| --- | --- | --- |
| Any page route | `404 not_found` for a page the asker cannot read, a page in the trash for a reader who is not O, a missing one and one of another campaign | Read under R first |
| A write to a readable page | `403 read_only` for any page the asker reads and cannot write, with no `bodyRev` or trash state | Each write path's miss under W is read again under R before anything else (OPUS-4) |
| Lists, counts, matches, previews, Linked from, link maps | Nothing of a page, secret, true value or link the viewer cannot read, and the same answer whatever such rows hold | Every query under R, the link rows' target filter, through `project.ts` |
| A page's `updatedAt`, `bodyRev` and order by last change | The same whatever changed in parts the viewer cannot read, whatever audiences changed and whatever order changes touched a secret the viewer cannot read | `updatedAt` from readable parts and readable order changes, no audience change moving a time (M4-SEC-12), `bodyRev` to writers only (D-261206-15) |
| A secret's place | No gap, index or count for a secret the reader cannot read | `at` counts public blocks, `place` never sent to readers |
| Making, duplicating and writing pages | `409 page_limit`, `409 page_space` and the daily `429` on the asker's own audience | Counted by owner, as milestone 3's (section 7) |
| Text that names a page (4c) | The viewer's own title for each target they read, and a page-wide name for any other | Rewritten per viewer in `project.ts` (D-261206-35), labels set by the server alone (D-261206-46), and stored labels rewritten when a name is hidden (D-261206-43) |
| Preview | Bree's own answers without her only-me pages, `onlyMePages` alone apart, changing nothing outside the preview's view | Viewer functions in the same policies, every output from the viewer (D-261206-36), and the tab's role, marks and copies reading only answers sent without the header (OPUS-27) |

## Appendix K. Milestone 4c's tables

They go into `db/schema.sql` after milestone 4's, with the policies of [Appendix B](#appendix-b-the-schemas-security-sql).

```sql
alter table pages add column if not exists body_ydoc bytea;  -- the body's Yjs state, built at each save of a page with secrets

create table if not exists page_secrets (
  campaign_id uuid not null,
  page_id uuid not null,
  id uuid not null,                        -- made by the DM's editor, unique within its page only
  audience text not null check (audience in ('dms', 'party', 'chosen')),
  readers uuid[] not null default '{}',
  body jsonb not null,                     -- its own checked ProseMirror document, at most 64 KiB
  anchor bytea not null,                   -- a Yjs relative position into body_ydoc: after the top-level block before it
  at int not null check (at >= 0),         -- the top-level index the anchor resolves to in the stored body
  place int not null check (place >= 0),   -- its order among the secrets at the same index
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),  -- the newest change to its body
  primary key (page_id, id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  check ((audience = 'chosen') = (cardinality(readers) > 0) and cardinality(readers) <= 500)
);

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

alter table page_links add column if not exists source_secret uuid;  -- set for a link inside a secret
alter table page_links add column if not exists source_value uuid;   -- set for a link in a true value's pages field
alter table page_links add column if not exists sentence_marks jsonb; -- [[handle, at, length]] of each other mention in the sentence
-- The generated label of a mention's or a pages field entry's row, which the server alone sets (D-261206-46), null for a
-- page link's. The run fills it once from each attached row's stored text, and a detached row's from its target's
-- title, a detached row with no target staying null and reading as a handle the page does not hold. Each rowless
-- mention handle a stored body holds, milestone 3's dead links included, gets a dead row, its target null, its sentence
-- built as a save builds it and its label the stored text, so its page saves after the run (D-261206-48). It then sets every
-- page's text_bytes again by hoard_page_bytes()'s new rule, which moves each page_bytes row. It records the count even
-- past a budget, as milestone 3's limits refuse only a write that grows its total, so a full budget refuses the
-- campaign's next growing write and nothing before it (M4-SEC-16).
alter table page_links add column if not exists label text check (char_length(label) between 1 and 200);
-- A do block adds, once: foreign keys (source_page_id, source_secret) to page_secrets (page_id, id) and
-- (source_page_id, source_value) to page_true_values (page_id, id), each on delete cascade, and
--   check (source_secret is null or source_value is null)
alter table reveals add column if not exists secret_id uuid;
alter table reveals add column if not exists field_key text;
-- and, once: a foreign key (page_id, secret_id) to page_secrets (page_id, id) on delete cascade, and
--   check ((item = 'secret') = (secret_id is not null) and (item = 'field') = (field_key is not null))
```
