# Research: campaign tools, D&D Beyond and RaccoonVTT

Gathered on 2026-11-28 for [exploration.md](exploration.md), the first of three surveys. The other two are [research-managers.md](research-managers.md) and [research-notes-vtt.md](research-notes-vtt.md). Reddit could
not be read, and World Anvil's docs refused the request, so user sentiment
comes from EN World, the D&D Beyond forums, vendor forums, review sites and
competitors' blogs. A competitor's blog is marked as such where it is the
source. Anything marked unverified was not confirmed.

## ScribesBlade

ScribesBlade (one word) is a **desktop app** for Windows, macOS and Linux
by Destrola, a one-person studio. It runs offline with no account and keeps
a world as plain files in a folder the DM picks, synced through the DM's
own cloud drive. It costs $47 once, with lifetime updates, and is sold as
early access. 1.0 shipped on 6 July 2026 and 2.2 on 13 November 2026. It
supports D&D 5e, Call of Cthulhu 7e and Daggerheart.
Sources: https://www.destrola.com/scribesblade,
https://www.destrola.com/scribesblade/updates

What it has:

- **World Bible:** "Six families, nineteen element types, each with its own
  colour" (the types are not named on the page), browsed as a color wheel
  with the party at the center. Elements can have several parents, and
  types can be renamed or added.
- **Setup interview:** editable prompts (world shape, villain goals,
  starting point) that seed a new world.
- **Linking:** `@` inserts a colored chip, mentions link both ways, an
  element can be created from a mention, find and replace turns plain text
  into links, and names match regardless of apostrophes, accents and
  spacing.
- **Web map:** a relationship graph on an open canvas. A testimonial calls
  it "a game changer".
- **World map:** an image with pins, sub-maps, routes with travel times,
  faction territories and layers.
- **Campaigns:** arcs in a lane with sessions below, colored played, current
  and upcoming. A session holds a quest, ordered beats, a main encounter and
  a cliffhanger, and completing it advances the world clock.
- **Timeline:** custom calendars, eras and repeating events, zoomable from
  30,000 years to one day.
- **Journals** in three levels, a **Players** screen with "Knife Theory"
  (players hand the DM backstory hooks, and the screen is not described),
  split columns and tabs, PDFs beside notes, sidebar search (no full text
  search across the world is described), whole-world zip export, a Word
  copy of an element that can be handed out and pulled back in, a 30-day
  trash and undo (2.2), seven languages, an easy-read font, a color-safe
  mode and text size control.

What it lacks: player accounts, permissions, in-app sharing, a web or phone
version, and an initiative tracker.

Visibility: each element has a line for what the players know and a line
for what only the DM knows. A 2.1 note says hidden notes will work with
"future player exports", the only sign of planned sharing.

Reception: no independent reviews or threads were found, only the vendor's
testimonials. The developer's own reasons for building it are useful:
hosted tools "wanted a subscription and a login before I could write a
single NPC", browser tools "lost my world the day the tab crashed", and
Notion linking meant "remembering a naming convention I'd invented months
earlier". Several update notes fix data loss, for example 1.6.1:
"Reopening an element to edit could wipe its notes."

## Other tools

