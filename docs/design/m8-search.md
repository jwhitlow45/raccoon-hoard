# Milestone 8: search

Status: design, 2026-12-22, for review. It builds on main at `1dec2e22`, where milestones 3, 4, 4b and 4c are built and milestone 5's design is merged and being built, and it assumes milestones 5, 6, 7 and 7b are built before its own build starts, as [build-plan.md](build-plan.md) orders them. The owner decisions it makes are D-261222-401 to D-261222-435 in [section 15](#15-decisions). The design was probed once, at a large campaign's size, before the rules it proves ([Appendix G](#appendix-g-measured-numbers)).

[build-plan.md](build-plan.md) gives the milestone as "Full text search of pages and pins per audience, the `⌘K` jump box, and Mentioned without a link". The features come from [mvp.md section 13](mvp.md#13-search-and-navigation) ("Full text search across everything the reader may read: titles, other names, text, fields, notes, Journal pages and log entries. Results show a snippet with the words highlighted and filter by type", "`⌘K` (Ctrl+K) opens the jump box: a few letters of a name jump to the page, with recent pages first, and **New page** and **Start session** run from the same box. On a phone, **Search** in the bottom bar opens it", "Pins in search"), [section 4](mvp.md#4-editor-and-linking)'s **Mentioned without a link** ("lists the places where this page's name appears as plain text, with **Link** on each and **Link all**"), section 3's Status marks "in links, lists and search" and covers in "search results", and section 5's "Links, search, the index and the jump box use the alias for those readers, and the real name never matches their search" and "A page a player cannot read does not exist for them. It is left out of search".

The owner's words, from the standing requirements for this milestone (relayed on 2026-12-07), which it must satisfy above all:

> "i also want to make sure we have a functional search if that is not already in the plan. being able to search based on keywords, even if they are not perfectly in the same order, is crucial. overall just an intelligent well thought out search that allows users to quickly jump to sections with good hierarchical results is important. such a consideration, as an example, would be that typing in a faction name, say Ironworkers, would first show the ironworkers page, followed by places they are mentioned. this kind of thoughtfulness into result order is very important to me. i want to avoid having a search that is a pain to use. id love other kinds of considerations that can be come up with to make the best search possible to be considered and implemented. this should be a major focus of the search feature and considerable effort should be spent ensuring the search function is good"

> "we'll also want a search in page in addition to global search, and each should be triggered via intuitive shortcuts"

> "i guess it's more of a search in notes but you get the idea"

The owner's words behind the product hold too: "I'd love this to allow sign up from players and dms so the dm can have a public version of notes for players and a private one", "The same baseline rules regarding content should be followed as raccooon vtt. No ai art is a big one", and "Be sure to follow security best practices and all other high level policies from raccoon vtt". Search ranks by rules written here and tested, never by a model, and it adds no art.

The rules that bind it are the [assurance case](../assurance-case.md)'s What you can expect items 1, 2, 3 and 6, its section The projection and its side channels (Search, Mention suggestions and the quick switcher, Counts, Timestamps, Labels around hidden content, Groupings, Things that point at a page, Errors, limits and timing, View as), Live co-editing, Rate limits, Logs and its CWE-200, CWE-203, A03 and CWE-400 rows. [Appendix I](#appendix-i-the-assurance-cases-requirements) maps each to the part of this note that builds it. The earlier notes' hook rows for search are each met here: [m2-campaigns.md Appendix G](m2-campaigns.md#appendix-g-hooks-for-later-milestones) ("Every search runs in campaign scope"), [m3-pages.md Appendix H](m3-pages.md#appendix-h-hooks-for-later-milestones) and D-261202-9, [m4-audiences.md Appendix H](m4-audiences.md#appendix-h-hooks-for-later-milestones) ("The index keeps each page's public text, each secret and each true value apart, under their audiences"), [m4b-images.md Appendix I](m4b-images.md#appendix-i-hooks-for-later-milestones) and [m4b-covers.md section 11](m4b-covers.md#11-hooks-for-later-milestones) (descriptions indexed under their page's audiences, covers in results), and [m5-coediting.md Appendix I](m5-coediting.md#appendix-i-hooks-for-later-milestones) ("Indexes the stored JSON each store writes"). RaccoonVTT's room search at `8f2aff5f790f` (its design-v1-qol.md section 5 and `client/features/search/`) is the model for matching, keys and the shortcut sheet, and [Appendix A](#appendix-a-how-other-tools-search) surveys how campaign tools and note apps rank and group results.

## Scope

- **In, milestone 8a (the index and the jump box):** an index of every page's names, fields and text, its secrets, true values, cover descriptions, and the notes, Journal pages, party pages, log entries and pins milestones 6, 7 and 7b add, kept per audience by tags inside every index key, so a search reads only its viewer's entries. Matching that forgives case, accents, apostrophes, hyphens, word order, plurals, joined words, a word's start and, in names, a typo. A written ranking spec: results grouped as Pages, Mentioned in and Text, each with tiers and ordered tie-breaks, snippets with the words highlighted, and each mention jumping to its block. The `⌘K` jump box with recent pages, commands and the create row, the full results with filters, find in the open document, the shortcut sheet, and the golden query suite in CI beside the leak, twin, plan and property tests.
- **In, milestone 8b (Mentioned without a link):** the properties panel's list of the places a page's name appears as plain text, with **Link** and **Link all** as edits the server makes in each source document on its campaign's executor, and **Undo**.
- **Out**, each with its hook in [section 11](#11-hooks-for-later-milestones): tag filters with AND and NOT (v1, tags), **Find and replace** (v1), links to a heading (v1), saved searches, search across campaigns, the desktop app's offline search (later), search of the bestiary's SRD data (milestone 9 searches it by name, type and CR in its own list), and search of version history (v1).
- **Fixed by the owner** (mvp.md sections 3, 4, 5, 13 and 19, exploration.md sections 4, 6 and 7, ux-pass.md rules 10 and 11, the assurance case, and the owner's words above): search covers everything the reader may read and nothing else, words in any order, a page named by the words ranks first and the places it is mentioned follow it, results are grouped and jump to the section or block, `⌘K` (Ctrl+K) opens the jump box with recent pages, **New page** and **Start session**, a phone opens it from **Search** in the bottom bar, find in page works in every open document without moving the cursor until a match is chosen, each by an intuitive shortcut, snippets highlight the words, results filter by type, an alias's real name never matches for a reader who sees the alias, a hidden page does not exist for search, Status marks and covers show in results, and **Mentioned without a link** offers **Link** and **Link all**. The server filters, the device never hides, every search runs in campaign scope under the policies, and no log line holds a search.

**Assumes from other milestones** (the coordinator reconciles these with the notes designed beside this one):

- **Milestone 6** ([m6-players.md](m6-players.md), designed beside this note, as at its review fixes): a Player's own page has an owner and one of four audiences, **Only me** (`author`), **Me and the DM** (`dms`), **The party** and chosen Players. Its owner reads it in every audience, the DMs every one but only me and outside the trash, and a DM's preview of its owner every one but only me outside the trash (its R). W writes a page's properties, B its body, which is W or, while `party_edits` is set on a page the party reads outside the trash, every DM and Player, and S its DMs' parts, secrets and true values, which is a DM who can write on a page with no owner or on an owned page the DMs read outside the trash. A DM can take an owned page or a note down into its owner's trash (`taken_down_at`), where the DMs still read it. A note is a `page_notes` row with its own live document, stored as JSON in `body` under milestone 5's rules, an author (null once it passes to the DMs), an audience of the same four and its readers, never its author, read under its own predicate NR and written under NW. Its `page_id` is set to null when its page is deleted for good, when only its author reads it, and its links are `note_links` rows keyed by the note. Page link rows have one handle space per document: the body and fields, each secret and each true value. A Journal entry is a page of type `journal` that a Player owns. **Pin** is the DMs' one list for the campaign (`page_pins`) and **Favorite** each member's own (`page_favorites`). A Player's character page is a Character page they own. `hoard_forget_reader()` takes a departed or demoted member out of every reader list. The phone's bottom bar for Players and Viewers holds **Home**, **Browse**, **Party notes** and **Journal**, and this milestone adds **Search** to it (D-261222-433).
- **Milestone 7** ([m7-sessions.md](m7-sessions.md), designed beside this note, as at its review fixes): a session is a page of type Session with a `game_sessions` row that is planned, running or played. Its plan is a secret only the DMs read (`page_secrets.tab = 'plan'`, no anchor) and its recap a secret, both stored as secrets are. A log entry is a `session_log` row keyed by its session page and its ID, with an audience (`dms`, `party` or `chosen` with readers), a one-paragraph `body`, a time `at` and a `rev`, written by DMs through milestone 7's routes under its `rev` guard and ordered by `(at, created_at, id)` on the server alone, `created_at` being writer-only. Its links are `page_links` rows of the session page with `source_part = 'log'` and `source_entry`. The next session is the running one, else the first planned in the lane's order, and **Start session** is `POST .../sessions/:pageId/start`. **Open beside** opens a page in a column from `⌘`-click. A DM's phone has a bar with **Log**, **Plan**, **Reveal** and **People** on a running session's page, and the **Menu** button elsewhere.
- **Milestone 7b** ([m7b-maps.md](m7b-maps.md), designed beside this note, as at its review fixes): a pin is a `map_pins` row on its map page with an optional `label`, an optional target page or map in `target_id`, `had_target` set by the route that sets or clears a link, an `owner_id` (null for a DM pin) and an audience, `dms`, `party`, `chosen` or `linked` for a DM pin and a note's four for a member's own. Its read rule P needs the map readable, and for an own pin its owner still reading the map, then lets its writers read it, the DMs for a DM pin and its owner for their own, and anyone else when its target is readable or no link was ever set and its audience admits them, `linked` meaning every reader of both pages. A pin whose target was deleted for good reads to its writers alone. A DM may take a Player's shared pin down as milestone 6 lets a DM take down a shared note.

Each item above is one this note reads, not one it designs, so a change to those notes changes the bullet and the rows of section 5.4's table and Appendix J that name it, and nothing else. Where a milestone is not built when milestone 8 starts, its rows of the index move to that milestone's build, through [section 11](#11-hooks-for-later-milestones)'s hooks.

## 1. Data model

These go into `db/schema.sql` in commit 1, with the policies, grants and triggers of section 2 ([Appendix F](#appendix-f-the-schemas-security-sql)). No release has shipped, so the database format stays 1 (D-261206-9).

```sql
alter table campaigns add column if not exists search_no bigint generated always as identity unique;  -- the campaign's short name in index keys
alter table users add column if not exists search_no bigint generated always as identity unique;      -- an account's, for its own only-me items
create table if not exists search_groups (               -- each set of named readers some entry had, so one key names the set (D-261222-410)
  campaign_id uuid not null references campaigns on delete cascade,
  no bigint generated always as identity,
  readers uuid[] not null,                               -- sorted and distinct
  primary key (campaign_id, no), unique (campaign_id, readers));
create index if not exists search_groups_readers on search_groups using gin (readers);
create table if not exists search_cards (                -- what names a page: its own card, and one for each true value and the public value it covers
  id bigint generated always as identity primary key,    -- what the search definers return (section 2)
  campaign_id uuid not null, page_id uuid not null,
  part text not null check (part ~ '^[a-z_]{1,32}$'),   -- 'page' for the page's own card, else the value's part: 'title', 'other_names' or a field's key
  value_id uuid,                                         -- the true value's id, null for the page's card and a public value's
  facts jsonb not null,                                  -- what ranking reads: names as typed with their keys, field words, Status, type
  lexemes text[] not null,                               -- untagged keys (section 5.1)
  tags text[] not null default '{}',                     -- who reads it, set by its trigger alone (section 5.4)
  stale boolean not null default false,                  -- the app changed its source and has not written it again yet
  check (part <> 'page' or value_id is null),
  unique nulls not distinct (page_id, part, value_id),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (page_id, part, value_id) references page_true_values (page_id, part, id) on delete cascade);
create table if not exists search_passages (             -- what a document says: one passage a top-level block, or a piece of a long one
  id bigint generated always as identity primary key,
  campaign_id uuid not null,
  page_id uuid,                                          -- null for a note's, whose page milestone 6's page_notes holds
  part text not null,                                    -- one of a closed list, each with its own source key (search_passages_part)
  secret_id uuid, value_id uuid, note_id uuid, entry_id uuid, pin_id uuid,  -- its source, each a foreign key that cascades
  block int not null check (block >= 0),                 -- the block's index in its document, moved in place as blocks move
  piece smallint not null default 0 check (piece >= 0),  -- 0, or the piece of a block past 1,000 code points
  kind text not null check (kind in ('heading', 'text', 'description')),
  heading int,                                           -- the block of the heading above it in the same document, or null
  digest bytea not null check (length(digest) = 32),     -- SHA-256 of the block's JSON, labels included, and its piece
  dup smallint not null default 0 check (dup >= 0),      -- how many equal blocks come before it in its document
  written_at timestamptz not null default clock_timestamp(),  -- when this block's words were last written
  text text not null,                                    -- its words as stored, every mention left out (section 5.3)
  marks jsonb not null,                                  -- [[at, handle, path]] for each mention and page link in it
  lexemes text[] not null,
  tags text[] not null default '{}',
  constraint search_passages_part check (case part ... else false end),   -- each part sets its own source key and no other (Appendix F)
  constraint search_passages_key unique nulls not distinct (page_id, part, secret_id, value_id, note_id, entry_id, pin_id, digest, dup),
  foreign key (campaign_id, page_id) references pages (campaign_id, id) on delete cascade,
  foreign key (page_id, secret_id) references page_secrets (page_id, id) on delete cascade,
  foreign key (page_id, value_id) references page_true_values (page_id, id) on delete cascade,
  foreign key (note_id) references page_notes on delete cascade,
  foreign key (page_id, entry_id) references session_log (page_id, id) on delete cascade,
  foreign key (pin_id) references map_pins on delete cascade) with (fillfactor = 80);
create table if not exists search_labels (               -- each mention's words as its source stores them, for readers who cannot open its target (D-261222-440)
  id bigint generated always as identity primary key,
  passage_id bigint not null references search_passages on delete cascade,
  target uuid not null,                                  -- no foreign key: a deleted target's label still shows in its source
  lexemes text[] not null,                               -- 'm' and the label's folded words
  tags text[] not null default '{}',                     -- its passage's, copied by trigger
  unique (passage_id, target));
create index if not exists search_labels_target on search_labels (target);
-- Each lexeme under each tag, computed by the index and stored nowhere else (D-261222-435).
create index if not exists search_cards_terms on search_cards using gin (hoard_search_terms(tags, lexemes)) with (fastupdate = off);
create index if not exists search_passages_terms on search_passages using gin (hoard_search_terms(tags, lexemes)) with (fastupdate = off);
create index if not exists search_labels_terms on search_labels using gin (hoard_search_terms(tags, lexemes)) with (fastupdate = off);
create table if not exists search_builds (               -- the index's version for a campaign, so a new indexer rebuilds it (section 5.10)
  campaign_id uuid primary key references campaigns on delete cascade,
  version int not null, built_at timestamptz not null default now(),
  groups_changed_at timestamptz, groups_checked_at timestamptz);  -- when to run the group purge (section 5.4)
create table if not exists search_sources (              -- what the build has done for each source, and what waits for it (section 5.10)
  campaign_id uuid not null, page_id uuid, part text not null,   -- part 'page' is a page's cards, body and cover
  secret_id uuid, value_id uuid, note_id uuid, entry_id uuid, pin_id uuid,
  version int not null default 0,                        -- the index version it was last built at
  queued_at timestamptz,                                 -- a change the schema made emptied some of its keys
  waiting boolean not null default false,                -- no current member reads it, so it waits for one who does
  ...);                                                  -- the same closed list of parts and cascading keys as search_passages
```

The milestones 6, 7 and 7b tables the foreign keys name are built before this milestone (Scope). Where one is not, its key and its part move to that milestone's build with its hook (Appendix J).

- **Cards.** A card is what names a page for its readers. The page's own card (`part` `page`) holds the title, the public Other names, the type's words, the public field values, the targets of its pages fields and nothing of its cover, whose description is a passage (section 5.2). Each true value has a card of its own: the real name (`title`), the true Other names (`other_names`), the true Status and each DM-only field value (its key), each read only by that value's readers through its foreign key. When a part has a true value, its public value leaves the page's card for a card of its own, `value_id` null, which counts for nobody who reads the true value (D-261222-438). A store of a page's properties writes its cards through `hoard_search_put_cards()` in the same transaction (section 5.10).
- **Passages.** A passage is one top-level block of a document the index holds: the public body, each secret, the cover's and true cover's descriptions, and from milestones 6, 7 and 7b each note, log entry and pin. Each part sets its own source's key and no other, a check that names the closed list, so a new kind of part fails until it is added here and in the policy (D-261222-437). A heading is its own passage of kind `heading`, a paragraph, list, table, quote or check list one of kind `text`, and a cover's description one of kind `description`. A block longer than 1,000 code points is cut at sentence boundaries, found with `Intl.Segmenter` as milestone 3's sentences are, into pieces of at most 1,000. An image's description joins its block's text. One block a row keeps a store's rewrite to the blocks it changed (D-261222-407). A note's passage holds no page ID, since a note outlives its page (milestone 6), and it reads under the note's own policy.
- **Lexemes** are untagged keys, each a one-letter kind and a folded word (section 5.1): `w` a word of a passage or field, `s` its English stem, `n` a name's word, `k` a name's key from a word's start (milestone 3's keys), `g` a trigram of a name's word, `y` a word of the page's type, `f` a field value's word, `p` the passage's own page's ID and `l` a linked page's ID, each without hyphens. A mention is indexed as `l` and its target (D-261222-402), and its label's words as `m` in `search_labels` (section 5.4). The definers make every lexeme from the words the app sends, each checked to be a folded word.
- **Tags** say who reads an entry: `<c>.d` the DMs, `<c>.p` the party, `<c>.g<n>` the readers of group `n`, and `<c>.o<a>` the owner of an only-me item, where `<c>` and `<a>` are the campaign's and the account's `search_no`. The GIN index holds `hoard_search_terms(tags, lexemes)`, `<tag>/<lexeme>` for each tag and lexeme, so every key of the index starts with its audience and its campaign, and a search asks only for its viewer's keys (section 5.4). A trigger sets `tags` from the rows that decide the entry's audience on every insert and on every change of those rows, ignoring what was written (section 2).
- **Not indexed:** a pages field entry's label, English stopwords in passages (they still match in names), revision numbers, history, presence, and anything of the trash: an entry of a page in the trash has no tags, and so no keys, until it is restored.

## 2. Row-level security

Both index tables, `search_groups` and `search_builds` carry `campaign_id` with row-level security on, as milestone 2's catalog test requires.

- **Read.** An entry reads when its tags meet the viewer's, `tags && hoard_search_tags()`, and its source reads under the source's own policy: the page through `pages`' R, a secret through `page_secrets`' policy, a true value or true cover through `page_true_values`', and milestone 6's notes and milestone 7's entries through theirs. `hoard_search_tags()` is a stable definer that reads `hoard_viewer_role()`, `hoard_viewer_id()`, `hoard_account_id()` and `hoard_preview()`, the functions the content policies read, so it gives a DM `d`, `p` and their own `o`, a Player or a Viewer `p`, their own `o` and every group holding them, a DM's preview of a Player that Player's `p` and groups and no `o`, and the party's preview `p` alone. The tags are the work's partition and the sources' policies the authority: an entry whose tags were ever wrong would still read only to its source's readers, and the plan test of section 12 fails when one is ever read and dropped.
- **Search reads through definers.** Postgres keeps an operator that is not leakproof out of every index scan under row-level security, so that a policy always runs first, and the full text match `@@` is not leakproof. A query of the index under the policies therefore cannot use its GIN index and reads every entry of the table: probed at a large campaign's size, one Player's one-word search ran past two minutes ([Appendix G](#appendix-g-measured-numbers)). So a search reaches the index only through five definers, `hoard_search_passage_ids()`, `hoard_search_card_ids()`, `hoard_search_typo_ids()`, `hoard_search_link_ids()` and `hoard_search_link_counts()`, which build their query from `hoard_search_tags()` alone, so a caller names words and pages but never a tag, and return the matching entries' IDs in section 5.2's fixed order up to its cap. Each checks every slot of the query before it reads anything, at most 10 words of 1 to 4 forms each, each form a folded word, and at most 20 pages, and refuses the whole query (`22023`) rather than drop a word, so the rest never match more than was asked. A page the caller names is kept only when the viewer's tags reach its own card, inside the definer, so no answer says what links to a page the viewer cannot read. Type, Status and Session filters are tested inside the definer before an entry counts toward the cap, Status as the viewer reads it, and a Session the viewer cannot read answers as one that is missing. The route then reads those rows back by ID under the policies above, which check the tags again and each source under its own policy, and the plan test fails when that read drops a row (D-261222-434).
- **Write.** The app's role reads the index and writes none of it: it has `select` on the columns a route reads back and no insert, update or delete on any index table. Two definers write, `hoard_search_put_cards(page, cards)` and `hoard_search_put_passages(page, part, item, passages)`, and each first tests the source's own right under the asker's scope with `hoard_search_may()`, the same functions the source's write policies read: W for the page's own card, a public value's card and the cover, B for the body, S for a secret, a true value's card and the true cover, milestone 6's NW for a note, the DMs for a log entry as milestone 7 writes it, and the pin's writers of milestone 7b. A preview is refused, and a write with no account in scope is the server's own work, as `hoard_purge_campaign()` runs (D-261222-436). A refusal raises `42501`, a bug in a write path. The app sends words, a mention's handle and the source's ID, never a lexeme, a tag or a target: the definer makes the lexemes, finds each handle's target in the source's own link rows, and replaces the source's entries whole, keeping a passage whose digest stayed and moving its block. The triggers `hoard_search_passage_set()`, `hoard_search_card_set()` and `hoard_search_label_set()` set `tags` before every insert and update, each checking the table it fires on (`tg_relid`), as every definer trigger in `db/schema.sql` does.
- **Retagging.** `hoard_search_retag()` fires after an update of `audience`, `readers`, `owner_id` or `trashed_at` on `pages`, of `audience` or `readers` on `page_secrets` and `page_true_values`, of `audience`, `readers` or `author_id` on milestone 6's `page_notes`, of `audience` or `readers` on milestone 7's `session_log`, and of `audience`, `readers`, `owner_id` or `target_id` on milestone 7b's `map_pins`, and sets the tags of every entry the row decides in the same transaction: a page's retag reaches its secrets', values', notes', entries' and pins' entries, and the pins that target it. `hoard_forget_reader()`'s updates of reader lists fire it too, so a removed or demoted member's groups change with their access.
- **Isolation.** No index on the index tables leads with `campaign_id`, so the only path to an entry by its words is the GIN index on `hoard_search_terms(tags, lexemes)`, whose keys start with a tag. The read definers turn `enable_seqscan`, `enable_indexscan` and `enable_indexonlyscan` off in their own settings, so a bitmap scan of that index is the one plan left, since GIN has no other (D-261222-418). The settings prefer the path and do not prove it, so the plan test reads each statement's plan for rare and common words, before and after `analyze` and after heavy churn, and checks that its bitmap is exact, no page lossy, at the storage bound of section 7. The read back goes by primary key. Each group's statements run in one read-only transaction at repeatable read, and the note in `server/db.ts` that no transaction names another level changes to name this one. The route sets the statement timeout with `set local` before the search's statements, since a timeout set on the function does nothing for the statement already running, about 1 second, far above the measured worst, and a timeout is only ever an error, never a shorter answer. A source test keeps every query of the index tables in `server/search/`.
- **Cards stay true.** Only the card whose own words changed is touched. A trigger on each source of a card, the page's `title`, `title_keys` and `type`, a `page_fields` row's value or keys, a `page_true_values` row, a pages field's `page_links` row and a cover's description, finds the one card that holds those words. When the app made the change, the trigger marks that card `stale` through `hoard_search_card_stale()`, which holds the same right `hoard_search_may()` tests, and a constraint trigger deferred to commit refuses a transaction that leaves a card stale (`23514`, `search_card_stale`), so a write path that forgot `hoard_search_put_cards()` fails its own tests and never leaves a name searchable. When the schema made the change itself, a definer such as `hoard_forget_reader()` or a foreign key's action such as a removed member's values, Delete now, the purge or an account's deletion, the trigger empties that card's keys and queues its source in `search_sources`, and refuses nothing. The server rebuilds a queued source right after the commit, within a few seconds, as its own work (section 5.10, D-261222-417). A delete never marks: a row that goes takes its card and passages with it through the foreign keys, so nothing it said stays searchable and no orphan blocks a later hide. A true value inserted or deleted moves the part's public words between the page's card and the part's own card in the same transaction.

## 3. Settings

None. The limits are constants in `shared/search/limits.ts`, and the index's version is `SEARCH_INDEX_VERSION` there. docs/operations.md gains the index's disk: about 5.4 times the text it holds, so at most about 1.4 GiB for a campaign at the DMs' 256 MiB ([Appendix G](#appendix-g-measured-numbers)), outside the page budgets (D-261222-409).

## 4. Routes and messages

[Appendix B](#appendix-b-routes-and-payloads) gives each payload. Every route runs in campaign scope through `withReadOnlyScope()` or `withScope()`, and the search text travels in request bodies alone, never a URL (D-261222-413).

- **`POST /api/campaigns/:id/search`** answers the jump box (`mode: "box"`) and the full results (`mode: "full"`): the groups of section 5.2 with their rows, snippets and highlights, `exact` (whether a name the viewer reads equals the text), `more` counts and a cursor per group, `capped` when a group's candidates passed its cap, and `ready` (whether the index is at its version). With empty text it answers the recent pages the request names that the viewer reads, in the request's order. It reads page content, so the preview hook lets it through, and the twin catalog holds it.
- **`GET /api/campaigns/:id/pages/:pageId/unlinked`** (8b) answers **Mentioned without a link**: each place a name of the page the viewer reads stands as plain text in a passage the viewer reads, grouped by source page, with each place's snippet and `canLink`. Preview lets it through, with `canLink` false.
- **`POST /api/campaigns/:id/pages/:pageId/unlinked/link`** (8b) links up to 100 places, and **`POST .../unlinked/unlink`** takes back the links a **Link** made, each answering per place. Each source page's change runs as one task of the asker's on the campaign's executor, an edit the server makes (section 5.9). The preview header answers `400 previewing`, as for every write.
- **`POST /api/campaigns/:id/sessions/:pageId/log/find`** (with milestone 7) finds a text in the whole log of a session the viewer reads, for find in the open document (section 5.7). It reads content, so the preview hook lets it through, and the twin catalog holds it.
- **Retired:** nothing. The page menu's matches (`POST .../pages/match`) stay the `@` and `[[` menu's, under milestone 3's and 4c's rules, since a mention picks among names alone.

## 5. Flows

### 5.1 Words and how they match

One fold, `fold()` in `shared/search/fold.ts`, serves the index, the query and find in page, so they never disagree. It takes milestone 3's `matchKey()` to each word: upper then lower case, so `ß` reads as `ss`, NFKD with the marks dropped, so "Aldríc" reads as `aldric`, the final sigma made a sigma, and only letters and digits kept. Words come from `Intl.Segmenter` (`granularity: "word"`, `isWordLike`), which keeps "Zyn'tharra" and "Mira's" as one word and splits other scripts as their dictionaries do. Then:

- **Apostrophes** go inside a word, so "Zyn'tharra" is `zyntharra`, and a possessive also gives the word without it, so "Mira's" is `miras` and `mira`.
- **Hyphens and joins.** Words joined by hyphens with no space, as "half-orc", give each word and the joined one, `half`, `orc` and `halforc`. A name also keeps milestone 3's keys from each word's start (`k`), so "iron work" (joined `ironwork`) finds Ironworkers and "aldric of vel" finds "Ser Aldríc of Vel".
- **Every word in any order.** Each word of the query must match, in any order, on the cards of one page or in one passage with its page (section 5.2). A word asks for itself, its start, its English stem (Postgres's `english_stem`, so "parties" finds "party") and its stem as a whole word, so "dragons" finds "dragon", and a small table adds the irregular pairs no stemmer joins: elf and elves, dwarf and dwarves, wolf and wolves, thief and thieves, knife and knives, staff and staves, half and halves, man and men, woman and women, mouse and mice, goose and geese, foot and feet, tooth and teeth, child and children, ox and oxen, leaf and leaves, life and lives, self and selves, loaf and loaves. The word as typed keeps its preference over its other forms. In names a word also matches inside a name's word from 3 letters ("workers" finds Ironworkers) and by a typo: a Damerau distance of 1 from 5 letters typed and of 2 from 7, also against the start of a name still being typed, counting the letters typed as RaccoonVTT's search does, whose second typo starts at 8 (D-261222-405). A word of a passage never matches by typo or from inside, and a query word of 1 or 2 letters matches a passage's words whole, never as their start, since a 2-letter start matches a large share of all text and took a DM's search from 44 ms to 172 ms at a large campaign's size ([Appendix G](#appendix-g-measured-numbers)). Names keep starts from 1 letter.
- **Small words.** An English stopword ("the", "of") is optional in names while the query has another word that is not small, and one that does match lifts the tier. A name counts with and without a leading "the", "a" or "an", so `the ironworkers` is a P1 match for Ironworkers. In a passage a small word asks nothing. In a query of small words alone, each is required in names as typed and Text is empty, so `will` finds Will Greaves and `the` finds the names that hold it. A query of punctuation alone asks for a name or a few words.
- **Quotes** ask for the words in that order, next to each other: `"black dragon"`.
- **Type words.** A page's card holds its type's words: "person", "people" and "npc" for a Person, "character" and "pc" for a Character, "creature" and "monster" for a Creature, and each other type's singular and plural. So "session 12" finds the Session page whose Number is 12 by its type and its field. A type word with a colon (`people:`, `places:`) is a filter, the same as its chip, unless the whole text is a name's whole key: an exact title wins whatever a type word before a colon says, so `places: a gazetteer` finds "Places: A Gazetteer", and never wins over a chip someone picked.
- **Longest words.** A folded word past 64 characters is cut to 64, and a query keeps its first 10 words and 200 code points.

### 5.2 The ranking spec

Results come in four groups, in this order, each ordered by rules applied one after another, each rule only breaking the ties the rules before it left, as Meilisearch and Algolia order theirs ([Appendix A](#appendix-a-how-other-tools-search), D-261222-403). Typed "Ironworkers", the box shows the Ironworkers page, then the pages that name it, a member's Factions field first, then where the text links it, then where it stands as plain text, then other text with the word (the owner's example). Typed "saltmere docks", it shows the heading "Saltmere › The docks" to jump to.

**Pages**, the pages whose names and values the query matches through the viewer's cards. Each query word must match a card of that page that the viewer's tags reach (section 2), and a page's tier is the best its words reach:

| Tier | The query is | Example |
| --- | --- | --- |
| P1 | a name's whole key, a leading "the", "a" or "an" optional: the title, an Other name or the real name the viewer reads | "ironworkers", "the ironworkers", "ser aldric of vel" |
| P2 | the start of a name's whole key | "iron", "iron work", "session 12" |
| P3 | the start of a later word of a name | "vell", "aldric", "harbor" for Harbor Map |
| P4 | every word a name's word or its start, in any order | "vell mira", "king lizard" |
| P5 | every word in names, one or more as a stem or inside a word | "workers", "dragons" |
| P6 | every word matched, one or more by a field's value or the type | "wizard" for a Class and level, "dead" for the Status the viewer reads, "npc mira" |

Within a tier, in order: more words matched whole in the name that decided the tier, a possessive counting as whole, so Session 2 stands before Session 20 and Iron Key before Ironworkers for `iron`, the name that decides being the best tier's and at a tie the row's shown name, the real name the viewer reads, then the title, then an Other name. Then **nearness** (a page the open page links to, the open page read under the viewer's policies and counted as absent when they cannot read it, and from milestone 6 a Character page the viewer owns, a page the DMs pinned and one the viewer favorited, from milestone 7 a page the newest running or played session the viewer reads links, and a page this device opened lately, each one signal, unordered, so a recent page rises only among rows of the same tier and never above a better match, D-261222-404). Then **importance** (how many pages the viewer reads link to it, counted through the index's link keys for the real number of candidates, capped at 100 and taken in powers of two, 1, 2 to 3, 4 to 7 and on, so one more link rarely reorders a list, D-261222-427). Then the name in A to Z order with numbers in order (`Intl.Collator` with `numeric`), so `session 1` lists Session 1, then 10 to 19, then the page ID (D-261222-446). Nothing ranks by use. A row matched by a field says which field and value, "Elsbeth Moor · Class: Wizard 5", and one matched by the type says the type.

**Did you mean**, the pages every word of whose query is in names with one or more by a typo, shows alone and only when no row of Pages, Sections, Mentioned in or Text matched, so an exact field or type word always comes before a typo. When nothing matched at all, a query of 2 to 4 words is tried again with one word corrected by a typo against a name the viewer reads, then with one word dropped, and the box shows that answer named: "Results for “ironworkers strike”" or "Results without 'sir'" (D-261222-447).

**Sections**, the headings the viewer reads that match every word, their page's name counting, so `saltmere docks` shows "Saltmere › The docks": up to 3 in the box and all in full results, each with its chain of headings, which holds only headings of the same document, and for a secret the body's own headings above its anchor, never a body heading's secret. A heading shows once, never again under Mentioned in or Text. Order: the words next to each other, more words matched whole, nearness, importance, newest, page ID (D-261222-444).

**Mentioned in**, the places that name the first Pages row when its tier is P1, or P2 to P4 once the query has 3 letters and a word that is not small, or the first three Pages rows in full results when they share that tier, each with its own heading, "Mentioned in Ironworkers" (D-261222-445). Each place is a card or a passage the viewer reads that holds the page's `l` key, or a passage whose text holds one of the page's names the viewer reads as plain words outside a link (section 5.9's rule). Label words never count here. Grouped by source page, a page's best place deciding its rank, in order:

| Tier | The place |
| --- | --- |
| M1 | a field of the source names it: "Bram Coalhand · Factions" |
| M2 | a heading links it or names it |
| M3 | a passage links it |
| M4 | a passage names it as plain text, with **Link** in full results for a writer (section 5.9) |
| M5 | from milestone 6, a note names it, and from milestone 7, a log entry, newest session first and a session's entries in the order milestone 7 shows them. A Journal entry is a page, so it ranks in M1 to M4 |

Within a tier: the source's nearness, then its importance, then its newest change the viewer reads, then A to Z, then the page ID. A source page lists its places in document order beneath it, up to 3 in the box's row as one snippet and "2 more", and all of them in full results. The box shows at most 2 M1 sources, so text mentions show beside the fields.

**Text**, the passages the viewer reads that match every word, other than those Mentioned in already lists. The words also name pages: the 20 pages whose cards the viewer reads hold the most of the query's words, type words and field values included, then each word's pages in turn in the order of Pages, so one common word never takes every place (D-261222-441). A passage on one of those pages takes the page's names, type and fields as words it holds, and a mention of one takes its names, so `coalhand night shift` finds the line on Bram Coalhand's page, `bram session 12` finds the entry of Session 12's log that mentions Bram among 60 sessions, and "harbormaster greets" finds "@The Harbormaster greets you" for a reader of the alias and "mira greets" finds it for a DM (D-261222-402). A passage needs one word matched by its own words or a label, or, in a query of two words or more, by a mention, since in a query of one word a mention is a place of Mentioned in. A name counts only when the viewer reads it. Grouped by page, a page's best passage deciding its rank, in order: the words next to each other in order, then the shortest run of words that holds them all, then all in one passage, then a heading's passage before a text's, then more words matched whole than by start or stem, then the page's nearness, importance and newest change the viewer reads, then the page ID. Up to 3 passages a page show in full results, with "5 more in this page".

**Candidates.** Each definer reads its candidates in a fixed order before its cap, the batches of the viewer's tags merged first. Cards: pages whose names hold the words joined first, then those holding every word, then the most words, then each word's own pages in turn, then more words whole, then the page ID, up to 400 pages. Passages: every word matched whole first, then headings, then the newest, then the ID, a bound of 20,000 of the viewer's own entries read, then the filters, then up to 2,000. Quoted phrases are tested by the route on the passages read back, against the text as that viewer sees it, in batches up to the same bound. Past a cap the answer is `capped`, and full results say "Showing the best of the first 2,000 matches. Add a word to narrow it." The caps and the bound count the viewer's entries alone, so they depend on nothing hidden, and no clock shapes an answer (D-261222-419).

**Filters.** Type, as chips and type words with a colon, Status, the viewer's own value, and Session, in full results. A filter narrows every group. Tags join from v1.

**Highlights.** A row's highlights are the matched words in its snippet, a mention's the label as the viewer reads it, and a title's the starts of the typed words, bold.

### 5.3 Snippets and jumping to a block

A passage's `text` keeps its words as stored with each mention left out and marked by `marks`, so no stored label stands in the index (D-261222-402). A snippet is built on the server in `server/search/snippets.ts`: the 160 code points around the passage's densest run of matched words, cut at word ends with "…", each mention put back as the title the viewer reads for a target they read, through the source's link rows under the policies as **Linked from** sentences are (D-261206-35), and as its stored label from the stored JSON for any other target, which is what the page shows that viewer (D-261222-430). Highlights are UTF-16 ranges of the matched words in the snippet, which the client draws as `<mark>`. A heading passage's row shows its heading, and a text passage's row shows its page and the heading above it, "Saltmere › The docks", the heading's mentions put back the same way. A secret with no heading of its own takes the public body's heading above its anchor, read when the answer is built.

A row carries its passage's place, the document, its revision or a stable place where it has one, the block and the piece, and the words of it that matched as they are written there, a mention's by its handle, since its words differ by viewer. Opening it, the view finds the block that holds those words nearest that place, then the nearest block that does, then the heading above the place, then the top with "This text changed since the search." When two blocks hold the same words it goes to the nearest and says so: "Showing the nearest of 2 matches." It marks the words with the highlight API of section 5.7 and does not open the find bar, and Escape or the first edit clears the marks (D-261222-442). A heading's row scrolls to the heading. A page row opens the page at its top. The place and the words travel in the client's navigation state, never the address, with the account's ID: a state of another account is ignored, and sign-out clears it as it clears recent pages (D-261222-413).

### 5.4 Who reads an entry, and what a search reads

Every entry's tags are its effective audience, the members who read it under the policies: `d` for the DMs, `p` when the whole party reads it, `o` for the one member who alone reads it, and otherwise the group of the named people who read it. Each kind of source has its own rule, written from its own policy, as a set of readers: everyone, the DMs with named readers, one member, or nobody. An item's readers are its page's narrowed by its own audience, the two sets met (Appendix F's `hoard_search_meet()`):

| Source | Who reads it | Tags |
| --- | --- | --- |
| A page | R's readers: the party, the DMs with the owner and the chosen Players, or the owner of an only-me page | `p`, or `d` with the `g` of the named, or `o<owner>` |
| A secret, a true value, a true cover | the page's readers who also read the item's audience | the met set's: the page's for an item the party reads, `d` alone for one only the DMs read, and `d` with the `g` of the page's named Players who are among the item's chosen ones, or of the chosen ones alone on a page the party reads |
| A log entry (milestone 7) | the same, on its session page | as a secret's |
| A note (milestone 6's NR) | its author, and the page's readers who also read the note's audience | the met set's, its author in the group while they read the page, and `o<author>` added otherwise |
| A pin (milestone 7b's P) | its writers, and the map's readers who also read its target, when it has one, and its audience, `linked` meaning both pages' readers | the met set's, with `d` for a DM pin and `o<owner>` for an own pin. A pin whose target is gone reads to its writers alone |
| Anything in the trash, or of a page in it | nobody | none |

So making a Character page Only me leaves its DM's secrets and DM-only values with nobody's tags, since nobody reads both, and never with the Player's own key. A pin's rule follows milestone 7b's plan, and commit 6 writes it from 7b's final policy.

A **group** is one row of `search_groups` for each distinct set of named readers some entry has, made by `hoard_search_group()` the first time a set needs one, under the campaign's advisory lock taken shared (D-261222-410). `hoard_search_purge_groups()`, run on the campaign's executor after a group was made or an entry retagged since its last check, takes that lock alone and deletes every group no entry names, so a group is never deleted while an entry is being tagged with it. A Player or a Viewer reads every group that holds them, so a Viewer finds their own **Me and the DM** pages, and a DM's preview of a Player reads that Player's groups too, so **Preview as** Bree reads her **Me and the DM** pages and notes and never her only-me ones, as milestone 6's R and NR have it.

A search reads the viewer's tags 64 at a time, `hoard_search_batches()`, one index read a batch, and merges the batches before the order and the cap, so a query's size has a bound however many groups hold the viewer. [Appendix G](#appendix-g-measured-numbers) measures a viewer in 1,000 active groups.

A search's definers build their query from `hoard_search_tags()` alone (section 2), word by word: in a passage a word asks for itself, its start from 3 letters, and its stem as a key and as a whole word, and a stopword asks nothing, so a query of stopwords alone leaves Text empty (section 5.1). Each word's keys go under each tag of the batch, ORed, and the words are ANDed. The GIN index finds only keys under the viewer's tags, which sort together since each key starts with its tag, so a search never visits an entry its viewer cannot read, never fetches one from the table, and its work follows the viewer's own entries alone. [Appendix G](#appendix-g-measured-numbers) measures it: with 10,000 hidden passages holding a word, a Player's search for it read the same rows and the same 25 index pages as with none, and its time stayed within its noise, while a shared index of untagged words with the audience checked after its lookup fetched and dropped all 10,000, read 1,554 more heap pages and took about 3.3 ms longer, 0.3 µs for each hidden passage. A preview reads the previewed viewer's tags, so it reads exactly that viewer's entries without their only-me items.

**The words of a mention the viewer cannot open.** A mention shows its target's title to a reader of the target and its stored label to anyone else, as the page shows them (D-261222-430). So `hoard_search_put_passages()` writes each mention's label as one row of `search_labels`, its words as `m` keys under its passage's tags, and the passage definer keeps a match on them only for a viewer whose tags do not reach the target's own card, before the cap counts. A deleted, trashed or hidden target counts the same. It is not kept for one who reads the target, since after an ordinary rename the stored label can be an old name that viewer is no longer shown. The route then tests the words against the label the stored JSON holds now, never the key, one mention at a time. Label words never count for **Mentioned without a link**, M4 or `exact`. A hide's own transaction deletes every label row that names the target through `hoard_search_strip_labels()`, in SQL and with no test of the asker's right, and queues each source it touched, whose rebuild writes the labels milestone 5's rewrite stored. A widening from Only me deletes the item's label rows before its retag. The digest covers the block's JSON, labels included, so a relabeled block is written again. A strip deletes small rows and leaves the passages and their keys alone, and [Appendix G](#appendix-g-measured-numbers) times it for a target linked from 5,000 pages against milestone 4c's five-second gate (D-261222-440).

What stays shared, each named in the assurance case: the depth of the GIN index's entry tree, which grows with every campaign's text on the server and moves a lookup by a page read once per level, the database's cache, which other work warms and cools, and the page rows, titles, Status marks and covers each result reads as every page answer does (section 5.12).

### 5.5 The jump box

`⌘K` on a Mac and Ctrl+K elsewhere, `/` when focus is in no text field, the header's **Search** button and **Search** in a phone's bottom bar open it, from anywhere in a campaign but a dialog. **Search** is the last tab of milestone 6's bar for Players and Viewers and of milestone 7's bar on a running session's page for a DM, and a DM's phone elsewhere opens the box from the header (D-261222-433). A Mac's Ctrl+K inside a text field or the editor stays the field's, since it deletes to the line's end there, so only `⌘K` opens the box from it, as RaccoonVTT keeps it (D-261222-412). A box 640 px wide under the header on a laptop, and the whole screen below 640 px with **Cancel**, the field focused and the keyboard up, where Back closes it. The field sets `autocorrect="off"`, `autocapitalize="none"`, `spellcheck="false"` and `autocomplete="off"`, so a phone never changes a name as it is typed.

- **Empty**, it lists **Recent**: this device's last opened pages in this campaign that the viewer still reads, up to 8, and on a device with none yet the DMs' pins, the viewer's favorites and the running session, each only for one who reads it, a preview showing no favorites. Then **Home**, **Browse**, **Journal** and the current session as actions, **New page** for a writer and from milestone 7 **Start session** for a DM, which starts the next planned session through milestone 7's start route and shows only while none runs. The device keeps up to 20 page IDs a campaign and account, never a title, and deletes them with its device copies at sign-out and at another account's sign-in (D-261222-420).
- **Typed**, each letter asks the search route 80 ms after the last, canceling the request before it, and keeps the last answer on screen until the next arrives. The box shows up to 5 Pages rows, or **Did you mean** rows when they show, then **Sections** with up to 3 headings, then **Mentioned in** with up to 4 source pages, at most 2 of them M1, then **Text** with up to 3 pages, then **Actions** matched by the same fold (New page, New person and each type's, Trash, Who knows what and **Preview as** for a DM, Members, Settings, Keyboard shortcuts), then **Show all results for "iron"**. A writer also sees **Create Person "Iron"** with milestone 3's type picker and audience chip unless `exact` is true, a Viewer and a preview never.
- **Rows.** A page row shows its cover avatar, its title as the viewer reads it with its Status mark, the matched name when it is another ("Mira Vell · also The Harbormaster"), the field and value that matched for a P6 row, and its type. A place's or text row shows its page, its heading and its snippet with the words highlighted. The starts of typed words are bold in titles, as in RaccoonVTT.
- **Keys.** The field keeps its own Left, Right, Home and End. The first result is the default row and shows it, and **Create** is never the default. Up and Down move through every row of every group, Enter opens the highlighted row, and an Enter pressed while newer text waits for its answer belongs to that text and opens its default row once it arrives, closing the box or changing the text canceling it. `⌘Enter` (Ctrl+Enter) opens the row beside the current page once milestone 7's **Open beside** is built and opens it otherwise, `⌘⇧Enter` (Ctrl+Shift+Enter) opens the full results with the text, and Escape, a click outside, **Cancel** or `⌘K` again close it, focus going back where it was. The field is a combobox and the list a listbox with a group per heading (ARIA 1.2), the highlighted row set by `aria-activedescendant`, and "12 results" spoken once typing pauses.
- **When the index is catching up** (`ready` false), the box says "Search is catching up after an update. Some results may be missing." above its rows.

### 5.6 Full results

**Show all results**, `⌘⇧Enter` (Ctrl+Shift+Enter) and Enter on the box's last row open `/c/<id>/search` with the text in navigation state, so a reload keeps it and no address holds it. The page has the field, the filter chips (each type with its mark, Status and Session), each group's count as a link to it at the top, and the four groups with every row of section 5.2, 50 rows at a time with **Show more**, Mentioned in and Text grouped by page with their places nested, "Showing the best of the first 2,000 matches" when capped, and "No results for “x”." with **Did you mean** rows when they exist. The chips scroll sideways below 640 px, as ux-pass.md rule 11 asks.

### 5.7 Find in the open document

`⌘F` (Ctrl+F) opens the find bar in whatever document is open: a page's title, its properties' values and its body with the secrets the viewer reads, its notes from milestone 6, a Journal page, a party page, and a session's plan and log from milestone 7. Each document view registers a find target with `useFindTarget()`, giving its text in reading order and a function that shows a part when a match is in it, such as another tab or a folded panel, so collapsed parts are searched too and each later document type gets find through the same component (D-261222-411). It searches only the text the view was sent, so it can never match hidden text.

- **Matching** is the fold of section 5.1 applied to text, as a run of characters, not words, so "ird" finds "bird" as a browser's find does, a run of spaces matching any run of spaces, with an index map from the folded text back to each character. A find text that folds to nothing, such as "??" or "TODO:", is matched as typed, punctuation kept. With **Open beside**, `⌘F` finds in the column that has focus, and the bar names it.
- **Fields and titles.** A title or a property's value in a form control counts toward the matches, and since a highlight cannot reach inside a form control, its field gets an outline while its match is current, and **Go to** selects the match inside it.
- **A session's log.** The server finds matches in the whole log the viewer reads, by the same fold and run of characters, so loaded and unloaded entries count alike, and the view loads up to the current match. `POST /api/campaigns/:id/sessions/:pageId/log/find` takes the text in its body, never an address or a log line, reads the log under its own policy, pages its answer, counts against `search:queries` and joins the twin catalog. An entry a change of audience took away since leaves the next answer (D-261222-443).
- **Drawing.** Matches are painted with the CSS Custom Highlight API (`CSS.highlights`, in Chrome and Edge 105, Safari 17.2 and Firefox 140), which changes no DOM and no selection, so the editor, its undo and the live document see nothing. The current match takes a second highlight with an underline as well as its color, so color never stands alone. The highlights follow live edits, recomputed at the next frame after each change, and the current match stays the same match while it lasts.
- **The bar** shows the field, "3 of 12" or "No matches", previous and next buttons, **Go to** and **Close**. Enter and Shift+Enter, `⌘G` and `⌘⇧G` (Ctrl+G, Ctrl+Shift+G, F3 and Shift+F3) move the current match and scroll it into view. They never move the cursor or the selection. `⌘Enter` (Ctrl+Enter) or **Go to** chooses the match: it closes the bar and, in an editor, puts the selection on the match, and in a document that is only read moves focus to the match's block. Escape closes the bar and puts focus back where it was, with the cursor where it was.
- **Screen readers.** Next and Previous announce, politely, a short excerpt around the match with its heading or field label and then the count, "…met at the docks riot… in The docks, 3 of 12", never the count alone, since a highlight changes nothing a screen reader reads (D-261222-442).
- **The browser's own find.** A second `⌘F` while the bar has focus closes it and lets the browser's find open, so the native find is never lost. Outside a page or document view, `⌘F` stays the browser's.
- **On a phone**, the page header's **Find** button and the page menu's **Find in page** open it, docked above the keyboard, its buttons 44 px.

### 5.8 Shortcuts and the shortcut sheet

One registry, `client/lib/shortcuts.ts`, lists every key Hoard handles with its words, and the shortcut sheet, opened by `?` when focus is in no text field and by **Keyboard shortcuts** in the account menu and the jump box, draws from it, as RaccoonVTT's sheet does. A unit test fails for a key handler whose key the registry lacks. [Appendix C](#appendix-c-screen-states-and-words) lists the sheet. Each key was read against the browsers' and screen readers' own documentation ([Appendix A](#appendix-a-how-other-tools-search)), and commit 3 tries each in Firefox, Safari and Chrome on a Mac and on Windows and records what it finds there: Ctrl+K is Chrome's and Edge's web search on Windows and Firefox's, `/` is Firefox's quick find outside text fields, and `⌘F`, `⌘G` and their Ctrl forms are every browser's find, each of which a page may take with `preventDefault()`, and the native find stays one more `⌘F` away. JAWS keeps Ctrl+F in browse mode and NVDA and VoiceOver keep their own find keys, which a page cannot take and Hoard does not need. The header's button carries `aria-keyshortcuts="Meta+K Control+K"`.

### 5.9 Mentioned without a link (8b)

The properties panel's **Mentioned without a link**, below **Linked from**, lists the places a page's names stand as plain text in passages the viewer reads, other than the page itself: its title, its Other names and its real name, each as the viewer reads them. A name matches as whole words in order, folded as in section 5.1, a possessive included, never inside a mention, a page link or an outside link, and a one-word name of fewer than 3 letters or one that is a stopword is not looked for (D-261222-423). It lists up to 500 places, grouped by source page in the same order as Mentioned in, each with its snippet and **Link** where the viewer writes the source, and **Link all** above, with "and 40 more places" past 500. Empty, it says "No plain mentions of Mira Vell. Text that names this page without a link shows here."

**Link** sends the place: its source page, document, block, piece, the range of its words in the passage's text and the words. For each source page the server runs one task of the asker's on the campaign's executor, under milestone 5's rules for an edit the server makes: it loads the room if none is, finds the block in the room's document, checks that the range still holds those words as plain text, replaces them with a mention of the page with a new handle, its link row and the label `newLabel()` gives under the asker's scope (D-261206-46, D-261206-49), and relays and stores it at once as an edit with new links. A place whose words changed answers `changed`, and the list reads again. W and edit mode are the asker's, read in the task, so a reader, a preview and a page in the trash answer `read_only`, and a document past its handles or size answers milestone 3's and 5's refusal for that page alone. A note is a live document and takes the same edit. A log entry of milestone 7 is a row, so its place carries the entry's ID and the `rev` the list read, and its **Link** is that milestone's entry edit under that `rev`, made in the same task, a changed `rev` answering `changed`. **Link all** sends the listed places the viewer writes, 100 at a time, one task a source page.

One rule holds for everyone, whoever reads the source: a place whose words match a true value and no page-wide name is left out of **Link all** and counted, "3 places use the real name. Link them one at a time.", since a link replaces the typed real name live with the label its readers see. Linked alone, such a place asks first: "Players may have read Mira Vell here. Seeing it change to The Harbormaster can tell them who she is." "Its readers" read the source document's own audience, a secret's, a note's or an entry's, never its page's.

**Undo**, for 10 seconds after, names its own operation and the source document's history: it sends the operation's ID with the new handles and the words each replaced, and the server turns each mention still holding its handle back into those words, as an edit with its own history entry. A rewrite since, such as a hide's relabel or an alias, marks the undo operations it touches as over, since a loaded room can keep its history through a hide, and an Undo of an operation that is over answers `over` for each place and restores nothing, so no Undo can bring back a name a hide took away.

### 5.10 Keeping the index current

- **Stores.** `storePage()` (milestone 5) calls `writePassages()` for each document whose JSON it writes, in the same transaction, after its corrections: it splits the document into blocks, digests each, and sends them to `hoard_search_put_passages()`, which deletes the passages whose digest went, inserts the new ones and moves `block` and `heading` on the ones that stayed, which changes no key, so the move adds no index entry whenever the row's heap page has room for its new version. In the probe about half of such moves were heap-only, and a store of a page of 12 to 25 blocks that changed two and moved the rest took 2.2 ms (Appendix G). A store of a secret writes that secret's passages alone, so a body's readers see nothing move for it, and the index follows every store, within milestone 5's 1 to 5 seconds of an edit (D-261222-408). Edits a room has not stored are not searchable. Find in the open document reads the live document.
- **Properties, covers and true values** rewrite the page's cards through `writeCards()`, which calls `hoard_search_put_cards()`, in the write's own transaction. A cover's write, move between audiences and removal write its description's passage in the same transaction as the cover, so an alias's old cover never stays searchable. The hide's rewrite of labels and its alias write are covered in section 5.4.
- **Audiences, reveals, hides, departures, the trash and restore** retag by trigger in their own transaction (section 2), so an entry is never readable a moment longer than its source.
- **Notes, log entries and pins.** A note's store writes its passages as a page's does, since a note is a live document (milestone 6). A log entry is a row, not a live document, so each add, edit and delete of an entry calls `hoard_search_put_passages()` for its one passage in that write's transaction (milestone 7), and a pin's write does the same (milestone 7b).
- **New pages, Duplicate, a stub from the `@` menu** write their cards and passages in the transaction that makes them. **Delete now**, the purge and every delete of a source remove its entries through the foreign keys. A note whose page is deleted, hidden from its author or trashed keeps its passages, read under its own policy alone, and its row says "On a page you cannot open now", with no page ID, title or type, the same in each case (milestone 6).
- **Changes the schema makes.** A source the schema emptied (section 2) is rebuilt right after the commit by the server, within a few seconds, and meanwhile matches nothing the change removed. A queued source never changes `ready`.
- **The background build.** At start, each campaign whose `search_builds` version is below `SEARCH_INDEX_VERSION`, or which has none, is rebuilt in the background, on the campaign's executor, 50 sources a transaction, as the server's own work: it reads each source under the policies as a member who reads it, a DM for the DMs' parts and a page with no owner, the owner or author for their own, then writes with no account in scope, as `hoard_purge_campaign()` runs. So an archived campaign, a Viewer's own page and a page queued after a hide are all rebuilt. `search_sources` tracks what is built a source, notes included, never a page. The campaign's version is recorded once every source a current member reads is built at it. A source no current member reads, such as an only-me page or note of a member who left, is marked waiting, changes nobody's answer, and is built when its owner returns. `ready` is false while the campaign's version is behind, so it speaks only of what a current member could read (D-261222-439). A restore of a backup takes the index with its rows, and its version rebuilds what is older.

### 5.11 Preview as

The search and unlinked routes read under the preview header as every content route does, so **Preview as** Bree searches exactly what Bree's device would, without her only-me pages and notes, and the jump box shows no create row, no actions but **Back to DM view**, and opens pages inside the preview. Recent pages are the DM's device's, read as Bree.

### 5.12 Same answers

[Appendix K](#appendix-k-same-answers) lists, flow by flow, what answers the same whatever rows the asker cannot read. Every group, count, cap, cursor, snippet and order comes from the viewer's own entries and the pages they read, and a page row's display reads its title, Status and cover through `project.ts` as every list does. The routes count against the everyday limit and `search:queries`, whatever they find.

## 6. Locks and races

1. **Order.** The index's writes come last in each transaction that writes them, after milestone 4's and 5's locks and rows: a store's passages after its page's row, a properties write's cards after its fields, so no new lock order forms. Triggers that retag take no lock beyond the rows they update, each held by the transaction that changed the audience.
2. **Groups.** `hoard_search_group()` takes the campaign's advisory lock shared, inserts with `on conflict do nothing` and reads back, so two transactions needing one set make one group. The purge takes the same lock alone, so it waits for every transaction that is tagging an entry, and a tagging waits for the purge's short delete.
3. **Link and the room.** A **Link** runs on the executor as an edit, so it orders with every other edit of the page, never interleaving with a store, and a place another DM changed between the list's read and the link answers `changed`.
4. **The background build** takes a turn as the server's own work, one transaction of 50 sources at a time, so a writer's store or an audience change waits at most one such transaction. A queued source's rebuild takes the same turn.
5. **A search** runs in one read-only transaction at repeatable read, so its statements share one snapshot and its groups never disagree about a write that committed between them.

## 7. Limits

| Bound | Value | When reached |
| --- | --- | --- |
| A query | 200 code points, 10 words | words past the tenth are left out, and the box says "Only the first 10 words are searched." |
| Searches | `search:queries`, 300 a minute per session, in memory as `page:writes` is | `429 rate_limited` |
| Jump box | 5 Pages rows, 3 Sections, 4 Mentioned in pages with at most 2 of M1, 3 Text pages | **Show all results** |
| Full results | 50 rows a request per group, 3 passages a page | **Show more**, "5 more in this page" |
| Candidates | 400 pages of cards, 2,000 passages a group, 20,000 of the viewer's entries read before the filters | `capped`, "Showing the best of the first 2,000 matches" |
| Pages a query names | 20, chosen for the whole query | the rest match by their words alone |
| Searches at once | 2 in flight an account, and a server-wide bound with a short queue | "Search is busy", and the box tries again itself |
| A search's statement | about 1 s, set with `set local` | an error, never a shorter answer |
| A passage | 1,000 code points, a folded word 64 | a longer block is cut into pieces, a longer word cut |
| Mentioned without a link | 500 places | "and 40 more places" |
| Link | 100 places a request, a page's 500 handles | `400 bad_request`, milestone 3's `invalid_body` for that page |
| Recent pages | 20 IDs a campaign and account on a device, 8 shown | the oldest goes |
| The build | 50 pages a transaction | its next turn |

**Searches at once.** Each account has at most 2 searches in flight, beside a server-wide bound sized in milestone 5's memory table so 8 people typing at once never meet it, with a short queue that keeps only a session's newest. The bound covers the queue's memory, the ranking and the snippets. Each group answers alone, so a slow Text read never takes the names with it, and a canceled request cancels its query and frees its place. On "Search is busy" the box keeps its last answer and tries again itself (D-261222-425).

The index's bytes are outside the page budgets and bounded by the text they hold: [Appendix G](#appendix-g-measured-numbers) measured the index's tables, their GIN and B-tree indexes included, at 5.4 times the text they hold, and a page's counted bytes are its stored JSON and link rows, which run larger than its text, so a campaign at the DMs' 256 MiB holds at most about 1.4 GiB of index, and the free-disk stop of milestone 3 guards the disk (D-261222-409).

## 8. Screens

[Appendix C](#appendix-c-screen-states-and-words) gives every state and its words. The jump box, the full results, the find bar, the shortcut sheet and **Mentioned without a link** use the theme's surfaces, B's look and C's layout, 44 px targets and 16 px fields on phones, and RaccoonVTT's accessibility rules: 4.5:1 text contrast, the highlight and the current match each passing 3:1 against the page and drawn with an underline as well as a color, focus rings, reduced motion respected (no slide when the box opens). The browser tests check every state at 320, 360, 390 and 768 px and 1,280 px, as ux-pass.md rule 11 asks.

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
| Schema | Applies twice to a fresh database and once to milestone 7b's, the format stays 1, the tables' grants and policies and no others, no index leading with `campaign_id`, `fastupdate` off, the app's role with `select` alone on the columns it reads back and nothing on `search_groups`, `search_sources` or `search_labels`, every definer's `execute` revoked from public and granted to the app's role only where Appendix F grants it, every definer trigger checking `tg_relid`, the closed lists of parts in the check and the policy equal to the catalog's list, and the catalog test passing | integration |
| Writes | Each definer as every writer of every kind of source, and refused as one without the right, as a preview and for a word that is not folded (`42501`, `22023`). The app's role refused every insert, update and delete on every index table. A mention's target found from the source's link rows and never from the app | integration |
| Folding | `fold()` and its words over Appendix A of m3-pages.md's names, apostrophes, possessives, hyphens, joined keys, CJK and a word past 64 characters, and a property test that the fold of a fold is itself and that index and query agree | unit, property |
| Grading | Each grade of section 5.1 at its floor and one below: a typo at 4, 5, 6 and 7 letters and against a name's start, inside a word at 2 and 3, a passage word's start at 2 and 3 letters, a stem both ways and each irregular pair, the word as typed before its other forms, a stopword optional in names, required in a query of stopwords alone and asking nothing of text, a leading article, punctuation alone, quotes, a type word with a colon against an exact title and a chip, and each tie-break of Pages, Sections, Mentioned in and Text | unit |
| Tags are exact | Random campaigns, roles, audiences, secrets, true values, notes, log entries, pins, chosen readers, departures, trash and restore, with random writes: for every viewer and every preview, the entries their tags reach equal the entries the sources' policies return, less what search leaves out on purpose, each such exclusion named (a page or map in the trash takes its entries out, a note in its own trash goes, and a note on a page in the trash stays for its author alone), over owned pages with DMs' parts in every audience, demoted owners, trashed and deleted parents, and a page moving into Only me and out of it. A purge after churn leaves no group that no entry names and deletes none in use | property, integration |
| The search never leaks | Random campaigns and queries over a small vocabulary with canary words in hidden pages, secrets, true names, true values, only-me pages and notes and another campaign: every row, snippet, highlight, count, cap and `exact` of every answer equals the model's for that viewer, and no canary appears | property, integration |
| Twins | The search and unlinked routes join the twin catalog: two databases apart only in rows a viewer cannot read answer each golden query and each canary query with the same status, body and headers but `Date`, and the same spend against every limit | property, integration |
| Isolation | For each viewer and each statement of a search, the definers' statements run as the owner with the viewer's scope and the read back as the app's role, `EXPLAIN (ANALYZE, BUFFERS)` on twins apart by 10,000 hidden passages holding the query's words, for rare and common words, before and after `analyze`, after heavy churn and at the storage bound: the only path to the index is a bitmap scan of the GIN index, every node reads the same rows and buffers in both, no row is removed by a filter or a recheck, no bitmap is lossy, and the read back under the policies drops no row. A query of the index tables by their words under the policies fails a source test | integration |
| Golden queries | [Appendix H](#appendix-h-the-golden-queries)'s fixture campaign and its queries, as a DM, a Player, a chosen Player and a Viewer: each query's first rows and groups equal the expected, and a change that moves one fails the suite. A new query joins it for every ranking bug found | integration |
| Keeping current | A store of the body and of a secret writing only their passages, a store moving blocks writing no entry for an unchanged block, a properties write, an alias, Other names, a true value and a cover description rewriting only the card whose words changed, a write path that skips `writeCards()` refused at commit, a cover's passage moving and going with the cover with a hide canary, Duplicate and stubs indexed, each audience path retagging (share, hide, reveal, chosen readers, a removal, a demotion, a leave, trash and restore). Each change the schema makes refusing nothing and queuing its source: a member's removal and demotion, Delete now, the purge and an account's deletion, each with a true value, a secret, a log entry, a pin, a note and a cover on the page | integration |
| The build | A campaign with no version built in the background with `ready` false meanwhile, a DM's store during the build, an archived campaign, a Viewer's own page and a page queued after a hide built, an only-me page and a note of a departed member waiting without holding `ready` back and built at their return, a queued source rebuilt within its bound, and a restore rebuilding an older version | integration |
| Routes | Every payload bound and one past it, a refused word refusing the whole query, text in no URL, `search:queries` at 300, 2 searches in flight an account and the server's bound with its queue, a canceled request freeing its place, the timeout an error, preview through and its writes refused, and the recent list's unreadable and missing IDs answering alike. A load test in the 1,024 MiB container with 8 people typing, ranking and snippets included | integration |
| Labels | A mention's label found by a viewer who cannot open its target and never by one who can, the same for a deleted, trashed and hidden target, never in M4 or `exact`, stripped by a hide in its own transaction and written again by the rebuild, and rewritten before a widening's retag. Canaries: a DM's page, a Player's shared page, a note on a page the DM cannot read, and an Only me page shared later | integration |
| Mentioned without a link (8b) | The places of every name the viewer reads and none of a name they do not, possessives, words inside links skipped, short names skipped, **Link** on a body, a secret, a note, a log entry under its `rev` and a loaded room relayed and stored at once, `changed` after another edit and a stale `rev`, `read_only` for a reader, a preview and the trash, **Link all** across pages each in its own task leaving out every real-name place for every asker, one such place refused unconfirmed and linked confirmed, the source's own audience read for its readers, **Undo** of its own operation, and `over` after a hide's relabel in a loaded room restoring no name | integration |
| The jump box | `⌘K`, Ctrl+K, `/` outside fields and not inside them, a Mac's Ctrl+K in a field staying the field's, the header's button, recent pages, and pins, favorites and the running session on a new device, the create row's rule and never the default, arrows across groups, Enter on the default row, an Enter that waits for its own query's answer and is canceled by closing or new text, `⌘⇧Enter`, Escape and Back returning focus, the field's autocorrect, capitals and spellcheck off, a slow answer replaced by a later one, Did you mean only with no sure row, the named retry, and the combobox's roles | unit, browser |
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

1. `feat(search): keep an index of every page under its audiences`, with section 1's tables, the write definers, the tags, groups and triggers, the policies, `fold()`, `writeCards()`, `writePassages()` in `storePage()`, every write path's cards, the freshness check and the queue, the background build and `ready`, and the Schema, Writes, Folding, Tags are exact, Keeping current and The build rows.
2. `feat(search): rank and group search results per viewer`, with the route, the search definers and the read back under the policies, the query, the grades, the three groups and their tiers, candidates and caps, snippets, the twins, isolation and leak tests, the golden fixture and its first queries, and the Grading, The search never leaks, Twins, Isolation, Golden queries, Routes and Logs rows.
3. `feat(search): jump to any page from a box that ⌘K opens`, with the box, recent pages, actions, the create row, the header's button, the shortcut registry and sheet, and The jump box and Shortcut sheet rows.
4. `feat(search): list every result with filters`, with the full results, filters, **Show more**, and its golden queries.
5. `feat(editor): find in the open document without moving the cursor`, with the find bar, find targets for pages, and the Find row.
6. `feat(search): search notes, the Journal, log entries and pins`, with milestones 6, 7 and 7b's parts in the index and their tags, their golden queries, and Flows end to end and Narrow screens.

**Milestone 8b:**

7. `feat(pages): list where a page is named without a link`, with the panel, its route and its rows.
8. `feat(live): link a page's plain mentions from its panel`, with **Link**, **Link all** and **Undo** on the executor, and the Mentioned without a link row.

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: the fold's apostrophe, possessive and hyphen rules (5.1), the 64-character word and 10-word query (5.1), the 3-letter floor for a passage word's start (5.1), the box's 5, 3, 4 and 3 rows, its 2 M1 sources and the 80 ms wait (5.5), the irregular pairs (5.1), the retry of 2 to 4 words (5.2), the 160-code-point snippet (5.3), 1,000 code points a passage (1), the 400 and 2,000 candidates, the 20,000 entries read and the 20 pages a query names (5.2), 2 searches in flight an account (7), 300 searches a minute (7), 20 recent IDs with 8 shown (5.5), 50 pages a build transaction (5.10), 500 places and 100 a link request (5.9), and 10 seconds of **Undo** (5.9).

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions, on 2026-12-22. Each names what it rejected and why.

- **D-261222-401. Every key of the index starts with its entry's audience, so a search reads only its viewer's entries.** One GIN index on tagged lexemes per table, the tags set by triggers from the audiences the policies read. Rejected: one shared index filtered by the policies after its lookup, whose work grows with hidden text that holds the words (Appendix G measured a fetched row and 0.3 µs for each hidden passage holding the words, so a Player who repeats a search often enough could time whether hidden text holds a name). Also rejected: a table or partition per audience, since chosen readers make audiences without end, and `pg_trgm`'s index, which keeps every audience's trigrams together. Why: the requirements ask that search reveal no word, count or timing, and the assurance case's Search item asks that "results, snippets, counts and ranking come only from text the viewer can read". The design's channel is then the shared tree's depth, which follows the whole server's text and no word.
- **D-261222-402. A mention is indexed as its target, and a query word that names a page the viewer reads matches mentions of that page. Its stored label counts only for a viewer who cannot open the target (D-261222-440).** Rejected: indexing each mention's stored label in the passage's own keys, which a hide rewrites across up to 5,000 pages (D-261206-43) and which names the page differently for a DM and a Player. Why: each viewer then finds a mention by the name they read, the real name for a DM and the alias for a Player, and "Mentioned in" is a lookup of one key.
- **D-261222-403. Results come in four groups, Pages, Sections, Mentioned in and Text, each ranked by ordered rules.** Rejected: RaccoonVTT's one flat list, since the requirements ask for the page first, then the places it is mentioned, and a weighted score, whose ties are hard to explain or test. Why: the requirements' Ironworkers example, and ordered tie-breaks are how Meilisearch and Algolia make ranking predictable (Appendix A).
- **D-261222-404. Nothing ranks by use, and a page this device opened lately is one nearness signal among rows of the same tier.** Rejected: raising recent pages above better matches, as Notion and VS Code do, and leaving them out of typed results, which mvp.md's "with recent pages first" asks for. Why: RaccoonVTT's D-261106-175 keeps a better match first, and mvp.md asks for recent pages first, so they break ties within a tier. The same first row on every device was never true with nearness, and is not promised.
- **D-261222-405. Typos and matches inside a word are for names alone: one typo from 5 letters typed, two from 7, also against a name's start, and inside a word from 3.** Rejected: typos in passages, which turn common words into noise, Algolia's floor of 4 letters, and 8 letters for two typos, which missed "zyntara" for Zyn'tharra. Why: fantasy names are where people misspell, typo rows now show only when nothing sure matched, and RaccoonVTT counts the letters typed the same way.
- **D-261222-406. Words are stemmed in English by Postgres's own dictionary, with a table of irregular pairs, and a query word asks for its start, its stem and its stem as a whole word. Stopwords ask nothing of passages and are optional in names unless the query has nothing else.** Rejected: no stems, which misses "parties" for "party", stems in passages alone, which missed "dragon" for "dragons", and requiring stopwords in names, which lost Ironworkers for "the ironworkers", or dropping them there, which loses "The Silver Hand" (LegendKeeper found the same). Why: the first release is D&D 2024 in English, a wrong stem in another language only adds a match, and fantasy plurals such as elves are the ones no stemmer joins.
- **D-261222-407. A passage is one top-level block, a long block cut into pieces of 1,000 code points.** Rejected: one row a document, which reads whole documents per search and jumps only to a page, and fixed-size chunks, whose boundaries shift so one typed letter rewrites every chunk after it. Why: a store then rewrites only the blocks it changed, and a result knows its block.
- **D-261222-408. The index follows stores, not edits.** Rejected: indexing each accepted edit, which costs a rewrite every 100 ms and would let a body's readers time a hidden secret's indexing. Why: milestone 5's Appendix I hook, and a store of a secret already touches only that secret.
- **D-261222-409. The index's bytes are not counted against page budgets.** Rejected: counting them, which would answer `page_space` for sharing a page, since a share retags. Why: they are bounded at about 5.4 times the text they hold (Appendix G), and the free-disk stop guards the disk.
- **D-261222-410. Named readers share one tag a set: a group, which holds a page's owner and a note's author too. A group no entry names is deleted, and a search reads its viewer's tags 64 at a time.** Rejected: a tag for each reader, which multiplies a chosen item's index by its readers, up to 49, one tag for every chosen item, which makes one Player's search work through another's secrets, and keeping every group for the campaign's life, which grew every member's query with each change of chosen readers. Why: a chosen item's keys are stored twice at most, under `d` and its group, in the probe the tags added 11 percent of keys, and a viewer's query names only the groups that still hold an entry, in batches whose size has a bound.
- **D-261222-411. Find in the open document runs on the device over the text the view was sent, painted with the CSS Custom Highlight API.** Rejected: ProseMirror decorations, which serve only the editor, marks in the DOM, which the editor would read as edits, and a find package, which would be a new dependency for one editor. Why: one component serves pages, notes, the Journal and sessions, and the cursor moves only at **Go to**, as the requirements ask.
- **D-261222-412. `⌘K` and Ctrl+K open the jump box, `/` outside text fields too, `⌘⇧Enter` in the box the full results, `⌘F` find, `⌘G` the next match, and `?` the sheet. A Mac's Ctrl+K inside a field stays the field's.** Rejected: `⌘P` or `⌘O` as Notion and Obsidian use, leaving `⌘F` to the browser, and `⌘⇧F` for the full results, which Firefox on a Mac may keep for full screen (unverified) and which a page would take from every view. Why: mvp.md fixes `⌘K`, RaccoonVTT keeps the same key with the same exception, a key held inside the box takes nothing from the browser, and the browser's find cannot see a collapsed part or a live document's current text, while a second `⌘F` still reaches it.
- **D-261222-413. Search text never stands in an address.** The full results and a row's words keep it in navigation state with the account's ID, ignored for another account and cleared at sign-out. Rejected: `?q=` in the address, and a state any account's Back could show. Why: a reverse proxy logs addresses, the assurance case keeps search text out of logs, and on a shared laptop Back would show the next account what a DM searched.
- **D-261222-414. Search runs on the server alone, with no index of names on the device.** Rejected: a device index as RaccoonVTT's room search has. Why: names change with every reveal and hide, the server's answer is always the viewer's current one, and Appendix G's times at a large campaign's size, 2 to 5 ms for names and 4 to 57 ms for text, fit the box's 100 ms.
- **D-261222-415. Link and Link all are edits the server makes in each source document on its executor, stored at once, with Undo for 10 seconds that names its operation and ends at a rewrite. Link all leaves out every place that uses a real name, and linking one asks first.** Rejected: opening each source page in the client, an Undo by handles alone, which could restore a name a hide had taken away, and linking real names in bulk, which tells every reader who saw the typed name who the alias is. Why: milestone 5's executor already orders server edits with every writer's, a list of 40 places cannot open 40 editors, and the one rule needs no reading of who saw the source.
- **D-261222-416. Milestone 8 is two stacks, 8a of six commits and 8b of two.** Rejected: one stack of eight, which puts editing other pages' documents in the same review as the index. Why: build-plan.md allows the split for milestone 5, and 8b edits live documents, which needs milestone 5's reviewers.
- **D-261222-417. Only the card whose own words changed goes stale. The app's change is refused at commit until the card is written again, and a change the schema makes empties the card and queues its rebuild.** Rejected: trusting each write path to call `writeCards()`, and marking every card of the page, which refused removals, demotions, Delete now, the purge and an account's deletion, none of which can write cards, and told a Player through its error that a hidden page named theirs. Why: a forgotten path would leave an old name, a real name before an alias, searchable, and this way it fails its own tests instead, while the schema's own changes never fail.
- **D-261222-418. The search definers run with sequential, index and index-only scans off, and no index of the index's tables leads with the campaign.** Rejected: trusting the planner, whose choice follows statistics of every audience's rows, and turning sequential scans off alone, which still let it walk a B-tree with the match as a filter. Why: GIN has only bitmap scans, so only the GIN path is left, it keeps the work to the viewer's own entries, and the plan test holds it.
- **D-261222-419. Each group's candidates are read in a fixed order up to a cap, after a fixed bound of the viewer's own entries and the filters, and the answer says when it was capped.** Rejected: the first matches in table order, which follow hidden writes, and a time limit, which would let load shape an answer. Why: the cap then counts the viewer's entries alone, and a filtered or quoted search still finds what passes it.
- **D-261222-420. Recent pages are this device's last 20 page IDs for the campaign and account, shown while the viewer still reads them.** Rejected: a server table of visits, a write on every open. Why: RaccoonVTT keeps recents the same way, and IDs alone hold nothing a hide must take back.
- **D-261222-421. A search quality seat joins the design review and every search commit's review.** Why: the requirements ask for one, scoped to ranking and usability, beside the security seat.
- **D-261222-422. The jump box also runs commands matched by the same fold.** Rejected: a box for pages alone. Why: mvp.md puts **New page** and **Start session** in it, and RaccoonVTT's search runs actions.
- **D-261222-423. Mentioned without a link matches a name as whole words in order, a possessive included, outside links, and skips one-word names under 3 letters and stopwords.** Rejected: prefixes, which list "Miranda" for Mira. Why: the list is for linking, and every place on it should be the page's name.
- **D-261222-424. A new index version rebuilds in the background as the server's own work, and search says so meanwhile.** Rejected: rebuilding before the server starts, as milestone 5's counting step does, and rebuilding each page as one of its writers, which no archived campaign, Viewer's page or departed owner's page has. Why: a large server's rebuild takes minutes, and search is the one feature that can wait.
- **D-261222-425. Searches have their own limit, 300 a minute per session, in memory, at most 2 in flight an account, and a server-wide bound with a short queue.** Rejected: the rate limit alone, which bounds no one moment's memory. Why: typing sends about 12 a second at most, the limit bounds what one session costs the database, and the bound keeps searches within milestone 5's heap however many people type.
- **D-261222-426. Filters are chips and type words with a colon, and no operator language. An exact title wins over a type word before a colon, never over a chip.** Rejected: Obsidian's operators, and a colon that always filters, which lost "Places: A Gazetteer". Why: a new DM should not need syntax, and quotes cover the one operator people expect.
- **D-261222-427. A page's importance is how many pages the viewer reads link to it, through the index's link keys.** Rejected: counting `page_links` under the policies, whose work follows hidden links. Why: the index already holds each link under its audience.
- **D-261222-428. The Status filter and Status words use the viewer's own value.** Why: a death the DM keeps secret must not mark or filter a page for players (mvp.md section 3).
- **D-261222-429. Pins join the index as passages of their own with the linked page's key, tagged by milestone 7b's rule P.** A pin with no label is indexed by its target's key alone, so it is found by the name each viewer reads. Why: build-plan.md's row and mvp.md section 10's "Pins show in search".
- **D-261222-430. A snippet's mention of a page the viewer cannot read shows its stored label from the stored JSON.** Rejected: the label row's words, which a hide strips before the rebuild writes them again. Why: it is the text the page shows that viewer.
- **D-261222-431. The full text index replaces the stack table's `pg_trgm`.** Why: D-261222-401, and exploration.md's stack row changes in this milestone's docs commit.
- **D-261222-432. Type words are part of a page's card.** Rejected: treating every type word as a filter, which would lose "The Session Room". Why: "session 12" then finds the session by its type and number, and a title with the word still ranks first.
- **D-261222-433. Search is the last tab of each phone bar, milestone 6's for Players and Viewers and milestone 7's on a running session for a DM.** Rejected: leaving a phone to the header's button alone. Why: mvp.md section 13 says "On a phone, **Search** in the bottom bar opens it", milestone 6's bar was designed without it, and the last place keeps every other tab where milestones 6 and 7 put it.
- **D-261222-434. A search reads the index through definers that name only the viewer's tags, and reads the rows they return back by ID under the policies.** Rejected: querying the index under the policies, which cannot use its GIN index since `@@` is not leakproof, so a search read every entry (Appendix G). Also rejected: marking `ts_match_vq` leakproof, which only a superuser may do, which milestone 2 lets the owner not be, and which would change it for every database on the cluster, and a policy that reads the search's words from a setting, which every other read of the table would then carry. Why: the definers' keys start with the viewer's own tags, so they read only what the policies would let the viewer read, a page a caller names counts only when the viewer reaches its card, and the read back puts every row through the policies again.
- **D-261222-435. The GIN index is on an expression of each entry's tags and lexemes, and no row stores its tagged keys.** Rejected: a stored tsvector column of tagged keys, which made the passages' table and its indexes 51 percent larger, 277 MB against 184 MB, and its searches up to 1.9 times slower, since ordering the candidates read the larger column (Appendix G). Why: the index holds the same keys either way, a whole-word check reads the lexemes array, and a retag changes one column.
- **D-261222-436. The app's role only reads the index, and two definers write it, each testing the source's own right first.** Rejected: insert, update and delete under the page's W, which party editors, note writers and DMs on a Player's Character page do not hold, so removed text stayed searchable or their write failed, and which let the app write any lexeme or target it liked. Why: each kind of source has its own write right in milestones 4 to 7b, the definer tests that one, and a write path cannot put words in the index that its source does not hold.
- **D-261222-437. Each passage has one foreign key for its own source, each cascading, and a closed list of parts.** Rejected: one `part_id` with no foreign key, which left orphans when the database deleted a row and let a new kind of part fail open in the policy. Why: a deleted source then takes its passages with it in the same statement, and a new part fails the check and the catalog test until its rule is written.
- **D-261222-438. A public value whose part has a true value has a card of its own, which counts for nobody who reads the true value.** Rejected: keeping it on the page's card, where a DM who reads the real name still found the page by the alias's public Status. Why: D-261222-428's rule then holds inside the definers, before any cap counts.
- **D-261222-439. What is built is tracked a source, and the version is recorded once every source a current member reads is built.** Rejected: waiting for every page, which left `ready` false until a departed member came back and told the party that member left only-me pages. Why: `ready` then speaks only of what a current member could read.
- **D-261222-440. A mention's label is kept in a table of its own, read only by viewers who cannot open its target, and a hide deletes its rows.** Rejected: leaving labels out, which made the words a Player sees on a page unsearchable when its target was hidden from them, and label keys in the passage's own lexemes, which a hide must strip by rewriting every passage that links the target, inside a hide milestone 4c measured at 2.7 to 3.2 seconds of its five-second gate. Why: the viewer finds the text the page shows them, and a strip deletes small rows and leaves the passages alone.
- **D-261222-441. The pages a query's words name are chosen for the whole query: the 20 whose cards hold the most of its words, then each word's in turn in the order of Pages. A passage's page lends it its names, type and fields, and a mention lends its target's names alone.** Rejected: 20 pages a word, which filled one word's places with 60 sessions and lost Session 12, and letting a type word or a field value name the targets of mentions, which made "dead" match every mention of a dead character. Why: `bram session 12` then finds Session 12's log entry, and a mention is found by a name its reader reads.
- **D-261222-442. A result goes to its match by the passage's place and the words that matched, and marks them without opening find. Find announces an excerpt with each move.** Rejected: riding on find in the open document, which cannot hold a mention's words or tell two equal blocks apart, and announcing "3 of 12" alone, which tells a screen reader user nothing of where they are. Why: a result then lands on its words after live edits, and a highlight that changes nothing in the DOM is announced in words.
- **D-261222-443. A session's log is found on the server across the whole log the viewer reads.** Rejected: find over the entries the view has loaded, which silently missed older ones. Why: a log has no bound a device can load, and the server matches by the same fold under the log's own policy.
- **D-261222-444. Headings that match every word, their page's name counting, are a group of their own, Sections, between Pages and Mentioned in.** Rejected: headings among Text, where mentions of a guessed page ranked above them. Why: the requirements ask to "quickly jump to sections", and a heading is where a DM wants to land.
- **D-261222-445. Mentioned in shows for a P1 row, or for P2 to P4 from 3 letters with a word that is not small, and the box holds at most 2 sources by a field.** Rejected: showing it for every tier and a 1-letter guess, and P1 to P3 alone, which left "vell mira" with its mentions in Text. Why: mentions follow a page the query surely names, in any word order, and fields never crowd out the text that names it.
- **D-261222-446. Within a tier, more words matched whole in the deciding name come first, then nearness, importance, A to Z with numbers in order, then the page ID.** Rejected: fewer typos, since typos have their own group, and the shorter name before A to Z, which put Session 10 and Session 12 after Session 19. Why: Session 2 stands before Session 20, Iron Key before Ironworkers for "iron", and numbered pages read in order.
- **D-261222-447. Typo rows show under Did you mean alone, only when nothing sure matched, and a query that matches nothing is tried again with one word corrected or dropped, named.** Rejected: typo rows after P5, which put "Lizard King" above every Wizard by Class, and an empty answer for one unmatched word. Why: an exact field or type match always beats a typo, and "sir aldric" still finds Ser Aldríc, saying which word it left out.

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
| [Meilisearch](https://www.meilisearch.com/docs/learn/relevancy/ranking_rules), [Algolia](https://www.algolia.com/doc/guides/managing-results/relevance-overview/in-depth/ranking-criteria/), [Typesense](https://typesense.org/docs/latest/api/search.html) | Ranking as ordered rules, each breaking only the ties before it: Meilisearch's words, typo, proximity, attribute rank, sort, word position and exactness, Algolia's typo, geo, words, filters, proximity, attribute, exact and custom ("a criterion is only used if there is a tie"). Typo floors: Meilisearch 1 typo from 5 letters and 2 from 9, Algolia 4 and 8, Typesense 4 and 7 | Ordered rules (D-261222-403), typo floors of 5 and 7 letters typed (D-261222-405) |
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
  open?: string;                     // the page open beside the box, for nearness, a UUID
  recent?: string[];                 // at most 20 page IDs, read only when q is empty
  cursor?: { group: "pages" | "sections" | "mentions" | "text"; after: number };  // full only, a row count
};
type PageRow = { id: string; title: string; type: PageType; status: string | null; cover: ListCover | null;
                 name: string | null; tier: "P1" | "P2" | "P3" | "P4" | "P5" | "P6" | null;   // null in Did you mean
                 field: { label: string; value: string; marks: Range[] } | null; titleMarks: Range[] };
type Place = { part: "body" | "secret" | "cover" | "note" | "log" | "pin"; partId: string | null; rev: number | null;
               block: number; piece: number; heading: string | null; snippet: string; marks: Range[];
               words: string[]; handles: string[];   // the matched words as written there, and the mentions that matched
               field: string | null; linked: boolean };
type SourceRow = { page: Omit<PageRow, "tier" | "titleMarks" | "name">; tier: "M1" | "M2" | "M3" | "M4" | "M5"; places: Place[]; more: number };
type TextRow = { page: Omit<PageRow, "tier" | "titleMarks" | "name">; places: Place[]; more: number };
type SectionRow = { page: Omit<PageRow, "tier" | "titleMarks" | "name">; chain: string[]; place: Place };  // the headings above it, outermost first
type SearchAnswer = {
  ready: boolean;
  exact: boolean;                    // a name the viewer reads has the text's key, which hides the create row
  pages: PageRow[]; didYouMean: PageRow[];
  retried: { q: string; dropped: string | null } | null;          // the query answered instead, when nothing matched
  sections: SectionRow[];
  mentions: { of: string; title: string; rows: SourceRow[] }[];   // one entry in the box, up to 3 in full
  text: TextRow[];
  more: { pages: number; sections: number; mentions: number; text: number };  // rows past this answer, each capped as counted
  capped: { pages: boolean; sections: boolean; text: boolean };
  words: number;                     // the words searched, at most 10
};
type Range = [start: number, length: number];  // UTF-16 units of the row's own text
```

`recent` answers its readable pages as `pages`, in the request's order, with no tier, and nothing for an ID that is unreadable, missing, in the trash or of another campaign. A bad body answers `400 bad_request` and an archived campaign reads as any other.

**`POST /api/campaigns/:id/sessions/:pageId/log/find`** takes `{ q: string; after: number | null }`, `q` 1 to 200 code points, and answers `{ matches: { entry: string; start: number; length: number }[]; next: number | null }`, 200 matches a page in the log's order, `start` and `length` in UTF-16 units of the entry's text as the viewer reads it. A session the viewer cannot read answers `404 not_found`.

**`GET /api/campaigns/:id/pages/:pageId/unlinked`** (8b) answers `{ names: string[]; rows: { page: PageRowBase; places: (Place & { start: number; length: number; words: string; canLink: boolean })[] }[]; more: number }`, the page read first under R as every page route is, so an unreadable page answers `404 not_found`. `start` and `length` place the words in the passage's `text`.

**`POST /api/campaigns/:id/pages/:pageId/unlinked/link`** (8b) takes `{ places: { source: string; part: "body" | "secret" | "note" | "log"; partId: string | null; rev: number | null; block: number; piece: number; start: number; length: number; words: string; confirmed: boolean }[] }`, 1 to 100 places, `words` 1 to 200 code points, `rev` an entry's and null for every other part, `confirmed` true for a place that uses a real name and asked first, and answers `{ operation: string; results: ({ linked: true; handle: string } | { linked: false; why: "changed" | "read_only" | "gone" | "real_name" | "page_too_big" | "invalid_body" | "busy" })[] }`, in the request's order, `real_name` for such a place sent unconfirmed or with others. **`POST .../unlinked/unlink`** takes `{ operation: string; links: { source: string; part: string; partId: string | null; handle: string; words: string }[] }`, 1 to 100, and answers `{ results: ({ unlinked: true } | { unlinked: false; why: "changed" | "over" | "read_only" | "gone" | "busy" })[] }`. A source the asker cannot read answers `gone` for each of its places, the same as one deleted.

## Appendix C. Screen states and words

| Where | State | Words |
| --- | --- | --- |
| Header | The button | A magnifier with "Search" and the key, "⌘K" on a Mac and "Ctrl+K" elsewhere, beside the breadcrumb, an icon of 44 px below 640 px. Tooltip "Search (⌘K)" |
| Jump box | The field | Placeholder "Search pages, text and actions", for a Viewer "Search pages and text" |
| | Empty | **Recent**, then **New page** and from milestone 7 **Start session**. With no recent pages, "Pages you open show here." |
| | Waiting over 300 ms | The last answer stays, and a thin bar moves under the field |
| | Typed | **Pages**, **Sections**, **Mentioned in Ironworkers**, **Text**, **Actions**, then **Show all results for “iron”** with the key `⌘⇧Enter` |
| | Retried | "Results for “ironworkers strike”" or "Results without 'sir'" above the rows |
| | No match | "No results for “iron”." then **Did you mean** rows, then **Create Person "Iron"** for a writer |
| | Catching up | "Search is catching up after an update. Some results may be missing." |
| | Offline | "Search needs a connection." with **Recent** still listed |
| | Words past ten | "Only the first 10 words are searched." |
| | Rate limited | "Too many searches at once. Try again in a moment." |
| | Read out | "12 results" when typing pauses, and each row as its title, type, Status and heading |
| Full results | The page | Title "Search", the field, chips for each type with its mark and **Status**, then the groups |
| | Capped | "Showing the best of the first 2,000 matches. Add a word to narrow it." |
| | A page's places | "5 more in this page" |
| | Empty field | "Type a name or a few words." |
| Find bar | Open | The field with "Find in this page" (or "in this note", "in this entry"), "3 of 12", **Previous**, **Next**, **Go to**, **Close** |
| | None | "No matches" |
| | A match in a hidden part | The part opens, as a tab or a fold, before it scrolls |
| | Read out | "3 of 12" as it changes, politely |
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
| `rate_limited` | 429 | Milestone 1's, with `limit: "search:queries"` past 300 searches a minute in one session |
| `previewing` | 400 | Milestone 4's, for the link and unlink routes under the preview header |
| `not_found` | 404 | Milestone 3's, for the unlinked routes on a page the asker cannot read |
| `search_card_stale` | 500 | A transaction left a card stale at commit, SQLSTATE `23514`: a bug in a write path, logged by its constraint's name and never retried |
| none | 500 | A write definer refused the asker's right, SQLSTATE `42501`, or a word, `22023`: a bug in a write path, logged by its SQLSTATE and never retried |

A place's own refusals travel in its result, `why` in Appendix B: `changed`, `read_only`, `gone`, milestone 3's `page_too_big` and `invalid_body`, and milestone 5's `busy`.

## Appendix E. Log lines

| Line | Fields | When |
| --- | --- | --- |
| `search index built` | campaign ID, version, pages, passages, cards, ms | The background build finishes a campaign |
| `search build waiting` | campaign ID, sources waiting | A build left sources no current member reads, at most once a campaign a start |
| `mentions linked` | campaign ID, target page ID, source page IDs, count | A **Link** or **Link all** stored |
| `mentions unlinked` | campaign ID, target page ID, count | An **Undo** stored |

Never in any line: the search's text, a snippet, a name, a place's words, a passage, a lexeme or a tag, which names an account by its number.

## Appendix F. The schema's security SQL

Every function sets `search_path = pg_catalog, public, pg_temp`, names its tables with their schema and has `execute` revoked from PUBLIC, as milestone 2's catalog test requires. The grants: `select, insert, delete` on both index tables, `execute` on the four search definers and none on `hoard_search_query()`, `update (facts, lexemes, value_id, stale)` on `search_cards` and `update (block, heading)` on `search_passages`, nothing on `search_groups`, and `select` and `insert` on `search_builds` with `update (version, built_at)`. `search_passages` takes `fillfactor = 80` and keys a passage by its digest, not its place, so a store's move of `block` and `heading`, which no index holds, is a heap-only update that adds no entry to the GIN index whenever its heap page has room, about half of the moves measured in Appendix G:

```sql
-- The viewer's tags (section 5.4), from the functions the content policies read.
create or replace function hoard_search_tags() returns text[] language sql stable security definer
  set search_path = pg_catalog, public, pg_temp as $$
  select case public.hoard_viewer_role()
           when 'dm' then array[k.n || '.d', k.n || '.p']
           when 'player' then array[k.n || '.p'] || array(select k.n || '.g' || g.no from public.search_groups g
                                                           where g.campaign_id = public.hoard_campaign_id()
                                                             and g.readers @> array[public.hoard_viewer_id()] order by g.no)
           when 'viewer' then array[k.n || '.p']
           else '{}'::text[] end
         || case when public.hoard_preview() = '' and public.hoard_role(public.hoard_campaign_id()) is not null
                 then array[k.n || '.o' || (select u.search_no from public.users u where u.id = public.hoard_account_id())]
                 else '{}'::text[] end
    from (select c.search_no as n from public.campaigns c where c.id = public.hoard_campaign_id()) k $$;

-- One group a set of named readers, made the first time a set needs one.
create or replace function hoard_search_group(c uuid, readers uuid[]) returns bigint language plpgsql volatile security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare
  sorted uuid[] := array(select distinct x from unnest(readers) x order by x);
  found bigint;
begin
  insert into public.search_groups (campaign_id, readers) values (c, sorted) on conflict do nothing;
  select g.no into found from public.search_groups g where g.campaign_id = c and g.readers = sorted;
  return found;
end $$;

-- An entry's tags: its page's readers narrowed by its item's, with an item's author (section 5.4). Nothing in the trash.
-- A null set means the whole party.
create or replace function hoard_search_entry_tags(c uuid, page uuid, item_audience text, item_readers uuid[],
                                                   item_author uuid default null, item_trashed boolean default false)
  returns text[] language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  p record;
  n bigint := (select x.search_no from public.campaigns x where x.id = c);
  page_set uuid[];
  item_set uuid[];
  shared uuid[];
begin
  select pg.audience, pg.readers, pg.owner_id, pg.trashed_at into p from public.pages pg where pg.campaign_id = c and pg.id = page;
  if not found or p.trashed_at is not null or item_trashed then return '{}'; end if;
  if p.audience = 'author' then return array[n || '.o' || (select u.search_no from public.users u where u.id = p.owner_id)]; end if;
  if item_audience = 'author' then return array[n || '.o' || (select u.search_no from public.users u where u.id = item_author)]; end if;
  page_set := case p.audience when 'party' then null
                              when 'chosen' then array_remove(p.readers || p.owner_id, null)
                              else array_remove(array[p.owner_id], null) end;            -- 'dms': its owner, if any
  item_set := case coalesce(item_audience, 'party') when 'party' then null
                                                    when 'chosen' then item_readers
                                                    else '{}'::uuid[] end;                  -- 'dms'
  shared := case when page_set is null then item_set
                 when item_set is null then page_set
                 else array(select x from unnest(page_set) x where x = any(item_set)) end;
  if shared is null then return array[n || '.p']; end if;
  if item_author is not null then shared := array_append(array_remove(shared, item_author), item_author); end if;
  if cardinality(shared) = 0 then return array[n || '.d']; end if;
  return array[n || '.d', n || '.g' || public.hoard_search_group(c, shared)];
end $$;

-- The index's keys, an expression of each row's tags and lexemes (D-261222-435). It comes before the tables' indexes.
create or replace function hoard_search_terms(tags text[], lexemes text[]) returns tsvector language sql immutable
  set search_path = pg_catalog, public, pg_temp as $$
  select array_to_tsvector(array(select distinct t || '/' || l from unnest(tags) t, unnest(lexemes) l)) $$;

-- Tags come from the sources alone, whatever the app wrote.
create or replace function hoard_search_passage_set() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
declare s record;
begin
  if new.part = 'secret' then
    select x.audience, x.readers into s from public.page_secrets x where x.page_id = new.page_id and x.id = new.part_id;
    if not found then raise exception 'search entry without its secret' using errcode = '23503'; end if;
    new.tags := public.hoard_search_entry_tags(new.campaign_id, new.page_id, s.audience, s.readers);
  elsif new.part = 'true_cover' then
    select x.audience, x.readers into s from public.page_true_values x where x.page_id = new.page_id and x.part = 'title';
    new.tags := case when found then public.hoard_search_entry_tags(new.campaign_id, new.page_id, s.audience, s.readers) else '{}' end;
  else
    new.tags := public.hoard_search_entry_tags(new.campaign_id, new.page_id, null, null);
  end if;
  return new;
end $$;
create trigger search_passages_set before insert or update of lexemes, tags, part, part_id, page_id on search_passages
  for each row execute function hoard_search_passage_set();
-- Milestone 6's notes, 7's log entries and 7b's pins add branches that pass their row's audience, readers, author and
-- trash, a log entry with no author since the DMs write it.
-- hoard_search_card_set() is the same for cards: the page's tags for `page`, the true value's for any other part,
-- and empty tags while `stale`.

-- An audience change retags every entry it decides, in its own transaction.
create or replace function hoard_search_retag() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if tg_table_name = 'pages' then
    update public.search_passages set tags = '{}' where page_id = new.id;
    update public.search_cards set tags = '{}' where page_id = new.id;
  elsif tg_table_name = 'page_secrets' then
    update public.search_passages set tags = '{}' where page_id = new.page_id and part = 'secret' and part_id = new.id;
  else
    update public.search_cards set tags = '{}' where page_id = new.page_id and part = new.part;
    if new.part = 'title' then
      update public.search_passages set tags = '{}' where page_id = new.page_id and part = 'true_cover';
    end if;
  end if;
  return null;
end $$;
create trigger pages_search_retag after update of audience, readers, owner_id, trashed_at on pages for each row
  when ((old.audience, old.readers, old.owner_id, old.trashed_at) is distinct from (new.audience, new.readers, new.owner_id, new.trashed_at))
  execute function hoard_search_retag();
create trigger secrets_search_retag after update of audience, readers on page_secrets for each row
  when ((old.audience, old.readers) is distinct from (new.audience, new.readers)) execute function hoard_search_retag();
create trigger true_values_search_retag after update of audience, readers on page_true_values for each row
  when ((old.audience, old.readers) is distinct from (new.audience, new.readers)) execute function hoard_search_retag();

-- The viewer's keys for some words: each word under each of the viewer's tags as each kind's key, a prefix when asked,
-- `s` as its English stem, the words ANDed. Words arrive folded (section 5.1), and the check keeps tsquery syntax out.
create or replace function hoard_search_query(words text[], kinds text[], prefix boolean) returns tsquery
  language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select string_agg('(' || (select string_agg(quote_literal(t || '/' || k || case when k = 's'
                                                then coalesce((ts_lexize('english_stem', w))[1], w) else w end)
                                              || case when prefix and k <> 's' then ':*' else '' end, ' | ')
                            from unnest(public.hoard_search_tags()) t, unnest(kinds) k) || ')', ' & ')::tsquery
    from unnest(words) w where w ~ '^[[:alnum:]]{1,64}$' $$;

-- The one path to passages by their words (D-261222-434). `@@` is not leakproof, so under the policies Postgres keeps
-- it out of the GIN index. This reads the index as the owner, with keys under the viewer's tags alone, and returns IDs
-- in section 5.2's fixed order, which the route reads back under the policies.
create or replace function hoard_search_passage_ids(words text[], cap int) returns setof bigint
  language sql stable security definer set search_path = pg_catalog, public, pg_temp set enable_seqscan = off as $$
  with q as materialized (select public.hoard_search_query(words, array['w', 's'], true) as any_form,
                                 array(select 'w' || w from unnest(words) w) as whole)
  select s.id from public.search_passages s, q where public.hoard_search_terms(s.tags, s.lexemes) @@ q.any_form
   order by (s.lexemes @> q.whole) desc, s.page_id, s.part, s.part_id, s.block, s.piece limit least(cap, 2000) $$;
-- hoard_search_card_ids() is the same over cards' `k` keys of the joined words and `n`, `y` and `f` keys of each,
-- limit 400. hoard_search_typo_ids() reads cards by the padded trigrams of a word under the viewer's tags.
-- hoard_search_link_ids() reads `l` keys of the targets whose page card the viewer's tags reach, so a caller never
-- learns what links to a page they cannot read, and hoard_search_link_counts() counts them for importance.

-- Read: the viewer's tags, and the source under its own policy.
alter table search_passages enable row level security;
create policy search_passages_read on search_passages for select using (
  campaign_id = (select hoard_campaign_id()) and tags && (select hoard_search_tags())
  and exists (select 1 from pages p where p.campaign_id = search_passages.campaign_id and p.id = search_passages.page_id)
  and (part <> 'secret' or exists (select 1 from page_secrets s where s.page_id = search_passages.page_id and s.id = search_passages.part_id))
  and (part <> 'true_cover' or exists (select 1 from page_true_values v where v.page_id = search_passages.page_id and v.part = 'title')));
-- search_cards_read is the same, its true value read by `value_id`. Insert, update and delete on both take links_make's,
-- links_change's and links_delete's W on the page, and search_builds is read by members and written by a DM of the campaign.

-- A card whose source changed matches nothing until writeCards() runs, and a commit that leaves one so is refused.
create or replace function hoard_search_card_fresh() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  if exists (select 1 from public.search_cards c where c.page_id = new.page_id and c.part = new.part and c.stale) then
    raise exception 'search card left stale' using errcode = '23514', constraint = 'search_card_stale';
  end if;
  return null;
end $$;
create constraint trigger search_cards_fresh after insert or update of stale on search_cards deferrable initially deferred
  for each row when (new.stale) execute function hoard_search_card_fresh();
-- hoard_search_card_stale() sets `stale` and empties `tags` on the page's cards, fired after an update of pages' title,
-- title_keys or type, a change of a page_fields row whose value holds no `link`, any change of page_true_values, a
-- change of a pages field's page_links row's target, and a change of a cover's or true cover's description.
```

## Appendix G. Measured numbers

Measured on 2026-12-22 against Postgres 17.11 in the development container (4 MB `work_mem`, 128 MB shared buffers), on a laptop that ran other work at the same time, its one-minute load between 8 and 25. Each time is the median of 30 runs after one warm run, with the 95th percentile where it matters, so the times carry that noise. The scripts stay outside the repository.

**The campaign.** 5,000 pages at the cap: 2,475 the party's, 1,350 the DMs', 675 chosen Players' (225 each for Bree, for Corin and for both) and 500 only-me pages of two Players, with 1,575 secrets (1,050 the DMs', 315 chosen, 210 the party's) and 123 real names. A second campaign of 1,000 pages shares the tables. 107,566 passages hold 34.4 MB of text, as much as milestone 3's stress campaign (34.5 MB), each of 20 to 100 words (headings 2 to 5) drawn by a Zipf-like rank from 6,138 words, 3 percent of them page names, with 0 to 2 links, and 1 percent of pages 300 to 400 blocks long. 6,123 cards, 3 reader groups, and section 5.4's tags. Every search ran as the app's role in a read-only repeatable read transaction, as the design's two statements: a definer's IDs, then the rows read back by ID under the policies.

**Under the policies, the GIN index is not used.** A Player's search for "uncle" (147 matches) written as one query under the policies read the whole table, by a sequential scan even with sequential scans off, the match a filter on every row, and was canceled at 30 s. An earlier run for "decisive", ordered by page, walked the unique index the same way and ran past 2 minutes. `@@` (`ts_match_vq`) is not leakproof, `uuid`, `int8` and `text` equality are, so the read back by ID uses its index (D-261222-434).

**Search times, ms**, with stored keys (the expression index chosen in D-261222-435 is faster, below):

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

## Appendix H. The golden queries

**The fixture**, `server/search/golden.fixture.ts`, seeded through `ownerPool()` and indexed through `writeCards()` and `writePassages()`: the campaign Saltmere with the DM Dana, the Players Bree and Corin and the Viewer Vic, and a second campaign, Ironhold, whose DM is Dana too. Every name is the project's own. Pages are the party's unless named otherwise, and `@` marks a mention.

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
| Miranda Oakes, Will Greaves, Don Alvaro, Alice Fenn | Person | none |
| Ser Aldríc of Vel | Person | none |
| Elsbeth Moor | Person | Class: Wizard 5 |
| Zyn'tharra, Lizard King | Creature | none |
| Gruk the Half-Orc | Person | none |
| Session 1 to Session 60 | Session | Number 1 to 60. "Session 1: Arrival", "Session 10: The Long Road Home", "Session 12: The Docks Riot", the rest "Session 2" and on |
| Session 12: The Docks Riot | Session | "The parties met at the docks riot." Log entries "@Bram Coalhand joined the strike.", the party's, and "Lanterns hide the smugglers signal.", only the DMs' |
| The Session Room | Place | none |
| Black Dragon Cult | Faction | Only the DMs. "The black dragon wakes beneath the hill." |
| Tales of the Black Dragon | Lore | "A black dragon was seen over the hills." and "Some say @Black Dragon Cult began it." |
| Bree's Letter | Handout | Shared with Bree alone |
| Break the Strike | Quest | Quest giver: Bram Coalhand. "@Ironworkers walk out at dawn." |
| Bree's Suspicions | Lore | Bree's own, only me: "The Ironworkers lie." |
| Corin's Map Notes | Lore | Corin's own, only me: "Tunnels under the docks." |
| Bree's Journal: Night One | Journal | Bree's, the party reads: "We saw lanterns over the water." |
| Watch House | Place | Bree's note "The guards sleep at noon.", written while the party read the page, which then became the DMs' |
| Harbor Map | Map | Pins: "Smugglers' cove" the party reads, one on The Harbormaster, "Hidden cache" only the DMs read, and Bree's own "My stash" |
| Road North | Place | "An ambush waits at the ford.", "An elf guards the gate.", "The thief fled north.", "A goblin camp burns.", "A half orc guards the bridge." |
| Places: A Gazetteer | Lore | none |
| Old Harbor Notes | Lore | "Lanterns were cheaper then.", in the trash |
| Anvil Street, Coal Pier, Foundry Row, Slag Heap, Union Bell, Smelter's Yard, Old Forge, Guild Ledger | Place | "@Ironworkers keep a post here." and "Ask @The Harbormaster.", with "Near @Ironworkers' Hall." on Anvil Street, "Rooms at @Mira's Rest." on Coal Pier, and "@Iron Key opens the vault." and "@Bram Hollis forges blades." on Old Forge |
| Customs House | Place | "Ask @The Harbormaster." |
| Filler 0 to Filler 29 | Lore | "A rumor spreads." 70 times each, 2,100 passages |
| Gossip | Lore | A heading "The Rumor Mill" |
| The Ironworkers, in Ironhold | Faction | "Lanterns of the other town." |

**The queries.** Each row is a viewer, a query and its expected rows, group by group, in order, as the rules of section 5 gave them when the lane ran each query against this fixture through Appendix F's definers as the app's role. "M3 sources" are the rest of that group's M3 rows, in the order of section 5.2. The suite fails when any listed row moves, appears or goes. "Nothing" means every group is empty.

| # | Viewer | Query | Expected |
| --- | --- | --- | --- |
| 1 | Dana | `ironworkers` | Pages: Ironworkers (P1), Ironworkers' Hall (P2). Mentioned in Ironworkers: Bram Coalhand (M1, Factions), Ironworkers' Hall (M3), Saltmere (M3, its plain "the ironworkers strike" beneath), then the M3 sources: Guild Ledger, Old Forge, Smelter's Yard, Union Bell, Slag Heap, Foundry Row, Coal Pier, Anvil Street, Break the Strike. Text: none |
| 2 | Dana | `the ironworkers` | The same as row 1, Ironworkers at P1 |
| 3 | Bree | `ironworkers` | Row 1's rows, then Bree's Suspicions (M4). Never Velkarr's secret |
| 4 | Dana | `iron` | Pages: Iron Key (P2), Ironworkers (P2), Ironworkers' Hall (P2). Mentioned in Iron Key: Old Forge (M3). Text: Saltmere |
| 5 | Dana | `iron work` | Pages: Ironworkers (P2, by the joined key), Ironworkers' Hall (P2). Mentioned in Ironworkers: as row 1 |
| 6 | Dana | `workers` | Pages: Ironworkers (P5), Ironworkers' Hall (P5), inside a word |
| 7 | Dana | `ironwokers`, `ironwok` | Did you mean: Ironworkers, Ironworkers' Hall |
| 8 | Dana | `ironwokers strike` | "Results for “ironworkers strike”": Text: Saltmere, Break the Strike |
| 9 | Dana | `mira` | Pages: Mira Vell · also The Harbormaster (P2), Mira's Rest (P2), Miranda Oakes (P2). Mentioned in Mira Vell: Saltmere (M3), then the M3 sources, Harbor Map's pin last |
| 10 | Bree | `mira`, also with The Harbormaster open | Pages: Mira's Rest (P2), Miranda Oakes (P2). Mentioned in Mira's Rest: Coal Pier (M3). Never The Harbormaster |
| 11 | Bree, Dana | `harbormaster` | Pages: The Harbormaster (P1), shown to Dana as Mira Vell · also The Harbormaster. Mentioned in it: Saltmere (M3), then the M3 sources |
| 12 | Dana | `vell mira` | Pages: Mira Vell · also The Harbormaster (P4). Mentioned in it: as row 11 |
| 13 | Dana | `mira's` | Pages: Mira's Rest (P2), Mira Vell · also The Harbormaster (P4), Miranda Oakes (P4). Mentioned in Mira's Rest: Coal Pier (M3) |
| 14 | Dana | `people: mira` | Pages: Mira Vell · also The Harbormaster (P2), Miranda Oakes (P2), a Person filter. Mentioned in Mira Vell: as row 11 |
| 15 | Dana | `npc mira` | Pages: Mira Vell · also The Harbormaster (P6), Miranda Oakes (P6), by the type word |
| 16 | Dana, Bree | `dead` | Dana: Pages: Mira Vell · also The Harbormaster (P6, Status: Dead). Bree: nothing |
| 17 | Bree, Dana | `alive` | Bree: Pages: The Harbormaster (P6, Status: Alive). Dana, who reads Dead: Did you mean: Alice Fenn |
| 18 | Dana, Bree | `harbor`, Status Dead | Dana: Pages: Mira Vell · also The Harbormaster (P2), with its Mentioned in. Bree: nothing |
| 19 | Dana | `aldric` | Pages: Ser Aldríc of Vel (P3) |
| 20 | Dana | `sir aldric` | "Results without 'sir'": Pages: Ser Aldríc of Vel (P3) |
| 21 | Dana | `zyntharra`, `zyn'tharra`, `Zyn’tharra` | Pages: Zyn'tharra (P1) for each |
| 22 | Dana | `zyntara` | Did you mean: Zyn'tharra |
| 23 | Dana | `gruuk` | Did you mean: Gruk the Half-Orc |
| 24 | Dana | `brem` | Nothing: 4 letters allow no typo |
| 25 | Dana | `half orc`, `half-orc` | Pages: Gruk the Half-Orc (P3). Text: Road North |
| 26 | Dana | `halforc` | Pages: Gruk the Half-Orc (P3) |
| 27 | Dana | `half orc guards` | Text: Road North |
| 28 | Dana | `session 12` | Pages: Session 12: The Docks Riot (P2). Never The Session Room |
| 29 | Dana | `session 2` | Pages: Session 2 (P1), then Session 20 to Session 29 (P2), in number order |
| 30 | Dana | `session 1` | Pages: Session 1: Arrival (P2), then Session 10: The Long Road Home, Session 11, Session 12: The Docks Riot, Session 13 and on (P2) |
| 31 | Dana | `the session room` | Pages: The Session Room (P1) |
| 32 | Dana | `bram session 12` | Text: Session 12: The Docks Riot, the entry that mentions Bram |
| 33 | Dana | `black dragon` | Pages: Black Dragon Cult (P2), Tales of the Black Dragon (P3). Mentioned in Black Dragon Cult: Tales of the Black Dragon (M3). Text: Black Dragon Cult, Tales of the Black Dragon |
| 34 | Bree | `black dragon` | Pages: Tales of the Black Dragon (P3). Text: Tales of the Black Dragon. Never the Cult |
| 35 | Dana | `dragons` | Pages: Black Dragon Cult (P5), Tales of the Black Dragon (P5). Text: the same two |
| 36 | Dana, Bree | `cult` | Dana: Pages: Black Dragon Cult (P3). Mentioned in it: Tales of the Black Dragon (M3). Bree: Text: Tales of the Black Dragon, by the label she reads there |
| 37 | Bree, Dana | `velkarr` | Bree: nothing, and no Did you mean. Dana: Text: Saltmere, the secret's passage |
| 38 | Bree, Corin, Vic | `letter` | Bree: Pages: Bree's Letter (P3). Corin and Vic: nothing |
| 39 | Bree, Dana, Dana previewing Bree | `suspicions` | Bree: Pages: Bree's Suspicions (P3). The others: nothing |
| 40 | Dana | `parties`, `party` | Text: Session 12: The Docks Riot, by the stem |
| 41 | Dana | `"docks riot"` | Pages: Session 12: The Docks Riot (P3). Text: Session 12: The Docks Riot |
| 42 | Dana | `docks`, `the docks` | Pages: Session 12: The Docks Riot (P3). Sections: Saltmere › The docks. Text: Session 12: The Docks Riot |
| 43 | Dana | `saltmere docks` | Sections: Saltmere › The docks |
| 44 | Dana | `strike` | Pages: Break the Strike (P3). Text: Saltmere, Session 12: The Docks Riot |
| 45 | Dana | `bram`, Break the Strike open | Pages: Bram Coalhand (P2), Bram Hollis (P2). Mentioned in Bram Coalhand: Break the Strike (M1, Quest giver), Session 12: The Docks Riot (M5). Text: Bram Coalhand |
| 46 | Dana | `bram`, Old Forge open | Pages: Bram Hollis (P2), Bram Coalhand (P2). Mentioned in Bram Hollis: Old Forge (M3). Text: Bram Coalhand |
| 47 | Dana | `coalhand night shift` | Text: Bram Coalhand |
| 48 | Dana, Bree | `harbormaster greets` | Text: Saltmere, "@The Harbormaster greets you" |
| 49 | Dana | `mira greets` | Text: Saltmere |
| 50 | Bree | `mira greets` | "Results without 'mira'": Text: Saltmere. Nothing by the real name |
| 51 | Dana | `ambushed`, `elves`, `thieves`, `goblins` | Text: Road North for each |
| 52 | Dana | `wizard` | Pages: Elsbeth Moor (P6, Class: Wizard 5) |
| 53 | Dana | `king lizard` | Pages: Lizard King (P4) |
| 54 | Dana | `alice` | Pages: Alice Fenn (P2) |
| 55 | Dana | `will`, `don` | Pages: Will Greaves (P2), and Don Alvaro (P2) |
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

**Mentioned without a link** golden rows (8b): Ironworkers lists Saltmere's "the ironworkers strike" for Dana and Bree, and Bree's Suspicions for Bree alone, with **Link** for Dana on Saltmere and none for Bree there. Mira Vell lists for Dana every plain "Mira Vell" in pages she reads, and The Harbormaster lists for Bree only plain "Harbormaster" and "The Harbormaster".

## Appendix I. The assurance case's requirements

| Requirement | Where it is met |
| --- | --- |
| What you can expect 1: nothing outside a viewer's audience, nor search results, counts or timestamps that point at it | Sections 2 and 5.4: tags from the policies' own functions, each source read under its own policy, and counts and caps over the viewer's entries. A search's timing: section 5.4 and Appendix G |
| What you can expect 2: only me | `o` tags, read only with no preview (section 5.4) |
| What you can expect 3: a removed or narrowed member loses access at once | Retagging triggers in the narrowing's own transaction, `hoard_forget_reader()`'s updates firing them (section 2) |
| What you can expect 6: one account cannot take the server down | `search:queries`, 2 searches in flight an account and the server's bound, caps on candidates, words and rows, the statement timeout, and 100 places a link request (section 7) |
| Projection: Search, "results, snippets, counts and ranking come only from text the viewer can read, and a true name never matches for a player who sees the alias" | Sections 5.2 to 5.4. Ranking reads only the viewer's entries, importance through their link keys (D-261222-427), and a true name sits on a card only its readers' tags reach |
| Projection: mention suggestions, the quick switcher and stub pages | The jump box's names are the viewer's cards, its create row follows `exact`, and stubs keep milestone 3's rules (section 5.5) |
| Projection: counts, groupings, labels around hidden content | `more`, caps and group headings come from what the viewer reads, and an empty group shows nothing of what it would hold (section 5.12) |
| Projection: things that point at a page | A mention's row reads only for a reader of its source and its target, since the query names only pages the viewer reads, and a pin's from milestone 7b's rule (section 5.2) |
| Projection: names in text (D-261206-35, 43, 46) | A mention is indexed as its target, its label counts only for a viewer who cannot open the target and goes with a hide, and a snippet puts back the viewer's title or the stored label (sections 5.3 and 5.4, D-261222-430, D-261222-440) |
| Projection: timestamps | A passage's time is its own row's, written when its words were, never a time that moves for a part the viewer cannot read, and Text's newest change reads each page as its lists do (section 5.2) |
| Projection: errors, limits and timing | One limit whatever is found, and work that follows only the viewer's entries (sections 5.4 and 5.12) |
| Projection: View as | Preview tags without `o` (section 5.11) |
| Projection: views built from other content | Results are built from the viewer's entries and the projection's page rows alone |
| Live co-editing | The index follows stores, and **Link** is an edit the server makes on the executor (sections 5.9 and 5.10) |
| Logs: no search in any line | Section 9, the request log's pattern alone, and the canaries |
| A03 and CWE-89: every value a parameter, search text included | The folded words travel as a JSON parameter to the definers, which check every word before reading and refuse the whole query on one that is not a folded word, quote each key as a tsquery lexeme, and run no dynamic SQL, as milestone 2's catalog test requires. The app writes no lexeme, tag or target (section 2) |
| CWE-200 and CWE-203 | Sections 5.4 and 12's Twins, Isolation and The search never leaks rows |
| CWE-400 | Section 7's bounds |

The assurance case's Search item changes from "must" to "does" in commit 2, with its timing named in What you cannot expect: "A search's time follows the entries its viewer reads. The depth of the shared index's tree follows every campaign's text, and a result's page reads as every page answer does."

## Appendix J. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Players (milestone 6) | Owned pages take section 5.4's tags with their owner in the group, notes join `search_passages` as part `note` keyed by `note_id`, tagged by NR and written through `hoard_search_put_passages()` under NW, their mentions' targets read from `note_links`, and Journal entries and party pages are pages. `hoard_search_may()` reads B, S and NW, and a widening from Only me deletes the item's label rows before its retag. Milestone 6's `note_links` gains an index on its target for Mentioned in. Pins, favorites and the viewer's own Character pages join nearness. **Search** joins the Players' and Viewers' bottom bar. Find targets for notes and Journal entries. Milestone 6's Appendix I gains search's row, and its Appendix K the index's bytes |
| Sessions (milestone 7) | Log entries join as part `log` keyed by `(page_id, entry_id)`, each add, edit and delete of an entry calling `hoard_search_put_passages()` in its transaction, their mentions' targets read from the session page's `page_links` rows with `source_entry`, and the plan and the recap are indexed as the secrets they are. The log's find is `POST .../sessions/:pageId/log/find` (section 5.7). M5 orders entries newest session first, the running and last played session join nearness, **Start session** calls `POST .../sessions/:pageId/start` for the next session, **Search** joins the DM's bar on a running session, `⌘Enter` opens a result beside, and find targets for the plan and the log. **Link** on an entry is milestone 7's entry edit under its `rev` |
| Maps (milestone 7b) | A pin joins as part `pin` of its map page keyed by `pin_id`, its label as words and its target as an `l` key, tagged from rule P's final text (section 5.4), each write of a pin calling `hoard_search_put_passages()`. `hoard_search_retag()` fires on `map_pins` and, on `pages`, also retags the pins whose target changed audience, and `had_target` decides a pin whose target is gone. A pin's row opens its map at the pin |
| Bestiary (milestone 9) | A creature's stat block text joins its page's passages. The SRD list keeps its own name, type and CR search |
| Tags (v1) | A tag joins a page's card as a lexeme kind `t`, and tag filters with AND and NOT become chips |
| Find and replace (v1) | Grows the find bar, with **Replace with a link** through section 5.9's server edit |
| Links to a heading (v1) | A heading result's block is the anchor `[[Saltmere#The docks]]` names |
| Version history (v1) | Not searched: history is per audience and stays out of the index |
| The desktop app (later) | Searches the member's own documents on the device, under the same fold and ranking from `shared/search/` |

## Appendix K. Same answers

| Flow | What is the same | How |
| --- | --- | --- |
| A search | Every row, snippet, highlight, count, cap, cursor, `exact` and `ready`, whatever rows the viewer cannot read hold or how many there are | Keys under the viewer's tags alone, sources under their own policies, candidates in a fixed order, display through `project.ts` (sections 5.2 to 5.4) |
| A search's work | The rows each statement reads, node by node | The definers' GIN path alone under the viewer's tags, sequential, index and index-only scans off, no index leading with the campaign, exact bitmaps, a read back by ID, and a timeout that is only an error (section 2, the Isolation test) |
| Recent pages | An unreadable, missing, trashed or foreign ID answers as no row | Read under R, dropped silently |
| Mentioned without a link | The places of the names the viewer reads, in passages they read | The same keys and sources, the page read under R first |
| Link and unlink | `gone` for a source the asker cannot read, as for one deleted, and `read_only` for one they read and cannot write | W and R read in the task, R first (m4-audiences.md Appendix J) |
| Limits | `search:queries` and the everyday limit spend the same whatever is found | Counted before the search runs |
