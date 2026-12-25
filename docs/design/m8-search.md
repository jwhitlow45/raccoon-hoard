# Milestone 8: search

Status: design, 2026-12-22, for review. It builds on main at `de18af59`, where milestones 3, 4, 4b and 4c are built and milestone 5's design is merged and being built, and it assumes milestones 5, 6, 7 and 7b are built before its own build starts, as [build-plan.md](build-plan.md) orders them. The owner decisions it makes are D-261222-401 to D-261222-459, D-261223-51, D-261223-56 and D-261224-1 in [section 15](#15-decisions). The design was probed at a large campaign's size before the rules it proves, and again after each review round's fixes ([Appendix G](#appendix-g-measured-numbers)).

[build-plan.md](build-plan.md) gives the milestone as "Full text search of pages and pins per audience, the `⌘K` jump box, and Mentioned without a link". The features come from [mvp.md section 13](mvp.md#13-search-and-navigation) ("Full text search across everything the reader may read: titles, other names, text, fields, notes, Journal pages and log entries. Results show a snippet with the words highlighted and filter by type", "`⌘K` (Ctrl+K) opens the jump box: a few letters of a name jump to the page, with recent pages first, and **New page** and **Start session** run from the same box. On a phone, **Search** in the bottom bar opens it", "Pins in search"), [section 4](mvp.md#4-editor-and-linking)'s **Mentioned without a link** ("lists the places where this page's name appears as plain text, with **Link** on each and **Link all**"), section 3's Status marks "in links, lists and search" and covers in "search results", and section 5's "Links, search, the index and the jump box use the alias for those readers, and the real name never matches their search" and "A page a player cannot read does not exist for them. It is left out of search".

The owner's words, from the standing requirements for this milestone (relayed on 2026-12-07), which it must satisfy above all:

> "i also want to make sure we have a functional search if that is not already in the plan. being able to search based on keywords, even if they are not perfectly in the same order, is crucial. overall just an intelligent well thought out search that allows users to quickly jump to sections with good hierarchical results is important. such a consideration, as an example, would be that typing in a faction name, say Ironworkers, would first show the ironworkers page, followed by places they are mentioned. this kind of thoughtfulness into result order is very important to me. i want to avoid having a search that is a pain to use. id love other kinds of considerations that can be come up with to make the best search possible to be considered and implemented. this should be a major focus of the search feature and considerable effort should be spent ensuring the search function is good"

> "we'll also want a search in page in addition to global search, and each should be triggered via intuitive shortcuts"

> "i guess it's more of a search in notes but you get the idea"

The owner's words behind the product hold too: "I'd love this to allow sign up from players and dms so the dm can have a public version of notes for players and a private one", "The same baseline rules regarding content should be followed as raccooon vtt. No ai art is a big one", and "Be sure to follow security best practices and all other high level policies from raccoon vtt". Search ranks by rules written here and tested, never by a model, and it adds no art.

The rules that bind it are the [assurance case](../assurance-case.md)'s What you can expect items 1, 2, 3 and 6, its section The projection and its side channels (Search, Mention suggestions and the quick switcher, Counts, Timestamps, Labels around hidden content, Groupings, Things that point at a page, Errors, limits and timing, View as), Live co-editing, Rate limits, Logs and its CWE-200, CWE-203, A03 and CWE-400 rows. [Appendix I](#appendix-i-the-assurance-cases-requirements) maps each to the part of this note that builds it. The earlier notes' hook rows for search are each met here: [m2-campaigns.md Appendix G](m2-campaigns.md#appendix-g-hooks-for-later-milestones) ("Every search runs in campaign scope"), [m3-pages.md Appendix H](m3-pages.md#appendix-h-hooks-for-later-milestones) and D-261202-9, [m4-audiences.md Appendix H](m4-audiences.md#appendix-h-hooks-for-later-milestones) ("The index keeps each page's public text, each secret and each true value apart, under their audiences"), [m4b-images.md Appendix I](m4b-images.md#appendix-i-hooks-for-later-milestones) and [m4b-covers.md section 11](m4b-covers.md#11-hooks-for-later-milestones) (descriptions indexed under their page's audiences, covers in results), and [m5-coediting.md Appendix I](m5-coediting.md#appendix-i-hooks-for-later-milestones) ("Indexes the stored JSON each store writes"). RaccoonVTT's room search at `8f2aff5f790f` (its design-v1-qol.md section 5 and `client/features/search/`) is the model for matching, keys and the shortcut sheet, and [Appendix A](#appendix-a-how-other-tools-search) surveys how campaign tools and note apps rank and group results.

## Scope

- **In, milestone 8a (the index and the jump box):** an index of every page's names, fields and text, its secrets, true values, cover descriptions, and the notes, Journal pages, party pages, log entries, pins and paths milestones 6, 7 and 7b add, kept per audience by tags inside every index key, so a search reads only its viewer's entries. Matching that forgives case, accents, apostrophes, hyphens, word order, plurals, joined words, a word's start and, in names, a typo. A written ranking spec: results grouped as Pages, Sections, Mentioned in and Text, each with tiers and ordered tie-breaks, snippets with the words highlighted, and each mention jumping to its block. The `⌘K` jump box with recent pages, commands and the create row, the full results with filters, find in the open document, the shortcut sheet, and the golden query suite in CI beside the leak, twin, plan and property tests.
- **In, milestone 8b (Mentioned without a link):** the properties panel's list of the places a page's name appears as plain text, with **Link** and **Link all** as edits the server makes in each source document on its campaign's executor, and **Undo**.
- **Out**, each with its hook in [section 11](#11-hooks-for-later-milestones): tag filters with AND and NOT (v1, tags), **Find and replace** (v1), links to a heading (v1), saved searches, search across campaigns, the desktop app's offline search (later), search of the bestiary's SRD data (milestone 9 searches it by name, type and CR in its own list), and search of version history (v1).
- **Fixed by the owner** (mvp.md sections 3, 4, 5, 13 and 19, exploration.md sections 4, 6 and 7, ux-pass.md rules 10 and 11, the assurance case, and the owner's words above): search covers everything the reader may read and nothing else, words in any order, a page named by the words ranks first and the places it is mentioned follow it, results are grouped and jump to the section or block, `⌘K` (Ctrl+K) opens the jump box with recent pages, **New page** and **Start session**, a phone opens it from **Search** in the bottom bar, find in page works in every open document without moving the cursor until a match is chosen, each by an intuitive shortcut, snippets highlight the words, results filter by type, an alias's real name never matches for a reader who sees the alias, a hidden page does not exist for search, Status marks and covers show in results, and **Mentioned without a link** offers **Link** and **Link all**. The server filters, the device never hides, every search runs in campaign scope under the policies, and no log line holds a search.

**Assumes from other milestones** (milestone 6's note is on main, and the coordinator reconciles the rest with the notes designed beside this one):

- **Milestone 5** ([m5-coediting.md](m5-coediting.md), merged and being built): `storePage()` runs on the campaign's executor and writes each document's stored JSON after its corrections, and search's `writePassages()` joins it in the same transaction, as its Appendix I's hook for search says. An edit the server makes in a document, as **Link** is, follows its rules for a task on the executor, and its `busy` refusal travels in a place's result. Its memory budget gains a row for search: 4 requests at once, each holding at most its 20,000 IDs with their masks and one statement's 200 rows read back, estimated at 4 MiB each, 16 MiB in all, for the build to measure.
- **Milestone 6** ([m6-players.md](m6-players.md), as merged on main and not yet built): a Player's own page has an owner and one of four audiences, **Only me** (`author`), **Me and the DM** (`dms`), **The party** and chosen Players. Its owner reads it in every audience, the DMs every one but only me and outside the trash, and a DM's preview of its owner every one but only me outside the trash (its R). W writes a page's properties, B its body, which is W or, while `party_edits` is set on a page the party reads outside the trash, every DM and Player, and S its DMs' parts, secrets and true values, which is a DM who can write on a page with no owner or on an owned page the DMs read outside the trash. A DM can take an owned page or a note down into its owner's trash (`taken_down_at`), where the DMs still read it. A note is a `page_notes` row with its own live document, stored as JSON in `body` under milestone 5's rules, an author (null once it passes to the DMs), an audience of the same four and its readers, never its author, read under its own predicate NR and written under NW. Its `page_id` is set to null when its page is deleted for good, when only its author reads it, a note with no author on that page being deleted, and its links are `note_links` rows keyed by the note. Page link rows have one handle space per document: the body and fields, each secret and each true value. A Journal entry is a page of type `journal` with a `session` field, a Player's own page or a DM's, a party page among them. **Pin** is the DMs' one list for the campaign (`page_pins`) and **Favorite** each member's own (`page_favorites`). A Player's character page is a Character page they own. `hoard_clean_readers()` takes a departed or demoted member out of every reader list, in batches after the membership ends (D-261223-44). Milestone 6 is built first and names these calls as this milestone's, so this milestone's commit 1 adds them: `hoard_join_campaign()`, for a join and a rejoin, `hoard_pass_to_dms()` and a change of a member's role each call `hoard_search_wake()`, since each can give a waiting source a reader, and `hoard_alias_sources()`, the step that rewrites a hidden name in owned pages, notes and the DMs' parts of an only-me page, calls `hoard_search_strip_labels()` before its rewrite stores new labels, which queues every source it strips. The phone's bottom bar holds **Home**, **Browse**, **Party notes** and **Journal** for a Player and the first three for a Viewer, and this milestone adds **Search** to both (D-261222-433). Every screen lays out 246 px wide and 300 px tall, at interface sizes from 85% to 130% drawn by CSS `zoom`, with the easy-read font on or off.
- **Milestone 7** ([m7-sessions.md](m7-sessions.md), designed beside this note, as at its review fixes): a session is a page of type Session with a `game_sessions` row that is planned, running or played. Its plan is a secret only the DMs read (`page_secrets.tab = 'plan'`, no anchor) and its recap a secret, both stored as secrets are. A log entry is a `session_log` row keyed by its session page and its ID, with an audience (`dms`, `party` or `chosen` with readers), a one-paragraph `body`, a time `at` and a `rev`, written by DMs through milestone 7's routes under its `rev` guard and ordered by `(at, created_at, id)` on the server alone, `created_at` being writer-only. Its links are `page_links` rows of the session page with `source_part = 'log'` and `source_entry`, and the Session filter reads the pages a session links from the `l` keys of the session page's documents, cards and entries, so it needs no other link table. The next session is the running one, else the first planned in the lane's order, and **Start session** is `POST .../sessions/:pageId/start`. **Open beside** opens a page in a column from `⌘`-click. A DM's phone has a bar with **Log**, **Plan**, **Reveal** and **People** on a running session's page, and the **Menu** button elsewhere.
- **Milestone 7b** ([m7b-maps.md](m7b-maps.md), designed beside this note, as at its review fixes): a pin is a `map_pins` row on its map page with an optional `label`, an optional target page or map in `target_id`, `had_target` set by the route that sets or clears a link, an `owner_id` (null for a DM pin) and an audience, `dms`, `party`, `chosen` or `linked` for a DM pin and a note's four for a member's own. Its read rule P needs the map readable, and for an own pin its owner still reading the map by their role now, by the map's own rule: their own map, a map that is not only me while a DM, a party map outside the trash while a Player or Viewer or while a departure's row holds their seat, and a chosen map outside the trash while a Player it names. P then lets its writers read the pin, the DMs for a DM pin and its owner for their own, and anyone else when its target is readable or no link was ever set and its audience admits them, `linked` meaning every reader of both pages. A pin whose target was deleted for good reads to its writers alone. Rule P reads an own pin's owner's role, so the member's join, change of role and leave set the tags of their own pins' source rows again. A leave's departure row is written by milestone 3's row trigger on the same delete, which runs before search's statement trigger, and is deleted only in the transaction that passes the seat's pins, which retags or deletes each of them. DM pins and paths sit only on DM maps. A DM may take a Player's shared pin down as milestone 6 lets a DM take down a shared note. A path is a `map_paths` row on a DM map with a `label` and an audience, `dms`, `party` or `chosen`, written by the DMs alone, and "Paths join only by their labels, under their audience".

Each item above is one this note reads, not one it designs, so a change to those notes changes the bullet and the rows of section 5.4's table and Appendix J that name it, and nothing else. Where a milestone is not built when milestone 8 starts, its rows of the index move to that milestone's build, through [section 11](#11-hooks-for-later-milestones)'s hooks.

## 1. Data model

These go into `db/schema.sql` in commit 1, with the policies, grants and triggers of section 2 ([Appendix F](#appendix-f-the-schemas-security-sql)). No release has shipped, so the database format stays 1 (D-261206-9).

```sql
alter table campaigns add column if not exists search_no bigint generated always as identity unique;  -- the campaign's short name in index keys
alter table users add column if not exists search_no bigint generated always as identity unique;      -- an account's, for its own tags (`o`, `c`, `m` and `r`)
create table if not exists search_sources (              -- one row for each source, with who reaches it now (D-261222-449)
  id bigint generated always as identity primary key,
  campaign_id uuid not null references campaigns on delete cascade,
  page_id uuid, part text not null,                      -- 'page' is a page's cards, body and cover, else a secret, value, note, log entry, pin or path
  secret_id uuid, value_id uuid, note_id uuid, entry_id uuid, pin_id uuid, path_id uuid,  -- its source, each a foreign key that cascades
  tags text[] not null default '{}',                     -- who reaches the source now, set by the schema alone (section 5.4)
  version int not null default 0,                        -- the index version the build last wrote it at
  queued_at timestamptz,                                 -- some entry lags its tags, or a change the schema made emptied keys
  failed boolean not null default false,                 -- its last rebuild failed, so it waits behind the others
  waiting boolean not null default false,                -- no current member reads it, so it waits for one who does
  withheld boolean not null default false,               -- its entries carry no reader keys: no room, or too many bytes of keys
  reweigh boolean not null default false,                -- while withheld, its words or entries changed, so it is weighed again
  constraint search_sources_part check (case part ... else false end),  -- each part sets its own source key and no other (Appendix F)
  ...);                                                  -- one unique index for each part's key, and the build's partial indexes
create table if not exists search_cards (                -- what names a page: its own card, one for each other field with a value, one for each true value
  id bigint generated always as identity primary key,    -- what the search definers return (section 2)
  campaign_id uuid not null, page_id uuid not null,
  source_id bigint not null references search_sources on delete cascade,  -- the page's, or the true value's
  part text not null check (part ~ '^[a-z_]{1,32}$'),   -- 'page' for the page's own card, else the field's key
  value_id uuid,                                         -- the true value's id, null for the page's card and a public value's
  facts jsonb not null,                                  -- what ranking reads: names as typed with their keys, type, field words, Status
  written_at timestamptz not null,                       -- its source's own time, which no change hidden from its readers moves
  lexemes text[] not null,                               -- untagged keys (section 5.1)
  tags text[] not null default '{}',                     -- lookup keys: its source's tags, copied by trigger (section 5.4)
  stale boolean not null default false,                  -- the app changed its source and has not written it again yet
  check (part <> 'page' or value_id is null),
  unique nulls not distinct (page_id, part, value_id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade);
create table if not exists search_passages (             -- what a document says: one passage a top-level block, or a piece of a long one
  id bigint generated always as identity primary key,
  campaign_id uuid not null,
  page_id uuid,                                          -- null for a note's, whose page milestone 6's page_notes holds
  source_id bigint not null references search_sources on delete cascade,
  part text not null,                                    -- one of a closed list, each with its own source key (search_passages_part)
  secret_id uuid, value_id uuid, note_id uuid, entry_id uuid, pin_id uuid, path_id uuid,  -- its source's own key
  block int not null check (block >= 0),                 -- the block's index in its document, moved in place as blocks move
  piece smallint not null default 0 check (piece >= 0),  -- 0, or the piece of a block past 1,000 code points
  kind text not null check (kind in ('heading', 'text', 'description')),
  heading int,                                           -- the block of the heading above it in the same document, or null
  digest bytea not null check (length(digest) = 32),     -- SHA-256 of the block's JSON, labels included, and its piece
  dup smallint not null default 0 check (dup >= 0),      -- how many equal blocks come before it in its document
  written_at timestamptz not null,                       -- its source's own time when this block's words were written
  text text not null,                                    -- its words as stored, every mention left out (section 5.3)
  marks jsonb not null,                                  -- [[at, handle, path]] for each mention and page link in it
  lexemes text[] not null,
  tags text[] not null default '{}',                     -- lookup keys: its source's tags, copied by trigger
  constraint search_passages_part check (case part ... else false end),   -- each part sets its own source key and no other (Appendix F)
  constraint search_passages_key unique (source_id, part, digest, dup)) with (fillfactor = 80);
create table if not exists search_labels (               -- each mention's words as its source stores them, for readers who cannot open its target (D-261222-440)
  id bigint generated always as identity primary key,
  campaign_id uuid not null,
  passage_id bigint not null references search_passages on delete cascade,
  source_id bigint not null references search_sources on delete cascade,  -- its passage's, copied by trigger
  target uuid,                                           -- no foreign key, and null once the target is gone: its label still shows
  lexemes text[] not null,                               -- 'm' and the label's folded words
  tags text[] not null default '{}',                     -- lookup keys: its source's tags, copied by trigger
  unique nulls not distinct (passage_id, target));
create index if not exists search_labels_target on search_labels (target);
-- Each lexeme under each tag, computed by the index and stored nowhere else (D-261222-435).
create index if not exists search_cards_terms on search_cards using gin (hoard_search_terms(tags, lexemes)) with (fastupdate = off);
create index if not exists search_passages_terms on search_passages using gin (hoard_search_terms(tags, lexemes)) with (fastupdate = off);
create index if not exists search_labels_terms on search_labels using gin (hoard_search_terms(tags, lexemes)) with (fastupdate = off);
create table if not exists search_builds (               -- the index's version for a campaign, so a new indexer rebuilds it (section 5.10)
  campaign_id uuid primary key references campaigns on delete cascade,
  version int not null, built_at timestamptz not null default now(),
  reader_keys bigint not null default 0,                 -- the count of reader keys, with search_count_owed's rows (section 5.4)
  regrant_room bigint,                                   -- the room the last giving back left while a source stayed withheld
  regrant_from bigint,                                   -- where a sweep of every withheld source stopped, null between sweeps
  regrant_to bigint);                                    -- the open sweep's last ID, the highest withheld one when it began
create table if not exists search_count_owed (           -- a change of the count by a writer who found its lock taken
  campaign_id uuid not null references campaigns on delete cascade,
  delta bigint not null);
create table if not exists search_queued_pages (         -- a page whose dependents keep their old tags until the build's batches (section 7)
  campaign_id uuid not null references campaigns on delete cascade,
  page_id uuid primary key,                              -- no key to the page, so a deleted page's lost pins still follow
  step text not null default 'on page', after_source bigint, after_item uuid,  -- the cursor: on the page, its notes, the pins linking it or that lost it
  queued_at timestamptz not null default now());
```

The milestones 6, 7 and 7b tables the foreign keys name are built before this milestone (Scope). Where one is not, its key and its part move to that milestone's build with its hook (Appendix J).

- **Sources.** Each page, secret, true value, note, log entry, pin and path has one `search_sources` row, made with it by a trigger, or by the first write definer that needs it when the source came before the index, and deleted with it through its foreign key. The row holds the source's tags, set in the transaction of every change that decides them, but for the sources that depend on a changed page, which the build sets from the page's queue row after the change (section 7), and every entry (a card, a passage or a label row) points at its source's row. Every read keeps an entry only when its source row's tags reach the viewer, fetching that row by its ID, and when the rows it depends on reach the viewer as they stand: the page's own row for a part of a page, a note's page, and a pin's map, its owner's right to that map and its target (section 5.4). So an entry's own tags, and a changed page's parts' tags until the build sets them, are lookup keys that may lag behind a change (D-261222-449, D-261223-56). The row also holds the build's state for the source: the index version it was written at, a queue mark, whether its last rebuild failed, whether it waits for a reader (section 5.10), and whether its entries go without reader keys (section 5.4).
- **Cards.** A card is what names a page for its readers. The page's own card (`part` `page`) holds the title, the public Other names and the type's words, and nothing of its cover, whose description is a passage (section 5.2). Every other field with a public value has a public card of its own, `part` its key and `value_id` null, and a pages field's card holds the targets of that field's links alone. Each true value has a card of its own: the real name (`title`), the true Other names (`other_names`), the true Status and each DM-only field value (its key), each reached only by that value's readers through its source row. A public value's card counts for nobody who reads the true value of the same field (D-261222-438), so a true value coming or going moves no public words, and a card's `part` tells nothing a reader of the page does not see. A store of a page's properties writes its cards through `hoard_search_put_cards()` in the same transaction (section 5.10).
- **Passages.** A passage is one top-level block of a document the index holds: the public body, each secret, the cover's and true cover's descriptions, and from milestones 6, 7 and 7b each note, log entry, pin and path. Each part sets its own source's key and no other, a check that names the closed list, so a new kind of part fails until it is added here and in the policy (D-261222-437). A heading is its own passage of kind `heading`, a paragraph, list, table, quote or check list one of kind `text`, and a cover's description one of kind `description`. A block longer than 1,000 code points is cut at sentence boundaries, found with `Intl.Segmenter` as milestone 3's sentences are, into pieces of at most 1,000. An image's description joins its block's text. One block a row keeps a store's rewrite to the blocks it changed (D-261222-407). A passage's `written_at` is its source's own time when its words were written, kept while its words stay. A note's passage holds no page ID, since a note outlives its page (milestone 6), and it reads under the note's own policy.
- **Lexemes** are untagged keys, each a one-letter kind and a folded word (section 5.1): `w` a word of a passage or field, `s` its English stem, `n` a name's word, `k` a name's key from a word's start (milestone 3's keys), `g` a trigram of a name's word, `x` and `z` a name word's typo keys, the word with letters left out (section 5.1), `y` a word of the page's type, `f` a field value's word, `p` the page's ID, which every card and passage holds for its own page, and `l` a linked page's ID, each without hyphens. A mention is indexed as `l` and its target (D-261222-402), and its label's words as `m` in `search_labels` (section 5.4). The definers make every lexeme from the words the app sends, each checked to be a folded word.
- **Tags** say who reads an entry: `<c>.d` the DMs, `<c>.p` the party, `<c>.r<a>` a reader a list names, while a Player there, `<c>.o<a>` an owner or author in any role, and `<c>.c<a>` and `<c>.m<a>` an only-me page's owner while a Player or DM and while a DM, where `<c>` and `<a>` are the campaign's and the account's `search_no`. A preview has no `o`, `c` or `m` (section 5.4). The GIN index holds `hoard_search_terms(tags, lexemes)`, `<tag>/<lexeme>` for each tag and lexeme, so every key of the index starts with its audience and its campaign, and a search asks only for its viewer's keys (section 5.4). A trigger sets a source row's `tags` from the rows that decide its audience when the row is made, and a trigger on each of those rows sets them again after every statement that changes them, ignoring what was written, and the build sets a changed page's other sources from its queue row. Each entry's `tags` are its source's, copied when the entry is written, whenever its words are written again and when it is retagged (section 2).
- **Not indexed:** a pages field entry's label, English stopwords in passages (they still match in names), revision numbers, history, presence, and anything of the trash: an entry of a page in the trash has no tags, and so no keys, until it is restored. A pin that links a page in the trash stays out for that page's owner too, and for the DMs on a DM page, though they still read the page.

## 2. Row-level security

The index tables, `search_sources`, `search_builds`, `search_count_owed` and `search_queued_pages` carry `campaign_id` with row-level security on, as milestone 2's catalog test requires.

- **Read.** An entry reads when its source row reads, which is when the row's tags meet the viewer's, and its source reads under the source's own policy: the page through `pages`' R, a secret through `page_secrets`' policy, a true value or true cover through `page_true_values`', and milestone 6's notes and milestone 7's entries through theirs. `hoard_search_tags()` is a stable definer that reads `hoard_viewer_role()`, `hoard_viewer_id()`, `hoard_account_id()` and `hoard_preview()`, the functions the content policies read, so it gives a DM `d`, `p` and their own `o`, `c` and `m`, a Player `p` and their own `o`, `c` and `r`, a Viewer `p` and their own `o`, a DM's preview of a Player that Player's `p` and `r` and none of `o`, `c` or `m`, and the party's preview `p` alone, so a viewer holds at most five tags. An `r` asks for the role Player now beside the name, as `chosen` does on main, so a name a reader list still holds answers nobody who is not a Player there now (D-261222-455). The source rows' tags are the work's partition and the sources' policies the authority: an entry whose tags were ever wrong would still read only to its source's readers, and the plan test of section 12 fails when one is ever read and dropped. The app's role reads only the ID of a source row, under a policy that works out the viewer's tags once a statement and reads the source under its own table's policy too, so no ID it reads out stands for a source the viewer lost, whatever its tags still say, at about 5 to 8 ms more for a read back of 200 passages ([Appendix G](#appendix-g-measured-numbers)). Each entry's policy reads its source row by its ID in a scalar subquery, which Postgres answers from the row's primary key. The tags' own index keeps no pending list (`fastupdate` off), so a retag of hidden sources adds nothing to a viewer's read of it. The labels, the count's owed rows and the queued pages have no policy for the app's role, which reaches them through the definers alone, and of `search_builds` it reads the version and its time, never the count of reader keys.
- **Search reads through definers.** Postgres keeps an operator that is not leakproof out of every index scan under row-level security, so that a policy always runs first, and the full text match `@@` is not leakproof. A query of the index under the policies therefore cannot use its GIN index and reads every entry of the table: probed at a large campaign's size, one Player's one-word search ran past two minutes ([Appendix G](#appendix-g-measured-numbers)). So a search reaches the index only through five definers, `hoard_search_passage_ids()`, `hoard_search_card_ids()`, `hoard_search_typo_ids()`, `hoard_search_link_ids()` and `hoard_search_link_counts()`, which build their query from `hoard_search_tags()` alone, so a caller names words and pages but never a tag, keep an entry only when its source row's tags and the rows it depends on reach the viewer (section 5.4), before anything is counted, capped or masked, and return the matching entries' IDs in section 5.2's fixed order up to its cap, after a first row of totals that says whether the cap cut anything. Each checks every slot of the query before it reads anything, at most 10 words of 1 to 4 forms each, each form a folded word, and at most 20 pages for each of the two roles in which a word names pages (section 5.2), and refuses the whole query (`22023`) rather than drop a word, so the rest never match more than was asked. A page the caller names is kept only when the viewer's tags reach its own source row, through `hoard_search_reads()`, inside the definer, so no answer says what links to a page the viewer cannot read. Type, Status and Session filters are tested inside the definer before an entry counts toward the cap, Status as the viewer reads it, and a Session the viewer cannot read answers as one that is missing. The route then reads those rows back by ID under the policies above, which check the tags again and each source under its own policy, and the plan test fails when that read drops a row (D-261222-434).
- **Write.** The app's role reads the index and writes none of it: it has `select` on the columns a route reads back and no insert, update or delete on any index table. Two definers write, `hoard_search_put_cards(page, cards)` and `hoard_search_put_passages(page, part, item, passages)`, and each first tests the source's own right under the asker's scope with `hoard_search_may()`, the same functions the source's write policies read: W for the page's own card, a public value's card and the cover, B for the body, S for a secret, a true value's card and the true cover, milestone 6's NW for a note, the DMs for a log entry as milestone 7 writes it, the pin's writers of milestone 7b, and the DMs on a DM map for a path. A preview writes nothing: every definer that writes, or calls one that does, tests `hoard_no_preview()` before it writes anything, as main's preview test reads in the source of every such definer, and `hoard_search_may()` answers false in a preview. The index tables have no write policy, since the app's role writes none of them, so the rule that every write policy starts with `(select hoard_no_preview()) and` binds nothing here. Main's `previewWrites.itest.ts` lists every definer as writing or reading: the commit puts on the writing list each definer that is volatile, all of which test the helper, and on the reading list the stable ones, `hoard_search_tags()`, `hoard_search_withheld()`, the lookups, `hoard_search_queued()` and their helpers, `hoard_search_pages_reached()`, `hoard_search_pins_staying()` and `hoard_search_owner_reads_map()` among them, none of which calls a volatile function. Its list of statement triggers takes the milestone's eleven, the retag on `pages`, `page_secrets`, `page_true_values`, `page_notes`, `session_log`, `map_pins` and `map_paths`, the three on `campaign_members` and `search_sources_retagged`, each with its reason. A statement trigger runs even when the policies let its statement change no row, as in a preview, and then finds no changed row in its transition tables and hands `hoard_search_set_tags()` no source, which returns before anything else, so it writes nothing and raises nothing. No search definer must write while a preview is set: the build, the queue's worker and the giving back of reader keys run in the server's own transactions, which set no preview. A write with no account in scope is the server's own work, as `hoard_purge_campaign()` runs (D-261222-436). A refusal raises `42501`, a bug in a write path. The app sends words, a mention's handle and the source's ID, never a lexeme, a tag or a target: the definer makes the lexemes, finds each handle's target in the source's own link rows, and replaces the source's entries whole, keeping a passage whose digest stayed and moving its block. `hoard_search_source_made()` makes a source's row after the source's insert, and a write definer that finds no row for its source makes it through `hoard_search_source_id()`, so a save after an upgrade never waits for the build. `hoard_search_source_set()` sets a new row's `tags` from the source and refuses any change of its key, and `hoard_search_entry_tags()` copies the tags into each card, passage and label row whenever the row is written or its words change, each trigger checking the table it fires on (`tg_relid`), as every definer trigger in `db/schema.sql` does.
- **Retagging.** `hoard_search_retag()` fires once after each update statement on `pages`, `page_secrets`, `page_true_values`, milestone 6's `page_notes`, milestone 7's `session_log` and milestone 7b's `map_pins` and `map_paths`, and sets the tags of every source row the statement decides, in the same transaction, but for the sources that depend on a changed page. It reads the statement's rows from its transition tables, which Postgres allows only on a trigger with no column list, each query of them through `execute`, so it is planned for that statement's rows: PL/pgSQL keeps a query's plan for the session, and a plan made at a small first statement joined a later narrowing's two transition tables by a nested loop, its time the square of their rows (Appendix G). It keeps the rows whose `audience`, `readers`, `owner_id` or `trashed_at` changed on a page, `audience` or `readers` on a secret, true value, log entry or path, `audience`, `readers`, `author_id`, `trashed_at` or `page_id` on a note, and `owner_id`, `audience`, `readers`, `target_id`, `had_target` or `page_id` on a pin. A page's change sets its own row's tags alone and queues the page: its other sources, its secrets', values', entries', pins' and paths' rows, its notes' but those only their author reads, whose tags never depend on the page, and the pins on other maps that link it, keep their old tags until the build's batches set them after the commit, while every read tests the page's own row (section 7). A deletion queues the page too: the pins whose target it took, whose `target_id` the foreign key empties in the delete's transaction, are found by fewer at once and set by the build, not by the delete. `hoard_search_set_tags()` works the tags out together: a statement of at most 20 sources one at a time through `hoard_search_source_tags()`, which also sets a new row's tags, and a larger one in one query, each distinct page's reach once, each distinct reach, audience and reader list once, and the source rows updated together, each marked queued in the same update, so a narrowing of thousands of sources costs a few thousand reaches rather than one each and writes each source row once (D-261222-448). The query uses no temporary table, since a table a caller made first under the same name would run its triggers as the schema's owner, and the function forces a custom plan, so the query is planned for its own sources as `execute` would plan it (D-261222-458). `hoard_clean_readers()`'s updates of reader lists fire it too, and a member's join, change of role and leave set the tags of their own pins again in that statement's transaction, since rule P reads the owner's role. Who loses access loses every entry of those sources at once, since every read tests the source row and the rows it depends on. After each statement that changes source rows' tags, `hoard_search_source_retagged()` retags their entries in place, in the change's own transaction, while the transaction has retagged at most 1,000 entries and written at most 100,000 reader keys and the disk is above its stop, and takes those sources out of the queue again unless they were queued before. It counts the entries of the first 2,000 changed sources alone, since the budget can use no more. Past that the rest keep their old tags as lookup keys and stay queued, with one notice for each campaign, and the build retags them in place, so only a new reader waits (section 5.10, D-261222-449). `hoard.disk_full` is set in one place for each transaction that can retag: `withScope()` and the build's transaction helper each `set local` it from `hasFreeDisk()`'s cached reading, and a transaction that never set it retags nothing in place.
- **A leave in two steps.** A leave, a removal and a change of role end the membership first, and `hoard_clean_readers()` takes the person out of every reader list 2,000 rows a transaction, the first batch in the leave's own transaction and the rest after its commit, and nobody becomes a Player there again until it is through (D-261223-44). Search's rows are one of its branches. Each batch's update of a list fires the retag on that table, which sets the tags of the sources those rows feed in the batch's transaction, and the batch counts search's source rows toward its 2,000, not list rows: one for an item's row and one for a page's row, whose other sources follow from its queue row (section 7). Their entries follow within the transaction's 1,000 entries and 100,000 reader keys in place and the rest are queued, as after any narrowing. In the probe a leave of 67,053 sources with their lists in one transaction ran at about 0.07 to 0.08 ms a source on the server, by milestone 4c's hide timed beside it, and wrote at most 5 KB of log a source, so a batch of 2,000 sources takes about 0.15 s and at most 10 MB of log ([Appendix G](#appendix-g-measured-numbers)). Until its batch reaches a source, the source's row still holds the person's `r`, which answers nobody: someone gone has no tags, a Viewer no `r`, and a rejoin as a Player waits for the cleanup. Every read definer, its totals row and the importance counts build from `hoard_search_tags()`, so none of them counts what such a key reaches. An owner or author reaches their own page or note by their own `o`, in any role, as R and NR have it, and an own pin's owner reaches it while they read its map by their role now, as P has it. After the batch, the person's `r` stays on the source's entries as a lagging key until the retag in place or the build reaches them (section 5.10). An account's deletion ends every membership and opens the cleanup of every list that names it, so its `r` leaves the index the same way. Who runs what:
  - The membership's trigger runs the cleanup's first batch in the leave's, removal's or change of role's own transaction, and main's one cleanup loop runs the rest after the commit (D-261223-44). An account's deletion only opens the cleanup rows.
  - The statement that ends a membership or changes a role sets the tags of that member's own pins, since rule P reads the owner's role.
  - Every statement that changes a page's `audience`, `readers`, `owner_id` or `trashed_at`, or deletes a page, queues the page through search's triggers in its own transaction, so no caller queues anything itself: a change of audience, readers or owner, trash and restore, each cleanup batch that changes a page's list, milestone 6's `hoard_pass_to_dms()` and a page's deletion.
  - The build alone runs a queued page's batches, `hoard_search_retag_queued()` as the server, after the change's commit and oldest page first (section 5.10). No route runs them.
- **Isolation.** No index on the entries' tables (`search_cards`, `search_passages` and `search_labels`) leads with `campaign_id`, so the only path to an entry by its words is the GIN index on `hoard_search_terms(tags, lexemes)`, whose keys start with a tag. The read definers turn `enable_seqscan`, `enable_indexscan` and `enable_indexonlyscan` off in their own settings, so a bitmap scan of that index is the one plan left, since GIN has no other (D-261222-418). The app's pool already turns JIT off (`server/db.ts`), and the definers turn it off too as a second guard, since the planner's estimates for their statements pass its thresholds and compiling took about 0.7 s of a probe session's 0.8 s search. Each entry's source row is read by its ID in a scalar subquery, which Postgres never turns into a join, so the planner cannot read the source rows by their tags and then every entry of them. The settings prefer the path and do not prove it, so the plan test reads each statement's plan for rare and common words, before and after `analyze` and after heavy churn.
- **Bitmaps.** The route sets `work_mem` with `set local` to the server's one setting for a search's memory, `SEARCH_MEMORY`, 6 MiB to start with. A lookup's bitmap holds a heap page exactly in 64 bytes, and it holds only the pages that hold the viewer's own matches, since every key it reads carries one of the viewer's tags: 98,304 pages at 6 MiB, 768 MiB of them. A lookup whose own matches lie on more pages than that goes lossy, and Postgres then checks every row of the pages it kept, the viewer's and others', and drops those that fail. In the assurance case's words: "When one search matches more text than the server can track exactly, it also checks the text stored beside its matches. That takes time that can follow text the viewer cannot read. It never adds or removes a result, though it can run into the time limit." An exact search of that many pages is past the statement timeout as well, so a lossy one is accepted and named, in the assurance case and the twins' contract (section 5.12), rather than refused, and docs/operations.md says what raising the setting moves and what memory it takes (D-261222-450). The read back goes by primary key. Each group's statements run in one read-only transaction at repeatable read, and the note in `server/db.ts` that no transaction names another level changes to name this one. The route sets the statement timeout with `set local` before the search's statements, since a timeout set on the function does nothing for the statement already running, about 1 second, far above the measured worst, and a timeout is only ever an error, never a shorter answer. A source test keeps every query of the index tables in `server/search/`.
- **Cards stay true.** Only the card whose own words changed is touched. A trigger on each source of a card, the page's `title`, `title_keys` and `type`, a `page_fields` row's value or keys and a `page_true_values` row, finds the one card that holds those words, and a cover's description its passage. A pages field's links change only in the properties write that writes that field's card, and a link that goes with its deleted target leaves a key that names a page nobody reads. When the app made the change, the trigger marks that card `stale` through `hoard_search_card_stale()`, which holds the same right `hoard_search_may()` tests, and a constraint trigger deferred to commit refuses a transaction that leaves a card stale (`23514`, `search_card_stale`), so a write path that forgot `hoard_search_put_cards()` fails its own tests and never leaves a name searchable. When the schema made the change itself, a definer such as `hoard_clean_readers()` or a foreign key's action such as a removed member's values, Delete now, the purge or an account's deletion, the trigger empties that card's keys and facts and queues its source row, and refuses nothing. The server rebuilds a queued source right after the commit, within a few seconds, as its own work (section 5.10, D-261222-417). A delete never marks: a row that goes takes its source row, and with it its cards and passages, through the foreign keys, so nothing it said stays searchable and no orphan blocks a later hide. A field whose value is deleted loses its card the same way. A true value coming or going touches only its own card, so no public words move and no reader's result changes because of a value they cannot see (D-261222-438).

## 3. Settings

There are two. `SEARCH_MEMORY` is the `work_mem` of a search's transaction, which each sort and bitmap of its plan may take and each hash twice over (`hash_mem_multiplier`), from 4 MiB (`4194304`) to 256 MiB (`268435456`), 6 MiB (`6291456`) by default, which tracks a lookup's matches on up to 768 MiB of heap exactly and keeps the sum of what four searches' plans may take inside the database container's 512 MiB (sections 2 and 7, D-261222-450).

`SEARCH_READER_KEYS` is the allowance of reader keys each campaign holds (section 5.4), from 0 to 10,000,000,000, 1,000,000,000 by default, which lets a campaign's index grow by about 6 GB freshly written and about 8 GB after churn. The schema's last step stores it on the function that reads it, and the server's record of the schema's last run counts it, so a start with a new value runs the schema and the value holds from then on. A value outside the range stops the server's start, and the schema's run as well. Raising it gives keys back to withheld sources in the build's next turn. Lowering it below a campaign's count takes no key from any entry: from then on each entry that would add reader keys goes without them, until lists shrink and sources go below the new allowance.

The other limits are constants in `shared/search/limits.ts`, and the index's version is `SEARCH_INDEX_VERSION` there. docs/operations.md gains the index's disk (section 7), `SEARCH_MEMORY`, with the memory each setting takes for four searches and the container limit that must rise with it, and `SEARCH_READER_KEYS`, with its range, the disk it takes and what lowering it does. Beside it the line the DMs read when search can't hold every item shared with chosen players gets its two causes and what mends each: room, which a larger allowance makes, and an item whose keys would pass 900,000 bytes, which no setting mends and fewer chosen readers or shorter names do. It also gives the query that lists a campaign's withheld sources by page, with those too large for any allowance counted apart (D-261222-409, D-261222-450, D-261224-1):

```sql
select p.id as page_id, coalesce(p.title, 'a note with no page') as page, s.part, count(*) as withheld,
       count(*) filter (where exists (
         select 1 from (select lexemes from search_passages where source_id = s.id
                        union all select lexemes from search_cards where source_id = s.id
                        union all select lexemes from search_labels where source_id = s.id) e
          where hoard_search_key_bytes(s.tags, e.lexemes) > 900000)) as too_large
  from search_sources s
  left join page_notes n on n.id = s.note_id
  left join pages p on p.id = case when s.note_id is null then s.page_id else n.page_id end
 where s.campaign_id = '<campaign id>' and s.withheld
 group by 1, 2, 3 order by 2, 1, 3;
```

## 4. Routes and messages

[Appendix B](#appendix-b-routes-and-payloads) gives each payload. Every route runs in campaign scope through `withReadOnlyScope()` or `withScope()`, and the search text travels in request bodies alone, never a URL (D-261222-413).

- **`POST /api/campaigns/:id/search`** answers the jump box (`mode: "box"`) and the full results (`mode: "full"`), one request for each `part` of a query: `names` answers Pages, Did you mean and Mentioned in, and `text` answers Sections and Text, each in its own snapshot with its own timeout, error and cancel, and the pair counts as one search to the person, though each request counts against `search:queries`. A `names` request with `retry` tries again a query whose two parts answered empty (section 5.2). It answers the groups of section 5.2 with their rows, snippets and highlights, `exact` (whether a name the viewer reads equals the text), `more` counts and a cursor per group, `capped` when a group's candidates passed its cap, `ready` (whether the index is at its version) and `behind` (whether the build waits on the server's disk, the same for every viewer). With empty text, `names` answers the recent pages the request names that the viewer reads, in the request's order. A preview sends no recent pages. It reads page content, so the preview hook lets it through, and the twin catalog holds it.
- **`GET /api/campaigns/:id/pages/:pageId/unlinked`** (8b) answers **Mentioned without a link**: each place a name of the page the viewer reads stands as plain text in a passage the viewer reads, grouped by source page, with each place's snippet and `canLink`. Preview lets it through, with `canLink` false.
- **`POST /api/campaigns/:id/pages/:pageId/unlinked/link`** (8b) links up to 100 places, and **`POST .../unlinked/unlink`** takes back the links a **Link** made, each answering per place. Each source page's change runs as one task of the asker's on the campaign's executor, an edit the server makes (section 5.9). The preview header answers `400 previewing`, as for every write.
- **`POST /api/campaigns/:id/sessions/:pageId/log/find`** (with milestone 7) finds a text in the whole log of a session the viewer reads, for find in the open document (section 5.7). It reads content, so the preview hook lets it through, and the twin catalog holds it.
- **Holds.** No route here takes access away, so none declares a narrowing hold in the route catalog (`ROUTE_HOLDS`). The search and the log's find are reads sent as POST for their bodies, named there with that reason as `POST .../pages/match` is, and **Link** and its undo declare no hold, since each source page's change runs as an edit the server makes on the executor, which orders it with the page's other edits (section 5.9).
- **Retired:** nothing. The page menu's matches (`POST .../pages/match`) stay the `@` and `[[` menu's, under milestone 3's and 4c's rules, since a mention picks among names alone.

## 5. Flows

### 5.1 Words and how they match

One fold, `fold()` in `shared/search/fold.ts`, serves the index, the query and find in page, so they never disagree. It takes milestone 3's `matchKey()` to each word: upper then lower case, so `ß` reads as `ss`, NFKD with the marks dropped, so "Aldríc" reads as `aldric`, the final sigma made a sigma, and only letters and digits kept. Words come from `Intl.Segmenter` (`granularity: "word"`, `isWordLike`), which keeps "Zyn'tharra" and "Mira's" as one word and splits other scripts as their dictionaries do. Then:

- **Apostrophes** go inside a word, so "Zyn'tharra" is `zyntharra`, and a possessive also gives the word without it, so "Mira's" is `miras` and `mira`.
- **Hyphens and joins.** Words joined by hyphens with no space, as "half-orc", give each word and the joined one, `half`, `orc` and `halforc`. A name also keeps milestone 3's keys from each word's start (`k`), so "iron work" (joined `ironwork`) finds Ironworkers and "aldric of vel" finds "Ser Aldríc of Vel".
- **Every word in any order.** Each word of the query must match, in any order, on the cards of one page or in one passage with its page (section 5.2). A word asks for itself, its start, its English stem (Postgres's `english_stem`, so "parties" finds "party") and its stem as a whole word, so "dragons" finds "dragon", and a small table adds the irregular pairs no stemmer joins: elf and elves, dwarf and dwarves, wolf and wolves, thief and thieves, knife and knives, staff and staves, half and halves, man and men, woman and women, mouse and mice, goose and geese, foot and feet, tooth and teeth, child and children, ox and oxen, leaf and leaves, life and lives, self and selves, loaf and loaves. The word as typed keeps its preference over its other forms: P1 to P3 match the word as typed, and its other forms count from P4. In names a word also matches inside a name's word from 3 letters ("workers" finds Ironworkers), every trigram of the word in the name's word, and by a typo, a Damerau distance with neighbors swapped: from 4 letters typed, 1 against a whole name word of 3 to 5 letters, so `brem` and `barm` suggest both Brams and `gurk` suggests Gruk while `dung` never suggests Duncan, then 1 from 5 letters and 2 from 7, against the whole word or the start of a name still being typed, counting the letters typed, so `cladrea` suggests Caldera (D-261222-405). A typo's candidates come from deletion keys: each name word of 3 to 5 letters is also stored with each one letter left out (`x`), and each of 4 letters or more as its first 8 letters with up to two left out, cut to 6 (`z`). A query word's own keys, made the same way, meet one of them for every name word within the typos the floors allow, so no candidate is missed however many names share its first letters, and the definer then checks each by its distance before the cap counts (D-261222-454). A word of a passage never matches by typo or from inside, and a query word of 1 or 2 letters matches a passage's words whole, never as their start, since a 2-letter start matches a large share of all text and took a DM's search from 44 ms to 172 ms at a large campaign's size ([Appendix G](#appendix-g-measured-numbers)). Names keep starts from 1 letter.
- **Small words.** An English stopword ("the", "of") is optional in names while the query has another word that is not small, and one that does match lifts the tier. A name counts with and without a leading "the", "a" or "an", so `the ironworkers` is a P1 match for Ironworkers. A query's own leading article is optional while another word is not small: each name is graded with it and without it and keeps the better grade, an article left out counting as no whole word. So `the session` lists The Session Room first, both its words whole, then Session 1: Arrival and every other session in number order, Session 10: The Long Road Home among them though its "The" stands later. In a query of small words alone the article is required as each word is, so `the s` is P4 for Session 10 and lists The Session Room (P2) and Break the Strike (P3) before it. In a passage a small word asks nothing. In a query of small words alone, each is required in names, matched as any word is from its first letter, with the words joined asked too, and Text is empty, so `s` finds Saltmere on its way, `an` finds Anvil Street, `the s` finds The Session Room, and `will` finds Will Greaves and Willow Creek. One small word gets Mentioned in only when it has 3 letters or more and is the whole first word of the first row's deciding name, a leading "the", "a" or "an" not counting, so `will` and `don` do and `the`, `of` and `in` do not. A query of punctuation alone asks for a name or a few words.
- **Quotes** ask for the words in that order, next to each other: `"black dragon"`.
- **Type words.** A page's card holds its type's words: "person", "people" and "npc" for a Person, "character" and "pc" for a Character, "creature" and "monster" for a Creature, and each other type's singular and plural. So "session 12" finds the Session page whose Number is 12 by its type and its field. A type word or a field value matched whole always makes a P6 row. Matched only by its start, one makes a row only when no P1 to P5 row matched, so Bree's `ali` lists Alice Fenn alone, not every page whose Status is Alive, and `lo` lists Session 10: The Long Road Home, not every Lore page. A type word with a colon (`people:`, `places:`) is a filter, the same as its chip, unless the whole text is a name's whole key: an exact title wins whatever a type word before a colon says, so `places: a gazetteer` finds "Places: A Gazetteer", and never wins over a chip someone picked.
- **Longest words.** A folded word past 64 characters is cut to 64, and a query keeps its first 10 words and 200 code points.

### 5.2 The ranking spec

Results come in four groups, in this order, each ordered by rules applied one after another, each rule only breaking the ties the rules before it left, as Meilisearch and Algolia order theirs ([Appendix A](#appendix-a-how-other-tools-search), D-261222-403). Typed "Ironworkers", the box shows the Ironworkers page, then the pages that name it, a member's Factions field first, then where the text links it, then where it stands as plain text, then other text with the word (the owner's example). Typed "saltmere docks", it shows the heading "Saltmere › The docks" to jump to. A query is two requests, `names` for Pages, Did you mean and Mentioned in, and `text` for Sections and Text, each with its own snapshot, timeout, error and cancel, so a slow Text read never holds the names back (section 5.5).

**Pages**, the pages whose names and values the query matches through the viewer's cards. Each query word must match a card of that page that the viewer's tags reach (section 2), and a page's tier is the best its words reach:

| Tier | The query is | Example |
| --- | --- | --- |
| P1 | a name's whole key, a leading "the", "a" or "an" optional: the title, an Other name or the real name the viewer reads | "ironworkers", "the ironworkers", "ser aldric of vel" |
| P2 | the start of a name's whole key | "iron", "iron work", "session 12" |
| P3 | the start of a later word of a name | "vell", "aldric", "coalhand" |
| P4 | every word a name's word or its start, in any order | "vell mira", "king lizard" |
| P5 | every word in names, one or more as a stem or inside a word | "workers", "dragons" |
| P6 | every word matched, one or more by a field's value or the type | "wizard" for a Class and level, "dead" for the Status the viewer reads, "npc mira" |

Within a tier, in order: more words matched whole in the name that decided the tier, a possessive counting as whole, so Session 2 stands before Session 20 and Iron Key before Ironworkers for `iron`, the name that decides being the best tier's and at a tie the row's shown name, the real name the viewer reads, then the title, then an Other name. Then **nearness** (a page the open page links to, the open page read under the viewer's policies and counted as absent when they cannot read it, and a Character page the viewer owns, a page the DMs pinned and one the viewer favorited (milestone 6), from milestone 7 a page the newest running or played session the viewer reads links, and a page this device opened lately, which every request carries and the route reads under the policies, dropping an unreadable ID before anything counts, and which a preview never sends, each one signal, unordered, so a recent page rises only among rows of the same tier and never above a better match, D-261222-404). Then **importance** (how many pages the viewer reads link to it, counted through the index's link keys, capped at 100 and taken in powers of two, 1, 2 to 3, 4 to 7 and on, so one more link rarely reorders a list, D-261222-427). It is asked for every candidate whose tier, whole words and nearness come at or before the last shown row's, all of a tie or none of it, with no limit on how many, in calls of at most 400 pages, each asking ordered chunks of 100 keys merged before anything is counted. So it changes no shown order and costs nothing for an ordinary query. A query whose tie is large, one or two letters, a type word alone, or a word that many names share such as `captain` or `alive`, asks it of the whole tie, which [Appendix G](#appendix-g-measured-numbers) times, and its time target follows the tie's size (section 7). Then the deciding name, not the shown title, in A to Z order with numbers in order (`Intl.Collator` with `numeric`), so `session 1` lists Session 1, then 10 to 19, then the page ID (D-261222-446). Nothing ranks by use. A row matched by a field says which field and value, "Elsbeth Moor · Class: Wizard 5", and one matched by the type says the type.

**Did you mean**, the pages every word of whose query is in names with one or more by a typo, shows alone and only when no row of Pages, Sections, Mentioned in or Text matched, so an exact field or type word always comes before a typo. Its rows go by fewer typos, then as Pages orders a tier: more words whole, nearness, importance, A to Z, the page ID, so `brem` lists Bram Coalhand and Bram Hollis, then Bree's Journal: Night One and Bree's Letter. `names` always carries its typo rows, and the client shows them once `text` has answered empty, or under the error line with **Retry** when `text` failed.

**The retry.** When both requests answered empty and no Did you mean row shows, the client sends one more `names` request with `retry: true` for a query of 2 to 4 words, which it counts from the answers' `words`, so typing never runs it for a query that still matches. Meanwhile the box keeps its waiting bar, and "No results for “x”." shows only once the retry answered empty or failed, so it never flashes before a retried answer. A retry that fails, by an error, "Search is busy" or the rate limit, shows "No results for “x”." with no error line. It tries the query again, every filter kept: with one word corrected by a typo against a name the viewer reads, else with one word dropped, never a small word. A word inside quotes is neither corrected nor dropped, and each query tried keeps the rest of the text as typed, its quotes included. Each word of 4 letters or more that is not small, in order, tries its corrections first: the name words within its typos, by fewer typos, then their page's order as Did you mean has it, at most 3. So `brem strike` tries "bram" before "bree" and answers "Results for “bram strike”". The drops go in this order:

1. The first word that matches nothing alone under the viewer's tags. A word with a Did you mean row of its own counts as matching, since its corrections were tried first.
2. Else the first type word, when another word is not one, since a type word only says where.
3. Else the word whose drop leaves a page that every other word names, the last at a tie, which one lookup of the pages the words name answers.
4. Else the last word, and then the rest from last to first.

The first try that leaves a row in one of the four groups wins, a Did you mean row not counting, after at most 4 drops. When no try does, the first try in the same order that leaves a Did you mean row wins, so `gruuk fight`, whose "fight" no text the viewer reads holds, drops "fight" and shows Gruk the Half-Orc under Did you mean, headed "Results without “fight”". The Did you mean test runs only once every try found no sure row, over the tries in their order, in what is left of the 300 ms, so a retry that ends with a sure row asks no typo lookup. A one-word try's answer is already known from that word's corrections, so most two-word queries pay nothing for it. Each test, a word alone and each try, asks only whether a row exists: the definers' lookups and the route's checks until the first row, with no importance, nearness, Mentioned in or snippet, and no query is tested twice. Only the corrections' order asks importance, of their candidates' pages. The retry's limit is the one clock that shapes an answer, and it shapes only the retry's suggestion, never a typed query's rows: its tries have 300 ms, read before each test, the test still running at 300 ms is canceled, so the tries hold the retry's place at most that long, and the winner's ranked `names` answer runs after them, as any query's does. A retry the limit ends answers "No results for “x”." as one with no winner, even with a try in hand that leaves a Did you mean row, since a later try could still have left a sure row, which wins. The golden and twin suites lift the limit by an option of the route's factory, never a field of a request, and one unit test ends it at each point with an injected clock. The answer holds the winning query's `names` groups, ranked as any query's, and names that query in `retried`. The client then asks `text` for that same query, so the two requests never disagree, and **Show more** in full results asks for it too. So Bree's `session lanterns` drops "session" and finds her Journal's lanterns, `dragon bram hollis` drops "dragon" and finds Bram Hollis, `monster gruk` drops "monster" and finds Gruk the Half-Orc, `session bram ambush` drops "ambush" and finds Session 12's entry, and `ambush saltmere` drops "ambush" and shows Saltmere. The retry offers no other reading: a DM whose dropped word was the wrong one takes a word out by hand. The box shows that answer named, its header above the rows: "Results for “ironworkers strike”" or "Results without “ambush”". The typed query's own rows always win: the client sends the retry only after both of the typed query's parts answered empty, and drops its answer once the text changes (D-261222-447).

**Sections**, the headings the viewer reads that match every word, their page's name counting, so `saltmere docks` shows "Saltmere › The docks": up to 3 in the box and all in full results, each with its chain of headings, which holds only headings of the same document, and for a secret the body's own headings above its anchor, never a body heading's secret. A heading shows once, never again under Mentioned in or Text. Order: the words next to each other, more words matched whole, nearness, importance, newest, page ID (D-261222-444).

**Mentioned in**, the places that name the first Pages row when its tier is P1, or P2 to P4 once the query has 3 letters and a word that is not small, or for one small word under section 5.1's rule, or the first three Pages rows in full results when they share that tier, each with its own heading, "Mentioned in Ironworkers" (D-261222-445). Each place is a source page's cards or a passage the viewer reads that holds the page's `l` key, one place for each source page and target however many of its cards hold the link, or a passage whose text holds one of the page's names the viewer reads as plain words outside a link (section 5.9's rule). A pin that targets the page is a passage that links it, its label as its text. Label words never count here. Grouped by source page, a page's best place deciding its rank, in order:

| Tier | The place |
| --- | --- |
| M1 | a field of the source names it: "Bram Coalhand · Factions" |
| M2 | a heading links it or names it |
| M3 | a passage links it |
| M4 | a passage names it as plain text, with **Link** in full results for a writer (section 5.9) |
| M5 | a note names it (milestone 6), and from milestone 7, a log entry, newest session first and a session's entries in the order milestone 7 shows them. A Journal entry is a page, so it ranks in M1 to M4 |

Within a tier: the source's nearness, then its importance, then its newest change the viewer reads, the place's own source time, then A to Z, then the page ID. A source page lists its places in document order beneath it, up to 3 in the box's row as one snippet and "2 more", and all of them in full results. The box shows at most 2 M1 sources, so text mentions show beside the fields.

**Text**, the passages the viewer reads that match every word, other than the places Mentioned in lists in the same view, which the client drops by the place's key. The words also name pages, pages whose cards the viewer reads hold the query's words, type words and field values included, and these have two roles, each with 20 places. A passage's own page lends it its names, type and fields, and these pages are chosen after the filters, so a page they leave out takes no place. A mention's target lends the mention its names, and these are chosen by what the viewer reads alone, since a filter chooses which passages count and never which names count as words: under Type: Place, `harbormaster greets` still finds Saltmere's "@The Harbormaster greets you", though The Harbormaster is a Person. In each role, each word that is not small first gets its best 2 pages, by the word whole, the words joined, a name before a type or a field, then the newest card by its source's own time, and the rest of the 20 go to the pages with the most words, each word's pages taking turns at a tie, so one common word never takes every place (D-261222-453). A page of the type a word names is not named by that word, whether its name or its type holds it, so it takes none of the 20 and counts for no cut unless another word names it: the passage's own page's type meets the word instead, since the lookup asks the other words and the mask then checks the page's type. So `session lanterns` finds the line in Session 12's log among 60 sessions, and says nothing was cut. A query of type words alone asks for any of them in the lookup, and the mask then requires them all, so `session item` finds "An item lay in the dust." on Session 3. A type word or field value matched only by its start counts only when no P1 to P5 row matched. When a word's pages were cut in either role, Text and Sections say "Showing text on 20 of the pages these words name. Add a word to narrow it." A passage on a page of the first role takes the page's names, type and fields as words it holds, and a mention of a page of the second takes its names, so `coalhand night shift` finds the line on Bram Coalhand's page, `bram session 12` finds the entry of Session 12's log that mentions Bram among 60 sessions, `elsbeth harbor watch` finds the entry that mentions Elsbeth among 22 pages named Harbor Watch, and "harbormaster greets" finds "@The Harbormaster greets you" for a reader of the alias and "mira greets" finds it for a DM (D-261222-402). A mention lends its target's names when the word named that page whole, by its start or by its stem, or inside a name's word from 5 letters typed, so `harbormasters` finds the places that say "@The Harbormaster", `workers` finds the mentions of Ironworkers, and `ter` finds none of them. A typo names no page: its rows show only under Did you mean, and lend nothing. A passage needs every word, one of them matched by its own words, a label or a mention: a page's name alone never makes a row. A row with a word met only by a mention carries the pages it mentions, and the client drops it when its own Mentioned in is about one of them, shown or behind "2 more", so nothing is guessed across the two requests' snapshots. The server counts and caps the two kinds of rows apart, so a group still fills after the drop. A query of one word of 1 or 2 letters takes no row from a mention alone unless the word is a whole word of the target's name, and a word met only by a mention counts as matched by its start, never whole (D-261222-452). A name counts only when the viewer reads it. Grouped by page, a page's best passage deciding its rank, in order: the words next to each other in order, then the shortest run of words that holds them all, then all in one passage, then a heading's passage before a text's, then more words matched whole than by start or stem, then the page's nearness, importance and newest change the viewer reads, then the page ID. The first Pages row's own page comes last, since its own passages saying its name add little to the row above. A note whose page the viewer cannot read is a row of its own, "On a page you cannot open now", with no page ID, title or type. Only its author finds it, and it opens their Journal at that heading, which milestone 6's `my-notes` lists. Any other note's row opens its page's Notes tab at the note. Up to 3 passages a page show in full results, with "5 more in this page".

**Candidates.** Each definer reads its candidates in a fixed order before its cap. Cards: pages whose names hold the words joined first, then those holding every word, then the rest by the same reserve as the 20 pages, each word that is not small first taking its best 2, then the most words, each word's pages in turn, then more words whole, then the newest card by its source's own time, then the page ID, up to 400 pages, the filters applied before the reserve. So a type with more than 400 pages can still leave a most linked one out of the candidates of one or two letters or of a type word alone. Under a filter, `text` reads the cards twice, with the filters for the first role of the pages the words name and without them for the second. Passages: every word matched whole first, then headings, then the newest, then the ID, a bound of 20,000 of the viewer's own entries read, then the filters, then up to 2,000 of each kind, own and mention-only. Every definer's first row is its totals, its `capped` read from what the lookup found before any mask or filter, so an answer whose filters kept no row still says `capped`, for Pages, Sections, Text and Mentioned in alike. Wherever the route can drop a candidate, a quoted phrase tested against the text as that viewer sees it, a label's words tested against the stored JSON, or a plain name in Mentioned in, the definer returns up to the full 20,000 IDs with their masks in one call, and the route reads them back 200 at a time until 2,000 pass or the IDs run out. At its worst, such as `"the docks"` in a campaign where those words are common and the phrase rare, that is about 0.35 s for the definer and 0.3 s to read every ID back at the scale [Appendix G](#appendix-g-measured-numbers) measured, each statement far inside its limit. Past a cap the answer is `capped`, and full results say "Showing the best of the first 2,000 matches. Add a word to narrow it." A search past the statement timeout answers an error, and the box keeps its last answer with "This search took too long. Add a word to narrow it." and **Retry**. The caps and the bound count the viewer's entries alone, so they depend on nothing hidden, and no clock shapes a typed query's rows: the retry's 300 ms is the one clock that shapes an answer, and only the retry's suggestion (D-261222-419).

**Filters.** Type, as chips and type words with a colon, Status, the viewer's own value, and Session, in full results. Type and Status choose pages: Pages lists them, Sections and Text search the passages on them, and Mentioned in lists the places that mention them, narrowing through its target and never its sources. A word still matches a mention of a page they leave out, when the viewer reads it (Text, above). Session asks where: Pages lists the session's page and the pages it links, a field's link and a note's too, read once inside the definer from the `l` keys of the session's entries the viewer reads, at most 400. The definer finds those entries through the GIN index by the `p` key each passage and card holds for its page, under the viewer's tags, and tests each linked page for the viewer inside the same query, before the 400 count, so a page the viewer cannot read never takes a place. Sections and Text search the session's own body, plan, recap, notes and log entries, not the text of the pages it links: their lookup asks for the session's `p` key with the words, so the 20,000 entries read are the session's own. Of the pages the words name, only the session's page lends a passage its names, and a mention in those documents matches by any page the viewer reads, so the 400 never narrow it. Mentioned in lists only places in that session, its cards and passages found the same way. Did you mean and the retry keep every filter (D-261222-451). Tags join from v1.

**Highlights.** A row's highlights are the matched words in its snippet, a mention's the label as the viewer reads it, and a title's the starts of the typed words, bold.

### 5.3 Snippets and jumping to a block

A passage's `text` keeps its words as stored with each mention left out and marked by `marks`, so no stored label stands in the index (D-261222-402). A snippet is built on the server in `server/search/snippets.ts`: the 160 code points around the passage's densest run of matched words, cut at word ends with "…", each mention put back as the title the viewer reads for a target they read, through the source's link rows under the policies as **Linked from** sentences are (D-261206-35), and as its stored label from the stored JSON for any other target, which is what the page shows that viewer (D-261222-430). Highlights are UTF-16 ranges of the matched words in the snippet, which the client draws as `<mark>`. A heading passage's row shows its heading, and a text passage's row shows its page and the heading above it, "Saltmere › The docks", the heading's mentions put back the same way. A secret with no heading of its own takes the public body's heading above its anchor, read when the answer is built.

A row carries its passage's place, the document, its revision or a stable place where it has one, the block and the piece, and the words of it that matched as they are written there, a mention's by its handle, since its words differ by viewer. Opening it, the view finds the block that holds those words nearest that place, then the nearest block that does, then the heading above the place, then the top with "This text changed since the search." When two blocks hold the same words it goes to the nearest and says so: "Showing the nearest of 2 matches." It marks the words with the highlight API of section 5.7 and does not open the find bar, and Escape or the first edit clears the marks (D-261222-442). A heading's row scrolls to the heading. A page row opens the page at its top. The place and the words travel in the client's navigation state, never the address, with the account's ID: a state of another account is ignored, and sign-out clears it as it clears recent pages (D-261222-413).

### 5.4 Who reads an entry, and what a search reads

Every source row's tags are its source's effective audience, the members who read it under the policies, or for a source that depends on a changed page the audience it had until the build's batch reaches it (section 7), and its entries' tags are a copy that may lag (section 5.10): `d` for the DMs, `p` when the whole party reads it, `o` for an owned page's owner, or the one member who alone reads it, `c` and `m` for an only-me page's owner while a Player or DM and while a DM, and an `r` for each named person who reads it, which reaches a current Player alone (section 2). Each kind of source has its own rule, written from its own policy, as a set of readers: everyone, the DMs with the Players a list names and an owned page's owner, one owner in the roles an item allows, or nobody. Owning a page and standing in a list are two things: an owner reads their own page in every role, and a name in a list reads only while a Player (D-261222-456). An item's readers are its page's narrowed by its own audience, the two sets met (Appendix F's `hoard_search_meet()`):

| Source | Who reads it | Tags |
| --- | --- | --- |
| A page | R's readers: the party, the DMs with the owner and the chosen Players, or the owner of an only-me page | `p`, or `d` with the `r` of each named Player and an owned page's `o<owner>`, or `o<owner>` |
| A secret, a true value, a true cover | the page's readers who also read the item's audience | the met set's: the page's for an item the party reads, `d` alone for one only the DMs read, and `d` with the `r` of each of the page's named Players who is among the item's chosen ones, or of each chosen one on a page the party reads. On an owned page, the owner's `o` for an item the party reads, and on an only-me page `c` for one chosen for them and `m` for the DMs' own |
| A log entry (milestone 7) | the same, on its session page | as a secret's |
| A note (milestone 6's NR) | its author, and the page's readers who also read the note's audience | the met set's, its author's `r` among them while they read the page, an owned page's `o<owner>` for a note the party reads, and `o<author>` |
| A pin (milestone 7b's P) | for an own pin, nobody while its owner does not read the map by their role now. Then its writers, and the map's readers who also read its audience, its owner counted among them, and its target, when it has one, `linked` meaning both pages' readers | the met set's, with `d` for a DM pin and `o<owner>` for an own pin. A pin whose target is gone reads to its writers alone |
| Anything in the trash, or of a page in it, but a note outside the trash, whose author still reads it | nobody | none |

Search leaves the trash out, so two readers find less than R and NR give them: an owner finds nothing in their own trash and no pin that links a page there, and a DM finds none of the DMs' trashed pages, no pin that links one and no item a DM took down. Every other reader finds what the policies give. An owned page's owner finds every part and note of it they read as its owner: the party's by their `o`, on an only-me page one chosen for them by their `c` while a Player or DM, as `chosen` asks, and its DMs' own by their `m` while a DM, as main's part policies let a DM read them. An own pin's owner counts in its audience before its target is met, so a DM's preview of them finds the pin only where they read its target, as P's preview clause has it.

**What a read tests.** Every read definer keeps an entry only when its source row's tags meet the viewer's and the rows it depends on reach the viewer as they stand at that moment, before anything counts (D-261223-56): for a part of a page, the page's own source row, for a note, its page's row unless the viewer wrote the note or it has no page, and for a pin, its map's row, its owner's right to the map by their role now unless the viewer owns it, and its target's row unless the viewer owns it, or it is a DM pin and the viewer a DM. A page with no source row of its own yet counts as one the viewer does not read. Each definer works out once a statement the pages the viewer reads, from the pages' own rows through their own index (`hoard_search_pages_reached()`), and the owners who still read the maps they hold their own pins on (`hoard_search_pins_staying()`, which `hoard_search_pin_tags()` asks for one pin too), each as a hashed set, so an entry costs a lookup in each and calls no function: a function called for each of 10,000 pins made that search six times as slow ([Appendix G](#appendix-g-measured-numbers)). The tags copied into a changed page's parts and into the pins that link it, and every entry's own tags, are the lookup's keys alone: they keep a lookup from walking through matches the viewer cannot read, and they may lag. So the table above is what every answer says, at once for a reader who keeps or loses access, and once the build has set the keys for a new reader (section 5.10).

A **reader key** is `r` with a reader's `search_no`. An entry that named Players read holds `d` and an `r` for each of them, so a viewer holds at most five tags, a search reads the index once whatever lists name its viewer, and one Player's search never works through another's lists (D-261224-1). With 20,000 lists of their own, a Player's one-word search took 245 to 653 ms, in turns with 822 to 1,180 ms when each set of readers had one tag that a search read 64 at a time, and 195 to 242 ms in Appendix F's final form, and the Isolation probe read the same buffers, statement by statement, for two Players with the same lists whether the campaign's other lists numbered none or 20,000 ([Appendix G](#appendix-g-measured-numbers)). A Player reads their own `r`. A Viewer reads none and finds their own **Me and the DM** pages by their `o`. A DM's preview of a Player reads that Player's `r` too, so **Preview as** Bree reads her **Me and the DM** pages and notes and never her only-me ones, as milestone 6's R and NR have it.

**The allowance of reader keys.** An entry holds a key for each of its words under each of its tags, so a list multiplies its entries' keys by its readers. Each campaign has an allowance, `SEARCH_READER_KEYS`, 1,000,000,000 by default: the reader keys past an entry's first, times its words, summed over the campaign's cards, passages and labels. `search_builds` holds that count, and the schema's last step stores the server's setting on `hoard_search_allowance()`. An entry's part of the count follows from its own tags and words alone, so a recount from the entries arrives at the count, and a rebuild arrives at it again. The trigger that copies an entry's tags adds the entry's change under the campaign's count lock, which writers try and never wait for (section 6). A writer that misses the lock keeps the entry's reader keys and adds its change to `search_count_owed`, and the lock's next holder adds those rows in, so a missed lock takes nothing from anyone, and only that writer's change goes unchecked against the allowance. An entry that would take the count past the allowance gets none of its reader keys, and its source is marked `withheld`, marked to be weighed again (`reweigh`) and queued anew, with a mark newer than any build turn that is running, so the build's next turn takes them from its other entries too and the source goes without them whole. Its readers by `r` then do not find it in search, while the DMs and anyone it reaches by `o` still do, and the page still shows it to everyone who reads it. An entry whose keys would pass 900,000 bytes goes the same way whatever the room, since Postgres holds at most 1 MiB of keys in one entry's vector and a larger one would fail the save, the retag or the build step that made it. The trigger works the bytes out from the entry's tags and words before it makes the keys, and the source keeps the DMs' key and its other tags, so no write fails for its size. At the default of 50 members that bites only a far from ordinary entry: a page whose title and ten Other names each run to 80 code points, from 13 readers, or 6 in letters of four bytes. An ordinary name card of 53 keys bites from 875 readers and a passage of 40 words from 1,613, past `MEMBERS_PER_CAMPAIGN`'s ceiling of 500, and a passage of 1,000 code points of this note's prose from 459. An entry without reader keys stays far below it: the longest names a page may hold, with `d`, `p` and an owner, make 412,794 bytes of keys at the largest numbers, and a list field at its caps 349,305, so names need no cap of their own ([Appendix G](#appendix-g-measured-numbers)). At the end of each turn the build calls `hoard_search_regrant()`, which gives keys back to withheld sources, oldest first, passing over a source larger than the room, and one with an entry past 900,000 bytes of keys, for the next one that fits, and queues each source it gives back for the next turn to write. Section 6's item 5 says what a turn is and when the turns end. It sweeps every withheld source only when no source is marked and the room is larger than the room it recorded, and otherwise walks only the sources marked to be weighed again, so a turn with nothing new to give costs one read. Section 6's item 3 says who sets each mark and who clears it: a source withheld since the last walk is marked, so it comes back once room does, and a withheld source that got smaller is marked, so it comes back with no room gained. A withheld source whose readers change stays withheld while its new tags hold a reader key, and is marked, so no entry takes keys the count has no room for and the DMs stay told until the next turn weighs it. One left with no reader key is no longer withheld (D-261224-1). At about 6 bytes of GIN index a key, the default adds about 6 GB to a campaign's index freshly written and about 8 GB after churn, so the largest campaign's index at milestone 6's defaults is about 11 GiB, a little over three times its 3.3 GiB without lists (section 7, [Appendix G](#appendix-g-measured-numbers)).

The DMs see it: while some source of the campaign that the DM reads now is withheld, for want of room or for its size, the answer's `withheld` is true for a DM outside a preview, and the search shows them one line under the rows (section 5.5, Appendix C). The flag names no source and counts only sources whose tags hold `d` and that pass the read definers' test as it stands: the source's own row and its page's, and for a pin its map's, its owner's right to the map and its target's. So when a Player makes a shared page Only me, its withheld secrets, which keep `d` until the page's batches run, never turn the flag on, even while the build is stopped, and no ID of theirs reads back to the DM through `search_sources`' policy, which takes the source's own policy too (section 2). Every source with reader keys is one the DMs read, since `r` is written only beside `d`, and milestones 6, 7 and 7b add no source that carries reader keys and hides from the DMs. Players and previews get no sign, since it would tell of lists that do not name them. What a named Player finds then depends on lists that do not name them, which is section 5.12's fourth exception.

A search's definers build their query from `hoard_search_tags()` alone (section 2), word by word: in a passage a word asks for itself, its start from 3 letters, and its stem as a key and as a whole word, and a stopword asks nothing, so a query of stopwords alone leaves Text empty (section 5.1). Each word's keys go under each of the viewer's tags, ORed, and the words are ANDed. The GIN index finds only keys under the viewer's tags, which sort together since each key starts with its tag, so a search never visits an entry its viewer cannot read, never fetches one from the table, and its work follows the viewer's own entries alone. [Appendix G](#appendix-g-measured-numbers) measures it: with 10,000 hidden passages holding a word, a Player's search for it read the same rows and the same 25 index pages as with none, and its time stayed within its noise, while a shared index of untagged words with the audience checked after its lookup fetched and dropped all 10,000, read 1,554 more heap pages and took about 3.3 ms longer, 0.3 µs for each hidden passage. A preview reads the previewed viewer's tags, so it reads exactly that viewer's entries without their only-me items.

**The words of a mention the viewer cannot open.** A mention shows its target's title to a reader of the target and its stored label to anyone else, as the page shows them (D-261222-430). So `hoard_search_put_passages()` writes each mention's label as one row of `search_labels`, its words as `m` keys under its passage's tags, and the passage definer keeps a match on them only for a viewer whose tags do not reach the target's own source row, before the cap counts. A deleted, trashed or hidden target counts the same. It is not kept for one who reads the target, since after an ordinary rename the stored label can be an old name that viewer is no longer shown. The route then tests the words against the label the stored JSON holds now, never the key, one mention at a time. Label words never count for **Mentioned without a link**, M4 or `exact`. A hide's own transaction deletes every label row that names the target through `hoard_search_strip_labels()`, in SQL, with no test of the asker's right and before milestone 6's rewrite stores new labels, and queues every source it touched in the same statement, with one notice, and their rebuild writes the labels that rewrite stored. Only the alias definers call it, and the app's role may not. A label row whose target was deleted for good keeps its words under a null target. A kept passage's label rows are written again only where they differ. A widening from Only me deletes the label rows of the item's own source alone before its retag, since milestone 6 relabels only that item's own mentions then, and queues that source. The digest covers the block's JSON, labels included, so a relabeled block is written again. A strip deletes small rows and leaves the passages and their keys alone, and [Appendix G](#appendix-g-measured-numbers) times a hide of a target linked from 5,000 sources whole, its strip and queue included, against milestone 4c's five-second gate (D-261222-440).

What stays shared, each named in the assurance case: the depth of the GIN index's entry tree, which grows with every campaign's text on the server and moves a lookup by a page read once per level, the database's cache, which other work warms and cools, and the page rows, titles, Status marks and covers each result reads as every page answer does (section 5.12).

### 5.5 The jump box

`⌘K` on a Mac and Ctrl+K elsewhere, `/` when focus is in no text field, the header's **Search** button and **Search** in a phone's bottom bar open it, from anywhere in a campaign but a dialog. **Search** is the last tab of milestone 6's bar for Players and Viewers and of milestone 7's bar on a running session's page for a DM, and a DM's phone elsewhere opens the box from the header (D-261222-433). A Mac's Ctrl+K inside a text field or the editor stays the field's, since it deletes to the line's end there, so only `⌘K` opens the box from it, as RaccoonVTT keeps it (D-261222-412). A box 640 px wide under the header on a laptop, and the whole screen below 640 px with **Cancel**, the field focused and the keyboard up, where Back closes it. The field sets `autocorrect="off"`, `autocapitalize="none"`, `spellcheck="false"` and `autocomplete="off"`, so a phone never changes a name as it is typed.

- **Empty**, it lists **Recent**: this device's last opened pages in this campaign that the viewer still reads, up to 8, and on a device with none yet the DMs' pins, the viewer's favorites and the running session, each only for one who reads it, a preview showing no favorites. Then **Home**, **Browse**, **Journal** and the current session as actions, **New page** for a writer and from milestone 7 **Start session** for a DM, which starts the next planned session through milestone 7's start route and shows only while none runs. The device keeps up to 20 page IDs a campaign and account, never a title, and deletes them with its device copies at sign-out and at another account's sign-in (D-261222-420).
- **Typed**, each letter asks the search route 80 ms after the last, a `names` and a `text` request, canceling the pair before it, and keeps the last answer of each group on screen until its next arrives. The box shows up to 5 Pages rows, or **Did you mean** rows when they show, then **Sections** with up to 3 headings, then **Mentioned in** with up to 4 source pages, at most 2 of them M1, then **Text** with up to 3 pages, then **Actions** matched by the same fold (New page, New person and each type's, Trash, Who knows what and **Preview as** for a DM, Members, Settings, Keyboard shortcuts), then **Show all results for “iron”**. A retried answer shows its header above the rows, "Results for “bram strike”" or "Results without “ambush”". A writer also sees **Create Person “Iron”** with milestone 3's type picker and audience chip unless `exact` is true, a Viewer and a preview never.
- **Rows.** A page row shows its cover avatar, its title as the viewer reads it with its Status mark, the matched name when it is another ("Mira Vell · also The Harbormaster"), the field and value that matched for a P6 row, and its type. A place's or text row shows its page, its heading and its snippet with the words highlighted. The starts of typed words are bold in titles, as in RaccoonVTT.
- **Keys.** The field keeps its own Left, Right, Home and End. The first result is the default row and shows it, and **Create** is never the default. Up and Down move through every row of every group, Enter opens the highlighted row, and an Enter pressed while newer text waits for its answer belongs to that text and opens its default row once it arrives, though never a Did you mean row or a retried answer's row it has not shown: it shows them, and the next Enter opens one, closing the box or changing the text canceling it: once `names` has answered when it has a Pages row, once `text` has answered too when it has none, and once the retry has answered when both were empty. A group that lands late never moves the selection, which follows the highlighted row's identity, not its place. `⌘Enter` (Ctrl+Enter) opens the row beside the current page once milestone 7's **Open beside** is built and opens it otherwise, `⌘⇧Enter` (Ctrl+Shift+Enter) opens the full results with the text, and Escape, a click outside, **Cancel** or `⌘K` again close it, focus going back where it was. The field is a combobox and the list a listbox with a group per heading (ARIA 1.2), the highlighted row set by `aria-activedescendant`, and "12 results" spoken once typing pauses, after a retried answer's header: "Results without “ambush”, 3 results".
- **When the index is catching up** (`ready` false), the box says "Search is catching up after an update. Some results may be missing." above its rows, and while the build waits on the server's disk (`behind`), "Search may be missing recent changes while the server is low on disk."
- **When some list goes without its readers' keys** (`withheld`), a DM outside a preview sees one line under the rows, after **Show all results**: "Search can't hold every item shared with chosen players. They can still open those items, but their search won't find some of them." It says nothing of the DM's own rows, which are whole, so it sits below them, and a screen reader does not read it out with each answer. docs/operations.md names its two causes, what mends each and the query that finds the items (section 3).
- **When `text` fails**, by the timeout, Pages and Mentioned in still show, and the error line takes the place of Sections and Text with **Retry**, Did you mean rows showing beneath it when Pages is empty.

### 5.6 Full results

**Show all results**, `⌘⇧Enter` (Ctrl+Shift+Enter) and Enter on the box's last row open `/c/<id>/search` with the text in navigation state, so a reload keeps it and no address holds it. The page has the field, the filter chips (each type with its mark, Status and Session), each group's count as a link to it at the top, for a DM the box's line on withheld items under the counts (section 5.5), and the four groups with every row of section 5.2, 50 rows at a time with **Show more**, Mentioned in and Text grouped by page with their places nested, "Showing the best of the first 2,000 matches" when capped, and "No results for “x”." with **Did you mean** rows when they exist. A query that matches nothing is retried as in the box: the header names the query answered, and **Show more** asks for the query answered. The chips scroll sideways below 640 px, as ux-pass.md rule 11 asks. The field sets the jump box's `autocorrect`, `autocapitalize`, `spellcheck` and `autocomplete` attributes.

### 5.7 Find in the open document

`⌘F` (Ctrl+F) opens the find bar in whatever document is open: a page's title, its properties' values and its body with the secrets the viewer reads, its notes (milestone 6), a Journal page, a party page, and a session's plan and log from milestone 7. Each document view registers a find target with `useFindTarget()`, giving its text in reading order and a function that shows a part when a match is in it, such as another tab or a folded panel, so collapsed parts are searched too and each later document type gets find through the same component (D-261222-411). It searches only the text the view was sent, so it can never match hidden text.

- **Matching** is the fold of section 5.1 applied to text, as a run of characters, not words, so "ird" finds "bird" as a browser's find does, a run of spaces matching any run of spaces, with an index map from the folded text back to each character. A find text that folds to nothing, such as "??" or "TODO:", is matched as typed, punctuation kept. With **Open beside**, `⌘F` finds in the column that has focus, and the bar names it.
- **Fields and titles.** A title or a property's value in a form control counts toward the matches, and since a highlight cannot reach inside a form control, its field gets an outline while its match is current, and **Go to** selects the match inside it.
- **A session's log.** The server finds matches in the whole log the viewer reads, by the same fold and run of characters, so loaded and unloaded entries count alike, and the view loads up to the current match. `POST /api/campaigns/:id/sessions/:pageId/log/find` takes the text in its body, never an address or a log line, reads the log under its own policy, pages its answer, counts against `search:queries` and joins the twin catalog. An entry a change of audience took away since leaves the next answer (D-261222-443).
- **Drawing.** Matches are painted with the CSS Custom Highlight API (`CSS.highlights`, in Chrome and Edge 105, Safari 17.2 and Firefox 140), which changes no DOM and no selection, so the editor, its undo and the live document see nothing. The current match takes a second highlight with an underline as well as its color, so color never stands alone. The highlights follow live edits, recomputed at the next frame after each change, and the current match stays the same match while it lasts.
- **The bar** shows the field, "3 of 12" or "No matches", previous and next buttons, **Go to** and **Close**. Enter and Shift+Enter, `⌘G` and `⌘⇧G` (Ctrl+G, Ctrl+Shift+G, F3 and Shift+F3) move the current match and scroll it into view. They never move the cursor or the selection. `⌘Enter` (Ctrl+Enter) or **Go to** chooses the match: it closes the bar and, in an editor, puts the selection on the match, and in a document that is only read moves focus to the match's block. Escape closes the bar and puts focus back where it was, with the cursor where it was.
- **Screen readers.** Next and Previous announce, politely, a short excerpt around the match with its heading or field label and then the count, "…met at the docks riot… in The docks, 3 of 12", never the count alone, since a highlight changes nothing a screen reader reads (D-261222-442).
- **The browser's own find.** A second `⌘F` while the bar has focus closes it and lets the browser's find open, so the native find is never lost. Outside a page or document view, `⌘F` stays the browser's.
- **On a phone**, the page header's **Find** button and the page menu's **Find in page** open it, docked above the keyboard, its buttons 44 px. Its field sets the jump box's `autocorrect`, `autocapitalize`, `spellcheck` and `autocomplete` attributes, so a phone never changes a name as it is typed.

### 5.8 Shortcuts and the shortcut sheet

One registry, `client/lib/shortcuts.ts`, lists every key Hoard handles with its words, and the shortcut sheet, opened by `?` when focus is in no text field and by **Keyboard shortcuts** in the account menu and the jump box, draws from it, as RaccoonVTT's sheet does. A unit test fails for a key handler whose key the registry lacks. [Appendix C](#appendix-c-screen-states-and-words) lists the sheet. Each key was read against the browsers' and screen readers' own documentation ([Appendix A](#appendix-a-how-other-tools-search)), and commit 3 tries each in Firefox, Safari and Chrome on a Mac and on Windows and records what it finds there: Ctrl+K is Chrome's and Edge's web search on Windows and Firefox's, `/` is Firefox's quick find outside text fields, and `⌘F`, `⌘G` and their Ctrl forms are every browser's find, each of which a page may take with `preventDefault()`, and the native find stays one more `⌘F` away. JAWS keeps Ctrl+F in browse mode and NVDA and VoiceOver keep their own find keys, which a page cannot take and Hoard does not need. The header's button carries `aria-keyshortcuts="Meta+K Control+K"`.

### 5.9 Mentioned without a link (8b)

The properties panel's **Mentioned without a link**, below **Linked from**, lists the places a page's names stand as plain text in passages the viewer reads, other than the page itself: its title, its Other names and its real name, each as the viewer reads them. A name matches as whole words in order, folded as in section 5.1, a possessive included, never inside a mention, a page link or an outside link, and a one-word name of fewer than 3 letters or one that is a stopword is not looked for (D-261222-423). It lists up to 500 places, grouped by source page in the same order as Mentioned in, each with its snippet and **Link** where the viewer writes the source, and **Link all** above, with "and 40 more places" past 500. Empty, it says "No plain mentions of Mira Vell. Text that names this page without a link shows here."

**Link** sends the place: its source page, document, block, piece, the range of its words in the passage's text and the words. For each source page the server runs one task of the asker's on the campaign's executor, under milestone 5's rules for an edit the server makes: it loads the room if none is, finds the block in the room's document, checks that the range still holds those words as plain text, replaces them with a mention of the page with a new handle, its link row and the label `newLabel()` gives under the asker's scope (D-261206-46, D-261206-49), and relays and stores it at once as an edit with new links. A place whose words changed answers `changed`, and the list reads again. The asker's right on the place's document is read in the task, B for the body, S for a secret and NW for a note, with edit mode on that document, so a reader, a preview and an item in the trash answer `read_only`. A **Link** is growth under milestone 6's one rule for room (D-261222-263): each place is checked when it arrives, against what is stored plus all growth accepted and not stored, in counted bytes, a mention raising its part's reach, and refused to the asker alone before anything is applied or relayed, as `page_too_big` for that document alone. Handles count per document as milestone 6 counts them. A note is a live document and takes the same edit, which names that note alone. A log entry of milestone 7 is a row, so its place carries the entry's ID and the `rev` the list read, and its **Link** is that milestone's entry edit under that `rev`, made in the same task, a changed `rev` answering `changed`. **Link all** sends the listed places the viewer writes, 100 at a time, one task a source page.

One rule holds for everyone, whoever reads the source: a place whose words match a true value and no page-wide name is left out of **Link all** and counted, "3 places use the real name. Link them one at a time.", since a link replaces the typed real name live with the label its readers see. Linked alone, such a place asks first: "Players may have read Mira Vell here. Seeing it change to The Harbormaster can tell them who she is." "Its readers" read the source document's own audience, a secret's, a note's or an entry's, never its page's.

**Undo**, for 10 seconds after, names its own operation and the source document's history: it sends the operation's ID with the new handles and the words each replaced, and the server turns each mention still holding its handle back into those words, as an edit with its own history entry. A rewrite since, such as a hide's relabel or an alias, marks the undo operations it touches as over, since a loaded room can keep its history through a hide, and an Undo of an operation that is over answers `over` for each place and restores nothing, so no Undo can bring back a name a hide took away.

### 5.10 Keeping the index current

- **Stores.** `storePage()` (milestone 5) calls `writePassages()` for each document whose JSON it writes, in the same transaction, after its corrections: it splits the document into blocks, digests each, and sends them to `hoard_search_put_passages()`, which deletes the passages whose digest went, inserts the new ones and moves `block` and `heading` on the ones that stayed, which changes no key, so the move adds no index entry whenever the row's heap page has room for its new version. In the probe about half of such moves were heap-only, and a store of a page of 12 to 25 blocks that changed two and moved the rest took 2.2 ms (Appendix G). A store of a secret writes that secret's passages alone, so a body's readers see nothing move for it, and the index follows every store, within milestone 5's 1 to 5 seconds of an edit (D-261222-408). A new index version's rebuild, the server's own work alone, sends every block whole with `rebuild`, and the definer writes a kept passage's kind, words, marks and keys again in place, keeping its time and its row, since a new fold or new keys must reach unchanged text too. Edits a room has not stored are not searchable. Find in the open document reads the live document.
- **Properties, covers and true values** rewrite the page's cards through `writeCards()`, which calls `hoard_search_put_cards()`, in the write's own transaction. A cover's write, move between audiences and removal write its description's passage in the same transaction as the cover, so an alias's old cover never stays searchable. The hide's rewrite of labels and its alias write are covered in section 5.4.
- **Audiences, reveals, hides, departures, the trash and restore** set the source rows' tags by trigger in their own transaction (section 2), an item's change its own row and a page's change its own row alone, so an entry is never readable a moment longer than its source. The sources that depend on a changed page, its secrets, values, log entries, pins and paths, its notes and the pins on other maps that link it, keep their old tags until the build's batches reach them, as lookup keys alone, since every read tests the page's own row as it stands (section 5.4). The changed sources' entries take the new tags in place in the same transaction up to 1,000 of them and 100,000 reader keys, and none while the disk is under its stop. A transaction's first entry takes its keys whole, so an entry larger than that still gets them. The rest keep their old tags as lookup keys and their sources are queued, and the build retags them in place, so no passage is written again and each keeps its time. A lagging key never returns text, an ID, a count or a cap, since every read tests the source row and the rows it depends on before anything counts, and a new entry and a rewritten one always take its source's tags. As people see it: who loses the right to a page finds nothing of it from that moment on, who keeps it loses nothing, and who newly reads a page finds the page itself at once and its secrets, notes, log entries and pins some seconds later. The same holds for a list: a Player added to one finds its entries once the retag in place or the build has given them their `r`. `behind` says nothing of that wait unless the build waits on its disk, as for every new reader: a count of what is catching up would tell of hidden text. The lag's bound: the build takes a queued page in its next turn after the change's commit, before any queued source, and each of the page's batches sets 2,000 of its sources in about 0.15 s and retags 1,000 of their entries in place, while the rest wait in the build's queue, at about 2,700 entries a second ([Appendix G](#appendix-g-measured-numbers)). So a page with its secrets, notes and a few hundred pins follows within a few seconds, a map at its caps, about 115,000 sources, within about a minute, and a page linked by the most pins the caps allow, about 1.5 million, within about 11 minutes. When the build is already behind by minutes, as after a large leave or a hide of a page many sources mention, a page's batches still go first, but its entries past each batch's first 1,000 wait their turn behind the sources queued before them, so a new reader can wait those minutes too. A Player taken off a list keeps their `r` on its entries as a lagging key until the retag in place or the build reaches them. It answers nobody, since only a current Player holds their own `r`, and after a rejoin as a Player, which waits for the cleanup, the read test drops every entry it finds, so no answer and no count depends on it. A deleted account's `r` leaves with the same cleanup. In place a transaction writes at most 100,000 reader keys, and so does each of the build's steps, one such retag taking 0.25 to 0.35 s ([Appendix G](#appendix-g-measured-numbers)): so a reader on lists of 1,000 secrets of 40 words with 10 readers each, 400,000 keys, leaves the index within a few seconds of the build's turn, and one on every list of a campaign at its allowance within about an hour. A crash leaves the queue's rows for the build's next start. While the server's disk is under its stop the build waits, and the wait has no bound. In every case nobody finds more than the rows say at the moment of the search. What the lag leaves besides is time: until the build has run, a lookup can still fetch entries whose old keys name the viewer and drop them, so a new member, who takes the party's unchanged tag, or a reader who lost a page can time whether text they cannot read holds a word they type, and near the time limit that can be an error. No message tells the change's actor, since a count of what is catching up would tell of hidden text (D-261222-449, D-261223-56).
- **Notes, log entries, pins and paths.** A note's store writes its passages as a page's does, since a note is a live document (milestone 6). A log entry is a row, not a live document, so each add, edit and delete of an entry calls `hoard_search_put_passages()` for its one passage in that write's transaction (milestone 7), and a pin's write and a path's do the same (milestone 7b). A path's passage holds its label, read by the DMs alone on a DM map, as milestone 7b's paths are, and tagged from the map's reach and the path's audience.
- **New pages, Duplicate, a stub from the `@` menu** write their cards and passages in the transaction that makes them. **Delete now**, the purge and every delete of a source remove its entries through the foreign keys. A note whose page is deleted, hidden from its author or trashed keeps its passages, read under its own policy alone, and its row says "On a page you cannot open now", with no page ID, title or type, the same in each case (milestone 6).
- **Changes the schema makes.** A source the schema emptied (section 2) is rebuilt right after the commit by the server, within a few seconds, and meanwhile matches nothing the change removed. A queued source never changes `ready`. A store that keeps a queued source's old passages leaves its queue mark, since those passages may still lag, and only the build clears it.
- **The background build.** At start, each campaign whose `search_builds` version is below `SEARCH_INDEX_VERSION`, or which has none, is rebuilt in the background, on the campaign's executor, as the server's own work, each transaction ending at 1,000 entries or 100,000 reader keys, or one source when it holds more: it reads each source under the policies as a member who reads it, a DM for the DMs' parts and a page with no owner, the owner or author for their own, then writes with no account in scope, as `hoard_purge_campaign()` runs. It reads the disk before each transaction and waits while it is under milestone 3's free-disk stop. So an archived campaign, a Viewer's own page and a page queued after a hide are all rebuilt. Each campaign with a withheld source takes a turn at start too (section 6, item 5). Each turn first works off the campaign's queued pages, oldest first, through `hoard_search_queued()` and `hoard_search_retag_queued()`, 2,000 sources a transaction, a batch giving up on a lock after 100 ms and running again after a pause (section 6), so a page queued by a change, a deletion or a crash before it follows before any queued source. `hoard_search_due()` reads the owed sources through the queue's partial indexes, queued ones first, then those behind the version, then those whose rebuild failed, never a waiting one, each with the member it reads it through. `hoard_search_built()` takes the campaign's lock shared, locks each source's row, retags its entries in place and clears its queue mark in one transaction, unless a change marked it after the build began, and a source whose rebuild fails goes behind the others. The campaign's version is recorded by `hoard_search_finish()` once none of its sources that is not waiting is owed. An upgrade, and a restore of a backup from before this milestone, walk the campaign one source table at a time through `hoard_search_make_sources()`, at most 1,000 rows made a call, each by its key after a cursor of table and ID: a table keyed by page through the campaign's pages in ID order and each page's rows in ID order, and the notes with no page last, by ID. It makes the row of whatever has none, and a write definer makes a missing row itself, so a save never waits for the walk. A source no current member reads, such as an only-me page or note of a member who left, is marked waiting, changes nobody's answer, and wakes when its own tags change or when milestone 6's join, rejoin and pass to the DMs and a role change call `hoard_search_wake()`. The build marks a source waiting only when, under the campaign's lock, no member's tags meet the source's, and the wake takes that lock alone, so a member who returns while the build reads is never left waiting. `ready` is false while the campaign's version is behind, so it speaks only of what a current member could read (D-261222-439). A restore of a backup takes the index with its rows, and its version rebuilds what is older.

### 5.11 Preview as

The search and unlinked routes read under the preview header as every content route does, so **Preview as** Bree searches exactly what Bree's device would, without her only-me pages and notes, and the jump box shows no create row, no actions but **Back to DM view**, and opens pages inside the preview. A preview sends no recent pages, so the empty box lists the pins and the running session Bree reads, and a typed query gets no nearness from the DM's device.

### 5.12 Same answers

[Appendix K](#appendix-k-same-answers) lists, flow by flow, what answers the same whatever rows the asker cannot read. Every group, count, cap, cursor, snippet and order comes from the viewer's own entries and the pages they read, and a page row's display reads its title, Status and cover through `project.ts` as every list does. The routes count against the everyday limit and `search:queries`, whatever they find.

Four things can differ, and the twins' contract and the assurance case name each, so a twin test that differs only there passes and nothing else may differ. The retry's limit adds no fifth, since hidden rows move a retry's clock only through the second and third:
- **`behind`**, which tells everyone on the server alike that the build waits on its disk, and which hidden rows can change only by filling that disk.
- **A lossy lookup's time** (section 2), when one viewer's own matches lie on more pages than `SEARCH_MEMORY` tracks, up to the timeout's error, and, for a retry, up to an answer without its suggestion (section 5.2).
- **A lagging key's time** (section 5.10): for a new member, a reader who lost a page, a Player taken off a list or added to one, and a Player who left and came back, until the build has run after the change. Until then a lookup can fetch entries whose old keys name them and drop them, so they can time whether text they cannot read holds a word they type, up to the timeout's error, and, for a retry, up to an answer without its suggestion (section 5.2).
- **A list past the allowance** (section 5.4): which of their lists' items a named Player finds depends on the campaign's count of reader keys, which lists that do not name them fill. A withheld item is missing for its named Players alone, and the DMs are told.

## 6. Locks and races

1. **Order.** The index's writes come last in each transaction that writes them, after milestone 4's and 5's locks and rows: a store's passages after its page's row, a properties write's cards after its fields, so no new lock order forms. In the index a source's row comes before its entries. Each write definer locks the row of the source it writes before its first entry (`for no key update`), `hoard_search_put_cards()` the rows of its page and true values in ID order, and the retag and the build lock or update the row before they touch its entries. So writers of one source come one after another, the build's among them, and a definer updates the entries that stay and then inserts the ones missing with no other writer's entry between its two steps, since `insert … on conflict do update` runs the insert's trigger too and counted a rewritten entry's reader keys twice. Triggers that retag take the campaign's lock shared, the count of reader keys only tries its lock (item 2), and they take no lock beyond the queue rows of the pages they queue and the source rows and entries they update, each held by the transaction that changed the audience, save item 6's.
2. **The count of reader keys.** A writer tries the campaign's count lock (`pg_try_advisory_xact_lock`) and never waits for it, so the lock joins no order: a writer that misses it writes its change to `search_count_owed` and keeps its entry's keys. Only `hoard_search_regrant()`, the server's own work, waits for it, as the first lock of its own transaction, and at most 100 ms (item 3).
3. **A withheld source's marks.** `withheld` and `reweigh` live on the source's row, and each changes only under that row's lock. The entry trigger sets both when an entry would take the count past the allowance or its keys past 900,000 bytes. While the source is withheld it sets `reweigh` at each new entry, each entry's new words and each gone entry, written once a transaction by the row's `xmin`, and `hoard_search_set_tags()` sets it when the readers change and the new tags still hold a reader key. `hoard_search_set_tags()` clears `withheld` when the new tags hold no reader key, and `hoard_search_regrant()` clears it when the source fits. Only `hoard_search_regrant()` clears `reweigh`, after it has locked the row and read it again, and before it measures the entries. A writer holds the row from its definer's start (item 1), so a change of a withheld source either commits before the giving back locks the row, and is measured, or waits for the giving back's commit and then marks the row, which the next turn weighs. The trigger writes the mark once a transaction, a mark the transaction wrote holding the row to its commit and one another transaction set written again, so every such change holds the row by its own write, whatever path made it, and the giving back never clears the mark and measures the old entries while a change such as a shortening is still open. Each place that sets either mark or queues a source sends the build's notice, as `hoard_search_queue()` does. The giving back takes the count's lock and then the row of each source it walks, and gives up on either after 100 ms (`lock_timeout`). A writer that wants the count's lock while the giving back holds it misses it and adds its change to `search_count_owed`, so it never waits for the giving back, which waits for that writer's commit at most 100 ms, then gives up. A give-up (`55P03`) keeps the campaign's turn due, so it runs again after the pause with no new notice, and it is no failed rebuild, so it never sets `failed`. The giving back sweeps every withheld source in ID order or walks the marked sources alone, at most 1,000 sources a transaction either way, writing or locking no other and no mark up front, as its comment in Appendix F says, and item 5 says when the build calls it. Room that comes back from a list that is not withheld sends the notice while a source stays withheld, as the writer sees once it holds the count's lock, and always from a writer that missed the lock and owes it, since the lock's holder may be withholding a source that writer cannot see yet.
4. **Link and the room.** A **Link** runs on the executor as an edit, so it orders with every other edit of the page, never interleaving with a store, and a place another DM changed between the list's read and the link answers `changed`.
5. **The background build** takes a turn as the server's own work, one transaction of at most 1,000 entries and 100,000 reader keys, or one source when it holds more, at a time, so a writer's store or an audience change waits at most one such transaction. It locks each source's row before it retags or clears it, so a change that queues the source again while the build runs is never lost: the mark stays when it is newer than the build's start. It takes those rows in ID order, and a store takes the rows of the documents it writes in the order it writes them, so the two can meet in opposite orders. Each of the build's transactions therefore gives up on any lock after 100 ms (`lock_timeout`), as a batch does (item 7), and runs again after a pause, so the store goes on and meets no deadlock. A give-up keeps the campaign's turn due, with no new notice, and is no failed rebuild, as item 3 has it for the giving back, whose walk is bounded the same way, at 1,000 sources a transaction. The server sets that limit at the start of each of the build's transactions, and `hoard_search_built()` and `hoard_search_regrant()` set it themselves. It holds the campaign's lock shared, and `hoard_search_wake()` takes it alone, so a wake comes before the build's test of a source's readers or after its transaction, and a waiting mark never outlives a return. A queued source's rebuild takes the same turn. **A turn** works the campaign's queue off, its queued pages first, one such transaction at a time, until nothing is due but a waiting source or a failed one the turn has tried, and then calls `hoard_search_regrant()` once. The giving back gives nothing while a source is queued that is neither waiting nor failed, since the keys such a source lacks would look like room, and it looks once it holds the count's lock and has read the count, so a store that commits during that wait is seen. It sends the build's notice whenever the campaign stays due: it gave a source back, which the next turn writes, a sweep is open, a marked source is left, or a source stays withheld while the room is above the room it recorded. The build takes a turn on each notice, so the turns go round until a call gives nothing back with no sweep open, no mark left and no more room than recorded. They end: a sweep moves forward to an end fixed when it began, a walk clears each mark it takes, the marked sources come before a new sweep, and a sweep that gave nothing back while the room stood still records that room and sends nothing. A failed rebuild that stopped halfway can make room look larger for one giving back, which the function's comment weighs, and the turns still come to rest. At the server's start each campaign with a withheld source takes a turn, so no open sweep or mark waits on a notice the old process lost.
6. **A large narrowing on a low disk.** Under milestone 3's free-disk stop, a statement that changes the tags of more than 1,000 sources takes one advisory lock for the whole server before its first write to the index, in `hoard_search_narrowing_begins()`, which the retag trigger, `hoard_search_set_tags()` and a queued page's batch call before they write, so such narrowings write the index into the disk's reserve one at a time (section 7). The statement's own write to its table comes first, since the trigger runs after it: two campaigns' narrowings can each write their table's rows before one waits. Above the stop it takes none.
7. **A queued page.** Only the build runs a page's batches, one at a time for a campaign. A batch takes item 6's lock when it narrows past 1,000 sources on a low disk, reads the queue's row without a lock, sets its sources, and writes the row last, only if its count of changes is the one it read, so a change of the page, which writes that row in its own statement and sets the cursor back to its start, is never undone by a batch and waits on one at most for its commit. A batch also gives up on any lock after 100 ms (`lock_timeout`) and the build runs it again after a pause, so a change that locks a row the batch holds meets no deadlock and waits on it at most that long. A change's first batch, the first of a page's sources or of the pins that linked a deleted page, takes the campaign's lock alone under the same limit. Every page mutation but Delete now holds that lock shared from its start to its commit (milestone 3's section 6), so a note or log entry written beside the page's change has committed before the batch reads the page's sources, and the batch gives it the page's new tags.
8. **A search.** Each search request runs in one read-only transaction at repeatable read, so its statements share one snapshot and its result groups never disagree about a write that committed between them. A retry is a request of its own, so it can see a later write than the request before it, as a later keystroke can.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| A query | 200 code points, 10 words | words past the tenth are left out, and the box says "Only the first 10 words are searched." |
| Searches | `search:queries`, 600 requests a minute per session, a query's pair counting two and its retry one, in memory as `page:writes` is | `429 rate_limited` |
| Jump box | 5 Pages rows, 3 Sections, 4 Mentioned in pages with at most 2 of M1, 3 Text pages | **Show all results** |
| Full results | 50 rows a request per group, 3 passages a page | **Show more**, "5 more in this page" |
| Candidates | 400 pages of cards, 2,000 passages a group, 20,000 of the viewer's entries read before the filters | `capped`, "Showing the best of the first 2,000 matches" |
| Pages a query names | 20 as passages' own pages and 20 as mentions' targets, chosen for the whole query | the rest match by their words alone |
| Searches at once | 4 requests at once on the server, a query's pair taking two, and a queue of 32 that keeps a session's newest | "Search is busy", and the box tries again itself |
| The retry | one `names` request once a query's two parts answered empty, at most 3 corrections a word and 4 drops, each test asking only whether a row exists, its tries within 300 ms | the winning query's answer, or "No results for “x”.": the one clock that shapes an answer, and only the retry's (section 5.2) |
| A search's statement | about 1 s, set with `set local` | an error, never a shorter answer |
| A passage | 1,000 code points, a folded word 64 | a longer block is cut into pieces, a longer word cut |
| Mentioned without a link | 500 places | "and 40 more places" |
| Link | 100 places a request, a page's 500 handles | `400 bad_request`, milestone 3's `invalid_body` for that page |
| Recent pages | 20 IDs a campaign and account on a device, 8 shown | the oldest goes |
| A retag | 1,000 entries and 100,000 reader keys retagged in place a transaction, a first entry whole, and none while the disk is under milestone 3's free-disk stop | the rest keep their old tags as lookup keys, and their sources are queued for the build |
| The build | 1,000 entries and 100,000 reader keys a transaction, or one source when it holds more, and none while the disk is under milestone 3's free-disk stop | its next turn, or room on the disk |
| A large narrowing on a low disk | one at a time on the server, for a statement past 1,000 sources under the free-disk stop | the next waits for the lock |
| A page's change | its own source row in the statement, its other sources in the build's batches of 2,000 a transaction | the page queued until its last batch |
| A search's temporary files | 64 MB a read definer's statement (`temp_file_limit`), which the schema needs to store | an error, never a shorter answer |
| Reader keys | `SEARCH_READER_KEYS`, 1,000,000,000 a campaign, the keys past an entry's first reader times its words, and 900,000 bytes of keys an entry | the entry's source goes without them, and the DMs are told |

**Searches at once.** The server runs at most 4 search requests at once, and a query's `names` and `text` requests take a place each (section 5.5). Past that a queue of 32 waits, which keeps only a session's newest, takes turns between accounts and serves `names` before `text`, so a name appears while another account's text search runs. The route reads passages back 200 at a time and keeps only the rows it will show, so a search holds at most its 20,000 IDs with their masks and one statement's rows in the app, estimated at 4 MiB, 16 MiB for four, a row for milestone 5's memory table inside the app container's 1,024 MiB. Before the bound of 20,000 a definer carries only each entry's ID and what it sorts by, and it reads words and masks for the entries it keeps after the bound. In Postgres each sort and bitmap of a plan may take `SEARCH_MEMORY` and each hash twice that (`hash_mem_multiplier`), and past that a sort or hash spills to temporary files on the database's disk, which the disk's reserve counts (below). So a search's memory is at most the setting times its heaviest plan's nodes, a hash counting twice, with the definer's own arrays of keys beside them. The heaviest plans hold three sorts, one hash and one bitmap (Appendix G), so at the default of 6 MiB a search takes at most 36 MiB, four take 144 MiB, and with Postgres's 128 MiB of shared buffers that is 272 MiB of the database container's 512 MiB. The rest, as Appendix G measured it: each of the app pool's 10 connections holds about 11 MiB of its own once it has run the definers, 110 MiB, and each of milestone 5's other 12, the owner's pool of 10 and the short owner and migration clients, about 3 MiB after the build's definers, 36 MiB. The definers' arrays of keys hold each word's keys under at most five tags, a text query of ten words of four forms each 21 KB, which the sum counts as 1 MiB a search, Postgres's own processes 5 MiB, and the build's statements at most 16 MiB at the default `work_mem` of 4 MiB. Autovacuum takes `maintenance_work_mem` by default, 64 MiB a worker, so its three workers alone could take 192 MiB, and the database starts with `autovacuum_work_mem` at 8 MiB, 24 MiB for the three ([Appendix J](#appendix-j-hooks-for-later-milestones)). Postgres 17 keeps a vacuum's dead rows compactly, so 8 MiB holds over a million of them, and a larger vacuum takes more passes over its indexes. With every part at its bound that is about 467 MiB of the 512. At 8 MiB the same sum is about 515 MiB, past the limit, and the heaviest plans took the same time at 6, 8 and 16 MiB, so the default is 6 MiB (D-261222-450). [Appendix G](#appendix-g-measured-numbers) counts the four heaviest plans' nodes and what each took, and docs/operations.md gives the sum for each setting. A canceled request cancels its query and frees its place. The test of 8 people typing at once checks that every `names` answer comes within 300 ms of its keystroke, and every retry's tries within their 300 ms, but for queries whose importance tie is large, one or two letters, a type word alone, `captain` or `alive`, and a common word in Text, which run beside them on one CPU with a looser target that follows the tie's size: 300 ms up to 400 pages, and 0.45 ms more for each page past that, so 1 s for a tie of 2,000 ([Appendix G](#appendix-g-measured-numbers)). These targets are the server's: Appendix G's times come from a laptop under other work, and the test with 8 people typing settles each target at the build. On "Search is busy" the box keeps its last answer and tries again itself (D-261222-425).

**The index's disk.** The index holds plain text, its folded words and its keys, never a document's JSON, and its bytes are outside the page budgets. [Appendix G](#appendix-g-measured-numbers) measured the passages' table, its GIN and B-tree indexes included, at 5.7 times the text it holds when freshly written and 7.4 times after 20 retags of a tenth of it and the hide's probes, since vacuum lets later rows reuse the space retags leave but gives none back. These are measurements over one generated campaign, not bounds. The index follows a campaign's JSON, which holds at least its plain text, never its documents' states, so at the ratio after churn it is about 7.4 times that JSON. That is about 3.3 GiB at milestone 6's defaults, whose budgets hold 456 MiB of page text, and reader keys add up to about 8 GB more after churn at the default allowance (section 5.4). Milestone 6's Appendix K estimates a campaign filled on purpose at about 223 GiB of counted bytes, most of them states: its JSON is about 6 to 9 GiB before aliases, so its index is about 45 to 70 GiB, and the 9.2 million empty notes of its DMs' text add a source row and one short passage each, about 10 GiB at about 1 KB for the two rows and their index entries, where Appendix G's passages of 320 bytes of text averaged 1.8 KB. This is an estimate from that appendix's rows, not a bound. docs/operations.md gives these numbers.

**A full disk.** Milestone 3's free-disk stop refuses a write that would grow page text while the database's disk has less than 2 GiB free. A retag grows no page text, so a narrowing is never refused, and it writes into the room the stop keeps back. These rules keep what can be written there smaller than that room:
- **Bounded narrowings.** A leave, a removal and a change of role retag at most 2,000 source rows a transaction, by their batches (section 2), and a member's own pins at a change of role, at most 6,000 a seat by milestone 7b's ceiling, in its statement. A page's change reaches every source that depends on it, each with its own cap at the defaults: its own row, its secrets, 100 a page (milestone 4), its true values, one a property, its log entries, 1,000 live a session (milestone 7), its notes, 100 a page for each author over the 100 seats that 50 members and their held seats allow, so 10,000 (milestone 6), and on a map its pins, 104,900 at every cap with every seat held, and its paths, 50 (milestone 7b). The pins on other maps that link it have no cap of their own: 500 DM pins a map over up to 5,000 DM pages, which the DMs' 224 MiB at 256 bytes a pin bound at about 917,000, and an own pin a map for each page its owner links, at most 6,000 a seat, so about 1.5 million in all. At about 7 KB of log and table a source, the rate of the leave Appendix G measured, a map at its caps is about 115,000 sources and 0.8 GB, which the stop's 2 GiB would hold twice with only about 0.3 GB left beside the temporary files, and the pins that link one page reach about 11 GB, which no reserve holds. So a page's change sets its own row's tags alone and queues the page in `search_queued_pages`, and its other sources follow after its commit in the build's batches of 2,000, each its own transaction (section 5.10). Every read tests the page's own row meanwhile (section 5.4), so who lost the page loses its entries at once and a new reader waits for the batches (D-261223-56). The largest narrowing one transaction holds is then about 10,000 source rows: Delete now of a page with 10,000 notes, which retags those notes in its own transaction, since each keeps its passages without the page, about 70 MB at that rate. Next comes a leave's, about 8,000 source rows and 56 MB, which counted the lists too: a cleanup's batch of 2,000 with its own 2,000 list rows, which it writes before the narrowing lock, and a seat's 6,000 own pins. A batch that waits on the lock has written its list rows alone. Main's cap of 50,000 secrets is its own topic, which this note does not define.
- **Source rows only.** Under the stop a narrowing retags no entry in place. It writes the later milestones' own rows, one source row for each source it reaches with its new tags, their keys in `search_sources_tags` and its queue mark, and nothing else, since every read already follows the source rows (D-261222-449). A statement that narrows more than 1,000 sources takes the server's narrowing lock before its first write to the index, so such narrowings run one at a time (section 6). Its own write to its table, such as a cleanup batch's 2,000 list rows, comes before the lock, so several campaigns' batches can each have written that much while they wait, and the bound below counts it. Above the stop a transaction retags at most 1,000 entries and 100,000 reader keys in place, whose new row versions and log are bounded by 1,000 passages of at most 1,000 code points and those keys.
- **A fixed reserve.** The reserve is one number, at least twice what the largest narrowing one transaction holds writes, log included, and the stop's 2 GiB holds it with room to spare. A member's leave from every source of a campaign at 50,000 secrets and 5,000 reader lists in one transaction wrote 336 MB of log and grew the tables by at most 140 MB, far more than the 10,000 source rows above, so the reserve keeps that measure, about 950 MB, and about 1.2 GB with the temporary files below ([Appendix G](#appendix-g-measured-numbers)). It counts a hide's alias write, strip and queue, which are smaller, and search's temporary files, 64 MB a search and 256 MB for the server's four at once. The passage definer keeps the top 20,001 of its matches in a bounded sort and reads label words only for the passages it keeps, so no search measured wrote a temporary file, among them a common word of 11,528 rows, a word in 20,000 passages of 988 code points kept whole and a word in 171,492 labels over 42,873 passages, where round 5's form wrote 20 to 30 MB for the common words and 8.8 MB for the labels ([Appendix G](#appendix-g-measured-numbers)). What still grows with the matches is one ID for each passage met only by the label of a page the viewer cannot open, which at about 90 bytes an ID spills only past the search's 12 MiB of hash memory, about 140,000 such passages, so what it writes has no bound but the 1 s timeout and the campaign's passages. `temp_file_limit` at 64 MB is the second wall behind that. Only a superuser, or a login granted `set on parameter temp_file_limit`, may store that setting, and the schema clears every setting stored on the app's role, so the schema's last step stores it on each read definer, and a run by a login that may not set it fails with one message that names the grant, `grant set on parameter temp_file_limit to <login>`, run once as a superuser. docs/operations.md gives that line among milestone 8's steps. The read back sorts at most 200 IDs and never spills. A reserve that followed the largest campaign was rejected, since one DM's many small secrets would then stop every other campaign's writes. The reserve counts on checkpoints alone keeping the log, near Postgres's default `max_wal_size` of 1 GB, with no archive and no replication slot, which docs/operations.md states. Milestone 10's backups, should they archive the log, weigh this reserve again (D-261222-409, D-261222-448).
- **The build waits.** The build and every rebuild stop at the free-disk stop: before each transaction the build reads the disk, and under the stop it waits, while the answer's `behind` tells everyone alike that search may be missing recent changes. Who lost access lost the entries at once, so the wait only delays a new reader.

The claim has a bound: the stop holds the largest narrowing twice. It does not hold several campaigns' largest narrowings at once, and the operator learns of a low disk from the `disk low` log line, the first reading under the stop and then one an hour while it lasts (Appendix E). The Disk test runs the largest narrowing and a queued map's batches at the stop on a small volume (D-261222-409, D-261222-448).

## 8. Screens

[Appendix C](#appendix-c-screen-states-and-words) gives every state and its words. The jump box, the full results, the find bar, the shortcut sheet and **Mentioned without a link** use the theme's surfaces, B's look and C's layout, 44 px targets and 16 px fields on phones, and RaccoonVTT's accessibility rules: 4.5:1 text contrast, the highlight and the current match each passing 3:1 against the page and drawn with an underline as well as a color, focus rings, reduced motion respected (no slide when the box opens). The browser tests check every state at 320, 360, 390 and 768 px and 1,280 px, as ux-pass.md rule 11 asks, each at 100% and 130%, the phone widths at 85% too, with the easy-read font on and off, as milestone 6's tests do. Every state lays out 246 px wide and 300 px tall, the box's and the find bar's fields keep 16 px at 85%, and the caret, **Go to** and a result's marks are checked at 85% and 130% in Chromium and WebKit.

## 9. Logs

No line holds a search's text, a snippet, a name or a page's words. The request log holds the route's pattern alone, and a search's database error is logged by its SQLSTATE with its message left out, since Postgres puts a query's words in some messages. The build logs `search index built` with the campaign ID, its pages, passages and milliseconds, and **Link** logs `mentions linked` with the page IDs and the count ([Appendix E](#appendix-e-log-lines)). The canary test grows to search text and snippets.

## 10. Where the code comes from

Hoard writes its own code, taking ideas from RaccoonVTT at `8f2aff5f790f`, copying no file: the room search's tiers and typo floors (`client/features/search/match.ts`), its key rules for `⌘K` and Ctrl+K in fields, its recent list of IDs per room and member, its golden queries (`golden.test.ts`) and its shortcut registry and sheet (`client/state/shortcuts.ts`, `client/features/device/ShortcutSheet.tsx`). Postgres's full text search, its GIN index and its `english_stem` dictionary are built into Postgres 17, so the milestone adds no dependency and no extension. `pg_trgm` is not used: its index keeps trigrams of every audience together, so typos come from trigram keys under the same tags (D-261222-401).

New files: `shared/search/` (`fold.ts`, `grade.ts`, `query.ts`, `limits.ts`), `server/search/` (`index.ts` with `writeCards()` and `writePassages()`, `search.ts`, `snippets.ts`, `unlinked.ts`, `build.ts`), `server/http/search.ts`, `client/components/JumpBox.tsx`, `client/pages/SearchResults.tsx`, `client/components/FindBar.tsx`, `client/lib/find.ts`, `client/lib/recent.ts`, `client/lib/shortcuts.ts`, `client/components/ShortcutSheet.tsx` and `client/components/Unlinked.tsx`.

## 11. Hooks for later milestones

[Appendix J](#appendix-j-hooks-for-later-milestones) says where milestones 6, 7, 7b and 9, tags, **Find and replace**, links to a heading, version history and the desktop app hook into this milestone.

## 12. Tests

Milestones 3 to 5's suites and file names. The golden suite and the plan test run in CI's integration job beside the leak tests.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 7b's, the format stays 1, the tables' grants and policies and no others, no index of the entries' tables leading with `campaign_id`, `fastupdate` off, the app's role with `select` alone on the columns it reads back, on `search_sources` only `id`, and nothing on `search_count_owed`, `search_labels` or `search_queued_pages`, on `search_builds` only its version and time, each read definer's `temp_file_limit` stored by a login that may, and a run by one that may not failing with one message that names the grant, `SEARCH_READER_KEYS` stored from 0 to 10,000,000,000 and a value outside it stopping the run, every definer's `execute` revoked from public and granted to the app's role only where Appendix F grants it, every definer trigger checking `tg_relid`, `execute` only in the closed list of trigger functions `hoard_search_retag()`, `hoard_search_source_retagged()` and `hoard_search_member_changed()` and each time with constant text, no definer naming `pg_temp` but in its `search_path` or making a temporary table, the closed lists of parts in the check and the policy equal to the catalog's list, every `source_` column of `page_links` named in the card query of `hoard_search_put_cards()`, a source row for each source after an upgrade and a restore, the walk making at most its n rows a call and reaching the notes with no page, a secret's, true value's and log entry's source row keyed by its page and ID, so one item ID in two campaigns keeps a row in each and a change retags only its own, and the catalog test passing | integration |
| Writes | Each definer as every writer of every kind of source, and refused as one without the right, as a preview and for a word that is not folded (`42501`, `22023`). The app's role refused every insert, update and delete on every index table. A mention's target found from the source's link rows and never from the app | integration |
| Typo candidates | A property test over random names and random allowed edits at each floor, start-of-word queries included: the name is always among `hoard_search_typo_ids()`'s candidates, and a 4-letter typo where over 400 names share its first two letters still finds its name | property, integration |
| Folding | `fold()` and its words over Appendix A of m3-pages.md's names, apostrophes, possessives, hyphens, joined keys, CJK and a word past 64 characters, and a property test that the fold of a fold is itself and that index and query agree | unit, property |
| Grading | Each grade of section 5.1 at its floor and one below: a typo at 4, 5, 6 and 7 letters and against a name's start, a 4-letter typo against whole name words of 3 to 5 letters only, inside a word at 2 and 3, a passage word's start at 2 and 3 letters, a stem both ways and each irregular pair, the word as typed before its other forms, a stopword optional in names, required in a query of stopwords alone from its first letter and asking nothing of text, one small word's Mentioned in, a type word or field value matched by its start only while no P1 to P5 row matched, the 20 pages' reserve for each word, a mention-only row and its drop, a one-word query of 1 and 2 letters and a mention, a leading article graded with and without it and required in a query of small words alone, a mention's target that a filter leaves out, punctuation alone, quotes, a type word with a colon against an exact title and a chip, and each tie-break of Pages, Did you mean, a retry's corrections, Sections, Mentioned in and Text | unit |
| Tags are exact | Random campaigns, roles, audiences, secrets, true values, notes, log entries, pins, chosen readers, departures, trash and restore, with random writes: for every viewer and every preview, the entries whose source rows their tags reach equal the entries the sources' policies return, after every change and with the retag's bound set to 0, 1 and 1,000, less what search leaves out on purpose, each such exclusion named (a page or map in the trash takes its entries out, a pin that links a page in the trash stays out for that page's owner too, and for the DMs on a DM page, a note in its own trash goes, and a note on a page in the trash stays for its author alone), and with every cleanup of D-261223-44 cut off at every batch, a Player made a Viewer and a member gone reading nothing their old name reaches, over owned pages with DMs' parts in every audience, demoted owners, trashed and deleted parents, and a page moving into Only me and out of it. Every owner's role, DM, Player and Viewer, against every page audience and every part's and note's audience, before and after each role turns, for the owner, the other members and a DM's preview of each Player. Every pin owner's role against every map audience, pin audience and target, with a reader cleanup held open after a leave and with previews of the pin's owner. The one query of `hoard_search_set_tags()` and `hoard_search_source_tags()` alone giving every source the same tags. A page's change setting its own row alone and queuing it, every viewer who lost the page finding none of its parts, notes and pins at once and a new reader finding them after the batches, a note's author, an own pin's owner and a DM pin's DMs keeping theirs, an own pin gone at once for everyone when its owner no longer reads its map, a second change starting the walk again, a batch giving up after 100 ms on a lock a change holds, the last batch deleting the queue's row, and a deleted page's lost pins found by fewer at once and retagged by the batches. For 14 viewers and previews and every entry of a campaign of maps owned in every role, through changes of half its maps' audiences and readers, turns of role and a trash, before the batches and after them: every entry kept exactly when its policy and its exact tags give it. A lagging entry's old tags never reach who lost access, in every definer and under the policies, and a new reader finds it once the build has run. Each named Player has one `r` on a source, in any order of its list and on both paths, and over seeded campaigns with lists of up to six readers search keeps exactly what the policies of pages and secrets give, for every member and preview, while reader keys written with a reader left out of each list, or with one Player too many on each, fail it. One statement that changes many sources of several pages at once sets each source's tags as its own rule gives them, a passage whose words are written again takes its source's tags, a member's join, change of role and leave set their own pins' tags, and a widening from Only me deletes the labels of its own source alone | property, integration |
| The search never leaks | Random campaigns and queries over a small vocabulary with canary words in hidden pages, secrets, true names, true values, only-me pages and notes and another campaign: every row, snippet, highlight, count, cap and `exact` of every answer equals the model's for that viewer, and no canary appears | property, integration |
| Twins | The search and unlinked routes join the twin catalog: two databases apart only in rows a viewer cannot read answer each golden query and each canary query with the same status, body and headers but `Date`, and the same spend against every limit. Section 5.12's four exceptions each have a twin of their own that differs there alone. The suite lifts the retry's limit by a test option, so load never ends a twin's retry (section 5.2) | property, integration |
| Isolation | For each viewer and each statement of a search, the definers' statements run as the owner with the viewer's scope and the read back as the app's role, `EXPLAIN (ANALYZE, BUFFERS)` on twins apart by 10,000 hidden passages holding the query's words, and on two Players with the same lists of their own in campaigns whose other lists number none and then 20,000, for rare and common words, before and after `analyze`, after heavy churn and at the storage bound: the only path to the index is a bitmap scan of the GIN index, the source rows are read by ID alone, and the pages and own pins the read test asks about through the viewer's own page and pin sources, every node reads the same rows and buffers in both, no row is removed by a filter or a recheck, and the read back under the policies drops no row. Exact plans are required only inside the stated memory: while the viewer's own matches fit `SEARCH_MEMORY`'s default, no bitmap is lossy. Past it the lossy lookup is tested for equal answers, and the golden walk at a `work_mem` of 64 kB, where its lookups go lossy, answers every query the same. The twins also differ by 10,000 hidden sources and a retag of them with no vacuum after it, and by 10,000 own pins of another Player on a map the viewer reads, which the viewer does not. A Session filter joins each, as names, a typo and text, and its twins also differ by a session that links more than 400 pages the viewer cannot read before one they read, which the viewer's list still holds. A query of the index tables by their words under the policies fails a source test | integration |
| Golden queries | [Appendix H](#appendix-h-the-golden-queries)'s fixture campaign and its queries, as a DM, a Player, a chosen Player and a Viewer: each query's first rows and groups equal the expected, and a change that moves one fails the suite, with the retry's limit lifted. One unit test ends the retry at each point with an injected clock, one of them with a try in hand that leaves a Did you mean row, which answers "No results". A new query joins it for every ranking bug found | integration |
| Keeping current | A store of the body and of a secret writing only their passages, a store moving blocks writing no entry for an unchanged block, a properties write, an alias, Other names, a true value and a cover description rewriting only the card whose words changed, a true value coming and going moving no public words, a DM's true Status on a Player's Character page, a write path that skips `writeCards()` refused at commit, a cover's passage moving and going with the cover with a hide canary, Duplicate and stubs indexed, each audience path retagging (share, hide, reveal, chosen readers, a removal, a demotion, a leave, trash and restore). Each change the schema makes refusing nothing and queuing its source: a member's removal and demotion, Delete now, the purge and an account's deletion, each with a true value, a secret, a log entry, a pin, a note and a cover on the page | integration |
| The build | A campaign with no version built in the background with `ready` false meanwhile, a DM's store during the build, an archived campaign, a Viewer's own page and a page queued after a hide built, an only-me page and a note of a departed member waiting without holding `ready` back and built at their return, a queued source rebuilt within its bound, a source queued again during the build built again, a failed rebuild going behind the others, waiting sources ordered before more than one batch of buildable ones, the build retagging lagging entries in place with their times kept, a new version's rebuild writing a kept passage's keys again with its time and row kept, an upgrade's walk making every missing source row and a save before the walk making its own, a member's return while the build reads never left waiting, an entry of a list of 500 readers keyed on a write and on an upgrade's build, a page's first batch waiting for a note written under the campaign's shared lock while the page widened and the note then taking the page's new tags, a queued page a crash left worked off before the queued sources, a store that holds a secret's row and wants its page's while the build holds the page's and wants the secret's, with the build giving up at 100 ms and the store going on, two writers of one missing card, a properties save and the build's write, coming one after the other with no duplicate key, and a restore rebuilding an older version | integration |
| Disk | On a small volume filled to the free-disk stop: the largest narrowing, a removal of a member from every source of a campaign at the secrets cap with 5,000 reader lists, goes through writing only the later milestones' rows and source rows, within the reserve, while a second campaign's large narrowing waits for the server's lock before it writes any search row, a map at its caps and linked by 1.5 million pins changes audience, setting its own row alone, and the build's batches set the rest, each taking the server's lock in turn, within the same reserve, the removed member's search right after it finds nothing the narrowing hid while every other viewer's answers stay the same, `behind` is true for everyone, and the build waits until room returns and then retags every queued source in place, each passage keeping its `written_at` | integration |
| Routes | Every payload bound and one past it, a refused word refusing the whole query, text in no URL, `search:queries` at 600, 4 requests at once with a queue of 32 taking turns between accounts and serving `names` first, a canceled request freeing its place, the `names` and `text` requests answering apart with each's own error, the timeout an error, preview through and its writes refused, and the recent list's unreadable and missing IDs answering alike. A load test with both containers' limits on, the app's 1,024 MiB and the database's 512 MiB and one CPU, with 8 people typing, ranking and snippets included, every `names` answer within 300 ms and every retry's tries within theirs, four common words that match nothing together among the queries, and beside them the queries whose importance tie is large, one or two letters, a type word alone, `captain`, `alive` and a common word in Text, each within a target that follows its tie's size (section 7) | integration |
| Reader keys | The count equal to a recount from the entries after every write, a writer that finds the count's lock taken keeping its entry's keys and its change added in by the next holder, an entry past the allowance going without reader keys and its source withheld, its named Players not finding it while the DMs do, the DMs alone told, never a Player or a preview, the giving back oldest first passing over a source larger than the room and walking only the marked sources until the room grows, 2,000 withheld and one marked walking the one alone, a store and a widening stopping at 100,000 reader keys a transaction with the build writing the rest, a first entry larger than that keyed whole, a reader taken off a list keeping their key on the entries until the build while their search drops every one, a deleted account's key leaving the index with its cleanup, the same card, label and store written twice, an unchanged store at the allowance and a rebuild each leaving the count equal to the recount, an entry whose keys would pass 900,000 bytes withholding its source with `d` kept and no write failing, and never given back at that size, a withheld source whose words shrank given back with no room gained, a list of 500 cut to 499 with the build stopped staying withheld with the flag on, then cut to 3 and given back by the next turn, and one left with no reader key no longer withheld, at an allowance of 100, list A taking 50, B needing 80 withheld, D taking 40, E needing 20 withheld, and E back once D goes back to the DMs, a shortening and a deletion of a withheld document each open while the giving back walks, in both orders, ending marked or given back, the giving back giving up at 100 ms on a writer's row, and a store past 100,000 reader keys and a withheld document cut to one passage each sending the build's notice, the allowance running out inside a retag leaving the source without reader keys whole, a withheld list cut to one reader given back while the count stands above a lowered allowance, the mark written once a transaction and the four races of a shortening and a deletion run again with it, room that comes back from a list that is not withheld sending the notice while a source stays withheld, the first giving back among them, a writer that frees keys while it holds the count's lock sending the notice, a writer that owes freed keys while a store holding the lock withholds the first source sending it after the giving back came to rest, a grown room sweeping more than 1,000 withheld sources 1,000 a transaction from where the last stopped, with a writer of a source at once, no transaction locking or writing more than 1,000 sources, a source passed over weighed again once the room grows past what it was weighed with, and the walk ending, the giving back giving nothing while a source is queued that is neither waiting nor failed, one a store queued while the giving back waited for the count's lock among them, five sources of several transactions each with room for three settling with three given back, 1,001 withheld sources whose room grows between a sweep's two calls giving the first one back, keys counted below the estimate giving the next source back, the marked sources weighed before a new sweep, a source that always fails halfway coming to rest, a restart taking a turn for each campaign with a withheld source, and the flag off with no ID read back while the only withheld source is a secret of a page its Player made Only me, its batches not run | integration |
| Labels | A mention's label found by a viewer who cannot open its target and never by one who can, the same for a deleted, trashed and hidden target, never in M4 or `exact`, stripped by a hide in its own transaction before the rewrite stores new labels and written again by the rebuild for kept passages too, a gone target's label kept under a null target, a kept passage's rows written only when they differ, and rewritten before a widening's retag. Canaries: a DM's page, a Player's shared page, a note on a page the DM cannot read, and an Only me page shared later | integration |
| Mentioned without a link (8b) | The places of every name the viewer reads and none of a name they do not, possessives, words inside links skipped, short names skipped, **Link** on a body, a secret, a note, a log entry under its `rev` and a loaded room relayed and stored at once, `changed` after another edit and a stale `rev`, `read_only` for a reader, a preview and the trash, **Link all** across pages each in its own task leaving out every real-name place for every asker, one such place refused unconfirmed and linked confirmed, the source's own audience read for its readers, **Undo** of its own operation, and `over` after a hide's relabel in a loaded room restoring no name | integration |
| The jump box | `⌘K`, Ctrl+K, `/` outside fields and not inside them, a Mac's Ctrl+K in a field staying the field's, the header's button, recent pages, and pins, favorites and the running session on a new device, the create row's rule and never the default, arrows across groups, Enter on the default row, an Enter that waits for its own query's answer and is canceled by closing or new text, `⌘⇧Enter`, Escape and Back returning focus, the field's autocorrect, capitals and spellcheck off, a slow answer replaced by a later one, Did you mean only with no sure row and under a failed `text` with **Retry**, the retry sent alone after both parts answered empty with no Did you mean row, keeping every filter and every quoted word, its corrections by fewer typos and its drops in their order, its Did you mean test after the tries, its header first, above the Did you mean group when that is all it found, with no "No results" line, the waiting bar staying until it answers and "No results" only after it answered empty or failed, a failed retry showing no error line, `exact` false on a retried answer so the create row shows, and the typed query's rows winning, Enter waiting for `names` alone when it has a Pages row, for `text` too when it has none and for the retry when both were empty, a late group never moving the selection, a preview sending no recent pages, and the combobox's roles | unit, browser |
| Find | The fold's index map, punctuation alone matched as typed, matches in parts not shown revealed, a match in a title and in a field counted, outlined and selected by Go to, live edits keeping the current match, Enter and `⌘G` never moving the selection, Go to setting it and moving focus in a document that is only read, Escape restoring focus and the cursor, a second `⌘F` reaching the browser, no hidden text ever matched, since none is sent, and in the accessibility tree each move announcing its excerpt, heading or label and count. A session's log found on the server across unloaded entries, paged, under its policy and in the twin catalog, an entry hidden since leaving the answer | unit, browser, integration |
| Going to a match | A row landing on its block after live edits moved it, on the nearest of two blocks with the same words and saying so, on the heading above when the words went, and at the top with its notice when the heading went too, a mention found by its handle, the marks cleared by Escape and by the first edit, the navigation state ignored for another account and cleared at sign-out, and an `open` page or session the viewer cannot read answering as absent, with twins for a hidden, missing and foreign `open` and a hidden running session | browser, integration |
| Shortcut sheet | Every handled key in the registry, and the sheet drawn from it | unit |
| Logs | Canary queries, names and snippets never in a log line | integration |
| Flows end to end | A DM types "iron" and opens Ironworkers from the box, then a mention of it lands on its block. A Player who reads the alias finds the page by the alias and not by the real name. A DM finds text in a page while editing it, and the cursor stays until Go to. A DM links a plain mention from the panel and a Player sees the link | browser |
| Narrow screens | Every state of Appendix C at the four widths and 1,280 px | browser |

**The search quality seat.** The design review and every search commit's review take one reviewer scoped to ranking, matching and usability: it reads the golden queries and their changes, tries the box and the full results on the fixture, and checks the words and the keys, beside the security seat (D-261222-421).

## 13. Build plan

One commit per creation point, each with its tests, FEATURES.md, docs/operations.md and the assurance case's claims it makes true, from "must" to "does", with links. The milestone is two stacks, each its own reviewed pull request, as milestone 5 was: 8a of six commits and 8b of two, past one stack's nine (D-261222-416).

**Milestone 8a:**

1. `feat(search): keep an index of every page under its audiences`, with all of Appendix F, section 1's tables, the write definers, the tags, reader keys and their count, the triggers, the policies, `fold()`, `writeCards()`, `writePassages()` in `storePage()`, every write path's cards, the freshness check and the queue, the background build and `ready`, docs/operations.md's grant on `temp_file_limit`, without which the schema stops from this commit on, and `SEARCH_READER_KEYS`, which `schemaKey()` counts and `schemaRunText()` sends, the change of milestone 2's catalog test to a closed list of trigger functions that may run `execute` with constant text, its rule that no definer of the schema, search's or any other, names `pg_temp` but in its `search_path` or makes a temporary table, so no planted trigger on a temporary table runs as the owner (TEMP-TABLES-OFF, M8D-OPUS-51) while `temporary` stays granted, since three test files make temporary tables as the app's role, the calls of `hoard_search_wake()` in milestone 6's join, pass to the DMs and change of role and of `hoard_search_strip_labels()` in its alias step, and the Schema, Writes, Folding, Tags are exact, Reader keys, Keeping current, The build and Disk rows.
2. `feat(search): rank and group search results per viewer`, with the route, the reads through the search definers that commit 1 made and the read back under the policies, the query, the grades, the four groups and their tiers, candidates and caps, snippets, the twins, isolation and leak tests, the whole golden fixture and its rows without a filter, taken with their write order and answers from [m8-search-golden.py](m8-search-golden.py) and [m8-search-golden.txt](m8-search-golden.txt), and the Grading, Typo candidates, Labels, The search never leaks, Twins, Isolation, Golden queries, Routes and Logs rows, with the Reader keys row's reads.
3. `feat(search): jump to any page from a box that ⌘K opens`, with the box, recent pages, actions, the create row, the header's button, the shortcut registry and sheet, and The jump box, Going to a match and Shortcut sheet rows.
4. `feat(search): list every result with filters`, with the full results, filters, **Show more**, and the golden rows with a filter.
5. `feat(editor): find in the open document without moving the cursor`, with the find bar, find targets for pages, and the Find row.
6. `feat(search): search notes, the Journal, log entries, pins and paths`, with the write paths of milestones 6, 7 and 7b's parts, their rows on the screen, and Flows end to end and Narrow screens.

**What lands where.** All of Appendix F lands in commit 1, part 4's read definers included, since part 5 grants them to the app's role and stores their `temp_file_limit`, and splitting SQL that was probed whole would be new work nobody measured. So commit 1's definers already take notes, log entries, pins and paths. Their route, the reads and their tests stay in commit 2. Commit 2 seeds the whole golden fixture in the script's order, writing notes, entries, pins and paths straight through the definers, and runs every row of [Appendix H](#appendix-h-the-golden-queries) without a filter. Commit 4 adds the rows with a type, Status or Session filter. Commit 6 adds the app's write paths for those parts, their rows on the screen and the cases of the Writes and Keeping current rows that go through those paths, and changes no expected row. It adds a fixture row and a golden row for each of five cases of milestone 6, whose schema is built by then, each answered by section 5.4's tags: a party page a Player edits, a note passed from a former member, a secret revealed to its owner on a Character page they made Only me, a DM's note to **The DMs**, and a taken-down page, which nobody finds. The Reader keys row lands in commit 1 but for its reads, a named Player not finding a withheld item while the DMs do and the DMs alone told, which need commit 2's route. [m8-search-golden.py](m8-search-golden.py) is frozen as the design's record once commit 2's golden suite passes, and the suite and Appendix H are the truth from then on.

**Milestone 8b:**

7. `feat(pages): list where a page is named without a link`, with the panel, its route and its rows.
8. `feat(live): link a page's plain mentions from its panel`, with **Link**, **Link all** and **Undo** on the executor, and the Mentioned without a link row.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the fold's apostrophe, possessive and hyphen rules (5.1), the 64-character word and 10-word query (5.1), the 3-letter floor for a passage word's start (5.1), the box's 5, 3, 4 and 3 rows, its 2 M1 sources and the 80 ms wait (5.5), the irregular pairs (5.1), the retry of 2 to 4 words, its 3 corrections a word and its 300 ms (5.2), the 160-code-point snippet (5.3), 1,000 code points a passage (1), the 400 and 2,000 candidates, the 20,000 entries read, the 20 pages a query names in each of its two roles with 2 for each word and 200 passages read back at a time (5.2), 4 search requests at once with a queue of 32 (7), 600 search requests a minute (7), 1,000 entries retagged in place a transaction (7), 6 MiB of search memory (3), 20 recent IDs with 8 shown (5.5), 1,000 entries or one source a build transaction (5.10), 500 places and 100 a link request (5.9), 900,000 bytes of keys an entry (5.4), the allowance's range of 0 to 10,000,000,000 (3), and 10 seconds of **Undo** (5.9).

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions, on 2026-12-22. Each names what it rejected and why.

- **D-261222-401. Every key of the index starts with its entry's audience, so a search reads only its viewer's entries.** One GIN index on tagged lexemes per table, the tags set by triggers from the audiences the policies read. Rejected: one shared index filtered by the policies after its lookup, whose work grows with hidden text that holds the words (Appendix G measured a fetched row and 0.3 µs for each hidden passage holding the words, so a Player who repeats a search often enough could time whether hidden text holds a name). Also rejected: a table or partition per audience, since chosen readers make audiences without end, and `pg_trgm`'s index, which keeps every audience's trigrams together. Why: the requirements ask that search reveal no word, count or timing, and the assurance case's Search item asks that "results, snippets, counts and ranking come only from text the viewer can read". The design's channel is then the shared tree's depth, which follows the whole server's text and no word.
- **D-261222-402. A mention is indexed as its target, and a query word that names a page the viewer reads matches mentions of that page. Its stored label counts only for a viewer who cannot open the target (D-261222-440).** Rejected: indexing each mention's stored label in the passage's own keys, which a hide rewrites across up to 5,000 pages (D-261206-43) and which names the page differently for a DM and a Player. Why: each viewer then finds a mention by the name they read, the real name for a DM and the alias for a Player, and "Mentioned in" is a lookup of one key.
- **D-261222-403. Results come in four groups, Pages, Sections, Mentioned in and Text, each ranked by ordered rules.** Rejected: RaccoonVTT's one flat list, since the requirements ask for the page first, then the places it is mentioned, and a weighted score, whose ties are hard to explain or test. Why: the requirements' Ironworkers example, and ordered tie-breaks are how Meilisearch and Algolia make ranking predictable (Appendix A).
- **D-261222-404. Nothing ranks by use, and a page this device opened lately is one nearness signal among rows of the same tier.** Rejected: raising recent pages above better matches, as Notion and VS Code do, and leaving them out of typed results, which mvp.md's "with recent pages first" asks for. Why: RaccoonVTT's D-261106-175 keeps a better match first, and mvp.md asks for recent pages first, so they break ties within a tier. The same first row on every device was never true with nearness, and is not promised. Every request carries the device's recent IDs, read under the policies before anything counts, and a preview carries none, since they are the DM's device's.
- **D-261222-405. Typos and matches inside a word are for names alone: one typo from 4 letters typed against a whole name word of 3 to 5 letters, one from 5 and two from 7 against the whole word or a name's start, and inside a word from 3.** This departs from RaccoonVTT's floor of 5 letters. Rejected: typos in passages, which turn common words into noise, a floor of 5, which left `brem` with nothing though 4-letter names are common (Bram, Mira, Gruk), a 4-letter typo against a name's start or a longer word, which made `dung` suggest Duncan, and 8 letters for two typos, which missed "zyntara" for Zyn'tharra. Why: fantasy names are where people misspell, typo rows show only when nothing sure matched, and the letters typed are counted as RaccoonVTT counts them.
- **D-261222-406. Words are stemmed in English by Postgres's own dictionary, with a table of irregular pairs, and a query word asks for its start, its stem and its stem as a whole word. Stopwords ask nothing of passages and are optional in names unless the query has nothing else.** Rejected: no stems, which misses "parties" for "party", stems in passages alone, which missed "dragon" for "dragons", and requiring stopwords in names, which lost Ironworkers for "the ironworkers", or dropping them there, which loses "The Silver Hand" (LegendKeeper found the same). Why: the first release is D&D 2024 in English, a wrong stem in another language only adds a match, and fantasy plurals such as elves are the ones no stemmer joins.
- **D-261222-407. A passage is one top-level block, a long block cut into pieces of 1,000 code points.** Rejected: one row a document, which reads whole documents per search and jumps only to a page, and fixed-size chunks, whose boundaries shift so one typed letter rewrites every chunk after it. Why: a store then rewrites only the blocks it changed, and a result knows its block.
- **D-261222-408. The index follows stores, not edits.** Rejected: indexing each accepted edit, which costs a rewrite every 100 ms and would let a body's readers time a hidden secret's indexing. Why: milestone 5's Appendix I hook, and a store of a secret already touches only that secret.
- **D-261222-409, amended by D-261222-448. The index's bytes are not counted against page budgets.** Rejected: counting them, which would answer `page_space` for sharing a page, since a share retags. Why: at the measured ratio to the plain text they hold, they follow the budgets, and the free-disk stop with D-261222-448's bound guards the disk.
- **D-261222-410, amended by D-261224-1. Each Player a list names reads by a key of their own, `r`, beside `d` on the entries they read.** Rejected: one tag for each set of named readers, which a search read 64 at a time, so a Player on 20,000 lists read the index 313 times, with a purge for the sets no entry named. Rejected before: one tag for every chosen item, which makes one Player's search work through another's secrets. Why: a viewer holds at most five tags, so a search reads the index once and its work follows the viewer's own entries, and D-261224-1 bounds what the keys cost.
- **D-261222-411. Find in the open document runs on the device over the text the view was sent, painted with the CSS Custom Highlight API.** Rejected: ProseMirror decorations, which serve only the editor, marks in the DOM, which the editor would read as edits, and a find package, which would be a new dependency for one editor. Why: one component serves pages, notes, the Journal and sessions, and the cursor moves only at **Go to**, as the requirements ask.
- **D-261222-412. `⌘K` and Ctrl+K open the jump box, `/` outside text fields too, `⌘⇧Enter` in the box the full results, `⌘F` find, `⌘G` the next match, and `?` the sheet. A Mac's Ctrl+K inside a field stays the field's.** Rejected: `⌘P` or `⌘O` as Notion and Obsidian use, leaving `⌘F` to the browser, and `⌘⇧F` for the full results, which Firefox on a Mac may keep for full screen (unverified) and which a page would take from every view. Why: mvp.md fixes `⌘K`, RaccoonVTT keeps the same key with the same exception, a key held inside the box takes nothing from the browser, and the browser's find cannot see a collapsed part or a live document's current text, while a second `⌘F` still reaches it.
- **D-261222-413. Search text never stands in an address.** The full results and a row's words keep it in navigation state with the account's ID, ignored for another account and cleared at sign-out. Rejected: `?q=` in the address, and a state any account's Back could show. Why: a reverse proxy logs addresses, the assurance case keeps search text out of logs, and on a shared laptop Back would show the next account what a DM searched.
- **D-261222-414. Search runs on the server alone, with no index of names on the device.** Rejected: a device index as RaccoonVTT's room search has. Why: names change with every reveal and hide, the server's answer is always the viewer's current one, and Appendix G's times at a large campaign's size, 2 to 5 ms for names and 4 to 57 ms for text, fit the box's 100 ms.
- **D-261222-415. Link and Link all are edits the server makes in each source document on its executor, stored at once, with Undo for 10 seconds that names its operation and ends at a rewrite. Link all leaves out every place that uses a real name, and linking one asks first.** Rejected: opening each source page in the client, an Undo by handles alone, which could restore a name a hide had taken away, and linking real names in bulk, which tells every reader who saw the typed name who the alias is. Why: milestone 5's executor already orders server edits with every writer's, a list of 40 places cannot open 40 editors, and the one rule needs no reading of who saw the source.
- **D-261222-416. Milestone 8 is two stacks, 8a of six commits and 8b of two.** Rejected: one stack of eight, which puts editing other pages' documents in the same review as the index. Why: build-plan.md allows the split for milestone 5, and 8b edits live documents, which needs milestone 5's reviewers.
- **D-261222-417. Only the card whose own words changed goes stale. The app's change is refused at commit until the card is written again, and a change the schema makes empties the card and queues its rebuild.** Rejected: trusting each write path to call `writeCards()`, and marking every card of the page, which refused removals, demotions, Delete now, the purge and an account's deletion, none of which can write cards, and told a Player through its error that a hidden page named theirs. Why: a forgotten path would leave an old name, a real name before an alias, searchable, and this way it fails its own tests instead, while the schema's own changes never fail.
- **D-261222-418. The search definers run with sequential, index and index-only scans off and JIT off, and no index of the entries' tables leads with the campaign.** Rejected: trusting the planner, whose choice follows statistics of every audience's rows, and turning sequential scans off alone, which still let it walk a B-tree with the match as a filter. JIT is already off in the app's pool, and the definers keep it off as a second guard, since it compiled for most of a probe session's search. Why: GIN has only bitmap scans, so only the GIN path is left, it keeps the work to the viewer's own entries, and the plan test holds it. Its memory is D-261222-450's.
- **D-261222-419. Each group's candidates are read in a fixed order up to a cap, after a fixed bound of the viewer's own entries and the filters, and the answer says when it was capped.** Rejected: the first matches in table order, which follow hidden writes, and a time limit on a query's rows, which would let load shape an answer. The retry's 300 ms is the one clock that shapes an answer, and only the retry's suggestion (D-261222-447). Why: the cap then counts the viewer's entries alone, and a filtered or quoted search still finds what passes it.
- **D-261222-420. Recent pages are this device's last 20 page IDs for the campaign and account, shown while the viewer still reads them.** Rejected: a server table of visits, a write on every open. Why: RaccoonVTT keeps recents the same way, and IDs alone hold nothing a hide must take back.
- **D-261222-421. A search quality seat joins the design review and every search commit's review.** Why: the requirements ask for one, scoped to ranking and usability, beside the security seat.
- **D-261222-422. The jump box also runs commands matched by the same fold.** Rejected: a box for pages alone. Why: mvp.md puts **New page** and **Start session** in it, and RaccoonVTT's search runs actions.
- **D-261222-423. Mentioned without a link matches a name as whole words in order, a possessive included, outside links, and skips one-word names under 3 letters and stopwords.** Rejected: prefixes, which list "Miranda" for Mira. Why: the list is for linking, and every place on it should be the page's name.
- **D-261222-424. A new index version rebuilds in the background as the server's own work, and search says so meanwhile.** Rejected: rebuilding before the server starts, as milestone 5's counting step does, and rebuilding each page as one of its writers, which no archived campaign, Viewer's page or departed owner's page has. Why: a large server's rebuild takes minutes, and search is the one feature that can wait.
- **D-261222-425. Searches have their own limit, 600 requests a minute per session, a query's pair counting two and its retry one more, in memory, and the server runs at most 4 search requests at once, with a queue of 32 that keeps a session's newest, takes turns between accounts and serves `names` first.** Rejected: the rate limit alone, which bounds no one moment's memory, and a bound per connection, since Postgres grants memory to each node of a plan. Why: typing sends about 12 a second at most, the limit bounds what one session costs the database, and the bound keeps searches within milestone 5's memory table however many people type, names first.
- **D-261222-426. Filters are chips and type words with a colon, and no operator language. An exact title wins over a type word before a colon, never over a chip.** Rejected: Obsidian's operators, and a colon that always filters, which lost "Places: A Gazetteer". Why: a new DM should not need syntax, and quotes cover the one operator people expect.
- **D-261222-427. A page's importance is how many pages the viewer reads link to it, through the index's link keys, asked for every candidate whose tier, whole words and nearness come at or before the last shown row's, all of a tie.** Rejected: counting `page_links` under the policies, whose work follows hidden links. Rejected: asking it only of the candidates that tie at the edge, at most 100, which left a tie inside the shown rows unordered and could leave out the most linked of a larger tie, and A to Z past 100, which would lose `npc`'s and one letter's most linked people. Why: the index already holds each link under its audience, the rule changes no shown order, and only a large tie pays for it, under a target that follows its size.
- **D-261222-428. The Status filter and Status words use the viewer's own value.** Why: a death the DM keeps secret must not mark or filter a page for players (mvp.md section 3).
- **D-261222-429. Pins join the index as passages of their own with the linked page's key, tagged by milestone 7b's rule P.** A pin with no label is indexed by its target's key alone, so it is found by the name each viewer reads. Why: build-plan.md's row and mvp.md section 10's "Pins show in search".
- **D-261222-430. A snippet's mention of a page the viewer cannot read shows its stored label from the stored JSON.** Rejected: the label row's words, which a hide strips before the rebuild writes them again. Why: it is the text the page shows that viewer.
- **D-261222-431. The full text index replaces the stack table's `pg_trgm`.** Why: D-261222-401, and exploration.md's stack row changes in this milestone's docs commit.
- **D-261222-432. Type words are part of a page's card.** Rejected: treating every type word as a filter, which would lose "The Session Room". Why: "session 12" then finds the session by its type and number, and a title with the word still ranks first.
- **D-261222-433. Search is the last tab of each phone bar, milestone 6's for Players and Viewers and milestone 7's on a running session for a DM.** Rejected: leaving a phone to the header's button alone. Why: mvp.md section 13 says "On a phone, **Search** in the bottom bar opens it", milestone 6's bar was designed without it, and the last place keeps every other tab where milestones 6 and 7 put it.
- **D-261222-434. A search reads the index through definers that name only the viewer's tags, and reads the rows they return back by ID under the policies.** Rejected: querying the index under the policies, which cannot use its GIN index since `@@` is not leakproof, so a search read every entry (Appendix G). Also rejected: marking `ts_match_vq` leakproof, which only a superuser may do, which milestone 2 lets the owner not be, and which would change it for every database on the cluster, and a policy that reads the search's words from a setting, which every other read of the table would then carry. Why: the definers' keys start with the viewer's own tags, so they read only what the policies would let the viewer read, and the read back puts every row through the policies again. A page a caller names counts only when the viewer's tags reach its source row.
- **D-261222-435. The GIN index is on an expression of each entry's tags and lexemes, and no row stores its tagged keys.** Rejected: a stored tsvector column of tagged keys, which made the passages' table and its indexes 51 percent larger, 277 MB against 184 MB, and its searches up to 1.9 times slower, since ordering the candidates read the larger column (Appendix G). Why: the index holds the same keys either way, a whole-word check reads the lexemes array, and a retag changes one column.
- **D-261222-436. The app's role only reads the index, and two definers write it, each testing first that no preview is set and then the source's own right.** Rejected: insert, update and delete under the page's W, which party editors, note writers and DMs on a Player's Character page do not hold, so removed text stayed searchable or their write failed, and which let the app write any lexeme or target it liked. Why: each kind of source has its own write right in milestones 4 to 7b, the definer tests that one, and a write path cannot put words in the index that its source does not hold.
- **D-261222-437. Each passage has one foreign key for its own source, each cascading, and a closed list of parts.** Rejected: one `part_id` with no foreign key, which left orphans when the database deleted a row and let a new kind of part fail open in the policy. Why: a deleted source then takes its passages with it in the same statement, and a new part fails the check and the catalog test until its rule is written.
- **D-261222-438. Every field with a public value has a public card of its own, always, beside the page's card with its title, Other names and type, and a public value's card counts for nobody who reads the true value of the same field.** Rejected: public values on the page's card, where a DM who reads the real name still found the page by the alias's public Status. Rejected: moving a value to its own card when a true value comes, and emptying the public keys and rebuilding them, which moved public words for a value a writer may not see, so a Player's result could vanish because of it. Why: D-261222-428's rule holds inside the definers, before any cap counts, a true value coming or going moves no public words, and a card's part tells nothing.
- **D-261222-439. What is built is tracked a source, and the version is recorded once every source a current member reads is built.** Rejected: waiting for every page, which left `ready` false until a departed member came back and told the party that member left only-me pages, and making missing source rows inside the finish, which read every source table of the campaign in one transaction. Why: `ready` then speaks only of what a current member could read, an upgrade's walk makes at most 1,000 rows a call, each table by page after its cursor, and a save never waits for it.
- **D-261222-440. A mention's label is kept in a table of its own, read only by viewers who cannot open its target, and a hide deletes its rows.** Rejected: leaving labels out, which made the words a Player sees on a page unsearchable when its target was hidden from them, and label keys in the passage's own lexemes, which a hide must strip by rewriting every passage that links the target, inside a hide milestone 4c measured at 2.7 to 3.2 seconds of its five-second gate. Why: the viewer finds the text the page shows them, and a strip deletes small rows and leaves the passages alone.
- **D-261222-441, amended by D-261222-453. The pages a query's words name are chosen for the whole query, 20 for each of their two roles. A passage's page lends it its names, type and fields, and a mention lends its target's names alone.** Rejected: 20 pages a word, which filled one word's places with 60 sessions and lost Session 12, and letting a type word or a field value name the targets of mentions, which made "dead" match every mention of a dead character. Why: `bram session 12` then finds Session 12's log entry, and a mention is found by a name its reader reads.
- **D-261222-442. A result goes to its match by the passage's place and the words that matched, and marks them without opening find. Find announces an excerpt with each move.** Rejected: riding on find in the open document, which cannot hold a mention's words or tell two equal blocks apart, and announcing "3 of 12" alone, which tells a screen reader user nothing of where they are. Why: a result then lands on its words after live edits, and a highlight that changes nothing in the DOM is announced in words.
- **D-261222-443. A session's log is found on the server across the whole log the viewer reads.** Rejected: find over the entries the view has loaded, which silently missed older ones. Why: a log has no bound a device can load, and the server matches by the same fold under the log's own policy.
- **D-261222-444. Headings that match every word, their page's name counting, are a group of their own, Sections, between Pages and Mentioned in.** Rejected: headings among Text, where mentions of a guessed page ranked above them. Why: the requirements ask to "quickly jump to sections", and a heading is where a DM wants to land.
- **D-261222-445. Mentioned in shows for a P1 row, or for P2 to P4 from 3 letters with a word that is not small, or for one small word of 3 letters or more that is the whole first word of the row's deciding name, a leading article not counting, and the box holds at most 2 sources by a field.** Rejected: showing it for every tier and a 1-letter guess, P1 to P3 alone, which left "vell mira" with its mentions in Text, and no small word at all, which left `will` without Will Greaves's mentions. Why: mentions follow a page the query surely names, in any word order, and fields never crowd out the text that names it, while `the`, `of` and `in` name nothing.
- **D-261222-446. Within a tier, more words matched whole in the deciding name come first, then nearness, importance, A to Z with numbers in order, then the page ID.** Rejected: fewer typos, since typos have their own group, and the shorter name before A to Z, which put Session 10 and Session 12 after Session 19. Why: Session 2 stands before Session 20, Iron Key before Ironworkers for "iron", and numbered pages read in order.
- **D-261222-447. Typo rows show under Did you mean alone, only when nothing sure matched, by fewer typos first, and a query that matches nothing is tried again in a `names` request of its own, sent once both parts answered empty with no Did you mean row, with one word corrected or dropped, named, with every filter and every quoted word kept. A word's corrections go by fewer typos, then their page's order, at most 3. Each test asks only whether a row exists, and the tries have 300 ms. The drops go in order, the first word that matches nothing alone, a word with a Did you mean row counting as matching, the first type word while another word is not one, the word whose drop leaves a page every other word names, the last word, then the rest from last to first, and the first of at most 4 that leaves a row wins, a Did you mean row counting only when no try leaves another. The tries' limit is the one clock that shapes an answer, and only the retry's.** Rejected: the retry inside every `names` request, which ran up to 13 more searches on each keystroke of a query that did not match yet, and a correction chosen by the definer's row order, which answered `brem strike` by chance. Rejected: typo rows after P5, which put "Lizard King" above every Wizard by Class, an empty answer for one unmatched word, and dropping the first word whatever it matched, which in `bram dragon` throws away the name. Rejected: the last word whenever every word matched alone, which dropped "aldric" from `sir aldric` once a page said "Yes, sir.", "lanterns" from Bree's `session lanterns` and "gruk" from `monster gruk`, and each request choosing its own word in its own snapshot. Rejected: a drop that leaves nothing, which answered `session bram ambush` with nothing. Rejected: counting every try that leaves only Did you mean rows, which would answer `gruuk ambush` with Gruk the Half-Orc, since "ambush" is tried first. Such a try counts only when no try leaves a sure row, so `gruuk ambush` answers Road North's line, as `gruk ambush` answers Gruk, and `gruuk fight`, whose "fight" is found nowhere, shows Gruk the Half-Orc under Did you mean in place of "No results". The golden walk changed in no other row. Rejected: offering the next drop that leaves a row as another reading, a row after the groups, since its second search had to fit the same 300 ms and the clock cut it under load. Its price: a DM whose dropped word was the wrong one takes a word out by hand. Why: an exact field or type match always beats a typo, the name a person typed stays in any word order, the two requests answer one query, the retry's cost has a bound and typing never pays it, and load can only take a suggestion away, never a typed query's row.
- **D-261222-448, amended by D-261224-1. A change of audience sets its source rows' tags by statement, and a transaction retags at most 1,000 entries and 100,000 reader keys in place, none while the disk is under milestone 3's free-disk stop. Past that the rest keep their old tags as lookup keys and their sources are queued, and the build retags them in place. The stop keeps one fixed reserve, at least twice the largest narrowing one transaction holds, and under the stop one large narrowing runs at a time on the server, taking its lock before its first write.** Rejected: rewriting 20,000 passages and deleting the rest, which hid results from readers whose access never changed and wrote every passage again. Rejected: refusing a narrowing on a full disk, which would keep access a member should lose. Rejected: a trigger for each row, which worked one member's leave out source by source and could pass the pool's 30 seconds, when the leave is undone and the member keeps access. Rejected: static queries of the transition tables, whose plan PL/pgSQL keeps from a session's first statement, so a small first statement made a later leave's join of 65,000 rows a nested loop that ran for minutes. Rejected: a reserve that follows the largest campaign, which would let one DM's many small secrets stop every other campaign's writes. Why: under D-261222-449 a lagging key never reaches a reader who lost access, so the bound only delays a new reader, a narrowing at the stop writes one source row a source and nothing else, and a leave's batches of 2,000 and the build's batches of a changed page's other sources bound the largest one (D-261223-44, D-261222-457).
- **D-261222-449, amended by D-261223-56. Each source has one row holding its tags, set in the change's own transaction but for the sources that depend on a changed page, which the build's batches set, and every read keeps an entry only when its source row's tags and the rows it depends on reach the viewer as they stand, so an entry's own tags are lookup keys that may lag.** Rejected: a `withheld` mark on the sources a narrowing passes, which took results from readers whose access never changed, a count of what is catching up for the change's actor, which would tell of hidden text, joining the source rows in the definers, which the planner turned into a read of every source the viewer reaches and all their entries, a function of the source's ID in the policies, which worked out the viewer's tags for every row, and an `exists` in the policies, which Postgres turned into a hashed subplan that walked every source the viewer reads. Also rejected: a key for each generation of a campaign's members, which would write every entry again at each join. Why: who loses access loses at once, who keeps it loses nothing, only a new reader waits for the build, and a lagging key costs only time, which section 5.10 names: whether text the party could read before the change holds a word a new member types, until the build has run.
- **D-261222-450. A search's memory is `SEARCH_MEMORY`, 6 MiB to start with, set as its transaction's `work_mem`, and a lookup whose own matches outgrow the bitmap that holds is read lossy, its cost named.** Rejected: refusing Text and Sections past a size of the passages' table (`503 search_too_large`), since the table can grow between the check and the scan, hidden rows alone could turn an answer into the refusal, and `names` failed with it, and a log line at two thirds of that size, which fired long before any risk. Postgres tells no query that its bitmap went lossy, so no log line follows one. Rejected: 64 MiB to start with, whose four searches did not fit the database container's 512 MiB. Rejected: 16 MiB, whose four searches fit as measured but not by the sum of what their plans may take. Rejected: 8 MiB, whose sum with every connection's own memory came to about 515 MiB, past the limit, for no time saved: the heaviest plans took the same time at 6 and 8 MiB in one hold, and at 8 and 16 MiB in an earlier one (Appendix G). Rejected: autovacuum at Postgres's default of 64 MiB a worker, whose three workers alone could take 192 MiB. Why: the sum of three sorts, a hash counted twice and a bitmap for four searches fits the container with what else it holds, autovacuum at 8 MiB a worker among it (section 7), and a bitmap goes lossy by the pages that hold the viewer's own matches, more than 768 MiB of them at 6 MiB, where an exact search is past the timeout too. A lossy one adds and removes no result, and its one cost, time that can follow hidden rows up to the timeout's error, is named in the assurance case and the twins' contract (section 5.12).
- **D-261222-451. Under a Session filter, Pages lists the session's page and the pages it links, a field's link too, at most 400, Sections and Text search the session's own documents, and Mentioned in lists places in the session.** Rejected: a `session` fact on cards, which no card holds and which names one session alone, and searching the text of every page the session links, which turns one filter into a search of half the campaign. Also rejected: reading the session's passages by their page, which no index serves, so the filter read every passage on the server and its time followed hidden text. Why: a DM asks what happened in that session and who was in it, the linked pages come from the viewer's own `l` keys inside the definer, found through the GIN index by the session's `p` key and each tested before the 400 count, and the typo lookup and the retry obey it too.
- **D-261222-452. A Text or Sections row met only by a mention carries the pages it mentions, and the client drops it when its own Mentioned in is about one of them. The server counts and caps the two kinds apart.** A page named by a stem lends its mentions, one named inside a word lends them from 5 letters typed, and a typo lends none. Rejected: the server guessing what the other request's Mentioned in held, across two snapshots, and leaving mention-only rows out of one-word queries, which lost the mentions of a page found by a stem. Rejected: a typo lending its mentions, which filled Text with rows built on a guess and hid Did you mean, and a 3-letter piece of a word doing so, which filled Text with every mention of The Harbormaster for `ter`. Why: nothing is guessed, a group still fills after the drop, and a query of one word of 1 or 2 letters still takes no row from a mention alone unless the word is a whole word of the target's name.
- **D-261222-453. Of the 20 pages a query names, and of the 400 pages of cards after those that hold every word, each word that is not small first gets its best 2, by whole word, joined key, a name before a type or a field, then the newest card by its source's own time, then the rest go to the pages with the most words, each word's pages taking turns at a tie. The pages have two roles with 20 places each: a passage's own page, chosen after the filters, and a mention's target, chosen by what the viewer reads alone. A page of the type a word names takes none of that word's places and counts for no cut unless another word names it, since the passage's own page's type meets that word.** Rejected: reserving places before the filters, where a reserved page a filter dropped kept an eligible one out, and one set of 20 for both roles chosen after the filters, which lost Saltmere's "@The Harbormaster greets you" under Type: Place and, under a Session, any target past the session's 400 pages, and letting a session's name hold the word `session`, which gave 60 sessions the 20 places and said text was cut when nothing that mattered was. Rejected: the most words alone, where 20 pages holding two common words left out the one page the third word named, and `pages.updated_at`, which a hidden secret's change can move. Why: every word keeps a place, `elsbeth harbor watch` finds the entry that mentions Elsbeth among 22 Harbor Watch pages, and `session lanterns` reads every session's text without naming 60 pages.
- **D-261222-454. A typo's candidates come from deletion keys on each name word, which meet a query word's own keys for every edit the floors allow, and the definer checks each candidate's distance before its cap.** Rejected: shared trigrams, which missed `cladrea` for Caldera and `gurk` for Gruk, and comparing every name the viewer reads, whose work grows with the campaign. Why: a property test over random names and random allowed edits finds the name among the candidates every time, start-of-word queries included, and the keys cost a few megabytes of the cards' index ([Appendix G](#appendix-g-measured-numbers)).
- **D-261222-455. A named reader's `r` reaches a current Player alone, as `chosen` asks for the role Player now beside the name, an owner or author reaches their own page or note by their own `o` in any role and an own pin's owner while they read its map, a part chosen for an only-me page's owner takes `c`, held by a Player or DM, and its DMs' parts take `m`, held by a DM (D-261222-456). Search's source rows follow `hoard_clean_readers()`'s batches, which count them, 2,000 a transaction.** Rejected: reader keys for Viewers as well, which let a Player made a Viewer find what a list still named them in while its cleanup was open. Rejected: a trigger of search's own on the leave, which would retag every source of the person at once and could pass the pool's 30 seconds. Why: a leave, a removal and a change of role clean the lists in batches after the membership ends (D-261223-44), so a list may name someone who no longer reads by it, and search must answer as the policies do.
- **D-261222-456. Owning a page and standing in a list are two things. An owned page's reach names its owner apart from the Players its lists name, so the party's parts and notes of a chosen or *Me and the DM* page take the owner's `o`, a part chosen for an only-me page's owner takes `c`, and its DMs' parts take `m`, held by a DM. An own pin's owner counts in its audience before its target is met, and an own pin has no tags while its owner does not read its map by their role now, as milestone 7b's P has it.** Rejected: the owner as one more named reader, whose `r` reads only while a Player, so an owner made a Viewer or a DM lost the party's parts of their own page. Rejected: leaving an only-me page's DMs' parts to nobody when its owner is a DM, who reads them. Rejected: a pin's owner judged by who reads the map under any role, which kept a Player made a Viewer reading their pins on a chosen map. Why: milestone 6's R lets an owner read their own page in every role and main's part policies let each role read its parts, so search answers as they do, and `m` costs one more tag for a DM and one on each such part.
- **D-261222-457, amended by D-261223-56. A page's change sets its own source row's tags at once, and its other sources follow after the commit in the build's batches of 2,000, each its own transaction, which give up on a lock after 100 ms and run again after a pause.** Rejected: a reserve that holds the largest page's change, since the pins on other maps that link a page have no cap of their own, about 1.5 million and 11 GB at the defaults, and a map at its caps alone would leave the stop about 0.3 GB. Rejected: a batch that waits on its locks as long as a change, which met a deadlock with a change that locked a part of the page first. Why: one bound for every transaction, about 8,000 source rows, keeps the largest narrowing, about 56 MB, far inside the reserve.
- **D-261222-458. `hoard_search_set_tags()` works a large statement's tags out in one query under a forced custom plan with no temporary table, and a statement of at most 20 sources one at a time.** Rejected: temporary tables for its steps, which a caller could make first under the same names, so that their triggers ran as the schema's owner, and an owner check with a test that plants each name, which guards only as long as the test knows every name. Rejected: `execute` in the definer, which milestone 2's catalog test allows only in a closed list of trigger functions. Why: one query plans the reaches, the reader keys and the update for the statement's own rows, and the small path is `hoard_search_source_tags()`, which also sets a new row's tags, so the Tags are exact test holds the two paths equal.
- **D-261222-459. Each read definer plans its query for its own call (`plan_cache_mode`), and reads label words only for the passages it keeps.** Rejected: the plan Postgres keeps for a session's later calls, which took 66 to 67 s for a word in 171,492 labels where a plan made for the call took under 2 s, and the labels kept once for the whole statement and scanned again for each passage, which took 50.6 s for that word. Why: planning each call cost no time the common searches showed, and the label words of 20,001 passages at most go into one hash ([Appendix G](#appendix-g-measured-numbers)).

- **D-261223-51. Search asks at the moment of searching who may read a page now, if the measurements allow it.** Until then a page's readers were copied into every entry on it and every pin that links it, up to 1.5 million, and a hold hid them while the copies changed, and most of a review's gaps sat in that hold. The copies stay as a help for speed alone. Rejected unless the numbers force it: the hold with five more fixes.
- **D-261223-56. Search asks at the moment of searching who may read a page, for good, and the hold goes.** Every read tests an entry's own source row and the rows it depends on as they stand, the page's own row for its parts, a note's page, and a pin's map, its owner's right to the map and its target, the pages the viewer reads and the owners' rights each worked out once a statement as a hashed set (section 5.4). The DMs' flag of withheld items takes the same test, and the app's role reads the ID of a source row only while the source reads under its own policy, at about 5 to 8 ms more for a read back of 200 passages. A page's change sets its own row and queues the page, and the build sets its other sources after the commit. The measurements: every heavy search stayed within a quarter of its time before but the searches in pins, above all a DM's search that matches 10,000 of a Player's own pins, at 100 to 162 ms instead of 78 to 95, against a target of 300 ms, and a DM's in 10,000 DM pins about 27 percent slower ([Appendix G](#appendix-g-measured-numbers)). This is looser than D-261223-51's rule, which let no search grow by more than a quarter. Rejected: the hold with five more fixes. Why: the last two reviews each found new gaps in the hold, and this way who loses the right to a page finds nothing of it from that moment on. The price: who newly reads a page finds its secrets, notes and pins in search some seconds later than the page itself (section 5.10).

- **D-261224-1. Reader keys replace groups whole, under an allowance for each campaign.** Each Player a list names reads by their own `r`, and the groups, their purge and the reads of 64 tags at a time go. A campaign's reader keys past each entry's first, times its words, have an allowance, `SEARCH_READER_KEYS`, 1,000,000,000 by default, counted in `search_builds` by the trigger that copies an entry's tags, under a lock that writers try and never wait for, a missed lock's change kept in `search_count_owed` for the next holder. Past the allowance an entry keeps its other tags alone and its source is withheld and queued, the DMs are told and Players are not, and the build gives keys back oldest first, passing over what does not fit. An entry whose keys would pass 900,000 bytes goes the same way whatever the room, so no save, retag or build step fails for its size. A source withheld since the giving back's last walk is marked to be weighed again, as is a withheld source whose words, entries or readers change, and it stays withheld until it is weighed, unless its new tags hold no reader key. Each mark changes only under the source's row, which every writer of the source holds first (section 6). The allowance is a setting from 0 to 10,000,000,000 that the schema's run stores. A transaction and a build step write at most 100,000 reader keys, a first entry whole. Rejected: groups kept for long lists, which keeps two forms of one rule. Rejected: a cap on a list's readers, which bounds no campaign, since many short lists add up the same, and refuses lists the audiences allow. Rejected: a count lock that writers wait for, which joins the lock order and makes one DM's autosave wait on another's, and a writer that misses the lock leaving its entry without reader keys until the build, which hid the entry from its readers for that time. Rejected: summing a campaign's entries at each write, which reads every list for every save. Rejected: telling Players, which would tell them of lists that do not name them. Rejected: a source whose readers change no longer withheld, which turned the DMs' line off before anything weighed the new list, and gave its entries keys past the allowance. Why: a viewer holds at most five tags, a Player on 20,000 lists searched in 245 to 653 ms against 822 to 1,180 ms with groups, two Players with the same lists read the same buffers whatever the campaign's other lists, the default keeps the largest campaign's index near three times its size without lists, and one retag at the bound of 100,000 reader keys took 0.25 to 0.35 s ([Appendix G](#appendix-g-measured-numbers)).

## Appendix A. How other tools search

Gathered on 2026-12-22 from each tool's own help, changelog or source, adding to [research-managers.md](research-managers.md#search) and [research-notes-vtt.md](research-notes-vtt.md). "Unverified" marks a fact seen only in a search summary or a user's write-up.

| Tool | What it does | What Hoard takes |
| --- | --- | --- |
| [LegendKeeper](https://www.legendkeeper.com/changelog/legendkeeper-0-16-1-0/) | `⌘K` searches every page. Boosts run title, then aliases, then tab titles, tags, the article and text fields, with typo tolerance. Its [0.16.1.3](https://www.legendkeeper.com/changelog/legendkeeper-0-16-1-3/) runs a strict title pass, a strict content pass and a fuzzy pass and merges them, strips diacritics, and keeps stopwords because dropping them "seemed to do more harm than good". Aliases match in mentions, autolinks and search ([0.15.3.0](https://www.legendkeeper.com/changelog/legendkeeper-0-15-3-0/)) | Names before text, aliases as names, accents folded, stopwords kept in names (D-261222-406) |
| [Kanka](https://docs.kanka.io/en/latest/features/search.html) | Ctrl+K searches names, "everywhere" switches to full text, which [since 2.4](https://blog.kanka.io/2024/05/21/version-2-4-full-text-search-and-webhooks/) covers entries, posts and attributes. Each [alias](https://docs.kanka.io/en/latest/features/aliases.html) has its own visibility. An empty box shows bookmarks. research-managers.md records complaints of weak search | Per-audience names, the box's empty state |
| World Anvil ([changelog mirror](https://worldanvil.ashenfall.com/changelog)) | Ctrl+K global search, a title-only or full-text switch in the article manager, prose added to global search in 2026-10, map markers in search (research-managers.md) | Pins in search (D-261222-429) |
| Foundry VTT, [Quick Insert](https://foundryvtt.com/packages/quick-insert) | Core search toggles full text or names only ([v11](https://foundryvtt.com/releases/11.298)). Quick Insert opens on Ctrl+Space, takes `@` filters, ignores diacritics, lets the GM set who searches which types, and indexes journal pages and their tables of contents ([changelog](https://gitlab.com/fvtt-modules-lab/quick-insert/-/raw/master/CHANGELOG.md)). One user changed modules to reach journal headers (unverified) | Headings as their own results (P and M2) |
| [Obsidian](https://obsidian.md/help/Plugins/Quick+switcher) | The quick switcher (`⌘O`) matches names and aliases in order, fuzzily, lists recent notes when empty and creates a note on Enter with no match. [Search](https://obsidian.md/help/Plugins/Search) (`⌘⇧F`) ANDs words per file, takes quotes, `-`, OR and operators such as `file:` and `section:`, groups matching lines under each file and sorts by name or time, with no relevance sort. [Omnisearch](https://github.com/scambier/obsidian-omnisearch) ranks with BM25 and typo tolerance, weighting the file name 10, headings 6 to 4 and tags 2, and ignores diacritics | Hits grouped under their page, headings as their own group, the create row |
| [Notion](https://www.notion.com/help/search) | `⌘P`, or `⌘K` outside a block, lists recent pages before typing, ranks "Best matches" with title matches above content and recent edits higher, and filters by title only, creator, place and date. Quotes force a phrase | Quotes, filters as chips, the empty state |
| Roam and Logseq | Roam's [Unlinked References](https://github.com/MatthieuBizien/RoamResearch-offical-help/blob/master/formatted/Page%20References.md) let you "see and link all the mentions of a page that haven't been linked yet", with **Link** and **Link All** (the buttons unverified). Its search shows recent items when empty, reference counts and block paths, and a "New page" row. Logseq groups pages, commands, blocks and current-page blocks ([PR 10132](https://github.com/logseq/logseq/pull/10132)), and its link-all comes from a [plugin](https://github.com/usoonees/logseq-plugin-link-unlink) | **Mentioned without a link**, importance by links, commands in the box (D-261222-422) |
| [VS Code](https://code.visualstudio.com/docs/editing/codebasics) | `⌘P` shows recent files, sorted by relevance once typing ([1.44](https://code.visualstudio.com/updates/v1_44)). `⌘⇧F` groups results by file with a count. Find (`⌘F`) shows "{0} of {1}", moves with Enter, Shift+Enter, `⌘G` and F3, closes on Escape, and since [1.49](https://code.visualstudio.com/updates/v1_49) can leave the cursor until Enter (`editor.find.cursorMoveOnType`) | The find bar's keys and count, and the cursor that stays until a match is chosen |
| [Meilisearch](https://www.meilisearch.com/docs/learn/relevancy/ranking_rules), [Algolia](https://www.algolia.com/doc/guides/managing-results/relevance-overview/in-depth/ranking-criteria/), [Typesense](https://typesense.org/docs/latest/api/search.html) | Ranking as ordered rules, each breaking only the ties before it: Meilisearch's words, typo, proximity, attribute rank, sort, word position and exactness, Algolia's typo, geo, words, filters, proximity, attribute, exact and custom ("a criterion is only used if there is a tie"). Typo floors: Meilisearch 1 typo from 5 letters and 2 from 9, Algolia 4 and 8, Typesense 4 and 7 | Ordered rules (D-261222-403), typo floors of 5 and 7 letters typed, and 4 against a short whole name word (D-261222-405) |
| RaccoonVTT's room search (design-v1-qol.md 5) | Ctrl+K or `⌘K` from anywhere but a dialog, a Mac's Ctrl+K in a field kept for the field, every typed word in any order, word, start, inside from 3 letters, plural, typo from 5 and 8, joined words, tiers then nearness, kind, cost, the shorter title and A to Z, nothing ranked by use, recents as IDs per room and member, golden queries | The keys, the floors, ranking by tiers and never by use, recents, golden queries |

**Keys of browsers and screen readers.** Chrome and Edge use Ctrl+F, Ctrl+G and Ctrl+Shift+G for find and Ctrl+K and Ctrl+E for web search on Windows ([Chrome](https://support.google.com/chrome/answer/157179), [Edge](https://support.microsoft.com/en-us/edge/keyboard-shortcuts-in-microsoft-edge)), and Firefox uses `/` and `'` for quick find outside text fields and Ctrl+K for web search ([Firefox](https://support.mozilla.org/en-US/kb/keyboard-shortcuts-perform-firefox-tasks-quickly), unverified). None of these is among the keys a browser keeps from pages, such as Ctrl+N, Ctrl+W and Ctrl+T, so a page may take them. JAWS keeps Ctrl+F in browse mode ([WebAIM](https://webaim.org/resources/shortcuts/jaws)), NVDA finds with NVDA+Ctrl+F and keeps non-command keys from the page in browse mode ([guide](https://download.nvaccess.org/documentation/userGuide.html)), and VoiceOver finds with VO-F. The CSS Custom Highlight API is in Chrome and Edge 105, Safari 17.2 and Firefox 140 ([caniuse](https://caniuse.com/mdn-api_highlight)), Baseline since June 2025 ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/CSS_Custom_Highlight_API)).

**Considerations beyond the starting list**, each built here: aliases and real names matched per reader (Kanka), the type's words in a page's card so "session 12" and "npc mira" work, a mention found by whichever name its reader reads (D-261222-402), nearness to the open page, a viewer's character, pins and the current session, importance from the links the viewer reads, possessives and hyphenated names, typos only in names, a heading as its own result in Sections, a result that lands on its matched words, recent pages that never reorder typed results, commands in the box, **Did you mean** only when nothing sure matched, a retry that names the word it corrected or dropped, a capped answer that says so, and no device index to go stale after a hide.

## Appendix B. Routes and payloads

Every request body is checked against a closed zod schema with the bounds below, and every string passes `isWellFormed()` and core's `storable()`.

**`POST /api/campaigns/:id/search`**

```ts
type SearchRequest = {
  q: string;                         // 0 to 200 code points
  mode: "box" | "full";
  types?: PageType[];                // at most 11, distinct
  statuses?: string[];               // Status keys, at most 12, distinct (full only)
  session?: string;                  // a Session page's ID, its entries and the pages it links (full only)
  part: "names" | "text";            // names: Pages, Did you mean and Mentioned in. text: Sections and Text
  retry?: boolean;                   // names only: try the query again, sent once both parts answered empty with no Did you mean row
  open?: string;                     // the page open beside the box, for nearness, a UUID
  recent?: string[];                 // at most 20 page IDs, for nearness and listed when q is empty, never in a preview
  cursor?: { group: "pages" | "sections" | "mentions" | "text"; after: number };  // full only, a row count
};
type PageRow = { id: string; title: string; type: PageType; status: string | null; cover: ListCover | null;
                 name: string | null; tier: "P1" | "P2" | "P3" | "P4" | "P5" | "P6" | null;   // null in Did you mean
                 field: { label: string; value: string; marks: Range[] } | null; titleMarks: Range[] };
type Place = { part: "body" | "secret" | "cover" | "note" | "log" | "pin" | "path"; partId: string | null; rev: number | null;
               block: number; piece: number; heading: string | null; snippet: string; marks: Range[];
               words: string[]; handles: string[];   // the matched words as written there, and the mentions that matched
               field: string | null; linked: boolean };
type SourceRow = { page: Omit<PageRow, "tier" | "titleMarks" | "name"> | null; note: string | null;  // page null: a note on a page
                   tier: "M1" | "M2" | "M3" | "M4" | "M5"; places: Place[]; more: number };          // the viewer cannot open
type TextRow = { page: Omit<PageRow, "tier" | "titleMarks" | "name">; places: Place[]; more: number;
                 mentions: string[] };          // the pages a row met only by a mention mentions, which the client drops it for
type NoteRow = { note: string; page: Omit<PageRow, "tier" | "titleMarks" | "name"> | null;  // null: "On a page you cannot open now"
                 places: Place[]; more: number; mentions: string[] };
type SectionRow = { page: Omit<PageRow, "tier" | "titleMarks" | "name"> | null; note: string | null;
                    chain: string[]; place: Place; mentions: string[] };  // the headings above it, outermost first
type SearchAnswer = {                // a names answer holds pages, didYouMean and mentions, a text answer sections and text
  part: "names" | "text";
  ready: boolean;
  behind: boolean;                   // the build waits on the server's disk, a fact of the server alone
  withheld: boolean;                 // for a DM outside a preview: some item a list names goes without its readers' keys (section 5.4)
  exact: boolean;                    // a name the viewer reads has the typed text's own key, which hides the create row: false on a retried answer
  pages: PageRow[]; didYouMean: PageRow[];
  retried: { q: string; dropped: string | null } | null;          // a retry's answer: the query answered, `dropped` null
                                                                 // for a correction. Null when no try left a row of any kind in 300 ms
  sections: SectionRow[];
  mentions: { of: string; title: string; rows: SourceRow[] }[];   // one entry in the box, up to 3 in full
  text: (TextRow | NoteRow)[];
  more: { pages: number; sections: number; mentions: number; text: number };  // rows past this answer, each capped as counted
  capped: { pages: boolean; sections: boolean; mentions: boolean; text: boolean;  // each read before the filters
            named: boolean };                                     // named: a word's pages were cut to the 20 of either role
  words: number;                     // the words searched, at most 10
};
type Range = [start: number, length: number];  // UTF-16 units of the row's own text
```

With empty `q`, `recent` answers its readable pages as `pages`, in the request's order, with no tier, and nothing for an ID that is unreadable, missing, in the trash or of another campaign. With text, an unreadable ID counts for nothing. A preview's request with `recent` answers `400 bad_request`. A bad body answers `400 bad_request` and an archived campaign reads as any other.

**`POST /api/campaigns/:id/sessions/:pageId/log/find`** takes `{ q: string; after: number | null }`, `q` 1 to 200 code points, and answers `{ matches: { entry: string; start: number; length: number }[]; next: number | null }`, 200 matches a page in the log's order, `start` and `length` in UTF-16 units of the entry's text as the viewer reads it. A session the viewer cannot read answers `404 not_found`.

**`GET /api/campaigns/:id/pages/:pageId/unlinked`** (8b) answers `{ names: string[]; rows: { page: PageRowBase | null; note: string | null; places: (Place & { start: number; length: number; words: string; canLink: boolean })[] }[]; more: number }`, a row with no page being a note on a page the viewer cannot open, the page read first under R as every page route is, so an unreadable page answers `404 not_found`. `start` and `length` place the words in the passage's `text`.

**`POST /api/campaigns/:id/pages/:pageId/unlinked/link`** (8b) takes `{ places: { source: string | null; part: "body" | "secret" | "note" | "log"; partId: string | null; rev: number | null; block: number; piece: number; start: number; length: number; words: string; confirmed: boolean }[] }`, 1 to 100 places, `words` 1 to 200 code points, `rev` an entry's and null for every other part, `source` null only for a note, which `partId` names, `confirmed` true for a place that uses a real name and asked first, and answers `{ operation: string; results: ({ linked: true; handle: string } | { linked: false; why: "changed" | "read_only" | "gone" | "real_name" | "page_too_big" | "invalid_body" | "busy" })[] }`, in the request's order, `real_name` for such a place sent unconfirmed or with others. **`POST .../unlinked/unlink`** takes `{ operation: string; links: { source: string | null; part: string; partId: string | null; handle: string; words: string }[] }`, 1 to 100, `source` null only for a note, which `partId` names, as in link, and answers `{ results: ({ unlinked: true } | { unlinked: false; why: "changed" | "over" | "read_only" | "gone" | "busy" })[] }`. A source the asker cannot read answers `gone` for each of its places, the same as one deleted.

## Appendix C. Screen states and words

| Where | State | Words |
| --- | --- | --- |
| Header | The button | A magnifier with "Search" and the key, "⌘K" on a Mac and "Ctrl+K" elsewhere, beside the breadcrumb, an icon of 44 px below 640 px. Tooltip "Search (⌘K)" |
| Jump box | The field | Placeholder "Search pages, text and actions", for a Viewer "Search pages and text" |
| | Empty | **Recent**, or on a device with none yet the DMs' pins, the viewer's favorites and the running session, then **Home**, **Browse**, **Journal**, the current session, **New page** and from milestone 7 **Start session**. With nothing to list, "Pages you open show here." |
| | Waiting over 300 ms | The last answer stays, and a thin bar moves under the field, until the retry answers for a query of 2 to 4 words that matched nothing |
| | Typed | **Pages**, **Sections**, **Mentioned in Ironworkers**, **Text**, **Actions**, then **Show all results for “iron”** with the key `⌘⇧Enter` |
| | Retried | "Results for “ironworkers strike”" or "Results without “ambush”" above the rows. An answer with only Did you mean rows has its header above the Did you mean group, and no "No results" line shows |
| | No match | "No results for “iron”." then **Did you mean** rows, then **Create Person “Iron”** for a writer, also when the retry failed, with no error line |
| | Catching up | "Search is catching up after an update. Some results may be missing." |
| | Behind | "Search may be missing recent changes while the server is low on disk." |
| | Withheld, a DM alone | Under the rows, after **Show all results**: "Search can't hold every item shared with chosen players. They can still open those items, but their search won't find some of them." It is not read out with each answer |
| | Timed out | Under Text and Sections: "This search took too long. Add a word to narrow it." with **Retry** |
| | A note with no page | "On a page you cannot open now" in place of the page's title, a note mark in place of the type, no Status or cover, and its snippet |
| | Offline | "Search needs a connection." with **Recent** still listed |
| | Words past ten | "Only the first 10 words are searched." |
| | Rate limited | "Too many searches at once. Try again in a moment." |
| | Read out | "12 results" when typing pauses, after a retried answer's header, "Results without “ambush”, 3 results", and each row as its title, type, Status and heading |
| Full results | The page | Title "Search", the field, chips for each type with its mark, **Status** and **Session**, then the groups |
| | Retried | The box's header, **Show more** asking for the query answered |
| | Withheld, a DM alone | The box's line, under the group counts |
| | Capped | "Showing the best of the first 2,000 matches. Add a word to narrow it." |
| | A word's pages cut | Above Text: "Showing text on 20 of the pages these words name. Add a word to narrow it." |
| | A page's places | "5 more in this page" |
| | Empty field | "Type a name or a few words." |
| Find bar | Open | The field with "Find in this page" (or "in this note", "in this entry"), "3 of 12", **Previous**, **Next**, **Go to**, **Close** |
| | None | "No matches" |
| | A match in a hidden part | The part opens, as a tab or a fold, before it scrolls |
| | Read out | "3 of 12" with the match's excerpt and its heading or label as it changes, politely |
| Page header (phone) | Find | A **Find** button, and **Find in page** in the page menu |
| Mentioned without a link | The list | "Mentioned without a link" with the count, each source page with its places, **Link** on each a writer may link, **Link all** above |
| | Empty | "No plain mentions of Mira Vell. Text that names this page without a link shows here." |
| | A real name | **Link all** leaves it out: "3 places use the real name. Link them one at a time." Its own **Link** asks first: "Players may have read Mira Vell here. Seeing it change to The Harbormaster can tell them who she is." with **Link anyway** and **Cancel** |
| | Undo after a rewrite | "This can't be undone now, since the page changed." |
| | Linked | "Linked 12 places." with **Undo** for 10 seconds |
| | Changed | "This text changed, so it wasn't linked. The list is up to date now." |
| | Read only | No **Link**, and for a Viewer no **Link all** |
| Shortcut sheet | Title | "Keyboard shortcuts", a narrow card on a laptop and the whole screen on a phone |

The shortcut sheet lists, in sections, with `⌘` and `⌥` on a Mac and Ctrl and Alt elsewhere:

| Section | Keys | Does |
| --- | --- | --- |
| Anywhere | `⌘K`, or `/` outside a text field | Open the jump box |
| | `⌘F` | Find in this page or note, and again for the browser's find |
| | `?` outside a text field | Keyboard shortcuts |
| Jump box | Up, Down | Move through results |
| | Enter | Open |
| | `⌘Enter` | Open beside (from milestone 7) |
| | `⌘⇧Enter` | Show all results |
| | Escape | Close |
| Find | Enter, Shift+Enter, `⌘G`, `⌘⇧G` | Next and previous match |
| | `⌘Enter` | Go to the match |
| | Escape | Close and go back |
| Editor | `/` | Blocks |
| | `@`, `[[` | Link a page |
| | `⌘B`, `⌘I` | Bold, italic |
| | `⌘Z`, `⌘⇧Z` | Undo, redo your own edits |
| Pages | `⌘`-click a link | Open beside (from milestone 7) |

## Appendix D. Error codes

| Code | Status | When |
| --- | --- | --- |
| `bad_request` | 400 | Milestone 1's, for a body past Appendix B's bounds |
| `rate_limited` | 429 | Milestone 1's, with `limit: "search:queries"` past 600 search requests a minute in one session |
| `previewing` | 400 | Milestone 4's, for the link and unlink routes under the preview header |
| `not_found` | 404 | Milestone 3's, for the unlinked routes on a page the asker cannot read |
| `search_card_stale` | 500 | A transaction left a card stale at commit, SQLSTATE `23514`: a bug in a write path, logged by its constraint's name and never retried |
| none | 500 | A write definer refused the asker's right, SQLSTATE `42501`, or a word, `22023`: a bug in a write path, logged by its SQLSTATE and never retried |

A place's own refusals travel in its result, `why` in Appendix B: `changed`, `read_only`, `gone`, a link's `real_name` and an unlink's `over`, milestone 3's `page_too_big` and `invalid_body`, and milestone 5's `busy`.

## Appendix E. Log lines

| Line | Fields | When |
| --- | --- | --- |
| `search index built` | campaign ID, version, pages, passages, cards, ms | The background build finishes a campaign |
| `search build waiting` | campaign ID, sources waiting | A build left sources no current member reads, at most once a campaign a start |
| `disk low` | free bytes, the stop's bytes | A reading of milestone 3's free-disk stop first finds the disk under it, then once an hour while it stays there, so the operator learns that page writes, the build and large narrowings wait (section 7) |
| `mentions linked` | campaign ID, target page ID, source page IDs, count | A **Link** or **Link all** stored |
| `mentions unlinked` | campaign ID, target page ID, count | An **Undo** stored |

Never in any line: the search's text, a snippet, a name, a place's words, a passage, a lexeme or a tag, which names an account by its number.

## Appendix F. The schema's security SQL

The whole of the milestone's SQL, as the lane ran it on Postgres 17.11 over milestone 4c's schema and main's `hoard_no_preview()`, with milestones 6, 7 and 7b's tables beneath it, then probed it as the app's role ([Appendix G](#appendix-g-measured-numbers)). Every definer sets `search_path = pg_catalog, public, pg_temp`, and the few plain helpers they call run under their caller's, every function names its tables with their schema and has `execute` revoked from PUBLIC, as milestone 2's catalog test requires, every definer that writes, or calls one that does, tests `public.hoard_no_preview()` before it writes anything, and part 5 grants the app's role exactly what it runs. Every statement applies twice. Section 1 shows the tables with the long checks shortened, and this appendix holds them whole.

```sql
-- Appendix F, part 1: the tables, after milestones 6, 7 and 7b's.
alter table campaigns add column if not exists search_no bigint generated always as identity unique;  -- the campaign's short name in keys
alter table users add column if not exists search_no bigint generated always as identity unique;      -- an account's, for its own items

-- One row for each source: a page (its cards, body and cover), a secret, a true value (its card and cover), a note, a log
-- entry, a pin and a path, made with the source by trigger, or by a write definer that finds none. Every read definer
-- tests, for every entry it keeps, the tags of its source's row and of the row of the page it depends on, both as
-- they stand at that moment, so an entry's own tags, and a part's tags after its page changed, are only lookup keys
-- and may lag (D-261222-449, D-261223-56).
create table if not exists search_sources (
  id bigint generated always as identity primary key,
  campaign_id uuid not null references campaigns on delete cascade,
  page_id uuid,                                          -- null for a note, as in search_passages
  part text not null,
  secret_id uuid, value_id uuid, note_id uuid, entry_id uuid, pin_id uuid, path_id uuid,
  tags text[] not null default '{}',                     -- who reaches it, set by the schema alone (section 5.4)
  version int not null default 0,                        -- the index version the build last wrote it at
  queued_at timestamptz,                                 -- some entry lags its tags, or a change the schema made emptied keys
  failed boolean not null default false,                 -- its last rebuild failed, so it waits behind the others
  waiting boolean not null default false,                -- no current member reads it, so it waits for one who does
  withheld boolean not null default false,               -- its entries carry no reader keys: the campaign's count had no room,
                                                         -- or an entry's keys would pass a tsvector's size
  reweigh boolean not null default false,                -- while withheld, its words or entries changed, so the giving back
                                                         -- weighs it again whatever the room
  constraint search_sources_part check (case part
    when 'page' then page_id is not null and num_nonnulls(secret_id, value_id, note_id, entry_id, pin_id, path_id) = 0
    when 'secret' then page_id is not null and secret_id is not null and num_nonnulls(value_id, note_id, entry_id, pin_id, path_id) = 0
    when 'value' then page_id is not null and value_id is not null and num_nonnulls(secret_id, note_id, entry_id, pin_id, path_id) = 0
    when 'note' then page_id is null and note_id is not null and num_nonnulls(secret_id, value_id, entry_id, pin_id, path_id) = 0
    when 'log' then page_id is not null and entry_id is not null and num_nonnulls(secret_id, value_id, note_id, pin_id, path_id) = 0
    when 'pin' then page_id is not null and pin_id is not null and num_nonnulls(secret_id, value_id, note_id, entry_id, path_id) = 0
    when 'path' then page_id is not null and path_id is not null and num_nonnulls(secret_id, value_id, note_id, entry_id, pin_id) = 0
    else false end),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (page_id, secret_id) references page_secrets (page_id, id) on delete cascade,
  foreign key (page_id, value_id) references page_true_values (page_id, id) on delete cascade,
  foreign key (note_id) references page_notes on delete cascade,
  foreign key (page_id, entry_id) references session_log (page_id, id) on delete cascade,
  foreign key (pin_id) references map_pins on delete cascade,
  foreign key (path_id) references map_paths on delete cascade);
-- A key that only one part sets is indexed where it is set, so the foreign key's own delete uses the index.
create unique index if not exists search_sources_of_page on search_sources (page_id) where part = 'page';
create unique index if not exists search_sources_of_secret on search_sources (page_id, secret_id) where part = 'secret';
create unique index if not exists search_sources_of_value on search_sources (page_id, value_id) where part = 'value';
create unique index if not exists search_sources_of_note on search_sources (note_id) where note_id is not null;
create unique index if not exists search_sources_of_entry on search_sources (page_id, entry_id) where part = 'log';
create unique index if not exists search_sources_of_pin on search_sources (pin_id) where pin_id is not null;
create unique index if not exists search_sources_of_path on search_sources (path_id) where path_id is not null;
create index if not exists search_sources_page on search_sources (page_id, id);
-- The upgrade's walk of notes with no page, by campaign and ID: milestone 6 keeps a note when its page goes.
create index if not exists search_notes_without_page on page_notes (campaign_id, id) where page_id is null;

-- A page whose change of audience, readers, owner or trash, or whose deletion, left the sources that depend on it with
-- their old tags, with the cursor of the build's batches: the sources on the page, then its notes, then the pins on
-- other maps that link it, and for a deleted page the pins that lost it. No read waits for it: every read tests the
-- page's own source row as it stands. Its last batch deletes it. It has no key to the page, so a deleted page's row
-- outlives the page until its lost pins are set.
create table if not exists search_queued_pages (
  campaign_id uuid not null references campaigns on delete cascade,
  page_id uuid primary key,
  step text not null default 'on page' check (step in ('on page', 'notes', 'pins linking', 'pins lost')),
  after_source bigint,                                   -- the last source ID retagged, while the step is 'on page'
  after_item uuid,                                       -- the last note or pin ID retagged in the later steps
  changes int not null default 0,                        -- one more at each change, so a batch keeps a cursor no change reset
  queued_at timestamptz not null default now());
create index if not exists search_queued_pages_campaign on search_queued_pages (campaign_id, queued_at);
-- The batches' walk of the pins that link a page, by ID: milestone 7b's index on the target has no order by ID.
create index if not exists search_pins_linking on map_pins (target_id, id) where target_id is not null;
-- The walk of the pins whose target was deleted, by campaign and ID: their foreign key keeps no trace of the page.
create index if not exists search_pins_lost on map_pins (campaign_id, id) where target_id is null and had_target;
-- The build's queue: queued sources first, then those behind the index's version, a failed one last, none waiting.
create index if not exists search_sources_queued on search_sources (campaign_id, failed, queued_at) where queued_at is not null and not waiting;
create index if not exists search_sources_version on search_sources (campaign_id, version) where not waiting;
create index if not exists search_sources_waiting on search_sources (campaign_id) where waiting;
create index if not exists search_sources_withheld on search_sources (campaign_id, id) where withheld;
create index if not exists search_sources_reweigh on search_sources (campaign_id) where withheld and reweigh;
create index if not exists search_sources_tags on search_sources using gin (tags) with (fastupdate = off);  -- the policy's test
alter index search_sources_tags set (fastupdate = off);  -- no pending list, so a hidden retag adds no pages to a read
-- The pages a viewer reads now, which every read definer works out once a statement from the pages' own rows.
create index if not exists search_sources_page_tags on search_sources using gin (tags) with (fastupdate = off) where part = 'page';
-- The own pins' owners whose right to a map every read definer tests, from the pins the viewer's tags meet.
create index if not exists search_sources_pin_tags on search_sources using gin (tags) with (fastupdate = off) where part = 'pin';

-- What names a page: its own card, with its title, Other names and type, a card for each other field with a public
-- value, and a card for each true value, which only that value's readers reach (D-261222-438).
create table if not exists search_cards (
  id bigint generated always as identity primary key,    -- what the search definers return
  campaign_id uuid not null,
  page_id uuid not null,
  source_id bigint not null references search_sources on delete cascade,  -- the page's, or the true value's
  part text not null check (part ~ '^[a-z_]{1,32}$'),   -- 'page' for the page's own card, else the field's key
  value_id uuid,                                         -- the true value's, null for the page's card and a public value's
  facts jsonb not null,                                  -- what ranking reads: names with their keys, type, fields, Status
  written_at timestamptz not null,                       -- its source's own time, which no change hidden from its readers moves
  lexemes text[] not null,                               -- untagged keys, made by hoard_search_put_cards() (section 5.1)
  tags text[] not null default '{}',                     -- lookup keys: its source's tags, copied by trigger
  stale boolean not null default false,                  -- the app changed its source and has not written it again yet
  check (part <> 'page' or value_id is null),
  unique nulls not distinct (page_id, part, value_id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade);
create index if not exists search_cards_source on search_cards (source_id);

-- What a document says: one passage a top-level block or a piece of a long one, each keyed by its own source.
create table if not exists search_passages (
  id bigint generated always as identity primary key,
  campaign_id uuid not null,
  page_id uuid,                                          -- null for a note's, whose page page_notes holds
  source_id bigint not null references search_sources on delete cascade,
  part text not null,
  secret_id uuid, value_id uuid, note_id uuid, entry_id uuid, pin_id uuid, path_id uuid,  -- its source, one for each part that has one
  block int not null check (block >= 0),                 -- its index in its document, moved in place as blocks move
  piece smallint not null default 0 check (piece >= 0),  -- 0, or the piece of a block past 1,000 code points
  kind text not null check (kind in ('heading', 'text', 'description')),
  heading int,                                           -- the block of the heading above it in the same document
  digest bytea not null check (length(digest) = 32),     -- SHA-256 of the block's JSON, labels included, and its piece
  dup smallint not null default 0 check (dup >= 0),      -- how many equal blocks come before it in its document
  written_at timestamptz not null,                       -- its source's own time when its words were written
  text text not null,                                    -- its words as stored, each mention left out and placed by marks
  marks jsonb not null,                                  -- [[at, handle, path]] for each mention and page link in it
  lexemes text[] not null,
  tags text[] not null default '{}',                     -- lookup keys: its source's tags, copied by trigger
  constraint search_passages_part check (case part
    when 'body' then page_id is not null and num_nonnulls(secret_id, value_id, note_id, entry_id, pin_id, path_id) = 0
    when 'cover' then page_id is not null and num_nonnulls(secret_id, value_id, note_id, entry_id, pin_id, path_id) = 0
    when 'secret' then page_id is not null and secret_id is not null and num_nonnulls(value_id, note_id, entry_id, pin_id, path_id) = 0
    when 'true_cover' then page_id is not null and value_id is not null and num_nonnulls(secret_id, note_id, entry_id, pin_id, path_id) = 0
    when 'note' then page_id is null and note_id is not null and num_nonnulls(secret_id, value_id, entry_id, pin_id, path_id) = 0
    when 'log' then page_id is not null and entry_id is not null and num_nonnulls(secret_id, value_id, note_id, pin_id, path_id) = 0
    when 'pin' then page_id is not null and pin_id is not null and num_nonnulls(secret_id, value_id, note_id, entry_id, path_id) = 0
    when 'path' then page_id is not null and path_id is not null and num_nonnulls(secret_id, value_id, note_id, entry_id, pin_id) = 0
    else false end),
  constraint search_passages_key unique (source_id, part, digest, dup)) with (fillfactor = 80);

-- The words of each mention as its source stores them, one row a passage and target, kept for the readers of the
-- passage who cannot open the target (D-261222-440). A strip deletes a target's rows and queues their sources.
create table if not exists search_labels (
  id bigint generated always as identity primary key,
  campaign_id uuid not null,
  passage_id bigint not null references search_passages on delete cascade,
  source_id bigint not null references search_sources on delete cascade,  -- its passage's, copied by trigger
  target uuid,                                           -- no foreign key, and null once the target is gone: its label still shows
  lexemes text[] not null,                               -- 'm' and the label's folded words
  tags text[] not null default '{}',                     -- lookup keys: its source's tags, copied by trigger
  unique nulls not distinct (passage_id, target));
create index if not exists search_labels_target on search_labels (target);
create index if not exists search_labels_source on search_labels (source_id);

-- The index's keys, an expression of each row's tags and lexemes (D-261222-435). It comes before the GIN indexes.
create or replace function hoard_search_terms(tags text[], lexemes text[]) returns tsvector language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select array_to_tsvector(array(select distinct t || '/' || l from unnest(tags) t, unnest(lexemes) l)) $$;
create index if not exists search_cards_terms on search_cards using gin (hoard_search_terms(tags, lexemes)) with (fastupdate = off);
create index if not exists search_passages_terms on search_passages using gin (hoard_search_terms(tags, lexemes)) with (fastupdate = off);
create index if not exists search_labels_terms on search_labels using gin (hoard_search_terms(tags, lexemes)) with (fastupdate = off);

-- The index's version for a campaign, and its count of reader keys: for each entry, its reader keys past the first
-- times its words, summed (section 7). Only the holder of hoard_search_count_lock() changes the count. A writer who
-- misses that lock adds its change to search_count_owed, which the next holder adds in.
create table if not exists search_builds (
  campaign_id uuid primary key references campaigns on delete cascade,
  version int not null,                                  -- every source a current member reads is built at it
  built_at timestamptz not null default now(),
  reader_keys bigint not null default 0,                 -- the count, with search_count_owed's rows for the campaign
  regrant_room bigint,                                   -- the room the last giving back left while a source stayed withheld
  regrant_from bigint,                                   -- where a sweep of every withheld source stopped, null between sweeps
  regrant_to bigint);                                    -- the open sweep's last ID, the highest withheld one when it began
create table if not exists search_count_owed (
  campaign_id uuid not null references campaigns on delete cascade,
  delta bigint not null);
create index if not exists search_count_owed_campaign on search_count_owed (campaign_id);

```

```sql
-- Appendix F, part 2: who reaches an entry (section 5.4). Every function here runs as the schema's owner, sets its
-- search path with pg_temp last, and is not executable by PUBLIC.

-- A set of readers: everyone (`party`), the DMs with the Players a list names and a page's owner in any role (`dms`),
-- or one owner alone, in any role (`owner`), while a Player or DM (`chosen owner`) or while a DM (`dm owner`), or
-- nobody. Owning a page and standing in a list are kept apart, since a name in a list reads only while a Player and
-- an owner reads their own page in every role.
do $$ begin
  if not exists (select 1 from pg_type where typname = 'hoard_search_reach' and typnamespace = 'public'::regnamespace) then
    create type hoard_search_reach as (kind text, named uuid[], owner uuid);
  end if;
end $$;

-- Who reads a page under R, the trash left out, since search leaves the trash out. Nobody for a page that is gone. An
-- owned page's owner stands in its named readers too, so a DM's preview of them reads it as R's preview clause does.
create or replace function hoard_search_page_reach(c uuid, page uuid) returns hoard_search_reach language sql stable
  set search_path = pg_catalog, public, pg_temp as $$
  select coalesce((select case when p.trashed_at is not null then row('none', '{}', null)::public.hoard_search_reach
                               when p.audience = 'author' then row('owner', '{}', p.owner_id)::public.hoard_search_reach
                               when p.audience = 'party' then row('party', '{}', null)::public.hoard_search_reach
                               when p.audience = 'chosen'
                                 then row('dms', array_remove(p.readers || p.owner_id, null), p.owner_id)::public.hoard_search_reach
                               else row('dms', array_remove(array[p.owner_id], null), p.owner_id)::public.hoard_search_reach end
                     from public.pages p where p.campaign_id = c and p.id = page),
                  row('none', '{}', null)::public.hoard_search_reach) $$;

-- An item's own audience as a set of readers. Only me and `linked` are their callers' to read. This and the next two
-- are no definers and set no search_path, so a call costs little, and they run under the search_path of the definers
-- that call them. A retag of more than 20 sources calls them once for each distinct page, audience and reader list of
-- its parts of pages, not once a source.
create or replace function hoard_search_audience(audience text, readers uuid[]) returns hoard_search_reach language sql immutable as $$
  select case audience when 'party' then row('party', '{}'::uuid[], null::uuid)::public.hoard_search_reach
                       when 'dms' then row('dms', '{}'::uuid[], null::uuid)::public.hoard_search_reach
                       when 'chosen' then row('dms', readers, null::uuid)::public.hoard_search_reach
                       else row('none', '{}'::uuid[], null::uuid)::public.hoard_search_reach end $$;

-- How one owner reads a set: 3 in any role, 2 while a Player or DM, 1 while a DM, 0 not at all.
create or replace function hoard_search_level(x uuid, r hoard_search_reach) returns int language sql immutable as $$
  select case when r.kind = 'party' then 3
              when r.kind = 'dms' then case when r.owner = x then 3 when x = any(r.named) then 2 else 1 end
              when r.owner is distinct from x then 0
              when r.kind = 'owner' then 3 when r.kind = 'chosen owner' then 2 when r.kind = 'dm owner' then 1
              else 0 end $$;

-- Those who read both: a page's readers narrowed by an item's, or a pin's map's by its target's. One owner alone
-- reads both in the roles both allow (hoard_search_level()).
create or replace function hoard_search_meet(a hoard_search_reach, b hoard_search_reach) returns hoard_search_reach
  language sql immutable as $$
  select case
    when a.kind = 'none' or b.kind = 'none' then row('none', '{}'::uuid[], null::uuid)::public.hoard_search_reach
    when a.kind = 'party' then b
    when b.kind = 'party' then a
    when a.kind = 'dms' and b.kind = 'dms'
      then row('dms', array(select distinct x from unnest(a.named) x where x = any(b.named) order by x),
               case when a.owner = b.owner then a.owner end)::public.hoard_search_reach
    else (select row(case z.l when 3 then 'owner' when 2 then 'chosen owner' when 1 then 'dm owner' else 'none' end, '{}'::uuid[],
                     case when z.l > 0 then z.x end)::public.hoard_search_reach
            from (select y.x, least(public.hoard_search_level(y.x, a), public.hoard_search_level(y.x, b)) as l
                    from (select case when a.kind = 'dms' then b.owner else a.owner end as x) y) z) end $$;

-- The tags of a set of readers, with an item's author or a page's owner, who reaches their own item outside its trash
-- in any role by their own `o`, since only a name in a list asks for the role Player. Each named reader has a tag of
-- their own, `r` (D-261224-1), so a viewer holds one such tag however many lists name them.
create or replace function hoard_search_tags_for(c uuid, r hoard_search_reach, author uuid default null) returns text[]
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  n text := (select x.search_no::text from public.campaigns x where x.id = c);
  t text[];
begin
  if not public.hoard_no_preview() then
    raise exception 'search tags are not worked out in a preview' using errcode = 'insufficient_privilege';
  end if;
  t := case r.kind
         when 'party' then array[n || '.p']
         when 'dms' then array[n || '.d']
                         || array(select n || '.r' || u.search_no from public.users u where u.id = any(r.named) order by u.search_no)
                         || case when r.owner is not null then array[n || '.o' || (select u.search_no from public.users u where u.id = r.owner)]
                                 else '{}'::text[] end
         when 'owner' then array[n || '.o' || (select u.search_no from public.users u where u.id = r.owner)]
         when 'chosen owner' then array[n || '.c' || (select u.search_no from public.users u where u.id = r.owner)]
         when 'dm owner' then array[n || '.m' || (select u.search_no from public.users u where u.id = r.owner)]
         else '{}'::text[] end;
  if author is not null and r.kind <> 'party' and not (r.kind in ('dms', 'owner') and author is not distinct from r.owner) then
    t := t || (n || '.o' || (select u.search_no from public.users u where u.id = author));
  end if;
  return t;
end $$;

-- A note (milestone 6's NR, the trash left out): its author always, and others as its page's readers narrowed by its
-- audience, with its author among the named readers only while they read the page, so a preview of them matches NR.
create or replace function hoard_search_note_tags(note uuid) returns text[] language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  n record;
  pr public.hoard_search_reach;
  r public.hoard_search_reach;
begin
  if not public.hoard_no_preview() then
    raise exception 'search tags are not worked out in a preview' using errcode = 'insufficient_privilege';
  end if;
  select x.campaign_id, x.page_id, x.author_id, x.audience, x.readers, x.trashed_at into n from public.page_notes x where x.id = note;
  if not found then return null; end if;
  if n.trashed_at is not null then return '{}'; end if;
  if n.audience = 'author' then return public.hoard_search_tags_for(n.campaign_id, row('none', '{}', null)::public.hoard_search_reach, n.author_id); end if;
  pr := public.hoard_search_page_reach(n.campaign_id, n.page_id);
  r := public.hoard_search_meet(pr, public.hoard_search_audience(n.audience, n.readers));
  if n.author_id is not null and r.kind = 'dms' and (pr.kind = 'party' or n.author_id = any(pr.named)) then
    r := row('dms', array(select distinct x from unnest(r.named || n.author_id) x order by x), r.owner)::public.hoard_search_reach;
  end if;
  return public.hoard_search_tags_for(n.campaign_id, r, n.author_id);
end $$;

-- Whether an own pin's owner reads its map by their role now, as milestone 7b's P has it: their own map, a DM's on a
-- map that is not only me, a Player's, Viewer's or departed seat's on a party map, a named Player's on a chosen one.
create or replace function hoard_search_owner_reads_map(owner uuid, map uuid) returns boolean language sql stable as $$
  select exists (
    select 1 from public.pages p
      left join public.campaign_members cm on cm.campaign_id = p.campaign_id and cm.account_id = owner
     where p.id = map
       and (p.owner_id = owner or (cm.role = 'dm' and p.audience <> 'author')
            or (p.audience = 'party' and (cm.role in ('player', 'viewer') or exists (
                  select 1 from public.page_owner_departures d where d.campaign_id = p.campaign_id and d.account_id = owner)))
            or (p.audience = 'chosen' and cm.role = 'player' and owner = any(p.readers)))) $$;

-- The owners who read the maps they hold their own pins on, among the pins whose source rows the viewer's tags meet,
-- which every read definer works out once a statement as a hashed set: a function called for each of 10,000 pins took
-- six times as long as the search (Appendix G). It starts from the viewer's own pin sources, never from the campaign's
-- pins, so its work follows the entries the viewer reads (section 5.12), and it asks the rule once a distinct owner and
-- map. Like hoard_search_audience(), it is no definer, so Postgres can inline it.
create or replace function hoard_search_pins_staying(vt text[]) returns table (owner_id uuid, page_id uuid) language sql stable as $$
  select k.owner_id, k.page_id
    from (select distinct m.owner_id, m.page_id
            from public.search_sources s join public.map_pins m on m.id = s.pin_id
           where s.part = 'pin' and s.tags && vt and m.owner_id is not null
          offset 0) k  -- keeps the rule's test above the distinct: pushed into the scan, it ran for each of 10,000 pins
   where public.hoard_search_owner_reads_map(k.owner_id, k.page_id) $$;

-- A pin under milestone 7b's P: nobody while its map is in the trash, and for an own pin nobody but while its owner
-- reads the map by their role now, as the map's rule has it (the owner's own map, or a DM's on a map that is not only
-- me, a Player's, Viewer's or departed seat's on a party map, a named Player's on a chosen one). Then its writers, the
-- DMs for a DM pin and its owner for an own pin, and everyone else who reads the map, its target when it had one, and
-- its audience, `linked` meaning the readers of both pages. The owner joins the audience before the target is met, so
-- a DM's preview of them reads the pin only where they read its target, as P's preview clause has it.
create or replace function hoard_search_pin_tags(pin uuid) returns text[] language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  m record;
  mr public.hoard_search_reach;
  r public.hoard_search_reach;
  t text[];
  n text;
begin
  if not public.hoard_no_preview() then
    raise exception 'search tags are not worked out in a preview' using errcode = 'insufficient_privilege';
  end if;
  select x.campaign_id, x.page_id, x.owner_id, x.audience, x.readers, x.target_id, x.had_target into m from public.map_pins x where x.id = pin;
  if not found then return null; end if;
  mr := public.hoard_search_page_reach(m.campaign_id, m.page_id);
  if mr.kind = 'none' then return '{}'; end if;
  -- The map is out of the trash here, so P's clauses on the trash and a take-down hold.
  if m.owner_id is not null and not public.hoard_search_owner_reads_map(m.owner_id, m.page_id) then
    return '{}';
  end if;
  r := public.hoard_search_meet(mr, case m.audience
         when 'linked' then row('party', '{}'::uuid[], null::uuid)::public.hoard_search_reach
         when 'party' then row('party', '{}'::uuid[], null::uuid)::public.hoard_search_reach
         when 'chosen' then row('dms', array_remove(m.readers || m.owner_id, null), null::uuid)::public.hoard_search_reach
         when 'dms' then row('dms', array_remove(array[m.owner_id], null), null::uuid)::public.hoard_search_reach
         else row('none', '{}'::uuid[], null::uuid)::public.hoard_search_reach end);
  if m.had_target then
    r := case when m.target_id is null then row('none', '{}'::uuid[], null::uuid)::public.hoard_search_reach
              else public.hoard_search_meet(r, public.hoard_search_page_reach(m.campaign_id, m.target_id)) end;
  end if;
  t := public.hoard_search_tags_for(m.campaign_id, r, m.owner_id);
  n := (select x.search_no::text from public.campaigns x where x.id = m.campaign_id);
  if m.owner_id is null and mr.kind in ('party', 'dms') and not (n || '.d') = any(t) then
    t := array[n || '.d'] || t;
  end if;
  return t;
end $$;

-- The viewer's tags, from the functions the content policies read: a DM `d` and `p`, a Player `p` and their own `r`,
-- a Viewer `p` alone, a DM's preview of a Player that Player's `p` and `r`, the party's preview `p` alone, and with no
-- preview the member's own `o`, `c` too for a Player or DM and `m` too for a DM. So a viewer holds at most five tags.
-- `r` asks for the role Player now, as `chosen` does, so a name a list still holds after a leave or a change of role
-- answers nobody.
create or replace function hoard_search_tags() returns text[] language sql stable security definer
  set search_path = pg_catalog, public, pg_temp as $$
  select coalesce((
    select case when k.r is null then '{}'::text[] else
             (case when k.r = 'dm' then array[k.n || '.d'] else '{}'::text[] end)
             || array[k.n || '.p']
             || (case when k.r is distinct from 'player' or k.v is null then '{}'::text[]
                      else array(select k.n || '.r' || u.search_no from public.users u where u.id = k.v) end)
             || (case when public.hoard_preview() <> '' then '{}'::text[]
                      else array(select k.n || x || u.search_no from public.users u,
                                        unnest(case k.r when 'dm' then array['.o', '.c', '.m'] when 'player' then array['.o', '.c']
                                                        else array['.o'] end) x
                                  where u.id = public.hoard_account_id()) end) end
      from (select c.id as c, c.search_no::text as n, public.hoard_viewer_role() as r, public.hoard_viewer_id() as v
              from public.campaigns c where c.id = public.hoard_campaign_id()) k), '{}'::text[]) $$;

-- The pages whose own source row these tags reach, the pages a viewer reads now. Each read definer asks it once a
-- statement and keeps the answer as a hashed set, through the partial index on the pages' rows.
create or replace function hoard_search_pages_reached(vt text[]) returns setof uuid language sql stable as $$
  select r.page_id from public.search_sources r where r.part = 'page' and r.tags && vt $$;

-- The viewer's own account, or null in a preview, which has no own items: whose notes and pins a test lets them keep.
create or replace function hoard_search_me() returns uuid language sql stable as $$
  select case when public.hoard_preview() = '' then public.hoard_account_id() end $$;

-- Whether these tags are a DM's, who reads a DM pin whatever its target.
create or replace function hoard_search_dm(vt text[]) returns boolean language sql immutable as $$
  select exists (select 1 from unnest(vt) d where d like '%.d') $$;

-- The query for names by a match inside a word (from 3 letters, every trigram under one tag) or a typo (from 4, any
-- typo key), under the viewer's tags, or null when no word has 3 letters.
create or replace function hoard_search_typo_query(words text[], vt text[]) returns tsquery language plpgsql immutable
  set search_path = pg_catalog, public, pg_temp as $$
declare
  parts text[] := '{}';
  wd text;
begin
  foreach wd in array words loop
    wd := public.hoard_search_word(wd);
    if length(wd) >= 3 then
      parts := parts || array(select '(' || (select string_agg(quote_literal(t || '/' || g), ' & ')
                                               from public.hoard_search_query_grams(wd) g) || ')' from unnest(vt) t);
    end if;
    if length(wd) >= 4 then
      parts := parts || array(select quote_literal(t || '/' || rtrim(d, '*')) || case when d like '%*' then ':*' else '' end
                                from unnest(vt) t, public.hoard_search_query_drops(wd) d);
    end if;
  end loop;
  return case when cardinality(parts) > 0 then array_to_string(parts, ' | ')::tsquery end;
end $$;

-- Which of these pages the viewer reads: those whose source row their tags reach, in order, at most 400 asked.
create or replace function hoard_search_reads(pages uuid[], vt text[]) returns uuid[] language plpgsql stable security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if cardinality(pages) > 400 then
    raise exception 'search pages refused' using errcode = 'program_limit_exceeded';
  end if;
  return coalesce((select array_agg(s.page_id order by s.page_id) from public.search_sources s
                    where s.part = 'page' and s.page_id = any(pages) and s.tags && vt), '{}');
end $$;

-- A source's current tags, from its own row and its page's (section 5.4). Null when the source is gone.
create or replace function hoard_search_source_tags(src public.search_sources) returns text[] language plpgsql volatile
  security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  c uuid := src.campaign_id;
begin
  if not public.hoard_no_preview() then
    raise exception 'search tags are not worked out in a preview' using errcode = 'insufficient_privilege';
  end if;
  return case src.part
    when 'page' then case when exists (select 1 from public.pages p where p.id = src.page_id)
                          then public.hoard_search_tags_for(c, public.hoard_search_page_reach(c, src.page_id)) end
    when 'secret' then (select public.hoard_search_tags_for(c, public.hoard_search_meet(
                                 public.hoard_search_page_reach(c, src.page_id), public.hoard_search_audience(x.audience, x.readers)))
                          from public.page_secrets x where x.page_id = src.page_id and x.id = src.secret_id)
    when 'value' then (select public.hoard_search_tags_for(c, public.hoard_search_meet(
                                public.hoard_search_page_reach(c, src.page_id), public.hoard_search_audience(x.audience, x.readers)))
                         from public.page_true_values x where x.page_id = src.page_id and x.id = src.value_id)
    when 'log' then (select public.hoard_search_tags_for(c, public.hoard_search_meet(
                              public.hoard_search_page_reach(c, src.page_id), public.hoard_search_audience(x.audience, x.readers)))
                       from public.session_log x where x.page_id = src.page_id and x.id = src.entry_id)
    when 'path' then (select public.hoard_search_tags_for(c, public.hoard_search_meet(
                               public.hoard_search_page_reach(c, src.page_id), public.hoard_search_audience(x.audience, x.readers)))
                        from public.map_paths x where x.id = src.path_id)
    when 'note' then public.hoard_search_note_tags(src.note_id)
    when 'pin' then public.hoard_search_pin_tags(src.pin_id) end;
end $$;

-- The current tags of these sources, set in place. A statement of at most 20 sources works each out alone through
-- hoard_search_source_tags(). A larger one works the parts of pages out in one statement: each distinct page's reach
-- once, each distinct page, audience and reader list met once, and the source rows updated together. The function forces a custom plan, so that statement is
-- planned for its own sources, as execute would plan it, and no execute is needed outside the trigger functions.
-- Notes and pins then take their own rules. No temporary table carries the steps, since a table the caller made first
-- under the same name would run its triggers as the schema's owner. A source whose tags change stops waiting, since it
-- may have a reader now. A withheld one stays withheld while its new tags hold a reader key, so its entries keep none
-- and the DMs stay told, and is marked to be weighed again, with the build's notice. One whose new tags hold no reader
-- key is no longer withheld (D-261224-1). It is queued in the same update, which holds its row. Its entries follow through hoard_search_source_retagged(),
-- which takes a source it retags in place out of the queue again, so a large narrowing writes each source row once.
-- Under the free-disk stop a change of more than 1,000 sources takes the server's narrowing lock before it writes
-- anything (hoard_search_narrowing_begins()).
create or replace function hoard_search_set_tags(ids bigint[]) returns void language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp set plan_cache_mode = force_custom_plan as $$
declare
  camps uuid[];
  c uuid;
begin
  -- A statement trigger fires in a preview too, after a statement the policies let change no row, and then hands over
  -- no source: that writes nothing, so it returns before the preview's refusal.
  if coalesce(cardinality(ids), 0) = 0 then return; end if;
  if not public.hoard_no_preview() then
    raise exception 'search tags are not set in a preview' using errcode = 'insufficient_privilege';
  end if;
  perform public.hoard_search_narrowing_begins(cardinality(ids));
  camps := array(select distinct s.campaign_id from unnest(ids) i(id) join public.search_sources s on s.id = i.id order by 1);
  foreach c in array camps loop
    perform pg_advisory_xact_lock_shared(public.hoard_campaign_lock(c));
  end loop;
  if cardinality(ids) <= 20 then
    update public.search_sources s set tags = t.tags, waiting = false,
           withheld = s.withheld and public.hoard_search_readers(t.tags) > 0,
           reweigh = s.withheld and public.hoard_search_readers(t.tags) > 0, queued_at = coalesce(s.queued_at, now())
      from (select x.id, coalesce(public.hoard_search_source_tags(x), '{}') as tags
              from public.search_sources x where x.id = any(ids)) t
     where s.id = t.id and s.tags is distinct from t.tags;
    perform pg_notify('hoard_search_queue', s.campaign_id::text)
       from public.search_sources s where s.id = any(ids) and s.withheld and s.reweigh;
    return;
  end if;
  with r as (
      select s.id, s.campaign_id as c, s.page_id,
             case when s.part = 'page' then 'page' else coalesce(x.audience, v.audience, e.audience, a.audience, '') end as aud,
             coalesce(x.readers, v.readers, e.readers, a.readers, '{}') as rd
        from unnest(ids) i(id)
        join public.search_sources s on s.id = i.id and s.part not in ('note', 'pin')
        left join public.page_secrets x on s.part = 'secret' and x.page_id = s.page_id and x.id = s.secret_id
        left join public.page_true_values v on s.part = 'value' and v.page_id = s.page_id and v.id = s.value_id
        left join public.session_log e on s.part = 'log' and e.page_id = s.page_id and e.id = s.entry_id
        left join public.map_paths a on s.part = 'path' and a.page_id = s.page_id and a.id = s.path_id),
    pg as (
      select d.c, d.page_id, public.hoard_search_page_reach(d.c, d.page_id) as pr from (select distinct r.c, r.page_id from r) d),
    met as (
      select d.c, d.page_id, d.aud, d.rd,
             case when d.aud = 'page' then pg.pr
                  when d.aud = '' then row('none', '{}'::uuid[], null::uuid)::public.hoard_search_reach
                  else public.hoard_search_meet(pg.pr, public.hoard_search_audience(d.aud, d.rd)) end as m
        from (select distinct r.c, r.page_id, r.aud, r.rd from r) d join pg on pg.c = d.c and pg.page_id = d.page_id),
    k as (
      select met.c, met.page_id, met.aud, met.rd, (met.m).kind as kind, (met.m).named as named, (met.m).owner as owner
        from met),
    t as (
      select r.id, case k.kind
               when 'party' then array[n.n || '.p']
               when 'dms' then array[n.n || '.d']
                               || array(select n.n || '.r' || x.search_no from public.users x where x.id = any(k.named)
                                         order by x.search_no)
                               || case when k.owner is null then '{}'::text[] else array[n.n || '.o' || u.search_no] end
               when 'owner' then array[n.n || '.o' || u.search_no]
               when 'chosen owner' then array[n.n || '.c' || u.search_no]
               when 'dm owner' then array[n.n || '.m' || u.search_no]
               else '{}'::text[] end as tags
        from r
        join k on k.c = r.c and k.page_id = r.page_id and k.aud = r.aud and k.rd = r.rd
        join (select z.id, z.search_no::text as n from public.campaigns z) n on n.id = r.c
        left join public.users u on u.id = k.owner)
    update public.search_sources s set tags = t.tags, waiting = false,
           withheld = s.withheld and public.hoard_search_readers(t.tags) > 0,
           reweigh = s.withheld and public.hoard_search_readers(t.tags) > 0, queued_at = coalesce(s.queued_at, now())
      from t where s.id = t.id and s.tags is distinct from t.tags;
  update public.search_sources s set tags = t.tags, waiting = false,
           withheld = s.withheld and public.hoard_search_readers(t.tags) > 0,
           reweigh = s.withheld and public.hoard_search_readers(t.tags) > 0, queued_at = coalesce(s.queued_at, now())
    from (select x.id, coalesce(case x.part when 'note' then public.hoard_search_note_tags(x.note_id)
                                            else public.hoard_search_pin_tags(x.pin_id) end, '{}') as tags
            from public.search_sources x where x.id = any(ids) and x.part in ('note', 'pin')) t
   where s.id = t.id and s.tags is distinct from t.tags;
  perform pg_notify('hoard_search_queue', s.campaign_id::text)
     from public.search_sources s where s.id = any(ids) and s.withheld and s.reweigh;
end $$;

-- A member's own tags, as hoard_search_tags() gives them to that member with no preview: whom the build reads a source
-- through, since a member reads a source exactly when these meet its tags.
create or replace function hoard_search_member_tags(c uuid, account uuid) returns text[] language sql stable security definer
  set search_path = pg_catalog, public, pg_temp as $$
  select (case when m.role = 'dm' then array[k.search_no || '.d'] else '{}'::text[] end)
         || array[k.search_no || '.p', k.search_no || '.o' || u.search_no]
         || (case when m.role in ('dm', 'player') then array[k.search_no || '.c' || u.search_no] else '{}'::text[] end)
         || (case when m.role = 'dm' then array[k.search_no || '.m' || u.search_no] else '{}'::text[] end)
         || (case when m.role = 'player' then array[k.search_no || '.r' || u.search_no] else '{}'::text[] end)
    from public.campaign_members m, public.users u, (select x.search_no::text as search_no from public.campaigns x where x.id = c) k
   where m.campaign_id = c and m.account_id = account and u.id = account $$;
```

```sql
-- Appendix F, part 3: source rows and their tags, the two write definers, keeping cards true, and the queue.

-- A source's row comes with the source, its tags from the source alone, whatever the insert sent. Later its tags change
-- only through hoard_search_set_tags(), which the retag triggers call, and nothing changes its key columns.
create or replace function hoard_search_source_set() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.search_sources'::regclass then
    raise exception 'hoard_search_source_set() runs only on search_sources' using errcode = 'insufficient_privilege';
  end if;
  if tg_op = 'UPDATE' then
    raise exception 'a search source''s key is fixed' using errcode = 'insufficient_privilege';
  end if;
  new.tags := public.hoard_search_source_tags(new);
  if new.tags is null then
    raise exception 'search source gone' using errcode = 'foreign_key_violation';
  end if;
  return new;
end $$;
drop trigger if exists search_sources_set on search_sources;
create trigger search_sources_set before insert or update of part, page_id, secret_id, value_id, note_id, entry_id, pin_id, path_id
  on search_sources for each row execute function hoard_search_source_set();

-- Each source's row, made as the source is. A write definer an earlier trigger of the same insert calls may have made
-- it first, as a true value's card does, so the row is kept when it exists.
create or replace function hoard_search_source_made() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid = 'public.pages'::regclass then
    insert into public.search_sources (campaign_id, page_id, part) values (new.campaign_id, new.id, 'page') on conflict do nothing;
  elsif tg_relid = 'public.page_secrets'::regclass then
    insert into public.search_sources (campaign_id, page_id, part, secret_id) values (new.campaign_id, new.page_id, 'secret', new.id) on conflict do nothing;
  elsif tg_relid = 'public.page_true_values'::regclass then
    insert into public.search_sources (campaign_id, page_id, part, value_id) values (new.campaign_id, new.page_id, 'value', new.id) on conflict do nothing;
  elsif tg_relid = 'public.page_notes'::regclass then
    insert into public.search_sources (campaign_id, part, note_id) values (new.campaign_id, 'note', new.id) on conflict do nothing;
  elsif tg_relid = 'public.session_log'::regclass then
    insert into public.search_sources (campaign_id, page_id, part, entry_id) values (new.campaign_id, new.page_id, 'log', new.id) on conflict do nothing;
  elsif tg_relid = 'public.map_pins'::regclass then
    insert into public.search_sources (campaign_id, page_id, part, pin_id) values (new.campaign_id, new.page_id, 'pin', new.id) on conflict do nothing;
  elsif tg_relid = 'public.map_paths'::regclass then
    insert into public.search_sources (campaign_id, page_id, part, path_id) values (new.campaign_id, new.page_id, 'path', new.id) on conflict do nothing;
  else
    raise exception 'hoard_search_source_made() runs only on the index''s sources' using errcode = 'insufficient_privilege';
  end if;
  return null;
end $$;
create or replace trigger pages_search_source after insert on pages for each row execute function hoard_search_source_made();
create or replace trigger secrets_search_source after insert on page_secrets for each row execute function hoard_search_source_made();
create or replace trigger true_values_search_source after insert on page_true_values for each row execute function hoard_search_source_made();
create or replace trigger notes_search_source after insert on page_notes for each row execute function hoard_search_source_made();
create or replace trigger log_search_source after insert on session_log for each row execute function hoard_search_source_made();
create or replace trigger pins_search_source after insert on map_pins for each row execute function hoard_search_source_made();
create or replace trigger paths_search_source after insert on map_paths for each row execute function hoard_search_source_made();

-- A source's row for a write definer: found, or made when the source came before the schema did, as after an upgrade
-- the build has not reached, so no save waits for the build. A source that does not exist fails its foreign key. The
-- row is locked before the definer writes any entry (`for no key update`), so writers of one source, the build's
-- among them, come one after another: two that make the same missing card meet no duplicate key, and the marks on the
-- row change only under its lock (section 6).
create or replace function hoard_search_source_id(c uuid, page uuid, part text, item uuid) returns bigint
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  src bigint;
begin
  if c is null or not public.hoard_no_preview() then
    raise exception 'search source refused' using errcode = 'insufficient_privilege';
  end if;
  for i in 1 .. 2 loop
    src := case part
      when 'page' then (select s.id from public.search_sources s where s.part = 'page' and s.page_id = page)
      when 'secret' then (select s.id from public.search_sources s where s.part = 'secret' and s.secret_id = item and s.page_id = page)
      when 'value' then (select s.id from public.search_sources s where s.part = 'value' and s.value_id = item and s.page_id = page)
      when 'note' then (select s.id from public.search_sources s where s.note_id = item)
      when 'log' then (select s.id from public.search_sources s where s.part = 'log' and s.entry_id = item and s.page_id = page)
      when 'pin' then (select s.id from public.search_sources s where s.pin_id = item and s.page_id = page)
      when 'path' then (select s.id from public.search_sources s where s.path_id = item and s.page_id = page) end;
    exit when src is not null or i = 2;
    insert into public.search_sources (campaign_id, page_id, part, secret_id, value_id, note_id, entry_id, pin_id, path_id)
    values (c, case when part = 'note' then null else page end, part,
            case when part = 'secret' then item end, case when part = 'value' then item end, case when part = 'note' then item end,
            case when part = 'log' then item end, case when part = 'pin' then item end, case when part = 'path' then item end)
    on conflict do nothing;
  end loop;
  perform 1 from public.search_sources s where s.id = src for no key update;
  return src;
end $$;

-- A campaign's count of reader keys (section 7): for each entry, its reader keys past the first times its words. Its
-- lock is only ever tried, never waited for, by the app's writers, so it joins no lock order. A writer who misses it
-- keeps its entry's keys and adds its change to search_count_owed, which the next holder adds in, so a missed lock
-- hides nothing and only such a writer's own change goes unchecked against the allowance.
create or replace function hoard_search_count_lock(c uuid) returns bigint language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select ('x' || encode(substr(sha256(convert_to('raccoon-hoard search reader keys ' || c::text, 'UTF8')), 1, 8), 'hex'))::bit(64)::bigint $$;

-- How many reader keys some tags hold, and what the count holds of an entry.
create or replace function hoard_search_readers(tags text[]) returns int language sql immutable as $$
  select count(*)::int from unnest(tags) t where t ~ '\.r[0-9]+$' $$;
create or replace function hoard_search_charge(tags text[], lexemes text[]) returns bigint language sql immutable as $$
  select greatest(public.hoard_search_readers(tags) - 1, 0)::bigint * coalesce(cardinality(lexemes), 0) $$;
create or replace function hoard_search_unread(tags text[]) returns text[] language sql immutable as $$
  select array(select t from unnest(tags) with ordinality u(t, i) where t !~ '\.r[0-9]+$' order by i) $$;
-- The bytes of an entry's keys, each tag, a slash and each word, which a tsvector holds below 1 MiB. Tags and words are
-- each distinct and hold no slash, so this is the vector's own length, worked out before the vector is made.
create or replace function hoard_search_key_bytes(tags text[], lexemes text[]) returns bigint language sql immutable as $$
  select coalesce(cardinality(lexemes), 0)::bigint * ((select coalesce(sum(octet_length(t)), 0) from unnest(tags) t) + coalesce(cardinality(tags), 0))
         + coalesce(cardinality(tags), 0)::bigint * (select coalesce(sum(octet_length(l)), 0) from unnest(lexemes) l) $$;

-- The allowance, SEARCH_READER_KEYS, which the schema's end stores on this function from the server's setting.
create or replace function hoard_search_allowance() returns bigint language sql stable
  set search_path = pg_catalog, public, pg_temp as $$
  select coalesce(nullif(current_setting('hoard.search_reader_keys', true), ''), '1000000000')::bigint $$;

-- Takes the campaign's count lock if it is free and adds in what writers who missed it owe. True while held.
create or replace function hoard_search_count_take(c uuid) returns boolean language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  owed bigint;
begin
  if not public.hoard_no_preview() then
    raise exception 'search counts nothing in a preview' using errcode = 'insufficient_privilege';
  end if;
  if current_setting('hoard.search_count_held', true) = c::text then
    return true;
  end if;
  if not pg_try_advisory_xact_lock(public.hoard_search_count_lock(c)) then
    return false;
  end if;
  with d as (delete from public.search_count_owed o where o.campaign_id = c returning o.delta)
  select coalesce(sum(d.delta), 0) into owed from d;
  insert into public.search_builds as b (campaign_id, version, reader_keys) values (c, 0, owed)
    on conflict (campaign_id) do update set reader_keys = b.reader_keys + excluded.reader_keys;
  perform set_config('hoard.search_count_held', c::text, true);
  return true;
end $$;

-- Changes the count by an entry's change, under the lock when it is free and in search_count_owed when it is not.
-- False when the lock was held and the change would pass the allowance, which changes nothing. Room that comes back
-- sends the build's notice, and the walk records the new room, so it does not loop. A writer that misses the lock and
-- owes freed keys sends it always: the lock's holder may be a store withholding a source this writer cannot see yet,
-- whose giving back after its commit counts without the owed change and rests. A writer that holds the lock sends it
-- while a source is withheld, asked only once the lock is held, so a source withheld before is seen and a store that
-- withholds one after reads the new count. Neither asks for a room recorded, so the first giving back hears it too.
create or replace function hoard_search_count(c uuid, delta bigint) returns boolean language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not public.hoard_no_preview() then
    raise exception 'search counts nothing in a preview' using errcode = 'insufficient_privilege';
  end if;
  if delta = 0 then return true; end if;
  if not public.hoard_search_count_take(c) then
    insert into public.search_count_owed (campaign_id, delta) values (c, delta);
    if delta < 0 then
      perform pg_notify('hoard_search_queue', c::text);
    end if;
    return true;
  end if;
  if delta > 0 and (select b.reader_keys from public.search_builds b where b.campaign_id = c) + delta > public.hoard_search_allowance() then
    return false;
  end if;
  update public.search_builds set reader_keys = reader_keys + delta where campaign_id = c;
  if delta < 0 and exists (select 1 from public.search_sources s where s.campaign_id = c and s.withheld) then
    perform pg_notify('hoard_search_queue', c::text);
  end if;
  return true;
end $$;

-- An entry's tags are its source's, copied when it is written, when its words are written again and when it is
-- retagged, so new words never land under a lagging key. A stale card has none. Its reader keys (D-261224-1) go:
-- - while its source is withheld. A new entry or new words of such a source mark it to be weighed again, written
--   once a transaction: a mark this transaction wrote, as the row's xmin tells, holds the row to its commit, and one
--   another transaction set is written again, so the change holds the source's row by its own write whatever path
--   made it. Inside a savepoint the test fails safe and writes again.
--   The giving back clears the mark under that row's lock before it measures, so it either waits for the change and
--   measures it, or came first, and the change marks the row again after it.
-- - when its keys with them would pass 900,000 bytes, short of a tsvector's 1 MiB, which marks its source withheld
--   and to be weighed again and queues it, so no write fails for its size.
-- - for new words past the transaction's 100,000 reader keys, whose source is then queued, while a retag past them keeps
--   the entry's old tags as lagging keys, so the build's steps write the rest. A transaction's first entry is written
--   whole, so an entry larger than the budget still gets its keys and the queue never turns on it.
-- - past the allowance, which marks its source withheld and to be weighed again and queues it anew, so its other
--   entries lose theirs too, and the giving back weighs it at its next turn whatever room its last walk left.
-- Each place that queues a source or marks it sends the build's notice, as hoard_search_queue() does. The writer holds
-- the source's row already (hoard_search_source_id(), the retag and the build each take it first).
create or replace function hoard_search_entry_tags() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  src record;
  was bigint := 0;
  charge bigint;
  n int;
  done bigint;
  written bigint;
begin
  if tg_relid = 'public.search_labels'::regclass then
    new.source_id := (select s.source_id from public.search_passages s where s.id = new.passage_id);
  elsif tg_relid not in ('public.search_passages'::regclass, 'public.search_cards'::regclass) then
    raise exception 'hoard_search_entry_tags() runs only on the index''s tables' using errcode = 'insufficient_privilege';
  end if;
  select x.tags, x.withheld, x.reweigh into src from public.search_sources x where x.id = new.source_id;
  new.tags := src.tags;
  if new.tags is null then
    raise exception 'search entry without its source' using errcode = 'foreign_key_violation';
  end if;
  if tg_relid = 'public.search_cards'::regclass then
    if new.stale then
      new.tags := '{}';
    end if;
  end if;
  if tg_op = 'UPDATE' then
    was := public.hoard_search_charge(old.tags, old.lexemes);
  end if;
  n := public.hoard_search_readers(new.tags);
  if n > 0 and src.withheld then
    new.tags := public.hoard_search_unread(new.tags);
    if tg_op = 'INSERT' or new.lexemes is distinct from old.lexemes then
      update public.search_sources set reweigh = true where id = new.source_id and withheld
         and not exists (select 1 from public.search_sources q
                          where q.id = new.source_id and q.reweigh and q.xmin = pg_current_xact_id()::xid);
      perform pg_notify('hoard_search_queue', new.campaign_id::text);
    end if;
  elsif n > 0 and public.hoard_search_key_bytes(new.tags, new.lexemes) > 900000 then
    new.tags := public.hoard_search_unread(new.tags);
    update public.search_sources set withheld = true, reweigh = true, queued_at = clock_timestamp() where id = new.source_id;
    perform pg_notify('hoard_search_queue', new.campaign_id::text);
  elsif n > 0 and (tg_op = 'INSERT' or new.tags is distinct from old.tags or new.lexemes is distinct from old.lexemes) then
    done := coalesce(nullif(current_setting('hoard.search_reader_keys_written', true), ''), '0')::bigint;
    written := n::bigint * cardinality(new.lexemes);
    if done > 0 and done + written > 100000 then
      new.tags := case when tg_op = 'UPDATE' and new.lexemes is not distinct from old.lexemes then old.tags
                       else public.hoard_search_unread(new.tags) end;
      update public.search_sources set queued_at = clock_timestamp() where id = new.source_id;
      perform pg_notify('hoard_search_queue', new.campaign_id::text);
    else
      perform set_config('hoard.search_reader_keys_written', (done + written)::text, true);
    end if;
  end if;
  charge := public.hoard_search_charge(new.tags, new.lexemes);
  if not public.hoard_search_count(new.campaign_id, charge - was) then
    new.tags := public.hoard_search_unread(new.tags);
    perform public.hoard_search_count(new.campaign_id, -was);
    update public.search_sources set withheld = true, reweigh = true, queued_at = clock_timestamp() where id = new.source_id;
    perform pg_notify('hoard_search_queue', new.campaign_id::text);
  end if;
  return new;
end $$;
create or replace trigger search_passages_tags before insert or update of tags, source_id, lexemes on search_passages
  for each row execute function hoard_search_entry_tags();
create or replace trigger search_cards_tags before insert or update of tags, stale, source_id, lexemes on search_cards
  for each row execute function hoard_search_entry_tags();
create or replace trigger search_labels_tags before insert or update of tags, passage_id, lexemes on search_labels
  for each row execute function hoard_search_entry_tags();

-- An entry that goes takes its part of the count with it, but in a campaign that is itself going, and marks a withheld
-- source to be weighed again, since it may fit now, written once a transaction, as above, with the build's notice.
create or replace function hoard_search_entry_gone() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  was bigint := public.hoard_search_charge(old.tags, old.lexemes);
begin
  if was > 0 and exists (select 1 from public.campaigns c where c.id = old.campaign_id) then
    perform public.hoard_search_count(old.campaign_id, -was);
  end if;
  if exists (select 1 from public.search_sources x where x.id = old.source_id and x.withheld) then
    update public.search_sources set reweigh = true where id = old.source_id and withheld
       and not exists (select 1 from public.search_sources q
                        where q.id = old.source_id and q.reweigh and q.xmin = pg_current_xact_id()::xid);
    perform pg_notify('hoard_search_queue', old.campaign_id::text);
  end if;
  return null;
end $$;
create or replace trigger search_passages_gone after delete on search_passages for each row execute function hoard_search_entry_gone();
create or replace trigger search_cards_gone after delete on search_cards for each row execute function hoard_search_entry_gone();
create or replace trigger search_labels_gone after delete on search_labels for each row execute function hoard_search_entry_gone();

-- The entries of one source take its tags again, in place: no entry is written again, so each keeps its time.
create or replace function hoard_search_retag_entries(src bigint) returns bigint language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  n bigint;
  m bigint;
begin
  if not public.hoard_no_preview() then
    raise exception 'search entries are not retagged in a preview' using errcode = 'insufficient_privilege';
  end if;
  update public.search_passages set tags = '{}' where source_id = src;
  get diagnostics n = row_count;
  update public.search_cards set tags = '{}' where source_id = src;
  get diagnostics m = row_count;
  n := n + m;
  update public.search_labels set tags = '{}' where source_id = src;
  get diagnostics m = row_count;
  return n + m;
end $$;

-- The one lock for a large narrowing while the disk is low, the same for every campaign on the server.
create or replace function hoard_search_narrowing_lock() returns bigint language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select ('x' || encode(substr(sha256(convert_to('raccoon-hoard search narrowing', 'UTF8')), 1, 8), 'hex'))::bit(64)::bigint $$;

-- Where a narrowing begins to write: under the free-disk stop, a change of more than 1,000 sources takes the server's
-- narrowing lock before its first write, so such narrowings write into the disk's reserve one at a time
-- (D-261222-448). Above the stop it takes nothing.
create or replace function hoard_search_narrowing_begins(n bigint) returns void language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not public.hoard_no_preview() then
    raise exception 'search writes nothing in a preview' using errcode = 'insufficient_privilege';
  end if;
  if n > 1000 and coalesce(current_setting('hoard.disk_full', true), '') <> 'off' then
    perform pg_advisory_xact_lock(public.hoard_search_narrowing_lock());
  end if;
end $$;

-- After each statement that changes source rows' tags, their entries follow: in place, in the change's own transaction,
-- while the transaction has retagged at most 1,000 entries and written at most 100,000 reader keys and the disk is above
-- its stop, the rest keeping their old tags as lookup keys while their sources stay in the build's queue, with one
-- notice a campaign. A
-- lagging entry is found only by its old readers, and every definer keeps it only when its source's current tags reach
-- the viewer, so who loses access loses it at once, who keeps access keeps it, and only a new reader waits for the
-- build (D-261222-449). hoard.disk_full is 'off' only while the free-disk stop's last reading found room, so a
-- transaction that never set it retags nothing in place. Its queries of the transition tables run through execute, as
-- hoard_search_retag()'s do.
create or replace function hoard_search_source_retagged() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  done bigint := coalesce(nullif(regexp_replace(current_setting('hoard.search_retagged', true), '[^0-9]', '', 'g'), ''), '0')::bigint;
  room boolean := coalesce(current_setting('hoard.disk_full', true), '') = 'off';
  changed bigint[];
  camps uuid[];
  unqueued bigint[];
  fresh bigint[];
  kept bigint[] := '{}';
  used bigint;
begin
  if tg_relid is distinct from 'public.search_sources'::regclass then
    raise exception 'hoard_search_source_retagged() runs only on search_sources' using errcode = 'insufficient_privilege';
  end if;
  -- One join of the two transition tables, by hash, then plain arrays: the planner guesses a few rows for any filter
  -- on them, and a later join of one to search_sources by such a guess ran a nested loop of 2,000 by 5,000 rows.
  execute $q$select array_agg(n.id order by n.id), array_agg(distinct n.campaign_id),
                    array_agg(n.id) filter (where o.queued_at is null), array_agg(n.id) filter (where n.queued_at is null)
               from n join o on o.id = n.id where o.tags is distinct from n.tags$q$ into changed, camps, fresh, unqueued;
  if changed is null then
    return null;
  end if;
  if room and done < 1000 then
    -- The sources whose entries fit in the transaction's budget, in order, and every source with none, counted over
    -- the first 2,000 changed alone, so a large narrowing reads no more than the budget can use.
    with c as (select x.id from unnest(changed) x(id) order by x.id limit 2000),
    owed as (
      select c.id, (select count(*) from public.search_passages x where x.source_id = c.id)
                   + (select count(*) from public.search_cards x where x.source_id = c.id)
                   + (select count(*) from public.search_labels x where x.source_id = c.id) as k
        from c),
    run as (select owed.id, owed.k, sum(owed.k) over (order by owed.id) as r from owed)
    select array_agg(run.id order by run.id) filter (where done + run.r <= 1000 or run.k = 0),
           coalesce(max(run.r) filter (where done + run.r <= 1000), 0)
      into kept, used from run;
    kept := coalesce(kept, '{}');
    if used > 0 then
      update public.search_passages set tags = '{}' where source_id = any(kept);
      update public.search_cards set tags = '{}' where source_id = any(kept);
      update public.search_labels set tags = '{}' where source_id = any(kept);
      perform set_config('hoard.search_retagged', (done + used)::text, true);
    end if;
    -- hoard_search_set_tags() queued every source whose tags it changed, in the same update. A source retagged in place
    -- leaves the queue again unless it was queued before this change, or its entries passed the reader keys' budget.
    update public.search_sources s set queued_at = null
     where s.id = any(array(select x from unnest(kept) x intersect select y from unnest(fresh) y)) and s.queued_at <= now();
  end if;
  -- A source whose tags changed by another path than hoard_search_set_tags() is queued here.
  if unqueued is not null then
    update public.search_sources s set queued_at = now()
     where s.id = any(array(select x from unnest(unqueued) x except select y from unnest(kept) y));
  end if;
  if not room or cardinality(kept) < cardinality(changed) then
    perform pg_notify('hoard_search_queue', x::text) from unnest(camps) x;
  end if;
  return null;
end $$;
drop trigger if exists search_sources_retagged on search_sources;
create trigger search_sources_retagged after update on search_sources referencing old table as o new table as n
  for each statement execute function hoard_search_source_retagged();

-- One batch of a queued page: its next dependent sources by the queue's cursor, at most n, their tags set through
-- hoard_search_set_tags(), first the sources on the page, then its notes but those only their author reads, whose
-- tags never depend on the page, then the pins on other maps that link it, and for a page deleted since, the pins of
-- its campaign that lost their target. The queue's row is deleted with the last. Only the build runs it, as the
-- server's own work with no account in scope, a transaction each. It answers how many sources it retagged.
create or replace function hoard_search_retag_queued(page uuid, n int) returns int language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  h record;
  ids bigint[];
  items uuid[];
  done int := 0;
begin
  if not public.hoard_no_preview() or public.hoard_account_id() is not null then
    raise exception 'a queued page''s batches are the server''s own work' using errcode = 'insufficient_privilege';
  end if;
  if n not between 1 and 2000 then return 0; end if;
  -- A batch gives up after 100 ms on a lock, and the build runs it again after a pause, so a change that locks a row
  -- the batch holds meets no deadlock. It reads the queue's row without a lock and writes it last, only if no change
  -- came since, so a change of the page, which writes that row, is never undone by a batch and waits on one at most
  -- for its commit.
  perform set_config('lock_timeout', '100ms', true);
  perform public.hoard_search_narrowing_begins(n);
  select x.campaign_id, x.step, x.after_source, x.after_item, x.changes into h from public.search_queued_pages x where x.page_id = page;
  if not found then return 0; end if;
  -- A change's first batch takes the campaign's lock alone, as hoard_search_wake() does. Every page mutation holds it
  -- shared from its start to its commit (milestone 3's section 6), so a source made while the page changed, its tags
  -- worked out from the page as it was, has committed before the batch reads, and the batch sets it.
  if (h.step = 'on page' and h.after_source is null) or (h.step = 'pins lost' and h.after_item is null) then
    perform pg_advisory_xact_lock(public.hoard_campaign_lock(h.campaign_id));
    select x.campaign_id, x.step, x.after_source, x.after_item, x.changes into h from public.search_queued_pages x where x.page_id = page;
    if not found then return 0; end if;
  end if;
  loop
    if h.step = 'on page' then
      ids := array(select s.id from public.search_sources s where s.page_id = page and s.part <> 'page'
                      and s.id > coalesce(h.after_source, 0) order by s.id limit n - done);
      h.after_source := ids[cardinality(ids)];
    elsif h.step = 'notes' then
      items := array(select x.id from public.page_notes x where x.page_id = page and x.audience <> 'author'
                        and x.id > coalesce(h.after_item, '00000000-0000-0000-0000-000000000000') order by x.id limit n - done);
      ids := array(select s.id from public.search_sources s where s.note_id = any(items));
      h.after_item := items[cardinality(items)];
    elsif h.step = 'pins linking' then
      items := array(select m.id from public.map_pins m where m.target_id = page and m.page_id <> page
                        and m.id > coalesce(h.after_item, '00000000-0000-0000-0000-000000000000') order by m.id limit n - done);
      ids := array(select s.id from public.search_sources s where s.pin_id = any(items));
      h.after_item := items[cardinality(items)];
    else
      items := array(select m.id from public.map_pins m where m.campaign_id = h.campaign_id and m.target_id is null and m.had_target
                        and m.id > coalesce(h.after_item, '00000000-0000-0000-0000-000000000000') order by m.id limit n - done);
      ids := array(select s.id from public.search_sources s where s.pin_id = any(items));
      h.after_item := items[cardinality(items)];
    end if;
    perform public.hoard_search_set_tags(ids);
    done := done + greatest(cardinality(ids), cardinality(items));
    items := null;
    if done < n then
      if h.step in ('pins linking', 'pins lost') then
        delete from public.search_queued_pages x where x.page_id = page and x.changes = h.changes;
        return done;
      end if;
      h.step := case h.step when 'on page' then 'notes' else 'pins linking' end;
      h.after_source := null;
      h.after_item := null;
    else
      update public.search_queued_pages x set step = h.step, after_source = h.after_source, after_item = h.after_item
       where x.page_id = page and x.changes = h.changes;
      return done;
    end if;
  end loop;
end $$;

-- An audience change sets its sources' tags once a statement, in its own transaction: an item's change its own
-- source's, and a page's change its own source's alone. The page is queued, and the build sets the sources that
-- depend on it (hoard_search_retag_queued()), as it does the pins whose target a deletion took, which the foreign key
-- changed here. The statement's changed rows come from its transition tables, so a narrowing of thousands of sources
-- works their tags out together in hoard_search_set_tags(). A widening from Only me first deletes the label rows of
-- the item's own source alone, since milestone 6 relabels only the item's own mentions then, and queues that source so
-- the build adds the new ones. Each query of the transition tables runs through execute, so it is planned for this
-- statement's rows: a plan cached from a session's first, small statement joined a later narrowing's two transition
-- tables by a nested loop, whose time grows with the square of their rows (Appendix G).
create or replace function hoard_search_retag() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  ids bigint[];
  widened bigint[] := '{}';
  queued uuid[] := '{}';
  lost uuid[] := '{}';
begin
  if tg_relid = 'public.pages'::regclass then
    execute $q$select array(select s.id from n join o on o.id = n.id
                                     join public.search_sources s on s.part = 'page' and s.page_id = n.id
                                    where o.audience = 'author' and n.audience <> 'author')$q$ into widened;
    execute $q$select array(select n.id from n join o on o.id = n.id
                              where (o.audience, o.readers, o.owner_id, o.trashed_at)
                                    is distinct from (n.audience, n.readers, n.owner_id, n.trashed_at) order by n.id)$q$ into queued;
    ids := array(select s.id from public.search_sources s where s.part = 'page' and s.page_id = any(queued));
  elsif tg_relid = 'public.page_notes'::regclass then
    execute $q$select array(select s.id from n join o on o.id = n.id join public.search_sources s on s.note_id = n.id
                                    where o.audience = 'author' and n.audience <> 'author')$q$ into widened;
    execute $q$select array(select s.id from n join o on o.id = n.id join public.search_sources s on s.note_id = n.id
                                    where (o.audience, o.readers, o.author_id, o.trashed_at, o.page_id)
                                          is distinct from (n.audience, n.readers, n.author_id, n.trashed_at, n.page_id))$q$ into ids;
  elsif tg_relid = 'public.page_secrets'::regclass then
    execute $q$select array(select s.id from n join o on o.page_id = n.page_id and o.id = n.id
                                     join public.search_sources s on s.part = 'secret' and s.secret_id = n.id and s.page_id = n.page_id
                                    where (o.audience, o.readers) is distinct from (n.audience, n.readers))$q$ into ids;
  elsif tg_relid = 'public.page_true_values'::regclass then
    execute $q$select array(select s.id from n join o on o.page_id = n.page_id and o.id = n.id
                                     join public.search_sources s on s.part = 'value' and s.value_id = n.id and s.page_id = n.page_id
                                    where (o.audience, o.readers) is distinct from (n.audience, n.readers))$q$ into ids;
  elsif tg_relid = 'public.session_log'::regclass then
    execute $q$select array(select s.id from n join o on o.page_id = n.page_id and o.id = n.id
                                     join public.search_sources s on s.part = 'log' and s.entry_id = n.id and s.page_id = n.page_id
                                    where (o.audience, o.readers) is distinct from (n.audience, n.readers))$q$ into ids;
  elsif tg_relid = 'public.map_pins'::regclass then
    -- A pin whose target was deleted is found by fewer at once, since every read tests its target's row, and its tags
    -- follow through the deleted page's queue: Delete now's one transaction writes no row for each pin that linked it.
    execute $q$select array(select distinct o.target_id from n join o on o.id = n.id
                              where o.target_id is not null and n.target_id is null and n.had_target)$q$ into lost;
    execute $q$select array(select s.id from n join o on o.id = n.id join public.search_sources s on s.pin_id = n.id
                                    where (o.owner_id, o.audience, o.readers, o.target_id, o.had_target, o.page_id)
                                          is distinct from (n.owner_id, n.audience, n.readers, n.target_id, n.had_target, n.page_id)
                                      and not (o.target_id is not null and n.target_id is null and n.had_target))$q$ into ids;
  elsif tg_relid = 'public.map_paths'::regclass then
    execute $q$select array(select s.id from n join o on o.id = n.id join public.search_sources s on s.path_id = n.id
                                    where (o.audience, o.readers) is distinct from (n.audience, n.readers))$q$ into ids;
  else
    raise exception 'hoard_search_retag() runs only on the index''s sources' using errcode = 'insufficient_privilege';
  end if;
  -- A changed page queues even with no source row of its own yet, which the upgrade's walk may not have made.
  if cardinality(ids) + cardinality(widened) + cardinality(queued) + cardinality(lost) = 0 then
    return null;
  end if;
  perform public.hoard_search_narrowing_begins(cardinality(ids) + cardinality(widened));
  if cardinality(queued) > 0 then
    insert into public.search_queued_pages (campaign_id, page_id)
    select p.campaign_id, p.id from public.pages p where p.id = any(queued) order by p.id
    on conflict (page_id) do update set step = 'on page', after_source = null, after_item = null,
                                        changes = search_queued_pages.changes + 1, queued_at = now();
    perform pg_notify('hoard_search_queue', d.campaign_id::text)
       from (select distinct p.campaign_id from public.pages p where p.id = any(queued)) d;
  end if;
  if cardinality(lost) > 0 then
    execute $q$insert into public.search_queued_pages (campaign_id, page_id, step)
               select distinct n.campaign_id, o.target_id, 'pins lost' from n join o on o.id = n.id
                where o.target_id is not null and n.target_id is null and n.had_target
                  and exists (select 1 from public.campaigns c where c.id = n.campaign_id) order by 2
               on conflict (page_id) do update set step = 'pins lost', after_source = null, after_item = null,
                                                   changes = search_queued_pages.changes + 1, queued_at = now()$q$;
    execute $q$select pg_notify('hoard_search_queue', d.campaign_id::text) from (select distinct n.campaign_id from n) d$q$;
  end if;
  if cardinality(widened) > 0 then
    delete from public.search_labels l where l.source_id = any(widened);
    update public.search_sources set queued_at = now(), waiting = false where id = any(widened);
    perform pg_notify('hoard_search_queue', d.campaign_id::text)
       from (select distinct s.campaign_id from public.search_sources s where s.id = any(widened)) d;
  end if;
  perform public.hoard_search_set_tags(ids);
  return null;
end $$;
drop trigger if exists pages_search_retag on pages;
create trigger pages_search_retag after update on pages referencing old table as o new table as n
  for each statement execute function hoard_search_retag();
drop trigger if exists secrets_search_retag on page_secrets;
create trigger secrets_search_retag after update on page_secrets referencing old table as o new table as n
  for each statement execute function hoard_search_retag();
drop trigger if exists true_values_search_retag on page_true_values;
create trigger true_values_search_retag after update on page_true_values referencing old table as o new table as n
  for each statement execute function hoard_search_retag();
drop trigger if exists notes_search_retag on page_notes;
create trigger notes_search_retag after update on page_notes referencing old table as o new table as n
  for each statement execute function hoard_search_retag();
drop trigger if exists log_search_retag on session_log;
create trigger log_search_retag after update on session_log referencing old table as o new table as n
  for each statement execute function hoard_search_retag();
drop trigger if exists pins_search_retag on map_pins;
create trigger pins_search_retag after update on map_pins referencing old table as o new table as n
  for each statement execute function hoard_search_retag();
drop trigger if exists paths_search_retag on map_paths;
create trigger paths_search_retag after update on map_paths referencing old table as o new table as n
  for each statement execute function hoard_search_retag();

-- Rule P reads an own pin's owner's role, so a member's join, change of role and leave set the tags of their own pins
-- again, the 7b owner's leave among them.
create or replace function hoard_search_member_changed() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  ids bigint[];
begin
  if tg_relid is distinct from 'public.campaign_members'::regclass then
    raise exception 'hoard_search_member_changed() runs only on campaign_members' using errcode = 'insufficient_privilege';
  end if;
  -- Each query of the transition tables goes through execute, planned for this statement's rows (section 2).
  if tg_op = 'INSERT' then
    execute $q$select array(select s.id from n join public.map_pins m on m.owner_id = n.account_id and m.campaign_id = n.campaign_id
                                              join public.search_sources s on s.pin_id = m.id)$q$ into ids;
  elsif tg_op = 'DELETE' then
    execute $q$select array(select s.id from o join public.map_pins m on m.owner_id = o.account_id and m.campaign_id = o.campaign_id
                                              join public.search_sources s on s.pin_id = m.id)$q$ into ids;
  else
    execute $q$select array(select s.id from n join o on o.campaign_id = n.campaign_id and o.account_id = n.account_id
                                                         and o.role is distinct from n.role
                                              join public.map_pins m on m.owner_id = n.account_id and m.campaign_id = n.campaign_id
                                              join public.search_sources s on s.pin_id = m.id)$q$ into ids;
  end if;
  perform public.hoard_search_set_tags(ids);
  return null;
end $$;
drop trigger if exists members_search_joined on campaign_members;
create trigger members_search_joined after insert on campaign_members referencing new table as n
  for each statement execute function hoard_search_member_changed();
drop trigger if exists members_search_role on campaign_members;
create trigger members_search_role after update on campaign_members referencing old table as o new table as n
  for each statement execute function hoard_search_member_changed();
drop trigger if exists members_search_left on campaign_members;
create trigger members_search_left after delete on campaign_members referencing old table as o
  for each statement execute function hoard_search_member_changed();

-- The asker's right to write a source's entries: W for a page's own card and cover, B for its body, S for secrets,
-- true values and the true cover, NW for a note, the DMs for a session's log, a pin's writers for a pin, and the DMs
-- on a DM map for a path. The server's own work, with no account in scope, passes, as hoard_purge_campaign() runs
-- (section 5.10). Nothing passes in a preview.
create or replace function hoard_search_may(page uuid, part text, item uuid) returns boolean language plpgsql stable security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  a uuid := public.hoard_account_id();
  c uuid := public.hoard_campaign_id();
  r text;
  p record;
  n record;
begin
  if not public.hoard_no_preview() then return false; end if;
  if a is null then return c is not null; end if;
  if c is null or not public.hoard_can_write() then return false; end if;
  r := public.hoard_role(c);
  if part = 'note' then
    select x.author_id, x.audience, x.party_edits, x.trashed_at, x.page_id into n from public.page_notes x where x.campaign_id = c and x.id = item;
    if not found then return false; end if;
    return coalesce(n.author_id = a or (n.author_id is null and r = 'dm')
                    or (n.party_edits and n.audience = 'party' and n.trashed_at is null and r in ('dm', 'player')
                        and exists (select 1 from public.pages x where x.campaign_id = c and x.id = n.page_id
                                      and x.audience = 'party' and x.trashed_at is null)), false);
  end if;
  select x.owner_id, x.audience, x.party_edits, x.trashed_at into p from public.pages x where x.campaign_id = c and x.id = page;
  if not found then return false; end if;
  return coalesce(case part
    when 'page' then (p.owner_id is null and r = 'dm') or p.owner_id = a
    when 'cover' then (p.owner_id is null and r = 'dm') or p.owner_id = a
    when 'body' then (p.owner_id is null and r = 'dm') or p.owner_id = a
                     or (p.party_edits and p.audience = 'party' and p.trashed_at is null and r in ('dm', 'player'))
    when 'secret' then r = 'dm' and (p.owner_id is null or (p.audience <> 'author' and p.trashed_at is null))
    when 'value' then r = 'dm' and (p.owner_id is null or (p.audience <> 'author' and p.trashed_at is null))
    when 'true_cover' then r = 'dm' and (p.owner_id is null or (p.audience <> 'author' and p.trashed_at is null))
    when 'log' then r = 'dm' and p.owner_id is null
    when 'pin' then exists (select 1 from public.map_pins m where m.id = item and m.page_id = page
                              and ((m.owner_id is null and r = 'dm' and p.owner_id is null) or m.owner_id = a))
    when 'path' then r = 'dm' and p.owner_id is null and p.trashed_at is null
    else false end, false);
end $$;

-- A folded word as the app's fold() gives it: 1 to 64 characters, none of them ASCII but a lower-case letter or a
-- digit. A word that fails is refused, never dropped, so no search or entry quietly means less than was asked.
create or replace function hoard_search_word(w text) returns text language plpgsql immutable
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if w is null or length(w) not between 1 and 64 or w ~ '[\x01-\x2f\x3a-\x60\x7b-\x7f]' then
    raise exception 'search word refused' using errcode = 'invalid_parameter_value';
  end if;
  return w;
end $$;

-- A name word's trigrams, for a match inside a word from 3 letters typed (section 5.1).
create or replace function hoard_search_grams(w text) returns setof text language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select distinct 'g' || substr(w, i, 3) from generate_series(1, length(w) - 2) i where length(w) >= 3 $$;

-- A word with up to k of its letters left out, every way.
create or replace function hoard_search_dels(w text, k int) returns setof text language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select w
  union select left(w, i - 1) || substr(w, i + 1) from generate_series(1, length(w)) i where k >= 1
  union select left(w, i - 1) || substr(w, i + 1, j - i - 1) || substr(w, j + 1)
          from generate_series(1, length(w)) i, generate_series(i + 1, length(w)) j where k >= 2 $$;

-- A name word's typo keys (D-261222-405). Two words within the typos the floors allow share one of these: each typo is
-- a letter left out of one side or both, so both sides left out of at most that many letters meet (D-261222-454).
-- `x`: a whole word of 3 to 5 letters with up to one letter left out, for 4 letters typed. `z`: the first 8 letters
-- with up to two left out, cut to 6, which a query's own `z` keys find by their start, for 5 letters typed or more,
-- against a whole word or its start. A letter left out past the eighth never changes the first 6.
create or replace function hoard_search_drops(w text) returns setof text language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select 'x' || d from public.hoard_search_dels(w, 1) d where length(w) between 3 and 5
  union
  select 'z' || left(d, 6) from public.hoard_search_dels(left(w, 8), 2) d where length(w) >= 4 $$;

-- A page's cards, written by those who may write them: the page's own card and its fields' public cards by W, a true
-- value's by S. Name keys come from the source rows' own keys, links from the link rows of that card's own field
-- alone, stems from Postgres's dictionary, and the card's time from its source. Each card holds its page's `p` key,
-- as a passage does, so a Session filter finds a session's cards through the index. Writing the page's own card also
-- deletes a field's card the call leaves out, since that field has no value now.
create or replace function hoard_search_put_cards(page uuid, cards jsonb) returns void language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp set jit = off as $$
declare
  c uuid := public.hoard_campaign_id();
  card jsonb;
  v uuid;
  pt text;
  k text[];
  at timestamptz;
  src bigint;
  lex text[];
begin
  if not public.hoard_no_preview() then
    raise exception 'search cards not written in a preview' using errcode = 'insufficient_privilege';
  end if;
  if page is null or c is null or jsonb_typeof(cards) is distinct from 'array' or jsonb_array_length(cards) not between 1 and 40 then
    raise exception 'search cards refused' using errcode = 'invalid_parameter_value';
  end if;
  -- The rows of the sources these cards belong to, in ID order, before any card, so two calls that write the same
  -- page's and true values' cards take them in one order (section 6). A missing row is made and locked below.
  perform 1 from public.search_sources s
   where s.page_id = page and (s.part = 'page' or (s.part = 'value' and s.value_id in (
           select (x ->> 'value')::uuid from jsonb_array_elements(cards) x where x ->> 'value' is not null)))
   order by s.id for no key update;
  for card in select x from jsonb_array_elements(cards) x loop
    v := (card ->> 'value')::uuid;
    pt := coalesce(card ->> 'part', 'page');
    k := null;
    src := null;
    if not public.hoard_search_may(page, case when v is null then 'page' else 'value' end, v) then
      raise exception 'search card not the asker''s to write' using errcode = 'insufficient_privilege';
    end if;
    if v is not null then
      select coalesce(t.keys, '{}'), t.updated_at, public.hoard_search_source_id(c, page, 'value', t.id) into k, at, src
        from public.page_true_values t
       where t.campaign_id = c and t.page_id = page and t.id = v and t.part = pt;
    elsif pt = 'page' then
      select p.title_keys || coalesce((select f.match_keys from public.page_fields f where f.page_id = page and f.key = 'other_names'), '{}'),
             p.updated_at, public.hoard_search_source_id(c, page, 'page', null) into k, at, src
        from public.pages p
       where p.campaign_id = c and p.id = page;
    else
      select '{}'::text[], p.updated_at, public.hoard_search_source_id(c, page, 'page', null) into k, at, src
        from public.pages p
       where p.campaign_id = c and p.id = page and pt not in ('title', 'other_names')
         and exists (select 1 from public.page_fields f where f.page_id = page and f.key = pt);
    end if;
    if src is null then
      raise exception 'search card without its source' using errcode = 'foreign_key_violation';
    end if;
    -- Every source_ column of page_links is named here, so a link from a secret, a log entry or any later source
    -- never reaches a card. The schema test fails when page_links gains one this query does not name.
    lex := array(select distinct x from (
             select 'p' || replace(page::text, '-', '') as x
             union all select 'k' || left(y, 64) from unnest(k) y
             union all select 'n' || public.hoard_search_word(w) from jsonb_array_elements_text(coalesce(card #> '{words,n}', '[]')) w
             union all select g from jsonb_array_elements_text(coalesce(card #> '{words,n}', '[]')) w, public.hoard_search_grams(w) g
             union all select d from jsonb_array_elements_text(coalesce(card #> '{words,n}', '[]')) w, public.hoard_search_drops(w) d
             union all select 'y' || public.hoard_search_word(w) from jsonb_array_elements_text(coalesce(card #> '{words,y}', '[]')) w
             union all select 'f' || public.hoard_search_word(w) from jsonb_array_elements_text(coalesce(card #> '{words,f}', '[]')) w
             union all select 's' || z.s from jsonb_array_elements_text(coalesce(card #> '{words,n}', '[]') || coalesce(card #> '{words,f}', '[]')) w,
                                       lateral (select (ts_lexize('english_stem', w))[1] as s) z where z.s is not null and z.s <> w
             union all select 'l' || replace(l.target_page_id::text, '-', '') from public.page_links l
               where l.campaign_id = c and l.source_page_id = page and l.target_page_id is not null and l.detached_at is null
                 and l.source_secret is null and l.source_entry is null and l.source_value is not distinct from v
                 and (case when pt = 'page' and v is null then l.source_part in ('title', 'other_names') else l.source_part = pt end)) q);
    -- An update first and an insert only where it found no card: `on conflict` runs the insert's trigger before it
    -- finds the card, which counted the card's reader keys again at each write. Writers of one card hold its source's
    -- row (section 6), so no other writer's card meets the insert.
    update public.search_cards s set facts = coalesce(card -> 'facts', '{}'), written_at = at, lexemes = lex, stale = false
     where s.page_id = page and s.part = pt and s.value_id is not distinct from v;
    if not found then
      insert into public.search_cards (campaign_id, page_id, source_id, part, value_id, facts, written_at, lexemes, stale)
        values (c, page, src, pt, v, coalesce(card -> 'facts', '{}'), at, lex, false);
    end if;
  end loop;
  if exists (select 1 from jsonb_array_elements(cards) x where coalesce(x ->> 'part', 'page') = 'page' and x ->> 'value' is null) then
    delete from public.search_cards s where s.page_id = page and s.value_id is null and s.part <> 'page'
       and not exists (select 1 from jsonb_array_elements(cards) x where x ->> 'part' = s.part and x ->> 'value' is null);
  end if;
end $$;

-- A document's passages, written by those who may write that document. The app sends each block of the document in
-- order: in full when the index lacks it, else its digest with its new place and its labels. A mention arrives as its
-- handle, and the definer finds its target in the source's own link rows, so no writer names a page they cannot read.
-- A kept passage keeps its time and its tags, and its label rows are written only where they differ. A new index
-- version's rebuild, the server's own work alone, sends every block whole and writes a kept passage's words, marks and
-- keys again in place, keeping its time, since a new fold or new keys must reach unchanged text too (`rebuild`). JIT is
-- off here as in the app's pool, since the label lookup's estimates passed its thresholds and compiling took most of a
-- write.
create or replace function hoard_search_put_passages(page uuid, part text, item uuid, passages jsonb, rebuild boolean default false)
  returns void language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp set jit = off as $$
declare
  c uuid := public.hoard_campaign_id();
  own uuid;
  sid uuid; vid uuid; nid uuid; eid uuid; pid uuid; aid uuid;
  src bigint;
  at timestamptz;
  pin_target uuid;
  e jsonb;
begin
  if not public.hoard_no_preview() then
    raise exception 'search passages not written in a preview' using errcode = 'insufficient_privilege';
  end if;
  if c is null or part is null or rebuild is null or jsonb_typeof(passages) is distinct from 'array' or jsonb_array_length(passages) > 4000 then
    raise exception 'search passages refused' using errcode = 'invalid_parameter_value';
  end if;
  if not public.hoard_search_may(page, part, item) or (rebuild and public.hoard_account_id() is not null) then
    raise exception 'search passages not the asker''s to write' using errcode = 'insufficient_privilege';
  end if;
  if rebuild and exists (select 1 from jsonb_array_elements(passages) x where not (x ? 'text')) then
    raise exception 'search passage missing, send it whole' using errcode = 'no_data_found';
  end if;
  case part
    when 'body' then if item is not null then raise exception 'search passages refused' using errcode = 'invalid_parameter_value'; end if;
    when 'cover' then if item is not null then raise exception 'search passages refused' using errcode = 'invalid_parameter_value'; end if;
    when 'secret' then sid := item;
    when 'true_cover' then vid := item;
    when 'note' then nid := item;
    when 'log' then eid := item;
    when 'pin' then pid := item;
    when 'path' then aid := item;
    else raise exception 'search passages refused' using errcode = 'invalid_parameter_value';
  end case;
  if hoard_search_put_passages.part = 'note' then
    select n.page_id, n.updated_at into own, at from public.page_notes n where n.campaign_id = c and n.id = item;
    page := null;
    src := public.hoard_search_source_id(c, null, 'note', item);
  else
    own := page;
    src := public.hoard_search_source_id(c, page,
             case hoard_search_put_passages.part when 'body' then 'page' when 'cover' then 'page'
                                                 when 'true_cover' then 'value' else hoard_search_put_passages.part end,
             case when hoard_search_put_passages.part in ('body', 'cover') then null else item end);
    at := case hoard_search_put_passages.part when 'secret' then (select x.updated_at from public.page_secrets x where x.page_id = page and x.id = item)
                    when 'true_cover' then (select x.updated_at from public.page_true_values x where x.page_id = page and x.id = item)
                    when 'log' then (select x.created_at from public.session_log x where x.page_id = page and x.id = item)
                    when 'pin' then now()
                    when 'path' then (select x.updated_at from public.map_paths x where x.page_id = page and x.id = item)
                    else (select p.updated_at from public.pages p where p.campaign_id = c and p.id = page) end;
  end if;
  if src is null then
    raise exception 'search passages without their source' using errcode = 'foreign_key_violation';
  end if;
  if hoard_search_put_passages.part = 'pin' then
    select m.target_id into pin_target from public.map_pins m where m.id = item;
  end if;

  delete from public.search_passages s
   where s.source_id = src and s.part = hoard_search_put_passages.part
     and not exists (select 1 from jsonb_array_elements(passages) x
                      where decode(x ->> 'digest', 'hex') = s.digest and coalesce((x ->> 'dup')::int, 0) = s.dup);
  update public.search_passages s set block = (x ->> 'block')::int, piece = coalesce((x ->> 'piece')::int, 0),
         heading = (x ->> 'heading')::int
    from jsonb_array_elements(passages) x
   where s.source_id = src and s.part = hoard_search_put_passages.part
     and s.digest = decode(x ->> 'digest', 'hex') and s.dup = coalesce((x ->> 'dup')::int, 0)
     and (s.block, s.piece, s.heading) is distinct from ((x ->> 'block')::int, coalesce((x ->> 'piece')::int, 0), (x ->> 'heading')::int);
  if rebuild then
    update public.search_passages s set kind = x ->> 'kind', text = x ->> 'text', marks = coalesce(x -> 'marks', '[]'),
           lexemes = public.hoard_search_passage_keys(c, page, hoard_search_put_passages.part, item, own, pin_target, x)
      from jsonb_array_elements(passages) x
     where s.source_id = src and s.part = hoard_search_put_passages.part
       and s.digest = decode(x ->> 'digest', 'hex') and s.dup = coalesce((x ->> 'dup')::int, 0);
  end if;

  for e in select x from jsonb_array_elements(passages) x
             where not exists (select 1 from public.search_passages s
                                where s.source_id = src and s.part = hoard_search_put_passages.part
                                  and s.digest = decode(x ->> 'digest', 'hex') and s.dup = coalesce((x ->> 'dup')::int, 0)) loop
    if not (e ? 'text') then
      raise exception 'search passage missing, send it whole' using errcode = 'no_data_found';
    end if;
    insert into public.search_passages (campaign_id, page_id, source_id, part, secret_id, value_id, note_id, entry_id, pin_id, path_id,
                                        block, piece, kind, heading, digest, dup, written_at, text, marks, lexemes)
    values (c, page, src, hoard_search_put_passages.part, sid, vid, nid, eid, pid, aid, (e ->> 'block')::int, coalesce((e ->> 'piece')::int, 0),
            e ->> 'kind', (e ->> 'heading')::int, decode(e ->> 'digest', 'hex'), coalesce((e ->> 'dup')::int, 0), coalesce(at, now()),
            e ->> 'text', coalesce(e -> 'marks', '[]'),
            public.hoard_search_passage_keys(c, page, hoard_search_put_passages.part, item, own, pin_target, e));
  end loop;

  -- Label rows, for new and kept passages alike: one a passage and target, a gone target's under null.
  delete from public.search_labels l
   where l.source_id = src
     and l.passage_id in (select s.id from public.search_passages s where s.source_id = src and s.part = hoard_search_put_passages.part)
     and not exists (select 1 from public.hoard_search_labels_sent(c, src, page, part, item, passages) w
                      where w.passage_id = l.passage_id and w.target is not distinct from l.target);
  -- Changed rows by update and new ones by insert, never `on conflict`, whose insert trigger counted a kept label's
  -- reader keys again (as in hoard_search_put_cards()).
  update public.search_labels l set lexemes = w.lexemes
    from public.hoard_search_labels_sent(c, src, page, part, item, passages) w
   where l.passage_id = w.passage_id and l.target is not distinct from w.target and l.lexemes is distinct from w.lexemes;
  insert into public.search_labels (campaign_id, passage_id, source_id, target, lexemes)
    select c, w.passage_id, src, w.target, w.lexemes from public.hoard_search_labels_sent(c, src, page, part, item, passages) w
     where not exists (select 1 from public.search_labels l where l.passage_id = w.passage_id and l.target is not distinct from w.target);
end $$;

-- A handle's link row in the source's own link rows, attached, in that document's handle space: one row with its
-- target, null once the target is gone, or none.
create or replace function hoard_search_label_target(c uuid, page uuid, doc text, item uuid, handle text) returns table (target uuid)
  language sql stable security definer rows 1 set search_path = pg_catalog, public, pg_temp as $$
  select l.target_page_id from public.note_links l where doc = 'note' and l.note_id = item and l.id = handle::uuid and l.detached_at is null
  union all
  select l.target_page_id from public.page_links l
   where doc in ('body', 'secret', 'log') and l.campaign_id = c and l.source_page_id = page and l.id = handle::uuid
     and l.detached_at is null and l.source_value is null
     and l.source_secret is not distinct from case when doc = 'secret' then item end
     and l.source_entry is not distinct from case when doc = 'log' then item end
     and (doc <> 'body' or l.source_part = 'body') $$;

-- The label rows a write sends, for the passages of the source it names that it keeps or adds.
create or replace function hoard_search_labels_sent(c uuid, src bigint, page uuid, doc text, item uuid, passages jsonb)
  returns table (passage_id bigint, target uuid, lexemes text[]) language sql stable security definer
  set search_path = pg_catalog, public, pg_temp as $$
  select s.id, t.target, array(select distinct w from unnest(array_agg(m.lx)) w order by w)
    from jsonb_array_elements(passages) x
    join public.search_passages s on s.source_id = src and s.part = doc
         and s.digest = decode(x ->> 'digest', 'hex') and s.dup = coalesce((x ->> 'dup')::int, 0)
    cross join lateral jsonb_array_elements(coalesce(x -> 'labels', '[]')) lb
    cross join lateral public.hoard_search_label_target(c, page, doc, item, lb ->> 'handle') t
    cross join lateral (select 'm' || public.hoard_search_word(w) as lx from jsonb_array_elements_text(lb -> 'words') w
                         where ts_lexize('english_stem', w) is distinct from '{}'::text[]) m
   group by s.id, t.target $$;

create or replace function hoard_search_targets(c uuid, page uuid, part text, item uuid, marks jsonb) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select distinct t.target from jsonb_array_elements(coalesce(marks, '[]')) m,
         lateral public.hoard_search_label_target(c, page, part, item, m ->> 1) t where t.target is not null $$;

-- A passage's keys, made from the words the app sent: each word, its stem, its own page's `p` key and a `l` key for
-- each mention's target found in the source's own link rows, and a pin's target.
create or replace function hoard_search_passage_keys(c uuid, page uuid, part text, item uuid, own uuid, pin_target uuid, e jsonb)
  returns text[] language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select array(select distinct x from (
    select 'w' || public.hoard_search_word(w) as x from jsonb_array_elements_text(coalesce(e -> 'words', '[]')) w
      where ts_lexize('english_stem', w) is distinct from '{}'::text[]
    union all select 's' || z.s from jsonb_array_elements_text(coalesce(e -> 'words', '[]')) w,
                              lateral (select (ts_lexize('english_stem', w))[1] as s) z where z.s is not null and z.s <> w
    union all select 'p' || replace(own::text, '-', '') where own is not null
    union all select 'l' || replace(t::text, '-', '') from public.hoard_search_targets(c, page, part, item, e -> 'marks') t
    union all select 'l' || replace(pin_target::text, '-', '') where pin_target is not null) q) $$;

-- Keeping cards true (D-261222-417). A change the app makes to a card's words marks that card stale until its write
-- path writes it again, and a commit that leaves it so is refused. A change the schema makes itself, through a
-- definer or a foreign key's action, empties the card's keys and facts and queues its source, and never refuses
-- anything. Only the card whose own words changed is marked, so a write never depends on a card its writer cannot
-- read, and no change of one field's values moves another card's words (D-261222-438).
create or replace function hoard_search_card_stale(page uuid, pt text, v uuid) returns void language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if not public.hoard_no_preview() or not public.hoard_search_may(page, case when v is null then 'page' else 'value' end, v) then
    return;                                              -- only the trigger of a write the asker may make marks a card
  end if;
  insert into public.search_cards (campaign_id, page_id, source_id, part, value_id, facts, written_at, lexemes, stale)
    select p.campaign_id, p.id, public.hoard_search_source_id(p.campaign_id, p.id, case when v is null then 'page' else 'value' end, v),
           pt, v, '{}', now(), '{}', true
      from public.pages p
     where p.campaign_id = public.hoard_campaign_id() and p.id = page
       and (v is null or exists (select 1 from public.page_true_values t where t.page_id = page and t.id = v and t.part = pt))
    on conflict (page_id, part, value_id) do update set stale = true;
end $$;
create or replace function hoard_search_card_queue(page uuid, pt text, v uuid) returns void language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare src bigint;
begin
  if not public.hoard_no_preview() then
    raise exception 'search cards not queued in a preview' using errcode = 'insufficient_privilege';
  end if;
  update public.search_cards set lexemes = '{}', facts = '{}', stale = false
   where page_id = page and part = pt and value_id is not distinct from v returning source_id into src;
  if src is not null then
    perform public.hoard_search_queue(src);
  end if;
end $$;
create or replace function hoard_search_card_changed() returns trigger language plpgsql security invoker
  set search_path = pg_catalog, public, pg_temp as $$
declare
  schema_made boolean := current_user = (select pg_get_userbyid(x.relowner) from pg_class x where x.oid = tg_relid);
  page uuid;
  pt text;
  v uuid;
begin
  if tg_relid = 'public.pages'::regclass then
    page := new.id; pt := 'page';
  elsif tg_relid = 'public.page_fields'::regclass then
    page := coalesce(new.page_id, old.page_id);
    pt := case when coalesce(new.key, old.key) in ('title', 'other_names') then 'page' else coalesce(new.key, old.key) end;
    if tg_op = 'DELETE' and pt <> 'page' then
      delete from public.search_cards where page_id = page and part = pt and value_id is null;   -- the field has no value now
      return null;
    end if;
  elsif tg_relid = 'public.page_true_values'::regclass then
    page := new.page_id; pt := new.part; v := new.id;    -- a deleted true value's card goes with its source row
  else
    raise exception 'hoard_search_card_changed() runs only on a card''s sources' using errcode = 'insufficient_privilege';
  end if;
  if schema_made then
    perform public.hoard_search_card_queue(page, pt, v);
  else
    perform public.hoard_search_card_stale(page, pt, v);
  end if;
  return null;
end $$;
create or replace trigger pages_search_card after update of title, title_keys, type on pages for each row
  when ((old.title, old.title_keys, old.type) is distinct from (new.title, new.title_keys, new.type))
  execute function hoard_search_card_changed();
create or replace trigger fields_search_card after insert or update or delete on page_fields for each row
  execute function hoard_search_card_changed();
drop trigger if exists true_values_search_card on page_true_values;
create trigger true_values_search_card after insert or update of value, keys on page_true_values for each row
  execute function hoard_search_card_changed();
create or replace function hoard_search_card_fresh() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.search_cards'::regclass then
    raise exception 'hoard_search_card_fresh() runs only on search_cards' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from public.search_cards x where x.id = new.id and x.stale) then
    raise exception 'search card left stale' using errcode = 'check_violation', constraint = 'search_card_stale';
  end if;
  return null;
end $$;
drop trigger if exists search_cards_fresh on search_cards;
create constraint trigger search_cards_fresh after insert or update of stale on search_cards deferrable initially deferred
  for each row when (new.stale) execute function hoard_search_card_fresh();

-- A cover's passage goes with any change of the cover, and its write puts the new one in the same transaction. It is
-- found through the page's source rows, whose passages the passages' key leads with.
create or replace function hoard_search_cover_changed() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_relid is distinct from 'public.asset_uses'::regclass then
    raise exception 'hoard_search_cover_changed() runs only on asset_uses' using errcode = 'insufficient_privilege';
  end if;
  delete from public.search_passages s
   where s.source_id in (select x.id from public.search_sources x where x.page_id = old.page_id and x.part in ('page', 'value'))
     and s.part in ('cover', 'true_cover') and s.part = old.part;
  return null;
end $$;
create or replace trigger asset_uses_search_cover after update of part, page_id, description, asset_id on asset_uses for each row
  when (old.part in ('cover', 'true_cover')
        and (old.part, old.page_id, old.description, old.asset_id) is distinct from (new.part, new.page_id, new.description, new.asset_id))
  execute function hoard_search_cover_changed();
create or replace trigger asset_uses_search_cover_gone after delete on asset_uses for each row
  when (old.part in ('cover', 'true_cover')) execute function hoard_search_cover_changed();

-- The queue: a source whose keys the schema emptied, or whose label rows a strip deleted, built again right after the
-- commit (section 5.10).
create or replace function hoard_search_queue(src bigint) returns void language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare c uuid;
begin
  if not public.hoard_no_preview() then
    raise exception 'search sources not queued in a preview' using errcode = 'insufficient_privilege';
  end if;
  update public.search_sources set queued_at = now(), waiting = false where id = src returning campaign_id into c;
  if c is not null then
    perform pg_notify('hoard_search_queue', c::text);
  end if;
end $$;

-- A strip: the old label of every mention of the target goes, in the transaction of milestone 6's alias change and
-- before its rewrite stores new labels, in SQL, with no test of the asker's right, since the change reaches
-- documents its asker cannot write. Every source that lost a label row is queued in the same statement, with one
-- notice, and its rebuild writes the new labels of its kept passages. Only the alias definers call it: the app's role
-- may not.
create or replace function hoard_search_strip_labels(c uuid, target_page uuid) returns void language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare n bigint;
begin
  if not public.hoard_no_preview() then
    raise exception 'search labels not stripped in a preview' using errcode = 'insufficient_privilege';
  end if;
  if c is null or target_page is null then
    raise exception 'search labels refused' using errcode = 'invalid_parameter_value';
  end if;
  with gone as (delete from public.search_labels l where l.target = target_page and l.campaign_id = c returning l.source_id)
  update public.search_sources s set queued_at = now(), waiting = false where s.id in (select g.source_id from gone g);
  get diagnostics n = row_count;
  if n > 0 then
    perform pg_notify('hoard_search_queue', c::text);
  end if;
end $$;

-- The queued pages of a campaign, oldest first, for the build, which works them off before its queue of sources.
create or replace function hoard_search_queued(c uuid) returns setof uuid language sql stable security definer
  set search_path = pg_catalog, public, pg_temp as $$
  select h.page_id from public.search_queued_pages h where h.campaign_id = c and public.hoard_account_id() is null order by h.queued_at, h.page_id $$;
```

```sql
-- Appendix F, part 4: the read definers (D-261222-434). `@@` is not leakproof, so under the policies Postgres keeps it
-- out of the GIN index. These read the index as the schema's owner, with keys under the viewer's tags alone, at most
-- five (hoard_search_tags()), in one query a statement, keep an entry only when its source's row and the rows it
-- depends on reach the viewer now (D-261223-56), and return IDs in section 5.2's fixed order, which the route reads
-- back under the policies. Each entry's source row is read by its ID in a scalar subquery, which Postgres never turns
-- into a join: as a join, the planner read every source the viewer reads through the tags' index and then every entry
-- of those sources. Each answer's first row is its totals. Only a bitmap scan is left to them, and the plan test holds
-- that it reads the GIN index. JIT is off here as well as in the app's pool, since compiling took most of a search's
-- time when it was on. The route sets work_mem to the server's search memory for the transaction (D-261222-450).
-- Each plans its query for its own call: a plan kept for the session's later calls took over a minute for a word in
-- 171,492 labels, where a plan made for the call took under 2 s (Appendix G). Before the bound no step keeps a row for each match but one ID for each
-- passage met only by the label of a page the viewer cannot open, and past it each sort holds at most 20,001 rows
-- that carry no words. temp_file_limit, which the schema's end stores where it may (part 5), is a second wall, and
-- the disk's reserve counts what that list of IDs can write before the timeout (section 7).
-- Every entry passes one test, written out where its source row is read: the source's tags meet the viewer's, and the
-- rows it depends on reach the viewer as they stand, the page's own row for a part of the page, a note's page unless
-- the viewer wrote the note or it has none, and for a pin its map, its owner's right to the map unless the viewer owns
-- it, and its target unless the viewer owns it or it is a DM pin and the viewer a DM. The pages the viewer reads and
-- the owners' rights are each one hashed set a statement, each read from the viewer's own page or pin sources, since a
-- function called for each entry made a search of 10,000 pins six times as slow (Appendix G).

-- A page's Status as this viewer reads it: the true value when their tags reach its source, else the public one
-- (D-261222-428).
-- This and hoard_search_shadowed() run once a row, and a card's source is its page or a value on it, so their test
-- asks the page's own row by its index: a set built at each call made the names from one letter half again as slow.
create or replace function hoard_search_status(page uuid, vt text[]) returns text language sql stable security definer
  set search_path = pg_catalog, public, pg_temp as $$
  select coalesce(
    (select c.facts ->> 'status' from public.search_cards c
      where c.page_id = page and c.part = 'status' and c.value_id is not null
        and (select s.tags && vt
                    and (s.part = 'page'
                      or exists (select 1 from public.search_sources r
                                  where r.page_id = s.page_id and r.part = 'page' and r.tags && vt))
               from public.search_sources s where s.id = c.source_id) order by c.id limit 1),
    (select c.facts ->> 'status' from public.search_cards c
      where c.page_id = page and c.part = 'status' and c.value_id is null
        and (select s.tags && vt
                    and (s.part = 'page'
                      or exists (select 1 from public.search_sources r
                                  where r.page_id = s.page_id and r.part = 'page' and r.tags && vt))
               from public.search_sources s where s.id = c.source_id))) $$;
-- A public value's card counts for nobody who reads the true value of the same field (D-261222-438).
create or replace function hoard_search_shadowed(page uuid, part text, v uuid, vt text[]) returns boolean language sql stable
  security definer set search_path = pg_catalog, public, pg_temp as $$
  select v is null and part <> 'page'
         and exists (select 1 from public.search_cards t
                      where t.page_id = page and t.part = hoard_search_shadowed.part and t.value_id is not null
                        and (select s.tags && vt
                                    and (s.part = 'page'
                                      or exists (select 1 from public.search_sources r
                                                  where r.page_id = s.page_id and r.part = 'page' and r.tags && vt))
                               from public.search_sources s where s.id = t.source_id)) $$;
-- The pages a Session filter reaches (D-261222-451): the session's page and the pages its cards and the passages of
-- its page, its notes and its entries link, then only those the viewer reads, at most 400, the session's page first,
-- then in the order its passages and cards hold them, a field's links and its notes' included. The passages and cards
-- are found through the GIN index by the `p` key each holds for its page, under the viewer's tags, so the work follows
-- the session's own entries. Each target is tested inside the query, before the 400 count, so no page the viewer cannot read takes a
-- place. None when the viewer cannot read the session.
create or replace function hoard_search_session(sess uuid, vt text[]) returns uuid[] language plpgsql stable security definer
  set search_path = pg_catalog, public, pg_temp
  set enable_seqscan = off set enable_indexscan = off set enable_indexonlyscan = off set jit = off
  set plan_cache_mode = force_custom_plan as $$
begin
  if sess is null or cardinality(public.hoard_search_reads(array[sess], vt)) = 0 then
    return '{}';
  end if;
  return array(
    select y.t from (
      select sess as t, 0 as o, 0::bigint as i
      union all
      select substr(k, 2)::uuid, 1, h.id
        from (select public.hoard_search_query(array[array['''p' || replace(sess::text, '-', '') || '''']], vt) as q offset 0) q,
             lateral (select x.id, x.lexemes, x.source_id from public.search_passages x
                       where public.hoard_search_terms(x.tags, x.lexemes) @@ q) h,
             unnest(h.lexemes) k
       where k like 'l%' and (select s.tags && vt
                                     and (s.part = 'page'
                                       or (s.part in ('secret', 'value', 'log', 'path')
                                           and s.page_id in (select r from public.hoard_search_pages_reached(vt) r))
                                       or (s.part = 'note' and exists (
                                             select 1 from public.page_notes x
                                              where x.id = s.note_id
                                                and (x.page_id is null or x.author_id = (select public.hoard_search_me())
                                                     or x.page_id in (select r from public.hoard_search_pages_reached(vt) r))))
                                       or (s.part = 'pin' and s.page_id in (select r from public.hoard_search_pages_reached(vt) r)
                                           and exists (
                                             select 1 from public.map_pins m
                                              where m.id = s.pin_id
                                                and (m.owner_id is null or m.owner_id = (select public.hoard_search_me())
                                                     or (m.owner_id, m.page_id) in (
                                                          select k.owner_id, k.page_id
                                                            from public.hoard_search_pins_staying(vt) k))
                                                and (m.owner_id = (select public.hoard_search_me())
                                                     or (m.owner_id is null and (select public.hoard_search_dm(vt)))
                                                     or (m.target_id is null and not m.had_target)
                                                     or m.target_id in (select r from public.hoard_search_pages_reached(vt) r)))))
                                from public.search_sources s where s.id = h.source_id)
      union all
      select substr(k, 2)::uuid, 2, h.id
        from (select public.hoard_search_query(array[array['''p' || replace(sess::text, '-', '') || '''']], vt) as q offset 0) q,
             lateral (select x.id, x.lexemes, x.source_id, x.part, x.value_id from public.search_cards x
                       where public.hoard_search_terms(x.tags, x.lexemes) @@ q) h,
             unnest(h.lexemes) k
       where k like 'l%' and (select s.tags && vt
                                     and (s.part = 'page'
                                       or (s.part in ('secret', 'value', 'log', 'path')
                                           and s.page_id in (select r from public.hoard_search_pages_reached(vt) r))
                                       or (s.part = 'note' and exists (
                                             select 1 from public.page_notes x
                                              where x.id = s.note_id
                                                and (x.page_id is null or x.author_id = (select public.hoard_search_me())
                                                     or x.page_id in (select r from public.hoard_search_pages_reached(vt) r))))
                                       or (s.part = 'pin' and s.page_id in (select r from public.hoard_search_pages_reached(vt) r)
                                           and exists (
                                             select 1 from public.map_pins m
                                              where m.id = s.pin_id
                                                and (m.owner_id is null or m.owner_id = (select public.hoard_search_me())
                                                     or (m.owner_id, m.page_id) in (
                                                          select k.owner_id, k.page_id
                                                            from public.hoard_search_pins_staying(vt) k))
                                                and (m.owner_id = (select public.hoard_search_me())
                                                     or (m.owner_id is null and (select public.hoard_search_dm(vt)))
                                                     or (m.target_id is null and not m.had_target)
                                                     or m.target_id in (select r from public.hoard_search_pages_reached(vt) r)))))
                                from public.search_sources s where s.id = h.source_id)
         and not public.hoard_search_shadowed(sess, h.part, h.value_id, vt)) y
     where y.t = sess
        or (select s.tags from public.search_sources s where s.part = 'page' and s.page_id = y.t) && vt
     group by y.t order by min(y.o), min(y.i), y.t limit 400);
end $$;

-- A query word's trigrams, for a match inside a name's word, from 3 letters.
create or replace function hoard_search_query_grams(w text) returns setof text language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select g from public.hoard_search_grams(w) g $$;

-- A query word's typo keys, the ends of the name keys of hoard_search_drops(): with 4 letters, the word with up to one
-- left out, whole. From 5 letters, with k typos allowed (one up to 6 letters, two from 7), its first 6 + k letters
-- with up to k left out, cut to 6 + k less k letters fewer than its own length, each matching any name key it
-- starts, marked by a closing `*`. A name word within k typos of the word or of its start always meets one.
create or replace function hoard_search_query_drops(q text) returns setof text language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select 'x' || d from public.hoard_search_dels(q, 1) d where length(q) = 4
  union
  select 'z' || left(d, length(left(q, 6 + k)) - k) || '*'
    from (select case when length(q) <= 6 then 1 else 2 end as k) x, public.hoard_search_dels(left(q, 6 + x.k), x.k) d
   where length(q) >= 5 $$;

-- Damerau distance with neighbours swapped (optimal string alignment), stopping once past `cap`.
create or replace function hoard_search_osa(a text, b text, cap int) returns int language plpgsql immutable
  set search_path = pg_catalog, public, pg_temp as $$
declare
  la int := length(a);
  lb int := length(b);
  d int[];
  i int; j int; c int; best int;
begin
  if abs(la - lb) > cap then return cap + 1; end if;
  d := array_fill(0, array[la + 1, lb + 1], array[0, 0]);
  for i in 0..la loop d[i][0] := i; end loop;
  for j in 0..lb loop d[0][j] := j; end loop;
  for i in 1..la loop
    best := cap + 1;
    for j in 1..lb loop
      c := case when substr(a, i, 1) = substr(b, j, 1) then 0 else 1 end;
      d[i][j] := least(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
      if i > 1 and j > 1 and substr(a, i, 1) = substr(b, j - 1, 1) and substr(a, i - 1, 1) = substr(b, j, 1) then
        d[i][j] := least(d[i][j], d[i - 2][j - 2] + 1);
      end if;
      best := least(best, d[i][j]);
    end loop;
    if best > cap then return cap + 1; end if;
  end loop;
  return d[la][lb];
end $$;

-- Whether a query word matches a name word by a typo, under the floors: 4 letters typed against a whole word of 3 to
-- 5, then one typo to 6 letters and two from 7, against the whole word or its start, counting the letters typed.
create or replace function hoard_search_typo(q text, w text) returns boolean language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select case when length(q) < 4 or q = w then false
              when length(q) = 4 then length(w) between 3 and 5 and public.hoard_search_osa(q, w, 1) <= 1
              else exists (select 1 from (select case when length(q) <= 6 then 1 else 2 end as k) x,
                                         generate_series(greatest(1, length(q) - x.k), least(length(w), length(q) + x.k)) m
                            where public.hoard_search_osa(q, left(w, m), x.k) <= x.k)
                   or public.hoard_search_osa(q, w, case when length(q) <= 6 then 1 else 2 end) <= case when length(q) <= 6 then 1 else 2 end
         end $$;

-- A query's slots, each checked before any is read: at most 10, each with 1 to 4 forms, each form a folded word.
create or replace function hoard_search_slots(slots jsonb) returns jsonb language plpgsql immutable
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if jsonb_typeof(slots) is distinct from 'array' or jsonb_array_length(slots) not between 1 and 10
     or exists (select 1 from jsonb_array_elements(slots) x
                 where jsonb_typeof(x -> 'forms') is distinct from 'array' or jsonb_array_length(x -> 'forms') not between 1 and 4
                    or (x ? 'pages' and (jsonb_typeof(x -> 'pages') is distinct from 'array' or jsonb_array_length(x -> 'pages') > 20))
                    or (x ? 'links' and (jsonb_typeof(x -> 'links') is distinct from 'array' or jsonb_array_length(x -> 'links') > 20))
                    or (x ? 'type' and jsonb_typeof(x -> 'type') is distinct from 'string'))
     or exists (select 1 from jsonb_array_elements(slots) x, jsonb_array_elements(x -> 'forms') f
                 where jsonb_typeof(f) is distinct from 'string' or public.hoard_search_word(f #>> '{}') is null) then
    raise exception 'search refused' using errcode = 'invalid_parameter_value';
  end if;
  return slots;
end $$;

-- One query word, its forms and the pages it names (`pages`, whose passages it lends its words to, as `type` does a
-- type's word to the passages of that type's pages, and `links`,
-- whose mentions say it), as untagged keys of one kind of entry (section 5.1). The word as typed comes first. In
-- passages a start counts from 3 letters, in names from 1. Keys are quoted lexemes, and every word passed hoard_search_word(), so no tsquery syntax gets in.
create or replace function hoard_search_keys(slot jsonb, kind text, vt text[] default null) returns text[] language plpgsql stable
  security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  f text;
  s text;
  k text[] := '{}';
  pages uuid[];
begin
  if jsonb_typeof(slot -> 'forms') is distinct from 'array' or jsonb_array_length(slot -> 'forms') not between 1 and 4 then
    raise exception 'search word refused' using errcode = 'invalid_parameter_value';
  end if;
  for f in select public.hoard_search_word(x) from jsonb_array_elements_text(slot -> 'forms') x loop
    s := (ts_lexize('english_stem', f))[1];
    if kind = 'text' then
      k := k || (quote_literal('w' || f) || case when length(f) >= 3 then ':*' else '' end);
      if s is not null and s <> f then k := k || quote_literal('s' || s) || quote_literal('w' || s); end if;
      if s is not null and s = f then k := k || quote_literal('s' || s); end if;
    elsif kind = 'label' then
      k := k || (quote_literal('m' || f) || case when length(f) >= 3 then ':*' else '' end);
    elsif kind = 'name' then
      k := k || (quote_literal('n' || f) || ':*') || (quote_literal('y' || f) || ':*') || (quote_literal('f' || f) || ':*');
      if s is not null then k := k || quote_literal('s' || s) || quote_literal('n' || s); end if;
    end if;
  end loop;
  if kind = 'text' and vt is not null and jsonb_typeof(slot -> 'pages') = 'array' then
    pages := array(select x::uuid from jsonb_array_elements_text(slot -> 'pages') x limit 20);
    k := k || array(select quote_literal('p' || replace(p::text, '-', '')) from unnest(public.hoard_search_reads(pages, vt)) p);
  end if;
  if kind = 'text' and vt is not null and jsonb_typeof(slot -> 'links') = 'array' then
    pages := array(select x::uuid from jsonb_array_elements_text(slot -> 'links') x limit 20);
    k := k || array(select quote_literal('l' || replace(p::text, '-', '')) from unnest(public.hoard_search_reads(pages, vt)) p);
  end if;
  return k;
end $$;

-- The keys of some slots under some tags: each slot's keys under every tag ORed, the slots ANDed, or ORed when `any`.
create or replace function hoard_search_query(keys text[][], tags text[], any_slot boolean default false) returns tsquery
  language sql immutable set search_path = pg_catalog, public, pg_temp as $$
  select string_agg('(' || (select string_agg(regexp_replace(k, '^''', '''' || t || '/'), ' | ')
                              from unnest(tags) t, unnest(keys[i:i]) k where k is not null) || ')',
                    case when any_slot then ' | ' else ' & ' end)::tsquery
    from generate_subscripts(keys, 1) i $$;

-- An array padded to a fixed width, so the slots' keys make one row each of a two-dimensional array. A caller with
-- more keys splits them into chunks of 100 first, so none is ever dropped.
create or replace function hoard_search_row(keys text[]) returns text[] language plpgsql immutable
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if cardinality(keys) > 100 then
    raise exception 'search keys past their row' using errcode = 'program_limit_exceeded';
  end if;
  return keys || array_fill(null::text, array[100 - cardinality(keys)]);
end $$;

-- Passages for Text, Sections and the places of Mentioned in that name a page as plain text. Each row comes with
-- masks over the query's slots: matched by the passage's own words, whole as typed, by its page's name or type, by a mention
-- of a page the word names, and by the label of a mention whose target this viewer cannot open. A row needs every
-- word, one of them its own, a label's or a mention's: a page's name alone never makes a row. A row with a word met
-- only by a mention carries the pages it mentions,
-- which the client drops when its own Mentioned in is about one of them, and the two kinds are counted and capped
-- apart, so each group still fills after the drop (D-261222-452). A query of small words alone asks nothing here.
-- A slot's `pages` are pages its word names that the filters keep, and its `links` pages it names that the viewer
-- reads, chosen with no filter, since a filter chooses which passages count and never which names count as words
-- (D-261222-453).
create or replace function hoard_search_passage_ids(slots jsonb, filters jsonb default '{}', cap int default 2000)
  returns table (id bigint, own int, whole int, by_page int, by_link int, by_label int, mentions uuid[], capped boolean)
  language plpgsql stable security definer
  set search_path = pg_catalog, public, pg_temp
  set enable_seqscan = off set enable_indexscan = off set enable_indexonlyscan = off set jit = off
  set plan_cache_mode = force_custom_plan as $$
declare
  vt text[] := public.hoard_search_tags();
  n int := jsonb_array_length(public.hoard_search_slots(slots));
  req int := 0;
  slot jsonb;
  i int := 0;
  pos int[] := '{}';     -- the slot each row of the keys below stands for
  kt text[] := '{}';     -- each asking slot's text keys, one row a slot
  kq text[] := '{}';     -- the rows the lookup asks for: a slot with a page type is met in the mask by the passage's
                         -- page type, which no passage holds as a key. When every asking slot has one, the lookup
                         -- asks for any of them and the mask requires them all
  all_typed boolean := false;
  kl text[] := '{}';     -- and its label keys
  w text[] := '{}';      -- each asking slot's word as typed, whole
  qo tsquery[] := '{}';  -- each asking slot's word keys untagged, for the masks
  qk tsquery[] := '{}';  -- and its mention keys
  qp tsquery[] := '{}';  -- and its page keys, only of pages the viewer reads
  qm tsquery[] := '{}';
  links text[] := '{}';  -- every slot's mention keys, for the pages a row mentions
  ty text[] := '{}';     -- each asking slot's page type, when the word is a type's word whole
  t_keys text[];
  l_keys text[];
  types text[] := array(select jsonb_array_elements_text(coalesce(filters -> 'types', '[]')));
  statuses text[] := array(select jsonb_array_elements_text(coalesce(filters -> 'statuses', '[]')));
  sess uuid := (filters ->> 'session')::uuid;
  sk text := 'p' || replace((filters ->> 'session')::uuid::text, '-', '');  -- the session's page key, under a Session filter
begin
  if jsonb_typeof(slots) is distinct from 'array' or n not between 1 and 10 or cap not between 1 and 20000 then
    raise exception 'search refused' using errcode = 'invalid_parameter_value';
  end if;
  for slot in select x from jsonb_array_elements(slots) x loop
    if ts_lexize('english_stem', public.hoard_search_word(slot #>> '{forms,0}')) is distinct from '{}'::text[] then
      req := req | (1 << i);
      pos := pos || i;
      t_keys := public.hoard_search_keys(slot, 'text', vt);
      l_keys := public.hoard_search_keys(slot, 'label');
      kt := kt || array[public.hoard_search_row(t_keys)];
      if slot ->> 'type' is null then
        kq := kq || array[public.hoard_search_row(t_keys)];
      end if;
      kl := kl || array[public.hoard_search_row(l_keys)];
      w := w || ('w' || (slot #>> '{forms,0}'));
      qo := qo || array_to_string(array(select k from unnest(t_keys) k where k !~ '^''[pl]'), ' | ')::tsquery;
      qk := qk || coalesce(nullif(array_to_string(array(select k from unnest(t_keys) k where k ~ '^''l'), ' | '), ''), '''-''')::tsquery;
      qp := qp || coalesce(nullif(array_to_string(array(select k from unnest(t_keys) k where k ~ '^''p'), ' | '), ''), '''-''')::tsquery;
      qm := qm || array_to_string(l_keys, ' | ')::tsquery;
      links := links || array(select btrim(k, '''') from unnest(t_keys) k where k ~ '^''l');
      ty := ty || (slot ->> 'type');
    end if;
    i := i + 1;
  end loop;
  if req = 0 or (sess is not null and cardinality(public.hoard_search_reads(array[sess], vt)) = 0) then
    return query select null::bigint, 0, 0, 0, 0, 0, null::uuid[], false;
    return;
  end if;
  if cardinality(kq) = 0 then
    kq := kt;
    all_typed := true;
  end if;
  return query
  with lab as not materialized (                          -- labels of mentions whose target this viewer cannot open,
    select l.passage_id, l.lexemes                       -- read where each is used, so no store holds them all: their
      from (select public.hoard_search_query(kl, vt, true) as q offset 0) q,  -- passages meet the read test in ordered
           lateral (select x.passage_id, x.target, x.lexemes from public.search_labels x
                     where public.hoard_search_terms(x.tags, x.lexemes) @@ q) l
     where l.target is null or l.target not in (select r from public.hoard_search_pages_reached(vt) r)),
  q as (
    select case when sess is null then public.hoard_search_query(kq, vt, all_typed)
                else public.hoard_search_query(kq, vt, all_typed)    -- a Session's own passages alone
                     && public.hoard_search_query(array[public.hoard_search_row(array[quote_literal(sk)])], vt) end as q),
  hit as (                                               -- one query finds each passage once, so no store holds every
    select s.id from q, public.search_passages s         -- match: a label's passage joins only when the query missed it
     where public.hoard_search_terms(s.tags, s.lexemes) @@ q.q
    union all
    select l.passage_id from (select distinct lab.passage_id from lab) l, q
     where not exists (select 1 from public.search_passages s
                        where s.id = l.passage_id and public.hoard_search_terms(s.tags, s.lexemes) @@ q.q)),
  ordered as (                                           -- only entries whose source's tags reach the viewer count, and
    select s.id, (s.lexemes @> w) as all_whole, (s.kind = 'heading') as head, s.written_at  -- only IDs and what they sort
      from hit join public.search_passages s on s.id = hit.id                              -- by, one past the bound
     where (select src.tags && vt
                   and (src.part = 'page'
                     or (src.part in ('secret', 'value', 'log', 'path')
                         and src.page_id in (select r from public.hoard_search_pages_reached(vt) r))
                     or (src.part = 'note' and exists (
                           select 1 from public.page_notes x
                            where x.id = src.note_id
                              and (x.page_id is null or x.author_id = (select public.hoard_search_me())
                                   or x.page_id in (select r from public.hoard_search_pages_reached(vt) r))))
                     or (src.part = 'pin' and src.page_id in (select r from public.hoard_search_pages_reached(vt) r)
                         and exists (
                           select 1 from public.map_pins m
                            where m.id = src.pin_id
                              and (m.owner_id is null or m.owner_id = (select public.hoard_search_me())
                                   or (m.owner_id, m.page_id) in (
                                        select k.owner_id, k.page_id
                                          from public.hoard_search_pins_staying(vt) k))
                              and (m.owner_id = (select public.hoard_search_me())
                                   or (m.owner_id is null and (select public.hoard_search_dm(vt)))
                                   or (m.target_id is null and not m.had_target)
                                   or m.target_id in (select r from public.hoard_search_pages_reached(vt) r)))))
              from public.search_sources src where src.id = s.source_id)
       and (sess is null or s.lexemes @> array[sk])
     order by 2 desc, 3 desc, 4 desc, 1 desc
     limit 20001),
  read as (                                              -- the words of the 20,000 kept, read after the bound
    select o.id, o.all_whole, s.lexemes, s.part, s.page_id, s.note_id, s.kind, s.written_at
      from (select * from ordered x order by 2 desc, 3 desc, 4 desc, 1 desc limit 20000) o
      join public.search_passages s on s.id = o.id),
  lab_of as (                                            -- the label words of each passage read, in one hash
    select lab.passage_id, array_to_tsvector(array_agg(lw.x)) as tv
      from lab, unnest(lab.lexemes) lw(x)
     where lab.passage_id in (select o.id from ordered o)
     group by lab.passage_id),
  masked as (
    select o.id, o.all_whole, o.lexemes, o.kind, o.written_at, po.page_of,
           v.own, v.by_page, v.by_link, v.by_label, v.whole
      from read o left join lab_of lo on lo.passage_id = o.id,
           lateral (select case when o.part = 'note' then (select x.page_id from public.page_notes x where x.id = o.note_id
                                                               and x.page_id in (select r from public.hoard_search_pages_reached(vt) r))
                                else o.page_id end as page_of) po,
           lateral (select case when cardinality(array_remove(ty, null)) > 0
                                then (select p.type from public.pages p where p.id = po.page_of) end as page_type) pt,
           lateral (select array_to_tsvector(o.lexemes) as tv) t,
           lateral (select coalesce(sum(1 << pos[k]) filter (where t.tv @@ qo[k]), 0)::int as own,
                           coalesce(sum(1 << pos[k]) filter (where t.tv @@ qk[k]), 0)::int as by_link,
                           coalesce(sum(1 << pos[k]) filter (where t.tv @@ qp[k] or ty[k] = pt.page_type), 0)::int as by_page,
                           coalesce(sum(1 << pos[k]) filter (where lo.tv @@ qm[k]), 0)::int as by_label,
                           coalesce(sum(1 << pos[k]) filter (where o.lexemes @> array[w[k]]), 0)::int as whole
                      from generate_subscripts(qo, 1) k) v),
  kept as materialized (                                -- only what the grading needs, so the sorts below carry no words
    select m.id, m.own, m.whole, m.by_page, m.by_link, m.by_label, m.all_whole, m.kind, m.written_at,
           (m.by_link & ~(m.own | m.by_label | m.by_page)) & req <> 0 as by_mention
      from masked m
     where (m.own | m.by_page | m.by_link | m.by_label) & req = req
       and (m.own | m.by_label | m.by_link) <> 0
       and (cardinality(types) = 0 or exists (select 1 from public.pages p where p.id = m.page_of and p.type = any(types)))
       and (cardinality(statuses) = 0 or public.hoard_search_status(m.page_of, vt) = any(statuses))),
  counted as (
    select k.*, row_number() over (partition by k.by_mention
                                   order by k.all_whole desc, (k.kind = 'heading') desc, k.written_at desc, k.id desc) as rn,
           row_number() over (order by k.all_whole desc, (k.kind = 'heading') desc, k.written_at desc, k.id desc) as ord
      from kept k)
  select x.id, x.own, x.whole, x.by_page, x.by_link, x.by_label, x.mentions, x.capped from (
    select null::bigint as id, 0 as own, 0 as whole, 0 as by_page, 0 as by_link, 0 as by_label, null::uuid[] as mentions,
           ((select count(*) from ordered o) > 20000 or exists (select 1 from counted c where c.rn > cap)) as capped,
           0::bigint as ord
    union all
    select c.id, c.own, c.whole, c.by_page, c.by_link, c.by_label,
           case when c.by_mention then array(select substr(l, 2)::uuid from public.search_passages s, unnest(links) l
                                              where s.id = c.id and s.lexemes @> array[l] order by l) end,  -- after the cap
           false, c.ord
      from counted c where c.rn <= cap) x
   order by x.ord;
end $$;

-- Pages for Pages: each word on any card of the page whose source the viewer's tags reach, joined by page, or the
-- words joined as the start of a name's key. Each matched card comes back with its masks, the route
-- grading the tiers. In a query of small words alone each is required, from its first letter, so `the s` finds
-- names holding both. With any_word, a page that holds some of the words comes after those, and the 400 are shared
-- out among the pages the filters keep: each word that is not small first gets its best 2 pages, by whole word, joined
-- key, a name's start before a type's or a field's, then newest by the card's own time, then the pages with the most
-- words, each word's taking turns at a tie, and the cut's last ties go to the newest card, then the ID. A page matched
-- only by its own type, or of the type a word names, takes none of that word's reserved places (D-261222-453).
create or replace function hoard_search_card_ids(slots jsonb, filters jsonb default '{}', cap int default 400, any_word boolean default false)
  returns table (page_id uuid, id bigint, matched int, named int, whole int, joined boolean, capped boolean)
  language plpgsql stable security definer
  set search_path = pg_catalog, public, pg_temp
  set enable_seqscan = off set enable_indexscan = off set enable_indexonlyscan = off set jit = off
  set plan_cache_mode = force_custom_plan as $$
declare
  vt text[] := public.hoard_search_tags();
  n int := jsonb_array_length(public.hoard_search_slots(slots));
  all_small boolean := true;
  req int := 0;
  big int := 0;          -- the slots that are not small words
  slot jsonb;
  i int := 0;
  keys text[];
  kn text[] := '{}';
  qn tsquery[] := '{}';
  qa tsquery[] := '{}';  -- each slot's name keys alone, for the mask of words a page's names hold
  qt tsquery[] := '{}';  -- each slot's keys but its type words, for a page matched by more than its type
  ty text[] := '{}';     -- each slot's page type, when the word is a type's word whole
  joined_word text := '';
  qj tsquery;
  sess uuid := (filters ->> 'session')::uuid;
  sp uuid[];
  types text[] := array(select jsonb_array_elements_text(coalesce(filters -> 'types', '[]')));
  statuses text[] := array(select jsonb_array_elements_text(coalesce(filters -> 'statuses', '[]')));
begin
  if jsonb_typeof(slots) is distinct from 'array' or n not between 1 and 10 or cap not between 1 and 400 then
    raise exception 'search refused' using errcode = 'invalid_parameter_value';
  end if;
  if sess is not null then
    sp := public.hoard_search_session(sess, vt);
    if not (sess = any(sp)) then
      return query select null::uuid, null::bigint, 0, 0, 0, false, false;
      return;
    end if;
  end if;
  for slot in select x from jsonb_array_elements(slots) x loop
    if ts_lexize('english_stem', public.hoard_search_word(slot #>> '{forms,0}')) is distinct from '{}'::text[] then
      all_small := false;
      big := big | (1 << i);
    end if;
    joined_word := joined_word || (slot #>> '{forms,0}');
    i := i + 1;
  end loop;
  -- A small word is optional in names while another word is not small. In a query of small words alone each is
  -- required, with its name keys from 1 letter.
  i := 0;
  for slot in select x from jsonb_array_elements(slots) x loop
    if all_small or (big >> i) & 1 = 1 then
      req := req | (1 << i);
    end if;
    keys := public.hoard_search_keys(slot, 'name');
    kn := kn || array[public.hoard_search_row(keys)];
    qn := qn || array_to_string(keys, ' | ')::tsquery;
    qa := qa || array_to_string(array(select k from unnest(keys) k where k ~ '^''n'), ' | ')::tsquery;
    qt := qt || array_to_string(array(select k from unnest(keys) k where k !~ '^''y'), ' | ')::tsquery;
    ty := ty || (slot ->> 'type');
    i := i + 1;
  end loop;
  qj := (quote_literal('k' || left(joined_word, 64)) || ':*')::tsquery;
  kn := kn || array[public.hoard_search_row(array[quote_literal('k' || left(joined_word, 64)) || ':*'])];
  return query
  with hit as (
    select distinct h.id from (select public.hoard_search_query(kn, vt, true) as q offset 0) q,
           lateral (select c.id from public.search_cards c where public.hoard_search_terms(c.tags, c.lexemes) @@ q) h),
  cards as (
    select c.id, c.page_id, c.written_at, v.matched, v.named, v.untyped, v.whole, (array_to_tsvector(c.lexemes) @@ qj) as joined
      from hit join public.search_cards c on c.id = hit.id
           and (select src.tags && vt
                       and (src.part = 'page'
                         or (src.part in ('secret', 'value', 'log', 'path')
                             and src.page_id in (select r from public.hoard_search_pages_reached(vt) r))
                         or (src.part = 'note' and exists (
                               select 1 from public.page_notes x
                                where x.id = src.note_id
                                  and (x.page_id is null or x.author_id = (select public.hoard_search_me())
                                       or x.page_id in (select r from public.hoard_search_pages_reached(vt) r))))
                         or (src.part = 'pin' and src.page_id in (select r from public.hoard_search_pages_reached(vt) r)
                             and exists (
                               select 1 from public.map_pins m
                                where m.id = src.pin_id
                                  and (m.owner_id is null or m.owner_id = (select public.hoard_search_me())
                                       or (m.owner_id, m.page_id) in (
                                            select k.owner_id, k.page_id
                                              from public.hoard_search_pins_staying(vt) k))
                                  and (m.owner_id = (select public.hoard_search_me())
                                       or (m.owner_id is null and (select public.hoard_search_dm(vt)))
                                       or (m.target_id is null and not m.had_target)
                                       or m.target_id in (select r from public.hoard_search_pages_reached(vt) r)))))
                  from public.search_sources src where src.id = c.source_id)
           and not public.hoard_search_shadowed(c.page_id, c.part, c.value_id, vt),
           lateral (select coalesce(sum(1 << (k - 1)) filter (where array_to_tsvector(c.lexemes) @@ qn[k]), 0)::int as matched,
                           coalesce(sum(1 << (k - 1)) filter (where array_to_tsvector(c.lexemes) @@ qa[k]), 0)::int as named,
                           coalesce(sum(1 << (k - 1)) filter (where array_to_tsvector(c.lexemes) @@ qt[k]), 0)::int as untyped,
                           coalesce(sum(1 << (k - 1)) filter (where c.lexemes && array[
                             'n' || (slots -> (k - 1) -> 'forms' ->> 0), 'y' || (slots -> (k - 1) -> 'forms' ->> 0),
                             'f' || (slots -> (k - 1) -> 'forms' ->> 0)]), 0)::int as whole
                      from generate_subscripts(qn, 1) k) v),
  pages as (                                             -- the filters first, so a page they leave out takes no place
    select c.page_id, bit_or(c.matched) as m, bit_or(c.named) as nm, bit_or(c.untyped) as ut, bit_or(c.whole) as wh,
           bool_or(c.joined) as j, max(c.written_at) as newest, min(x.type) as type
      from cards c join public.pages x on x.id = c.page_id
     where (cardinality(types) = 0 or x.type = any(types))
       and (cardinality(statuses) = 0 or public.hoard_search_status(c.page_id, vt) = any(statuses))
       and (sess is null or c.page_id = any(sp))
     group by c.page_id
    having bool_or(c.joined) or bit_or(c.matched) & req = req or (any_word and bit_or(c.matched) & big <> 0)),
  fair as (                                              -- each page's best place among the pages of one of its words,
    select x.page_id, min(x.r) as r from (               -- where a page of the type the word names takes none
      select p.page_id, row_number() over (partition by k order by (p.wh >> k) & 1 desc, p.j desc, (p.nm >> k) & 1 desc,
                                                                    p.newest desc, p.page_id) as r
        from pages p, generate_series(0, n - 1) k
       where (p.m >> k) & 1 = 1 and (big >> k) & 1 = 1 and (p.ut >> k) & 1 = 1 and p.type is distinct from ty[k + 1]) x
     group by x.page_id),
  kept as (
    select p.*, f.r, count(*) over () as found from pages p left join fair f on f.page_id = p.page_id
     order by (p.j or p.m & req = req) desc, case when any_word then coalesce(f.r, 1000000) <= 2 end desc,
              p.j desc, bit_count(p.m::bit(10)) desc, case when any_word then f.r end, bit_count(p.wh::bit(10)) desc,
              p.newest desc, p.page_id
     limit cap),
  ranked as (
    select c.page_id, c.id, c.matched, c.named, c.whole, c.joined,
           row_number() over (order by (k.j or k.m & req = req) desc, case when any_word then coalesce(k.r, 1000000) <= 2 end desc,
                                       k.j desc, bit_count(k.m::bit(10)) desc, case when any_word then k.r end,
                                       bit_count(k.wh::bit(10)) desc, k.newest desc, c.page_id, c.id) as ord
      from cards c join kept k on k.page_id = c.page_id)
  select x.page_id, x.id, x.matched, x.named, x.whole, x.joined, x.capped from (
    select null::uuid as page_id, null::bigint as id, 0 as matched, 0 as named, 0 as whole, false as joined,
           coalesce((select max(k.found) > cap from kept k), false) as capped, 0::bigint as ord
    union all
    select r.page_id, r.id, r.matched, r.named, r.whole, r.joined, false, r.ord from ranked r) x
   order by x.ord;
end $$;

-- Names by a match inside a word (from 3 letters) or a typo (from 4): cards holding all of a word's trigrams, or one
-- of its typo keys, each then checked here against its name words, so the cap counts only true matches. Each row
-- has the masks of the words it meets inside a word and by a typo.
create or replace function hoard_search_typo_ids(words text[], filters jsonb default '{}', cap int default 400)
  returns table (page_id uuid, id bigint, typo int, inside int, capped boolean)
  language plpgsql stable security definer
  set search_path = pg_catalog, public, pg_temp
  set enable_seqscan = off set enable_indexscan = off set enable_indexonlyscan = off set jit = off
  set plan_cache_mode = force_custom_plan as $$
declare
  vt text[] := public.hoard_search_tags();
  sess uuid := (filters ->> 'session')::uuid;
  sp uuid[];
  types text[] := array(select jsonb_array_elements_text(coalesce(filters -> 'types', '[]')));
  statuses text[] := array(select jsonb_array_elements_text(coalesce(filters -> 'statuses', '[]')));
begin
  if cardinality(words) not between 1 and 10 or cap not between 1 and 400 then
    raise exception 'search refused' using errcode = 'invalid_parameter_value';
  end if;
  if sess is not null then
    sp := public.hoard_search_session(sess, vt);
    if not (sess = any(sp)) then
      return query select null::uuid, null::bigint, 0, 0, false;
      return;
    end if;
  end if;
  if not exists (select 1 from unnest(words) x where length(public.hoard_search_word(x)) >= 3) then
    return query select null::uuid, null::bigint, 0, 0, false;
    return;
  end if;
  return query
  with hit as (
    select distinct h.id from (select public.hoard_search_typo_query(words, vt) as q offset 0) q,
           lateral (select c.id from public.search_cards c where public.hoard_search_terms(c.tags, c.lexemes) @@ q) h),
  scored as (
    select c.page_id, c.id, v.typo, v.inside
      from hit join public.search_cards c on c.id = hit.id
           and (select src.tags && vt
                       and (src.part = 'page'
                         or (src.part in ('secret', 'value', 'log', 'path')
                             and src.page_id in (select r from public.hoard_search_pages_reached(vt) r))
                         or (src.part = 'note' and exists (
                               select 1 from public.page_notes x
                                where x.id = src.note_id
                                  and (x.page_id is null or x.author_id = (select public.hoard_search_me())
                                       or x.page_id in (select r from public.hoard_search_pages_reached(vt) r))))
                         or (src.part = 'pin' and src.page_id in (select r from public.hoard_search_pages_reached(vt) r)
                             and exists (
                               select 1 from public.map_pins m
                                where m.id = src.pin_id
                                  and (m.owner_id is null or m.owner_id = (select public.hoard_search_me())
                                       or (m.owner_id, m.page_id) in (
                                            select k.owner_id, k.page_id
                                              from public.hoard_search_pins_staying(vt) k))
                                  and (m.owner_id = (select public.hoard_search_me())
                                       or (m.owner_id is null and (select public.hoard_search_dm(vt)))
                                       or (m.target_id is null and not m.had_target)
                                       or m.target_id in (select r from public.hoard_search_pages_reached(vt) r)))))
                  from public.search_sources src where src.id = c.source_id)
           and not public.hoard_search_shadowed(c.page_id, c.part, c.value_id, vt),
           lateral (select coalesce(sum(1 << (k - 1)) filter (where exists (
                             select 1 from unnest(c.lexemes) l where l like 'n%' and public.hoard_search_typo(words[k], substr(l, 2))
                                                                and not starts_with(substr(l, 2), words[k]))), 0)::int as typo,
                           coalesce(sum(1 << (k - 1)) filter (where length(words[k]) >= 3 and exists (
                             select 1 from unnest(c.lexemes) l where l like 'n%' and strpos(substr(l, 2), words[k]) > 1)), 0)::int as inside
                      from generate_subscripts(words, 1) k) v
     where (v.typo | v.inside) <> 0
       and (cardinality(types) = 0 or exists (select 1 from public.pages x where x.id = c.page_id and x.type = any(types)))
       and (cardinality(statuses) = 0 or public.hoard_search_status(c.page_id, vt) = any(statuses))
       and (sess is null or c.page_id = any(sp))),
  ranked as (
    select s.*, count(*) over () as found,
           row_number() over (order by bit_count((s.typo | s.inside)::bit(10)) desc, s.page_id, s.id) as ord
      from scored s)
  select x.page_id, x.id, x.typo, x.inside, x.capped from (
    select null::uuid as page_id, null::bigint as id, 0 as typo, 0 as inside,
           coalesce((select max(r.found) > cap from ranked r), false) as capped, 0::bigint as ord
    union all
    select r.page_id, r.id, r.typo, r.inside, false, r.ord from ranked r where r.ord <= cap) x
   order by x.ord;
end $$;

-- The places that link these pages, for Mentioned in, and only for targets whose source the viewer's tags reach, so
-- no caller learns what links to a page they cannot read. One row for each page and target among cards, whichever
-- of its cards hold the link, and one for each passage. A Type or Status filter narrows the targets, and a Session
-- keeps the places in that session, its cards and passages alike found by the session's `p` key (D-261222-451).
create or replace function hoard_search_link_ids(targets uuid[], filters jsonb default '{}', cap int default 2000)
  returns table (kind text, id bigint, page_id uuid, target uuid, capped boolean)
  language plpgsql stable security definer
  set search_path = pg_catalog, public, pg_temp
  set enable_seqscan = off set enable_indexscan = off set enable_indexonlyscan = off set jit = off
  set plan_cache_mode = force_custom_plan as $$
declare
  vt text[] := public.hoard_search_tags();
  ts uuid[];
  keys text[];
  sess uuid := (filters ->> 'session')::uuid;
  types text[] := array(select jsonb_array_elements_text(coalesce(filters -> 'types', '[]')));
  statuses text[] := array(select jsonb_array_elements_text(coalesce(filters -> 'statuses', '[]')));
begin
  if cardinality(targets) not between 1 and 3 or cap not between 1 and 2000 then
    raise exception 'search refused' using errcode = 'invalid_parameter_value';
  end if;
  ts := array(select t from unnest(public.hoard_search_reads(targets, vt)) t
               where (cardinality(types) = 0 or exists (select 1 from public.pages x where x.id = t and x.type = any(types)))
                 and (cardinality(statuses) = 0 or public.hoard_search_status(t, vt) = any(statuses)));
  if cardinality(ts) = 0 or (sess is not null and cardinality(public.hoard_search_reads(array[sess], vt)) = 0) then
    return query select null::text, null::bigint, null::uuid, null::uuid, false;
    return;
  end if;
  keys := array(select quote_literal('l' || replace(t::text, '-', '')) from unnest(ts) t);
  return query
  with hit as (
    select 'card'::text as kind, h.id from (select case when sess is null then public.hoard_search_query(array[public.hoard_search_row(keys)], vt, true)
                                                        else public.hoard_search_query(array[public.hoard_search_row(keys),   -- a Session's own alone
                                                               public.hoard_search_row(array[quote_literal('p' || replace(sess::text, '-', ''))])], vt)
                                                   end as q offset 0) q,
           lateral (select c.id from public.search_cards c where public.hoard_search_terms(c.tags, c.lexemes) @@ q) h
    union
    select 'passage', h.id from (select case when sess is null then public.hoard_search_query(array[public.hoard_search_row(keys)], vt, true)
                                             else public.hoard_search_query(array[public.hoard_search_row(keys),   -- a Session's own alone
                                                    public.hoard_search_row(array[quote_literal('p' || replace(sess::text, '-', ''))])], vt)
                                        end as q offset 0) q,
           lateral (select s.id from public.search_passages s where public.hoard_search_terms(s.tags, s.lexemes) @@ q) h),
  places as (
    select hit.kind, hit.id, coalesce(c.page_id, s.page_id,
             (select x.page_id from public.page_notes x where x.id = s.note_id
                 and x.page_id in (select r from public.hoard_search_pages_reached(vt) r))) as page_id,
           t as target
      from hit
      left join public.search_cards c on hit.kind = 'card' and c.id = hit.id
      left join public.search_passages s on hit.kind = 'passage' and s.id = hit.id
      cross join unnest(ts) t
     where (select src.tags && vt
                   and (src.part = 'page'
                     or (src.part in ('secret', 'value', 'log', 'path')
                         and src.page_id in (select r from public.hoard_search_pages_reached(vt) r))
                     or (src.part = 'note' and exists (
                           select 1 from public.page_notes x
                            where x.id = src.note_id
                              and (x.page_id is null or x.author_id = (select public.hoard_search_me())
                                   or x.page_id in (select r from public.hoard_search_pages_reached(vt) r))))
                     or (src.part = 'pin' and src.page_id in (select r from public.hoard_search_pages_reached(vt) r)
                         and exists (
                           select 1 from public.map_pins m
                            where m.id = src.pin_id
                              and (m.owner_id is null or m.owner_id = (select public.hoard_search_me())
                                   or (m.owner_id, m.page_id) in (
                                        select k.owner_id, k.page_id
                                          from public.hoard_search_pins_staying(vt) k))
                              and (m.owner_id = (select public.hoard_search_me())
                                   or (m.owner_id is null and (select public.hoard_search_dm(vt)))
                                   or (m.target_id is null and not m.had_target)
                                   or m.target_id in (select r from public.hoard_search_pages_reached(vt) r)))))
              from public.search_sources src where src.id = coalesce(c.source_id, s.source_id))
       and coalesce(c.lexemes, s.lexemes) @> array['l' || replace(t::text, '-', '')]
       and (c.id is null or not public.hoard_search_shadowed(c.page_id, c.part, c.value_id, vt))),
  one as (                                               -- a page's cards make one place for each target
    select distinct on (p.kind, case when p.kind = 'card' then 0 else p.id end, p.page_id, p.target) p.*
      from places p
     where sess is null or p.page_id = sess
     order by p.kind, case when p.kind = 'card' then 0 else p.id end, p.page_id, p.target, p.id),
  ranked as (
    select o.*, count(*) over () as found, row_number() over (order by (o.kind = 'card') desc, o.page_id, o.id) as ord from one o)
  select x.kind, x.id, x.page_id, x.target, x.capped from (
    select null::text as kind, null::bigint as id, null::uuid as page_id, null::uuid as target,
           coalesce((select max(r.found) > cap from ranked r), false) as capped, 0::bigint as ord
    union all
    select r.kind, r.id, r.page_id, r.target, false, r.ord from ranked r where r.ord <= cap) x
   order by x.ord;
end $$;

-- Importance: how many pages the viewer reads link to each target (D-261222-427), counted through the link keys of
-- entries whose source the viewer's tags reach, up to 100 a target. The targets go in chunks of 100 keys, in order,
-- and the chunks are merged before anything is counted, so every target is counted however many are asked.
create or replace function hoard_search_link_counts(targets uuid[]) returns table (target uuid, pages int)
  language plpgsql stable security definer
  set search_path = pg_catalog, public, pg_temp
  set enable_seqscan = off set enable_indexscan = off set enable_indexonlyscan = off set jit = off
  set plan_cache_mode = force_custom_plan as $$
declare
  vt text[] := public.hoard_search_tags();
  ts uuid[];
  keys text[];
begin
  if cardinality(targets) not between 1 and 400 then
    raise exception 'search refused' using errcode = 'invalid_parameter_value';
  end if;
  ts := public.hoard_search_reads(targets, vt);
  if cardinality(ts) = 0 then return; end if;
  keys := array(select 'l' || replace(t::text, '-', '') from unnest(ts) t order by t);
  return query
  with hit as (
    select h.page_id, h.lexemes
      from generate_series(0, (cardinality(keys) - 1) / 100) ch,
           lateral (select public.hoard_search_query(array[public.hoard_search_row(
                             array(select quote_literal(k) from unnest(keys[ch * 100 + 1 : ch * 100 + 100]) k))], vt, true)
                           as q offset 0) q,
           lateral (select c.page_id, c.lexemes, c.source_id from public.search_cards c where public.hoard_search_terms(c.tags, c.lexemes) @@ q
                    union all
                    select s.page_id, s.lexemes, s.source_id from public.search_passages s
                     where public.hoard_search_terms(s.tags, s.lexemes) @@ q and s.page_id is not null) h
     where (select src.tags && vt
                   and (src.part = 'page'
                     or (src.part in ('secret', 'value', 'log', 'path')
                         and src.page_id in (select r from public.hoard_search_pages_reached(vt) r))
                     or (src.part = 'note' and exists (
                           select 1 from public.page_notes x
                            where x.id = src.note_id
                              and (x.page_id is null or x.author_id = (select public.hoard_search_me())
                                   or x.page_id in (select r from public.hoard_search_pages_reached(vt) r))))
                     or (src.part = 'pin' and src.page_id in (select r from public.hoard_search_pages_reached(vt) r)
                         and exists (
                           select 1 from public.map_pins m
                            where m.id = src.pin_id
                              and (m.owner_id is null or m.owner_id = (select public.hoard_search_me())
                                   or (m.owner_id, m.page_id) in (
                                        select k.owner_id, k.page_id
                                          from public.hoard_search_pins_staying(vt) k))
                              and (m.owner_id = (select public.hoard_search_me())
                                   or (m.owner_id is null and (select public.hoard_search_dm(vt)))
                                   or (m.target_id is null and not m.had_target)
                                   or m.target_id in (select r from public.hoard_search_pages_reached(vt) r)))))
              from public.search_sources src where src.id = h.source_id)),
  asked as (                                            -- each row's asked keys first, then distinct, so no list of words is kept
    select distinct hit.page_id, k from hit, unnest(hit.lexemes) k where k = any(keys) and hit.page_id <> substr(k, 2)::uuid)
  select substr(k, 2)::uuid, least(count(*), 100)::int from asked group by k order by k;
end $$;
```

```sql
-- Appendix F, part 5: the build's own steps, reader keys given back, policies and grants.

-- The server's own work: each runs only with no account in scope, as hoard_purge_campaign() does, but
-- hoard_search_wake(), which milestone 6's join, pass to the DMs and change of role call.
-- The sources of a campaign the build owes, read from the queue's two indexes: queued ones first, then those behind
-- the index's version, then the ones whose rebuild failed, none waiting. Each comes with the member that reads it, by
-- the tag functions, through whom the build reads it under the policies: its owner or author first, then a DM, then
-- anyone. None for one that no current member reads, which the build marks waiting until a change wakes it.
create or replace function hoard_search_due(c uuid, version int, n int)
  returns table (source_id bigint, page_id uuid, part text, secret_id uuid, value_id uuid, note_id uuid, entry_id uuid,
                 pin_id uuid, reader uuid)
  language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if public.hoard_account_id() is not null or c is null or n not between 1 and 500 then return; end if;
  return query
  with mt as (
    select m.account_id, m.role, m.joined_at, public.hoard_search_member_tags(c, m.account_id) as t
      from public.campaign_members m where m.campaign_id = c),
  q as (
    select * from ((select s.*, 1 as o from public.search_sources s
                     where s.campaign_id = c and s.queued_at is not null and not s.waiting and not s.failed
                     order by s.queued_at limit n)
                   union all
                   (select s.*, 2 from public.search_sources s
                     where s.campaign_id = c and s.version < hoard_search_due.version and not s.waiting and s.queued_at is null
                     order by s.version, s.id limit n)
                   union all
                   (select s.*, 3 from public.search_sources s
                     where s.campaign_id = c and s.queued_at is not null and not s.waiting and s.failed
                     order by s.queued_at limit n)) x
     limit n)
  select q.id, q.page_id, q.part, q.secret_id, q.value_id, q.note_id, q.entry_id, q.pin_id,
         (select mt.account_id from mt where mt.t && q.tags
           order by (mt.account_id is not distinct from case q.part
                       when 'page' then (select p.owner_id from public.pages p where p.id = q.page_id)
                       when 'note' then (select x.author_id from public.page_notes x where x.id = q.note_id)
                       when 'pin' then (select x.owner_id from public.map_pins x where x.id = q.pin_id) end) desc,
                    (mt.role = 'dm') desc, mt.joined_at, mt.account_id
           limit 1)
    from q order by q.o, q.queued_at, q.version, q.id;
end $$;

-- Sources built at a version, found waiting, or whose rebuild failed, in the build's own transaction. It takes the
-- campaign's lock shared before anything else, as hoard_search_wake() takes it alone, so a member's return and its
-- wake either come before the test below or wait for this transaction, and a wake is never lost. Each source row is
-- locked, its entries take its current tags in place, and its queue mark is cleared, unless a change marked it after
-- the build began, so that change is built again. A source found waiting is marked so only when, under the lock, no
-- member's tags meet its own, and otherwise stays owed. A failed source goes behind the others. It gives up on any lock
-- after 100 ms, as a queued page's batch does, so a store that holds one of these rows and wants another the build
-- holds meets no deadlock: the build gives way and runs the turn again after a pause (section 6).
create or replace function hoard_search_built(c uuid, version int, began timestamptz, sources jsonb) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  x record;
begin
  if public.hoard_account_id() is not null or not public.hoard_no_preview() or c is null then return false; end if;
  perform set_config('lock_timeout', '100ms', true);
  perform pg_advisory_xact_lock_shared(public.hoard_campaign_lock(c));
  for x in select b.id, b.tags, coalesce(j.waiting, false) as waiting, coalesce(j.failed, false) as failed
             from jsonb_to_recordset(sources) j(id bigint, waiting boolean, failed boolean)
             join public.search_sources b on b.id = j.id and b.campaign_id = c
            order by b.id for update of b loop
    if x.failed then
      update public.search_sources set failed = true, queued_at = now() where id = x.id;
    elsif x.waiting then
      if not exists (select 1 from public.campaign_members m
                      where m.campaign_id = c and public.hoard_search_member_tags(c, m.account_id) && x.tags) then
        update public.search_sources set waiting = true where id = x.id;
      end if;
    else
      perform public.hoard_search_retag_entries(x.id);
      update public.search_sources b set version = hoard_search_built.version, failed = false,
             queued_at = case when b.queued_at <= began then null else b.queued_at end
       where b.id = x.id;
    end if;
  end loop;
  return true;
end $$;

-- An upgrade's step: the source rows of whatever exists without one. It walks the campaign one table at a time, in
-- the order of hoard_search_walk_steps(), each by its key after the cursor it is sent, and makes at most n rows a
-- call, so a page of 50,000 secrets or a map at every cap takes its turn in short transactions like any other. A
-- table keyed by page walks the campaign's pages in ID order and each page's rows in ID order through the table's
-- own key, and the notes with no page go last, by ID. It answers the cursor to send next, and no row once past the
-- last. Each source's trigger computes its tags as the row is made.
create or replace function hoard_search_walk_steps() returns text[] language sql immutable as $$
  select array['page', 'secret', 'value', 'note', 'log', 'pin', 'path', 'loose note'] $$;
create or replace function hoard_search_make_sources(c uuid, step text, after_page uuid, after_id uuid, n int)
  returns table (next_step text, next_page uuid, next_id uuid)
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  ap uuid := coalesce(after_page, '00000000-0000-0000-0000-000000000000');
  ai uuid := coalesce(after_id, '00000000-0000-0000-0000-000000000000');
  pg uuid[];
  ids uuid[];
  steps text[] := public.hoard_search_walk_steps();
begin
  if public.hoard_account_id() is not null or not public.hoard_no_preview() or c is null or n not between 1 and 1000
     or not step = any(steps) then
    return;
  end if;
  if step = 'page' then
    select array_agg(p.id order by p.id), array_agg(p.id order by p.id) into pg, ids
      from (select p.id from public.pages p where p.campaign_id = c and p.id > ai order by p.id limit n) p;
  elsif step = 'loose note' then
    select array_agg(null::uuid), array_agg(x.id order by x.id) into pg, ids
      from (select x.id from public.page_notes x where x.campaign_id = c and x.page_id is null and x.id > ai order by x.id limit n) x;
  else
    select array_agg(k.page_id order by k.page_id, k.id), array_agg(k.id order by k.page_id, k.id) into pg, ids
      from (select x.page_id, x.id
              from public.pages p
             cross join lateral (
                   select x.page_id, x.id from public.page_secrets x
                    where step = 'secret' and x.page_id = p.id and (p.id > ap or x.id > ai)
                   union all
                   select x.page_id, x.id from public.page_true_values x
                    where step = 'value' and x.page_id = p.id and (p.id > ap or x.id > ai)
                   union all
                   select x.page_id, x.id from public.page_notes x
                    where step = 'note' and x.page_id = p.id and (p.id > ap or x.id > ai)
                   union all
                   select x.page_id, x.id from public.session_log x
                    where step = 'log' and x.page_id = p.id and (p.id > ap or x.id > ai)
                   union all
                   select x.page_id, x.id from public.map_pins x
                    where step = 'pin' and x.campaign_id = c and x.page_id = p.id and (p.id > ap or x.id > ai)
                   union all
                   select x.page_id, x.id from public.map_paths x
                    where step = 'path' and x.campaign_id = c and x.page_id = p.id and (p.id > ap or x.id > ai)
                   order by 2 limit n) x
             where p.campaign_id = c and p.id >= ap
             order by p.id, x.id limit n) k;
  end if;
  insert into public.search_sources (campaign_id, page_id, part, secret_id, value_id, note_id, entry_id, pin_id, path_id)
  select c, case when step in ('note', 'loose note') then null else k.p end, case when step = 'loose note' then 'note' else step end,
         case when step = 'secret' then k.i end, case when step = 'value' then k.i end,
         case when step in ('note', 'loose note') then k.i end, case when step = 'log' then k.i end,
         case when step = 'pin' then k.i end, case when step = 'path' then k.i end
    from unnest(pg, ids) k(p, i)
  on conflict do nothing;
  if coalesce(cardinality(ids), 0) = n then
    return query select step, pg[n], ids[n];
  elsif step <> steps[cardinality(steps)] then
    return query select steps[array_position(steps, step) + 1], null::uuid, null::uuid;
  end if;
end $$;

-- The campaign's version is recorded once none of its sources that is not waiting is owed. Every source has its row by
-- then: its trigger made it, a write definer did, or the build's walk after the upgrade.
create or replace function hoard_search_finish(c uuid, version int) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if public.hoard_account_id() is not null or not public.hoard_no_preview() or c is null then return false; end if;
  if exists (select 1 from public.search_sources s where s.campaign_id = c and s.queued_at is not null and not s.waiting)
     or exists (select 1 from public.search_sources s where s.campaign_id = c and s.version < hoard_search_finish.version and not s.waiting) then
    return false;
  end if;
  insert into public.search_builds (campaign_id, version) values (c, version)
    on conflict (campaign_id) do update set version = excluded.version, built_at = now();
  return true;
end $$;

-- A change that may give a waiting source a reader wakes every waiting source of the campaign: milestone 6's join,
-- rejoin and pass to the DMs, and a role change. A change of a source's own tags wakes it as it sets them. It takes
-- the campaign's lock alone, against hoard_search_built()'s shared hold, so no build marks a source waiting after it.
create or replace function hoard_search_wake(c uuid) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
begin
  if c is null or not public.hoard_no_preview() then return; end if;
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(c));
  update public.search_sources set waiting = false where campaign_id = c and waiting;
  perform pg_notify('hoard_search_queue', c::text);
end $$;

-- Gives reader keys back while the count has room, at the end of a turn of the build (section 6, item 5): each withheld
-- source whose count fits what is left, oldest first, is given back and queued, and one that does not fit is passed
-- over, so a large source never holds back a smaller one behind it. A source with an entry whose keys would pass a
-- tsvector's size stays withheld whatever the room. While a source of the campaign is queued that is neither waiting
-- nor failed it gives nothing and sends the notice: that source is being written, or was given back and is not written
-- yet, and the keys it lacks would look like room. It looks for one only once it holds the count's lock and has read
-- the count, so a store that commits while it waits for the lock, its rest queued, is seen. A failed one is let pass,
-- so a source that always fails holds back no giving back, and a failed rebuild that stopped halfway can make room look
-- larger once: the sources given back on it are written, and the failed source, once its rebuild succeeds, is withheld
-- and weighed at its true size. It takes the count's lock, then each source's row, both under a lock timeout of 100 ms,
-- reads the row again, clears its mark to be weighed again (`reweigh`) and only then measures its entries, so a writer
-- of that source either committed first and is measured, or waits for this transaction and marks the row again (section
-- 6). A call weighs at most 1,000 sources and writes or locks no other, with no mark written up front. An open sweep
-- goes on from `regrant_from` up to `regrant_to`, the highest withheld ID when it began, so no source withheld since
-- can draw it out. With no sweep open it walks the marked sources first, and begins a sweep only once none is marked
-- and the room is larger than the room recorded: a source passed over needed more than that room, and a source withheld
-- since was marked when it was (hoard_search_entry_tags()). The room recorded is the least that any transaction of the
-- sweep, or the walk, left. It sends the notice while the campaign stays due: it gave a source back, which the next
-- turn writes, a sweep is open, a marked source is left, or a source stays withheld while the room is above the room
-- recorded, as when a sweep ends with more room than it found.
create or replace function hoard_search_regrant(c uuid) returns int
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  b record;
  r record;
  x bigint;
  ids bigint[];
  sweep boolean := false;
  ended boolean := false;
  prior bigint;
  room bigint;
  words bigint;
  widest bigint;
  need bigint;
  given int := 0;
begin
  if public.hoard_account_id() is not null or not public.hoard_no_preview() or c is null then return 0; end if;
  perform set_config('lock_timeout', '100ms', true);
  perform pg_advisory_xact_lock(public.hoard_search_count_lock(c));
  perform public.hoard_search_count_take(c);
  select y.reader_keys, y.regrant_room, y.regrant_from, y.regrant_to into b from public.search_builds y where y.campaign_id = c;
  if exists (select 1 from public.search_sources s
              where s.campaign_id = c and s.queued_at is not null and not s.waiting and not s.failed) then
    perform pg_notify('hoard_search_queue', c::text);
    return 0;
  end if;
  room := public.hoard_search_allowance() - b.reader_keys;
  prior := b.regrant_room;
  if b.regrant_from is not null then
    sweep := true;
  elsif exists (select 1 from public.search_sources s where s.campaign_id = c and s.withheld and s.reweigh) then
    sweep := false;
  elsif b.regrant_room is null or room > b.regrant_room then
    select max(s.id) into b.regrant_to from public.search_sources s where s.campaign_id = c and s.withheld;
    sweep := true;
    b.regrant_from := 0;
    prior := null;
  else
    return 0;
  end if;
  if sweep then
    ids := array(select s.id from public.search_sources s
                  where s.campaign_id = c and s.withheld and s.id > b.regrant_from and s.id <= b.regrant_to
                  order by s.id limit 1000);
    ended := cardinality(ids) < 1000 or ids[1000] = b.regrant_to;
  else
    ids := array(select s.id from public.search_sources s
                  where s.campaign_id = c and s.withheld and s.reweigh order by s.id limit 1000);
  end if;
  foreach x in array ids loop
    select s.tags, s.withheld, s.reweigh into r from public.search_sources s where s.id = x for no key update;
    continue when not coalesce(r.withheld, false);
    if r.reweigh then
      update public.search_sources set reweigh = false where id = x;
    end if;
    select coalesce(sum(cardinality(e.lexemes)), 0), coalesce(max(public.hoard_search_key_bytes(r.tags, e.lexemes)), 0)
      into words, widest
      from (select p.lexemes from public.search_passages p where p.source_id = x
            union all select k.lexemes from public.search_cards k where k.source_id = x
            union all select l.lexemes from public.search_labels l where l.source_id = x) e;
    need := greatest(public.hoard_search_readers(r.tags) - 1, 0)::bigint * words;
    if widest <= 900000 and (need = 0 or need <= room) then
      update public.search_sources set withheld = false, queued_at = coalesce(queued_at, clock_timestamp()) where id = x;
      room := room - need;
      given := given + 1;
    end if;
  end loop;
  if not exists (select 1 from public.search_sources s where s.campaign_id = c and s.withheld) then
    prior := null;
    room := null;
  end if;
  update public.search_builds
     set regrant_from = case when sweep and not ended then ids[cardinality(ids)] end,
         regrant_to = case when sweep and not ended then b.regrant_to end,
         regrant_room = least(coalesce(prior, room), room)
   where campaign_id = c;
  if given > 0 or (sweep and not ended) or prior < room
     or exists (select 1 from public.search_sources s where s.campaign_id = c and s.withheld and s.reweigh) then
    perform pg_notify('hoard_search_queue', c::text);
  end if;
  return given;
end $$;

-- Whether the asker is a DM outside a preview while some source of the campaign that the DM reads now goes without
-- reader keys, which the search tells the DMs alone (section 5.4). It names only sources whose tags hold `d`,
-- and each passes the read definers' test: the source's tags meet the DM's, and the rows it depends on reach the DM
-- as they stand, the page's own row, a note's page unless the DM wrote the note, and for a pin its map, its owner's
-- right to the map and its target unless it is a DM pin. So a source the DM read until its page was made Only me, its
-- tags not yet set by the page's batches, never turns the flag on.
create or replace function hoard_search_withheld() returns boolean language plpgsql stable security definer
  set search_path = pg_catalog, public, pg_temp set plan_cache_mode = force_custom_plan as $$
declare
  vt text[] := public.hoard_search_tags();
  d text;
begin
  if public.hoard_viewer_role() is distinct from 'dm' or public.hoard_preview() <> '' then return false; end if;
  d := (select k.search_no || '.d' from public.campaigns k where k.id = public.hoard_campaign_id());
  return exists (
    select 1 from public.search_sources src
     where src.campaign_id = public.hoard_campaign_id() and src.withheld and src.tags @> array[d] and src.tags && vt
       and (src.part = 'page'
         or (src.part in ('secret', 'value', 'log', 'path')
             and src.page_id in (select r from public.hoard_search_pages_reached(vt) r))
         or (src.part = 'note' and exists (
               select 1 from public.page_notes x
                where x.id = src.note_id
                  and (x.page_id is null or x.author_id = (select public.hoard_search_me())
                       or x.page_id in (select r from public.hoard_search_pages_reached(vt) r))))
         or (src.part = 'pin' and src.page_id in (select r from public.hoard_search_pages_reached(vt) r)
             and exists (
               select 1 from public.map_pins m
                where m.id = src.pin_id
                  and (m.owner_id is null or m.owner_id = (select public.hoard_search_me())
                       or (m.owner_id, m.page_id) in (select k.owner_id, k.page_id from public.hoard_search_pins_staying(vt) k))
                  and (m.owner_id = (select public.hoard_search_me())
                       or (m.owner_id is null and (select public.hoard_search_dm(vt)))
                       or (m.target_id is null and not m.had_target)
                       or m.target_id in (select r from public.hoard_search_pages_reached(vt) r))))));
end $$;

-- Read: an entry whose source's current tags meet the viewer's, its source read under the source's own policy, a
-- closed list of parts.
alter table search_cards enable row level security;
alter table search_passages enable row level security;
alter table search_labels enable row level security;
alter table search_count_owed enable row level security;
alter table search_builds enable row level security;
alter table search_sources enable row level security;
alter table search_queued_pages enable row level security;
-- A source row reads when its current tags meet the viewer's and its source reads under the source's own policy now,
-- so no ID the app's role reads out stands for a source the viewer has lost, whatever its tags still say. The app's
-- role reads its ID alone, so each entry's policy reads its source row by ID in a scalar subquery, with the viewer's
-- tags worked out once a statement: a definer that took a source's ID worked them out for every row, a third of a
-- millisecond each, and an `exists` became a hashed subplan that walked every source the viewer reads.
drop policy if exists search_sources_read on search_sources;
create policy search_sources_read on search_sources for select using (
  campaign_id = (select hoard_campaign_id()) and tags && (select hoard_search_tags())
  and case part
        when 'page' then exists (select 1 from pages p where p.campaign_id = search_sources.campaign_id and p.id = search_sources.page_id)
        when 'secret' then exists (select 1 from page_secrets x where x.page_id = search_sources.page_id and x.id = search_sources.secret_id)
        when 'value' then exists (select 1 from page_true_values x where x.page_id = search_sources.page_id and x.id = search_sources.value_id)
        when 'note' then exists (select 1 from page_notes x where x.id = search_sources.note_id)
        when 'log' then exists (select 1 from session_log x where x.page_id = search_sources.page_id and x.id = search_sources.entry_id)
        when 'pin' then exists (select 1 from map_pins x where x.id = search_sources.pin_id)
        when 'path' then exists (select 1 from map_paths x where x.page_id = search_sources.page_id and x.id = search_sources.path_id)
        else false end);
drop policy if exists search_cards_read on search_cards;
create policy search_cards_read on search_cards for select using (
  campaign_id = (select hoard_campaign_id()) and (select s.id from search_sources s where s.id = search_cards.source_id) is not null
  and exists (select 1 from pages p where p.campaign_id = search_cards.campaign_id and p.id = search_cards.page_id)
  and (value_id is null or exists (select 1 from page_true_values v where v.page_id = search_cards.page_id and v.id = search_cards.value_id)));
drop policy if exists search_passages_read on search_passages;
create policy search_passages_read on search_passages for select using (
  campaign_id = (select hoard_campaign_id()) and (select s.id from search_sources s where s.id = search_passages.source_id) is not null
  and case part
        when 'body' then exists (select 1 from pages p where p.campaign_id = search_passages.campaign_id and p.id = search_passages.page_id)
        when 'cover' then exists (select 1 from pages p where p.campaign_id = search_passages.campaign_id and p.id = search_passages.page_id)
        when 'secret' then exists (select 1 from page_secrets x where x.page_id = search_passages.page_id and x.id = search_passages.secret_id)
        when 'true_cover' then exists (select 1 from page_true_values x where x.page_id = search_passages.page_id and x.id = search_passages.value_id)
        when 'note' then exists (select 1 from page_notes x where x.id = search_passages.note_id)
        when 'log' then exists (select 1 from session_log x where x.page_id = search_passages.page_id and x.id = search_passages.entry_id)
        when 'pin' then exists (select 1 from map_pins x where x.id = search_passages.pin_id)
        when 'path' then exists (select 1 from map_paths x where x.page_id = search_passages.page_id and x.id = search_passages.path_id)
        else false end);
drop policy if exists search_builds_read on search_builds;
create policy search_builds_read on search_builds for select using (
  campaign_id = (select hoard_campaign_id()) and (select hoard_role(hoard_campaign_id())) is not null);
-- search_labels, search_count_owed and search_queued_pages have no policy for the app's role, which reaches them
-- through the definers alone.

-- Grants: the app's role reads the columns a result needs and writes nothing.
revoke all on search_cards, search_passages, search_labels, search_count_owed, search_builds, search_sources,
  search_queued_pages from hoard_test_app;
grant select (id, campaign_id, page_id, part, value_id, facts, written_at) on search_cards to hoard_test_app;
grant select (id, campaign_id, page_id, part, secret_id, value_id, note_id, entry_id, pin_id, path_id, block, piece, kind, heading,
              written_at, text, marks) on search_passages to hoard_test_app;
grant select (campaign_id, version, built_at) on search_builds to hoard_test_app;
grant select (id) on search_sources to hoard_test_app;
do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'hoard_search%' loop
    execute 'revoke all on function ' || f || ' from public';
  end loop;
end $$;
grant execute on function hoard_search_tags(), hoard_search_put_cards(uuid, jsonb), hoard_search_put_passages(uuid, text, uuid, jsonb, boolean),
  hoard_search_passage_ids(jsonb, jsonb, int), hoard_search_card_ids(jsonb, jsonb, int, boolean), hoard_search_typo_ids(text[], jsonb, int),
  hoard_search_link_ids(uuid[], jsonb, int), hoard_search_link_counts(uuid[]), hoard_search_card_stale(uuid, text, uuid),
  hoard_search_due(uuid, int, int), hoard_search_built(uuid, int, timestamptz, jsonb),
  hoard_search_finish(uuid, int), hoard_search_make_sources(uuid, text, uuid, uuid, int), hoard_search_wake(uuid),
  hoard_search_retag_queued(uuid, int), hoard_search_queued(uuid),
  hoard_search_regrant(uuid), hoard_search_withheld() to hoard_test_app;

-- The allowance of reader keys a campaign, SEARCH_READER_KEYS, which the server sends as hoard.search_reader_keys when
-- it runs the schema, goes onto the one function that reads it, so a new value holds from the schema's next run.
-- Without it the default holds, 1,000,000,000. A value outside 0 to 10,000,000,000 stops the run, as the server's own
-- check of its settings does (section 3).
do $$
declare
  v text := coalesce(current_setting('hoard.search_reader_keys', true), '');
begin
  if v = '' then
    return;
  end if;
  if v !~ '^[0-9]{1,11}$' or v::bigint > 10000000000 then
    raise exception 'SEARCH_READER_KEYS must be a whole number from 0 to 10000000000, not "%"', v
      using errcode = 'invalid_parameter_value';
  end if;
  execute format('alter function public.hoard_search_allowance() set hoard.search_reader_keys = %L', v);
end $$;

-- The read definers' temporary files, at most 64 MB a statement, which the disk's reserve counts (section 7). Only a
-- superuser, or a login granted `set on parameter temp_file_limit`, may set it, so a schema run by a login that may not
-- fails here with one message naming the grant, which docs/operations.md gives.
do $$
declare
  f regprocedure;
begin
  if has_parameter_privilege(current_user, 'temp_file_limit', 'set') then
    for f in select p.oid::regprocedure from pg_catalog.pg_proc p
              where p.pronamespace = 'public'::regnamespace
                and p.proname in ('hoard_search_session', 'hoard_search_passage_ids', 'hoard_search_card_ids',
                                  'hoard_search_typo_ids', 'hoard_search_link_ids', 'hoard_search_link_counts') loop
      execute format('alter function %s set temp_file_limit = %L', f, '64MB');
    end loop;
  else
    raise exception 'search needs temp_file_limit on its read definers, which % may not set: run "grant set on parameter temp_file_limit to %" once as a superuser, then run the schema again',
      current_user, quote_ident(current_user) using errcode = 'insufficient_privilege';
  end if;
end $$;
```

## Appendix G. Measured numbers

### The numbers that hold now

Each round below measured the SQL of its own time, and its section stays as the record. Where a later round measured a thing again, the later number holds, and the earlier one is marked as replaced or cut. Every round ran over stand-ins for the tables of milestones 6, 7 and 7b, so commit 1, on those milestones' built schema, runs the read test, the plan test and the twins again over it. These are the numbers the note rests on now:

- **Search times** under the read test (D-261223-56): [round 5's table](#after-round-5s-fixes). Every heavy search stayed within a quarter of round 4's definers or ran faster, but the searches in pins, each inside the target of 300 ms: a DM's that matches 10,000 of a Player's own pins, 100 to 162 ms against 78 to 95 in one run and 155 to 163 ms against 90 to 103 in another, a DM's in 10,000 DM pins, about 27 percent slower in both runs, and the Player's own 10,000 pins, within the noise in one run and about half again as slow in the other.
- **The read test's form** (round 5): for that search, the owner's right asked by a function once a pin took 432 to 546 ms, written inline 148 to 193 ms, a hashed set over the campaign's own pins 138 to 141 ms, and the hashed set read from the viewer's own pin sources, the form Appendix F keeps, 100 to 162 ms.
- **Reader keys** (D-261224-1, [after round 5's fixes](#after-round-5s-fixes)): a Player on 20,000 lists of their own searched in 245 to 653 ms against 822 to 1,180 ms with groups, the final form's times beside the first form with reader keys, each with the same answers, about 6 bytes of GIN index a key, one retag at the bound of 100,000 reader keys in 0.25 to 0.35 s, and the Isolation probe of two Players with the same lists.
- **The read test of the source rows** ([after round 6's fixes](#after-round-6s-fixes)): the read back of 200 passages took 15 to 21 ms, and 29 ms once in a first round, against 9.4 to 13.2 ms with round 5's policy, the read back of 200 pin passages 9.9 to 11.4 ms against 5.3 to 5.7, and `hoard_search_withheld()` at most 9.3 ms with 20,000 withheld sources the DM no longer reads.
- **The giving back** ([after round 7's fixes](#after-round-7s-fixes)): with 2,000 withheld sources and one marked, 2.8 to 7.1 ms for the marked one alone, and 311 to 749 ms for a walk of all 2,000 once room grows.
- **Bytes of keys** (round 6): an entry goes without reader keys from 875 readers for an ordinary name card, 1,613 for a passage of 40 words, 459 for 1,000 code points of prose, and 13 or 6 for the longest names, and no entry without reader keys passes 412,794 bytes.
- **Memory** (round 4): what the heaviest plans hold at 6 MiB and a connection's own memory, which section 7's sum takes. **Temporary files** (round 5's fixes): none in any search measured at the bound.
- **Rates**: a batch of 2,000 source rows in about 0.15 s (round 3's leave), the build's retag in place at about 2,700 entries a second (round 2), a full rebuild at about 1,900 passages a second and a write at about 950 (rounds 3 and 2).
- **Disk**: the passages' table at 5.7 times its text when freshly written and 7.4 times after churn (round 1), and a member's leave from a campaign at 50,000 secrets, 336 MB of log and 140 MB of tables (round 3), which the reserve keeps.
- **The hide** of a page that 5,000 sources link, inside milestone 4c's five seconds (round 3), and **the retry**'s tries (round 4).
- **Isolation**: the twins (round 1) and the plan test, which every round ran again.

Replaced: round 1's search times at 4 MB and round 3's at 16 MiB, which predate the definers' later shape and memory, round 4's times of the hold, cut with it, and round 6's list cut to one reader and passage cut to 100 readers given back at once, which now wait for the next turn.

### Round 1

Measured on 2026-12-22 against Postgres 17.11 in the development container (4 MB `work_mem`, 128 MB shared buffers), on a laptop that ran other work at the same time, its one-minute load between 8 and 25. Each time is the median of 30 runs after one warm run, with the 95th percentile where it matters, so the times carry that noise. The scripts stay outside the repository.

**The campaign.** 5,000 pages at the cap: 2,475 the party's, 1,350 the DMs', 675 chosen Players' (225 each for Bree, for Corin and for both) and 500 only-me pages of two Players, with 1,575 secrets (1,050 the DMs', 315 chosen, 210 the party's) and 123 real names. A second campaign of 1,000 pages shares the tables. 107,566 passages hold 34.4 MB of text, as much as milestone 3's stress campaign (34.5 MB), each of 20 to 100 words (headings 2 to 5) drawn by a Zipf-like rank from 6,138 words, 3 percent of them page names, with 0 to 2 links, and 1 percent of pages 300 to 400 blocks long. 6,123 cards, 3 sets of named readers, and section 5.4's tags. Every search ran as the app's role in a read-only repeatable read transaction, as the design's two statements: a definer's IDs, then the rows read back by ID under the policies.

**Under the policies, the GIN index is not used.** A Player's search for "uncle" (147 matches) written as one query under the policies read the whole table, by a sequential scan even with sequential scans off, the match a filter on every row, and was canceled at 30 s. An earlier run for "decisive", ordered by page, walked the unique index the same way and ran past 2 minutes. `@@` (`ts_match_vq`) is not leakproof, `uuid`, `int8` and `text` equality are, so the read back by ID uses its index (D-261222-434).

**Search times, ms**, with stored keys (the expression index chosen in D-261222-435 is faster, below), replaced by [the numbers that hold now](#the-numbers-that-hold-now):

| Search | DM | Player | Viewer | Rows for the Player |
| --- | --- | --- | --- | --- |
| Text "uncle", a rare word | 4.4 | 4.5 | 6.5 | 147 |
| Text "decisive" | 10.2 | 8.0 | 11.1 | 766 |
| Text "one", a common word | 48.9 | 37.7 | 39.3 | 2,000, capped |
| Text "decisive one" | 6.1 | 6.1 | 5.8 | 153 |
| Text "vellen", a name word in text | 46.8 | 35.7 | 35.5 | 2,000, capped |
| Text "sto", a word's start | 44.2 | 25.6 | 23.4 | 2,000, capped |
| Text "st", a 2-letter start | 172.1 (p95 296) | 75.0 | 66.3 | 2,000, capped |
| Names "m" | 4.1 | 4.3 | 4.1 | 400, capped |
| Names "mosswood" | 2.4 | 3.2 | 3.1 | 2 |
| Names "mirakeep mer" | 2.1, no row | 2.9, her own only-me page | 3.2, no row | 1 |
| Names "vellen alive", a name and a Status | 2.9 | 4.0 | 4.2 | 159 |
| Names "people", a type word | 3.1 | 4.2 | 4.8 | 400, capped |
| A typo, "mosswod" by trigrams | 2.3 | 4.1 | 2.9 | 167 |
| Mentioned in, one page the party reads | 2.8 | 3.9 | | 15 |
| Importance of 20 pages | 7.5 | 14.3 | 7.3 | 20 |

Reading 2,000 rows back by ID under the policies took about 25 ms of the Player's 112 ms for "st", whose IDs alone took 88 ms. The 2-letter start's cost is why section 5.1 matches a passage word's start from 3 letters.

**The twins.** 10,000 passages holding "quorvexil", a word no other text holds, were added to DM pages, searched for by the Player, then deleted:

| Design | Without them | With them | Without again |
| --- | --- | --- | --- |
| Tagged keys (this design) | 3.5 ms, 0 rows, 25 index pages | 2.9 to 3.1 ms, 0 rows, 25 index pages | 2.9 to 3.9 ms |
| One shared index of untagged words, the audience checked after the lookup | 1.3 to 1.7 ms, 0 rows, 10 index pages | 4.1 to 5.1 ms, 10,000 rows fetched and dropped by the filter, 1,554 more heap pages | 1.2 to 1.7 ms |

So the shared index costs about 3.3 ms, 0.3 µs, and a fetched row for each hidden passage holding the words, while the tagged search reads the same rows and pages whatever hidden text holds. The Player's searches for "decisive" and "one" returned the same rows with and without them in both designs, and the DM's search for "quorvexil" found its 2,000-row cap in 29.9 ms. The shared index is the faster of the two when nothing is hidden, 5.8 against 11.4 ms for "decisive", since its keys are shorter and each word is one key rather than one a tag.

**Sizes** of the passages' table with its GIN, unique and primary key indexes and TOAST, against the 34.4 MB of text it holds:

| Form | Table | GIN index | Other indexes | In all | Times the text |
| --- | --- | --- | --- | --- | --- |
| Stored tagged keys | 194.3 MB | 29.1 MB | 17.0 MB | 277.2 MB | 8.1 |
| GIN on `hoard_search_terms(tags, lexemes)`, chosen | 137.6 MB | 32.7 MB | 13.6 MB | 184.0 MB | 5.4 |
| Shared untagged keys, no lexemes column | 109.1 MB | 22.2 MB | | 134.3 MB | 3.9 |

A row averaged 1,588 bytes with stored keys (324 of text, 455 of lexemes, 611 of keys) and 974 without. The tags made 4,609,162 keys of 4,143,276 lexemes, 11 percent more. The cards took 8.0 MB with stored keys. With the expression index the same searches ran faster, DM and Player: "uncle" 5.0 and 4.1 ms (6.1 and 4.9 stored), "decisive" 7.3 and 5.8 (13.9 and 8.0), "one" 34.4 and 20.4 (57.1 and 37.1), "decisive one" 4.8 and 4.6 (6.4 and 5.7), "sto" 23.7 and 12.6 (32.2 and 22.5). The bitmaps were exact and the index rechecked no row.

**Writes.** 107,566 passages loaded in 5,000-row transactions with the GIN index in place took 17.1 s, 159 µs a passage (143 µs for the untagged table). A store of a page of 12 to 25 blocks that changed two blocks and moved the rest down one took 2.2 ms (p95 4.6 ms) over 200 pages, and 1,792 of its 3,727 moves were heap-only. Sharing a DM page with the party retagged its 21 passages in 8 ms and its 309 in 62 ms, inside the sharing transaction. Copying all the passages into a new table and building its indexes took 7.3 s.

Not measured here: the fold in TypeScript, the ranking and snippets in the route, and the network, which the route's tests time.

### After round 2's fixes

Appendix F's SQL as round 2 left it was applied twice to a fresh database on 2026-12-22, over the same stand-ins for milestones 6, 7 and 7b's tables, and probed as the app's role.

**The functional probe**, 310 checks, all passing, over a campaign of 12 pages of every audience with secrets, true values, a cover, notes, log entries, pins and a second campaign:
- **Writes.** Each write definer as every writer of every kind of source, and the server with no account in scope writing a Viewer's page and a pin. Refused: a writer without the right on each kind of source, a Viewer's own page, a DM's previews, a part outside the closed list, a word that is not folded, a kept block the index lacks, and the app's role writing the index's tables, reading any column of them but those it reads back, reading a source row's tags or calling the queue or the group function itself.
- **Source rows.** One for every source of every kind, made with it, each entry's tags its source's once retagged, a page's retag leaving only-me notes alone, and the app's role reading the IDs of exactly the source rows its viewer's tags reach.
- **Tags against the policies.** For 12 viewers, the DMs, three Players, a Viewer, four previews, a Player asking for a preview and a stranger, the entries their tags reach equal those the policies let them read, at three points: as built, after every kind of audience change, and after the deletions and the purge.
- **The retag bound.** Under it a change retags its entries at once. Past it the source row takes its new tags at once and its entries keep theirs as lookup keys, so who lost access loses the entry at once, under the definers and under the policies, and a new reader waits until the build retags in place, clears the mark and lets them find it. With the disk under its stop, or in a transaction that never read the disk, nothing is retagged in place.
- **The word rules.** A quote, tsquery syntax, a backslash, a space, upper case, an empty word, 65 letters, 11 slots, 5 forms, a cap past 2,000, too many link targets and 21 links in a slot each refused with `22023`, and 64 letters and non-ASCII letters accepted. A slot's links match the passages that mention them, pages never lend a mention, and a row met only by a mention carries the page it mentions.
- **Cards.** A field with a value has its own public card. A true value coming leaves the public card's words and the page's own card as they were, the Player still finds the page by the public value and never by the true one, the DM finds it by the true value and not by the public value it shadows, and a true value going takes only its own card. Two cards of a page that link one target are one place. The card query names every `source_` column of `page_links`.
- **Labels, the build's queue and the definers' totals.** A strip deletes the target's label rows and queues their sources, a kept passage's label rows are written again with a gone target's under null, and that label still finds its passage. The build's finish waits while a source a member reads is owed, records the version once the rest only wait, makes a missing source row, and a wake brings back exactly the waiting ones. Importance counts a target past the first 100 asked, and each definer's first row is its totals.
- **Typos and the Session filter.** 4 letters meet a whole name word and never a start, 5 and 6 letters a start, a word as typed matches by its start and never as a typo, and a word matches inside a name's word. A Session's pages are the session and the pages it links that the viewer reads, its Text is the session's own and its Mentioned in keeps places in the session.
- **No leak**, 9 viewers by 11 queries with each row's page read back under the policies. **Stale cards**, a rename, a field change and a real name each refused at commit with their card left unwritten. **Five deletions**, a removal from a real name's readers, a demotion to Viewer, a page deleted that a DM-only field links, an account's deletion and the purge, each leaving the index as the policies read. **Cascades** of a secret, a log entry, a pin, a true value, a cover and a note. All as in round 1, the group purge now in steps.

**The typo candidates.** The property test of section 12 ran 4,000 random name words against random edits each rule allows, from 4 letters typed to 16, twice with different seeds: the name word was among `hoard_search_typo_ids()`'s candidates every time.

**The golden walk.** Every row of [Appendix H](#appendix-h-the-golden-queries) ran through these definers as its viewer, with the ranking of section 5.2 and the client's drop written in a script outside the repository over their answers, on the fixture Appendix H lists. The table gives what came back. The script does not model Text's shortest run, which no row reaches.

**The scale probe** reloaded phase 1's text into round 2's tables through the write definers, as the build writes them, under the same lock and on the same laptop, its one-minute load between 5 and 24 and the probe at low priority. Each read ran as the app's role at round 2's default `SEARCH_MEMORY` of 64 MB, the second and third of three runs counting.

- **Writes.** 107,566 passages took 113 s, about 950 a second, with JIT off in the session as in the app's pool. With it on, the label lookup's estimates passed JIT's thresholds and compiling took 260 to 600 ms of each write, about 40 passages a second, so the write definers turn it off too (D-261222-418).
- **Size.** The passages' table with its indexes and TOAST took 189 MB for its text, 5.74 times, its GIN index 26 MB and its heap 18,982 pages. A passage averaged 39.4 keys and 1.11 tags. The 6,139 cards took 13 MB, their GIN index 6.8 MB, of which the typo keys are 5.2 MB: a card averaged 55 keys, 39 of them `z` and 2 of them `x`. The 7,726 source rows took 2.3 MB.
- **Exact bitmaps.** At 64 MB a bitmap holds 1,048,576 heap pages exactly, 8 GiB of the passages' heap. A word in every passage read 15,163 heap pages, all exact, in 371 ms. The same lookup at 64 kB went lossy on 14,871 pages and took 1,942 ms (D-261222-450).
- **Source rows read by ID.** Written as a join, the planner read the common word's 6,198 source rows the DM reaches through the tags' index and then all 81,823 of their passages by `source_id`, to keep 11,349: 222 to 343 ms, and 2.6 to 3.6 s at 4 MB, where its sorts spilled to disk. Read by ID in a subquery, the same search takes 170 to 181 ms. A policy that called a function with the source's ID worked out the viewer's tags for every row, a third of a millisecond each, so reading 200 passages back took 91 to 102 ms. With a policy on the source rows, which works them out once a statement, it takes 2.1 to 3.1 ms (D-261222-449).

| Search, through the definers | DM | Player | Rows for the DM |
| --- | --- | --- | --- |
| Text, a rare word | 4.3 to 5.2 ms | 3.8 ms | 82 |
| Text, a common word | 170 to 181 ms | 114 ms | 2,000, capped |
| Names, a 1-letter start | 59 to 61 ms | 42 to 62 ms | 400, capped |
| A phrase's full 20,000, for a word in 11,349 passages | 193 to 197 ms | | 11,349 IDs |
| Reading those 11,349 back, 200 a statement | 127 to 174 ms | 119 to 169 ms | 7,041 kept for the Player |
| Importance of 400 targets, 20,000 passages linking two each | 373 to 405 ms | 328 ms | 400 |

- **The heaviest plan**, replaced by round 4's at 6 MiB and round 5's below: the DM's common word held three sorts of 14.7, 10.3 and 10.2 MB in memory, a hash of 0.9 MB and an exact bitmap of 8,418 heap pages, 0.5 MB, about 37 MB for its 11,349 entries. Scaled to the bound of 20,000 entries, its sorts take about 26, 18 and 18 MB, so one text request takes about 65 MB of Postgres's memory and four at once about 260 MB.
- **Lagging keys.** 2,500 party pages with 37,471 passages narrowed to the DMs past the bound, so their entries kept the party's key. Meanwhile the Player's common word took 64 to 91 ms, a rare word 3.5 to 5.8 ms and names from 1 letter 17 to 21 ms, no slower than without the lag. With the bound at 1,000, the build then retagged the 2,886 lagging sources and their 42,495 entries in place in 15.8 s, 273 ms a batch of 50 and at worst 532 ms, leaving none lagging: about 2,700 entries a second, so the largest narrowing below catches up in about 20 s.
- **The largest narrowing.** At the disk's stop one transaction made every party page with no owner and every secret of the large campaign the DMs' own, reaching 6,698 sources: it took 1.4 s, queued 3,651 of them, wrote 12 MB of log and grew the source rows' table by 1.2 MB, while 54,028 passages kept their old keys. Meanwhile the Player's common word took 35 ms and the DM's 173 to 192 ms (D-261222-448).
- **Typos among many names.** With 500 more names of 4 to 5 letters starting "br", 532 in all, `brem` gave 24 candidates in 11 to 15 ms, `braeam` 2 in 9 to 10 ms, `brauemo`, two typos in 7 letters, 11 in 19 to 22 ms, and a generated name word of 7 letters with two letters swapped 4 in 23 to 29 ms.

Round 1 measured these, and round 2 left their mechanism as it was:

- **The hide.** A page that 4,999 pages mention in their body and a secret, so 9,998 passages hold its label, as milestone 4c's worst hide. Stripping its 9,998 label rows took 9 to 13 ms, the target's own retag 11 to 39 ms, and both in one transaction 21 to 22 ms, against milestone 4c's 5 s gate, of which its own hide takes 2.7 to 3.2 s. With the label keys in each passage's row instead, the strip took 3.6 to 4.5 s, so labels have their table (D-261222-440).
- **Retag churn.** 500 party pages, 10,014 passages holding 2.9 MiB of text, went to the DMs and back 10 times, each change its own transaction, with autovacuum off. Each took 3.1 to 5.3 s and wrote about 270 MiB of log, 5.3 GiB in all, 92.5 bytes for each byte of text retagged. The table's heap stayed at 182 MiB, its fill factor of 80 taking the new versions, the GIN index grew from 33 to 43 MiB, and 193,156 dead rows waited. A plain vacuum cleared the dead rows and returned no bytes, so the space is reused. The Player's search answered the same 2,000 rows before, after the churn and after the vacuum.

### After round 3's fixes

Appendix F's SQL as round 3 left it was applied twice to a fresh database on 2026-12-23, over the stand-ins for milestones 6, 7 and 7b's tables and for main's `hoard_no_preview()`, and probed as the app's role.

**The functional probe**, 358 checks, all passing. Round 3 added: every source's tags equal to the rule's after one statement changes secrets on two pages, the entries past the budget queued, a narrowing of 1,001 secrets under the stop holding the server's lock, a passage's words changing its tags, paths (their source rows, a DM's write and a Player's refused, each Player reading the paths their audience gives them, a narrowing hiding a path at once, a deleted path taking its rows), a rebuild refused to a member, refused without whole blocks and keeping each passage's ID and time with new keys, a member's own pin retagged on a leave and a change of role, a widening deleting its own source's labels alone and queuing it, a strip queuing its sources, a card's write making its missing source row, the walk by page making a missing source row, every write definer refused in a preview, and a statement that changes no row in a preview firing the retag and raising nothing. With main's trigger that takes a demoted or departed Player out of the lists turned off, as a cleanup still open leaves them, a Player made a Viewer and a member gone each read under their tags exactly what the policies give them, found no part their old name reaches, and the totals row and the importance counts showed none of it, while a Player made a Viewer still found his own page chosen for another by his `o`. A part chosen for an only-me page's owner reached her by `c` while a Player, and nobody once she was a Viewer. Every definer that writes, or calls one that does, names `hoard_no_preview()`: 19 of them.

**The golden walk.** Every row of [Appendix H](#appendix-h-the-golden-queries), 106 rows, ran through these definers as its viewer, with the ranking of section 5.2, the retry and the client's drop written in a script over their answers, on the fixture Appendix H lists. The table gives what came back. The same walk with `work_mem` at 64 kB, its least, gave every answer the same. The fixture's bitmaps stay exact even there, so that walk tests the sorts and hashes that spill, and the large campaign below tests the lossy lookup. The script and its answers are [m8-search-golden.py](m8-search-golden.py) and [m8-search-golden.txt](m8-search-golden.txt), beside this note, as round 5 left them.

**The scale probe** ran on the same laptop under the same lock, its one-minute load between 27 and 58 from other work, the probe at low priority. Its times are replaced by rounds 4 and 5. Each read ran as the app's role at round 3's default `SEARCH_MEMORY` of 16 MiB, the second and third of three runs counting, over round 2's large campaign with 41,000 more passages linking two each among 2,000 pages.

| Search, with the Session filter on a session of 1,000 entries linking 400 pages | DM | Player |
| --- | --- | --- |
| Names from 1 letter | 59 to 67 ms, 87 rows | 45 ms, 85 rows |
| Names, a word of a linked page | 18 to 19 ms | |
| A typo of that word | 32 to 36 ms | 21 to 27 ms |
| Text, a common word, the session's own 144 rows | 10 to 12 ms | 10 ms |
| The same word with no filter, 2,001 rows | 276 to 314 ms | |

| Importance of a whole tie, in calls of 400 | DM | Player |
| --- | --- | --- |
| `m`'s 400 candidates, 218 of them linked | 141 to 155 ms | 116 to 145 ms |
| A common word's 834 pages in Text, 282 linked | 218 to 351 ms | |
| 2,000 linked pages | 1.32 to 1.34 s | 1.08 to 1.16 s |

- **The four heaviest plans at 16 MiB**, replaced by round 4's at 6 MiB and round 5's below. The DM's common word in Text and a phrase's full 20,000, which run the same nodes, held sorts of 10.9, 10.8 and 1.2 MB, a hash of 0.9 MB and an exact bitmap of 11,541 heap pages, about 24 MB. Importance of 400 held sorts of 11.3 and 1.9 MB and exact bitmaps, about 13 MB. Names from 1 letter and a Session's Text held no node past 0.25 MB. So four of the heaviest at once take about 100 MB of the database container's 512 MiB.
- **A lookup at 64 kB**, `work_mem`'s least, so its bitmaps go lossy, at a load of about 27: the DM's common word in Text, the full 20,000, gave the same 11,528 rows in 1,451 and 2,288 ms as in 612 and 550 ms at 16 MiB, and the Player's default cap the same 2,001 rows in 1,576 to 1,617 ms as in 266 to 301 ms. The DM's default cap took 456 to 594 ms in that hold, against 276 to 314 ms in the table's, a rise not isolated.
- **The hide of a page that 5,000 sources link**, two passages each, so 10,000 label rows: the DM's narrowing of the page, the strip and the queue of its 5,000 sources in one transaction took 147 to 312 ms, the strip alone 107 to 154 ms.
- **The walk that makes missing source rows** went through the large campaign's pages, 100 a call, in 51 calls and 27 ms, none missing.
- **A full rebuild** of the large campaign wrote all 90,435 passages of its sources again in place with `rebuild`, a transaction ending at 1,000 entries or one source, in 48 s, about 1,900 a second, and 981 MB of log.
- **A leave in one transaction**, before D-261223-44 split it into batches: a member chosen on every list of a campaign at 50,000 secrets, 67,053 sources with 62,053 passages and 5,000 reader lists, left in 12.6 to 24.0 s at a load of about 32 and 18.2 to 49.2 s at about 45, while milestone 4c's worst hide, which the server runs in 2.74 to 3.17 s, took 8.5 to 17.5 s and 14.7 to 21.1 s beside it. By the ratio of each hold's means that is about 0.07 to 0.08 ms a source on the server, lists included, so a batch of 2,000 sources takes about 0.15 s. Under the stop it wrote 335 MB of log, about 5 KB a source, and grew the tables by 140 MB, the source rows 15 MB of it, about 235 bytes each. Later runs, a vacuum between each, took 57 to 318 s at a load of 37 to 58, most of it waiting on reads of the disk, a cause not isolated, so the rate rests on the first two holds.
- **A kept plan.** A retag trigger's static query of its transition tables kept the plan PL/pgSQL made at the session's first, small statement: a later leave of 65,000 sources joined the two tables by a nested loop and ran for minutes. Through `execute` the same join was planned at each call and merged.

### After round 4's fixes

Appendix F's SQL as round 4 left it was applied twice to a fresh database on 2026-12-23, in a Postgres 17.11 container of the lane's own with Postgres's default 128 MB of shared buffers, over the stand-ins for milestones 6, 7 and 7b's tables, milestone 7b's P as its review fixes left it among them, and probed as the app's role.

**The functional probe**, 463 checks, all passing. Round 4 added:

- **Owners and lists.** A campaign of 4,240 sources: maps owned by a DM, a Player and a Viewer in every audience and four DM maps, each with secrets of every audience, notes by its owner, a Player and a DM in every audience, and own pins of every member and DM pins in every audience linking nothing, a DM page, a page chosen for a Player, a party page, an only-me page and a page since deleted. For 14 viewers, the three owners, the other members, a DM's preview of each owner and of the party, each source's tags reached the viewer exactly when its own policy returned it: as written, after each owner's role turned twice, and with a reader cleanup held open after a Player's leave, whose pins on the party's map kept their tags and those on a chosen map lost them. Round 3's tags and retag, run against the same test, failed 22 of its first 66 checks: owners' parts, own pins, the previews of their owners and the catalog's rule on temporary tables.
- **The one query.** Every source of that campaign set at once by `hoard_search_set_tags()`'s one statement took the tags each had, `hoard_search_source_tags()` alone gave each the same. At 5,000 secrets on 50 pages, 150 distinct sets of page, audience and list, the statement was planned for the array's own 5,000 rows, joined them to the parts by merge and hash, met the 150 sets at about 1 ms each and set every row in 277 ms. The call took 1.0 to 1.5 s at first: the trigger after it joined 2,000 source rows to 5,000 old rows by a nested loop, its filter on a transition table guessed at a few rows. With the IDs taken out first by one join of its two tables, the call took 282 ms, and 50 ms with no tag to change.
- **One ID in two campaigns.** The same secret and log entry IDs on another campaign's page kept a source row in each, each found its own, and a change retagged only its own.
- **The catalog.** No search definer names `pg_temp` but in its `search_path` or makes a temporary table, and `execute` appears only in the three trigger functions, each time with constant text.
- **The walk.** With every source row of that campaign deleted and a page gone, so 14 of its notes have none, the walk made all 3,994 rows again with the tags the retags had kept, in 86 calls of at most 50 rows.
- **The narrowing lock.** Two campaigns each narrowing a page of 1,100 secrets at the stop: the second waited on the server's lock with no search source row written until the first committed, and both finished. Above the stop neither waited.
- **What people find.** Over Appendix H's fixture, a link lookup under a Session answered as before in all 612 combinations of target, session and viewer, and a session's own link field's card was found.

Every definer that writes, or calls one that does, names `hoard_no_preview()`: 20 of them.

**The golden walk.** Every row of [Appendix H](#appendix-h-the-golden-queries), 113 rows and 152 viewer and query pairs, ran through these definers as its viewer, with the ranking of section 5.2 and the retry written in a script over their answers. The table gives what came back, and the same walk with `work_mem` at 64 kB gave every answer the same.

**The scale probe** ran on the same laptop under the same lock, the probe at low priority, over round 3's large campaign loaded again into round 4's tables, with the load beside each time. Each read ran as the app's role, the second and third of three runs counting.

| The heaviest plans, interleaved in one hold at a load of about 8 | 6 MiB | 8 MiB |
| --- | --- | --- |
| The DM's common word in Text, 2,001 rows | 205 to 263 ms | 230 to 256 ms |
| Importance of 400, `m`'s candidates | 225 to 252 ms | 218 to 259 ms |
| Names from 1 letter | 69 to 82 ms | 76 to 82 ms |

- **What the plans hold at 6 MiB.** The common word's two large sorts went to disk, 10.4 and 10.3 MB, as they do at 8 MiB, beside a sort of 1.2 MB, a hash of 0.9 MB and an exact bitmap of 11,527 heap pages, so the search held about 15 MiB of its bound of 36 and wrote 40 MB of temporary files, inside the 64 MB that `temp_file_limit` allows. Importance of 400 sent its sort of 10.8 MB to disk and kept exact bitmaps of 15,923 and 7,619 pages. In an earlier hold at a load of 39 to 42, the same plans at 16 MiB, which keeps every sort in memory, took 319 to 467 ms, 304 to 381 ms and 100 to 117 ms, against 285 to 342 ms for importance and 94 to 99 ms for names at 8 MiB. So spilling those sorts costs nothing measured, and 6 MiB is the default (D-261222-450).
- **Names from 1 letter as a whole**, the card lookup and importance of its 400 candidates, took about 290 to 340 ms with no other heavy work on the laptop, against the 300 ms the server must keep for a tie of up to 400 pages, which the test of 8 people typing settles at the build (section 7). Importance of 400 took longer than round 3's 141 to 155 ms at every memory, a rise not isolated.
- **Seven searches at 8 MiB** at a load of about 37, before the default fell to 6: the DM's common word 321 to 345 ms and a phrase's full 20,000 rows 386 to 387 ms, importance of 400 298 to 327 ms, names from 1 letter 108 to 144 ms, a Session's Text 12 to 16 ms, and a Player's common word 204 to 227 ms and names from 1 letter 83 to 88 ms.
- **A connection's own memory.** A connection held 1.9 MiB of private memory at its start, 7.4 MiB after one search of each kind on Appendix H's fixture, and 10.4 MiB after those seven searches. One that ran the build's definers held 2.5 MiB, and Postgres's own processes held 4.9 MiB. Section 7's sum counts the first at 11 MiB and the second at 3 MiB.
- **The retry** (section 5.2), as the DM and as a Player, at a load of about 42: for `one the ravenbarow and`, a word no name holds beside a common one, since two of its four words are small, so a two-word case, the try that left a row, without `ravenbarow`, ended 161 to 248 ms into the request in the second and third of three passes. The test of another reading, which round 5 took out, ended 232 to 393 ms in, past the 300 ms cut in two of the four. For `the and of qqqzx`, in one pass each at a load of about 37, No results came at 72 to 80 ms. The ruled case, four common words that match nothing together, is timed only by the build's test of 8 people typing (section 12).

### After round 5's fixes

Appendix F's SQL as round 5 left it was applied twice to a fresh database on 2026-12-24, in the same container over the same stand-ins, and probed as the app's role.

**The golden walk.** Every row of [Appendix H](#appendix-h-the-golden-queries), 115 rows and 154 viewer and query pairs, ran through these definers as its viewer, with the ranking of section 5.2 and the retry written in [m8-search-golden.py](m8-search-golden.py), which printed [m8-search-golden.txt](m8-search-golden.txt). Against round 4's walk only the other reading's rows changed, which round 5 took out. Counting a word with a Did you mean row as matching alone changed no row, `gruuk ambush` included.

**The functional probe**, 522 checks, all passing. Round 5 added:

- **Reader keys.** A list of three counted its keys past the first, and the count equaled a recount from the entries after every write. With the allowance just past two lists, the third went without reader keys and its source was withheld: its named Player found the two, the DM all three, and the flag showed for the DM and not for the Player, the DM's preview of a Player or the party's preview. With room for a list of two but not for the older lists of three and ten, the giving back passed over both and gave back the list of two, a second turn gave nothing and walked nothing, and a larger allowance gave both older lists back. A store of 130 passages of 101 lexemes for ten readers keyed 99 of them, 99,990 reader keys, and queued the rest while the DM found all 130, and the build keyed the rest. A widening from nine readers to ten keyed 99 of 110 passages and left 11 their old keys, the old readers finding all 110 and the new one 99, then all after the build. A reader taken off a list under the disk stop kept their key on the entries while the source row lost it, their search dropped every one, and the build cleaned it with the count following. A deleted account's key left the source rows and then the entries with its cleanup.
- **Two writers.** While one transaction held a campaign's count lock, a second writer's store of a list took 20 ms, kept its reader keys and wrote its change to `search_count_owed`. Once the first committed, the count with its owed rows equaled a recount, and the next holder added them in.
- **Lists at random.** Three seeded campaigns of 2 DMs, 8 Players and 2 Viewers, with 60 pages and 150 secrets of random audiences and lists of up to six readers: for each member, each DM's preview of each Player and the party's preview, 6,300 pairs a campaign, search kept exactly what the policies of pages and secrets gave. With one reader left out of each list's keys it missed 143 to 178 items and showed none it should not, with one Player too many on each it showed 153 to 180 items the policies refused, and restored it was exact again.

- **A queued page.** A page with 30 secrets and 10 notes, linked by 2,300 DM pins on five maps of 460: its narrowing set the page's own row alone and queued it, with its 2,340 dependents left at their old tags. Through the passage definer a Player then found neither of two pins that say the same word nor the secret, while the DM found all three, and a change back before the batches gave the Player both pins at once. A member's call of a batch was refused. The build's first batch set 2,000 dependents and kept its cursor, a second change started the walk again from the page's first source, and the batches then set all 2,340, deleted the queue's row and left every source current. A statement over two pages queued both, and a page with no source row of its own still queued its dependents. A Player kept their own note on a page they no longer read and their own pin that links it, the DM kept a DM pin that links a page only its owner reads, and an own pin went at once for a DM when its owner no longer read its map. Delete now of a page that 2,300 pins linked rewrote none of their source rows and queued the page: the Player found none of those pins at once, the DM found both DM pins that say the word, and the batches then set all 2,300.
- **The lock order.** A transaction changed a secret of a queued page and so locked its source row, a batch of the page then waited on that row, and the transaction changed the page itself: the batch gave up after 100 ms, the change, which takes the queue's row, went through in 44 ms, and the batch run again left every source current and the page off the queue.
- **The read test against the policies.** On the campaign of owners and lists above, 4,240 sources on 16 maps, for its 14 viewers and previews, the read definers kept each entry exactly when its own policy and its exact tags gave it, 59,360 pairs at each step: as written, after half the maps turned audience and readers, after the members' roles turned, after a second change and after the trash, each before any batch ran, and once the batches had run. Testing the source row alone, as before, kept 2,946, 917 and 1,799 entries too many after the first three changes.

**The scale probe** ran over round 3's large campaign with round 4's definers beside round 5's, in turns at 6 MiB, under the same lock, the probe at low priority, at a one-minute load of 15 to 23. The second large campaign holds 20,000 pages, 200 of them the party's, each with a party secret, 20 DM maps of 500 DM pins and 10 party maps of 1,000 pins owned by a Player, each pin linking one of 200 pages. Each search ran as the app's role, the second and third of three runs in each of two rounds counting.

| Search | Round 4's definers | The read test |
| --- | --- | --- |
| The DM's common word in Text, 2,001 rows | 341 to 370 ms | 278 to 336 ms |
| Importance of 400, `m`'s candidates | 279 to 364 ms | 288 to 349 ms |
| Names from 1 letter, the card lookup | 92 to 111 ms | 45 to 50 ms |
| A Player's common word in Text | 200 to 257 ms | 212 to 299 ms |
| A word in 20,000 secrets, the DM | 328 to 694 ms | 353 to 446 ms |
| The same word, a Player who reads 200 of the 20,000 pages | 13 to 45 ms | 12 to 22 ms |
| A word in 10,000 of a Player's own pins, the DM | 90 to 103 ms | 155 to 163 ms |
| The same word, the Player | 85 to 103 ms | 123 to 162 ms |
| A word in 10,000 DM pins, the DM | 101 to 157 ms | 123 to 172 ms |

- **The owner's right, four ways**, for the DM's search in 10,000 of a Player's own pins, the second and third of three runs in three rounds. At a load of about 18: round 4's definers 70 to 94 ms, a function asked once a pin 432 to 546 ms, the right written inline 148 to 193 ms, and a hashed set over the campaign's own pins 138 to 141 ms in one round. At a load of 23 to 25: that set 112 to 167 ms, and the hashed set read from the viewer's own pin sources 100 to 162 ms, against round 4's 78 to 95 ms. The set over the campaign's own pins read pins the viewer cannot read, so Appendix F keeps the one read from the viewer's own sources. Its rule's test, pushed into the scan by the planner, ran once a pin and took 374 to 458 ms, so the set's subquery keeps the test above its `distinct`.
- **Per-row helpers.** `hoard_search_status()` and `hoard_search_shadowed()` run once a card, so a set built in them was built again at each call: names from 1 letter took 130 to 180 ms that way, and 45 to 50 ms with the page's own row asked by its index.

**Reader keys** over the same large campaign, at a one-minute load of 15 to 27: the third campaign's 20,000 chosen secrets took their readers' `r` beside their group's tag, with triggers off, and round 5's definers, which read a viewer's groups 64 at a time, ran in turns with the same definers reading `r`. Player 9 is named on all 20,000 lists.

| Search | Groups | Reader keys |
| --- | --- | --- |
| A word in the Player's 20,000 secrets | 822 to 1,180 ms | 245 to 653 ms |
| `gate`, 20,000 rows read, the Player | 845 to 1,360 ms | 232 to 321 ms |
| Names from 1 letter, the Player | 840 to 2,200 ms | 4.7 to 10 ms |
| The same word, the DM | 255 to 323 ms | 255 to 323 ms |

Each pair returned the same rows. In the plans, reader keys read the 20,000 rows from the GIN index in 21 ms and spent 185 ms on the read test, where groups made 313 reads of the index, about 330 ms, and spent 198 ms in `hoard_search_tags()`.

- **What a key costs.** 20,000 of the first campaign's passages, 41.7 words on average, indexed alone with `d` and a group's tag, `d` and 5 readers, and `d` and 30 readers, at a load of 18 to 21: the GIN index took 10.2, 30.7 and 140 MB, so about 5.4 to 6.1 bytes a key, and its build 2.5, 9.2 and 81 s. A retag of 1,000 rows changing one tag took 0.81, 1.82 and 14.8 s, and a reader leaving 1,000 rows 1.28 s with 5 readers and 7.5 s with 30.
- **A retag at the bound.** On 5,000 such passages of 41.9 words with the same index alone, at a load of 10 to 13: 1,000 rows with a group's tag in 187 to 218 ms, 478 rows of 5 readers, 99,960 reader keys, in 269 to 346 ms, and 79 rows of 30 readers, 99,540 reader keys, in 247 to 288 ms.
- **Isolation.** Two Players in two campaigns, each with the same 50 lists of their own, searched for the word all 50 hold, while the second campaign's other Player had 20,000 lists of their own with the word and then none. Every statement inside the passage definer, logged with its plan by `auto_explain`, read the same rows and buffers for both Players, node for node, in both states, and the call as a whole read 815 buffers for both with the 20,000 lists and 816 for both without them, after a vacuum. Of the 12 calls counted whole, 3 read more, 1,051 to 3,523 buffers: the first call after each change and one call of the second Player in the first state.
- **The top 20,001.** One query a statement over at most five tags, the top 20,001 in a bounded sort and mentions listed after the cap, against the first form with reader keys, in turns at a load of 12 to 13, every answer the same by its digest:

| Search | First form | The top 20,001 |
| --- | --- | --- |
| A word in the Player's 20,000 secrets, 2,001 rows | 236 to 300 ms | 195 to 242 ms |
| `gate`, 20,000 rows read, the Player | 260 to 305 ms | 187 to 196 ms |
| Names from 1 letter, the Player | 2.5 to 4.9 ms | 2.7 to 4.6 ms |
| The same word, the DM | 262 to 337 ms | 173 to 222 ms |
| The DM's common word in Text | 284 to 312 ms | 251 to 334 ms |
| A Player's common word in Text | 171 to 192 ms | 145 to 173 ms |

- **Temporary files** at the bound, each search with every temporary file logged, at a load of 7 to 11: the DM's common word, 2,001 rows, wrote none in the final form and 30.1 MB in round 5's, taking 178 to 352 ms against 197 to 432 ms, the DM's 11,528 rows none against 30.1 MB, a Player's common word none against 20.4 MB, and a word in 20,000 passages of 988 code points, all kept for the DM, and the DM's `gate` past the bound, none in either, the first in about 1.5 to 1.7 s in both. A hash of the 20,000 IDs it read held 1,809 kB, about 90 bytes an ID.
- **A word in 171,492 labels.** Every passage the party reads in the first campaign, 42,873 of them, took the labels of 4 DM pages that a Player cannot open, all with one word. At a load of 8 to 9 the Player's search for it took 50.6 s in the form above, which wrote 8.8 MB, asked a function once a label whether its page was read and scanned all the labels again for each passage it kept, and 1.04 to 1.17 s in Appendix F's form, which tests each label's page in the viewer's hashed set of pages, reads label words only for the passages kept and writes nothing, with the same answer. That is a common word's rate for 42,873 candidates, and it passes the 1 s timeout on the laptop, where the search ends in its error. The DM, who opens every target, took 7.9 to 10.1 s in the form above and 33 to 46 ms in Appendix F's. Before each definer planned for its own call, Appendix F's search took 1.9 s at its first call in a session and 66 to 67 s at its sixth and seventh, once Postgres used the plan it kept, and the form above passed 10 s when forced to its kept plan. Planned for each call, the common words took 99 to 155 ms for a Player against 125 to 148 in the form above, 168 to 188 ms for the DM against 220 to 282, and names from 1 letter 6 to 9 ms against 7 to 9, the same answers.

### After round 6's fixes

Appendix F's SQL as round 6 left it was applied twice to a fresh database on 2026-12-24, in a new container of the same image over the same stand-ins, and probed as the app's role.

**The golden walk.** Every row of [Appendix H](#appendix-h-the-golden-queries), 116 rows and 155 viewer and query pairs, ran through these definers as its viewer, with the retry written in [m8-search-golden.py](m8-search-golden.py), which printed [m8-search-golden.txt](m8-search-golden.txt). With a try that leaves only Did you mean rows counting when no try leaves a sure row, the walk changed in no row there was, and row 116, `gruuk fight`, answers "Results without “fight”" with Gruk the Half-Orc under Did you mean, where it answered "No results" before.

**The functional probe**, 562 checks, all passing. Round 6 added 40. On round 5's SQL 20 of them failed, 2 could not run without the new column, and one store stopped:

- **Writing twice.** A card written again, a new name with a body that mentions a page, and the same store twice each left the count equal to a recount, 114, 153 and 153 keys, where round 5's SQL counted 228, 402 and 408. An unchanged store at an allowance equal to the count withheld nothing, and a rebuild arrived at the count again.
- **A source that got smaller.** With two lists withheld and no room, a regrant passed both over and a second walked nothing. A list cut to one reader was no longer withheld and its reader found every passage at once. New words of the other marked it to be weighed again, and the next regrant gave it back with no room gained, its readers found it, the flag went and the count equaled a recount. Round 5's SQL kept the cut list withheld.
- **Whole.** With the allowance running out inside a retag, the source stayed queued, and the next turn took the reader keys from every entry, so none kept them, where round 5's SQL left the queue mark cleared and some entries keyed.
- **The flag.** A secret shared with chosen players was withheld and the DM was told. Its Player made the page Only me, and with the page's batches not run the secret's row still held `d`: the flag was off for the DM, with no other withheld source, and the app's role read no ID of the secret's or the page's source, where round 5's SQL showed the flag and both IDs. After the batches the same held, and shared again the secret was weighed anew by its retag and keyed. The round 2 test that the app's role reads the IDs of the sources Bree reaches now reads the IDs that also pass the read definers' test: 18 of the 25 that her tags reach at that step, the other 7 a true value of a DM page, a note on it and five pins of a map in the trash.
- **Size.** A passage of 1,000 code points for 500 readers, whose keys would make a vector of 1,522,649 bytes, which Postgres refused with `54000` when made by hand, was stored: its source went withheld keeping `d`, a short passage of the same readers kept their keys, the DM found both and a named Player the short one, and the DM was told. The regrant never gave it back at that size and kept its room, cut to 100 readers it carried their keys again, and widened again to 500, neither the retag in place nor the build step failed, and it went withheld again. Round 5's SQL failed the store.
- **The first batch.** In four sessions, a note written under the campaign's shared lock while its page widened, then the page's first batch: the batch gave up on the campaign's lock after 105 ms, and after 140 ms at a load of about 40, while the note's transaction was open, and after its commit the next batch gave the note the party's tag. Round 5's batch ran at once, in 6 ms, and left the note at its old tags.
- **The schema.** The schema's last step, copied, run by a login that may not set `temp_file_limit` failed with one message that names the grant, and the step that stores `SEARCH_READER_KEYS` took 0 and 10,000,000,000 and stopped the run for 10,000,000,001, `1e9` and `-1`. These two pass on round 5's SQL as well, since they run the copied step.

**Bytes of keys.** The trigger works out an entry's keys from its tags and words as the sum of each key's bytes, which is what a vector holds, and goes without reader keys past 900,000. With a campaign number of 4 digits and account numbers of 6:

| Entry | Keys | Withheld from |
| --- | --- | --- |
| An ordinary name card, one name of two words | 53 | 875 readers |
| A passage of 40 words | 28 | 1,613 readers |
| A passage of 1,000 code points of this note's prose | 100 | 459 readers |
| The longest names, a title and ten Other names of 80 code points, plain letters | 3,354 | 13 readers |
| The same, letters of 4 bytes | 3,554 | 6 readers |

Without reader keys, with `d`, `p` and an owner at numbers of 19 digits, the most a bigint holds, the longest names make 412,794 bytes of keys and a list field of ten values of 1,024 code points 349,305, so no entry without reader keys comes near the bound.

**The read test of the source rows** ran over round 3's large campaign and round 5's second one, loaded again, under the same lock, the probe at low priority, at a one-minute load of 7 to 11. Round 5's policy of the source rows and round 6's ran in turns, five rounds each:

| Read | Round 5's policy | Round 6's |
| --- | --- | --- |
| The read back of 200 passages of a common word, the DM | 9.4 to 12.8 ms | 15.0 to 17.3 ms, and 29.4 ms in the first round |
| The same, a Player | 9.6 to 13.2 ms | 16.6 to 20.6 ms |
| The read back of 200 pin passages, the DM's word in 10,000 DM pins | 5.3 to 5.7 ms | 9.9 to 11.4 ms |

Each pair returned the same rows. The read back of the pin passages read 3,032 buffers against 1,829, since each passage's policy now reads its pin through `map_pins`' policy twice, once for the passage and once for its source row. In the plans that read back took 3.5 ms against 2.1 ms, and its planning 6.0 ms against 3.0 ms, since the policies' plan is larger. A search reads back at most 200 passages a request, so the test adds about 5 to 8 ms to a `text` request.

`hoard_search_withheld()` for the second campaign's DM took 1.8 to 1.9 ms, and 9.0 ms cold, with no source withheld, 3.8 to 4.4 ms with its 20,000 secrets withheld while the DM read their pages, and 7.7 to 9.3 ms once those pages' own rows no longer reached the DM, the secrets' rows still holding `d`, against 0.4 to 0.7 ms for round 5's flag, which tested `d` alone and was on in both cases.

### After round 7's fixes

Appendix F's SQL as round 7 left it was applied twice to a fresh database on 2026-12-24, in a new container of the same image over the same stand-ins, and probed as the app's role, at a one-minute load of about 20 to 35 from other work.

**The golden walk.** Every row of [Appendix H](#appendix-h-the-golden-queries) ran again through these definers and gave the same 155 lines as [m8-search-golden.txt](m8-search-golden.txt). The script already asked the Did you mean test after the tries, as section 5.2 now says.

**The functional probe**, 622 checks, all passing. Round 7 added 58: 12 on one connection, 10 with several, and 36 random runs at small allowances. Round 6's SQL failed 18 of the 22 that are not random:

- **Readers that change.** A secret for 500 Players whose passage was too large for their keys went withheld and marked, and the DM was told. Cut to 499 with the build stopped, it stayed withheld and marked, keyed for nobody, and the flag stayed on, where round 6's SQL cleared it and turned the flag off. The next turn kept it, still too large. Cut to 3, it stayed withheld until the next turn gave it back, its readers found it and the flag went. Widened to 500 it went withheld again, and moved to the DMs it was no longer withheld.
- **Room that comes back.** With the allowance one key short of A, D and E, list A was keyed, B withheld, D keyed, and E's widening found no room and marked it. The next turn weighed E alone and recorded the smaller room, and once D went back to the DMs, E came back while B stayed withheld. Round 6's SQL kept the larger room, and E never came back.
- **The walk.** With 2,000 withheld sources unmarked and one marked and no room gained, the giving back walked the one in 2.8 to 7.1 ms, and with room gained all 2,000 in 311 to 749 ms, over three runs. Round 6's SQL walked all 2,001 at once.
- **The races**, each with two connections, against a secret withheld and marked. A shortening or a deletion open first: the giving back waited 35 to 45 ms for its commit, measured what it left and gave the source back. The giving back first: the shortening or deletion waited for its commit, 154 to 183 ms, since the test held it 150 ms, marked the row again, and the next turn gave the source back. Round 6's SQL lost the mark in all four and kept the source withheld. A writer that held the row past 100 ms made the giving back give up after 102 to 111 ms, with `55P03`, and the next one gave the source back.
- **Two writers of one missing card**, a DM's properties save and the build's write, came one after the other, with one card. Round 6's SQL failed the second with `duplicate key value violates unique constraint "search_cards_page_id_part_value_id_key"`.
- **The build's notice.** A store of 130 passages for ten readers, past 100,000 reader keys, queued its source and sent one notice, and a withheld document cut to one passage was marked and sent one. Round 6's SQL sent none.
- **A store against the build in the other order.** A store held a secret's row and then wanted its page's while the build held the page's and wanted the secret's: the build gave up after 103 to 108 ms with `55P03`, and the store went on. Round 6's SQL ended one of them with a deadlock, `40P01`, after 1,002 to 1,004 ms.
- **Round 6's checks.** Those of a list cut to one reader and of a passage for 500 cut to 100 now expect the source to stay withheld and marked until the next turn gives it back.

**The random comparison at small allowances.** Three seeds of random campaigns as in the usual comparison, their passages 40 to 240 words long, so their reader keys came to 18,479 to 31,751 at the default, each stored under the default, 9,000 and 20,000, then three steps of 25 random changes to pages' and secrets' audiences and lists. After each step the build's turns ran until one gave nothing back and left nothing queued, which took one or two, each committed. In all 36 runs search kept nothing the policies refused for any member or preview, missed only items of withheld sources and never a DM's, the count equaled a recount, and no withheld source would have fit the room left. At 9,000, 18 to 47 sources stayed withheld, and at 20,000 none to 26. Round 6's SQL passed all 36 as well, since no random step reached the order of **Room that comes back**, which the one-connection test reaches.

## Appendix H. The golden queries

**The fixture**, `server/search/golden.fixture.ts`, seeded through `ownerPool()` and indexed through `writeCards()` and `writePassages()`: the campaign Saltmere with the DM Dana, the Players Bree and Corin and the Viewer Vic, and a second campaign, Ironhold, whose DM is Dana too. Every name is the project's own. Pages are the party's unless named otherwise, and `@` marks a mention. Each field with a value has its own card, a log entry's links have `source_part = 'log'`, and the fixture writes each page and entry in its own transaction in one fixed order, so "newest" always has the same answer. That order is not the table's: every page's row first, then their fields and true values, then their cards, and then page by page its secrets, notes, log entries, pins, links and passages, each time with the pages in this order: Ironworkers, Ironworkers' Hall, Iron Key, Bram Coalhand, Saltmere, The Harbormaster, Mira's Rest, Miranda Oakes, Ser Aldríc of Vel, Zyn'tharra, Gruk the Half-Orc, The Session Room, Black Dragon Cult, Tales of the Black Dragon, Bree's Letter, Break the Strike, Bree's Suspicions, Corin's Map Notes, Bram Hollis, Will Greaves, Don Alvaro, Lizard King, Elsbeth Moor, Alice Fenn, Places: A Gazetteer, Road North, Bree's Journal: Night One, Watch House, Harbor Map, Old Harbor Notes, Ironhold's The Ironworkers, Willow Creek, Duncan, Caldera, Kestrel Vane, Vic's Sketchbook, Harbor Watch 1 to 22, the eight places from Anvil Street to Guild Ledger in the table's order, Customs House, Session 1 to 60, Filler 0 to 29 and Gossip. So Bram Hollis is written 19th, and the sessions after Bree's Journal. [m8-search-golden.py](m8-search-golden.py) writes the fixture in that order and walks every row below through the route's rules over Appendix F's definers, and [m8-search-golden.txt](m8-search-golden.txt) is what it printed.

| Page | Type | What it holds |
| --- | --- | --- |
| Ironworkers | Faction | Other names "The Iron Guild", Based in Saltmere. Linked by 12 pages |
| Ironworkers' Hall | Place | "Seat of @Ironworkers." Linked by 2 pages |
| Iron Key | Item | Linked by Old Forge |
| Bram Coalhand | Person | Factions: Ironworkers. "Bram runs the night shift." |
| Bram Hollis | Person | Linked by Old Forge |
| Saltmere | Place | Cover "Lanterns along a foggy quay." A heading "The docks", under it "@Ironworkers hold the cranes.", "The ironworkers strike at dawn." and "@The Harbormaster greets you at @Ironworkers' Hall.", a secret only the DMs read, "Velkarr the Hidden pays them.", Bree's note the party reads, "Check the lanterns at the quay.", and Corin's only-me note, "Lanterns signal smugglers." |
| The Harbormaster | Person | The real name "Mira Vell" only the DMs read. Status Alive for the party, Dead only the DMs read. "She came from the south." Linked by 11 pages and a pin |
| Mira's Rest | Place | Linked by Coal Pier |
| Willow Creek, Caldera | Place | none |
| Duncan | Person | none |
| Miranda Oakes, Will Greaves, Don Alvaro, Alice Fenn | Person | none |
| Ser Aldríc of Vel | Person | none |
| Elsbeth Moor | Person | Class: Wizard 5 |
| Zyn'tharra, Lizard King | Creature | none |
| Gruk the Half-Orc | Person | none |
| Session 1 to Session 60 | Session | Number 1 to 60. "Session 1: Arrival", "Session 10: The Long Road Home", "Session 12: The Docks Riot", the rest "Session 2" and on. Session 3's body "An item lay in the dust.", and Session 20's log entry the party reads, "@Elsbeth Moor stood the harbor watch." |
| Session 12: The Docks Riot | Session | "The parties met at the docks riot." Log entries "@Bram Coalhand joined the strike.", the party's, and "Lanterns hide the smugglers signal." and "@The Harbormaster pays them.", only the DMs' |
| The Session Room | Place | none |
| Black Dragon Cult | Faction | Only the DMs. "The black dragon wakes beneath the hill." |
| Tales of the Black Dragon | Lore | "A black dragon was seen over the hills." and "Some say @Black Dragon Cult began it." |
| Bree's Letter | Handout | Shared with Bree alone |
| Kestrel Vane | Character | Bree's own, the party reads it. Status Alive, and Dead only the DMs read |
| Vic's Sketchbook | Lore | Vic's own, only me, owned as a Viewer |
| Break the Strike | Quest | Quest giver: Bram Coalhand. "@Ironworkers walk out at dawn." |
| Bree's Suspicions | Lore | Bree's own, only me: "The Ironworkers lie." |
| Corin's Map Notes | Lore | Corin's own, only me: "Tunnels under the docks." |
| Bree's Journal: Night One | Journal | Bree's, the party reads: "We saw lanterns over the water." |
| Watch House | Place | "Yes, sir.", and Bree's note "The guards sleep at noon.", written while the party read the page, which then became the DMs' |
| Harbor Map | Map | Pins: "Smugglers' cove" the party reads, one on The Harbormaster, "Hidden cache" only the DMs read, and Bree's own "My stash" |
| Road North | Place | "An ambush waits at the ford.", "An elf guards the gate.", "The thief fled north.", "A goblin camp burns.", "A half orc guards the bridge." |
| Places: A Gazetteer | Lore | none |
| Old Harbor Notes | Lore | "Lanterns were cheaper then.", in the trash |
| Anvil Street, Coal Pier, Foundry Row, Slag Heap, Union Bell, Smelter's Yard, Old Forge, Guild Ledger | Place | "@Ironworkers keep a post here." and "Ask @The Harbormaster.", with "Near @Ironworkers' Hall." on Anvil Street, "Rooms at @Mira's Rest." and "@Don Alvaro sails at dusk." on Coal Pier, "Elspeth sells lamp oil." on Foundry Row, and "@Iron Key opens the vault." and "@Bram Hollis forges blades." on Old Forge |
| Customs House | Place | "Ask @The Harbormaster.", "@Will Greaves keeps the ledger." and "Every ship is on the list." |
| Harbor Watch 1 to Harbor Watch 22 | Lore | none |
| Filler 0 to Filler 29 | Lore | "A rumor spreads." 70 times each, 2,100 passages |
| Gossip | Lore | A heading "The Rumor Mill" |
| The Ironworkers, in Ironhold | Faction | "Lanterns of the other town." |

**The queries.** Each row is a viewer, a query and its expected rows, group by group, in order, as the rules of section 5 gave them when the lane ran each query against this fixture through Appendix F's definers as the app's role. "M3 sources" are the rest of that group's M3 rows, in the order of section 5.2. Text and Sections are as the client shows them, after its drop of the rows its Mentioned in covers. The suite fails when any listed row moves, appears or goes. "Nothing" means every group is empty.

| # | Viewer | Query | Expected |
| --- | --- | --- | --- |
| 1 | Dana | `ironworkers` | Pages: Ironworkers (P1), Ironworkers' Hall (P2). Mentioned in Ironworkers: Bram Coalhand (M1, Factions), Ironworkers' Hall (M3), Saltmere (M3, its plain "the ironworkers strike" beneath), then the M3 sources: Guild Ledger, Old Forge, Smelter's Yard, Union Bell, Slag Heap, Foundry Row, Coal Pier, Anvil Street, Break the Strike. Text: Saltmere and Anvil Street, by their mentions of Ironworkers' Hall, which the client keeps since Mentioned in is about Ironworkers |
| 2 | Dana | `the ironworkers` | The same as row 1, Ironworkers at P1 |
| 3 | Bree | `ironworkers` | Row 1's rows, then Bree's Suspicions (M4). Never Velkarr's secret |
| 4 | Dana | `iron` | Pages: Iron Key (P2), Ironworkers (P2), Ironworkers' Hall (P2). Mentioned in Iron Key: Old Forge (M3). Text, by mentions of Ironworkers and Ironworkers' Hall, "iron" their start: Ironworkers' Hall, Saltmere, Guild Ledger, Old Forge, Smelter's Yard, Union Bell, Slag Heap, Foundry Row, Coal Pier, Anvil Street, Break the Strike |
| 5 | Dana | `iron work` | Pages: Ironworkers (P2, by the joined key), Ironworkers' Hall (P2). Mentioned in Ironworkers: as row 1 |
| 6 | Dana | `workers` | Pages: Ironworkers (P5), Ironworkers' Hall (P5), inside a word. Text, by the mentions of both, "workers" being inside a name's word with 5 letters or more: Ironworkers' Hall, Saltmere, Guild Ledger, Old Forge, Smelter's Yard, Union Bell, Slag Heap, Foundry Row, Coal Pier, Anvil Street, Break the Strike |
| 7 | Dana | `ironwokers`, `ironwok` | Did you mean: Ironworkers, Ironworkers' Hall |
| 8 | Dana | `ironwokers strike` | "Results for “ironworkers strike”": Text: Saltmere, Break the Strike |
| 9 | Dana | `mira` | Pages: Mira Vell · also The Harbormaster (P2), Mira's Rest (P2), Miranda Oakes (P2). Mentioned in Mira Vell: Saltmere (M3), Harbor Map (M3, its pin), then the M3 sources, then Session 12: The Docks Riot (M5, the DMs' entry). Text: Coal Pier, by its mention of Mira's Rest |
| 10 | Bree | `mira`, also with The Harbormaster open | Pages: Mira's Rest (P2), Miranda Oakes (P2). Mentioned in Mira's Rest: Coal Pier (M3). Never The Harbormaster |
| 11 | Bree, Dana | `harbormaster` | Pages: The Harbormaster (P1), shown to Dana as Mira Vell · also The Harbormaster. Mentioned in it: Saltmere (M3), Harbor Map (M3), then the M3 sources, and for Dana Session 12: The Docks Riot (M5) |
| 12 | Dana | `vell mira` | Pages: Mira Vell · also The Harbormaster (P4). Mentioned in it: as row 11 |
| 13 | Dana | `mira's` | Pages: Mira's Rest (P2), Mira Vell · also The Harbormaster (P4), Miranda Oakes (P4). Mentioned in Mira's Rest: Coal Pier (M3). Text: the 12 places that mention Mira Vell, by the mention, Saltmere first |
| 14 | Dana | `people: mira` | Pages: Mira Vell · also The Harbormaster (P2), Miranda Oakes (P2), a Person filter. Mentioned in Mira Vell: as row 11 |
| 15 | Dana | `npc mira` | Pages: Mira Vell · also The Harbormaster (P6), Miranda Oakes (P6), by the type word |
| 16 | Dana, Bree | `dead` | Dana: Pages: Mira Vell · also The Harbormaster (P6, Status: Dead), Kestrel Vane (P6, Status: Dead). Bree: nothing |
| 17 | Bree, Dana | `alive` | Bree: Pages: The Harbormaster (P6, Status: Alive), Kestrel Vane (P6, Status: Alive). Dana, who reads Dead for both: Did you mean: Alice Fenn |
| 18 | Dana, Bree | `harbor`, Status Dead | Dana: Pages: Mira Vell · also The Harbormaster (P2), with its Mentioned in. Bree: nothing |
| 19 | Dana | `aldric` | Pages: Ser Aldríc of Vel (P3) |
| 20 | Dana | `sir aldric` | "Results without “sir”": Pages: Ser Aldríc of Vel (P3), though Watch House says "Yes, sir.", since without "sir" a page that "aldric" names is left |
| 21 | Dana | `zyntharra`, `zyn'tharra`, `Zyn’tharra` | Pages: Zyn'tharra (P1) for each |
| 22 | Dana | `zyntara` | Did you mean: Zyn'tharra |
| 23 | Dana | `gruuk` | Did you mean: Gruk the Half-Orc |
| 24 | Dana | `brem` | Did you mean: Bram Coalhand, Bram Hollis, then Bree's Journal: Night One and Bree's Letter, by "bree", each one typo away, the Brams first by importance |
| 25 | Dana | `half orc`, `half-orc` | Pages: Gruk the Half-Orc (P3). Text: Road North |
| 26 | Dana | `halforc` | Pages: Gruk the Half-Orc (P3) |
| 27 | Dana | `half orc guards` | Text: Road North |
| 28 | Dana | `session 12` | Pages: Session 12: The Docks Riot (P2). Never The Session Room |
| 29 | Dana | `session 2` | Pages: Session 2 (P1), then Session 20 to Session 29 (P2), in number order |
| 30 | Dana | `session 1` | Pages: Session 1: Arrival (P2), then Session 10: The Long Road Home, Session 11, Session 12: The Docks Riot, Session 13 and on (P2) |
| 31 | Dana | `the session room` | Pages: The Session Room (P1) |
| 32 | Dana | `bram session 12` | Text: Session 12: The Docks Riot, the entry that mentions Bram. No notice of a cut: the sessions take none of the word `session`'s places |
| 33 | Dana | `black dragon` | Pages: Black Dragon Cult (P2), Tales of the Black Dragon (P3). Mentioned in Black Dragon Cult: Tales of the Black Dragon (M3). Text: Tales of the Black Dragon, then Black Dragon Cult, the first row's own page last |
| 34 | Bree | `black dragon` | Pages: Tales of the Black Dragon (P3). Text: Tales of the Black Dragon. Never the Cult |
| 35 | Dana | `dragons` | Pages: Black Dragon Cult (P5), Tales of the Black Dragon (P5). Text: Tales of the Black Dragon, then Black Dragon Cult |
| 36 | Dana, Bree | `cult` | Dana: Pages: Black Dragon Cult (P3). Mentioned in it: Tales of the Black Dragon (M3). Bree: Text: Tales of the Black Dragon, by the label she reads there |
| 37 | Bree, Dana | `velkarr` | Bree: nothing, and no Did you mean. Dana: Text: Saltmere, the secret's passage |
| 38 | Bree, Corin, Vic | `letter` | Bree: Pages: Bree's Letter (P3). Corin and Vic: nothing |
| 39 | Bree, Dana, Dana previewing Bree | `suspicions` | Bree: Pages: Bree's Suspicions (P3). The others: nothing |
| 40 | Dana | `parties`, `party` | Text: Session 12: The Docks Riot, by the stem |
| 41 | Dana | `"docks riot"` | Pages: Session 12: The Docks Riot (P3). Text: Session 12: The Docks Riot |
| 42 | Dana | `docks`, `the docks` | Pages: Session 12: The Docks Riot (P3). Sections: Saltmere › The docks. Text: Session 12: The Docks Riot |
| 43 | Dana | `saltmere docks` | Sections: Saltmere › The docks |
| 44 | Dana | `strike` | Pages: Break the Strike (P3). Text: Saltmere, Session 12: The Docks Riot |
| 45 | Dana | `bram`, Break the Strike open | Pages: Bram Coalhand (P2), Bram Hollis (P2). Mentioned in Bram Coalhand: Break the Strike (M1, Quest giver), Session 12: The Docks Riot (M5). Text: Old Forge, by its mention of Bram Hollis, then Bram Coalhand, the first row's own page |
| 46 | Dana | `bram`, Old Forge open | Pages: Bram Hollis (P2), Bram Coalhand (P2). Mentioned in Bram Hollis: Old Forge (M3). Text: Bram Coalhand, then Session 12: The Docks Riot, by its mention of Bram Coalhand |
| 47 | Dana | `coalhand night shift` | Text: Bram Coalhand |
| 48 | Dana, Bree | `harbormaster greets` | Text: Saltmere, "@The Harbormaster greets you" |
| 49 | Dana | `mira greets` | Text: Saltmere |
| 50 | Bree | `mira greets` | "Results without “greets”", both words matching alone: Pages: Mira's Rest (P2), Miranda Oakes (P2). Mentioned in Mira's Rest: Coal Pier (M3). Nothing by the real name |
| 51 | Dana | `ambushed`, `elves`, `thieves`, `goblins` | Text: Road North for each |
| 52 | Dana | `wizard` | Pages: Elsbeth Moor (P6, Class: Wizard 5) |
| 53 | Dana | `king lizard` | Pages: Lizard King (P4) |
| 54 | Dana | `alice` | Pages: Alice Fenn (P2) |
| 55 | Dana | `will`, `don` | Pages: Will Greaves (P2), Willow Creek (P2). Mentioned in Will Greaves: Customs House (M3). And Pages: Don Alvaro (P2). Mentioned in Don Alvaro: Coal Pier (M3) |
| 56 | Dana | `the` | Pages: Mira Vell · also The Harbormaster (P2), Ironworkers (P2, by The Iron Guild), The Session Room (P2), then Break the Strike, Gruk the Half-Orc, Session 10: The Long Road Home, Session 12: The Docks Riot and Tales of the Black Dragon (P3). Text: none |
| 57 | Dana | `??` | "Type a name or a few words." |
| 58 | Dana | `places: a gazetteer` | Pages: Places: A Gazetteer (P1), no filter |
| 59 | Dana | `iron`, the Item chip | Pages: Iron Key (P2). Mentioned in Iron Key: Old Forge (M3) |
| 60 | Dana | `sal` | Pages: Saltmere (P2). Mentioned in Saltmere: Ironworkers (M1, Based in) |
| 61 | Dana | `rumor` | Sections: Gossip › The Rumor Mill. Text: 29 Filler pages, the newest first, `capped` |
| 62 | Dana | `lanterns` | Text: Saltmere (the cover and Bree's note), Session 12: The Docks Riot (the DMs' entry), Bree's Journal: Night One. Never Corin's only-me note, Old Harbor Notes or Ironhold's page |
| 63 | Bree, Corin, Vic, Dana previewing Bree, Dana previewing the party | `lanterns` | Text: Saltmere, Bree's Journal: Night One, and for Corin his own note in Saltmere's row |
| 64 | Bree | `guards sleep` | Text: her note, "On a page you cannot open now" |
| 65 | Dana, Bree | `cache` | Dana: Text: Harbor Map. Bree: nothing |
| 66 | Bree, Corin, Dana | `stash` | Bree: Text: Harbor Map. Corin and Dana: nothing |
| 67 | Dana | empty, recent [Saltmere, Old Harbor Notes, Ironworkers] | Pages: Saltmere, Ironworkers |
| 68 | Dana | `bram coalhand` | Pages: Bram Coalhand (P1). Mentioned in Bram Coalhand: Break the Strike (M1, Quest giver), Session 12: The Docks Riot (M5, by its log entry, never as a field). Text: Bram Coalhand |
| 69 | Dana | `s` | Pages: Saltmere, Ser Aldríc of Vel, Session 1: Arrival, Session 2 to Session 60 in number order, Slag Heap, Smelter's Yard, The Session Room (P2), then Anvil Street and Break the Strike (P3). No Mentioned in |
| 70 | Dana | `an` | Pages: Anvil Street (P2). No Mentioned in |
| 71 | Dana | `the s` | Pages: The Session Room (P2), Break the Strike (P3), then Session 10: The Long Road Home and Session 12: The Docks Riot (P4), whose "The" stands later in the name |
| 72 | Dana | `of`, `in` | `of`: Pages: Ser Aldríc of Vel (P3), Tales of the Black Dragon (P3), no Mentioned in. `in`: nothing |
| 73 | Bree | `ali` | Pages: Alice Fenn (P2). Never a page by the Status Alive, since a name matched |
| 74 | Dana | `lo` | Pages: Session 10: The Long Road Home (P3). No page by the type Lore, since a name matched |
| 75 | Dana | `bram`, recent [Bram Hollis] | Pages: Bram Hollis (P2), Bram Coalhand (P2). Mentioned in Bram Hollis: Old Forge (M3). Text: Bram Coalhand, Session 12: The Docks Riot |
| 76 | Dana previewing Bree | `bram`, recent [Bram Hollis] | As Bree with no recent pages, since a preview sends none: Pages: Bram Coalhand (P2), Bram Hollis (P2), then row 45's Mentioned in and Text |
| 77 | Dana | `bram`, Session: Session 12 | Pages: Bram Coalhand (P2), never Bram Hollis, whom the session does not link. Mentioned in Bram Coalhand: Session 12: The Docks Riot (M5) |
| 78 | Dana | `barm` | Did you mean: Bram Coalhand, Bram Hollis |
| 79 | Dana | `gurk` | Did you mean: Gruk the Half-Orc |
| 80 | Dana | `cladrea` | Did you mean: Caldera |
| 81 | Dana | `dung` | Nothing: 4 letters typed meet only a whole name word, never Duncan's start |
| 82 | Bree, Dana | `mria` | Bree: Did you mean: Mira's Rest, never The Harbormaster. Dana: Did you mean: Mira Vell · also The Harbormaster, Mira's Rest |
| 83 | Dana, Vic | `ironworkers` and `iron`, both with `exact` | Dana's `ironworkers`: row 1's rows, `exact` true, no create row. Dana's `iron`: row 4's rows, `exact` false, the create row shown. Vic's `iron`: the same rows, no create row |
| 84 | Dana | `elspeth` | Text: Foundry Row, "Elspeth sells lamp oil.", and no Did you mean, though Elsbeth Moor is one typo away |
| 85 | Dana | `in saltmere the ironworkers hold all of the cranes there today` | Text: Saltmere, with "Only the first 10 words are searched." |
| 86 | Dana | `hall of ironworkers` | Pages: Ironworkers' Hall (P4). Mentioned in Ironworkers' Hall: Saltmere (M3), Anvil Street (M3). Text: Ironworkers' Hall |
| 87 | Bree | `joined strike` | Text: Session 12: The Docks Riot, the party's log entry |
| 88 | Dana | `elsbeth harbor watch` | Text: Session 20, "@Elsbeth Moor stood the harbor watch.", among 22 Harbor Watch pages, with "Showing text on 20 of the pages these words name." |
| 89 | Dana | `harbormasters` | Pages: Mira Vell · also The Harbormaster (P5), by the stem. Text, by its mentions, which the stem lends: Saltmere, Session 12: The Docks Riot, Harbor Map, Customs House, Guild Ledger, Old Forge, Smelter's Yard, Union Bell, Slag Heap, Foundry Row, Coal Pier, Anvil Street |
| 90 | Dana, Bree | `lanterns`, Session: Session 12 | Dana: Text: Session 12: The Docks Riot, the DMs' entry. Bree: nothing |
| 91 | Bree | `harbormaster`, Session: Session 12 | Nothing: the entry that links The Harbormaster is the DMs' |
| 92 | Dana, Bree | `kestrel` | Pages: Kestrel Vane (P2) for each, whichever Status each reads |
| 93 | Dana, Bree | `session lanterns` | Dana: Text: Session 12: The Docks Riot, by its page's type, with no notice of a cut. Bree, who reads none of its log: "Results without “session”": Text: Saltmere and Bree's Journal: Night One |
| 94 | Dana | `the session` | Pages: The Session Room (P2), both its words whole, then Session 1: Arrival to Session 60 (P2) in number order, Session 10: The Long Road Home and Session 12: The Docks Riot among them, each graded without the article |
| 95 | Dana | `aldric sir` | As row 20 |
| 96 | Dana | `dragon bram hollis` | "Results without “dragon”": Pages: Bram Hollis (P1). Mentioned in Bram Hollis: Old Forge (M3) |
| 97 | Dana | `monster gruk` | "Results without “monster”": Pages: Gruk the Half-Orc (P2) |
| 98 | Dana | `session item` | Text: Session 3, "An item lay in the dust.": type words alone, asked for either and required both |
| 99 | Dana | `quest item` | "Results without “item”": Pages: Break the Strike (P6) |
| 100 | Dana | `session bram ambush` | "Results without “ambush”": Text: Session 12: The Docks Riot, the entry "@Bram Coalhand joined the strike." |
| 101 | Dana | `ambush saltmere` | "Results without “ambush”": Pages: Saltmere (P1). Mentioned in Saltmere: Ironworkers (M1, Based in) |
| 102 | Dana | `bram lanterns foggy` | "Results without “bram”": Text: Saltmere, its cover "Lanterns along a foggy quay." |
| 103 | Dana | `npc list` | "Results without “npc”": Text: Customs House, "Every ship is on the list." |
| 104 | Dana | `ter` | Pages: Mira Vell · also The Harbormaster, Bree's Letter, Smelter's Yard (P5), inside a word. No Text: 3 letters inside a word lend no mentions |
| 105 | Dana | `item iron key lost` | "Results without “lost”": Pages: Iron Key (P6) |
| 106 | Dana | `session 2 gruk` | "Results without “gruk”": Pages: Session 2 (P1), then Session 20 to Session 29 (P2) |
| 107 | Dana | `work` | Pages: Ironworkers (P5), Ironworkers' Hall (P5), inside a word. No Text: 4 letters inside a word lend no mentions |
| 108 | Vic, Dana | `sketchbook` | Vic: Pages: Vic's Sketchbook (P3), by Vic's own `o`, held as a Viewer. Dana: nothing |
| 109 | Dana, Bree | `harbormaster greets`, Type: Place | Text: Saltmere, "@The Harbormaster greets you", though The Harbormaster is a Person: a filter never narrows a mention's target |
| 110 | Dana, Bree | `bram strike`, Session: Session 12 | Text: Session 12: The Docks Riot, "@Bram Coalhand joined the strike." No Pages row: no name holds both words, since a link field's target is not a word of its page (row 111) |
| 111 | Dana | `brem strike` | "Results for “bram strike”": Text: Session 12: The Docks Riot. "bram" is tried before "bree", both one typo away, by its page's importance |
| 112 | Dana | `"the ironworkers" ambush` | "Results without “ambush”": Text: Saltmere, "The ironworkers strike at dawn." The quotes stay, so no Pages row |
| 113 | Dana | `the session 1` | Pages: Session 1: Arrival, then Session 10: The Long Road Home to Session 19 (P2), in number order |
| 114 | Dana | `gruuk ambush` | "Results without “gruuk”": Text: Road North, "An ambush waits at the ford." "gruuk" has a Did you mean row, Gruk the Half-Orc, so it counts as matching alone, and the drop of "ambush", tried first as the last word, leaves only that typo row, which counts only when no try leaves a sure row |
| 115 | Dana | `npc ironworkers` | "Results without “npc”": Pages: Ironworkers (P1), Ironworkers' Hall (P2). Mentioned in Ironworkers: Bram Coalhand (M1, Factions) first, then as row 1. Text: Saltmere and Anvil Street. Both words match alone, and "npc" is the type word, so it goes first |
| 116 | Dana | `gruuk fight` | "Results without “fight”": Did you mean: Gruk the Half-Orc. No text Dana reads holds "fight", so no try leaves a sure row, and the first that leaves a Did you mean row wins, the drop of "fight" |

**Mentioned without a link** golden rows (8b): Ironworkers lists Saltmere's "the ironworkers strike" for Dana and Bree, and Bree's Suspicions for Bree alone, with **Link** for Dana on Saltmere and none for Bree there. Mira Vell lists for Dana every plain "Mira Vell" in pages she reads, and The Harbormaster lists for Bree only plain "Harbormaster" and "The Harbormaster".

## Appendix I. The assurance case's requirements

| Requirement | Where it is met |
| --- | --- |
| What you can expect 1: nothing outside a viewer's audience, nor search results, counts or timestamps that point at it | Sections 2 and 5.4: tags from the policies' own functions, each source read under its own policy, and counts and caps over the viewer's entries. A search's timing: section 5.4 and Appendix G |
| What you can expect 2: only me | `o`, `c` and `m` tags, read only with no preview (section 5.4) |
| What you can expect 3: a removed or narrowed member loses access at once | A removed member has no tags and a demoted one no `r` from the moment the membership changes, since an `r` asks for the role Player now. Retagging triggers set the source rows' tags in the narrowing's own transaction, `hoard_clean_readers()`'s batches firing them, a changed page's other sources follow in the build's batches, and every read tests the source row and the rows it depends on as they stand before it keeps an entry, so a lagging entry's old tags never reach who lost access (section 2, section 5.4, section 7, D-261222-449, D-261222-455, D-261223-56) |
| What you can expect 6: one account cannot take the server down | `search:queries`, the server's 4 search requests at once with turns between accounts, `SEARCH_MEMORY`, caps on candidates, words and rows, the statement timeout, and 100 places a link request (section 7) |
| Projection: Search, "results, snippets, counts and ranking come only from text the viewer can read, and a true name never matches for a player who sees the alias" | Sections 5.2 to 5.4. Ranking reads only the viewer's entries, importance through their link keys (D-261222-427), and a true name sits on a card only its readers' tags reach |
| Projection: mention suggestions, the quick switcher and stub pages | The jump box's names are the viewer's cards, its create row follows `exact`, and stubs keep milestone 3's rules (section 5.5) |
| Projection: counts, groupings, labels around hidden content | `more`, caps and group headings come from what the viewer reads, and an empty group shows nothing of what it would hold (section 5.12) |
| Projection: things that point at a page | A mention's row reads only for a reader of its source and its target, since the query names only pages the viewer reads, and a pin's from milestone 7b's rule (section 5.2) |
| Projection: names in text (D-261206-35, 43, 46) | A mention is indexed as its target, its label counts only for a viewer who cannot open the target and goes with a hide, and a snippet puts back the viewer's title or the stored label (sections 5.3 and 5.4, D-261222-430, D-261222-440) |
| Projection: timestamps | A passage's time is its own row's, written when its words were, never a time that moves for a part the viewer cannot read, and Text's newest change reads each page as its lists do (section 5.2) |
| Projection: errors, limits and timing | One limit whatever is found, and work that follows only the viewer's entries (sections 5.4 and 5.12) |
| Projection: View as | Preview tags without `o`, `c` or `m` (section 5.11) |
| Projection: views built from other content | Results are built from the viewer's entries and the projection's page rows alone |
| Live co-editing | The index follows stores, and **Link** is an edit the server makes on the executor (sections 5.9 and 5.10) |
| Logs: no search in any line | Section 9, the request log's pattern alone, and the canaries |
| A03 and CWE-89: every value a parameter, search text included | The folded words travel as a JSON parameter to the definers, which check every word before reading and refuse the whole query on one that is not a folded word, quote each key as a tsquery lexeme, and run no dynamic SQL but three trigger functions' `execute` of constant text, which milestone 2's catalog test allows by a closed list (section 12). The app writes no lexeme, tag or target (section 2) |
| CWE-200 and CWE-203 | Sections 5.4 and 12's Twins, Isolation and The search never leaks rows |
| CWE-400 | Section 7's bounds |

The assurance case's Search item changes from "must" to "does" in commit 2, with its timing named in What you cannot expect: "A search's time follows the entries its viewer reads. The depth of the shared index's tree follows every campaign's text, and a result's page reads as every page answer does. For a short while after a change of who reads what, a search can still look up entries its viewer could read before the change and drop them, which costs time but shows nothing. Who newly reads a page finds its secrets, notes and pins in search some seconds after the page itself." It also names section 5.12's four exceptions in the words of sections 2, 5.4 and 5.10: `behind`, a lossy lookup's time and a lagging key's time, each up to the timeout's error and, for a retry, up to an answer without its suggestion (section 5.2), and a list past the allowance, and the twins' contract names the same four.

## Appendix J. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Players (milestone 6) | Owned pages take section 5.4's tags with their owner apart from the named readers' `r`, notes join `search_passages` as part `note` keyed by `note_id`, tagged by NR and written through `hoard_search_put_passages()` under NW, their mentions' targets read from `note_links`, and Journal entries and party pages are pages. `hoard_search_may()` reads B, S and NW, and a widening from Only me deletes the item's label rows before its retag. `hoard_join_campaign()`, `hoard_pass_to_dms()` and a role change call `hoard_search_wake()`, and `hoard_alias_sources()` calls `hoard_search_strip_labels()` before its rewrite. This milestone's commit 1 adds these calls, since milestone 6 is built first, and milestone 6's own reader lists join `hoard_clean_readers()`'s batches, which count search's source rows (section 2). Mentioned in reads `note_links` by milestone 6's index on its target. Pins, favorites and the viewer's own Character pages join nearness. **Search** joins the Players' and Viewers' bottom bar. Find targets for notes and Journal entries. Milestone 6's Appendix I holds search's row, and its Appendix K leaves the index out, which section 7 here estimates |
| Sessions (milestone 7) | Log entries join as part `log` keyed by `(page_id, entry_id)`, each add, edit and delete of an entry calling `hoard_search_put_passages()` in its transaction, their mentions' targets read from the session page's `page_links` rows with `source_part = 'log'` and `source_entry`, which never reach a card, and the plan and the recap are indexed as the secrets they are. The Session filter reads the session's links from the index's `l` keys. The log's find is `POST .../sessions/:pageId/log/find` (section 5.7). M5 orders entries newest session first, the running and last played session join nearness, **Start session** calls `POST .../sessions/:pageId/start` for the next session, **Search** joins the DM's bar on a running session, `⌘Enter` opens a result beside, and find targets for the plan and the log. **Link** on an entry is milestone 7's entry edit under its `rev` |
| Maps (milestone 7b) | A pin joins as part `pin` of its map page keyed by `pin_id`, its label as words and its target as an `l` key, tagged from rule P's final text (section 5.4), each write of a pin calling `hoard_search_put_passages()`. `hoard_search_retag()` fires on `map_pins`, a page's change reaches the pins that link it by the page's queue row, and until the build reaches them every read tests the target's own row (sections 5.4 and 7), and `had_target` decides a pin whose target is gone. A member's join, change of role and leave set their own pins' source rows' tags again, through a trigger on `campaign_members`. A path joins as part `path` of its map page keyed by `path_id`, its label as words, tagged from the map's reach and its audience and written by the DMs on a DM map. A pin's row opens its map at the pin |
| Bestiary (milestone 9) | A creature's stat block text joins its page's passages. The SRD list keeps its own name, type and CR search |
| Tags (v1) | A tag joins a page's card as a lexeme kind `t`, and tag filters with AND and NOT become chips |
| Find and replace (v1) | Grows the find bar, with **Replace with a link** through section 5.9's server edit |
| Links to a heading (v1) | A heading result's block is the anchor `[[Saltmere#The docks]]` names |
| Version history (v1) | Not searched: history is per audience and stays out of the index |
| The desktop app (later) | Searches the member's own documents on the device, under the same fold and ranking from `shared/search/` |

**For the build**, the words main's notes and code, and the notes designed beside this one, need from this one:

- **Milestone 6** ([m6-players.md](m6-players.md)): its sections 1, 2, 5.11 and 7 name this milestone's calls, `note_links`' index on its target and **Search** on the phone's bar as hooks, its Appendix I's Search row stands, a note on a page its author cannot open opens their Journal, which `my-notes` lists, and its Appendix K leaves the index out, which section 7 here estimates.
- **Milestone 5** ([m5-coediting.md](m5-coediting.md)):
  - `storePage()` calls `writePassages()` in the store's transaction, after its corrections and after the document's link rows are written, so each new handle's row names its target.
  - **Link** and **Undo** are edits the server makes on the campaign's executor, under milestone 6's one rule for room.
  - The memory table gains search's row (section 7).
- **Every trigger on main that queries its transition tables**, `reveals_gone` and `secrets_capped`, since milestones 6, 7 and 7b add none, runs those queries through `execute`, so each is planned for its own statement's rows. PL/pgSQL keeps a static query's plan for the session, and a plan made at a small first statement joined a later statement's two transition tables by a nested loop, whose time grows with the square of their rows: a leave of 65,000 sources ran for minutes (section 2). None joins a transition table to a table after a filter on it, since the planner guesses a few rows for any such filter: search's own trigger did, and joined 2,000 source rows to 5,000 old rows by a nested loop, a second at 5,000 sources, until it took the IDs out first by one join of its two tables ([Appendix G](#appendix-g-measured-numbers)).
- **`hoard_clean_readers()`** (main, D-261223-44): each batch updates a table's lists in one statement, so search retags a batch once a table, and counts toward its 2,000 the search source rows its list rows feed, one for an item's row and one for a page's row, whose other sources follow by the build's batches of its queue row (sections 2 and 7).
- **Main's cap of 50,000 secrets** and its `409 secret_limit` are on main, as `hoard_secrets_capped()` and `hoard_secrets_within_cap()`, and milestone 7 leaves a session's plan out of them (its D-261225-3). This note names the cap and defines none of it.
- **Milestone 2's catalog test** (main): commit 1 changes its rule of no dynamic SQL to a closed list of trigger functions whose `execute` takes constant text alone: search's `hoard_search_retag()`, `hoard_search_source_retagged()` and `hoard_search_member_changed()`, and each trigger above that queries its transition tables, added by the commit that moves it to `execute`. Any other needs the list changed in review.
- **The database's container** (main, docker-compose.server.yml): Postgres starts with `-c autovacuum_work_mem=8MB`, which section 7's sum of the container's memory counts.
- **Milestone 3** (main): `withScope()` and the build's transaction helper set `hoard.disk_full` from `hasFreeDisk()`'s cached reading, and the free-disk stop keeps section 7's reserve.
- **Main's preview test** (`server/campaigns/previewWrites.itest.ts`): its lists take this milestone's definers and its eleven statement triggers (section 2).
- **docs/operations.md** (main): among milestone 8's steps, the line a superuser runs once for the login that runs the schema, `grant set on parameter temp_file_limit to <login>`, without which the schema stops with a message naming it, then `SEARCH_MEMORY` and `SEARCH_READER_KEYS` with their ranges (section 3) and the index's disk (section 7). Beside the allowance it names the two causes of the DMs' line and what mends each: a larger allowance makes room, and an item whose keys would pass 900,000 bytes, which no setting mends, needs fewer chosen readers or shorter names. It gives section 3's query that lists a campaign's withheld sources by page, and one rule for the database: checkpoints alone keep its log, at Postgres's default `max_wal_size` of 1 GB, with no archive and no replication slot, since section 7's reserve counts on it.
- **The schema's run** (main, `server/schemaRun.ts`): `schemaKey()` takes the allowance beside the app role and the file, so a start with a new `SEARCH_READER_KEYS` runs the schema, and `schemaRunText()` sends it as `hoard.search_reader_keys` beside the key, set local as the key is, for the schema's last step to store (section 3).
- **The golden reference** (this note): [m8-search-golden.py](m8-search-golden.py) holds Appendix H's fixture in its write order, its rows and the route's rules over Appendix F's definers, and [m8-search-golden.txt](m8-search-golden.txt) what they answered. Commit 2's golden suite seeds the same fixture in the same order, and its route answers each row as the walk did.
- **The assurance case** (docs/assurance-case.md): its accepted answers gain section 5.12's four exceptions, `behind`, the lossy lookup's time and the lagging key's time, each of which can also end a retry at its limit with no suggestion, and a list past the allowance, and the twins' contract names the same four.

## Appendix K. Same answers

| Flow | What is the same | How |
| --- | --- | --- |
| A search | Every row, snippet, highlight, count, cap, cursor, `exact` and `ready`, whatever rows the viewer cannot read hold or how many there are. `behind` and a list past the allowance are two of section 5.12's four exceptions | Keys under the viewer's tags alone, each entry kept only when its source row's tags and the rows it depends on reach the viewer as they stand, sources under their own policies, candidates in a fixed order, display through `project.ts` (sections 5.2 to 5.4). `behind` reads the server's disk alone, and `withheld` only sources the DMs read |
| A search's work | The rows each statement reads, node by node, but for section 5.12's two timings: a lookup whose own matches outgrow `SEARCH_MEMORY` checks the rows beside them, and until the build catches up after a change, a lookup can fetch entries whose old tags still name the viewer and drop them on the rows they depend on. Neither returns a row, each can meet the timeout, and each can end a retry at its limit with no suggestion (D-261222-449, D-261222-450, D-261223-56) | The definers' GIN path alone under the viewer's tags, sequential, index and index-only scans off, JIT off, no index leading with the campaign, a read back by ID, and a timeout that is only an error (section 2, the Isolation test) |
| Recent pages | An unreadable, missing, trashed or foreign ID answers as no row | Read under R, dropped silently |
| Mentioned without a link | The places of the names the viewer reads, in passages they read | The same keys and sources, the page read under R first |
| Link and unlink | `gone` for a source the asker cannot read, as for one deleted, and `read_only` for one they read and cannot write | The document's read rule first, R, the secret's policy or NR, then its write rule, B, S or NW, read in the task (m4-audiences.md Appendix J) |
| Limits | `search:queries` and the everyday limit spend the same whatever is found | Counted before the search runs |
