# Research notes: note tools, VTT journals and DM apps

Gathered on 2026-11-28 as a second pass after [research.md](research.md).
It covers the general note tools DMs bend to D&D, the journals inside
virtual tabletops, D&D Beyond's 2025 and 2026 campaign features, phone and
tablet DM apps, session craft and safety tools. What research.md and
[exploration.md section 5](exploration.md#5-features) already say is not
repeated unless a comparison needs it. Ideas are borrowed, never code.

Method and limits:

- Reddit was not used.
- The shared web search budget ran out partway through, so later sources
  were read by fetching known pages directly. Some pages refused the fetch
  (the Roll20 help center, some D&D Beyond support articles, the javalent
  plugin docs site).
- Markers used below:
  - **unverified**: not confirmed on a source page.
  - **snippet**: only a search result summary was seen, because the page
    itself would not load.
  - **vendor**: the source sells a competing product.

## 1. Obsidian for TTRPGs

### The plugins

| Plugin | What the DM does and sees | State in late 2026 |
| --- | --- | --- |
| Fantasy Statblocks | Writes a `statblock` code block in YAML, or names a bestiary creature. `extends` builds one creature on another (2.23.0). A note's frontmatter can define a creature, and `bestiary: false` keeps it out of the shared bestiary (3.10.0). Importers for 5etools, TetraCube, Pathbuilder, PF2eMonsterTool and generic JSON. A layout editor, PNG export, and dice parsed per layout ([changelog](https://raw.githubusercontent.com/Obsidian-TTRPG-Community/fantasy-statblocks/refs/heads/main/CHANGELOG.md)) | 375k downloads, 4.10.3 on 2026-01-21 ([listing](https://community.obsidian.md/plugins/obsidian-5e-statblocks)). The repository now sits under the Obsidian TTRPG Community organization. No changelog entry mentions a 2024 rules layout. The README warns that "bugs may delete data" ([repo](https://github.com/javalent/fantasy-statblocks)) |
| Initiative Tracker | An `encounter` code block lists creatures by name, dice roll or bestiary entry, and launches the tracker. Parties are set in settings. 5e difficulty counts party size (12.4.1). Encounter tables (5.2.0). A player view window (8.0.0) that hides AC (11.1.3) and shows a "friendly state". Combat logs written to a note (7.7.0) ([changelog](https://github.com/javalent/initiative-tracker/blob/main/CHANGELOG.md)) | 167k downloads, 13.0.21 on 2026-04-12, mobile menu fixes in 2024 ([listing](https://community.obsidian.md/plugins/initiative-tracker)) |
| Leaflet | A `leaflet` block shows an image or real-world tiles. Right-click adds a marker linked to a note or a heading. Markers can also come from notes: `markerFile`, `markerFolder`, or a `location` frontmatter field, filtered by tag through Dataview. Circle overlays with descriptions, distance measuring with a custom scale, switchable layers, and a note preview on hover | Maintenance mode: "feature requests will not be worked". Markers placed by hand are deleted 7 days after their map block is removed ([repo](https://github.com/javalent/obsidian-leaflet)) |
| Calendarium | Custom calendars and presets with a quick creator (1.0.0), moons, recurring events such as birthdays (1.1.0), and commands to step the current date forward or back and insert it (2.0.0). Replaced the older Fantasy Calendar plugin and migrates its settings ([changelog](https://github.com/javalent/calendarium/blob/main/CHANGELOG.md)) | 207k downloads, last release 2.1.0 on 2025-09-27 ([listing](https://community.obsidian.md/plugins/calendarium)). How events are read from frontmatter is unverified |
| Dice Roller | `dice: 1d20+5` rolls inline. `dice: [[Note^table-id]]` rolls on a Markdown table, and a lookup table takes ranges in its first column and can nest. It can also pick a random line, paragraph or heading section from a note, or a random note with a tag. `dice-mod` writes the result into the note for good ([repo](https://github.com/javalent/dice-roller)) | Saving results is unreliable by the docs' own account |
| TTRPG Content Generator | A side panel, or `@generatorname` typed inline, inserts names (30 starter sets), settlements, taverns, loot, drinks, groups and dungeon descriptions. DMs build their own generators from notes with lists, dice, tables and conditionals ([listing](https://community.obsidian.md/plugins/fantasy-content-generator)) | 54k downloads, updated two months ago |
| fantasy-name-gen | A command replaces the selected text with a name and leaves it selected. Running it again draws another name from the same list. Selecting "m" or "f" first biases the list ([repo](https://github.com/ringmaster/fantasty-name-gen)) | Small and single-purpose |
| Relations | Relationship properties in frontmatter (`ally`, `spouse`, `parent`). A link can carry a point-of-view label, as in `[[Arthur\|Father]]`. Symmetric types create both directions. A graph of the open note within 1 to 6 hops, a family tree layout, portraits from a property, and an embeddable `relations` block ([repo](https://github.com/obsidian-ttrpg-community/Relations)) | MIT, community organization |
| Campaign Codex (Obsidian) | Typed PCs, NPCs, quests (hook, active, completed, failed, abandoned), places, sessions, factions and items. A Session Runner in three panels: dashboard, session note, Initiative Tracker. A quick note box appends a timestamped line to the session log, and a Timeline gathers every log line across sessions, filterable by entity. A name generator in NPC creation (9 species, offline). Each file is `gm`, `player` or `both` ([listing](https://community.obsidian.md/plugins/dnd-campaign-manager)) | 0.1.6. No per-character visibility. "Optimized for desktop and tablet use" |
| Player Facing Notes | Four ways to flag player text: a `pfn` frontmatter checkbox, an eye icon in the gutter per block, right-click, or a command with a hotkey. Flagged regions sit between `::pf` and `::/pf` lines, shown as pills while editing. "Sync all player copies" writes a `_player/` mirror and prunes stale copies, tracked by `pfn-source` so copies survive renames ([repo](https://github.com/obsidian-ttrpg-community/player-facing-notes)) | Covered in research.md. New caveat: "An unclosed `::pf` flags everything to the end of the note" |

The same organization also ships Made-Up-Words (a dictionary of invented
words with hover tooltips), heraldry and settlement generators, and a
Randomness plugin ([org](https://github.com/obsidian-ttrpg-community)).

### Workflows

**Sly Flourish's vault** (article dated 2024-11-04,
[article](https://slyflourish.com/obsidian.html),
[template zip](https://slyflourish_content.s3.amazonaws.com/lazy_gm_obsidian_campaign_template.zip),
read directly):

- One folder per campaign: `Session Notes/`, `Locations/`, `attachments/`,
  one `NPCs.md` and one `Characters.md`.
- The session note is a file named `YYYY-MM-DD Campaign Session Notes.md`
  with headers Characters, Strong Start, Scenes, Secrets and Clues,
  Fantastic Locations, Notable NPCs, Monsters, Treasure, and a final
  **Session Notes** header for what happens at the table.
- `NPCs.md` has two headers, "Current NPCs" and "Previous NPCs", with one
  bullet per NPC: "a few words are all that I need".
- `Characters.md` keeps, per character: player name, sheet link, passive
  and trained skills, level, notable equipment, "stars and wishes" and
  "campfire stories".
- The location template says "Include both a marked up and blank version of
  the map", then lists inhabitants and numbered random encounters.
- His only plugin is Templater, for session templates. He syncs through
  iCloud and preps on iPhone and iPad as well as a Mac.

**Obsidian TTRPG Tutorials** (J Plunkett,
[vault structure](https://obsidianttrpgtutorials.com/Obsidian+TTRPG+Tutorials/Getting+Started/Vault+Structure)):

- `0. DM Screen` is a folder note drawn as a Kanban board of rules cards.
- `0. Scratch Notes` is "a dumping ground" for quick notes.
- `1. The Party` holds one note per player with the stats Initiative
  Tracker reads. `1. World Almanac` holds the wiki (World and Modules).
  `2. Mechanics` holds rules. `2. Session Journals` records attendance and
  what happened. `z_Assets` and `z_Templates` sit last, "Out of sight, out
  of mind".
- Session plan notes "sit on top of the rest of my vault and act as a
  navigational note", linking down to static reference notes.
- "Functionality templates" insert plugin syntax from a menu: Insert
  Monster, Insert Regional Map, Insert Timeline Event, Insert Encounter
  ([templates](https://obsidianttrpgtutorials.com/Obsidian+TTRPG+Tutorials/Templates/Templates)).
- The Second Window plugin shows an image to players on another screen, and
  the ITS Theme's `> [!infobox]` callout draws a wiki-style sidebar box with
  a portrait and stat tables
  ([ITS docs](https://publish.obsidian.md/slrvb-docs/ITS+Theme/Callouts/Callout+-+Infoboxes)).
- A paid "Foundation Vault" on Patreon adds a DM Screen, a Travel
  Calculator, a Journey Board and pre-built Dataview queries
  ([home](https://www.obsidianttrpgtutorials.com/)).

**Queries.** Dataview, DB Folder and now the core **Bases** plugin turn
notes into live lists. Bases shows notes as a table, list, cards, kanban
or map, with filters and formulas, saved as a `.base` file or embedded in
a note ([help](https://obsidian.md/help/bases)). In TTRPG vaults these build
lists such as quests by status or NPCs in a town (the exact queries in
common use are unverified).

### How players see and contribute

- **Publish** has a site-wide password only: "Individual password
  protection for published notes is currently not supported"
  ([help](https://obsidian.md/help/publish/security)). Every visitor sees
  the same site, so a per-player secret needs a site per player.
- **Sync shared vaults** take up to 20 people, each with a Sync
  subscription. There is no read-only role ("Fine-grained permissions are
  not supported yet") and no live co-editing
  ([help](https://obsidian.md/help/sync/collaborate)). A vault shared with
  players cannot hold DM secrets.
- **Relay**, a third-party plugin, shares single folders with live
  co-editing, merges offline edits later, is free for up to three users
  and lists a self-hosted option ([site](https://relay.md/)). It is the
  closest Obsidian gets to a party folder, though the site never mentions
  TTRPGs.
- **Digital Garden** publishes notes marked `dg-publish: true` to a free
  site, whole notes only
  ([listing](https://community.obsidian.md/plugins/digitalgarden)).
- One comparison rates Obsidian's player sharing "Limited" and says it
  "requires either a published vault ($16/month) or exporting files
  manually" (vendor, price unverified,
  [Saga20](https://saga20.com/blog/dnd-note-taking-apps-compared/)).

### Mobile and offline

Obsidian keeps local files on iOS and Android and works fully offline. A
phone gets the vault only through Obsidian Sync, iCloud or similar. Most
TTRPG plugins list mobile support, but Campaign Codex says its canvas map
and relationship graph are not ideal on small touch screens.

### Praise and complaints

- Praised for local files that the DM owns. Sly Flourish does not have to
  "trust a cloud-based system".
- "The learning curve is real" and it "requires ongoing maintenance"
  (vendor, [Saga20](https://saga20.com/blog/dnd-note-taking-apps-compared/)).
- **Plugin upkeep is a real risk.** Leaflet is in maintenance mode,
  Calendarium has not shipped since September 2025, and Fantasy Statblocks
  moved to a community organization with no 2024 rules layout in its
  changelog. Built-in features, as exploration.md chooses, avoid this.

## 2. General note tools

### Notion templates

| Template | What it ships |
| --- | --- |
| Sly Flourish, Lazy GM's Campaign Notebook (free, 2020) | A character database (player, trained skills, passive scores, languages). One campaign database of NPC, item, location and villain cards, shown as filtered galleries, so an untagged card vanishes from every view. A session page from the eight steps, a Session Zero page (pitch, six truths, villains, safety tools), and a **Generate Session Planning Template** button that makes the next session page ([article](https://slyflourish.com/lazy_dnd_with_notion.html)) |
| Magnet Creative Studio, DnD Campaign Planner ($9) | Sessions with a "When" formula ("In 3 days", "Today", or the date played). NPCs with a color-coded attitude, status (alive, missing, dead), voice and a Secret field, plus a tab of "only their secrets". A quest board dragged across Rumor, Active, Done and Failed. Places with a Visited box. A prep page with secrets ticked off on a phone at the table, and a full sample campaign ([page](https://magnetcreativestudio.com/notion-templates/dnd-campaign-planner/)) |
| Minva, Lorekeeper 5e and Ultimate TTRPG Planner | Linked adventures, locations, treasures, NPCs and characters. Random tables for encounters, loot and names. A session zero guide. Players invited into the character database ([product](https://minvarpg.com/products/lorekeeper-5e-notion-template)). Dice and name generator widgets are claimed (snippet, unverified) |
| Others in the gallery | NotoMantra "DnD Game Master OS" (nine databases, a rulings log, a "spoiler-safe player wiki", mechanism unverified, [gallery](https://www.notion.com/templates/dnd-dungeons-dragons-game-master-ttrpg)). The Dungeon Master Zone (5.0 from 68 ratings, "not too complicated", [gallery](https://www.notion.com/templates/the-dungeon-master-zone)) |

Sharing: Notion shares per page, and a guest sees the page and its children,
never its parents. A property cannot be hidden, so a "Secret" field on a
shared NPC is visible to players, and secrets have to live on separate
unshared pages (snippet, [help](https://www.notion.com/help/sharing-and-permissions)).
Groups use a shared "Player Wiki" root, a private DM copy that shares
chosen pages (Magnet), or a public link to avoid paying for player seats.

Sentiment, all vendor: "Most 'D&D Notion templates' are planners: empty
databases and pretty dashboards" with "no starting point"
([Nebula](https://www.nebula-dnd.com/blog/best-dnd-notion-templates)). A
Notion setup "tends to fall apart around session eight" when upkeep feels
like homework
([Saga20](https://saga20.com/blog/dnd-note-taking-apps-compared/)).
Building one takes 8 to 15 hours, and the advice is 5 to 7 fields per
database ([Minva](https://minvarpg.com/blogs/ttrpg/notion-dnd-campaign-planner)).

### OneNote

- Binder layouts copy reference books: Almanac (calendar, weather), Atlas,
  Gazetteer, Bestiary, Compendium, Glossary, with a separate session
  notebook joined by links
  ([D&D Beyond forum](https://www.dndbeyond.com/forums/dungeons-dragons-discussion/dungeon-masters-only/49432-gm-dm-notebook-organization)).
  DMs link to single paragraphs and paste PDFs in as searchable printouts.
- OneNote shares whole notebooks only. DMs keep two notebooks, or a
  password-locked DM section that drops out of search and relocks after
  idle time
  ([Windows Central](https://www.windowscentral.com/how-password-protect-onenote-section-windows-10)).
- **Class Notebook** has the audience layout a campaign wants: a read-only
  Content Library, a Collaboration Space everyone edits, and a private
  notebook per student that the teacher can write in
  ([OneNote](https://www.onenote.com/classnotebook)). No D&D use was found,
  and it likely needs an education account (unverified).
- At the table: a tablet behind the screen with a stylus mixes handwriting
  and typing (vendor,
  [Saga20](https://saga20.com/blog/dnd-note-taking-apps-compared/)).

### Milanote, Google Docs and Drive, Scrivener, Plottr

- **Milanote** ships an RPG Campaign Map board (places, roads, possible
  encounters, party movement tracked at the table) and an RPG Dungeon Map
  board built from a Five Room Dungeon
  ([templates](https://milanote.com/templates/game-design/rpg-campaign-map)).
  Shares are edit invites, a comment link, or a read-only link with an
  optional password and welcome message. Sub-boards always share with their
  parent, so secrets need a separate board
  ([help](https://help.milanote.com/en/articles/4324593-sharing-a-board)).
  The free plan caps at 100 notes (snippet).
- **Google Drive** pattern from a Curse of Strahd DM: a shared "Player
  Information" folder of sheets and handouts, and a private folder of
  handouts copied into the shared one when the party earns them
  ([blog](https://fearandloathinginravenloft.wordpress.com/2016/04/05/google-drive-for-campaign-management/)).
  One shared doc with a heading per session works for years but gets messy
  past about 30 sessions (vendor). Offline editing works per file in
  Chrome or Edge ([help](https://support.google.com/docs/answer/6388102)).
- **Scrivener** templates exist for prep and for writing adventures to
  publish, single author only
  ([DMsGuild](https://www.dmsguild.com/product/244556/Scrivener-Template-for-DD-5e), snippet).
- **Plottr** has D&D character, monster and NPC sheet templates with a
  hidden backstory field, but no campaign template was found
  ([Plottr](https://plottr.com/fantasy-character-ideas-dnd/)).

## 3. VTT journals

### Foundry VTT core (v13 and v14)

- v13 added **journal categories**, named and sortable groups inside one
  entry ([13.338](https://foundryvtt.com/releases/13.338)). v14 brought back
  the table of contents icon that shows each page's visibility
  ([14.355](https://foundryvtt.com/releases/14.355)).
- Pages are text, image, video or PDF. A heading dragged out becomes a deep
  link. Map notes appear only to players who can see the linked entry, so
  "you can pin secrets safely"
  ([guide](https://rays-foundry-vtt.netlify.app/foundry_journals_handouts)).
- Show Players still had bugs late in v14: shown pages went blank for
  players below Observer when edited mid-show
  ([14.370](https://foundryvtt.com/releases/14.370)).
- **Foundry sends every journal to every connected browser**, so anyone with
  developer tools can read hidden ones
  ([Mobile Deck](https://github.com/EdenMichal/mobile-deck)). One module
  author calls this an "honor system"
  ([Red Book](https://github.com/cocoomg11/red-book)).
- Phone support is entirely third-party: Mobile Deck, Awesome VTT Phone
  Companion ("No offline mode",
  [repo](https://github.com/Drakknar/awesome-vtt-mobile)), Swipe and
  PocketScroll.

### Foundry modules

| Module | Standout behavior |
| --- | --- |
| [Monk's Enhanced Journal](https://foundryvtt.com/packages/monks-enhanced-journal) | Twelve entry types (person, place, organization, encounter, quest, shop, loot, point of interest, checklist, slideshow and more). Browser-style tabs, bookmarks, back and forward. **Two-way relationships** between people, places, factions and quests, each link hideable from players and markable "defunct". **Per-user reveal of single list items** (10.15). Hides inline links to entries players should not know. Players can make offerings or bribes to an NPC ([changelog](https://raw.githubusercontent.com/ironmonk108/monks-enhanced-journal/main/CHANGELOG.md)). Frequent shop and loot bugs (snippet) |
| [Gremlim's Quest Log](https://github.com/Gremlim/foundryvtt-quest-log) | **Rumors** the GM marks as heard. Enough required rumors unlock the quest and notify players. Personal quests for chosen players, hidden objectives, hidden quests that never load on player clients, GM Notes and Player Notes tabs, deadlines, subquests, and an option for players to create quests |
| [Calendaria](https://github.com/Sayshal/Calendaria) | **Date fog**: "players only see dates the GM has revealed". Notes are Visible, Hidden or Secret. Recurrence written as rules such as "every full moon". A timeline, and live dates embedded in journals |
| [Simple Calendar Reborn](https://foundryvtt.com/packages/foundryvtt-simple-calendar-reborn) | Repeating notes with a per-note "who can view" |
| [Sephral's Session Chronicle](https://github.com/Sephral/sephrals-session-chronicle) | Records each session with no AI: attendance, fights, level ups, loot, handouts shown, natural 20s and 1s. A "Previously" card for everyone at the next session, and a private **"What you missed"** card for late arrivals |
| [Red Book](https://github.com/cocoomg11/red-book) | A GM-only session log with a timeline. Ctrl+Shift+N for a quick note, and a note starting with `?` becomes an **open thread** on the next-session board. "Share as recap" builds a player recap from lines the GM picks, always stripping secret blocks, GM notes and document links |
| [Sephral's Player Notes](https://foundryvtt.com/packages/sephrals-player-notes) | Private GM notes per PC (hooks, secrets, debts, promises), each with a status (Open, Next Session), priority and tags, on a party dashboard |
| [Notebook](https://github.com/Saibot393/notebook) | Per-user notes of many kinds: text, list, counter, timer, progress clock. The owner picks who can see and edit. The GM sees everything |
| [Safety and Communication](https://foundryvtt.com/packages/safety-and-communication) | X, N and O cards with a configurable anonymity setting, a hand-raise queue, Open Door and away signals, and a GM-edited safety reference drawer |
| Others | Campaign Codex (typed linked sheets, per-tab visibility), Unboxing the Mystery (pages locked behind puzzles, unlocked per user, [hub](https://www.foundryvtt-hub.com/package/unboxing-mystery/)), Monk's Common Display (a TV account that shows only chosen UI), PDF Pager (`#page=x` links into PDFs), Journal Anchor Links (heading anchors) |

No module was found that reveals one inline secret block to one player.
Core secrets follow the entry's ownership (inferred).

### Roll20

- A handout has "In Player's Journals" (per player visibility), "Can Be
  Edited By", and a GM Notes field (snippet,
  [help](https://help.roll20.net/hc/en-us/articles/360039675133-Journal)).
  A folder appears to a player only when it holds something they can see,
  which is how GMs fake per-player folders.
- **Map Pins** (general release 2026-02-26): drag a handout heading onto
  the map to make a pin, hidden by default, with separate Player Notes and
  GM Notes tabs. A setting makes the first blockquote under a heading the
  **player flavor text**, and the rest stays GM-only
  ([blog](https://blog.roll20.net/posts/map-pins-open-beta/)).
- Players still cannot create handouts, and a 2020 request was auto-closed
  for low votes
  ([forum](https://app.roll20.net/forum/post/9361111/player-made-handouts-slash-notes)).
  The workaround is one editable handout per player plus a group one.
- Every new game has a three-card anonymous Safety Deck (snippet,
  [Roll20](https://pages.roll20.net/set-up-roll20-virtual-tabletop-as-dm)).
- Phone support in March 2026 covers only the character builder and sheet
  (snippet).

### Fantasy Grounds

- Records are shared by dragging onto one player's portrait or into chat
  for everyone. A circled **P** marks public and a circled **S** marks
  shared with some players, with their names on hover. Clicking unshares
  ([wiki](https://fantasygroundsunity.atlassian.net/wiki/spaces/FGCP/pages/996640928/)).
- Player notes have an owner and a "public" box, and the GM sees them live
  either way (snippet, an older forum thread). Notes cannot be grouped or
  exported.
- Story Templates generate story entries from rollable tables
  ([wiki](https://fantasygroundsunity.atlassian.net/wiki/spaces/FGCP/pages/996640973/)).
  Campaign Builder books have chapters and pages, shared per page, not per
  block.
- Fantasy Grounds went free on 2025-11-08
  ([Wikipedia](https://en.wikipedia.org/wiki/Fantasy_Grounds)). Players can
  open notes only while the GM hosts, so groups keep notes elsewhere
  ([wiki](https://fantasygroundsunity.atlassian.net/wiki/spaces/FGCP/pages/2018541581/)).

### Alchemy, Shard, Quest Portal, Owlbear Rodeo, TaleSpire

- **Alchemy RPG**: handouts with a per-player sharing toggle, and players
  get a notice when their access changes
  ([help](https://help.alchemyrpg.com/en/articles/9821627-creating-handouts)).
  Personal notes are not shareable.
- **Shard Tabletop**: players can save a handout from chat into their
  journal and annotate it. The GM can share a book, chapter or subsection
  read-only, updating live. Search covers titles only
  ([blog](https://www.shardtabletop.com/blog/campaign-journal)).
- **Quest Portal**: private notes are "hidden from other players and GMs
  alike". Notes have mentions, folders four levels deep, live cursors and a
  200,000-character cap ([docs](https://www.questportal.com/documentation/vcEsWOPKmq/notes.md)).
  **Session Stories** are generated when the last person leaves: attendance,
  duration, a scene log and images, emailed to everyone
  ([docs](https://www.questportal.com/documentation/uyVpk2QkHv/session-stories.md)).
  Search arrived on 2026-11-19 and session scheduling with RSVPs on
  2026-11-04 ([changelog](https://www.questportal.com/changelogs)). All notes
  export as a Markdown zip.
- **Owlbear Rodeo extensions**: GM Notes makes a note private, visible
  (read only) or public (editable), and can **hide single lines** from
  players, with a 30-day trash
  ([repo](https://github.com/nachoijp/owlbear-gm-notes)). Journal! gives a
  party tab and a private tab, stored in the browser
  ([store](https://extensions.owlbear.rodeo/journal)). GM Vault keeps
  everything GM-only until an eye icon shares it
  ([store](https://extensions.owlbear.rodeo/gm-vault)). Owlbear has no
  private storage, so a technical player can read hidden handout data
  ([repo](https://github.com/kadugaviao/handouts_owlbear_extension)). Owl
  Trackers and Pretty Sordid are trackers, not notes.
- **TaleSpire** has no notes feature, and a request for a GM-only note
  block is still "Submitted"
  ([feedback](https://feedback.talespire.com/p/placable-note-block)).

## 4. D&D Beyond in 2025 and 2026

- **Campaign page**: Description, Public Notes (players read) and Private
  Notes (DM only)
  ([forum](https://www.dndbeyond.com/forums/d-d-beyond-general/d-d-beyond-feedback/123237-campaign-description-public-private)).
  On 2025-07-23 an unannounced 2048-character cap hit all three and broke
  long campaigns. Staff rolled it back the next day
  ([forum](https://www.dndbeyond.com/forums/d-d-beyond-general/bugs-support/227027-new-2048-character-campaign-page-text-field-limits)).
  DM notes do not carry over to a new campaign
  ([Arcane](https://arcane.org/2026/04/20/sharing-is-caring-content-sharing-in-dd-beyond/)).
- **Character Notes tab**: fixed sections (Allies, Enemies, Backstory,
  Other) plus notes "that come up during play" (snippet). With no custom
  categories, everything ends up in Other (snippet).
- **Game Log**: each roll goes to Everyone, Self or the DM
  ([changelog](https://www.dndbeyond.com/old-changelog/1013-keep-your-rolls-secret)).
- **Journals** (inside the Maps VTT): on 2026-05-27 the DM got **Quick
  Jot** (press J mid-game) and a Campaign Journal read back by session
  ([post](https://www.dndbeyond.com/posts/2175-never-lose-the-story-again-introducing-journals-on)).
  A shared Player Journal followed on 2026-07-27, and players could edit it
  from 2026-09-08. An entry locks while someone edits it, the Player
  Journal opens even when the DM is not in Maps, and DM entries get the map
  name as a header automatically
  ([post](https://www.dndbeyond.com/posts/2241-whats-new-in-maps-player-editing-comes-to-journals)).
  Complaints in the comments: journals live only in Maps, no per-character
  journal, no custom timestamps for notes written days later, no NPC or
  quest list, and no split between DM-only and player entries.
- **Scene Prep** (2026-08-31): DM-only scene pins on a map, each opening
  prep notes from a template made with designers. `@` tags other scenes,
  and the template gained a "Scene Links" section in November
  ([post](https://www.dndbeyond.com/posts/2236-how-to-use-scene-prep-d-d-beyonds-new-prep-tool),
  [changelog](https://www.dndbeyond.com/changelog)). Typing in the prep box
  fires map hotkeys.
- **Reveals** (2025-12-17): the DM shows art from their D&D Beyond library,
  with no own uploads yet
  ([forum](https://www.dndbeyond.com/forums/d-d-beyond-general/d-d-beyond-feedback/233884-art-handout-reveals-is-this-still-coming-today)).
- **Encounters** (beta) stays on 2014 rules with "no changes ... planned"
  ([support](https://dndbeyond-support.wizards.com/hc/en-us/articles/7747237485716-Encounters)).
  A mobile "Play Experience" for in-person play is likely in early 2027
  ([update](https://www.dndbeyond.com/posts/2223-mid-year-update-d-d-beyonds-2026-development)).

## 5. DM apps

| App | Standout | Players | Mobile and offline | Reception |
| --- | --- | --- | --- | --- |
| [Game Master 5e](https://apps.apple.com/us/app/game-master-5th-edition/id908176026) (Lion's Den) | Campaigns split into adventures with encounters, notes and loot. Notes and treasure "sent out to your players" | Characters arrive as files from Fight Club | Native, local, backup only | Last iOS release 2020, dormant. Wanted phone-to-iPad sync ([review](https://thedigitaldm.blogspot.com/2017/08/review-game-master-5-ultimate-digital.html)) |
| [Fight Club 5e](https://apps.apple.com/us/app/fight-club-5th-edition/id901057473) | Character sheet with an image notes page | Single user | Native, local | Last iOS release 2023, no 2024 rules |
| [EncounterPlus](https://docs.encounter.plus/about/faq/) | Campaigns of maps, pages and encounters. Map **markers hidden by default**, revealed when found, and a marker can point at a page rather than copy it ([guide](https://docs.encounter.plus/guides/battle-maps/drawing-and-effects/)) | A TV or browser player view shows map and handouts, never DM notes | Fully offline. "Deleting the app deletes everything" | Hard to learn, fast developer help |
| [Improved Initiative](https://quillandtankard.com/blog/best-dnd-initiative-tracker) | `[x/y]` resource trackers filled from "(x/day)" in stat blocks | A link to a player view with monsters shown as healthy or hurt | Browser, stacked phone layout | Free, no account |
| [Campaign Logger](https://www.roleplayingtips.com/campaign-logger/) | A live log of short entries. **Typed sigils** create and link pages: `@` NPCs, `^` factions, `#` places, `$` money, `!` items, `%` in-game dates, `*` plots ([cheat sheet](https://cheatography.com/johnnfour/cheat-sheets/campaign-logger-vnext/)). Filters such as `@Johnn #Edmonton -term`. A per-log prefix added to every entry | Each page has "Player Parts" and "Private Parts". Shared as an online guide, a PDF or an RSS feed, up to 25 players | Writing "works best on computers and tablets", no offline | "Like a pre-configured fancy Wiki" ([RPG.net](https://forum.rpg.net/index.php?threads/campaign-logger-beta-is-great.864187/)). The site did not resolve during this survey |
| [MythForge](https://www.mythforge.app/news/mythforge-now-available-on-the-app-store) (iOS, 2026) | **Tap-to-reveal** secrets, so the DM can open a note at the table without exposing it. Data in plain YAML | Join a shared map by code. Fogged content is stripped before it leaves the DM's device | Fully offline | New, no reviews found |
| [Campaign Codex](https://campaigncodex.app/) (iPad) | Recaps linked to NPCs and quests, NPCs with **last-seen sessions**, a Loot Vault per party member and party pool | Unclear | Offline first | $34.99 a year |
| [RPG Notebook](https://apps.apple.com/us/app/rpg-notebook-campaign-manager/id1617656328) | Entries built from 8 section types (text, tracker, checklist, image) with templates, auto-linked names, map pins | Single user | No account and no sync, "near deal-breaker" | 50k+ Android installs |
| [Saga20 mobile](https://saga20.com/blog/saga20-mobile-app/) (2026-10) | Records the session on a phone, audio saved on the device so a crash loses nothing | Covered in research.md | Notes readable offline, edits need a connection | Covered in research.md |
| Others | [DnD Campaign Notes](https://apps.apple.com/us/app/dnd-campaign-notes-rpg-dm/id6773907204) (mentions, Markdown export, a session reminder that opens the recap). [DM Scribe](https://dmscribe.com/features) (a pre-session view and expiring read-only links). [Campaign Tracker](https://campaign-tracker.com/) (a read-only player portal and plot threads marked resolved). [Multiloop](https://multiloop.app/) (character goals, secrets and flaws, five roles). Dungeon Master's Vault is a character builder with no notes ([site](https://www.dungeonmastersvault.com)) | | | |

No 2025 or 2026 app was found that reviewers praise for typed capture on a
phone at the table. The 2026 roundups push "record audio, summarize later"
instead, and both are vendor sources
([rollsummary](https://rollsummary.com/dnd-note-taking-apps),
[Loreify](https://loreify.ai/best-dnd-note-taking-apps)). Five apps named in
the brief (Fables, Session Zero, Party Planner, QuestLog, GM Forge) were not
checked because the search budget ran out.

## 6. Session craft

- **The eight steps** are unchanged in Rise of the Lazy Gamemaster
  (2026-07-06), with "Select Rewards" renamed. Review the Characters now
  covers motivations, campfire tales, stars and wishes, character secrets
  and wish lists
  ([article](https://slyflourish.com/expanding_each_of_the_eight_steps.html)).
  Prep about five scenes, roughly one per 45 minutes of play
  ([article](https://slyflourish.com/scenes_catch_all_step.html)), and
  expect to reveal about half of ten secrets in a session
  ([article](https://slyflourish.com/using_the_8_steps_at_the_table.html)).
- The free **Lazy GM's Resource Document** (CC BY) has a session zero
  checklist, d20 tables of character connections, strong starts by
  environment, an NPC generator and name lists, and the recap advice "Ask
  the players to summarize the events of the previous game session"
  ([page](https://slyflourish.com/lazy_gm_resource_document.html)).
- The **Lazy DM's Workbook** NPC tracker keeps name, archetype, notable
  stats, and notes and interactions
  ([PDF](https://slyflourish_content.s3.amazonaws.com/lazy_dm_workbook_fill-in_pages.pdf)).
- **SessionRoll's template** adds "active pressure" (what moves if the party
  does nothing), a purpose per scene, NPCs with a want, a detail the table
  sees and a hidden truth, and secrets written as truths rather than
  places. Live tags `NPC:`, `CLUE:`, `RULING:`, `PROMISE:` and
  `INTEREST:`, then a 10-minute cleanup that ends with next session's
  strong start ([blog](https://www.sessionroll.com/blog/dnd-session-notes-template)).
- **Recaps that respect secrets**: a player-safe recap leaves out DM
  intent, hidden motives, foreshadowing the table missed, DCs and HP, and
  next plans ([Recap Raven](https://recapraven.com/guides/player-safe-recaps)).
  A player who missed a session gets a written catch-up before play
  ([Recap Raven](https://recapraven.com/guides/catch-up-players-who-missed-a-session)).
  An open source "Previously on" feature keeps a GM tab and a read-aloud
  tab, keeps the DM's edits when it regenerates, and has a test that fails
  if GM sections reach players
  ([PR](https://github.com/sputhuffup-debug/dungeon-helper/pull/46)).

## 7. Safety tools

- The **TTRPG Safety Toolkit** (Kienna Shaw and Lauren Bryant-Monk) forbids
  reposting its text, so a notebook should link to it, not embed it
  ([site](https://ttrpgsafetytoolkit.com/)). Its guide adds "Ask first" and
  "Yes please" levels to lines and veils (snippet).
- **Merge to the strictest answer**: each person fills a sheet alone, the
  lists merge to the strictest answer ("This is not a vote"), and the
  result is read without names. Online, use a form that records no names,
  since a shared doc shows who typed what. Set a dated review point
  ([Ardent Workshop](https://www.ardentworkshop.com/blog/how-to-run-a-session-zero/)).
- **Deck of Player Safety** sends an anonymous link, players pick topic
  cards, and the GM sees only the merged set. Everyone must submit at least
  one card, even "Anything Goes", to keep it anonymous
  ([site](https://www.deckofplayersafety.com/)).
- **TiltTek table-safety** (MIT): green, yellow or red per theme, the table
  sees the strictest answer, summaries appear only after 3 people answer,
  anonymous signals store no author, and a person's answers are erased with
  their account ([repo](https://github.com/TiltTek/table-safety)).
- Sly Flourish: the GM drafts lines and veils, players add to them, and the
  revised list goes back out, again when a new player joins
  ([article](https://slyflourish.com/safety_tools.html)). Check in at
  sessions 3, 6 and 10 (snippet,
  [Anima](https://www.anima-roleplay.com/resources/campaign-management/campaign-planning/how-to-run-session-zero)).

## 8. Feature catalog

"How well" judges the best version seen. "In Scribe" notes when
exploration.md section 5 already plans it.

### Organization and page types

| Feature | Tools | How well |
| --- | --- | --- |
| Typed entries with their own fields | Monk's Enhanced Journal (12 types), Campaign Codex (Obsidian and Foundry), Notion templates, Fantasy Grounds | Monk's is broad but its shop and loot types are buggy. In Scribe |
| Current and past split | Sly Flourish's "Current NPCs" and "Previous NPCs", Magnet's alive, missing, dead status, Monk's "defunct" links | Simple and used weekly |
| A scratch area | Obsidian TTRPG Tutorials' `0. Scratch Notes` | Plain folder. Scribe's log as inbox covers it |
| Book view of a section | Fantasy Grounds Campaign Builder, Shard read-only book shares, Foundry v13 categories | Good for reading a whole region in order |
| Tabs, bookmarks, back and forward | Monk's Enhanced Journal | Works well on desktop |
| Plan notes above reference notes | Obsidian TTRPG Tutorials | A clear pattern: the session plan is the navigation hub |

### Linking and backlinks

| Feature | Tools | How well |
| --- | --- | --- |
| Links to a heading or paragraph | Foundry (drag a heading out), Journal Anchor Links, Obsidian `Note#Heading`, OneNote paragraph links | Common and relied on. Not explicit in Scribe's plan |
| Links to unknown pages hidden | Monk's Enhanced Journal, Player Facing Notes | Monk's shipped a leak and fixed it. In Scribe |
| Two-way relationships with labels | Monk's (per-link hide, "defunct"), Relations plugin (symmetric types, point-of-view labels) | Monk's per-link hide is the best seen. Scribe has relationship fields in v1 |
| Sigils that create typed pages | Campaign Logger | Fast at the table once learned |

### Session prep

| Feature | Tools | How well |
| --- | --- | --- |
| Eight-step session page | Sly Flourish (Obsidian, Notion), Magnet, Minva, SessionRoll, D&D Beyond Scene Prep template | Everyone converges on it. Scribe has a plan but no set template |
| A "next session" button | Sly Flourish's Notion button | One click, but carries nothing forward |
| Per-PC hooks with status | Sephral's Player Notes, Lazy DM's Workbook, Multiloop | Sephral's status and priority are the most usable |
| A DM screen page | Obsidian TTRPG Tutorials (Kanban), OneNote binders | Popular, low effort |
| Scene pins on a map | D&D Beyond Scene Prep | Map-bound, so it belongs with the VTT |

### Live capture

| Feature | Tools | How well |
| --- | --- | --- |
| One-key quick note | D&D Beyond Quick Jot (J), Red Book (Ctrl+Shift+N), Campaign Codex quick note box | Desktop-only everywhere. In Scribe for phones |
| Context stamped on the note | D&D Beyond (map name as header), Campaign Logger (per-log prefix) | Saves typing |
| Typed tags during play | Campaign Logger sigils, SessionRoll `CLUE:` and `PROMISE:` | Campaign Logger is the most complete |
| Open threads | Red Book's `?` prefix | Small, one character to learn |
| Edit lock | D&D Beyond Player Journal | Crude stand-in for co-editing |
| Audio recording | Saga20, SessionKeeper | The 2026 market trend. Scribe's AI stance (exploration question 3) rules out summaries |

### Recaps

| Feature | Tools | How well |
| --- | --- | --- |
| Automatic session record | Session Chronicle, Quest Portal Session Stories | Attendance and duration for free |
| Recap from picked log lines, secrets stripped | Red Book, Saga20 | Red Book strips by rule, not by care. Scribe drops DM-only entries |
| "What you missed" for absent players | Session Chronicle, Recap Raven | Uncommon and useful |
| Read-aloud recap separate from the DM's | open source "Previously on" PR | Two audiences, one draft |
| Player rotation | Sly Flourish, Kazkar (snippet) | Free engagement |

### Secrets and reveals

| Feature | Tools | How well |
| --- | --- | --- |
| Reveal one list item to one player | Monk's Enhanced Journal | Finer than a block |
| Hide a single line | Owlbear GM Notes | Simple, but client-side |
| Read-aloud text as the player half | Roll20 Map Pins blockquote | A convention DMs already follow in published adventures |
| Secrets folded on the DM's own screen | MythForge | Answers shoulder-surfing at an in-person table |
| Hidden until found | EncounterPlus markers, Roll20 Map Pins | Default-hidden is the right default |
| Sharing badge with names | Fantasy Grounds P and S, Foundry v14 icons | One glance tells the DM who sees a page |
| Access change notice | Alchemy, Awesome VTT's "Recently shared" | In Scribe as reveal notices |
| Locked until solved | Unboxing the Mystery | Niche |
| Leaks to the client | Foundry, Owlbear, Red Book | Confirms Scribe's server filter as a real difference |

### Player features

| Feature | Tools | How well |
| --- | --- | --- |
| Private player notes | Quest Portal (hidden from the GM), Fantasy Grounds and Notebook (GM sees all) | Tools disagree. Scribe must say which in the UI (exploration question 2) |
| Party tab plus private tab | Owlbear Journal!, D&D Beyond Player Journal | Common minimum |
| Clip a handout into my notes | Shard | Lets a player annotate what they were shown |
| Players propose quests or offerings | Gremlim's Quest Log, Monk's offerings | Gives players a voice in play |
| Loot per party member | Campaign Codex (iPad) | Answers "who has the wand" |
| Small trackers in notes | Notebook (counter, timer, progress clock) | Useful for players' own projects |

### Quests

| Feature | Tools | How well |
| --- | --- | --- |
| Status board | Magnet (Rumor, Active, Done, Failed), Campaign Codex | Drag between columns |
| Rumors that unlock quests | Gremlim's Quest Log | The most thought-through quest model seen |
| Personal and hidden objectives | Gremlim's Quest Log | Fits Scribe's per-player model directly |
| Plot threads marked resolved | Campaign Tracker | Close to open threads above |

### Calendars and time

| Feature | Tools | How well |
| --- | --- | --- |
| Date fog | Calendaria | Unique, and fits Scribe's reveal model |
| Per-event audience | Calendaria (Visible, Hidden, Secret), Simple Calendar Reborn | Expected once calendars exist |
| Rule-based recurrence | Calendaria ("every full moon"), Calendarium (birthdays) | Saves setup |
| In-world date tags in the log | Campaign Logger `%` | Builds the timeline as a side effect |
| Backdated entries | Requested of D&D Beyond | Groups write notes days later |
| Session scheduling with RSVPs | Quest Portal | Real-world calendar, not in-world |

### Maps and pins

| Feature | Tools | How well |
| --- | --- | --- |
| Pins from a page's field | Leaflet (`location` frontmatter), Obsidian Bases map view | The page places itself, no second edit |
| Pins visible only to those who can read the page | Foundry map notes | Correct default |
| Player and GM notes on one pin | Roll20 Map Pins | Clear split |
| Marked-up and blank map versions | Sly Flourish's location template | Low-tech and common |

### Stat blocks and encounter prep

| Feature | Tools | How well |
| --- | --- | --- |
| Stat blocks in notes, built on another | Fantasy Statblocks (`extends`) | Good. No 2024 layout |
| Encounter blocks in the plan | Initiative Tracker, Game Master 5e | Launches combat from prep. In RaccoonVTT's lane |
| Encounter notes and loot | Game Master 5e | Prep and reward together |

### Inline dice

| Feature | Tools | How well |
| --- | --- | --- |
| Rolls in text | Dice Roller, Fantasy Statblocks | In Scribe v1 |
| Roll on a table in a page | Dice Roller (tables, lookup ranges, nesting, random line), Fantasy Grounds Story Templates | Not in Scribe's plan |
| Roll visibility | D&D Beyond Game Log (Everyone, Self, DM) | Belongs with the VTT's dice |

### Templates and queries

| Feature | Tools | How well |
| --- | --- | --- |
| Session templates | Templater, Notion buttons, Obsidian TTRPG Tutorials | Every serious setup has one |
| Live filtered lists inside pages | Dataview, Obsidian Bases, Notion views | Flexible, but each needs a query language. Not in Scribe's plan |
| Generators from tables | TTRPG Content Generator, Lazy GM d20 tables | Good for improvising |

### Search

| Feature | Tools | How well |
| --- | --- | --- |
| Full text with highlights | Monk's Enhanced Journal, OneNote (PDF printouts too) | In Scribe |
| Tag AND and NOT filters | Campaign Logger | Fast for "every scene with Johnn in Edmonton" |
| Titles only | Shard | A common complaint |
| Locked sections drop out | OneNote | Shows the trade-off of hiding by encryption |

### Sharing and publishing

| Feature | Tools | How well |
| --- | --- | --- |
| Public site | Obsidian Publish (site password only), Digital Garden (per note) | No per-player split |
| Folder share | Relay | Closest Obsidian option, live |
| Read-only link with password and welcome note | Milanote | Friendly first visit |
| Expiring, revocable links | DM Scribe | Safer than permanent links |
| Player guide as a PDF or feed | Campaign Logger | One export per audience |
| Player portal | Campaign Tracker | Recaps, NPCs, next session |

### Import and export

| Feature | Tools | How well |
| --- | --- | --- |
| Markdown zip | Quest Portal, DnD Campaign Notes, Scribe's plan | Standard |
| Plain data files | MythForge (YAML), Obsidian | Portable |
| Exports that lose structure | Notion (filtered views), Fantasy Grounds (notes not exportable), D&D Beyond (notes stuck in one campaign) | Lessons |
| PDF with a stylesheet | Sly Flourish | Printable prep |

### Mobile and offline

| Feature | Tools | How well |
| --- | --- | --- |
| Fully offline | Obsidian, EncounterPlus, MythForge, Lion's Den apps | Strong, but sync is weak or absent |
| No sync | RPG Notebook, Game Master 5e | "Near deal-breaker" |
| Offline reading, online editing | Saga20 mobile | A sensible middle |
| Crash-safe local drafts | Saga20 (audio) | Scribe's live log needs the same |
| Phone support | Foundry (third-party only), Roll20 (sheets only), D&D Beyond Journals (not in the app) | Weak across VTTs, Scribe's opening |

### Safety tools

| Feature | Tools | How well |
| --- | --- | --- |
| Anonymous lines and veils | Deck of Player Safety, TiltTek, Ardent's method | Strictest merge plus a minimum count keeps it anonymous |
| In-session signals | Roll20 Safety Deck, Safety and Communication, Discord X-Card bots | Built into VTTs, absent from notebooks |
| Session zero page | Sly Flourish's Notion template, Saga20's generator | Easy to template |
| Review dates | Ardent, Anima | Rarely built in |

### Accessibility

Not researched in depth. No tool in scope was found to document screen
reader support, which is a gap in this survey, not proof of absence.
ScribesBlade's easy-read font and color-safe mode (research.md) remain the
best examples seen.

### VTT handoff

| Feature | Tools | How well |
| --- | --- | --- |
| Notes linked to map pins | Foundry map notes, Roll20 Map Pins, EncounterPlus markers, D&D Beyond Scene Prep | Pins live in the VTT and point at notes |
| Encounter in prep, combat in the VTT | Initiative Tracker launched from a note, Campaign Codex's Session Runner | Clean split |
| VTT events into the session record | Session Chronicle (fights, nat 20s, handouts shown) | In Scribe's Later list |
| Show to a table screen | Monk's Common Display, Obsidian Second Window, EncounterPlus TV view | VTT territory |

## 9. Top 15 ideas not yet in exploration.md section 5

1. **Live list blocks** (Obsidian Dataview and Bases, Notion views). A
   block in any page lists pages by type, field, tag or link, such as
   "people in this town the party has met" or "open quests". It is built
   from menus, not a query language, and runs through the viewer's
   projection, so a player's copy lists only what they may read. It
   replaces most hand-kept index pages.
2. **Capture sigils with context** (Campaign Logger, D&D Beyond Quick Jot).
   In the live log, `@` makes a person, `#` a place, `^` a faction, `!` an
   item and `%` an in-world date, so a stub gets the right type with no
   menu. An entry written while a page is open links that page itself.
   The log filters by tags with AND and NOT. Typing on a phone gets faster.
3. **Open threads and promises** (Red Book's `?`, SessionRoll's
   `PROMISE:` and `RULING:`). A log entry marked as a question, promise or
   ruling joins a campaign list and carries into the next plan until
   closed. DMs forget promises made in play, and rulings need to stay
   consistent.
4. **Attendance and "What you missed"** (Session Chronicle, Quest Portal,
   Recap Raven). Each session records who came. A player who missed one
   gets a private catch-up of the recaps and reveals since their last
   session. Absent players are the usual reason a party loses the thread.
5. **Character hooks and wishes** (Rise of the Lazy Gamemaster, Sephral's
   Player Notes, Lazy DM's Workbook). A PC page has player-editable goals,
   wish lists and campfire stories, and DM-only hooks with a status (Open,
   Next session, Done). The plan's Review the Characters step pulls them
   in. Players get a voice in where the story goes.
6. **A built-in eight-step plan with carry-forward** (Sly Flourish,
   SessionRoll, Magnet). A Prepare next session button makes the plan from
   the eight steps plus "active pressure", a scene list with a time hint
   (about one scene per 45 minutes), and NPC rows of want, visible detail
   and hidden truth. It carries over unrevealed secrets, unplayed scenes
   and open threads. Section 5 rolls secrets forward but has no template.
7. **Names on hand** (Sly Flourish's names list, fantasy-name-gen, TTRPG
   Content Generator, Campaign Codex). A per-campaign list of spare names
   sits one tap away in the log. Using a name makes a stub NPC and crosses
   it off. An inline command swaps selected text for a fresh name. The
   research found improvised NPCs in every weekly workflow, yet section 5
   has no names feature.
8. **Roll on a table in a page** (Dice Roller, Fantasy Grounds Story
   Templates, the Lazy GM's d20 tables). A Markdown table with a dice
   column, or a plain list, becomes rollable, and results can nest. Random
   encounters, rumors and loot stay in the notebook instead of a separate
   app. It builds on the dice already planned for v1.
9. **Session zero and a living safety page** (TiltTek, Deck of Player
   Safety, Ardent Workshop, Sly Flourish). An anonymous lines and veils
   form with line, veil, ask first and yes please. Answers merge to the
   strictest and show only once a minimum number have answered. A safety
   page notifies the table on change and asks for review at sessions 3, 6
   and 10. Link to the TTRPG Safety Toolkit, do not copy it.
10. **Anonymous X, N and O taps** (Roll20 Safety Deck, Safety and
    Communication). A player's phone shows a small control that sends a
    signal with no author stored. At an in-person table the phone is the
    only screen a player has, so this belongs in Scribe as well as in
    RaccoonVTT for online play.
11. **Table-safe DM view** (MythForge). On the DM's own phone, secret
    blocks stay folded until tapped and refold on their own. At an
    in-person table, players glance at the DM's screen, and View as does
    not solve that.
12. **Rumors, objectives and personal quests** (Gremlim's Quest Log,
    Magnet). Quests move Rumor, Active, Done or Failed. A quest's
    objectives are revealed one by one, a personal quest goes only to
    chosen players, and hearing enough rumors can unlock a quest. Section 5
    has only "a quest board".
13. **Date fog on the calendar** (Calendaria). Players see only in-world
    dates and events the DM has revealed. Log entries and notes can be
    backdated, as D&D Beyond users ask. Players then keep their own
    timeline without seeing the villain's schedule.
14. **Finer reveal units** (Monk's Enhanced Journal, Roll20 Map Pins,
    Owlbear GM Notes). Reveal one checklist item or table row to one
    player, and make a read-aloud box a block type that is the player half
    of a scene and reveals with one tap. A rumor table or a list of clues
    rarely goes all at once.
15. **"Last seen" on people and places** (Campaign Codex for iPad, Sly
    Flourish's Current and Previous NPCs). Mentions in the session log fill
    "first met" and "last seen in session 12" on each page, and NPCs not
    seen for a while sort into Previous. "When did we last talk to her?" is
    a common question at the table, for DMs and players alike.

Smaller ideas left out of the 15: links to a heading or paragraph, a
sharing badge with names on hover (Fantasy Grounds), per-link audience and
a "defunct" state on relationships (Monk's), a read-only link with a
welcome message (Milanote), expiring share links (DM Scribe), a per-player
PDF guide (Campaign Logger), clipping a handout into a player's notes
(Shard), a loot list per party member (Campaign Codex), player recap
rotation (Sly Flourish), and pins placed from a page's location field
(Leaflet).

## 10. Belongs in RaccoonVTT, not Scribe

- Map pins, fog, scene pins and DM-only map layers (Foundry, Roll20 Map
  Pins, EncounterPlus, D&D Beyond Scene Prep). Scribe stores a link to a
  RaccoonVTT pin and lets the pin open the Scribe page.
- Initiative, combat logs, encounter difficulty math, `[x/y]` resource
  trackers and a player view of monster health (Initiative Tracker,
  Improved Initiative, Game Master 5e). Scribe keeps encounter notes in the
  plan and hands the creatures off.
- The dice engine and roll visibility (D&D Beyond Game Log). Scribe's
  inline dice reuse it.
- Show to a TV or common display, slideshows on the canvas (Monk's Common
  Display, EncounterPlus TV view).
- Shops and loot with fund deduction and item transfer (Monk's Enhanced
  Journal).
- Weather, sky and scene lighting tied to the calendar (Calendaria).
- Fight stats and natural 20s for the recap (Session Chronicle). RaccoonVTT
  produces them and sends them to Scribe's log, as section 5's Later list
  plans.
- Anonymous safety signals for online play, alongside Scribe's version for
  in-person tables.

## 11. Lessons that cut across tools

- **Client-side hiding leaks everywhere it was checked**: Foundry, Owlbear
  and the Red Book module all send hidden content to the browser. Few tools
  strip it before sending: MythForge, Gremlim's Quest Log for hidden
  quests, and, from research.md, Dungeon Ledger and Saga20.
- **Whether the DM reads "only me" notes splits the field.** Quest Portal
  says no, Fantasy Grounds and Notebook say yes. Either way, the UI should
  say which.
- **Unannounced limits anger users**, as D&D Beyond's 2048-character cap
  did. Notes that cannot move to a new campaign anger them too.
- **Missing sync is a repeated complaint about phone apps** (RPG Notebook,
  Game Master 5e,
  [Game Master's Toolkit](https://apps.apple.com/us/app/game-masters-toolkit-5e/id1528248704)).
  A web app answers it, but the live log must survive a
  dropped connection, as Saga20's audio does.
- **Single-maintainer plugins stall** (Leaflet, Calendarium). This supports
  section 5's choice to build features in.

## 12. Gaps in this research

- Not checked: Fables, Session Zero, Party Planner, QuestLog and GM Forge.
- Not fetched: the javalent docs site (so Calendarium's frontmatter events
  and Fantasy Statblocks' importer list beyond the changelog are
  unverified), the Roll20 help center, Roll20's Character Vault, Alchemy's
  2025 and 2026 updates, and Plottr's full template library.
- Accessibility support in the surveyed tools was not researched.