| Tool | Stands out for | Visibility model | Common complaints |
| --- | --- | --- | --- |
| [World Anvil](https://www.worldanvil.com/learn/workflows/gm-workflow) | Campaign manager, session reports, a GM screen for notes on the fly, sheets for 100+ systems | Secrets are separate objects, embedded or listed in a tab, reusable, revealed to subscriber groups (one group per player is the advice). "Open Secrets" lets co-authors past every group, a common leak. Privacy and secrets need a paid tier ([guide](https://loreteller.com/learn/world-anvil-secrets-guide/), [pricing](https://www.worldanvil.com/pricing)) | A cliff of a learning curve, cluttered, slow mid-session ([StormScape, a competitor](https://stormscape.app/blog/world-anvil-vs-legendkeeper-vs-kanka-vs-stormscape)), lock-in ([review](https://members.chrisrosser.net/posts/2019/05/12/world-anvil-review-2019/)) |
| [Kanka](https://docs.kanka.io/en/latest/features/mentions.html) | Many entity modules, a quick and bulk creator, create from `@NewName`, a "mentioned in" view | Roles plus per-entity permissions and per-part visibility (all, admin, admin-self, self, members). **View As** a chosen member ([guide](https://docs.kanka.io/en/latest/guides/testing-permissions.html)). A mention of a hidden entity shows "Unknown" | Clunky, rigid, weak search ([EN World](https://www.enworld.org/threads/my-experience-with-paid-d-d-tools-after-3-years-as-a-dm-player.714161/)). Self-hosting is under the Commons Clause with no support ([license](https://github.com/owlchester/kanka/blob/develop/LICENSE)) |
| [LegendKeeper](https://www.legendkeeper.com/help/) | Fast editor, live co-editing, version history, maps with fog, timelines, autolinking of page names, imports from Obsidian, World Anvil and Markdown | `/secret` blocks inside readable pages, hidden pages, tabs and pins, public read-only links. A release fixed hidden pages leaking into "Mentioned In" ([changelog](https://www.legendkeeper.com/changelog/legendkeeper-0-7-0-0-fates/)) | No free tier, phone support not shipped ([features](https://www.legendkeeper.com/features/)) |
| [Obsidian Portal](https://blog.obsidianportal.com/how-to-write-and-reveal-story-secrets/) | A session blog players can write in too | A GM-only field on every page, GM-only pages with a one-click reveal, Player Secrets for chosen players, and since 2020 player notes the GM **cannot** read. One GM objected that it cut them off from players' theories ([forum](https://forums.obsidianportal.com/discussion/5489/player-s-journal)) | Ownership churn, outages, exports that drop comments ([Paizo](https://paizo.com/threads/rzs2t4ab?Obsidian-Portal=)) |
| Notion | Relational databases, a filtered view shared in two clicks | Page sharing only | No idea of sessions, sluggish as it grows ([rollsummary](https://rollsummary.com/dnd-note-taking-apps)), clunky on phones, unreliable offline |
| Obsidian with TTRPG plugins | Fantasy Statblocks, Initiative Tracker, Dice Roller, Leaflet maps ([plugins](https://github.com/javalent/initiative-tracker)), linked and unlinked mentions | DMs keep two vaults or pay for Publish. The Player Facing Notes plugin filters blocks before upload, because hiding with CSS leaks secrets in the page source, and flattens links to DM notes to plain text "so the link target's existence doesn't leak" ([plugin](https://github.com/obsidian-ttrpg-community/player-facing-notes)) | Plugin stacks confuse newcomers |
| [Foundry VTT journals](https://foundryvtt.com/article/journal/) | Show Players pushes a page to everyone or chosen players | Per-entry ownership (None, Limited, Observer, Owner), inline Secret blocks with a reveal button | No backlinks. Phone support is unofficial (unverified as current) |
| [Dungeon Ledger](https://dungeonledger.co.uk/) | The closest analog: per-note visibility separate from edit rights, `[[` links, player notes, installable web app | The server filters, so "DM-only and secret notes never reach their browser" | Closed on 2026-11-15 and deleted every campaign, per its privacy page ([research-managers.md](research-managers.md)) |
| [Saga20](https://saga20.com/help/share-your-campaign-with-players/), [Archivist](https://www.myarchivist.ai/) | AI recaps from session audio | Saga20: sessions start private, hidden pages and passages in GM notes never reach players | Paid plans. Saga20's phone app edits only online |
| Others | Alkemion Studio (node-graph adventure design), Fantasia Archive (GPL, offline, two-way relationship fields), Campfire (novel-first), Shard Tabletop (an all-or-nothing journal), Quest Portal (notes private or campaign-wide only), Realm Works (cancelled 2019, per-snippet reveal and a reset, never per-player reveal) | | |

## What DMs use, and what weighs them down

Used week to week: a session prep page, one NPC list, one PC list, a
secrets and clues checklist that carries unrevealed items forward, and a
list of names for improvised NPCs
([Sly Flourish](https://slyflourish.com/obsidian.html),
[eight steps](https://slyflourish.com/eight_steps_2023.html)). Kanka's own
guide says to start with five to eight entries and at most three to five
tags: "Relational clutter is worse than relational sparsity"
([Kanka](https://kanka.io/learn/worldbuilding)).

Heavy: feature sprawl and tiers, forced structure and up-front custom types,
the blank page, plugin stacks, and slow loads while the table waits.

Players skip the wiki for fear of spoilers, because pages are filed the way
the DM thinks, and because there is no obvious starting page. Kanka suggests
player dashboards ("NPCs You've Met", "Active Quests")
([Kanka](https://kanka.io/learn/players)).

## Patterns worth copying

1. A player-known line and a DM-only line per entity (ScribesBlade, Kanka).
2. Inline secret blocks with a per-block reveal (Foundry, LegendKeeper).
3. Reveal to chosen players, not only everyone (World Anvil, Obsidian
   Portal).
4. Filter on the server, and render a link to a hidden page as plain text
   (Dungeon Ledger, Player Facing Notes).
5. View as a chosen member (Kanka).
6. Create a page from a mention, with display text, automatic rename and
   accent-insensitive matching (Kanka, LegendKeeper, ScribesBlade).
7. A secrets and clues checklist on the session page: revealing an item
   ticks it, and unrevealed items roll forward (Sly Flourish).
8. Players write too: session logs, places, loot (LegendKeeper's West
   Marches run, Obsidian Portal).
9. Visibility separate from edit rights (Dungeon Ledger).
10. A session lane of played, current and upcoming sessions, where
    completing a session advances the in-world date (ScribesBlade).
11. Open, portable data (ScribesBlade's plain files, LegendKeeper's
    imports).
12. Trash with restore, and undo (ScribesBlade 2.2).

## Pitfalls

- Leaks through side channels: backlinks, search, mention text, map pins,
  link previews, exports, page source, and overrides such as World Anvil's
  Open Secrets. Hiding with CSS is not hiding.
- Heavy setup before the first note.
- Too many visibility layers to reason about (Kanka has four).
- Data loss.
- Hosted services that churn or close (Obsidian Portal, and Dungeon Ledger,
  which deleted every campaign when it closed).
- A slow or desktop-only interface at the table.

## Gaps nobody fills well

1. Fast reading and quick capture on a phone at the table.
2. Player notes with a per-note choice of private, shared with the DM, or
   shared with the party.
3. Per-player reveals with a clear record of who knows what.
4. A capture inbox: jot during play, promote to a page afterward.
5. Navigation from the player's side ("what my character knows").
6. A self-hosted, open source, multi-user tool with fine-grained
   visibility. Kanka self-hosts under the Commons Clause, Fantasia Archive is
   single-user, and ScribesBlade and Obsidian have no player accounts.
   hunter-read's Grimoire (GPL-3.0, Docker) may come close and needs a
   closer look ([research-managers.md](research-managers.md)).

## D&D Beyond

### How RaccoonVTT imports today

Paths are in the raccoon-vtt repository.

- `POST /api/rooms/:id/ddb-import` (`server/http/ddbImport.ts:128`) builds
  `https://character-service.dndbeyond.com/character/v5/character/<id>`
  from the digits of the link (`shared/ddb/link.ts:14-33`), so it never
  fetches a URL a user typed.
- Public characters only: no cookie, a 403 or `success:false` reads as
  private, and the message asks the player to make the character Public.
  A paste-the-JSON fallback reads the same data in the browser.
- The strict egress proxy allows exactly that host (`docker/squid.conf`).
  No redirects, a 10 s timeout, a 5 MiB cap. Budgets per hour: 20 per
  session, 60 per IP, 300 per server, with 2 at once per server.
- No cache, nothing stored or logged but the status and byte count, and the
  operator turns it off by removing the host from the proxy's list.
- It reads names and numbers only, never descriptions
  (`shared/ddb/read.ts`): abilities, saves, skills, defenses, AC (marked
  "check it"), HP, speeds, darkvision, up to 40 rolls, and class resources
  (`shared/ddb/resources.ts`).
- It has no monster import. Monsters come from the SRD and the custom
  monster editor with its paste parser
  (`client/features/monsters/parse.ts`).

### D&D Beyond's position

- **No official public API.** Former staff, 2022: "We do not have a public
  API and it's worthwhile to review section 2.2 of the Terms of Service",
  and in 2023: "we aren't making special exceptions for side projects to
  access our internal systems"
  ([thread](https://www.dndbeyond.com/forums/d-d-beyond-general/d-d-beyond-feedback/148262-can-i-use-the-api-for-free)).
  Avrae's account linking is first-party.
- **The character-service v5 endpoint works, unofficially.** A 2020 staff
  post said "we have not, and will not be blocking anyone from using it"
  ([thread](https://www.dndbeyond.com/forums/d-d-beyond-general/d-d-beyond-feedback/d-d-beyond-feedback/71065-removed-undocumented-api-endpoints-regarding?page=6)).
  Forum posts in September and October 2026 disagree on whether it still
  works ([thread](https://www.dndbeyond.com/forums/d-d-beyond-general/general-discussion/192944-api-questions)),
  and on 2026-11-21 another project moved to v5 because the older endpoint
  now returns incomplete data
  ([PR](https://github.com/grimoire-codex/community-add-ons/pull/37)).
  Its live status today is unverified.
- **Monsters need the user's login.** ddb-proxy trades the user's
  `CobaltSession` cookie for a bearer token and queries
  `monster-service.dndbeyond.com`. Its README says it "should not be run as
  a service for others" ([ddb-proxy](https://github.com/MrPrimate/ddb-proxy)).
- **Terms** (25 June 2026,
  [terms](https://www.dndbeyond.com/en/terms-conditions)): 5.2 V bars
  "automation software, bots, mods, hacks, spiders, spyware, scripts,
  trainers, extraction tools". 5.2 VI bars "accessing areas of the D&D
  Beyond website, Services, or servers that are not publicly available".
  5.2 III says "Users may request permission" and "We aim to eventually open
  client protocols". 7.1: users own their homebrew. 7.3: content shared
  with other users is licensed "solely within D&D Beyond". One project
  cancelled its D&D Beyond reading on 2026-11-12, citing 5.2 V
  ([issue](https://github.com/askrzypczak/ttrpg-agents/issues/432)).
- **The Fan Content Policy** does not address software, and Wizards' terms
  win where they conflict
  ([policy](https://company.wizards.com/en/legal/fancontentpolicy)).
- **Existing tools:** Beyond20 (GPL-3.0) reads the page the user already has
  open, including 2024 stat blocks, with no extra requests
  ([repo](https://github.com/kakaroto/Beyond20)). DDB-Importer uses the
  cookie and a proxy ([repo](https://github.com/mrprimate/ddb-importer)).

### Openly licensed stat blocks

| Source | 2024 monsters | License |
| --- | --- | --- |
| SRD 5.2.1 ([PDF](https://media.dndbeyond.com/compendium-images/srd/5.2/SRD_CC_v5.2.1.pdf)) | About 330 | CC BY 4.0, with an exact notice and a list of changes |
| RaccoonVTT `shared/srd/monsters.json` | 330, with corrections listed in its `NOTICE.md` | CC BY 4.0. Same author and `srdId` keys, so the best source for Scribe |
| Open5e API, `document__key__in=srd-2024` | 331 | Data CC BY 4.0. Code is a modified MIT, art is CC BY-NC (not usable) |
| 5e-bits `api/2024/monsters` | 341 | Code MIT. Its README still says OGL, which is stale for the 2024 data |

The counts differ, probably in how variants are counted (unverified).
