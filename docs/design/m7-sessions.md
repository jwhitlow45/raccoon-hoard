# Milestone 7: sessions

Status: design, 2026-12-22. It builds on main at `1dec2e22`, where milestones 3, 4, 4b and 4c are built and milestone 5's design is merged with its build under way. Every page body and secret this note adds is a live document under [m5-coediting.md](m5-coediting.md), and every write it adds runs on that milestone's executor. The decisions it makes are D-261222-301 to D-261222-352 in [section 15](#15-decisions). The choices that turn on a query plan, a size or a timing were probed against a campaign at the page caps with 300 sessions, 12,000 log entries, 5,000 checklist items and 20,000 history rows, and the hide's rewrite and the page lists against 300 sessions of 1,000 entries each ([Appendix F](#appendix-f-measured-numbers)).

[build-plan.md](build-plan.md) gives the milestone as "The session lane, plan with its scenes in order, a main encounter and Where we stop, live log with its audience switch, reveals that roll forward, the recap drafted from the log, Start session and End session, and Open beside". The features come from [mvp.md section 7](mvp.md#7-sessions-prep-live-play-and-recap) in full ("Sessions sit in a lane of chips that name their state: **Played**, **Tonight** and **Planned**. Each session is a page with a number, a real date and a title", the tabs **Plan**, **Log**, **Reveal** and **Recap**, the plan's scenes, main encounter and **Where we stop**, its **Secrets and clues** checklist, **Start session**, the live log "built for a phone", **Spare names for improvised characters**, the capture inbox, the **Reveal** tab and the recap, "DM-only entries never go in, and no AI writes or rewrites it"), section 5's "**Save for Session 12**" and "Each reveal is recorded with its time and the session it happened in", section 13's **Open beside**, and section 19's "The screen stays awake while a session is running". [exploration.md](exploration.md) adds the Session concept ("A dated page with a plan, a live log and a recap"), the visibility table's "Session log entry marked DM only", rule 1, key flows 2 and 3, and decision 3: "The recap is drafted by copying the party-visible log entries in order, for the DM to edit". [ux-pass.md](ux-pass.md) adds the rows for the lane, **Start session** and the log's audience switch, rules 2, 4, 8 and 11, and the glossary's **Start session** / **End session**, **Save for Session 12** and **Opening scene**. The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 1, 3, 6, 9 and 10, its sections The projection and its side channels (Views built from other content, Things that point at a page, Labels around hidden content, Timestamps, History, Copies kept on a device), Edits, copies and audiences, Live co-editing, WebSocket, Logs, and the collection bounds under Uploads and quotas. [Appendix G](#appendix-g-the-assurance-cases-requirements) maps each to the part of this note that builds it. Milestones 3 to 5 hold unless this note says otherwise, and their hook rows for milestone 7 are each met here: [m3-pages.md Appendix H](m3-pages.md#appendix-h-hooks-for-later-milestones) ("Session pages keep Number and Date and gain their tabs and the lane. The log's `@` uses the match route and the create row"), [m4-audiences.md Appendix H](m4-audiences.md#appendix-h-hooks-for-later-milestones) (`reveals` gains `session_id`, **Save for Session 12** and the **Reveal** tab), [m4b-images.md Appendix I](m4b-images.md#appendix-i-hooks-for-later-milestones) (an image in a log entry, which this milestone leaves out with its hook kept) and [m5-coediting.md Appendix I](m5-coediting.md#appendix-i-hooks-for-later-milestones) ("The live log's entries reach their audiences through `deliver()`", "**Open beside** opens a second page on the same socket, within its 4").

## Scope

- **In:**
  - Sessions as pages of type Session that the DMs write, each with a state, planned, running or played, shown in words as **Planned**, **Tonight** and **Played** in a lane of chips above every session page and at the top of the Sessions list, ordered by Number, then Date. **New session** makes the next one.
  - A session page's tabs, **Plan**, **Log**, **Reveal** and **Recap**, each shown to a DM who writes the session with its empty state, and to any other reader only when it holds something they read, the side panel with the party and **End session**, and on a DM's phone while it runs, **Log**, **Plan**, **Reveal** and **People**.
  - The plan: one live document only the DMs read, holding the **Opening scene**, scenes dragged into order with one marked **Main encounter**, and **Where we stop**, with the people and places in play read from its links.
  - **Start session** and **End session**, the clock on every DM's devices, the log opened on the starting DM's devices, and the screen kept awake while a running session's page is open.
  - The live log: one field where Enter adds an entry at the session's clock, `@` to link or make a stub, the audience switch **Party** or **DM only**, the chips **Loot**, **New person** and **Name idea**, entries kept on the device while offline and sent in order with their times, each edited, given another time or deleted afterwards, written by every DM of the campaign and delivered live to each reader of the session page who reads the entry.
  - **Secrets and clues**: a checklist of notes and of links to pages, secrets, real names and field values, filled from **Save for Session 12** in every **Reveal…** panel, revealed in play with one tap after the usual choice of who, ticked by the reveal, and rolled forward from a played session to the next one, marked "From Session 11". Every reveal records the session running when it is made, and the **Reveal** tab lists the checklist and the session's reveals with who received each.
  - The recap: **Draft recap** copies the party's log entries in order into a new secret only the DMs read, never a DM-only entry and never through AI, the DM edits it, and **Share with the party** shares it.
  - The capture inbox, **Make a page** and **Add to page** on a log entry, and **Spare names for improvised characters** with **Name idea**.
  - The homes' session parts that milestone 6 leaves here: the DM's next session with **Start session**, a Player's last recap, **New for you** from the last session, and the DMs' phone bar.
  - **Open beside**: a page in a column next to the current one, two beside from 1,600 px, one from 1,024 px and a sheet over the page when narrower, from `⌘`-click or `Ctrl`-click on a page link or from a link's menu, remembered by each device.
  - The twins, the projection's property test, the socket twins, **Preview as**, **Who knows what** and each page's history grown to plans, logs, checklists and recaps.
- **Out**, each with its hook in [Appendix H](#appendix-h-hooks-for-later-milestones): v1's **Prepare next session**, attendance and **What you missed**, scheduling, player scribes and the recap writer, **Find new names**, signs in the log, appearances, **Previously**, **Print**, encounter blocks, open threads (mvp.md section 8), the in-world date at **End session** (section 9), lines and veils and the X-card (section 16) and the loot ledger's **Add to the ledger** (section 6). Images in log entries (m4b's hook stays for the milestone that adds them). The homes themselves and notes on a session page (milestone 6). Search over entries, plans and recaps, the jump box's **Start session** and **Mentioned without a link** in the log (milestone 8). Export and import of sessions (milestone 10). Events from RaccoonVTT in the log and arcs in the lane (later).
- **Fixed by J** (mvp.md sections 5, 7, 13, 19 and 22, exploration.md sections 3 and 4 and its decisions 2 and 3, ux-pass.md, D-261206-11, and the assurance case): each session is a page with a number, a real date and a title, in a lane of chips that name their state, with the tabs Plan, Log, Reveal and Recap and a side panel with the party and End session. The plan holds the Opening scene, scenes that drag into order with one marked the main encounter, Where we stop, the people and places in play as links, and the Secrets and clues checklist, whose unrevealed items roll forward marked "From Session 11". Start session "Starts the clock and opens the log here and on your phone", and the clock shows on each DM's devices until End session. The log is one field, stamped with the session's clock, with `@` links and stubs, an audience switch fixed to the field reading **Party** or **DM only**, whose DM-only state turns the border amber with the words "Log a note only you will see" and "Stays with you. Never goes in the recap", entries kept on the phone while offline and sent in order with their times, and edits, new times and deletions afterwards. **Save for Session 12** in any **Reveal…** panel, a reveal in one tap after the usual choice of who, which ticks its item, and each reveal recorded with its time and its session. The recap copies the party's entries in order, never a DM-only one, and "no AI writes or rewrites it", starting as only you until **Share with the party**. Open beside from `⌘`-click, two columns from 1,024 px, three from 1,600 px, a sheet narrower, remembered by each device. The owner's words: "I'd love this to allow sign up from players and dms so the dm can have a public version of notes for players and a private one": a session's plan and DM-only entries are the private version, and its party entries and shared recap the public one, kept apart by the server for every reader. "The same baseline rules regarding content should be followed as raccooon vtt. No ai art is a big one.": the recap is a copy the DM edits, names come from the DM's own list, and Hoard generates no text and no art. "Be sure to follow security best practices and all other high level policies from raccoon vtt.": every new row has row-level security, every write is checked on the server and ordered with milestone 5's access changes, and every answer comes from the viewer's projection. Phones first, 44 px targets, 16 px inputs, labels that never wrap, and color never alone.
- **Assumes from other milestones.** Milestone 5 as designed: rooms, the executor, holds and their rechecks, `deliver()` and its classes, and the reveal notice of 5b, which this note sends for a note's reveal and an entry's share (section 5.8). It amends milestone 5 in two places: **Change type** to or from Session runs as the page's hold, where milestone 5's section 5.9 declares none, since it adds or deletes the plan's document, and `checkBody()` takes the part it checks. Milestone 6 ([Appendix H](#appendix-h-hooks-for-later-milestones)) as its round 1 dispositions leave it: its conversion of Players' Session pages into Journal entries and its database check that keeps the Session type off owned pages and party editing off Session pages, `hoard_count_page()` with its `text_bytes` and `dm_bytes` split and no campaign total, whose definer steps that place, anchor and count this milestone's commit 1 extends so they pass over a secret with a `tab` and count a session's log entries in `dm_bytes`, the per-document `mode`, `rev` and `actionRev`, the **Notes** tab on every page, S for the DMs' parts of a Character page, the table of first shares that **New for you** and milestone 5b's notice read, the Journal's tie to a session through a pages field, which is a link row, the homes this milestone adds its session parts to, and **Take it down**, which puts a Player's page in the trash for the session's **Linked from** and the checklist as any trash does. Milestone 8: search indexes log entries under their own policy, the plan for DMs alone and the recap as the secret it is, and the jump box's **Start session** calls this note's route for the next session.

## 1. Data model

These go into `db/schema.sql` in commit 1, in the same run, with the policies, grants and triggers of section 2 ([Appendix E](#appendix-e-the-schemas-security-sql)). No release has shipped, so the database format stays 1 (D-261206-9).

```sql
-- A session's run (section 5.4): planned until Start session, running until End session, then played.
create table if not exists game_sessions (
  campaign_id uuid not null,
  page_id uuid primary key,               -- a page of type session that the DMs write
  state text not null default 'planned' check (state in ('planned', 'running', 'played')),
  started_at timestamptz,                 -- the clock's zero
  started_by uuid references users on delete set null,
  ended_at timestamptz,
  ended_by uuid references users on delete set null,
  recap_id uuid,                          -- the secret Draft recap made, null before it and once it is deleted
  recap_changed int not null default 0,   -- entries the draft copied that changed since (section 5.9)
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (page_id, recap_id) references page_secrets (page_id, id) on delete set null (recap_id),
  check ((state = 'planned') = (started_at is null)),
  check ((state = 'played') = (ended_at is not null))
);
create unique index if not exists game_sessions_running on game_sessions (campaign_id) where state = 'running';

-- A session's plan: a part of its page kept in its own tab rather than in the body, the DMs' alone (section 5.3).
alter table page_secrets add column if not exists tab text constraint page_secrets_tab_kind check (tab in ('plan'));
alter table page_secrets alter column anchor drop not null;
-- and once, by name, page_secrets_plan_check (Appendix E): a plan has no anchor and only the DMs read it
create unique index if not exists page_secrets_plan on page_secrets (page_id) where tab = 'plan';

-- One entry of a session's log (section 5.5), and the IDs of deleted ones, so a resend never brings one back.
create table if not exists session_log (
  campaign_id uuid not null,
  page_id uuid not null,                  -- the session page
  id uuid not null,                       -- made by the writer's device, unique within its page
  audience text not null check (audience in ('dms', 'party', 'chosen')),
  readers uuid[] not null default '{}',   -- the chosen Players of 'chosen', set only by a note's reveal
  body jsonb not null,                    -- a doc of one paragraph of text and mentions (D-261222-306)
  at timestamptz not null,                -- the time it shows, within the session's span
  created_at timestamptz not null default clock_timestamp(),  -- the order's tiebreak after at, writer-only
  rev int not null default 1,             -- raised by every change, the edit's guard
  bytes int not null,                     -- 128 plus its body's JSON bytes, which a check holds, so a count reads no JSON
  kind text check (kind in ('loot')),
  revealed boolean not null default false,  -- written by a checklist note's reveal (section 5.8)
  recap_mark text check (recap_mark in ('copied', 'changed')),  -- set by the draft, writer-only (section 5.9)
  filed_to uuid,                          -- the page Make a page or Add to page put it in
  created_by uuid references users on delete set null,
  primary key (page_id, id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (campaign_id, filed_to) references pages (campaign_id, id) on delete set null (filed_to),
  check ((audience = 'chosen') = (cardinality(readers) > 0) and cardinality(readers) <= 500)
);
create table if not exists session_log_deleted (
  campaign_id uuid not null, page_id uuid not null, id uuid not null, primary key (page_id, id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade);

-- One item of a checklist of secrets and clues (section 5.8): a note, or a link to an item Reveal… reveals.
create table if not exists session_clues (
  campaign_id uuid not null references campaigns on delete cascade,
  id uuid primary key,
  session_id uuid,                        -- the session page it was saved for, null for whichever comes next
  position int not null,
  note text check (char_length(note) between 1 and 300),
  target_page_id uuid,
  target_item text check (target_item in ('page', 'secret', 'title', 'field')),
  target_secret_id uuid,
  target_part text,                       -- 'title' or a field's key, for a true value
  done_at timestamptz,                    -- ticked, by a reveal or by hand
  done_in uuid,                           -- the session running when it was ticked
  done_change uuid,                       -- the history row of the reveal that ticked it, which its Undo names
  done_entry uuid,                        -- the entry a note's reveal wrote, its ID made by the device
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  foreign key (campaign_id, session_id) references pages (campaign_id, id) on delete set null (session_id),
  foreign key (campaign_id, done_in) references pages (campaign_id, id) on delete set null (done_in),
  foreign key (campaign_id, target_page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (target_page_id, target_secret_id) references page_secrets (page_id, id) on delete cascade,
  foreign key (target_page_id, target_part) references page_true_values (page_id, part) on delete cascade,
  check ((note is null) = (target_page_id is not null)),
  check ((target_page_id is null) = (target_item is null) and (target_item = 'secret') = (target_secret_id is not null)
         and (target_item in ('title', 'field')) = (target_part is not null))
);

-- Each change's session, and a log entry as an item of history (sections 5.6 and 5.8).
alter table reveals add column if not exists session_id uuid;  -- the session running when it was made
alter table reveals add column if not exists entry_id uuid;    -- item 'entry', which the item check gains

-- A link inside a log entry: a link row of the session page, read under the entry's audience (section 5.5).
alter table page_links add column if not exists source_entry uuid;

-- The DMs' names for improvised characters (section 5.10).
create table if not exists spare_names (
  campaign_id uuid not null references campaigns on delete cascade,
  id uuid primary key,
  name text not null,                     -- pageTitle()'s form
  position int not null,
  used_at timestamptz,                    -- crossed off
  used_page uuid,
  foreign key (campaign_id, used_page) references pages (campaign_id, id) on delete set null (used_page)
);
```

- **A session is a page (D-261222-301).** A session is a row of `pages` of type `session` with no owner, so the DMs write it under W and every rule of milestones 3 to 5 holds for it: its title, alias, Number and Date fields, cover, audience, body, secrets, links, trash and history. Its run is one row of `game_sessions`, made with the page and gone with it. No owned page has the Session type: milestone 6's commit 1 turns each Player's Session page that milestone 3 allowed into a Journal entry, with Number and Date as the first line of its text, and its database check keeps the type off every owned page and refuses party editing on a Session page. This milestone relies on both, so every Session page is a DM page with its run, and passing a departed account's pages to the DMs never makes one without (D-261222-319).
- **States (D-261222-302).** `planned`, `running` and `played`, shown as **Planned**, **Tonight** and **Played**. The partial unique index keeps at most one running session in a campaign. The action is **End session**, as ux-pass.md's glossary has it, which build-plan.md and exploration.md now say in place of their earlier "Complete session".
- **The plan (D-261222-303).** One row of `page_secrets` with `tab = 'plan'`, made with the session's page: a part of the page with its own Yjs document, as a secret is, that no anchor places in the body. The check holds its audience to `dms` with no readers, so 4c's `secrets_read` gives it to the DMs alone and to no preview, whatever a query forgets, and every policy that reads a secret's audience, links and images inside it included, reads it the same way. `at` and `place` stay 0 for it and nothing reads them. Its document's schema adds scenes (section 5.3). It has its own bound, 256 KiB and 50 scenes, and counts neither among the page's 100 secrets nor in its whole document's 512 KiB, the body with its secrets placed, since no anchor places it there (D-261222-333). [Appendix I](#appendix-i-paths-that-read-page_secrets) says which side of the plan each path that reads `page_secrets` takes.
- **The log (D-261222-305).** Each entry is a row, never a Yjs document. Its body is a ProseMirror `doc` of one paragraph, so milestone 3's checks, handles, labels and sentences read it as they read a body. Its mentions are link rows of the session page with `source_part = 'log'` and `source_entry` set, read under the entry's own policy as a secret's links are under 4c's. Its audience is `dms` (**DM only**), `party` or, only from a note's reveal, `chosen`, and its readers are its page's readers who are also its own. Entries sort by `(at, created_at, id)` on the server alone, and `created_at`, `rev`, the marks and the filing are writer-only, so the order a reader receives says nothing about entries they cannot read (D-261222-338). `session_log_deleted` keeps each deleted entry's ID for the page's life, as `page_deleted_secrets` does, so a device that sends an entry again after another DM deleted it adds nothing.
- **The checklist (D-261222-311).** Each item is a row only a DM reads, and a link only while the DM reads its target's page, a note of up to 300 code points or a link to one item that **Reveal…** reveals: a DM page, a secret, its real name (`title`) or a field's value, or the DMs' part of a Player's Character page under milestone 6's S. A target's deletion deletes the link item. `session_id` is the session it was saved for, and an item is open until `done_at` is set.
- **Reveals.** `session_id` records the session running when a change of audience commits, wherever it is made (D-261222-313). Item `entry` records a change of a log entry's audience (D-261222-321), with `entry_id`, whose deletion deletes its rows as a secret's does.
- **Spare names.** A row a name, only DMs read it, crossed off by `used_at` when **Name idea** uses it.
- **Counted bytes.** Milestone 6's `hoard_count_page()`, which replaces `hoard_page_bytes()`, counts a session page's log on the DMs' side, `dm_bytes`: each entry's `bytes`, its body's JSON and 128 bytes for its row and index entries, and 64 bytes for each deleted entry's ID, summed from the stored column since reading 1,000 entries' JSON at every write took 25 to 60 ms where the column took 3 to 8 ([Appendix F](#appendix-f-measured-numbers)), so the log counts against the DMs' budget as the page's text does, whose writers read all of it. Link rows of entries count as every link row does, and the plan as a secret does, on the same side. Commit 1 extends `hoard_count_page()` so, and makes milestone 6's `hoard_secret_anchors()` and `hoard_place_secrets()` pass over a secret with a `tab`, as milestone 6's note says milestone 7 does. Checklist items and spare names are bounded by count (section 7).
- **Existing pages.** Commit 1's run gives each DM page of type Session that has none a planned `game_sessions` row and a plan from the template, in batches of 500 before the app's pool opens, as milestone 5's counting step runs, and recounts each page it changes with `hoard_count_page()`. The same step runs at startup for any session page without them, a restore's included.

## 2. Row-level security

The pages policies do not change, and each new table reads through its page's R the way 4c's tables do ([Appendix E](#appendix-e-the-schemas-security-sql)).

| Table | Read | Insert | Update | Delete |
| --- | --- | --- | --- | --- |
| `game_sessions` | its page's R | its page's W, for a DM, on a page with no owner | its page's W, for a DM: `state`, `started_*`, `ended_*`, `recap_id`, `recap_changed` | its page's W, for a DM (**Change type** out of Session) |
| `page_secrets` (4c's) | unchanged: its page's R and its own audience, so the plan only to a DM | unchanged, and the check holds a plan to `dms` | unchanged, and a plan's `tab` and audience never change | unchanged |
| `session_log` | its page's R and its own audience, read as a secret's: a DM, the party for `party`, a chosen Player for `chosen` | its page's W, for a DM | its page's W, for a DM: `body`, `bytes`, `at`, `rev`, `kind`, `filed_to`, `recap_mark`, and through `server/audiences/` alone `audience` and `readers` | its page's W, for a DM |
| `session_log_deleted` | its page's W | its page's W, for a DM | none | none: it goes with its page |
| `session_clues` | `hoard_viewer_role() = 'dm'`, and for a link the DM reads its target's page, so no preview reads one and an item on a page its owner made Only me leaves the list | a DM who writes, the target a page the DM writes with no owner or a Character page where the DM has milestone 6's S | a DM who writes: `done_at`, `done_in`, `done_change`, `done_entry`, `position` | a DM who writes |
| `spare_names` | `hoard_viewer_role() = 'dm'` | a DM who writes | a DM who writes: `used_at`, `used_page`, `position` | a DM who writes |
| `page_links` (milestone 3's) | gains `source_entry is null or` the entry's own read policy, as `source_secret` has | `source_entry` joins its column list | unchanged, with no grant on `source_entry` | unchanged |
| `reveals` (milestone 4's) | unchanged: DMs | unchanged, with `session_id` and `entry_id` | none | none |

- **W, not S.** The policies read W for a session's rows: a session page has no owner, so its DMs write it whole, and milestone 6's S, for the DMs' parts of an owned page, never applies to one.
- **Readers.** `hoard_check_readers()` runs on `session_log` as on 4c's tables, and `hoard_forget_reader()` takes a departing Player out of every entry's `readers`, setting an emptied `chosen` to `dms`, so a Player who leaves stops reading the entries a note shared with them by name (m4-audiences.md Appendix I).
- **Writes.** Every write of an entry's `audience` or `readers` goes through `server/audiences/`, which writes its history row in the same transaction, and its source test grows to `session_log` (D-261206-11). The audience module refuses a plan as an item, and the checklist's save route a plan as a target, with `400 invalid_body` before the check would.
- **Requests.** As milestone 4's: a write to a session its asker reads but cannot write answers `403 read_only`, one they cannot read `404 not_found`, and each write path's lock reads a miss again under R alone before it reads any state. Routes that read only DM rows (the checklist, the session's reveals, spare names) answer anyone but a DM `403 dm_only` before they read anything, as **Who knows what** does.
- **The source tests.** `projectSource.test.ts` adds `session_log.body` to the text only `server/pages/project.ts` reads, and lists the columns no Player's answer or message carries, as milestone 5 lists its revisions: `game_sessions`' `started_by`, `ended_by`, `recap_id` and `recap_changed`, and `session_log`'s `created_at`, `rev`, `bytes`, `revealed`, `filed_to`, `recap_mark` and `created_by`, which only the writer's form of an entry reads. The page answer's link map, and `linkRowsOf()` with it, leave out rows with `source_entry`, which reach a reader only with their entry through the log route and `log`, and the same test holds it. A new source test fails any query of `page_secrets` under `server/`, and any definer function in `db/schema.sql` that reads it, that names neither `tab is null` nor `tab = 'plan'`, so each path takes the side of the plan [Appendix I](#appendix-i-paths-that-read-page_secrets) gives it and no path built for body secrets takes the plan for one. The catalog test covers the new tables, policies, grants and triggers, the no-scope test the five tables, and the policy-text test finds W whole in every new write policy and no viewer function in any of them.

## 3. Settings

None. The bounds are constants in `shared/sessions/limits.ts` (section 7), as milestone 5 keeps its own.

## 4. Routes and messages

Under `/api/campaigns/:id/`, with milestone 3's headers, limits and session check, `page:writes` on every write, and each write declared in the route catalog with its hold ([m5-coediting.md section 5.9](m5-coediting.md#59-access-changes)). [Appendix A](#appendix-a-routes-and-messages) gives each body and answer, and [Appendix B](#appendix-b-error-codes) the new error codes.

| Route | Who | What | Hold |
| --- | --- | --- | --- |
| `GET .../sessions` | member, previewable | the lane: the session pages the viewer reads, and for a DM the running and next sessions | |
| `POST .../sessions` | DM | **New session** | |
| `POST .../sessions/:pageId/start`, `.../start/undo`, `.../end`, `.../end/undo` | DM writer | **Start session**, its **Undo**, **End session**, its **Undo** | the page |
| `GET .../sessions/:pageId/log` | reader, previewable | entries the viewer reads, 200 at a time | |
| `POST .../sessions/:pageId/log` | DM writer | adds an entry, or answers the stored one for an ID the page holds | the page |
| `POST .../sessions/:pageId/log/:entryId` | DM writer | edits an entry's text, time, kind, filing and audience in one transaction, the audience through `server/audiences/` | the page, narrowing, declared before the read |
| `POST .../sessions/:pageId/log/:entryId/delete` | DM writer | deletes an entry | the page, narrowing |
| `GET .../sessions/:pageId/clues` | DM | the session's checklist | |
| `POST .../sessions/clues`, `.../clues/:clueId`, `.../clues/:clueId/delete` | DM writer | saves an item, ticks or unticks one, removes one | |
| `POST .../sessions/clues/:clueId/reveal`, `.../reveal/undo` | DM writer | reveals a note into the running session's log, or undoes that | the running session's page, narrowing for the undo |
| `GET .../sessions/:pageId/reveals` | DM | the changes made during the session, 100 at a time | |
| `POST .../sessions/:pageId/recap/draft` | DM writer | **Draft recap** | the page |
| `POST .../sessions/:pageId/recap/share` | DM writer | **Share with the party** | the page |
| `GET .../spare-names`, `POST .../spare-names`, `.../spare-names/:nameId/delete` | DM, DM writer | the list, add names, remove one | |
| `POST .../spare-names/:nameId/use` | DM writer | makes the stub Person and crosses the name off | |
| `POST .../pages/:pageId/audience` (milestone 4's) | DM writer | gains the checklist's ticks, the change's session and the recap's check | as milestone 5's |
| `GET .../pages/:pageId/history`, `GET .../who-knows-what` (milestone 4's) | DM | each change gains its session, and Who knows what the entries a note's reveal shared | |
| `POST .../pages`, `.../pages/:pageId/type` (milestone 3's) | writer | a Session page gains its state and plan, and a Player's Session meets milestone 6's check | the page, for a type to or from Session |

The log route and the lane read page content, so `x-hoard-preview` joins their list and the twins and the route catalog cover them. The rest answer the header `400 previewing`.

**Messages.** Milestone 5's union gains two messages and changes two, each of one class ([Appendix A](#appendix-a-routes-and-messages)):

- `log`, a subscription message: the entries of a session page as one socket's viewer reads them, added or changed, each with `before`, the entry it comes before among those the viewer reads, the IDs it no longer reads, or `reset`.
- `session`, a member message: a session's new state with `startedAt` and `endedAt`, to each socket of each member who reads its page, and `mine` to the sockets of the account that started it.
- `welcome` and `pong` gain `now`, the server's time, from which a device keeps its clock and stamps its entries (D-261222-307).
- `opened` and `update.secrets.add` name a plan as `plan` with its history and state and no anchor, to a DM's subscription alone. An `edit` whose parts name the plan and any other document answers `refused` with `invalid`, and so does one whose `secrets.add`, `secrets.delete` or `secrets.move` names the plan, so only **Change type** and the page's deletion remove a plan (D-261222-334).

## 5. Flows

### 5.1 Sessions and the lane

Making a page of type Session that the DMs write, by **New session**, **New page** with the type, a stub of that type or **Change type**, writes in the same transaction its `game_sessions` row as planned and its plan from the template: an Opening scene, one scene and Where we stop, each with an empty title. **New session** (`POST .../sessions`) makes "Session 13" with Number 13, one past the highest Number the DMs read among the campaign's session pages outside the trash, read under the cap's lock the create already takes, so two DMs who press it at once make 13 and 14. It is only you, as every DM page starts (ux-pass.md rule 2). A Player's create, stub or **Change type** with the Session type, and **New party page** or the party editing setting on a Session page, meet milestone 6's check and its refusal, and the type pickers leave Session out for Players (D-261222-319).

`GET .../sessions` answers the session pages with no owner that the viewer reads outside the trash, each with its title, Number and Date as the viewer reads them, its cover as lists give it, and its state, and sorts them in the projection after the read by Number, then Date, then creation, then ID, so the order uses only values the viewer reads. For a DM it adds `running` and `next`. A chip reads its state in words, **Played**, **Tonight** or **Planned**, with the session's short name, "Session 12" from its Number or its title when it has none, and its date in monospace. The lane scrolls sideways and never wraps (ux-pass.md rule 11), opens at the session in front, else the running one, the next one or the last played, and marks the open session. A Player and a Viewer see only the sessions they read, so a planned session shared with the party reads **Planned** to them, and a session they cannot read is not there.

**The next session** is the running one, else the first planned session in the DMs' lane order. **Save for Session 12**, rolling forward, **End session**'s words, the DM's home (milestone 6) and the jump box (milestone 8) read it.

### 5.2 The session page

A session page has the tabs **Plan**, **Log**, **Reveal** and **Recap** under its title, in that order. The Recap tab is the page's body, edited live under milestone 5 with its secrets (D-261222-308). A DM who writes the session sees all four, each with its empty state, so the Log tab is there for the first entry and the Plan tab after the DM leaves it. For any other reader, and in a preview, a tab shows only when it holds something they read (D-261222-328): Plan and Reveal never, Log once they read an entry, and Recap once the body holds text or a secret they read. A reader with no session tab sees the title, the lane and milestone 6's **Notes** tab, which shows on every page to every DM and Player, and a Viewer with no note there sees "Nothing is shared yet.", so no empty tab says a plan or a DM-only entry exists. A DM's planned session opens on Plan, a running one on Log and a played one on Recap, and a reader's on Log while it runs and on Recap otherwise, among the tabs they see.

Under a DM's title, **Start session** with its line while the session is planned, as the area's primary action, and the clock with **End session** while it runs. The side panel holds the fields, Number, Date and Other names, the party, each Player by display name with their Character page where milestone 6 links one, and **End session** while the session runs. **Linked from** lists the pages that link the session, Journal entries tied to it by milestone 6 among them (D-261222-326).

### 5.3 The plan

The plan's document is milestone 3's schema without the secret node, plus two nodes (D-261222-304): `scene`, with `kind` (`opening`, `scene` or `stop`) and `main` (a boolean), holding a `sceneTitle` line of text and mentions and then blocks, and at the top level a list of scenes and nothing else. `checkBody()` takes the part it checks, so a body and a secret refuse both nodes and a plan refuses anything at the top level but a scene, and milestone 5's structure walk keys its allowlist by the same schema. The Plan tab draws each scene as a card with its kind's words, **Opening scene**, **Scene** or **Where we stop**, its title line, its blocks, a drag handle, and on a scene the **Main encounter** toggle, labeled in words. **Add a scene** adds an empty scene before Where we stop. A drag moves the whole scene as one node move, which Yjs carries as a deletion and an insertion, so a co-DM's typing in that scene at the same moment can come back twice or not at all. That is milestone 5's named cut and paste limit (section 5.14 there), and it hides nothing, since only DMs read the plan. A plan holds one `opening` scene first and one `stop` scene last, which neither drag nor delete. The server's corrections keep the first `opening` at the top and the last `stop` at the end and turn any other of either kind into a plain scene, so two template restores at once leave one of each, keep at most one scene with `main`, the first in the document's order, and give an empty plan the template back, as they give an empty body its paragraph.

The plan is a document of the session page's room. A DM's open subscribes it beside the body and the secrets the DM reads, `opened` lists it apart as `plan`, and the Plan tab binds an editor of its own to it, with its own undo stack. Its edits go alone, since a secret action is found by what one part loses while another gains, and the plan takes part in none: an edit whose parts name the plan and another document, or whose secret actions add, delete or move the plan, answers `refused` with `invalid`. A demoted DM's sockets lose the plan in the hold that demotes them, and the 60-second check takes it from any socket whose viewer no longer reads it, so no socket of a non-DM receives the plan or an update of it, whatever the room holds in memory. Its links and images are link rows and image uses with `source_secret` set to the plan, read by DMs alone under 4c's policies, so **Linked from** on Mira Vell never shows a Player a sentence of the plan. **Duplicate** copies the plan as a plan, under a new ID, as it copies a secret, and the copy's run starts planned with no log, checklist or recap. No owned page has the Session type, so **Duplicate** never meets a Player's Session page.

**People.** The People list, a tab on a DM's phone while the session runs and a panel beside the Plan tab from 1,024 px, lists the pages the plan and the session's log link, as the DM reads them, people first, then places, then the rest, each in the order first linked, and each opens beside (section 5.11).

### 5.4 Start session and End session

**Start session** (`POST .../start`) runs as the page's hold: under the campaign's lock in shared mode and the session's row, a planned session in no trash becomes running with `started_at` the transaction's time. Another running session answers `409 session_running` with its ID, which the screen names: "Session 11 is still running. End it first.", with **Open Session 11**. After commit, each socket of each member who reads the page receives `session` with the session's times, so the lane's chip turns **Tonight** on every screen at once. Each DM's tab shows the clock beside the campaign's name in the header, "Session 12 · 0:04", until End session (D-261222-327). The starting DM's other tabs in the campaign, those whose `session` carries `mine`, unless previewing, open the session's Log tab, and every other DM's tabs show a bar with the clock and **Open the log** (D-261222-317). The line under the title becomes **Undo**, which returns the session to planned while it holds no entry and no reveal was recorded in it (`POST .../start/undo`, else `409 session_started`).

**End session** asks first: "End Session 12? The clock stops at 3:58. 3 secrets and clues you didn't reveal go to Session 13's plan." (or "go to the next session you plan" when none is planned). `POST .../end` makes the session played with `ended_at`, as the page's hold, and sends `session`. Nothing else moves: the checklist rolls forward at its next read (section 5.8), and the log takes entries afterwards at the session's end time. The line becomes "Session 12 ended." with **Undo** for 12 hours after the end (`POST .../end/undo`, as the page's hold), which makes the session running again with its `started_at` and no `ended_at`. It answers `409 session_running` when another session is running or has started since this one ended, and `409 page_in_trash` for a page in the trash, a repeat answers the state as it is, and after 12 hours it answers `409 session_state` (D-261222-318).

**The clock.** Each device keeps the server's time from the `now` of `welcome` and of each `pong`, and shows a running session as hours and minutes since `started_at` in monospace, and a played one as its length. Every reader's device gets `startedAt` and `endedAt` with the state and with the page, so each entry shows on the session's clock for every reader, and only DMs' devices show the clock in the header (D-261222-327). **The screen stays awake** through the Screen Wake Lock API on any device showing a running session's page, on any of its tabs, a Player's included, and lets go when the session ends or the page is left. A browser without it shows nothing about it.

**Trash and type.** Moving a running session to the trash answers `409 session_running` ("End the session before you move it to the trash."). **Change type** out of Session works only for a planned session with no entry, and deletes its plan, its state and its own checklist items in the same transaction with **Change type**'s list of what goes, else `409 session_has_log` (D-261222-320). It deletes the `game_sessions` row before it sets the new type, and into Session inserts it after, checking each row count, since the row's policies name the type. Either way a change of type to or from Session adds or deletes a document, so it runs as the page's hold: a deleted plan leaves each DM's subscription as a deleted secret does, its ID kept in `page_deleted_secrets`, and a new one joins as a secret added does.

### 5.5 The live log

The Log tab is a list of entries in time order, newest at the bottom, with the field fixed below it while the session runs or after it ended. A planned session's Log tab says "The log opens when you start the session." (D-261222-332). The field is one line, a 16 px input. Enter adds the entry. `@` and `[[` open milestone 3's menu through the match route, with its create row, whose stub is only you. The audience switch fixed to the field reads **Party** or **DM only** in words with its icon, starts at **Party** on a device and stays where the DM puts it there (D-261222-316). When DM only, the field's border turns amber, the placeholder says "Log a note only you will see", and a line below says "Stays with you. Never goes in the recap". Under it, the chips **Loot**, which marks the entry with a coin and the word Loot, **New person**, which opens the `@` menu with Person picked for its create row, and **Name idea** (section 5.10).

**Adding** (`POST .../log`) sends the entry's ID, made by the device, its time, its audience, its document and the targets of its new mentions. The route runs as the page's hold. It checks, in order: a DM who writes the page, as `requireWriter()` and W read it, a session that is running or played (`409 session_planned`), an ID the page holds, which answers `200` with that entry, and one it deleted, which answers `200` with `deleted` (so a resend adds nothing), fewer than 1,000 live entries and 4,000 IDs held and deleted over the session's life (`409 log_full`), the document by `checkEntry()`: one paragraph of text and mentions, at most 1,000 code points of text and 20 mentions, every string `storable()`, and each new mention's handle unused on the page, since `page_links`' key is shared by the body, its secrets, the plan and entries (`400 invalid_body`), each new mention's target read under the policies (`400 link_refused`), and the free disk. It takes the page's row lock, stamps `created_at` with the clock, sets `at` to the time sent within the session's span, from `started_at` to `ended_at` or now (D-261222-307), labels each mention with milestone 4c's `newLabel()` under the writer's scope, writes the link rows with their sentences cut from the entry's own text, and ends with `storeBytes()`, whose `409 page_space` refuses the entry whole. The answer is the entry as its writer reads it.

**Changing** (`POST .../log/:entryId`) carries the `rev` the device read, which a newer one answers `409 entry_changed` with the stored entry, after storing any narrowing the request carried (section 5.7), so two DMs who fix one entry at once never lose a word: the second screen shows the stored entry and keeps the person's text with **Copy my text**. It changes the text, the time within the span, the Loot mark, the filing and the audience, in any mix in one transaction, with the adding checks, an edit keeping the handles its entry already holds. **Share with the party** and **Make DM only** in the entry's menu change its audience through `server/audiences/`, which records the change in history with the session running, as a page's change is (D-261222-321). The route declares the widest hold it might need, a narrowing, as milestone 5 has a route do. **Delete** (`POST .../log/:entryId/delete`, with the `rev` the device read, 1 for an entry whose add was never answered) keeps the ID in `session_log_deleted`, deletes the entry's link rows, writes the deletion stamps a deleted secret writes for its readers (m4-audiences.md section 5.9), and shows **Undo**, which adds the text again as a new entry at the same time with the audience it had, a chosen entry coming back DM only with words that say so (D-261222-344). Deleting a revealed entry asks first, with milestone 4c's "Its reveal history goes with it." For an ID the page never held, the deletion records the ID, so a late add adds nothing, unless the session's 4,000 IDs are used up, when it records nothing, since the cap refuses that late add anyway. The cap never refuses the deletion of an entry the page holds (D-261222-343). A deletion at an older `rev` makes the entry DM only instead (section 5.7).

**On screen** an entry shows its time on the session's clock in monospace, its text with its mentions, its audience in words when it is not the party's ("Only you" amber with a lock, "Shared with Bree" blue with an eye), the Loot mark, and for DMs "Filed in Mira Vell" when it was filed. Its menu holds **Edit**, **Change time**, **Share with the party** or **Make DM only**, **Make a page**, **Add to page** and **Delete**. A Player reads the entries they read with no menu. Players write no entry in this milestone, and every write route answers them `403 read_only`.

### 5.6 The log, live

Every write of section 5.5 runs as a hold on the campaign's executor, so no edit, open, relay or other hold of the campaign runs while it lasts. Inside the hold, before its transaction, it reads the entry as the viewer of each socket whose access table holds the session page reads it, and reads it again after the commit, as milestone 5 reads `revealed` (D-261222-339). A viewer's form of an entry is its ID, `at`, text with its mentions and their link facts, audience as shaped for that viewer and Loot mark, and for a writer also its `rev`, `revealed`, `filedTo` and mark. The hold sends `log` only to a socket whose viewer's form changed: the entry as they read it now, with its link map and `before`, when they read it after, its ID in `removed` when they read it before and no longer do, and nothing when their form is the same or they read it neither before nor after. So filing a party entry, which changes only what writers read, sends a Player nothing, a DM-only entry, its edits and its deletion move nothing in a Player's stream, and a narrowing removes an entry from every screen that loses it before any later task of the campaign runs. A hold of milestone 5 that changes a socket's role, the page's audience or its trash sends each socket that keeps the page `log` with `reset`, and the tab reads the log again over HTTP. Milestone 5's 60-second check sends `reset` likewise to a socket whose viewer it changed.

**The hide's rewrite** (D-261206-43, m5-coediting.md section 5.7) rewrites every label of a hidden name in log entries of DM pages in the same transaction as in their documents, raising each entry's `rev`, and sends `log` with the rewritten entries to each socket that reads them. So no stored entry keeps a hidden name, and no screen shows one after the hold. Its worst case, one page named in every entry of 300 sessions at the 1,000 cap, took 187 to 297 s on the shared development machine, past milestone 4c's 5 s, and milestone 4c's label step alone over those 300,000 link rows 10.5 to 27.4 s ([Appendix F](#appendix-f-measured-numbers)). While it runs, the campaign's other holds answer `429 busy` after their 10 seconds and are sent again (D-261222-350). An entry's 16 KiB is checked after its labels are set, and no relabel can pass it: a label is a name of at most 80 code points, so 20 of them and 1,000 code points of text make at most 13,014 bytes of JSON with every character 4 bytes long, and the rewrite checks no entry's size.

**Reading** (D-261222-341). A tab reads the log with `GET .../log` when it opens the page and after each `reset` or reconnect: the newest 200 entries or 1 MiB first, in the server's order, then **Earlier entries**, its cursor an entry ID whose place is read under the policies, so an unreadable one answers as a missing one. A tab with a socket sends its read after `opened`, and a tab with no socket reads at once and again after `opened`. A `removed` ID leaves the screen at once, whatever read is out, and no answer of a read that was out then brings it back. Added and changed entries that arrive while a read is out wait in a buffer of at most 200 messages and are applied after its answer, in order, so the last one wins, and nothing from the answer is drawn before they are applied to it. Past the bound, or on `reset`, a reconnect or an access change, the read's answer is dropped and the read made again. When a `log` moves an entry to before the oldest place the tab has loaded, the tab drops that entry and pages from the next oldest one, so a changed time skips nothing. The cursor stays an entry ID, since a cursor that held the place would show a Player `created_at`.

**Times** (D-261222-340). Only an entry's text, `at` and `kind` move a time. An add, a change of one of them or a deletion of an entry the party reads moves the session page's own `updated_at`, since every reader of the page reads a party entry. For any other entry it writes milestone 4c's stamps in `secret_stamps`, the DMs' row and each chosen reader's, as a deleted secret's readers get, so the page's time moves only for those who read the entry, and no page list and not the recent pages query reads entries ([Appendix F](#appendix-f-measured-numbers)). An audience change moves no content time, as milestone 4 has it, and neither do the hide's rewrite and the writer-only fields, `revealed`, `filed_to` and the marks.

### 5.7 Entries kept on the device

The device keeps one final form for each entry its person typed or changed until the server answers it (D-261222-342): its ID, its time as the device estimated the server's clock when it was typed, its audience, its document, the form it last sent and, for an entry the server holds, the `rev` it read, in `localStorage` under `hoard.log.<account>.<page>`, written under milestone 3's `hoard.storage` lock and the sign-in epoch, at most 200 entries and 512 KiB a device. An edit, an audience change or a deletion folds into a waiting add that was never sent. One tab sends them when the connection returns, each answered before the next: first every withdrawal, a narrowing or a deletion, ahead of other entries' adds, then the rest oldest first, an add's own resend before anything that follows from it, so they arrive in order with their own times. Deletions go one at a time, since each is a narrowing hold and milestone 5 queues one for an account. Each unsent entry shows "Not sent yet" and the status reads **Offline, saved on this device**. The table gives what goes and what comes back, by what the device holds for the entry, what its person did and what the server finds (D-261222-351, D-261222-352).

| The device holds | Its person then | Sent | No entry with the ID | The entry at the revision sent | The entry at a later revision | The ID deleted |
| --- | --- | --- | --- | --- | --- | --- |
| Never sent | edits, narrows or widens | the add in its final form | stored at 1 | none, since only this device knows the ID | none | none |
| Never sent | deletes | nothing, ever | none | none | none | none |
| An add with no answer | edits, narrows or widens | the add again in its final form, first in line when it narrows | stored at 1 | the stored entry, then one change at 1 with what its person changed since the first send, if anything | the stored entry: when it shows the device's own form, its revision is taken and nothing more goes, else one change at 1 with what its person changed since the first send, which meets this column's cell of its row below | `{deleted: true}` |
| An add with no answer | deletes | the deletion at 1 | the ID recorded, `{deleted: true}` | deleted | made DM only instead, `409 entry_changed` with `hidden: true` | `{deleted: true}` |
| A change with no answer, sent at N | anything | the change again at N, with each field that differs from the form stored at N or from the form sent | `400 invalid_body`, never met | stored at N + 1, the first send having never arrived | the device's own form: its revision taken and anything left sent on, else this column's cell of the row below for what its person did | `{deleted: true}` |
| Stored at N | edits | a change at N with the text | `400 invalid_body`, never met | stored at N + 1 | `409 entry_changed` with the stored entry, or nothing when it is the device's own form | `{deleted: true}` |
| Stored at N | narrows | a change at N with `audience: "dms"` | `400 invalid_body`, never met | stored at N + 1 | narrowed and committed at the next revision, then `409 entry_changed` for any text it carried | `{deleted: true}` |
| Stored at N | widens | a change at the revision the device had read when its person widened | `400 invalid_body`, never met | stored at N + 1 | `409 entry_changed`, nothing widened | `{deleted: true}` |
| Stored at N | deletes | the deletion at N | the ID recorded, `{deleted: true}`, never met | deleted | made DM only instead, `409 entry_changed` with `hidden: true` | `{deleted: true}` |

**What the DM reads.** A stored answer clears "Not sent yet". `{deleted: true}` says "Another DM deleted this entry." `409 entry_changed` shows the stored entry with "Someone else changed this entry. Here it is now.", or with `hidden: true` "Another DM changed this entry, so it was hidden from Players instead of deleted." Either keeps text the server never stored with **Copy my text**. A narrowing or a deletion of an entry the device sent readable by a Player adds "Players may already have read this." A conflict is compared with the form last sent and with the final one, so a DM's own edit whose answer was lost is never called someone else's.

**Revisions** (D-261222-351). A request names the revision the device read, an add that was sent counting as 1, and nothing raises it while a request waits: not a resend's answer, a read of the log or a `log` message, as milestone 5 keeps its copies' revisions. The one exception is an answer that shows the device's own form, labels and a time clamped to the session ignored: the device takes that revision, so its next edit does not meet `entry_changed` for its own change whose answer was lost. A widening still goes at the revision the device had read when its person widened, since another DM can make the same form by hiding the entry meanwhile. A follow-up carries only the fields its person changed since the last send, so it never carries an audience they did not touch, and a **Make DM only** they tapped goes until an answer shows the entry DM only, even when the device's own copy shows it so already. The server raises `rev` at every change that names the current one, even a change that alters nothing, so a late copy of an older request meets `entry_changed`.

**The server's side** (D-261222-352). A narrowing applies whatever the revision: the route commits it and then answers `409 entry_changed` for anything else the request carried, as a result and never by a throw, since `withTx()` rolls back on one. A change that narrows and edits at the current revision applies both. A deletion at an older revision makes the entry DM only instead, so no co-DM's words are lost and no Player keeps reading. The change and delete routes answer `200 {deleted: true}` for an ID the page deleted. The delete route records an ID the page never held and answers the same, so a late add of it stores nothing, and only the change route answers `400 invalid_body` for an ID never held. So every `404` from an entry route is the page's or the campaign's. The server sets every label of a change, a kept handle's from the stored entry and a new one's by `newLabel()`, so an edit typed before a hide stores the hidden name nowhere, and the hide raises no `rev` (section 5.6). The queue never sends a page's `from` or the recap's acknowledgement, so a widening from it changes the entry alone (section 5.8).

A model of the table, two DMs and one device whose requests are lost, delayed, repeated and late, ran 2,000,000 random orders and found none that leaves an entry readable after the last DM to act on it hid it, removes a co-DM's words the device had not read before its person acted, or leaves the queue unemptied. Each rule of the last two paragraphs it can break, broken alone, failed one of the three, but the narrowing on a conflict, which the device's next send also covers ([Appendix F](#appendix-f-measured-numbers)).

Every answer the queue can meet is a retry, a pause or final. **Retry**, after the wait the answer gives, else a minute: no answer, a `5xx`, `429 busy`, `429 rate_limited`, which a replay of 200 entries meets at 120 writes a minute, and `409 page_space` and `507 storage_full` for three tries a minute apart. **Pause**: `401 no_session` holds the queue until the same account signs in again on the device. **Final for the entry**, which keeps the person's text with **Copy my text** and drops the entry from the queue: the table's answers, every other `400`, `409 log_full`, `409 session_planned` after another DM's **Undo** of Start, `409 page_in_trash`, `409 campaign_archived`, and `409 page_space` and `507 storage_full` after their third try. **Final for the queue**, as milestone 3's copies go, with D-261206-42's words: a `404` for the page or the campaign, `403 read_only`, as when the account stops being a DM, and `409 session_changed`, as signing out does. The queue also goes at sign out, counted in its line of unsaved changes, and at another account's sign-in. It holds only what its person typed, so it holds nothing the device was not sent.

### 5.8 Secrets and clues

**Saving.** Every **Reveal…** panel of milestone 4, a page's, a secret's, a real name's and a field value's, gains **Save for Session 12** for a DM beside **Reveal now** and **Cancel**, the panels of the DMs' parts of a Player's Character page included, naming the next session's short name, or **Save for the next session** when none is planned. It sends `POST .../sessions/clues` with the item and leaves the item as it is: its audience, history and times are untouched, so no reader can tell it was saved (D-261222-311). Saving an item already open on a checklist answers `200` with that one. The line says "Saved for Session 12. It's on that session's plan." with **Undo**. **Add a note** on a checklist writes a note there.

**The checklist** shows on a session's Plan and Reveal tabs. On the next session it lists first every open item saved for a session that is played, in the trash or deleted, or for none, each marked "From Session 11" with the session it was saved for, or with none "Saved from Mira Vell", or for a note "Saved earlier", then its own items in the order they were added. On any other planned session it lists its own items alone, and on a played session its own items with what became of each. So an item rolls forward at each read, from session to session until it is ticked, and **End session** writes nothing to the checklist (D-261222-312). Each open item shows its target's title as the DM reads it and what it is, "A secret on Mira Vell", "Mira Vell's real name", "Status of Mira Vell" or "The Sunken Temple", "In the trash" when its page is, **Reveal…**, a box to tick by hand and **Remove**. An untick by hand, or an **Undo** that reopens items, leaves an item done when its target was saved again since and is open on a checklist, which `session_clues_target` would otherwise refuse, so one target never has two open items and the open one keeps its place. An item reads only while the DM reads its target's page, so one on a page its owner made Only me leaves the list and every count as a deleted one does, and comes back with the page. The checklist has no live message: a tab reads it again when it opens, when it comes back into focus and after each write's answer, as it does spare names.

**Revealing.** **Reveal…** on a link opens that item's own panel and calls milestone 4's audience route with `from`, so every rule of milestone 4 and every hold of milestone 5 holds. In the same transaction the audience module ticks every open item that points at the item it widened, with the running session and the change's history row as `done_change`, so a reveal ticks its item wherever it is made, its own page included. **Reveal…** on a note opens the same panel and calls `POST .../clues/:clueId/reveal` with an entry ID the device made, which writes, under the running session's hold, a log entry with that ID, the note's text and the audience picked at the current time, marked `revealed`, a history row of item `entry` from only you to that audience, and the tick, in one transaction (D-261222-314). A repeat with the same entry ID answers the stored entry, recognized before an item already ticked answers `409 clue_done`, so a lost answer or two DMs at once reveal a note once. Outside a running session a note shows no **Reveal…**. Any item can be ticked by hand, for a clue the party learned at the table with nothing to share, and unticked: an untick whose target another open item already points at answers that item and leaves this one done. A ticked item reads "Revealed to the party in Session 12", "Shared with Bree in Session 12" or "Marked done in Session 12".

**Who receives it** (D-261222-345). A note's reveal and an entry's **Share with the party** reach only those who read the session page. The panel tests whether each reader it picks reads the page, and adds only those who do not to the page's audience, in the same hold through `server/audiences/` with its own history row and the recap's check of section 5.9. It names them and what they will then see: the session's title, date, cover, text and the party's log entries. A note revealed to Bree on a page Bree reads widens nothing. While the party cannot read the session page, the Log field's line says "The party can't read this session yet." with **Share session**, which widens the page to the party the same way. Each such reveal sends milestone 5b's notice and writes milestone 6's first-share row for each new reader of the entry, under milestone 5's before and after rule, so a Player who cannot read the page gets neither. Entries typed as Party send neither, as a typed entry records no history.

**Undo** (D-261222-346). Milestone 4's **Undo** after a reveal names the change it undoes, and reopens only the items whose `done_change` is still that change, so a tick or untick made since stays. A note's **Undo** (`POST .../clues/:clueId/reveal/undo`, with the entry's `rev`) sets its entry back to DM only through `server/audiences/` and reopens its item, in one narrowing hold.

**The session.** `recordChange()` reads the campaign's running session in its transaction and writes it as `session_id`, so every change of audience made while a session runs, a reveal or a hide, from the checklist or from any page, records that session (D-261222-313). Start and End are holds on the same executor, so a change records the session or none by which ran first.

**The Reveal tab** lists the checklist and, under "Revealed this session", every history row of the campaign whose session is this one, newest first (`GET .../reveals`), each with its item, its page's title as the DM reads it and who received it or lost it: "Shared with Bree", "The party", "Hidden from Corin". **Who knows what** and each page's history show "in Session 12" beside the time of each change with a session, and **Who knows what** lists, for a member, each log entry a note's reveal shared with them or with the party, "Learned in Session 12: The duke is a vampire", read under the entry's policy for that member (D-261222-315).

**What a Player gets.** Nothing. Checklist items are rows only a DM reads, and since a preview reads as the Player or the party, a preview reads none, saving changes no row a Player reads, and a saved item reaches a Player only when it is revealed, as any reveal does.

### 5.9 The recap

**Draft recap** (`POST .../recap/draft`) shows on the Recap tab of a running or played session with no recap. It runs on the campaign's executor as the page's hold and as the room's own edit (m5-coediting.md section 5.7), loading the room when none is loaded. While the body's last store was refused for room, it answers that store's reason and changes nothing, as milestone 5 refuses a secret action then, so the anchor below always names an item the stored body holds and an unstored removal never leaves the stored `at` behind (D-261222-336). It reads the session's entries whose audience is the party, in the log's order, never one only the DMs or chosen Players read (D-261222-309). It builds a paragraph from each, its mentions kept with their stored labels under new handles whose link rows keep their targets, and stops before the first entry that would take the recap or the page past a bound: a secret's 64 KiB, and the whole document's 500 handles and 512 KiB. Then, in one transaction, it writes the new secret only the DMs read with its state under a new history, its link rows, the session's `recap_id` and the mark `copied` on each entry it copied. The secret's anchor takes milestone 4c's form: after the body's last top-level block, with `assoc` -1, so it names that block's item, and never an end position with `assoc` 0, which would float past later blocks and break milestone 5's form. The draft stores no other document, so every other timer of the room runs on as it was (m5-coediting.md section 5.8), and only after the confirmed commit does it apply the secret to the room and relay `update.secrets.add` to the DMs on the page. A page at its 100 secrets answers `400 page_too_big` with `part: "secrets"`, and the DMs' budget, the free disk, the trash, an archived campaign and a room that cannot load answer `409 page_space`, `507 storage_full`, `409 page_in_trash`, `409 campaign_archived` and `429 busy`. When the draft stops early, its answer's `cut` gives the time of the first entry left out, and the Recap tab shows the DM who drafted "The draft stops at 2:41, where the recap reaches its size limit.": words on the screen, never text in the recap. With no party entry the button reads **Write recap** and adds an empty recap secret only the DMs read, set as `recap_id` the same way, so every recap is shared the same way and nobody writes a recap into the body that every reader of a shared session watches (D-261222-337). A session with a recap answers `409 recap_exists`: the DM deletes the recap's secret to draft again. The draft is a copy, never a summary, and the DM edits it in the body's editor (exploration.md decision 3).

**Share with the party** (`POST .../recap/share`) is the Recap tab's primary action while the party does not read the recap. Its request carries `recap`, the recap's ID the screen read, `from`, the audiences of the page and of the recap the screen read, and `changed`, the count the panel showed. In one hold and one transaction through `server/audiences/`, under the session's row lock, it compares `recap` with `recap_id` (`409 recap_replaced` with the current one, or `409 no_recap` when there is none), checks `changed` against `recap_changed` (`409 recap_check` with the count), widens the session page to the party when the party does not read it, from only the DMs or from chosen Players alike, then widens the recap's secret, and writes two history rows with their session (D-261222-310). Its panel says "Share Session 12's recap with the party? They see it right away, with a notice. You can hide it again, but anyone who read it will remember.", and when the party does not read the session, "This also shows the party the session: its title, date, cover, its text outside the recap and the party's log entries." **Hide again** on the recap is milestone 4c's, on its secret.

**Entries changed after the draft** (D-261222-335). When an entry the draft marked `copied` is made DM only, deleted or has its text edited, its mark becomes `changed`, or goes with its row, and `recap_changed` rises by one, so each entry counts once. A mark is writer-only, moves no time and raises no `rev`, so a draft never makes a co-DM's edit meet `409 entry_changed`, and the hide's rewrite raises no count. While the count is above 0, every panel that would let someone read the recap who could not before shows "2 log entries in this draft changed, were deleted or went DM only since. Check the recap." and sends the count it showed. The check lives in `server/audiences/`: any change that widens who reads the recap, of its secret or of its session page, by **Share with the party**, milestone 4c's **Reveal…** on the secret or the page, or **Share session** (section 5.8), for the party or for chosen Players, needs the exact count, else `409 recap_check`. Nothing blocks harder, since the recap is the DM's own text from the draft on and the server cannot tell whether the DM took the words out, and nothing but the DM changes it (D-261222-330). Narrowing an entry answers `inRecap` while the recap exists, with "This entry was in the recap's draft. Check the recap before you share it.", or once the party reads the recap, "The party reads the recap this entry was drafted into. Edit the recap to take it out." Deleting the recap's secret sets `recap_id` to null through its foreign key, and `hoard_recap_gone()` clears the marks and the count in the same transaction.

### 5.10 The capture inbox and spare names

**Make a page** on an entry asks for a type and a title, the entry's first words up to 80 code points, makes the page through milestone 3's create route, only you and within the DMs' cap and budget, and opens it, and its editor adds the entry's paragraph, mentions with their targets, as its first block through milestone 5's live edit. **Add to page** picks a page the DM writes from the match menu and opens it with the entry's paragraph added at its end. An entry goes in as text only when the party reads it now: its audience is `party`, and its session page's is `party` outside the trash, read fresh from the server when it is filed. Every other entry, and every entry filed with no connection, goes in as a new secret only you see, in **Make a page** and **Add to page** alike, whatever the target's audience is at that moment, so a later reveal of the target shows no entry nobody shared (D-261222-325). For an entry that must be a secret, the picker leaves out pages that cannot hold one, such as a page with an owner. Either then marks the entry filed with `filed_to`, which shows to DMs as "Filed in Mira Vell" and keeps the entry in its place.

**Spare names for improvised characters** is a panel on the Sessions list for DMs: names pasted one a line (`POST .../spare-names`), each a title by milestone 3's rule, up to 500 a campaign, listed in order with the used ones crossed off, each with **Remove**. **Name idea** under the log field takes the next name not crossed off: `POST .../spare-names/:nameId/use` makes a stub Person with that title, only you, by the stub rules and within the DMs' cap and budget, and crosses the name off in the same transaction, and the field gains a mention of it (D-261222-324). A name another DM used meanwhile answers `409 name_used` and the chip takes the next. Name ideas need a connection, and offline the chip says so. With no name left, the chip says "No spare names left. Add some from Sessions."

### 5.11 Open beside

**Open beside** opens a page in a column next to the page in front: `⌘`-click on macOS, or `Ctrl`-click elsewhere, on any page link, mention, list row, lane chip or **Linked from** row, `⌥Enter` on macOS or `Alt+Enter` elsewhere on one that has focus, or **Open beside** in a link's or a row's page menu, which its hover card shows on a laptop and its long press on a phone (D-261222-322). On macOS `Ctrl`-click stays the context menu. From 1,600 px, two columns fit beside the page in front, and from 1,024 px one, and opening another when they are full replaces the last. Narrower, the page opens as a sheet over the current one, one at a time, closed by **Close** or by dragging it down. A middle-click and the browser's own link menu still open a new tab. Each column is a whole page, laid out as on a phone, with its own tabs, status and editor, **Close** and **Open here**, which makes it the page in front. A page already in front or beside is focused rather than opened twice.

Each column's page is a subscription of the tab's one socket, within its 4 pages, so the page in front and its two columns, or the page and a sheet, take at most 3 of them (D-261222-323). Each device remembers its columns by page ID alone, in `localStorage` under `hoard.beside.<account>.<campaign>`, opens them again on its next visit to the campaign, drops a column whose page answers `404`, and forgets them at sign out and at another account's sign-in. A preview previews every column. Each column is a region named by its page's title, focus moves into a new column, and `Esc` closes a sheet.

### 5.12 Preview as, history and the projection

`server/pages/project.ts` gains `projectLane()`, `projectLog()` and `projectSessionState()`, and reads entries' text only there. **Preview as** a Player on a session page reads the lane, the log and the Recap tab as that Player, and never the plan, the checklist or the Reveal tab, whose routes answer a previewing DM `400 previewing`. A page's history route lists the changes of its entries' audiences beside its others, with their sessions. The page's time for a reader moves as section 5.6 says, so a DM-only entry never moves it for a Player.

### 5.13 Phones

On a DM's phone with a running session's page open, the bottom bar holds **Log**, **Plan**, **Reveal** and **People** with the clock, and leaving the page gives back the DMs' bar of section 5.14. The log field sits above the bar with the switch at its left edge and the chips under it in a row that scrolls sideways, every target 44 px. The lane, the tab row and the chips never wrap. **Open beside** is a sheet. A Player's phone shows a running session's Log tab as a list that grows live, with the screen kept awake.

### 5.14 The homes' session parts

Milestone 6 builds the homes and leaves these to this milestone, which comes after it, in a commit of their own (D-261222-347):

- **The DM's home** gains the next session at the top, above **Pinned**: its chip and date with **Start session** and its line while it is planned, or the clock with **Open the log** while it runs, and **New session** when none is planned. A preview shows none of it, as the lane's `next` is the DMs' alone.
- **A Player's home** gains **The last recap**: the recap of the newest played session the viewer reads whose recap secret they read, with the session's short name, its date and **Open**, read through the projection, so no session or recap the viewer cannot read is ever named. With none, the card is not drawn.
- **New for you** starts at the start of the newest played session the viewer reads, so what was revealed at the table last time is still on the list, and a session the viewer cannot read never moves it. With none, or one that started more than 30 days ago, it covers the last 30 days, since milestone 6 deletes first-share rows older than that. The home passes that time to milestone 6's `hoard_new_for_you(since)` (D-261222-348).
- **The DMs' phone bar.** Milestone 6 gives Players and Viewers a bar and leaves DMs their **Menu** button until now. A DM's phone gets **Home**, **Browse**, **Sessions** and **Party notes**, each a 44 px target with its icon over its label, above the home bar's inset, and while a session runs **Sessions** reads **Tonight** with the clock and opens its Log tab. On a running session's page, section 5.13's bar takes its place (D-261222-349).

**What you missed** stays v1, with attendance.

## 6. Locks and races

1. **Order.** Milestone 5's: in memory first, the campaign's executors, then the campaign's lock (shared for every write here), then rows: the session page's, its `game_sessions` row, its entries in ID order, its checklist items in ID order, then milestone 4's history order and the audience's `page_bytes` row. A note's reveal takes the running session's page row, then the note's row.
2. **Two Start sessions.** The partial unique index refuses the second as `409 session_running`, whichever of the campaign's sessions it starts.
3. **A reveal and Start or End.** Both are holds on the campaign's executor, so a reveal records the session as it stood when its hold ran, never a state that changed between its read and its commit.
4. **The draft and the log.** Draft recap is a hold, so it reads every entry committed before it and none after, and no audience change lands between its read and its commit. An entry changed later raises section 5.9's count.
5. **Two DMs on one entry.** `rev` refuses the later change, but for a narrowing, which applies, and the later deletion, which hides the entry instead, so each DM's words survive.
6. **A resend after a lost answer or after a deletion.** The entry's ID answers the stored entry or `deleted`, never a second row, and never brings a deleted entry back. A resend carries the entry's final form, so an add that arrives late, after the device narrowed or deleted the entry, either finds the ID held and gets section 5.7's follow-up, or finds it deleted.
7. **An item and its target.** A target deleted takes its item. A reveal from a checklist drawn before another DM changed the item's audience answers `409 audience_changed` through `from` (D-261207-7), and the screen reads the checklist again. The reveal's hold runs between edits on the executor, so the readers it adds receive the secret's document with every edit accepted before it, and every later edit as it comes (m5-coediting.md section 5.9). A reveal ticks only items open at its commit. Two ticks of one item serialize on its row and the later wins, and two reveals of one note with one entry ID write one entry.
8. **A note's reveal and End session.** The reveal runs under the running session's hold and reads the running session under it, so after End it answers `409 no_session_running` and writes nothing.
9. **Access changes.** A page hidden again, trashed or deleted, a role changed and a member removed run as milestone 5's holds, and the recheck sends `log` with `reset` or `closed` as section 5.6 says. A DM demoted while their phone queues entries meets `403 read_only` and the queue goes with D-261206-42's words.
10. **The recap's secret.** Deleting it sets `recap_id` to null through its foreign key, and **Share with the party** then answers `409 no_recap`. A share compares the recap's ID and the count under the session's row lock, so a panel opened before another DM deleted the recap and drafted another answers `409 recap_replaced` and never shares a recap its DM did not see. A hide of the recap while a share runs serializes on the page's row, and `from` refuses the stale one.
11. **New session.** Two at once serialize on the cap's lock and take the next numbers.

The randomized test for section 12's Races row runs three DM sockets and two Players' sockets over random delays with entries added, edited, retimed, moved between Party and DM only and deleted, resends after lost answers, offline queues replayed late, Start, its Undo and End, drafts and shares, notes revealed and items ticked, hides of the session page and of the recap, role changes and removals, and the 60-second check, and checks after every step that no Player's socket received an entry, or its text, while its audience excluded them, that no socket of a non-DM, a demoted DM's included, received the plan or an update of it, that no socket received a `log` for a change that left its viewer's form as it was, that every entry a device queued is stored, refused with words or still queued, that once quiet each socket's log equals `GET .../log` for its viewer, that at most one session runs, that each draft holds only text of entries the party read when it ran, that no change widened who reads a recap with a count other than its session's, and that each page's `text_bytes` and `dm_bytes` equal `hoard_count_page()`.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| An entry | one paragraph, 1,000 code points of text, 20 mentions, its JSON at most 16 KiB | `400 invalid_body` |
| Entries | 1,000 live a session, and 4,000 IDs held and deleted over its life, each deleted ID counting 64 bytes | `409 log_full`, never for a deletion |
| A log read | 200 entries or 1 MiB an answer, whichever comes first | **Earlier entries** |
| The plan | 256 KiB of JSON and 50 scenes, its own bound, outside the page's 100 secrets and its whole document's 512 KiB | `refused` with `too_big` or `invalid` |
| A recap's draft | a secret's 64 KiB | the draft stops, with its line |
| Checklist | 200 items saved for a session, 300 code points a note, 5,000 open items a campaign and its newest 5,000 done ones, a tick past them deleting the oldest done one | `409 checklist_full` for a save, never for a tick |
| Spare names | 500 a campaign, each a title | `409 names_full` |
| The lane | unpaged: every session page the viewer reads, at most the campaign's page cap | none |
| Running sessions | 1 a campaign | `409 session_running` |
| Columns | 2 beside from 1,600 px, 1 from 1,024 px, a sheet narrower | the last column replaced |
| Device queue | 200 entries and 512 KiB a device | the field says the queue is full and keeps the text in the field |
| Writes | `page:writes`, 120 a minute a session, for every write here | `429 rate_limited` |
| Text | every entry, note and name `isWellFormed()` and free of U+0000 | `400 invalid_body` |

Entries count in their session page's `dm_bytes` against `PAGE_BYTES_DMS`, so a full DMs' budget refuses an entry with `409 page_space` and the device keeps it with words (section 5.7), while a narrowing or a deletion is never refused, as milestone 6 has it. A session at every bound holds 1,000 entries of 16 KiB, about 16 MiB, within the DMs' budget. The plan sits outside milestone 5's whole-document bound, so a session page's room can hold a full page and a 256 KiB plan beside it. Commit 2 runs milestone 5's full-load memory gate again with a plan at its bound beside a page at its own, and if the gate fails, the plan's bound comes down until it passes (D-261222-333).

## 8. Screens

They follow ux-pass.md section 2 and milestones 3 to 5: phones first, 44 px targets, 16 px inputs, labels that never wrap, and color never alone. [Appendix C](#appendix-c-screen-states-and-words) gives each state's words.

- **The lane** above every session page and on the Sessions list, with **New session** for DMs as the list's primary action.
- **The session page**: the tab row, **Start session** and its line or the clock and **End session**, the side panel, and the Recap tab's **Draft recap**, **Write recap** or **Share with the party** as its primary.
- **The Plan tab**: scene cards with their handles and **Main encounter**, **Add a scene**, the checklist with **Add a note**, and People beside it from 1,024 px.
- **The homes**: the DM's next session card, a Player's last recap and the DMs' phone bar.
- **The Log tab**: the entries, the field with its switch, its two states and the chips, "Not sent yet", the entry menu, **Change time**'s clock picker, kept text after a refusal and **Earlier entries**.
- **The Reveal tab**: the checklist with **Reveal…**, the boxes and "From Session 11", and "Revealed this session".
- **The Reveal… panel**: **Save for Session 12** beside **Reveal now** and **Cancel**.
- **The header's clock** and the bar with **Open the log** on DM devices.
- **Spare names** on the Sessions list.
- **Open beside**: columns, sheets, **Close** and **Open here**.
- **On a phone**: the running session's bottom bar and the field above it.

The browser tests take each state at 320, 360, 390 and 768 px and at 1,280 and 1,600 px, with a 40-character display name, an 80-character session title, a 1,000-character entry and three columns, and fail on sideways overflow and a wrapped label.

## 9. Logs

**Start session**, its **Undo** and **End session** write one info line each with the campaign's and page's IDs. **Draft recap** writes one with the IDs, the count of entries read and the draft's bytes, and a note's reveal one with the IDs and the audience's kind, as `audience changed` does. A refused write writes milestone 3's refusal line. An entry's add, change or deletion writes no line, as a save writes none. No entry's text, note, name, title, label or display name is ever logged. The log canaries send an entry's text, a note, a spare name and a plan's sentence through every route and message of this note and find none of them in any line.

## 10. Where the code comes from

- **Hoard:** milestone 3's match menu, create row, `checkBody()`, handles, labels and sentences, the copy store with its epochs and `hoard.storage`, and the create route, milestone 4's `server/audiences/`, `recordChange()`, the **Reveal…** panel, history and **Who knows what**, milestone 4c's secrets, `newLabel()` and the hide's rewrite, and milestone 5's rooms, executor, holds, `deliver()`, the binding and its undo, and the socket's welcome and pong.
- **RaccoonVTT:** nothing is copied, as D-261222-129 has it for milestone 5. Its Lucide icon set gives the coin, clock and columns icons, credited in CREDITS.md.
- **Dependencies:** none new. The Screen Wake Lock API is the browser's.

## 11. Hooks for later milestones

[Appendix H](#appendix-h-hooks-for-later-milestones) says where the homes, the Journal, search, the jump box, export and import, and v1's session features hook into this milestone, and what this note assumes of milestones 6 and 8.

## 12. Tests

Milestones 3 to 5's suites and file names. Socket tests use real sockets against the app on a test database, as milestone 5's do, and browser tests run two or three contexts at once.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 5's, the format stays 1, the five tables' and new columns' grants, policies and triggers and no others, `game_sessions` made with every DM Session page and by the backfill and the startup step for one without, the partial unique index, the plan's two checks, `page_secrets_tab_kind` and `page_secrets_plan_check`, present by name after a fresh run and after a second one and refusing any audience but `dms`, readers or an anchor, one plan a page, `session_log_deleted` read only under W, `hoard_count_page()` counting entries, their link rows, deleted IDs and the plan in `dm_bytes` after a fresh run and a second one, milestone 6's anchor and placing steps passing over the plan, `reveals.item` taking `entry`, the source test's list of writer-only columns and the link map's rows with no `source_entry`, real inserts of `source_entry`, `session_id` and `entry_id` as the app's role, no update of `source_entry`, the replaced `reveals_key_check` and `page_links_source_check`, the triggers `log_readers`, `log_deleting` and `recap_gone` with a delete of an entry taking the history lock, and the source test failing a query or definer function that reads `page_secrets` and names no `tab` | integration |
| Row-level security | Every role, a member who left, a preview of a Player and of the party, and no scope, reading and writing each new table: entries by audience as the secrets' cases, a plan never to a Player or a preview, checklist items and spare names to DMs alone, link rows of an entry under its policy, and a departing Player leaving every entry's readers with an emptied list falling back to `dms` | integration, property |
| The lane and the page | The lane's order by each viewer's own values with a DM-only Number, a hidden session absent, a trashed one absent, the chips' words, **New session**'s numbers with two DMs at once, a Player's Session, **New party page** and party editing on a Session page meeting milestone 6's check, the tabs each viewer sees with an empty tab never drawn for a reader or a preview and every tab drawn for a DM writer, and the side panel | integration, browser |
| The plan | The template, the schema's refusals in each part, the structure walk's allowlist for scenes, one `main` kept, one `opening` and one `stop` kept after two template restores at once, an empty plan's template, the plan's edits refused when grouped with another document, an `edit` whose `add`, `delete` or `move` names the plan answering `invalid`, the checklist refusing the plan as a target, each path of Appendix I on its side of the plan, a body store keeping the plan's link rows attached, a hide relabeling a 200 KiB plan without a refusal, no socket of a non-DM or a demoted DM receiving the plan or an update of it, links and images in the plan read by DMs alone, **Linked from** with a plan sentence for a Player and a DM, **Duplicate**, the full-load memory gate with a plan at its bound, and People's order | integration, unit, browser |
| Start and End | Each state change, `session_running`, `session_started`, `session_state`, a trashed session, `session` reaching every member socket that reads the page and no other, `startedAt` and `endedAt` to every reader, `mine` on the starting account's sockets alone with two accounts on several devices each, the starting DM's tabs opening the log and a previewing tab staying, the clock from `now` with a skewed device clock, the trash and **Change type** refusals, **Change type** deleting the run before the type and inserting it after, End's **Undo** within 12 hours, after another session started, in the trash, repeated and past 12 hours, and the wake lock taken on every tab of a running session's page and released | integration, browser |
| The log's routes | Each check of section 5.5 at its bound and one past it, an ID resent before and after its answer and after another DM's deletion, `rev` refusing the later of two changes, times clamped to the span before and after the end, two DMs adding at the same `at` at once, ordered by `created_at`, then ID, labels set by the server whatever the device sent, `link_refused`, `page_space` refusing the entry whole, deletion stamps, and a Player's every write `403 read_only`, 4,000 IDs reached by repeated adds and deletions with a held entry's deletion never refused and an unknown ID's deletion at the cap recording nothing, a new handle the page already holds refused and an edit keeping its own, text and audience changed in one request, the route declaring a narrowing hold, **Undo** of a chosen entry coming back DM only, and deleting a revealed entry taking its history | integration |
| The log, live | Each write sending `log` to exactly the sockets whose viewer's form of the entry changed, read before the transaction and after the commit, with `before` in each entry, filing a party entry and a draft's marks sending a Player nothing, a narrowing's removal before any later task, `reset` on a role change, a page hidden, a trash and the 60-second check, and the hide's rewrite relabeling entries and sending them. For a Player, a read racing a narrowing, a deletion, a `reset` and a first subscription, a removal applied at once and never brought back by an answer, the buffer's bound dropping the answer, a tab with no socket reading twice, and **Earlier entries** after **Change time** moved an entry before the oldest loaded place, skipping none. A party entry moving the page's own time, a DM-only or chosen one writing the stamps of its readers alone, and an audience change, a filing, a mark and the hide's rewrite moving no time | integration |
| Twins | Milestone 4's route twins and milestone 5's socket twins grown so the twin campaigns also differ in plans, DM-only and chosen entries the viewer cannot read, added and deleted between party ones, their edits, times, audiences and deletions, checklist items saved, ticked and removed, spare names, drafts on sessions the viewer cannot read, a running session they cannot read started and ended, and a played session they cannot read beside the ones they do, with every viewer's answers, messages, `reset`s, rate spend and the page time they read equal in both and no canary in any answer, message or log line | property, integration |
| Projection | Random campaigns with sessions, plans, entries of every audience, checklists and recaps, against the independent model: each answer and each `log` concerns only entries the viewer reads at that moment, the lane only sessions they read in their own order, and no answer a Player or a preview receives holds a plan, a checklist item or a saved item's state | property, integration |
| The recap | A property test over random logs with canaries in DM-only and chosen entries: no draft holds a DM-only or chosen entry's text, mention or link row, and every party entry's text appears in order until the bound. The draft stopping at each bound, a secret's 64 KiB, 26 entries of 20 mentions past the 500 handles and the 512 KiB beside a full body, and refused at the page's 100 secrets, `page_space`, `storage_full`, the trash, an archived campaign and a room that cannot load. The secret, its state, link rows, `recap_id` and marks in one transaction, with the process stopped at the commit's edge leaving all or none. No other document stored and every other timer kept, in the socket and HTTP twins. With the DMs' budget filled so a new last block stays unstored, a draft answering the store's reason with no row and no `recap_id`, and a draft while body text waits on its timer leaving a stored anchor that resolves to its `at` in `body_ydoc`, both for **Write recap** too. **Write recap** with no party entry, `recap_exists`, the draft reaching DMs alone after its commit. Share widening a page only the DMs read and a page chosen Players read, with two history rows, `from` refusing a stale share, `no_recap`, `recap_replaced` after another DM deleted and drafted again, `recap_check` with a stale count, and milestone 4c's **Reveal…** on the secret or the page and **Share session** refused without the count. Marks counting each entry once over a narrowing, an edit and a deletion, the hide's rewrite raising none, a mark moving no time and no `rev`, deleting the recap clearing marks and count, and `inRecap` before and after the share | property, integration |
| Secrets and clues | Save for from each item's panel, a Player's Character page's DM parts included, leaving the item's audience, history and times unchanged, saving twice, roll forward over played, trashed and deleted sessions and none with each label, the next session's order, an untick and an Undo while the same target is open again, a reveal from the checklist and from the item's own page each ticking every open item that points at it, a note's reveal writing its entry, history row and tick in one transaction and `no_session_running` outside play, a repeat after a lost answer and two DMs at once writing one entry, `clue_done` for a note ticked otherwise, a note revealed to Bree on a page only the DMs read adding Bree alone and one on a page Bree reads widening nothing, **Share session**, the notice and the first-share row for each new reader and none for a typed entry, Undo reopening only the ticks its reveal made and a note's Undo setting its entry DM only, ticks by hand and an untick meeting another open item, an item on a page made Only me leaving the list and every count and coming back, repeated saves and ticks at 5,000 open and 5,000 done deleting the oldest done one, a session's deletion, the check tying an item's target to its columns, and every change recording the running session | integration |
| History and Who knows what | Each change's session in the history and in **Who knows what**, entries from a note's reveal listed for their readers and the party and never for anyone else, an entry's audience change in its page's history, and the Reveal tab's list with a DM-only route | integration |
| Device queue | One final form for each entry, edits, an audience change and a deletion folding into an unsent add, an entry deleted before its first send never sent, one tab sending for many, and with a Player's socket open, a lost first send then **Make DM only**, a lost first send then a deletion, and a stored entry given new text and narrowed offline, each reaching no Player socket with the withdrawn text or audience. Every cell of section 5.7's table, each with a Player's socket open: a lost answer, then a co-DM's **Make DM only**, edit or deletion, then the reconnect, a narrowing and a deletion after a co-DM's typo fix, an old deletion hiding the entry, an answer showing the device's own form, a widening that stays at its revision, a late copy of an older widening after the narrowing that followed it, and an edit typed before a hide and sent after it storing the new name. The table as a model over random orders of two DMs and lost, late and repeated requests, checking that no order leaves an entry readable after the last DM to act on it hid it, that no co-DM's words go unread, and that the queue empties. A conflict read after its `409` showing the narrowing stored, text and audience in one request and one transaction, deletions one at a time with `429 busy` sent again, every answer of section 5.7 taken as a retry, a pause or final, `401` pausing until the same account signs in and `session_changed` ending the queue, a replay of 200 entries past 120 writes a minute, the queue's bounds, sign-out, another account, a `404` and a demotion deleting it, and a model test of random drops and refusals keeping every typed entry stored, refused with words or queued | unit, property, browser |
| Homes | The DM's next session card planned, running and with none, a preview showing none, a Player's last recap only when they read both the session and its recap, **New for you** starting at the newest played session the viewer reads, with a twin where a newer played session they cannot read leaves the start where it was, 30 days back for a session that started before that, and 30 days with none, and the DMs' phone bar with **Tonight** while a session runs | integration, property, browser |
| Capture inbox and spare names | **Make a page** and **Add to page** with mentions kept, as text only for a party entry of a session the party reads outside the trash, and as a secret only you see for a DM-only entry, a chosen entry, a party entry of a session only the DMs or chosen Players read or in the trash, and any entry filed offline or from a device whose copy is stale after a co-DM narrowed it, whatever the target's audience, with a later reveal of the target showing none of them, the picker leaving out pages that cannot hold a secret for such an entry, the filing mark, names pasted at the bound, **Name idea** making the stub and crossing the name off in one transaction, `name_used` with two DMs, and the offline and empty words | integration, browser |
| Open beside | `⌘`-click on macOS and `Ctrl`-click elsewhere at each width, `Ctrl`-click on macOS left to the context menu, `⌥Enter` and `Alt+Enter` on a focused link, the page menu's item, a middle-click untouched, columns at 1,024 and 1,600 px and a sheet below, the fourth page within the socket's 4, columns remembered and dropped on a `404` and at sign out, a preview in every column, focus and `Esc` | browser, unit |
| Logs | The canaries through every route and message of this note | integration |
| Races | Section 6's randomized test with its invariants | property, integration |
| Narrow screens | Every state of Appendix C at the four widths, 1,280 and 1,600 px | browser |
| Flows end to end | A DM plans Session 12 with three scenes, one the main encounter, saves a secret from Mira Vell's page for it, starts it on a laptop while a phone opens the log, logs three entries on the phone, one DM only and one offline, while a Player's browser shows the two party entries arrive and never the third, reveals the saved secret from the Reveal tab and the Player sees it with its notice, ends the session, drafts the recap, which holds the two party entries alone, edits it and shares it, and the Player reads it. A second DM edits the same entry and meets the conflict words. Session 13's plan shows a note not revealed "From Session 12". A Viewer's preview shows no plan, checklist or DM-only entry | browser |

## 13. Build plan

One commit per creation point, each with its tests, FEATURES.md, docs/operations.md where it changes, and the assurance case's claims it makes true, from "must" to "does", with links. Nine commits, one reviewed stack, so no split (D-261222-331).

1. `feat(sessions): keep each session's state, plan, log and checklist under row-level security`, with section 1's tables and columns, section 2's policies, grants and triggers, the backfill and its startup step, `hoard_count_page()` with entries and the plan in `dm_bytes`, milestone 6's anchor and placing steps passing over a secret with a `tab`, the `page_secrets` source test, the projection's reads, and the Schema and Row-level security rows.
2. `feat(sessions): show the session lane and plan a session's scenes`, with the lane route and its order, **New session**, the type pickers leaving Session out for Players, which milestone 6's check refuses, the tabs and their rules, the plan's schema, its part in the room, `opened`'s `plan`, the corrections, People, **Duplicate**'s plan, the full-load gate with a plan at its bound, and The lane and the page and The plan rows.
3. `feat(sessions): start and end a session with its clock on every dm device`, with the four routes, `session` and the socket's `now`, the clock, the log opened on the starting DM's tabs, the wake lock, the trash and **Change type** refusals, the phone's bottom bar for a running session, and the Start and End row.
4. `feat(sessions): log play live from a phone, each entry for the party or the dms alone`, with the log's routes and checks, its link rows, history of its audience changes, `log` and its rechecks, the hide's rewrite of entries, the device queue, the field, its switch and chips, the entry menu, and The log's routes, The log, live, Device queue, Twins, Projection and Logs rows, which commits 5 and 6 grow.
5. `feat(sessions): save reveals for a session and roll the unrevealed forward`, with the checklist's routes, **Save for Session 12** in every panel, ticks in the audience module, a note's reveal, `session_id` on every change, the Reveal tab, the history's and **Who knows what**'s sessions and entries, and the Secrets and clues and History and Who knows what rows.
6. `feat(sessions): draft the recap from the party's log entries and share it`, with the draft as the room's own edit in one transaction, **Write recap**, the marks and their count, the share and its check in `server/audiences/`, `hoard_recap_gone()`, `inRecap`, and The recap row.
7. `feat(sessions): show the next session and the last recap on the homes and give dms their phone bar`, with section 5.14, **New for you**'s start, and the Homes row.
8. `feat(sessions): file log entries into pages and keep spare names for improvised characters`, with **Make a page**, **Add to page**, the filing mark, spare names and **Name idea**, and the Capture inbox and spare names row.
9. `feat(pages): open a page beside the one in front`, with the columns, the sheet, `⌘`-click on macOS and `Ctrl`-click elsewhere, the focused link's key and the page menu's item, the device's memory, and the Open beside, Narrow screens, Races and Flows end to end rows.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the table names `game_sessions` and `session_log`, apart from sign-in sessions (1), the order of the lane by Number, then Date (5.1), the template's three scenes (5.1), the tab a session opens on (5.2), the `sceneTitle` line (5.3), the clock's hours and minutes and its place in the header (5.4), the switch starting at Party (5.5), Shift+Enter adding nothing (5.5), **Undo** after a deletion adding the text again (5.5), the newest 200 entries first (5.6), the queue's 200 entries and 512 KiB and its three tries (5.7), the order of the checklist (5.8), "Saved from Mira Vell" for an item saved with no session (5.8), the draft's paragraph a party entry (5.9), Make a page's title from the entry's first words (5.10), the spare names panel on the Sessions list (5.10), the columns' memory per campaign (5.11), the DMs' phone bar and the last recap's card (5.14), and the bounds of section 7. mvp.md's "page menu" is read as each link's and each list row's menu, since the page in front is already open. It also adds these beyond mvp.md's list: **Undo** after Start session and after End session, ticking an item by hand, **Remove** on an item, the filing mark, and **Open here**.

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions, on 2026-12-22. Each names what it rejected and why.

- **D-261222-301. A session is a page of type Session that the DMs write, and its run is a row of its own table.** Rejected: a table of sessions apart from pages, which mvp.md and exploration.md rule out ("Each session is a page"), and the state as a field, which every writer edits as text and a true value could hide from some DMs. Why: every rule pages already keep, audience, alias, history, trash, live editing and **Linked from**, holds for a session for free, and the state stays a row only the routes write.
- **D-261222-302. Three states, planned, running and played, shown as Planned, Tonight and Played, one running at a time, ended by End session.** Rejected: **Tonight** by date, since a session's date has no time zone and a session can run in the afternoon, several sessions running at once, which the clock and the log's place cannot follow, and the earlier "Complete session" on the button, where ux-pass.md's glossary gives **End session**. Why: ux-pass.md's chips name the state, and one table plays one session at a time.
- **D-261222-303. The plan is one part of the session page kept in `page_secrets` with `tab = 'plan'`, held to the DMs alone by a check, and never shared.** Rejected: a shareable plan, which no source asks for and which would publish scenes that may never happen, a table of its own, which repeats every policy and room path a secret already has and adds new ways to get one wrong, and the page's body, which every reader of the page reads. Why: the brief's "players see nothing of a plan unless it is shared" is kept by sharing nothing of it but what a reveal of a checklist item or a log entry shares, and the database itself, through the check and 4c's unchanged policy, keeps it from every Player and every preview whatever a query forgets. A table of its own was weighed again after review and is no safer: the check and the policy give the same guarantee, and milestone 5 addresses documents by secret ID, so a table would repeat room code. [Appendix I](#appendix-i-paths-that-read-page_secrets) gives each path that reads `page_secrets` its side, so no naive filter breaks link sync, the rewrite or a recheck.
- **D-261222-304. Scenes are nodes of the plan's one document, with a kind and a main mark, and the server keeps one main.** Rejected: a document a scene, which puts up to 50 editors on a phone and needs row changes for their order, and headings in plain text, which give no unit to drag and no place for the mark. Why: one editor, one undo, and the drag mvp.md asks for, with its concurrent edge named as milestone 5 names it.
- **D-261222-305. Log entries are rows, written through routes under holds and delivered by `deliver()`, and changed by revision.** Rejected: a Yjs document an entry, past milestone 5's 100 documents a page within one session, and one Yjs document for the whole log, which has one audience while each entry has its own. Why: milestone 5's hook names `deliver()` for the log, an entry is one line written once and changed rarely, and a route reuses the limits, CSRF checks, twins and holds every write already has, while the revision keeps both DMs' words.
- **D-261222-306. An entry is one paragraph of text and mentions, at most 1,000 code points, with no images in this milestone.** Rejected: rich text and pictures in the field, which mvp.md does not list for the log and which a phone at the table does not need. Why: "One field, and Enter adds the entry", and m4b's hook for images in log entries stays for the milestone that adds them.
- **D-261222-307. An entry's time is the server's clock as the device estimates it from `welcome` and `pong`, clamped to the session's span.** Rejected: the device's own clock, which can be minutes off, and the server's arrival time, which would stamp an offline entry with the time it was sent. Why: "sent in order, with their times", on one clock for every device.
- **D-261222-308. The Recap tab is the session page's body, and the recap is a secret Draft recap adds to it.** Rejected: the body itself as the recap, which every reader of a shared session would watch the DM write, and a document kind of its own, which repeats a secret's audience, history, reveal and live editing. Why: "The recap starts as only you, and Share with the party shares it" is exactly a secret only you see and its reveal, and a session page's body, which exists today, stays shown. **Write recap** adds the same secret empty when no party entry exists (D-261222-337).
- **D-261222-309. The server drafts the recap from the entries whose audience is the party, never chosen or DM-only ones, one recap at a time, drafted again only after the DM deletes it, stopping before every bound the secret or the page has.** Rejected: a draft built on the device from what its screen holds, which no server test can hold to the rule, and entries shared with chosen Players, which the party does not read. Why: "DM-only entries never go in", tested on the one path that builds the draft, and the draft is the DM's to edit from then on.
- **D-261222-310. Share with the party shares the session page too when the party does not read it, from only the DMs or from chosen Players, in one request that names the recap it saw, with two history rows.** Rejected: two steps, which leave a shared recap on a session nobody else can open, widening only a page the DMs alone read, which leaves a recap "shared with the party" that only Bree can open, and a request that names no recap, which would share a recap another DM drafted after the panel opened. Why: "Share with the party shares it" in one tap, and the panel says plainly what else the party then sees.
- **D-261222-311. Checklist items are rows only DMs read, a link only while the DM reads its target's page: a note, or a link to a page, secret, real name or field value, the DMs' parts of a Player's Character page included, at most 5,000 open and the newest 5,000 done a campaign.** Rejected: items readable by those who read their target, which would tell a Player what is planned for them, items only of pages, which leaves out mvp.md's "a link to a secret", a lifetime cap of 5,000 open and done, which fills after about 17 items a session for 300 sessions, and a cap on open items alone, which leaves done ones without bound, and notes that hold mentions, as mvp.md's "a secret on the plan" might read, which would need link rows read under the DMs' policy for a line that is only a reminder for the table. Why: mvp.md's two kinds, a saved item must change nothing a Player reads, and an item on a page its owner hid must leave as a deleted one does.
- **D-261222-312. An item rolls forward at each read, and End session moves nothing.** Rejected: moving items at End session, which needs a next session to exist and would have End session make one against the page cap. Why: the same result with no write to fail, whatever sessions the DM plans later.
- **D-261222-313. Every change of audience records the session running when it commits, wherever it is made.** Rejected: only reveals made from the checklist. Why: "Each reveal is recorded with its time and the session it happened in".
- **D-261222-314. A note's reveal writes a log entry with its text and the audience picked in the running session, and any item can be ticked by hand.** Rejected: a note that only ticks, which leaves the party nothing to read, and a note's reveal outside play, which has no log to go in. Why: a reveal shares, the log is where play is recorded, the recap then takes a party reveal, and a clue told at the table still needs its tick. The device makes the entry's ID, so a repeat of a reveal that succeeded answers the stored entry rather than a second reveal.
- **D-261222-315. Who knows what lists the entries a note's reveal shared, and every change's session.** Rejected: every party entry, which floods the list with table talk, and no entry, which would leave out a note revealed to Bree. Why: mvp.md's "everything revealed to them, with when and in which session".
- **D-261222-316. DM only is the switch fixed to the field, not a chip, and the switch starts at Party and stays where the DM puts it on that device.** Rejected: mvp.md's chip, which ux-pass.md replaced because it "did not say what it applied to", resetting to Party after each entry, which makes a run of DM-only notes a fight, and starting at DM only, which would leave every recap empty. Why: the amber field and its two lines show the state at every keystroke.
- **D-261222-317. Start session opens the log on the starting DM's other tabs, and every other DM gets the clock and a bar, with Undo while nothing is recorded.** Rejected: moving every DM's tabs, which takes a co-DM's screen away mid-sentence, and no Undo, which leaves a wrong session started for good. Why: "opens the log here and on your phone", and ux-pass.md rule 8, forgiving.
- **D-261222-318. End session asks first, has an Undo for 12 hours while no other session has started, and the log takes entries afterwards at the session's end time.** Rejected: no Undo, which makes a mis-tapped End cost the rest of the night, its entries at one time and its notes unrevealable, and an Undo until another session starts, which can leave a clock reading 168 hours a week later. Why: ux-pass.md rule 8, forgiving, and a log written after play is still the capture inbox mvp.md describes. The roll forward is read, not written, so an Undo unrolls nothing.
- **D-261222-319. Only DMs make Session pages, and milestone 6 turns a Player's earlier Session page into a Journal entry.** Rejected: Players' sessions with plans and logs, which no source describes, a Player's Session page kept as an ordinary page, which passes to the DMs at a departure as a session with no run or plan, and a conversion that keeps Number and Date as fields, since no other type has them. Why: the DMs run sessions, and milestone 6's Journal ties a Player's writing to a session. Milestone 6 does the conversion and the check, and this milestone relies on them.
- **D-261222-320. Change type leaves Session only while the session is planned with no entry, and a running session refuses the trash.** Rejected: a type change that leaves a log behind with no page to show it, and a running session in the trash, which would hold the campaign's one running place. Why: a log belongs to its session.
- **D-261222-321. A change of an entry's audience is history through `server/audiences/`, and a typed entry records none.** Rejected: history for every typed entry, which would push the session page's real changes past its newest 500, and no history, which breaks D-261206-11. Why: one path for every change of an audience, and typing is not a change.
- **D-261222-322. Open beside takes over `⌘`-click on macOS and `Ctrl`-click elsewhere on page links inside the app, at every width, with a key on a focused link and an item in each link's page menu.** Rejected: leaving them to the browser's new tab, as the follow-up asked this note to decide, and `Ctrl`-click on macOS, where it opens the context menu. Why: mvp.md fixes "`⌘`-click (Ctrl-click) on a link, or **Open beside** in the page menu", a middle-click and the browser's link menu still open a tab, ux-pass.md rule 10 asks for the keyboard and the pointer alike, and a phone has no modifier key.
- **D-261222-323. Columns are remembered by page IDs alone, and each column's page is a subscription of the tab's one socket.** Rejected: a socket a column, which passes 8 a session with two tabs. Why: milestone 5's hook and the device copies' rule that a device holds only what it was sent.
- **D-261222-324. Spare names are a list only DMs read, and using a name makes its stub and crosses it off in one transaction, online.** Rejected: names shipped with Hoard, which need a licensed word list no source names, and an offline stub, which milestone 3's create row does not make either. Why: "a list the DM keeps for the campaign", and a name is crossed off only when its stub exists.
- **D-261222-325. Make a page and Add to page go through the target page's live editor, and an entry goes in as text only when the party reads it now, else as a secret only you see, whatever the target's audience.** Rejected: a server write into another page's body, which milestone 5 keeps to the room's own corrections, a secret only when the entry is DM only, which files a note revealed to Bree, or a party entry of a session the party cannot read, as text for everyone, a test of the target's readers at filing time, which a later reveal of the target undoes, and the device's copy of the audience, which a co-DM may have narrowed since. Why: ux-pass.md rule 2 and the assurance case's copies that start narrow.
- **D-261222-326. A Journal entry's tie to a session is a link row, and the session lists it in Linked from.** Rejected: a column on Journal pages naming a session. Why: a link row is already read under both pages' policies, so the tie shows only to those who read both, as the assurance case's Things that point at a page asks.
- **D-261222-327. The clock shows in the header of DMs' devices alone, and every reader gets the session's start and end.** Rejected: the clock in every header, and the state alone for Players, who then could not read an entry on the session's clock. Why: mvp.md puts the clock on "each DM's devices", and every entry shows on one clock for everyone who reads it.
- **D-261222-328. A DM writer sees every tab, and any other reader a tab only when it holds something they read, Plan and Reveal never.** Rejected: fixed tabs for every reader, and hiding a DM writer's empty tabs, which leaves no place to write the first entry. Why: the assurance case's Labels around hidden content.
- **D-261222-329. Entries count in their session page's `dm_bytes` against the DMs' budget, with 1,000 entries a session.** Rejected: a budget of their own. Why: they are page text the DMs write and read whole, as D-261202-29 counts it.
- **D-261222-330. An entry changed after the draft warns and never edits the recap.** Rejected: taking the line out of the recap, which edits the DM's own text without asking. Why: from the draft on the recap is the DM's, and the count of D-261222-335 brings the warning back to every panel that would share it.
- **D-261222-331. The milestone is one reviewed stack of nine commits.** Rejected: a split like milestone 5's. Why: nine commits fit one review, and the deepest pieces, rooms and holds, are milestone 5's.
- **D-261222-332. A planned session's log is closed until Start session.** Rejected: entries before play, which have no clock to stand on. Why: "Start session ... opens the log".
- **D-261222-333. The plan has its own bound of 256 KiB and 50 scenes, outside the page's 100 secrets and its whole document's 512 KiB.** Rejected: counting the plan among the secrets and in the whole document, which would let a long plan refuse a body edit, a secret or a recap draft that never touches it, and splice it into checks built for placed secrets. Why: no anchor places the plan in the body, so the body's bounds have nothing of it to hold, and its own bound, with commit 2's memory gate, keeps the room's budget true.
- **D-261222-334. Only Change type and the page's deletion remove a plan: an edit's secret actions that name it, and the checklist's targets, refuse it.** Rejected: letting milestone 5's `secrets.delete` and `secrets.move` take any document of the page, which would let one edit delete the plan or hit its check as a database error. Why: a session page always has its plan, as the backfill and the startup step promise.
- **D-261222-335. Sharing the recap needs the exact count of copied entries changed since the draft, checked in `server/audiences/` for every change that widens who reads it.** Rejected: blocking the share until the draft is redone or the entry is taken out, since the recap is free text from the draft on and the server cannot tell whether the DM took the words out, and a warning shown only to the DM who narrows, which a co-DM who shares days later never sees. Why: "DM-only entries never go in" holds at the share as at the draft, and a mark that moves no time and no `rev` tells no Player and blocks no edit.
- **D-261222-336. The draft writes its secret, link rows, `recap_id` and marks in one transaction, anchored after the body's last block, stores no other document, and refuses while the body's last store was refused for room.** Rejected: storing the room's unstored edits with it, which stores public text early for a hidden action (milestone 5, section 5.8), recording `recap_id` after the commit, which a crash leaves undone, an end position with `assoc` 0, which floats past later blocks and breaks milestone 5's anchor form, and an anchor after the last stored block with no refusal, which puts the recap before blocks the readers already have. Why: every stored anchor resolves in the stored body, as milestone 5 and 4c require.
- **D-261222-337. With no party entry, Write recap adds an empty recap secret.** Rejected: `409 nothing_to_draft` with no recap at all, which leaves a DM who logged nothing for the party with nothing to share and tempts them to write in the body every reader of a shared session watches. Why: every recap is a secret shared one way, and milestone 6's last recap always finds it.
- **D-261222-338. The log's order is `(at, created_at, id)` on the server alone, and each entry in a `log` message names the entry it comes before among those its viewer reads.** Rejected: a `seq` every reader receives, which counts the DM-only, chosen and deleted entries between two a Player reads, a writer-only counter beside it, which has no use once the draft's marks replace `drafted_seq`, and `created_at` sent to readers, which shows when an entry was really written after its time was changed. Why: the assurance case's "Positions a player receives say nothing about the rows between them", and every entry logged after End shares one `at`, so the order needs a tiebreak no reader sees.
- **D-261222-339. A write sends `log` only to sockets whose viewer's form of the entry changed, read before the transaction and after the commit.** Rejected: a message to every reader after every write, which tells a Player a DM filed an entry, and one query after the commit, which cannot tell who read the entry before, so an implementer would send `removed` for every entry unreadable now and leak DM-only IDs. Why: a reader never sees anything move for a change they cannot see, and milestone 5 reads `revealed` the same way.
- **D-261222-340. Only text, `at` and `kind` move a time: a party entry moves the page's own time, and any other entry writes milestone 4c's stamps for its readers.** Rejected: entries' own times in `VIEWER_UPDATED_AT`, which every page list and the recent pages query would read for each session page, and moving times for an audience change, a filing or a mark. Why: the lists read what they read today (Appendix F), every reader of a page reads its party entries, and milestone 4 moves no content time for an audience change.
- **D-261222-341. A removal applies at once, other `log` messages wait for a read that is out, and Earlier entries drops an entry moved before its oldest loaded place.** Rejected: keeping the higher `rev`, which readers never receive and which cannot settle a removal, and a cursor that holds the place, which would show a Player `created_at`. Why: no read brings back an entry a narrowing took away, and a changed time skips nothing.
- **D-261222-342. The device queue keeps one final form for each entry and sends it, never the history of its changes.** Rejected: every edit and deletion replayed in order, which delivers to Players a Party entry the DM deleted or made DM only before reconnecting, and a resend of the first form, which does the same when the first send was lost, and text and audience in separate requests, whose order leaks one way or the other. Why: milestone 5 sends final differences so superseded offline content never leaves the device, and the DM's only remedy for a mistake must not publish it.
- **D-261222-343. A session takes at most 4,000 entry IDs over its life, deleted ones included, and never refuses a deletion for it.** Rejected: deleted IDs without bound, which repeated adds and deletions grow without end inside every count of the page, and a cap that refuses a deletion, which keeps an entry the DM wants gone. Why: a bounded count costs a constant at every write, and an unknown ID's deletion at the cap needs no record, since the cap refuses its late add.
- **D-261222-344. Undo of a deleted chosen entry brings it back DM only, and deleting a revealed entry asks first.** Rejected: bringing it back as the party's, which widens it, and a silent deletion of its reveal history. Why: copies start narrow, and ux-pass.md rule 8 asks before what cannot be undone.
- **D-261222-345. A note's reveal and an entry's Share with the party add to the session page only the picked readers who cannot read it, and send the notice and the first-share row.** Rejected: ticking "Revealed to the party" on a session page nobody else reads, which tells the DM it reached someone it never reached, widening the page to the party whatever was picked, which shows a note meant for Bree to everyone, and no notice, which leaves a Player without the page open learning nothing. Why: a reveal is for whom the DM picks, and milestones 5b and 6 tell a reader what was newly shared with them.
- **D-261222-346. Undo of a reveal reopens only the items it ticked that nobody changed since, and a note's Undo sets its entry back to DM only.** Rejected: leaving the tick, which reads "Revealed to the party" for something hidden again and never rolls forward, and reopening every item of the target, which undoes a co-DM's tick by hand. Why: ux-pass.md rule 8, forgiving, without undoing someone else's work.
- **D-261222-347. This milestone builds the homes' session parts, in a commit of its own.** Rejected: leaving them to milestone 6, which comes first and hands them here, so that neither note built them. Why: mvp.md lists the next session with **Start session** on the DM's home and the last recap on a Player's, and only this milestone has sessions to show.
- **D-261222-348. New for you starts at the start of the newest played session the viewer reads, at most 30 days back, and with none covers the last 30 days.** Rejected: that session's end, which drops what was revealed at the table, and the newest session of the campaign, which tells a Player that a session they cannot read took place. Why: mvp.md's "since the last session", read through the projection.
- **D-261222-349. A DM's phone bar holds Home, Browse, Sessions and Party notes, with Tonight and the clock while a session runs.** Rejected: a session's own tabs on every screen, where no session is in front, and keeping the **Menu** button, which mvp.md's bar replaces. Why: mvp.md gives the phone a bottom bar with the tabs of its sections 6 and 7, so the DMs get milestone 6's bar with **Sessions** in place of the Journal, and a session's tabs on its own page.
- **D-261222-350. The hide's rewrite of entries keeps milestone 4c's form, with each label stored in its entry, though its worst case at the cap passes 5 s.** Rejected: labels kept in link rows alone, the fallback the plan named for a rewrite past 5 s, whose label step alone took 10.5 to 19.3 s at the cap and which would leave a reader who cannot read a mention's target with no label, since milestone 4c's link read policy shows a non-DM only the rows of targets they read, and a table of labels that entries name by ID, whose hide rewrites one row a name, which needs a read policy of its own and every reader of an entry's text to join it. Why: no stored text ever holds a hidden name, as milestone 4c keeps it, and the worst case takes one page named in every entry of 300 full sessions, where a typical page is named in a few hundred.
- **D-261222-351. A queued request names the revision its device read, which nothing raises while a request waits but an answer showing the device's own form, and a widening keeps the revision read when it was made** (M7D-ASTRA-16, M7D-FABLE-31, M7D-OPUS-37, M7-SOL-09, M7D-OPUS-49). Rejected: a follow-up at the revision a resend's answer brings, which shares again an entry a co-DM hid meanwhile, a revision frozen with no exception, under which every edit after the DM's own lost answer meets `entry_changed`, the exception for a widening too, under which a widening made offline rode an answer whose form a co-DM's hide had made, and a change that alters nothing keeping its revision, under which a late copy of an older widening applied after the narrowing that followed it, the last two found by section 5.7's model. Why: a request overwrites only what its person read.
- **D-261222-352. A narrowing always applies, an old deletion hides the entry instead, and every entry route answers a deleted ID** (M7D-FABLE-32, M7D-FABLE-33, M7D-FABLE-37, M7D-OPUS-38, M7-SOL-08, M7D-ASTRA-25, M7D-OPUS-48). Rejected: `409 entry_changed` as final for a withdrawal, which leaves an entry with the party after a co-DM's typo fix, sending an old deletion again at the new revision, which deletes a co-DM's words its DM never read, a deletion with no revision, which does the same, and a plain `404` for a deleted ID, which ends the whole queue with the words for lost access. Why: a withdrawal must never be lost, and a deletion cannot be undone by the DM whose words it takes.

## Appendix A. Routes and messages

IDs are lowercase version 4 UUIDs, times ISO 8601 with milliseconds, every string `storable()`, and every body a strict zod object in `shared/sessions.ts`. An entry's `doc` is a ProseMirror `doc` that `checkEntry()` reads, and `links` maps a new mention's handle to its target's page ID, as a body save's did. `audience` in an answer is milestone 4's `{kind, readers?, you?}`, shaped for the viewer: a DM reads the readers, a chosen Player reads `you`, and anyone else the kind alone.

**Routes**

| Route | Body or query | Answer |
| --- | --- | --- |
| `GET .../sessions` | | `{sessions: [{id, title, number?, date?, state, cover?}], running?: {id, startedAt}, next?: {id, label}}`, the last two for a DM with no preview |
| `POST .../sessions` | `{}` | `201 {page}`, milestone 3's page answer |
| `POST .../sessions/:pageId/start` | `{}` | `{state: "running", startedAt}`, or `409 session_running` with `id`, `409 session_state`, `409 page_in_trash` |
| `POST .../sessions/:pageId/start/undo` | `{}` | `{state: "planned"}`, or `409 session_started` |
| `POST .../sessions/:pageId/end` | `{}` | `{state: "played", endedAt}`, or `409 session_state` |
| `POST .../sessions/:pageId/end/undo` | `{}` | `{state, startedAt, endedAt?}`, the state as it is, or `409 session_running` with `id`, `409 page_in_trash`, `409 session_state` past 12 hours |
| `GET .../sessions/:pageId/log` | `after?`, an entry ID | `{entries: [Entry], links, after}`: the newest 200 entries or 1 MiB before `after`, oldest first, and `after` for the next read or null |
| `POST .../sessions/:pageId/log` | `{id, at, audience: "dms" \| "party", doc, links?, kind?}`, at most 32 KiB | `{entry, links}` or `{deleted: true}` |
| `POST .../sessions/:pageId/log/:entryId` | `{rev, doc?, links?, at?, kind?, filedTo?, audience?: "dms" \| "party", from?}`, `from` with `audience` | `{entry, links, inRecap?}`, `{deleted: true}` for an ID the page deleted, or `409 entry_changed` with `entry`, after any narrowing it carried is stored, or `400 invalid_body` for an ID the page never held |
| `POST .../sessions/:pageId/log/:entryId/delete` | `{rev}`, 1 for an entry whose add was never answered | `{deleted: true, inRecap?: "draft" \| "shared"}`, also for an ID the page deleted or never held, or `409 entry_changed` with `entry` and `hidden: true` when an older `rev` made the entry DM only instead |
| `GET .../sessions/:pageId/clues` | | `{session: {id, label}, items: [Item]}` in the checklist's order |
| `POST .../sessions/clues` | `{id, session?: ID \| null, note?}` or `{id, session?, target: {page, item}}`, `item` milestone 4's `RevealItem` | `{item}` |
| `POST .../sessions/clues/:clueId` | `{done: boolean}` | `{item}` |
| `POST .../sessions/clues/:clueId/reveal` | `{entry, audience: "party" \| "chosen", readers?, from, recapChanged?}`, `entry` the ID the device made, `from` the session page's audience the panel read | `{item, entry}`, the stored entry for a repeat of `entry`, or `409 clue_done`, `409 no_session_running`, `409 readers_changed`, `409 audience_changed`, `409 recap_check` |
| `POST .../sessions/clues/:clueId/reveal/undo` | `{rev}` | `{item, entry}`, or `409 entry_changed` with `entry` |
| `POST .../sessions/clues/:clueId/delete` | `{}` | `204` |
| `GET .../sessions/:pageId/reveals` | `after?` | `{changes: [{id, item, page: {id, title}, secretId?, key?, entryId?, at, by, from, to}], after}`, 100 at a time, newest first |
| `POST .../sessions/:pageId/recap/draft` | `{}` | `{secretId, entries, cut?}`, `cut` the time of the first entry left out, or `409 recap_exists`, `400 page_too_big` with `part`, `409 page_space`, `507 storage_full`, `409 page_in_trash`, `409 campaign_archived`, `429 busy`, or the reason the body's last store was refused |
| `POST .../sessions/:pageId/recap/share` | `{recap, from: {page, recap}, changed}`, `recap` an ID, each `from` milestone 4's audience with readers, `changed` the count the panel showed | `{page, recap}`, each the audience now, or `409 audience_changed`, `409 no_recap`, `409 recap_replaced` with `id`, `409 recap_check` with `changed` |
| `POST .../pages/:pageId/audience` (milestone 4's) | gains `recapChanged?`, the count the panel showed, and `undoes?`, the change an **Undo** undoes | gains `409 recap_check` with `changed`, for a change that widens who reads a recap |
| `GET .../spare-names` | | `{names: [{id, name, used}]}` in order |
| `POST .../spare-names` | `{names: [title]}`, at most 500 | `{names}`, or `409 names_full` |
| `POST .../spare-names/:nameId/delete` | `{}` | `204` |
| Milestone 6's home answer | | gains `next?: {id, label, date?, state, startedAt?}` for a DM with no preview, and `lastRecap?: {page: {id, label, date?}, secret}` for a reader |
| `GET .../pages/:pageId` (milestone 3's) | | gains `session?: {state, startedAt?, endedAt?}` on a Session page, for every reader |
| `POST .../spare-names/:nameId/use` | `{}` | `{page: {id, title, type}}`, or `409 name_used`, `409 page_limit`, `409 page_space`, `429` |

`Entry` is `{id, at, doc, audience, kind?, rev?, filedTo?, revealed?}`, the last three for a writer alone, sent in the server's order of `(at, created_at, id)` with no `created_at`. `Item` is `{id, note?, target?: {page, item, secretId?, part?, title, what, trashed?}, from?: {id, label}, saved?: {id, label}, done?: {at, in?: label, to?: audience}}`, its titles as the DM reads them.

**Messages**

| `t` | Class | Fields | Sent to |
| --- | --- | --- | --- |
| `log` | subscription | `page`, `entries?` (each as the socket's viewer reads it, with `before`, the ID of the entry it comes before among those the viewer reads, or null at the end), `removed?` (IDs), `links?`, `reset?` | each socket on the session page whose viewer's form changed, after the hold's commit (section 5.6) |
| `session` | member | `page`, `state`, `startedAt?`, `endedAt?`, `mine?` | each socket of each member who reads the page, after commit, `mine` on the sockets of the account that started the session |
| `welcome`, `pong` (milestone 5's) | socket | gain `now` | the socket |
| `opened`, `update` (milestone 5's) | subscription | gain `plan?` (`id`, `history`, `sv`, `storedSv?`, `state`, and milestone 6's per-document `mode` with, in edit mode, its `rev` and `actionRev`) and `secrets.add[].plan?` | a DM's subscription alone, since no one else reads a plan |

## Appendix B. Error codes

`shared/apiErrors.ts` gains these. Each other refusal is an existing code: `400 invalid_body`, `400 link_refused`, `400 previewing`, `403 dm_only`, `403 read_only`, `404 not_found`, `409 audience_changed`, `409 readers_changed`, `409 page_space`, `409 page_in_trash`, `409 campaign_archived`, `429 rate_limited`, `429 busy` and `507 storage_full`.

| Code | Status | When |
| --- | --- | --- |
| `session_running` | 409 | another session of the campaign is running, at Start session or End's Undo, or has started since, at End's Undo, or this one is, at the trash |
| `session_state` | 409 | Start on a session that is not planned, End on one that is not running, or End's Undo past 12 hours |
| `session_started` | 409 | Undo after an entry or a reveal was recorded in the session |
| `session_planned` | 409 | an entry for a session not yet started |
| `session_has_log` | 409 | **Change type** out of Session for a session started or with an entry |
| `entry_changed` | 409 | an entry's change or deletion from an older `rev`, answered after any narrowing it carried is stored, with `hidden: true` when an old deletion made the entry DM only instead |
| `log_full` | 409 | a session's 1,001st live entry, or its 4,001st ID held or deleted |
| `checklist_full` | 409 | a session's 200 items, or a campaign's 5,000 |
| `no_session_running` | 409 | a note's reveal with no session running |
| `clue_done` | 409 | a note's reveal of an item already ticked, by another reveal or by hand |
| `recap_exists` | 409 | **Draft recap** on a session with a recap |
| `no_recap` | 409 | **Share with the party** on a session whose recap is gone |
| `recap_replaced` | 409 | **Share with the party** naming a recap another DM replaced |
| `recap_check` | 409 | a change that widens who reads a recap, sent with a count of changed entries other than the session's |
| `names_full` | 409 | spare names past 500 |
| `name_used` | 409 | a spare name another DM used meanwhile |

## Appendix C. Screen states and words

| Place | State | Words |
| --- | --- | --- |
| The lane | a chip | "Session 12", the date, and **Played**, **Tonight** or **Planned** in words |
| | none yet, a DM | "No sessions yet." with **New session** |
| | none, a Player or Viewer | "No sessions are shared yet." |
| Homes | the DM's next session | the chip and date with **Start session**, or the clock with **Open the log**, or **New session** with "No session planned." |
| | a Player's last recap | **The last recap**, "Session 12 · Dec 4", **Open** |
| | a DM's phone bar | **Home**, **Browse**, **Sessions** or **Tonight** with the clock, **Party notes** |
| Session page | planned, a DM | **Start session**, and the line "Starts the clock and opens the log here and on your phone" |
| | just started | "Session 12 started." with **Undo** |
| | just ended | "Session 12 ended." with **Undo**, for 12 hours |
| | running, a DM | the clock, "0:42", and **End session** |
| | End session's step | "End Session 12? The clock stops at 3:58. 3 secrets and clues you didn't reveal go to Session 13's plan.", **End session**, **Cancel** |
| | another running | "Session 11 is still running. End it first." with **Open Session 11** |
| | no tab for a reader | "Nothing is shared yet." |
| Header and bar | a DM's device | "Session 12 · 0:42", and on co-DMs' tabs **Open the log** |
| Plan tab | a scene | **Opening scene**, **Scene** or **Where we stop**, its title's placeholder "Name this scene", **Main encounter** |
| | buttons | **Add a scene**, **Add a note** |
| Log tab | planned | "The log opens when you start the session." |
| | the field, Party | placeholder "Log what happened", the switch **Party** with the eye |
| | the field, DM only | amber border, placeholder "Log a note only you will see", line "Stays with you. Never goes in the recap" |
| | chips | **Loot**, **New person**, **Name idea** |
| | offline | "Not sent yet" on each entry, and **Offline, saved on this device** |
| | queue full | "200 entries are waiting to send. Reconnect before you log more." |
| | `log_full` | "This session's log is full. Start a new session to keep logging." with **Copy my text** |
| | `session_planned` | "This session hasn't started, so the entry wasn't saved." with **Copy my text** |
| | a refusal | "This entry wasn't saved: the campaign's space is full." with **Copy my text** |
| | `entry_changed` | "Someone else changed this entry. Here it is now." with **Copy my text** |
| | an old deletion, `hidden` | "Another DM changed this entry, so it was hidden from Players instead of deleted." with **Copy my text** |
| | `deleted` from the queue | "Another DM deleted this entry." with **Copy my text** when the device held text the server never stored |
| | a withdrawal of an entry sent readable | "Players may already have read this." |
| | `inRecap` | "This entry was in the recap's draft. Check the recap before you share it.", or once shared "The party reads the recap this entry was drafted into. Edit the recap to take it out." |
| | an entry's menu | **Edit**, **Change time**, **Share with the party** or **Make DM only**, **Make a page**, **Add to page**, **Delete** |
| | filed | "Filed in Mira Vell" |
| | deleted | "Entry deleted." with **Undo**, and for a chosen entry's Undo "It's back as DM only. Share it again to show Bree." |
| | delete a revealed entry | "Delete this entry? Its reveal history goes with it.", **Delete**, **Cancel** |
| | Name idea | "No spare names left. Add some from Sessions.", "Name ideas need a connection." |
| | older | **Earlier entries** |
| Checklist | an item | "A secret on Mira Vell", "Mira Vell's real name", "Status of Mira Vell", a page's title, "In the trash", **Reveal…**, the box, **Remove** |
| | carried | "From Session 11", "Saved from Mira Vell", or for a note "Saved earlier" |
| | done | "Revealed to the party in Session 12", "Shared with Bree in Session 12", "Marked done in Session 12" |
| | empty | "Nothing saved for this session. Use Save for Session 12 in any Reveal… panel, or add a note." |
| | `checklist_full` | "This checklist is full. Tick or remove an item first." |
| | `no_session_running` | "Start the session to reveal this note." |
| Reveal… panel | for a DM | **Save for Session 12**, or **Save for the next session** |
| | saved | "Saved for Session 12. It's on that session's plan." with **Undo**, or "Already on Session 12's plan." |
| Reveal… panel | adds readers to the session | "Bree can't read Session 12 yet. Revealing this also shows her the session: its title, date, cover, text and the party's log entries." |
| Log tab | the party can't read the session | "The party can't read this session yet." with **Share session** |
| Reveal tab | heading | "Revealed this session" |
| | rows | "Shared with Bree", "The party", "Hidden from Corin" |
| Recap tab | no recap | **Draft recap**, "Copies the party's log entries into a recap only you see, for you to edit." |
| | cut | "The draft stops at 2:41, where the recap reaches its size limit." |
| | no party entry | **Write recap**, "Adds a recap only you see, for you to write." |
| | changed since the draft | "2 log entries in this draft changed, were deleted or went DM only since. Check the recap.", amber, on every panel that would share it |
| | `recap_replaced` | "Another DM replaced this recap. Here is the new one." |
| | share | **Share with the party**, "Share Session 12's recap with the party? They see it right away, with a notice. You can hide it again, but anyone who read it will remember.", and when the party does not read the session, "This also shows the party the session: its title, date, cover, its text outside the recap and the party's log entries." |
| Spare names | the panel | **Spare names for improvised characters**, "Paste names, one a line.", **Add names**, crossed-off names, **Remove** |
| | `names_full` | "The list holds 500 names. Remove some first." |
| Open beside | a column | **Close**, **Open here** |
| | a link's menu | **Open beside** |
| Trash | running | "End the session before you move it to the trash." |
| Change type | a session with a log | "A session that has started keeps its type." |

## Appendix D. Log lines

| Event | Level | Fields |
| --- | --- | --- |
| `session started` | info | campaign, page |
| `session start undone` | info | campaign, page |
| `session ended` | info | campaign, page, minutes |
| `recap drafted` | info | campaign, page, secret, entries, bytes, cut |
| `note revealed` | info | campaign, page, item, audience kind, readers count |
| `spare name used` | info | campaign, page made |

Refusals keep milestone 3's line, with the code. No line holds an entry's text, a note, a spare name, a title, a label, a display name or a reader's ID.

## Appendix E. The schema's security SQL

Beside section 1's tables, in commit 1. `add constraint` has no `if not exists`, so each named check and foreign key goes in once, by name, in a `do` block as milestone 4's do, and `reveals_item_check`, `reveals_key_check` and `page_links_source_check` are each replaced only while its text differs.

```sql
-- The plan's check, and the foreign keys that need the tables above.
--   page_secrets_plan_check: check ((tab is null) = (anchor is not null)
--                                  and (tab is null or (audience = 'dms' and cardinality(readers) = 0)))
--   session_log_bytes_check: check (bytes = 128 + octet_length(body::text))
--   reveals_item_check: check (item in ('page', 'secret', 'title', 'field', 'entry'))
--   reveals_key_check, replaced: check ((item = 'secret') = (secret_id is not null) and (item = 'field') = (field_key is not null)
--                                       and (item = 'entry') = (entry_id is not null))
--   page_links_source_check, replaced: check (num_nonnulls(source_secret, source_value, source_entry) <= 1)
--   reveals_session_fkey: foreign key (campaign_id, session_id) references pages (campaign_id, id) on delete set null (session_id)
--   reveals_entry_fkey: foreign key (page_id, entry_id) references session_log (page_id, id) on delete cascade
--   page_links_entry_fkey: foreign key (source_page_id, source_entry) references session_log (page_id, id) on delete cascade
create index if not exists session_log_order on session_log (page_id, at, created_at, id);
create index if not exists session_log_readers on session_log (campaign_id) where cardinality(readers) > 0;
create index if not exists session_clues_open on session_clues (campaign_id) where done_at is null;
create index if not exists session_clues_session on session_clues (session_id) where session_id is not null;
create unique index if not exists session_clues_target on session_clues
  (target_page_id, target_item, coalesce(target_secret_id::text, target_part, '')) where done_at is null and target_page_id is not null;
create index if not exists spare_names_campaign on spare_names (campaign_id, position);
create index if not exists reveals_session on reveals (campaign_id, session_id) where session_id is not null;

-- A session's run, read with its page and written by its DMs.
alter table game_sessions enable row level security;
drop policy if exists game_sessions_read on game_sessions;
create policy game_sessions_read on game_sessions for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = game_sessions.campaign_id and p.id = game_sessions.page_id));
drop policy if exists game_sessions_make on game_sessions;
create policy game_sessions_make on game_sessions for insert with check (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = game_sessions.campaign_id and p.id = game_sessions.page_id
                and p.owner_id is null and p.type = 'session' and (select hoard_can_write())
                and (select hoard_role(hoard_campaign_id())) = 'dm'));
-- game_sessions_change (update, using and with check) and game_sessions_delete are the same predicate.

-- Entries, read as a secret is: the page's R, then the entry's own audience. Written by a DM who writes the page.
alter table session_log enable row level security;
drop policy if exists log_read on session_log;
create policy log_read on session_log for select using (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = session_log.campaign_id and p.id = session_log.page_id)
  and ((select hoard_viewer_role()) = 'dm'
    or (audience = 'party' and (select hoard_viewer_role()) in ('player', 'viewer'))
    or (audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(readers))));
drop policy if exists log_make on session_log;
create policy log_make on session_log for insert with check (
  campaign_id = (select hoard_campaign_id())
  and exists (select 1 from pages p where p.campaign_id = session_log.campaign_id and p.id = session_log.page_id
                and p.owner_id is null and p.type = 'session' and (select hoard_can_write())
                and (select hoard_role(hoard_campaign_id())) = 'dm'));
-- log_change (update, using and with check) and log_delete are the same predicate as log_make.
-- session_log_deleted: read, insert under the same predicate, and no update or delete.

-- Checklist items and spare names: DMs alone, so no preview reads one.
alter table session_clues enable row level security;
drop policy if exists clues_read on session_clues;
create policy clues_read on session_clues for select using (
  campaign_id = (select hoard_campaign_id()) and (select hoard_viewer_role()) = 'dm'
  and (target_page_id is null or exists (select 1 from pages t where t.campaign_id = session_clues.campaign_id
                                          and t.id = session_clues.target_page_id)));
drop policy if exists clues_make on session_clues;
create policy clues_make on session_clues for insert with check (
  campaign_id = (select hoard_campaign_id()) and (select hoard_can_write())
  and (select hoard_role(hoard_campaign_id())) = 'dm' and (select hoard_preview()) = ''
  and (target_page_id is null or exists (select 1 from pages t where t.campaign_id = session_clues.campaign_id
                                          and t.id = session_clues.target_page_id
                                          -- milestone 6's S: a DM page, or a Player's Character page the DMs read
                                          and (t.owner_id is null or (t.type = 'character' and t.audience <> 'author'
                                                                      and t.trashed_at is null))))
  and (session_id is null or exists (select 1 from pages s where s.campaign_id = session_clues.campaign_id
                                      and s.id = session_clues.session_id and s.owner_id is null and s.type = 'session')));
-- clues_change and clues_delete: the first line of clues_make. spare_names: the same four, with no target.

-- A link inside an entry reads under the entry's own policy, as one inside a secret does.
drop policy if exists links_read on page_links;
create policy links_read on page_links for select using (
  -- milestone 4c's predicate, unchanged, and:
  ... and (source_entry is null or exists (select 1 from session_log e
                                            where e.page_id = page_links.source_page_id and e.id = page_links.source_entry)));

-- Grants to the app's role.
grant select, insert, delete on game_sessions, session_log, session_clues, spare_names to <app>;
grant update (state, started_at, started_by, ended_at, ended_by, recap_id, recap_changed) on game_sessions to <app>;
grant update (body, bytes, at, rev, kind, filed_to, recap_mark, audience, readers) on session_log to <app>;
grant update (done_at, done_in, done_change, done_entry, position) on session_clues to <app>;
grant update (used_at, used_page, position) on spare_names to <app>;
grant select, insert on session_log_deleted to <app>;
-- source_entry joins the app's insert column list on page_links, and session_id and entry_id its insert list on reveals.
-- No update grant names source_entry, so no link row moves into or out of an entry.

-- Readers follow the members, and the page's bytes count the log.
-- hoard_check_readers() gains log_readers on session_log, before insert or update of readers, campaign_id, and its guard
--   accepts that table. hoard_lock_history() gains log_deleting before delete on session_log, since an entry's history
--   rows cascade with it, and its guard accepts that table too.
-- hoard_forget_reader() takes a departing Player out of session_log.readers, an emptied 'chosen' becoming 'dms'.
-- hoard_recap_gone(), the definer behind recap_gone, before update of recap_id on game_sessions, refusing any other table:
--   when recap_id turns null, sets recap_changed to 0 and clears session_log.recap_mark on the session's entries.
-- hoard_count_page() (milestone 6's) adds to dm_bytes:
--   + coalesce((select sum(e.bytes) from public.session_log e where e.page_id = p.id), 0)
--   + coalesce((select 64 * count(*) from public.session_log_deleted d where d.page_id = p.id), 0)
```

The source test of `server/audiences/` fails any other file that names `session_log.audience` or `readers` in an update, the catalog test lists `log_readers` and `log_deleting` on `session_log`, `recap_gone` on `game_sessions` and the changed definer functions, and the no-scope test reads none of the five tables' rows.

## Appendix F. Measured numbers

Probed on 2026-12-22 against Postgres 17.11 in the dev container, on a database of this lane's with milestone 4c's schema and section 1's tables, as the app's role under the policies of Appendix E, warm, three runs each. The campaign held 5,000 DM pages, 300 of them sessions (252 shared with the party), 12,000 log entries (100 on each of 100 played sessions, 1,000 on the running one and 1,000 at every bound on one more), 5,000 checklist items (400 open) and 20,000 history rows, half with a session. The machine is shared with other lanes, so the times are a range. The hide's rewrite and the page lists were probed again on 2026-12-23 with 300 sessions of 1,000 entries each, 300,000 entries whose link rows all name one page, at a 1-minute load of 11 to 25 from other work, each write rolled back.

| What | Number | What it decides |
| --- | --- | --- |
| A typical entry, 150 characters with a mention one time in three | 283 bytes of JSON | the counted bytes |
| An entry at the bound in ASCII, 1,000 code points with 20 mentions | 3,544 bytes, and at most about 8 KiB with every character 3 bytes long | the 16 KiB bound leaves room for escapes |
| The same with every character 4 bytes long and 20 labels of 80 code points | 13,014 bytes | no relabel passes the 16 KiB |
| The lane for a Player, 252 sessions with Number and Date | 3.9 to 8.7 ms | sorting in the projection after the read |
| The lane for a DM, 300 sessions | 3.0 to 13 ms, and 138 ms cold | the same |
| The newest 200 entries for a Player, typical | 1.5 to 3.0 ms, 56,639 bytes | 200 entries a read |
| The newest 200 entries for a Player, at the bound | 3.3 to 4.5 ms, 708,800 bytes | the 1 MiB cap beside the 200 |
| The party's entries of a 1,000-entry session for the draft, in order | 2.1 to 3.4 ms, 700 rows | the draft's read |
| The party's JSON of a typical 100-entry session | 19,771 bytes | a typical draft is a third of a secret's 64 KiB |
| The party's JSON of a 1,000-entry session | 198,061 bytes | the draft stops at 64 KiB, about 230 typical party entries, an entry every 45 seconds for four hours |
| A session's reveals, 100 newest | 0.2 ms, by `reveals_session` | the Reveal tab's read |
| Open items carried from played, trashed or no sessions | 3.0 to 3.5 ms over 400 open of 5,000 | rolling forward at each read |
| The log's bytes from JSON on a 1,000-entry session at the bound | 25 to 60 ms | the stored `bytes` column |
| The same from the `bytes` column | 3 to 8 ms | every entry's write recounts its page |
| One history row with its trim trigger | about 1.3 ms | a note's reveal and an entry's audience change |
| The hide's rewrite at the cap, 300,000 entries naming one page, in 19 batches | 187 to 297 s: the label step 11.1 to 27.4 s, reading 81 to 133 s, the walk 1.7 to 2.0 s and writing 77 to 119 s | past 5 s, D-261222-350 |
| The plan's fallback, labels in link rows alone, at the same cap | the label step 10.5 to 19.3 s, and recounting the 300 pages 5.0 to 115 s | not taken, D-261222-350 |
| Recent pages under section 5.6's time rule, for a DM and a Player | 23 to 26 ms and 12 to 13 ms | entries move no page list |
| The same, sessions only | 14 to 17 ms and 12 to 13 ms | the same |
| Sessions by change | 15 to 20 ms and 13 to 14 ms | the same |
| People by change | 19 to 24 ms and 12 to 14 ms | the same |
| Recent pages with each page's newest entry time read from the log | 778 to 867 ms and 805 to 851 ms | why entries write milestone 4c's stamps instead (D-261222-340) |

The history rows were loaded 2,000 at a time, since the trim trigger runs for each row: 20,000 took 25 seconds, and one transaction of 100,000 ran past seven minutes. Nothing in this milestone writes history in bulk: each change writes one row, and the backfill of section 1 writes no history.

**The queue's model** (section 5.7) is a model of the table in TypeScript: two DMs, one of them on a device whose requests are lost on the way, lost in their answer, delayed past later ones or repeated, over 30 to 90 random steps and then a connection that holds. It ran 200,000 orders for each of ten seeds, 2,000,000 in all, and none failed. Then each rule broken alone, over 400,000 orders:

| Rule broken | Orders failed | What failed |
| --- | --- | --- |
| a deletion applies at any revision | 63,282 | a co-DM's words deleted unread |
| an old deletion goes again at the revision its conflict brought | 3,520 | the same |
| round 1's follow-up of the whole final form at the revision a resend's answer brought | 1,533 | the same |
| an old deletion is refused and the entry left as it is | 14,026 | an entry readable after its DM deleted it |
| a tapped **Make DM only** folded away when the device's copy shows DM only | 240 | an entry readable after its DM hid it |
| a widening rides an answer showing the device's own form | 27 | an entry readable after a co-DM hid it |
| a change that alters nothing keeps its revision | 1 | an entry readable after its DM hid it, by a late copy of an older widening |
| the server refuses a narrowing that meets a conflict | 0 | none, since the device sends the narrowing again at the revision the conflict brought |

## Appendix G. The assurance case's requirements

| Requirement | Where it is met |
| --- | --- |
| What you can expect 1: a session log entry outside a viewer's audience, and what points at it, never leaves the server | Sections 2, 5.5, 5.6 and 5.12, the Row-level security, The log, live, Twins and Projection rows |
| What you can expect 3: a narrowed or removed member loses access at once | Section 5.6: every write a hold, `removed` and `reset` before any later task, D-261222-305 |
| What you can expect 6: bounds on what a session or campaign costs | Section 7, D-261222-329 |
| What you can expect 9: browser protections | No new script, frame or origin. Open beside and the wake lock run under the existing CSP |
| What you can expect 10: no AI, no note text in logs | Sections 5.9 and 9, D-261222-309 |
| Views built from other content: recap drafts built from the projection | Section 5.9: the draft reads entries by the party's audience alone, on the server, with its property test, D-261222-309 |
| Things that point at a page: a checklist item | Section 5.8: items read by DMs alone, so an item never reaches a viewer who cannot read its target, D-261222-311 |
| Labels around hidden content: no empty tab or heading | Section 5.2, D-261222-328 |
| Timestamps: a page's time from what the viewer reads | Section 5.6: a party entry moves the page's time, any other writes milestone 4c's stamps for its readers alone, and audience changes, filings, marks and the hide's rewrite move none, D-261222-340 |
| Counts and positions: positions a Player receives say nothing about the rows between them | Sections 1 and 5.6: the order `(at, created_at, id)` kept on the server, `before` naming an entry the viewer reads, and `log` sent only when the viewer's form changed, D-261222-338 and D-261222-339 |
| History, per audience, DMs alone | Sections 5.8 and 5.12: entries' changes and each change's session in DM-only history |
| View as: the same server path | Section 5.12: the log and the lane previewable, the plan and checklist never |
| Copies kept on a device: only what the device was sent | Section 5.7: the queue holds only what its person typed, deleted at sign out, another account, a `404` and a demotion. Section 5.11: columns by page ID alone |
| Edits, copies and audiences: copies start narrow | Section 5.3: **Duplicate** copies a plan as the DMs' alone, and no log, checklist or state |
| Only a note's author changes its audiences | Milestone 6. Entries are the DMs' and change audience through `server/audiences/` alone |
| Live co-editing: every document under milestone 5's checks | Section 5.3: the plan a document of the room with its own schema part, its edits alone |
| WebSocket: every message checked and authorized | Section 4 and Appendix A: `log`, `session` and the gained fields in milestone 5's closed union and its classes |
| Logs: no note text, messages never logged | Section 9 and its canaries |
| Uploads and quotas: every collection bounded | Section 7: entries, checklist items, spare names, columns and the device queue |
| The X-card stores nothing about a tap | v1 (mvp.md section 16), which shows it while `game_sessions` says a session runs and sends the tap over milestone 5's socket |
| Lines and veils merge at the next session's start | v1, at **Start session** |
| Search indexed per audience | Milestone 8, from entries' rows under their policy |
| Exports | Milestone 10, Appendix H |

## Appendix H. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Players (milestone 6) | Section 5.14 adds the homes' session parts to milestone 6's homes. A Journal entry ties to a session through a pages field naming one session page, so the tie is a link row under both pages' policies and shows in the session's **Linked from**, and an entry taken down leaves it as the trash does. Milestone 6's commit 1 converts Players' Session pages, and its check keeps the type off owned pages and party editing off Session pages. This milestone's commit 1 extends milestone 6's counting, anchor and placing steps for the plan and the log. A note's reveal and an entry's share write milestone 6's first-share rows. **Add to page**'s text block is a DM's edit that adds a top-level block, relayed with milestone 6's same fields. Notes on a session page follow milestone 6's rules. Player scribes in v1 widen the log's write policy for a Player on a party session, with **Me and the DM** as an owner audience |
| Search (milestone 8) | Indexes each entry's stored JSON under the entry's own policy, the plan for DMs alone as the secret it is stored as, and the recap as its secret. The jump box's **Start session** calls `POST .../sessions/:pageId/start` for `next`. **Mentioned without a link** reads entries the viewer reads |
| Export (milestone 10) | A DM's export carries sessions with their state, plan, log with audiences, checklist and spare names, and a Player's export the entries and recaps they read. An import starts every session planned or played as it was, every entry and recap only you but for placeholders' reveals, and no checklist item open on a session that does not exist |
| v1 | **Prepare next session** writes a plan from the Lazy GM's eight steps and reads the checklist's carried items. Attendance at **Start session**, **What you missed** from the recaps and `reveals.session_id`, scheduling on planned sessions, player scribes, **Find new names** over the log's plain text, signs in the log, appearances from link rows with `source_entry`, **Previously** at **Start session**, **Print** of the plan, encounter blocks as a plan node, open threads as entry kinds beside `loot`, the in-world date at **End session**, lines and veils at **Start session**, the X-card while a session runs, and **Add to the ledger** on a Loot entry |
| Later | Images in log entries, as uses of the entry read under its audience (m4b's hook). Events from RaccoonVTT as DM-only entries. Arcs in the lane |

## Appendix I. Paths that read `page_secrets`

The plan is a row of `page_secrets`, so each path that reads the table takes a side: body secrets alone (`tab is null`) or the plan too. Section 2's source test fails a query or definer function that names neither, and the plan row of section 12 tests each path on its side.

| Path | Takes | Why |
| --- | --- | --- |
| The page answer's `secrets`, the chips' counts, anchors and the splice for the page answer and the hover preview (`server/pages/project.ts`), order changes, **Who knows what** and the audience module's items | body secrets only | the plan is placed nowhere and shared with no one |
| Milestone 6's `hoard_secret_anchors()` and `hoard_place_secrets()` | body secrets only | commit 1 makes them pass over a secret with a `tab`, as milestone 6's note says milestone 7 does |
| Milestone 5's whole-document check of 512 KiB and 100 secrets, the hide's splice for that check (`server/pages/rewrite.ts:212`) and **Draft recap**'s count of secrets | body secrets only | the plan has its own bound (D-261222-333) |
| Link sync's sources at a store (`server/pages/links.ts`, which detaches a row no source holds) | the plan too | a body store whose sources skipped the plan would detach its links, and `capDetached()` would delete them past 500 |
| The hide's rewrite (`server/pages/rewrite.ts`, which reads every secret and checks each against 64 KiB at line 211) | the plan too, against its own 256 KiB | a plan left out would keep the hidden name, and a plan checked as a secret would refuse the hide past 64 KiB |
| Milestone 6's `hoard_count_page()` | the plan too, on the DMs' side | it is page text the DMs write |
| The viewer's page time (`VIEWER_UPDATED_AT`) | the plan too | the policies keep its time from anyone but a DM |
| **Duplicate** | the plan too, copied as a plan | the copy's run starts planned |
| `projectLive()` loading a room, milestone 5's counting step and compaction | the plan too | the plan is a document of the room |
| Hold rechecks and the 60-second check | the plan too | a demoted DM's sockets lose the plan |
| An `edit`'s `secrets.add`, `secrets.delete` and `secrets.move`, and the checklist's targets | never: `refused` with `invalid`, or `400 invalid_body` | D-261222-334 |
