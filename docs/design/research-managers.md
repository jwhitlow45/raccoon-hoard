# Research: campaign managers, wikis and session tools

Gathered on 2026-11-28 as a second pass for [exploration.md](exploration.md).
It goes deeper than [research.md](research.md) on World Anvil, Kanka,
LegendKeeper and Obsidian Portal, and adds about 30 more tools. It does not
repeat what research.md already says.

How this was gathered:

- Reddit could not be read. Community views come from EN World, the D&D
  Beyond forums, vendor forums, Trustpilot, review blogs and Hacker News.
- worldanvil.com refused automated requests. Its docs were read on
  wydpod.com, World Anvil's white-label domain, which serves the same pages.
  Citations give the worldanvil.com address.
- Several 2026 roundups come from vendors who rank their own product first.
  They are marked "competitor" or "vendor".
- "Unverified" marks a claim that could not be confirmed from a primary
  source.
- Ideas are borrowed, never code. Licenses are noted so that line stays
  clear.

## 1. What changed since research.md

1. **Dungeon Ledger closed and deleted its data.** Its privacy page says
   "Dungeon Ledger accounts and campaigns closed on 15 November 2026", and
   profiles, campaigns, notes and uploads were "permanently deleted" that
   day ([privacy](https://dungeonledger.co.uk/privacy)). The home page still
   says only that it is "taking a Long Rest". research.md called it paused.
   The closest web analog to Scribe is gone, and its users lost their notes.
2. **World Anvil Campaign Manager 1.5** (changelog 2026-11-16, press
   2026-11-27). The GM screen grew into a virtual tabletop, GMs can run
   sessions "without requiring players to register accounts", and live notes
   turn into a structured session report
   ([Geek Native](https://www.geeknative.com/244977/world-anvil-adds-a-virtual-tabletop-and-account-free-player-access-to-its-rpg-campaign-manager/)).
   Geek Native says it is "available immediately to free and paid users".
   The World Anvil home page banner addresses "Guild members". Which is right
   is unverified.
3. **Kanka 4.0** (2026-11-24): a redesign, a phone bottom bar, per-role
   sidebars, and a View As that now gives "a breakdown of exactly why the
   entry is hidden"
   ([blog](https://blog.kanka.io/2026/11/24/version-4-0-more-room-for-your-stories/)).
   Version 3.9 (March 2026) renamed entities to entries, posts to articles
   and attributes to properties
   ([blog](https://blog.kanka.io/2026/03/10/version-3-9-a-new-language/)).
4. **LegendKeeper 0.21** (2026-10-27) added View As, version history, an
   activity feed, chat and dice
   ([changelog](https://www.legendkeeper.com/changelog/legendkeeper-0-21-0/)).
   Map Tools Vol. 2 (2026-11-18) added fog of war
   ([post](https://www.legendkeeper.com/map-tools-vol-2/)).
5. **D&D Beyond moved into notes**: DM Journals (May 2026), Scene Prep
   (August 2026) and a shared Player Journal (September 2026), all inside its
   Maps tabletop ([section 7](#7-prep-and-table-tools)).
6. **Per-player secrets are now common in hosted tools.** Saga20 shares a
   secret block with chosen players, and TTRPG Manager has "Selected players"
   sections. research.md's gap 3 (per-player reveals) is partly filled. Gap 6
   still holds: none of those tools is open source or self-hosted
   ([section 6](#6-open-source-and-local-first)).

## 2. Status at a glance

Sources are in each tool's section.

| Tool | Kind | Status, November 2026 | Price | License, self-hosting | Phone, offline |
| --- | --- | --- | --- | --- | --- |
| World Anvil | Hosted wiki and campaign manager | Active, Campaign Manager 1.5 | Free tier, then $7 to $34 a month, lifetime plans | Proprietary | Mobile web only, no offline |
| Kanka | Hosted wiki | Active, 4.0 | Free, premium from $4.99 a month | Source available, Commons Clause | Mobile web (4.0), no offline |
| LegendKeeper | Hosted wiki | Active, 0.21 | $9 a month, only the owner pays | Proprietary, no self-hosting | Phone editing not shipped (unverified), offline edits sync later |
| Chronica | Hosted campaign manager | Active since 2018 | Free, then $3 to $20 a month per campaign | Proprietary | Not stated |
| Scabard | Hosted wiki | Active | Free, then paid tiers | Proprietary | Responsive web |
| Obsidian Portal | Hosted wiki and session blog | Active, small team | Free, $5.99 a month | Proprietary | Responsive web |
| Campaign Logger | Hosted log with tags | Active (vNext) | Free, $5 a month | Proprietary, public API | Reads on phones, needs a connection |
| Saga20 | Hosted wiki with AI recaps | Active, phone app September 2026 | Free, then $12.99 to $39.99 a month | Proprietary | iOS and Android, offline reading (vendor) |
| Archivist | Hosted AI recaps and wiki | Active | $10 to $60 a month | Proprietary | iOS and Android, record and read |
| Grimoire (ttrpg.bot) | Hosted campaign manager | Active, 1.0 in January 2026 | Free, $8 a month | Proprietary | Not stated |
| TTRPG Manager | Hosted campaign notebook | Active | Free, $20 once per campaign or $5 a month | Proprietary | Not stated |
| StormScape | Hosted tabletop with AI notes | Beta, outage in September 2026 | Free, $9.99 to $29.99 a month | Proprietary | Touch support (vendor), no offline |
| Notebook.ai | Hosted worldbuilding | Active | Free, $9 a month | MIT, Docker files in the repo | Responsive web |
| Campfire | Writing and worldbuilding | Active | Free caps, then per module or a bundle | Proprietary | Desktop offline, phone app online only |
| Fantasia Archive | Desktop worldbuilding | v1 in maintenance, v2 unreleased | Free | GPL-3.0 | Desktop only |
| Alkemion Studio | Web node-graph planner | Active, monthly releases | Free, Patreon for maps | Proprietary | Responsive web, desktop app announced |
| Infernote | Desktop campaign notes | Open beta | One-time purchase | Proprietary | Desktop, offline |
| Loreforge | Browser-only notebook | Small, 44 commits | Free | No license shown | Offline in the browser |
| hunter-read/grimoire | Self-hosted library with campaigns | Active | Free | GPL-3.0, Docker | Works on phones |
| Encounter+ | Apple tabletop and notes | Active | Free core, Premium | Proprietary | Fully offline |
| D&D Beyond Journals | Notes inside the Maps tabletop | New in 2026 | Part of D&D Beyond | Proprietary | Unverified |
| Dungeon Ledger | Hosted notebook | Closed, data deleted 2026-11-15 | | | |
| Worldspinner | World generator | Replaced by static downloads | | | |
| Epic Words | Campaign site | Dead, the domain serves a gambling page | | | |
| Realm Works | Windows campaign manager | Frozen since a 2018 beta | | | |

## 3. Dedicated campaign managers

### 3.1 World Anvil

Already in research.md: campaign manager, session reports, a GM screen,
sheets for 100+ systems, secrets as reusable objects revealed to subscriber
groups, the Open Secrets leak, privacy behind a paid tier, and a steep
learning curve.

**Campaign manager**
([docs](https://www.worldanvil.com/learn/rpg/campaign-manager))

- A campaign belongs to one world. Creating a world creates a campaign of
  the same name.
- Tabs: Home, Protagonists (PCs), Supporting Cast (NPCs), Parties, Plots,
  Sessions, Primer and Settings.
- Invites go by email (up to six at once) or by link. Before 1.5 a player
  needed an account and a character. "Expel" removes a player, and the DM
  then makes a new link.
- An NPC gets a basic or extended profile and an optional stat block, and
  creates a character article. An NPC becomes a PC when the DM enters a
  player's username.
- A party has shared quests and an "Assets & Equipment" list (name, type,
  quantity). Quest states are Accepted, Active, Completed, Abandoned and
  Failed, each with a color. 1.5.14 (2026-11-23) added Pending, quests
  "handed to one player or the whole party", and a quest giver
  ([changelog](https://www.worldanvil.com/changelog)).
- Plots: the first plot is the master plot and later ones nest under it as
  subplots. The docs warn that a parent and child loop breaks the list. The
  GM workflow suggests one master plot, one plot per arc and a whiteboard per
  arc ([workflow](https://www.worldanvil.com/learn/workflows/gm-workflow)).
- **Primer**: a DM-picked list of published articles that players see first
  on their side of the campaign. It answers research.md's point that players
  have no obvious starting page.

**GM screen and session flow**
([docs](https://www.worldanvil.com/learn/rpg/dsts))

- The DM schedules a session, presses Start, then End, then Write Report.
  Scheduling emails are optional, with a "schedule silently" choice
  (changelog, 2026-11-21).
- The toolbar shows the session's in-world date and location.
- Left rail: characters and parties. A character opens to its profile,
  sheet, quests, equipment and "GM Notes, Secrets, and Memories".
- Tabs: Library (search, create, show to players), Plots, Reports, Images
  (show to players or set as the table background), Maps (send to players),
  Supporting Cast, Events (timeline events), Media (Spotify, YouTube,
  SoundCloud), Notebook and Log.
- Right side: a Session Log whose entries are "added to the session report
  after the session ends". The dice roller has a reason field and a hidden
  roll. Rolls go to a dice log, not the report.
- **Projector Table**: a display-only view for a TV or monitor at an
  in-person table, with an NPC portrait strip, ping, laser and drawing.

**Player side**

- Heroes, the character manager, is free with unlimited characters
  ([blog](https://blog.worldanvil.com/announcements/unlimited-heroes-in-world-anvil-character-manager/)).
- A character has a Stream of short posts (thought, achievement, quote,
  artwork, out of character), each with a Private button, plus posts made
  automatically at session start and end. It also has a Scrapbook for notes
  during play, a Journal, a History timeline and Followers
  ([docs](https://www.worldanvil.com/learn/player/character-manager)).
- A journal entry is first-person prose, signed with an in-world date and
  linked to a session
  ([player workflow](https://www.worldanvil.com/learn/workflows/player-workflow)).
- **Memories**: while reading the DM's world, a player opens a side panel
  and adds a memory to that article. It is "shared with the party or kept
  private".
- Whether the DM can read a private memory is unclear. A 2023 staff reply
  says memories are private but the scrapbook "will be visible to the GM"
  ([comments](https://www.worldanvil.com/w/WorldAnvilCodex/a/player-workflow)).
  A 2024 changelog line says "Storytellers can now see their players' secret
  journals and statblocks", and the 1.5 GM screen shows memories on the
  character. Unverified. Scribe's open question 2 is the same question, and
  World Anvil's muddle shows why the answer has to be stated on screen.
- Players can ask to become a Writer and co-author world articles.

**Secrets, beyond research.md**
([docs](https://www.worldanvil.com/learn/secrets/secrets))

- A secret has a title, content and "Gamemaster Notes" that stay private
  "even if the secret is public".
- Since September 2024 a public secret counts as "Revealed"
  ([news](https://blog.worldanvil.com/newsletter/world-anvil-news-october-2024/)).
  Since March 2026 the editor's secret block shows whether it is revealed.
- Attaching a secret to an article adds a Secrets tab "visible to everyone",
  with the contents gated. An embedded secret leaves no trace for readers who
  cannot see it.
- Reveal is a padlock (public everywhere) or a choice of subscriber groups.
  A community suggestion for a plain Reveal checkbox was accepted because the
  old flow meant scrolling to the bottom and picking groups
  ([suggestion](https://www.worldanvil.com/community/voting/suggestion/1e734cfa-b755-4149-aa89-8e1c8bd481d5/view)).
- A third-party guide suggests a "Current Party" group, a group per
  character, and a "former party members" group that keeps what they
  learned. It warns that permission changes "may need a page refresh"
  ([Loreteller](https://loreteller.com/learn/world-anvil-secrets-guide/)).
- Writers do not get private access. Co-owners and editors do
  ([secrets workflow](https://www.worldanvil.com/learn/workflows/secrets-workflow)).
- Whole maps, map layers, marker groups and single timeline events can be
  limited to subscriber groups.
- No notice to players on a reveal was found (unverified).

**Timelines, calendars, family trees and maps**

- Timelines come in Timescale mode (up to 250,000 years, parallel events)
  and List mode, which "suits short spans like RPG sessions"
  ([docs](https://www.worldanvil.com/learn/timelines/choose-timeline)).
- **Chronicles** join a map to timelines with four lanes each. Clicking an
  event pans the map, clicking a marker shows that place's history, and the
  map can change as events happen. The blog suggests a private timeline of
  the villain's moves, a public party chronicle updated "after every
  session", and a lane per character when the party splits
  ([blog](https://blog.worldanvil.com/worldanvil/tutorials/how-to-plan-and-record-your-campaign-in-chronicles/)).
- Calendars have named weekdays and months, moons with cycles, and recurring
  events. They show only as an embed, and JSON import and export cover the
  calendar alone. The docs warn that adding a month resets the others
  ([docs](https://www.worldanvil.com/learn/calendars/calendars)).
- Family trees build from the Relationships button on a character (parents,
  spouse, children), with portraits. Since June 2026 a DM can add relatives
  inline. A user reports that a king who married twice shows one marriage
  ([docs](https://www.worldanvil.com/learn/family-trees/family-trees-guide)).
- Diplomacy webs score organizations against each other from -100 to +100,
  with a status label
  ([docs](https://www.worldanvil.com/learn/diplomacy-webs/diplomacy-webs)).
- Map markers are pins, labels, lines, circles, polygons and invisible pins.
  Each marker sits in one group, each group is a layer, and a group can be
  private or limited to subscriber groups. Players switch on the groups they
  can see from a menu
  ([docs](https://www.worldanvil.com/learn/beginner-tutorials/get-started-maps)).
  Example groups: "For GM Eyes Only", "Elf Knowledge". No fog of war before
  1.5.

**Stat blocks and templates**

- The system is set per world. Stat blocks are created, copied from a
  community library, then embedded or attached. "an embedded statblock in a
  public article will also be visible to everyone"
  ([docs](https://www.worldanvil.com/learn/rpg/statblocks)). 2024 fields
  (weapon mastery, passive Perception) arrived in 2025. An initiative tracker
  was accepted as a suggestion but has not shipped (unverified).
- 28 article templates, each with writing prompts behind a Prompts button.
  Custom templates need the Grandmaster tier
  ([docs](https://www.worldanvil.com/learn/article-guides/custom-templates)).

**Notifications, mobile, export**

- Discord is a per-article "Notify Discord" webhook button. A private
  article notifies only its subscriber groups' webhooks
  ([docs](https://www.worldanvil.com/learn/article-guides/discord-webhook)).
  Player email notices were declined in 2021 because players "only open World
  Anvil and Discord when we are going to play"
  ([suggestion](https://wydpod.com/community/voting/suggestion/103895a7-8672-4645-a12f-de6de4d6bc1d/view)).
- "There is not currently a mobile app for World Anvil", and offline is
  "incredibly difficult" to do in a stable way
  ([FAQ](https://www.worldanvil.com/faq)).
- Paid members can export a world as JSON and HTML, delivered through Google
  Drive. Free users can save or print one article at a time. Import was
  closed "due to low interest"
  ([export](https://www.worldanvil.com/learn/world/export)).

**Price and license** ([pricing](https://www.worldanvil.com/pricing))

| Tier | Price | What it adds |
| --- | --- | --- |
| Freeman | Free | 2 worlds, 42 articles, 2 campaigns, 20 stat blocks. No secrets or privacy. Ads |
| Master | $7 a month, $54 a year | Privacy, secrets, 10 subscribers, 4 co-authors, family trees, chronicles, calendars |
| Grandmaster | $12 a month, $99 a year, $650 lifetime | 100 subscribers, custom templates, subscriber containers, API |
| Sage | $34 a month, $300 a year, $1,350 lifetime | 1,000 subscribers, password-protected articles, white label |

Proprietary. Users keep copyright. "we don't train any AI models on your
work" (FAQ).

**Reception**

- Trustpilot shows 4.2 from 273 reviews. Praise: "The templates alone are
  worth it." Complaints: "a nightmare to navigate" (April 2026), "extremely
  sluggish" (July 2026), the new editor "constantly breaks formatting"
  (February 2026), and the removal of light mode (October 2026)
  ([Trustpilot](https://www.trustpilot.com/review/worldanvil.com)).
- CritScribbler, a competitor, timed one notes task at 37:54, the slowest of
  five apps: "every page click costs about a second of loading"
  ([post](https://critscribbler.com/blog/best-dnd-note-taking-apps)).
- A common split is private prep in Obsidian and a public player wiki on
  World Anvil
  ([Quest Forge Vault](https://questforgevault.com/obsidian-vs-legendkeeper-vs-world-anvil/)).
- No built-in session zero or lines and veils tool was found. Users write
  their own articles for it (unverified that none exists).

### 3.2 Kanka

Already in research.md: many modules, a quick creator, create from
`@NewName`, roles with per-entry and per-part visibility, View As, "Unknown"
for a hidden mention, the complaints, and the Commons Clause.

**Releases, 2025 and 2026**

- 3.0 (February 2025): custom categories, and "a lot of improvements again
  for screen readers"
  ([blog](https://blog.kanka.io/2025/02/19/version-3-0-custom-modules/)).
- 3.5 (November 2025): whiteboards, "extremely bare bones" with no phone or
  tablet support
  ([blog](https://blog.kanka.io/2025/11/13/version-3-5-whiteboards-and-higher-limits/)).
  3.8 (February 2026) made them live and collaborative
  ([blog](https://blog.kanka.io/2026/02/05/version-3-8-collabroative-whiteboards-referrals/)).
- 3.9 (March 2026): the renames, a TipTap editor with a slash menu, and CSV
  import on paid tiers. The new editor launched with "no screen reader
  support".
- 3.14 to 3.17 (July to November 2026): Maps v4, calendar eras, dashboard
  links and a faster app.
- 4.0 (November 2026): the redesign described in section 1.

**Dashboards** ([guide](https://docs.kanka.io/en/latest/guides/dashboard.html))

- Widgets: a filtered list of one category, a pinned entry preview, the
  calendar (five past and five upcoming events), a text header, a random
  entry, recently changed entries, and a campaign header.
- Filters are query strings such as `is_dead=1&type=NPC`. A filtered list
  has a button that copies its filter into a widget.
- A premium campaign can have several dashboards, each visible to or the
  default for a role. Header widgets can link dashboards, for "different
  regions, adventures, or groups of players"
  ([3.17](https://blog.kanka.io/2026/11/03/version-3-17-dashboard-header-links-item-locations-a-faster-kanka/)).
- Widgets cannot be arranged on a phone.

**Quests and journals**

- A quest has a parent quest, a calendar date that "will automatically
  populate the calendar with a reminder", and elements (characters, places,
  items) each with a Role label
  ([docs](https://docs.kanka.io/en/latest/entries/quests.html)).
- Statuses since 3.10: not started, ongoing, abandoned, completed
  ([3.10](https://blog.kanka.io/2026/04/01/version-3-10-user-requests/comment-page-1/)).
  4.0 adds up to ten custom statuses per category, with icons (premium).
- A journal has an author field that links to the character "who wrote
  their point of view"
  ([docs](https://docs.kanka.io/en/latest/entries/journals.html)).

**Calendars** ([docs](https://docs.kanka.io/en/latest/entries/calendars.html))

- Months, weekdays, named weeks and years, moons with phases, seasons,
  weather per day, intercalary months, leap years, eras and child calendars.
- "Advancing date" moves the current date one day every night at 00:00 UTC.
- Reminders tie entries to dates and recur monthly or yearly. A reminder
  pointing to an entry the viewer cannot see is hidden from that viewer.
  The first reminder on a journal, event or quest becomes its calendar date
  ([3.15](https://blog.kanka.io/2026/08/26/version-3-15-locations-locations-locations/)).
- Kanka's own docs call calendars "the most complicated and complex feature
  of Kanka".

**Relations, maps and the rest**

- A relation has an attitude, a color, a mirrored flag (editing one side
  edits the other), a pinned flag and a private flag. "Related elements"
  lists entries that reference this one through fields, apart from @
  mentions. The connection map is premium
  ([docs](https://docs.kanka.io/en/latest/features/connections.html)).
- Maps v4 (July 2026): pins, text, circles, areas and paths that show
  distance once a scale is set. A "Rapid" mode places many markers in a row.
  Changes appear live for everyone, with presence and shared cursors
  ([blog](https://blog.kanka.io/2026/07/30/version-3-14-maps-v4/comment-page-1/)).
  No fog. Maps are "designed for world maps rather than a tactical battle
  map" ([docs](https://docs.kanka.io/en/latest/entries/maps.html)).
- Family trees, custom CSS and webhooks need a premium campaign
  ([features](https://kanka.io/features)). Properties can compute values from
  other properties. Abilities track charges. Every entry can hold an
  inventory.

**Visibility details**

- An article (formerly a post) is "just more description fields for an
  entry", with visibility all, self, admin, self and admin, or members, plus
  a deny list of members or roles
  ([docs](https://docs.kanka.io/en/latest/features/articles.html)).
- A role can be allowed to add articles without editing the entry. Kanka's
  example is "player notes or clues about an NPC".
- Clicking an article's visibility icon changes it in place, without the
  edit form.
- Campaign logs record visibility changes, kept 3 days on free campaigns
  and 180 on premium. Premium adds 30 days of change history with recovery
  ([pricing](https://kanka.io/pricing)).
- "Stealth edit" saves without bumping the last-updated time, so a typo fix
  does not ping players (3.15).
- 4.0's per-role sidebars come with the line "a tidy sidebar isn't a
  security setting".

**Session workflow.** Kanka's prep guide sets a weekly loop: review last
session through the journal's mentions, triage seeds, update quest statuses,
write "a scene hook, not a full script", create entries with the N key, then
advance the in-world date and link the new journal to it
([guide](https://kanka.io/learn/prep)). Its player guide says to make reveals
"a deliberate ritual" and to let players find any NPC "in 3 clicks or
fewer" ([guide](https://kanka.io/learn/players)). Nothing covers capture
during play.

**Mobile and offline.** "No dedicated mobile app" ([kb](https://kanka.io/kb)).
4.0's phone layout has a bottom bar (Explore, Search, Quick create,
Account), card lists with bulk actions, a sticky Overview, Relations and More
bar, and an "On this page" jump list. Long-press starts multi-select. No
offline mode.

**Price and license.** Kobold is free (unlimited entries, 10 members, 3
roles, 150 MiB, ads). Owlbear is $4.99 a month for one premium campaign,
Wyvern $9.99 for three, Elemental $24.99 for seven
([pricing](https://kanka.io/pricing)). Export runs once a day as JSON or
Markdown. Source available under the Commons Clause.

**Reception.** EN World, July 2025: 6 out of 10, "interface clunky compared
to Obsidian", organization "a bit rigid", but it "wins with campaign/fantasy
world specific features"
([thread](https://www.enworld.org/threads/my-experience-with-paid-d-d-tools-after-3-years-as-a-dm-player.714161/)).
A vendor review: "You write, you organise, you maintain"
([char-gen](https://char-gen.com/alternatives/world-anvil)).

### 3.3 LegendKeeper

Already in research.md: fast editor, co-editing, version history, maps,
timelines, autolinking, imports, `/secret` blocks, hidden pages, public
links, the fixed "Mentioned In" leak, no free tier.

**Releases, 2025 and 2026** ([changelog](https://www.legendkeeper.com/changelog/))

- 0.17 (September 2025): timelines with Gantt, list and calendar views,
  from minutes to billions of years. Events are moments or spans, in lanes
  and groups. Several timelines can merge into one master. A time system
  editor covers months, weeks, eras and moons
  ([post](https://www.legendkeeper.com/legendkeeper-timelines-are-here/)).
- December 2025: meter blocks for hit points, pools and ratings, with "+2"
  style input.
- 0.18 (January 2026): a new map tool. 0.19 (June 2026): a full rebuild with
  Discord and passkey sign-in
  ([0.19](https://www.legendkeeper.com/changelog/legendkeeper-0-19-0-0-2/)).
- 0.20 (October 2026): a public API, paid plans only
  ([0.20](https://www.legendkeeper.com/changelog/legendkeeper-0-20-0-1/)).
- 0.21 and Map Tools Vol. 2: see section 1.

**Visibility details**

- Hidden pages and `/secret` blocks are admin-only. Page tabs can be hidden.
  Locks only guard against accidental edits.
- Since 0.9, secrets are hidden even from members who can edit the page, and
  deleting a range of text that contains a secret the editor cannot see
  "won't go through"
  ([0.9](https://www.legendkeeper.com/changelog/legendkeeper-0-9-0-0-hydra/)).
- The same note warns that with offline sync "a very tech-savvy member of
  your project could datamine their local database" for secrets.
- 0.19.0.1: "Edit/manage rights now derive from the full page tree", hidden
  pages no longer show in tag indexes or mention previews, and "Applied
  template pages inherit the template's visibility"
  ([0.19.0.1](https://www.legendkeeper.com/changelog/legendkeeper-0-19-0-1/)).
- Reveal of a secret to one player was promised in 2021. Whether it shipped
  is unverified. A "Permissions & roles overhaul" is still on the road to 1.0
  ([update](https://www.legendkeeper.com/dev-update-the-road-to-1-0/)).

**Maps** ([0.18](https://www.legendkeeper.com/changelog/legendkeeper-0-18-0-0/))

- Pin labels on hover, always or never. Regions with area and perimeter.
  Paths whose labels appear by zoom level, "much like Google Maps", and a
  navigation mode that gives directions at a chosen travel speed.
- Nested layer groups that can be hidden, soloed or shown only at some zoom
  levels. "Zoom into a city on your world map and its detailed street map
  appears."
- A hidden pin hides its children. Multiplayer cursors.
- Fog of war (November 2026) in three styles, revealed with a brush or
  polygon. The DM can "preview exactly what your players will see", and
  "Pins, regions, and other map features stay hidden under the fog".

**Boards, templates, play tools**

- A board lives in a page tab: sticky notes, shapes, arrows that follow
  linked items, frames, and page cards that embed text or a map. Suggested
  uses are "flowcharts, DM screens, and pointcrawls"
  ([help](https://www.legendkeeper.com/help/)).
- Typing `@` and a new name, then `^`, creates the page from a chosen
  template.
- A DC value in text becomes a d20 check button.
- 0.21's dice tray has advantage, disadvantage and "choose who sees
  results", plus reduced-animation and mute options.
- Version history covers pages, boards, maps and timelines, with
  highlighted diffs, restore of a whole page or "one tab", named manual
  versions, and automatic versions "kept for 90 days".
- An activity feed and project chat, where a mentioned page shows as a card.
  The DM can turn the feed off.

**Mobile and offline.** Offline edits sync later and "Conflicting edits are
gracefully merged together". Offline does not work in private browsing, and
uploads need a connection ([features](https://www.legendkeeper.com/features/)).
Mobile web "for most screens" was on the October 2025 roadmap, and no 2026
changelog mentions it. Public links have had a read-only phone view since
0.13. A user quoted on LegendKeeper's own blog: "no mobile is a no-go for
me, and my players refuse to make accounts"
([blog](https://www.legendkeeper.com/lk-weekly-going-turbo/)).

**Price and license.** Pro is $9 a month or $90 a year. Basic is free and can
view, export and work in other people's projects. "Only the project owner
needs an active subscription" ([pricing](https://www.legendkeeper.com/pricing/)).
No self-hosting plans ([FAQ](https://www.legendkeeper.com/faq/)). Export as
Markdown, HTML, JSON or an LK file: "We'll never put export features behind
a paywall". Image alt text arrived in 0.19. Keyboard access is on the
roadmap.

**Reception.** A vendor review calls the interface "the smoothest of any wiki
tool I tested" ([char-gen](https://char-gen.com/alternatives/world-anvil)).
A competitor scores it 7.5 out of 10, with "Subscription only" and "Smaller
community" as the cons
([Storyflow](https://storyflow.so/blog/best-tools-worldbuilding-2026)).
A report that it "crashed a few times during sessions" was seen only in a
search snippet (unverified).

### 3.4 Chronica

A hosted campaign manager that has run since October 2018
([news](https://chronica.ventures/news/welcome-to-chronica)), still shipping:
custom currencies (June 2026), family trees (October 2026), a rebuilt entity
codex (October 2026). Not new, despite the name.

- **Standout** ([features](https://chronica.ventures/features)): a quest log,
  events with player attendance (dashboard, calendar and attendance-pattern
  views), adventure notes used as recaps, party shops run by a player with a
  "Shopkeeper" role, a "Transfer Item" button for loot, wealth and inventory
  per player, tile maps that show explored or claimed areas, encounters with
  initiative and conditions, family trees with secret heirs, and campaign
  cloning.
- **Visibility.** Quests, places, NPCs, entities, files and stats each have a
  "Secret?" switch. An NPC has two secret fields: "Game Master Secrets" (GM
  only, hidden even from codex managers) and "Personal Secrets" (the owner
  and the GM) ([guide](https://chronica.ventures/guidebooks/npc-player-codex)).
  A "Private?" switch hides a player's character from the other players.
- **Documented traps** ([guide](https://chronica.ventures/guidebooks/entities)):
  a secret folder does not hide its contents, so a visible entity inside
  still shows in search and mentions. Entities start hidden, so "if your
  players say the codex looks empty" that is why. Duplicating an entity
  copies its reveal state.
- **Session flow:** attendance, then adventure notes with drafts and a
  one-minute autosave.
- **Mobile and offline:** not mentioned (unverified).
- **Price:** "Only the Game Owner needs a subscription". Free (8 seats,
  ads), then $3 to $20 a month per campaign
  ([pricing](https://chronica.ventures/pricing)). Proprietary.
- **Reception:** a 2020 review praised the party pages but found "no real
  wiki functionality" and links added by hand
  ([review](https://managemyrealm.wordpress.com/2020/09/26/chronicling-chronica-1-8-1-part-1/)).
  That may be out of date.

### 3.5 Scabard

Alive and proprietary, by one developer
([AlternativeTo](https://alternativeto.net/software/scabard/about/)). The site
refused automated requests, so its features come from search snippets of its
pages and from reviews.

- **Standout:** typed pages (character, place, group, item, note, adventure,
  event). A **Proper Noun Detector** scans text, offers to create a page for
  each proper noun, and links pages that already exist, with aliases. A
  Connections tab of typed relations (member, sub-region, owner, homeland)
  at the side of each page. Map pins that link numbered encounters to place
  pages: "a first for me and I _love_ it"
  ([DM Tales](https://dmtales.com/2023/03/13/managing-my-campaigns-with-scabard/)).
- **Visibility** ([collaboration](https://www.scabard.com/features/collaboration)):
  each page has a secrets section that only a PC's own player sees, a
  separate GM-only section, and a Secret Page option that hides its "very
  exisitence" [sic]. **Secret connections**: players know both NPCs but not
  the link between them. "Insider" grants one page's secrets to chosen
  players. Roles are Player (edits own PC), Power Player (edits any page,
  sees no secrets) and Assistant GM
  ([roles](https://www.scabard.com/page/Asst_GMs_and_Power_Players)).
- **Notifications:** players get email when the campaign changes, and the GM
  can "update silently (to avoid spoilers)".
- **Session flow:** events titled with a date double as sessions. One
  reviewer stubs minor NPCs during play and publishes a summary after
  ([Worlds by Wally](https://worldsbywally.com/2025/06/01/scabard-product-review/)).
- **Mobile:** a layout "usable on any size screen". No app, no offline.
- **Price:** free (2 campaigns, 50 pages), then four paid tiers up to $19.95
  a month. Export as Markdown or full JSON with connections. Data stays when
  a subscription ends.
- **Complaints:** "most new features are in the most expensive plan", the
  noun detector has no autocomplete, and players cannot comment without
  getting edit rights (Wally).

### 3.6 Obsidian Portal, deeper

Already in research.md: the adventure log players write in, a GM-only field,
GM-only pages, player secrets, player notes the GM cannot read, ownership
churn and outages.

- **Status:** alive with a small team. The forum runs a "Campaign of the Year
  2026" ([forums](https://forums.obsidianportal.com/discussions)), and items
  joined the API on 25 November 2026
  ([thread](https://forums.obsidianportal.com/discussion/6959/request-for-next-apis)).
  A campaign XML backup exists.
- **Wiki:** `[[` links, tags and a GM Only box per page. Players in a
  campaign can edit "every wiki and character page", and the staff's CSS
  workaround "doesn't actually lock them out"
  ([thread](https://forum.obsidianportal.com/discussion/5925/disabling-the-editing-of-pages)).
- **Player Secrets mechanics** (2020): "Who can see this?" boxes. With the GM
  unchecked, the GM "won't even know that the Player Secret exists". Anyone
  who can see a secret can edit it and add or remove readers, the GM
  included. A **Secrets tab** lists every secret the reader can see, with
  UNREAD markers. Works on wiki pages, characters, items and adventure logs
  ([thread](https://forums.obsidianportal.com/discussion/5489/player-s-journal)).
- **Inline DM notes** were requested in 2022 and never built. The developer
  asked how a hidden note would survive "if a player deleted or rewrote the
  surrounding text"
  ([thread](https://forums.obsidianportal.com/discussion/6040/in-text-dm-only-notes)).
  Scribe's separate secret rows answer this, as long as a player's edit
  cannot remove the reference (see [section 11](#11-new-leak-lessons)).
- **Maps, calendar, forums:** maps with markers and per-map visibility, a
  calendar with events, reminders and responses (likely RSVP, inferred from
  help titles), and a forum per campaign
  ([help](https://help.obsidianportal.com/)).
- **AI:** requested in 2025 and parked: "AI is not an essential part of
  using OP". Users said they would leave if it arrived
  ([thread](https://forums.obsidianportal.com/discussion/6873/artificial-intelligence-for-each-campaign)).
- **Price:** Ascendant is $5.99 a month or $49.99 a year, for unlimited
  campaigns, private campaigns, player secrets, the calendar, forums,
  version history with compare and restore, and several GMs
  ([pricing](https://www.obsidianportal.com/ascendant_membership), possibly
  an old page).

### 3.7 Campaign Logger

Log-first, alive. The current app is "vNext", with legacy still linked
([site](https://www.campaign-logger.com/)). A forum post from February 2026
and a third-party client active in November 2026 show use
([client](https://github.com/Ciemaar/campaign_logger)).

- **How logging works:** a campaign holds logs, and logs hold short entries.
  The designer caps entries at about 300 to 400 words to keep tag search
  fast. Long reference goes in pages
  ([forum](https://campaign-community.com/index.php?threads/organizing-logs-in-campaign-logger-vnext.712/)).
- **Inline sigil tags:** `@` people, `^` organizations, `#` places, `$`
  money, `!` items, `%` in-world dates, `*` plots, `~` rules, `+` magic
  items, `§` anything. Multi-word tags look like `@"Johnn Four"`
  ([cheat sheet](https://cheatography.com/johnnfour/cheat-sheets/campaign-logger-vnext/)).
  Tags autocomplete and create themselves as they are typed.
- **A page is a tag.** "There is no entity, NPC, location, item or timeline
  type" ([data model](https://github.com/Ciemaar/campaign_logger/blob/HEAD/docs/data-model.md)).
- **Views from tags:** clicking a tag lists every entry with it. Search mixes
  tags, words and negation, such as `Session27 @Bruno #Inn` or `-Hello`,
  which the vendor calls a "dynamic cast of characters, inventory, and
  gazetteer" ([blog](https://www.roleplayingtips.com/welcome-to-the-campaign-logger/)).
  `%` dates build a timeline, including future events.
- **Session prefix:** each log has a prefix and suffix added to every new
  entry, such as the session number and date. Generators and the dice roller
  drop results into the log.
- **Visibility:** every page has a private body and a public body. Log
  entries have no public body and are shared one at a time: "You share log
  entries, not logs". In 2023 players could not edit, and had to click
  "Apply Incoming Changes" to see updates
  ([tip](https://campaign-community.com/index.php?threads/tip-sharing-campaigns-with-players.2241/)).
- **Community workflow:** a planning log with one entry per scene, a session
  log open in a second tab, and a summary log shared with players.
- **Mobile:** writing "works best on computers and tablets", reading works on
  any screen, and it needs a live connection.
- **Price:** free (1 campaign, 25 pages, 100 entries, no players), or $5 a
  month for unlimited use with 25 players.
- **Complaints:** "a bit overwhelming" and confusing labels
  ([review](https://thegateto.hivehub.no/2026/02/20/campaign-logger/)). A
  typo silently makes a new tag, and tags leave empty stub pages
  ([issue](https://github.com/Ciemaar/campaign_logger/issues/106)).

## 4. Newer web tools

### 4.1 Saga20

An AI recap tool with a real wiki
([pricing](https://saga20.com/pricing/)). Its secret model is the best
documented of all the tools surveyed.

- **Wiki:** characters, NPCs, places, factions and items, mentions, a
  campaign graph, maps, sheets for 5e and Pathfinder 2e, a "Story So Far"
  timeline, and import from Google Docs, Obsidian and World Anvil.
- **Secrets** ([guide](https://saga20.com/help/keep-secrets-from-players/)):
  - A page has an eye toggle, "Visible in wiki" or "Hidden from wiki". A
    hidden page's map pins disappear too.
  - A secret block comes from `/secret` (aliases `/gm`, `/dm`, `/private`,
    `/hidden`) or from selected text and "Make secret". Players see no sign
    of it, because the server strips it.
  - A Share button on each secret picks readers from players with an
    approved character claim. "One page can give the warlock one Secret and
    the rogue a different one." The reader sees "Secret shared with you".
  - A player can write a secret on a page they can edit. "That player, you
    and any Co-GMs can see a player's Secret", and it has no Share button
    ([guide](https://saga20.com/help/add-a-secret/)).
  - Clicking a secret's label reveals it by merging the text into the page.
  - "Preview as player" and "Back to GM view" on any page with secrets.
- **Known leak:** players can read the whole Campaign Journal, which updates
  after every recording, private sessions included. The GM has to "edit or
  remove anything that gives too much away" by hand.
- **Players:** a player claims a character, the GM approves, and the player
  then edits that page and its sheet. Public pages need no account.
- **Session flow:** record on one phone at the table or upload a Discord
  recording, or paste text notes, then post the recap to Discord.
- **Mobile:** an iOS and Android app (September 2026) records, labels
  speakers and edits recaps. Saved pages can be read offline (vendor press
  release).
- **Price:** free (one recorded summary), then $12.99 to $39.99 a month.
- **Reception:** EN World scored its summaries 8.5 out of 10 and found it
  invented events least often
  ([thread](https://www.enworld.org/threads/my-experience-with-popular-d-d-session-summarizer-tools.714495/)).

### 4.2 Archivist

AI recaps plus a compendium ([docs](https://www.myarchivist.ai/documentation)).

- **Non-AI parts:** a compendium with `[[tags]]` and aliases, where a rename
  updates the tags. A quest log. An editable timeline. PDF session handouts
  with chosen sections, order and five themes. Export to an Obsidian vault,
  Markdown or HTML, with an option to flatten links. A Foundry module.
- **Roles:** players read and ask questions but do not edit, except the
  name, description, aliases and image of their own character. Journals are
  private by default, shared per member as View, Edit or Manage, or with the
  whole party. Players can keep journals hidden from the GM (vendor,
  [features](https://www.myarchivist.ai/features)).
- **Public link:** read-only with no login, checked by automatic moderation,
  excluding transcripts, private GM notes and uploads. Unpublishing kills the
  link at once.
- **Discord bot:** `/start`, `/end`, `/pause`, `/askprivate` (answers from your
  own private journals, only to you).
- **Mobile:** iOS and Android, records after a consent prompt, reads
  recaps, journals and quests ([app](https://www.myarchivist.ai/mobile-app)).
- **Price:** $10 to $60 a month, unlimited player seats. Archived campaigns
  are frozen and read-only ([pricing](https://www.myarchivist.ai/pricing)).
  It generates AI art, which Scribe bans.

### 4.3 Grimoire (ttrpg.bot)

The newcomer whose visibility rules are most like Scribe's. 1.0 shipped on
22 January 2026, and the latest release is from 22 November 2026
([changelog](https://www.ttrpg.bot/changelog/)).

- Records work like a database, with a knowledge graph and a block wiki with
  `@Name` and `[[` links.
- Every record and wiki block is Common Knowledge, Party Knowledge or GM
  Secret, "filtered on the server", search included
  ([features](https://www.ttrpg.bot/features/)).
- **Leak guards, in order of release:**
  - 1.5.1 (September 2026): a page "inherits from the block that links it,
    then its parent chain". A custom field can be GM Secret.
  - 1.5.3: "A wiki block that mentions a GM Secret or otherwise hidden entity
    now resolves as GM Secret for players."
  - 1.5.3d: a block that links to a page the player cannot open is hidden
    from that player.
  - 1.6.1 (November 2026): for an entry the party has not met, the DM picks
    what it shows: "Nothing, A glimpse or Everything".
- Each recap's in-world date moves the campaign date forward.
- One account can be GM in one campaign and a player in another. Join links
  show a campaign preview. Players get a party wiki and a private wiki.
- Export to JSON, Markdown or CSV on every plan. Free (one campaign, 100
  records), Pro $8 a month, players free. An optional AI connector. Its own
  ranking page puts itself first
  ([page](https://www.ttrpg.bot/best-campaign-managers/)).

### 4.4 TTRPG Manager

A "calm reference book your table can trust", explicitly not a tabletop
([site](https://ttrpgmanager.com/)). Maker and launch date unknown.

- Each section of a note has an audience: GM only, Players, Selected
  players, or Only me for a player's own section. "Hidden content does not
  render as a placeholder in player view."
- The docs warn: "A harmless title can still spoil a secret if it names the
  villain, location, or consequence too early"
  ([docs](https://ttrpgmanager.com/docs/notes-visibility/choose-who-can-see)).
- One session record is GM-only during prep and becomes the players' recap
  after play ([docs](https://ttrpgmanager.com/docs/sessions/session-basics)).
- Scheduling polls where players vote on or suggest times.
- Map images are served through signed URLs.
- Free (5 members, 250 MB), $20 once for lifetime premium on one campaign,
  or $5 a month for all of a DM's campaigns.

### 4.5 StormScape

In beta: "We're in beta for a reason" (founder, February 2026,
[blog](https://stormscape.app/blog/world-anvil-vs-legendkeeper-vs-kanka-vs-stormscape)).
It returned a Cloudflare error on 2026-09-19 and now leads with a browser
tabletop ([site](https://stormscape.app)).

- Fog, hidden layers, notes and handouts hidden "until you reveal them". Dice
  results show "only when it stops".
- AI, opt-in: transcription of Discord, per-player journals "written in their
  voice", and a **Prep Plan** that lists promises made, open questions and
  players due a spotlight.
- Recording consent is per player, per session, and revocable: "Nobody is
  recorded unless they say yes".
- Free (2 campaigns), $9.99 or $29.99 a month. "Players never pay."
  Downgrading never deletes a campaign. No offline (its own table).

### 4.6 Smaller web tools

| Tool | What stands out | Visibility | Price |
| --- | --- | --- | --- |
| [Multiloop](https://multiloop.app/) (beta) | Runs beside a tabletop. Players add their own notes after a session. Proposed updates save only when approved | Private by default, DM-only fields, "Review player-facing views before sharing", share links with a scope that can be revoked | Free, no tiers listed |
| [Campaign Keeper](https://dev.to/tawe/campaign-keeper-a-session-journal-for-tabletop-rpg-groups-13c1) (2026, one developer) | Email RSVP with three buttons, no login, rolled up as attending, maybe, can't and pending. A feedback form on each recap | DM-only notes and a player-safe recap per session. The recap link is a token the DM can rotate or turn off | Code public with no license ([repo](https://github.com/Tawe/Campaign-Keeper)) |
| [Critical Notes](https://www.critical-notes.com/) | "All members of the campaign can create and edit all of the content." Characters hidden until revealed. A game calendar timeline | DM-only notes "invisible to the players" | First campaign free |
| Dungeon Ledger (closed) | Seven note types, a soundboard on a shared clock, puzzles (ciphers, dials, locks), a shared kill counter "live on every screen", presence that can show which note each person reads, Markdown export with front matter ([features](https://dungeonledger.co.uk/dnd-campaign-manager)) | Separate read and edit audiences, each allowing specific people. Reveal by changing the audience, with links kept | Was free. Closed 2026-11-15 |

AI-first recap tools with little else were skipped: ScriptoriumGM,
SessionKeeper, Tavern Scribe, GM Assistant, Tabletop Arc, LoreKeeper AI,
Kazkar and DM Copilot
([list](https://tabletoparc.com/resources/campaign-management-tools)).

## 5. Worldbuilding and planning tools

- **Notebook.ai** ([repo](https://github.com/indentlabs/notebook)): MIT
  license, Rails, with Docker files in the repo, so self-hosting looks
  possible but is not documented. Active, with over 100 commits in 2026. It
  has 29 page templates, documents, timelines and forums, but no DM secrets
  or per-player concept. Collaborators "get full access to view and edit any
  pages ... even if they're private"
  ([post](https://medium.com/indent-labs/privacy-on-notebook-ai-how-it-works-c23a59faeae2)).
  Its October 2026 fixes are a leak checklist: a link to an unreadable page
  now shows "Private character" instead of the name, and association and
  timeline counts include only readable pages
  ([PR](https://github.com/indentlabs/notebook/pull/1496)). Its tests request
  every GET route as each kind of visitor
  ([commits](https://github.com/indentlabs/notebook/commits/master)).
  Premium is $9 a month.
- **Campfire** ([pricing](https://www.campfirewriting.com/pricing)): 18
  modules for novelists, no TTRPG focus found. Timeline rows per era or per
  character with flowchart links between events
  ([timeline](https://www.campfirewriting.com/timeline-maker)). Map pins and
  zones that link to elements or other maps
  ([maps](https://www.campfirewriting.com/interactive-maps)). Viewer,
  commenter and editor roles. A published project updates only when the
  author syncs, and panels can be hidden for "spoiler-free sharing"
  ([FAQ](https://www.campfirewriting.com/faq)). Free with caps, then single
  modules "start at $0.50/month" or a bundle. The phone app needs a
  connection and lacks several modules. Desktop Campfire Pro is retired.
- **Fantasia Archive**: v1's last release was 0.1.15 on 12 January 2025,
  with known load failures
  ([releases](https://github.com/vishiri/fantasia-archive-v1/releases)). The
  v2 rewrite (Vue 3, Electron, one SQLite file per project, GPL-3.0) had its
  last push on 7 October 2026 and no release
  ([repo](https://github.com/vishiri/fantasia-archive)). v1 has 20 fixed
  types, paired two-way relationship fields where each link can carry a note,
  flags for "Is Dead/Gone/Destroyed" and "Is a minor document", a DM notes
  field on every type, and a "spoiler-free export option"
  ([changelog](https://github.com/vishiri/fantasia-archive-v1/blob/master/src/documents/changeLog.md)).
  Single-user, desktop only.
- **Alkemion Studio** ([releases](https://blog.alkemion.com/category/releases)):
  alive, with monthly releases. A module is a board of nodes and links plus a
  text editor. Random tables with "Roll All" and nodes that can be rolled
  again ([docs](https://alkemion.com/docs/features/random-tables)). Maps and
  timelines inside pages. Print preview with 20 themes (October 2026). One
  read-only link per module, with fixed options, revoked by making a new link.
  There is no way to hide nodes from viewers
  ([sharing](https://alkemion.com/docs/features/sharing)). Planned: "Player
  Action Logging" to record a found clue or a defeated NPC against a node
  ([roadmap](https://alkemion.com/roadmap)). Free web app, "no plans" to be
  open source.
- **Infernote** ([features](https://infernote.app/features)): a desktop app
  in open beta. Its Kickstarter raised $33,902 from 419 backers in
  October 2026
  ([BackerKit](https://www.backerkit.com/projects/infernote/infernote)).
  Typed pages with aliases, names that link as they are typed with fuzzy
  matching, fog that can be revealed and covered again, a calendar with moon
  phases, and notes "stamped with in-game & real dates". A session planner
  of drag-and-drop modules (checklist, number tracker, map viewer, quick
  links). "ZERO AI" and offline.

## 6. Open source and local-first

exploration.md says no surveyed tool is self-hosted, open source and
multi-user with per-player secrets. That still holds, with one tool worth
checking before it is repeated publicly.

| Tool | License | Multi-user | DM secrets | Notes |
| --- | --- | --- | --- | --- |
| [hunter-read/grimoire](https://github.com/hunter-read/grimoire) | GPL-3.0 | Yes | GM-restricted content is "hidden outright", search and downloads included | Docker, SQLite or Postgres, 333 stars. Mostly a library for PDFs, maps and audio, with campaigns (notes wiki, GM screen, scheduling). Per-player reveals not found. The nearest open source tool to Scribe |
| Notebook.ai | MIT | Collaborators see everything | None | Self-hosting undocumented |
| Kanka | Source available, Commons Clause | Yes | Yes | Hosting for a fee barred |
| Fantasia Archive | GPL-3.0 | No | A DM field | Desktop |
| [Loreforge](https://github.com/luxswilli4m/loreforge) | None shown | No | A GM-secrets section per entry | Runs in the browser with no server. Exports the player wiki as "One self-contained HTML file" without GM secrets, prep, hidden map layers or hidden creatures. A session is a checklist of beats with an automatic list of featured NPCs and places. Optional AI with the user's own model |
| [Codex Cryptica](https://github.com/eserlan/Codex-Cryptica) | Not confirmed | No | No player sharing found | Local-first in the browser |
| [Sanctum](https://athanasioust.itch.io/sanctum) | GPL-3.0 (shallow look) | Unverified | Unverified | Local-first 5e tool |

## 7. Prep and table tools

### D&D Beyond Journals and Scene Prep (2026)

- **Journals** (27 May 2026): DM-only. "Quick Jot" opens with the J key
  inside Maps, and entries collect in a campaign journal
  ([post](https://www.dndbeyond.com/posts/2175-never-lose-the-story-again-introducing-journals-on)).
- **Player Journal** (2 September 2026): shared and editable by players,
  reachable outside sessions. "When someone is editing an entry, it locks for
  everyone else until they're done." The DM journal stays private
  ([post](https://www.dndbeyond.com/posts/2241-whats-new-in-maps-player-editing-comes-to-journals)).
  Comments complain that journals live only inside Maps (one group "plays
  combat physically"), that notes go to the current session automatically,
  and that timestamps cannot be changed for notes written up later. Users ask
  for private player journals and a journal on the character sheet.
- **Scene Prep** (31 August 2026, P key): DM-only scene pins on maps, each a
  possible scene, with an editable outline ("Bullet points, not
  paragraphs") and a "Theater of the Mind Organizer" for play without maps
  ([post](https://www.dndbeyond.com/posts/2236-how-to-use-scene-prep-d-d-beyonds-new-prep-tool)).
  Complaints: typing in the prep box triggers hotkeys, and forced
  alphabetical map sorting "completely ruined my campaign setup".
- **Long-standing requests:** DM-to-player notes with a box to show them on
  that player's sheet
  ([2024](https://www.dndbeyond.com/forums/d-d-beyond-general/d-d-beyond-feedback/200009-feature-request-campaign-session-dm-journal)),
  secret DM notes "unless unlocked"
  ([2018](https://www.dndbeyond.com/forums/d-d-beyond-general/d-d-beyond-feedback/28095-feature-request-secret-dm-notes)),
  and shared party notes
  ([2023](https://www.dndbeyond.com/forums/d-d-beyond-general/d-d-beyond-feedback/170305-request-for-shared-notes-in-campaigns)).
  These are Scribe's core features, asked for by D&D Beyond's own users.

### Adventure formats

- **The Arcane Library** (Kelsey Dionne): PDF adventures, no app found
  (absence not fully verified). Each scene carries a "dramatic question" that
  play answers, such as "Can the PCs avoid or defeat the sharks?", and the DM
  moves to the written transition once it is answered
  ([interview](https://arcaneeye.com/dnd-news/the-arcane-library-interview/)).
  Scenes have a "What the NPC knows" part. A reviewer: "it's really easy to
  know when an Arcane Library encounter is 'done'"
  ([review](https://busywyvern.com/2021/08/15/review-watchers-in-the-dark-5e/)).
  Her guide: "An adventure is reference material, not a novel." Rooms open
  with what the PCs notice, then DM notes. NPCs get a look, one or two
  mannerisms, and a motivation or secret
  ([guide](https://www.thearcanelibrary.com/blogs/news/how-to-write-a-d-d-adventure-the-complete-guide)).
- **Lazy GM's Resource Document** (Sly Flourish): CC BY 4.0, shipped as
  Markdown, JSON and more ([repo](https://github.com/crit-tech/LGMRD)). It
  holds the eight steps, strong starts, quest templates, a session zero
  checklist, safety tools and quick encounter building
  ([page](https://slyflourish.com/lazy_gm_resource_document.html)). It is
  text, not code, so it can ship as templates with credit, like the SRD.
  Beyond the known secrets checklist: one NPC file split into "Current NPCs"
  and "Past NPCs" ("Update it every session"), date-first session titles, a
  two-column PDF for a binder ([notes](https://slyflourish.com/organizing_notes.html)),
  and "Aim for one page of notes per session"
  ([campaigns](https://slyflourish.com/prepping_and_running_lazy_campaigns.html)).
  For safety he builds lines and veils at session zero, writes down
  additions, resends the list, and uses a spoken X-card
  ([safety](https://slyflourish.com/safety_tools.html)).

### Encounter builders

- The 2024 rules sum an XP budget per character (Low, Moderate or High),
  with no multipliers, and the budget is a ceiling
  ([DMG toolbox](https://www.dndbeyond.com/sources/dnd/br-2024/dms-toolbox)).
- **Kobold+ Fight Club** is the fork made after kobold.club broke in late
  2024. It supports 2014, 2024 and Flee, Mortals!, has templates (boss, boss
  and minions, horde) and saved parties, and needs no account
  ([comparison](https://ttrpg-tools.net/article/encounter-builders-compared)).
  The site itself was not opened (unverified).
- **D&D Beyond's encounter builder** stays on 2014 rules and "No changes to
  this tool are currently planned"
  ([support](https://dndbeyond-support.wizards.com/hc/en-us/articles/7747237485716-Encounters)).
  2024 difficulty lives only in the Maps combat menu.
- **Shieldmaiden** shows players a "Live Initiative List" that "updates as
  you play" ([site](https://shieldmaiden.app/)).

### Phone and tablet apps

- **Encounter+** (iPhone, iPad, Mac): fully offline. Campaigns and modules
  hold pages and handouts, map pins link to notes, and "Hide from Players"
  covers library content. Players join with personal codes, and a player
  screen goes to a TV over AirPlay or HDMI "without your notes"
  ([site](https://www.encounter.plus/)).
- **Game Master 5th Edition** (Lion's Den, iOS and Android): a campaign holds
  adventures, each with characters, encounters and notes. The DM can send
  treasure to players. Free for one campaign, premium is a one-time purchase
  ([review](https://medium.com/@one.good.greek/critical-hit-lions-den-game-master-5-app-is-the-best-dungeons-and-dragons-tool-for-you-cfef5572cdaf)).
  Maintenance status unverified.
- **DnD Campaign Notes** (iOS, 2026, one developer): `@` links, Markdown
  export, data on the device, reminders before the next game that open the
  recap, and Pro share links with an owner key for updates and revocation.
  Its optional AI checks suggestions against the source text: "Nothing is
  imported automatically"
  ([App Store](https://apps.apple.com/it/app/dnd-campaign-notes-rpg-dm/id6773907204?l=en-GB&platform=ipad)).

### Sandbox and generators

- **Hexroll 2E**: a generated sandbox as an entity graph whose entities can
  be edited or rolled again. Its tabletop reveals the map "hex by hex and
  area by area". Free sandboxes are deleted after one month
  ([site](https://hexroll.app/)).
- **Chartopia** (linked subtables, CSV import, a Discord bot), **Perchance**
  (generators as plain text) and **Donjon** (free, including a five-room
  dungeon generator) are the common random table sources
  ([AlternativeTo](https://alternativeto.net/software/chartopia),
  [Donjon](https://donjon.bin.sh/)).

## 8. Dead or frozen

| Tool | State | Evidence |
| --- | --- | --- |
| Dungeon Ledger | Closed, all data deleted on 2026-11-15 | [privacy](https://dungeonledger.co.uk/privacy) |
| Worldspinner | The paid generator "has been replaced" by static atlas downloads of about 400 MB each. No campaign features | [site](https://www.worldspinner.com/fantasyWorldMaps.html) |
| Epic Words | The domain serves a gambling page | [site](https://www.epicwords.com/) (fetched November 2026) |
| Realm Works | Last build a 2018 beta. Whether it is still sold is unverified | [page](https://www.wolflair.com/realm-works/) |
| Fantasia Archive v1 | Maintenance only, v2 unreleased | Section 5 |
| Campfire Pro | Desktop app "Now retired" | [page](https://www.campfirewriting.com/pro) |
| kobold.club | Broke in late 2024, replaced by the Kobold+ fork | [MakeMythic](https://makemythic.com/blog/kobold-fight-club-alternatives/) |

## 9. What DMs and players say, 2024 to 2026

Main threads: D&D Beyond "Where do you keep your campaign notes"
([2024](https://www.dndbeyond.com/forums/dungeons-dragons-discussion/dungeon-masters-only/207991-where-do-you-keep-your-campaign-notes-info)),
EN World "Campaign Management Tools"
([2026](https://www.enworld.org/threads/campaign-management-tools.719275/)),
D&D Beyond "Note taking tips"
([2025](https://www.dndbeyond.com/forums/d-d-beyond-general/general-discussion/217673-note-taking-tips)),
and an EN World thread on ADHD and campaign notes
([thread](https://www.enworld.org/threads/for-those-of-you-with-adhd-how-do-you-organize-your-campaigns.702581/)).

- **Most recommended:** Obsidian, then OneNote, Google Docs, World Anvil,
  Kanka, LegendKeeper, Notion and paper. Vendor roundups in 2026 agree on
  four: World Anvil for big shared worlds, Kanka for the free tier,
  LegendKeeper for maps and Obsidian for local notes
  ([char-gen, vendor](https://char-gen.com/blogs/best-dnd-campaign-managers-ai-session-prep-2026)).
- **The usual setup is two tools:** a private one for the DM and a separate
  shared place for players, such as a second Obsidian vault, a Google Site,
  or Kanka chosen "simply because it was hosted and could be shared easily
  with the players". Scribe's single page with secrets inside removes this
  copying.
- **Players mostly skip shared notes.** "none of them would really use and
  add to a campaign manager themselves" (EN World, 2026). Of Discord recaps,
  "most of the players don't read them" (D&D Beyond, 2025). Where it works,
  players are rewarded: a West Marches chronicle where entries earn rewards,
  grouped by adventure rather than by place
  ([Largshire Bulletin](https://largshirebulletin.substack.com/p/west-marches-4-organisation)),
  and Inspiration or XP for the player who writes the recap
  ([thread](https://www.dndbeyond.com/forums/dungeons-dragons-discussion/dungeon-masters-only/20102-recaps-dm-or-player-campaign-notes-and-conveying)).
- **Accounts are a barrier.** Some players will not sign up for anything,
  and hard or slow tools "won't get used" (EN World, 2026). This is why World
  Anvil 1.5 dropped player accounts.
- **At the table** many DMs prep on a screen and run from paper or index
  cards. Laptops take space and form a wall. A phone notepad catches ideas.
  Players write "verb/noun bullet points" and find it "a struggle to balance
  Gameplay and Note Taking" (D&D Beyond, 2025).
- **ADHD DMs** say finding a note mid-session is too slow when players go
  off the path, and one "forgot to give a player key information".
- **Wishes:** player logs, player wiki edits, uploaded drawings, a map with
  info pins, per-player notes, co-DM editing, journals outside the tabletop,
  and entry dates that can be changed.
- **Complaints across tools:** subscriptions, lock-in, lost notes (a friend
  "lost three years of notes" in OneNote), and wiki syntax.
- **Safety:** no campaign notebook in any thread had safety tools built in.
  Separate tools fill it: [linesandveils.com](https://linesandveils.com/)
  (an anonymous group checklist with a summary), Mostly Magic (lines and
  veils on a player profile go to the GM, not other players,
  [page](https://mostlymagic.app/safety-tools/lines-and-veils)), and advice
  to collect them with a form that records no names, "never a shared
  document"
  ([Ardent Workshop](https://www.ardentworkshop.com/blog/how-to-run-a-session-zero/)).

## 10. Feature catalog

"How well" is a judgment from the sources above. Ratings: **Strong** means
complete and praised, **Basic** means present with clear limits, **Partial**
means present with known problems or only in a paid tier.

### Organization and page types

| Feature | Who has it | How well |
| --- | --- | --- |
| Fixed page types | Kanka (about 20 plus custom), World Anvil (28 templates), Fantasia Archive (20), Scabard (7), Dungeon Ledger (7) | Strong in Kanka and World Anvil, but both are called rigid. Seven types were enough in Dungeon Ledger |
| No types: a page is a tag | Campaign Logger | Basic. Fast to write, but typos make stray tags |
| Page tree with inherited visibility | LegendKeeper, Grimoire | Strong. Both added explicit inheritance rules in 2026 |
| Status flags such as dead or minor | Fantasia Archive (Dead, Minor, Finished), Grimoire (Hidden, Archived) | Basic and useful: a dead NPC reads as dead everywhere |
| Dashboards per role from filtered widgets | Kanka | Strong, but several dashboards are premium and widgets cannot be arranged on a phone |
| Named saved views | Alkemion, Kanka filters | Basic |
| A curated start page for players | World Anvil Primer | Basic |

### Linking and backlinks

| Feature | Who has it | How well |
| --- | --- | --- |
| Sigils that make typed stubs (`@` person, `#` place, `!` item) | Campaign Logger | Strong for speed, weak against typos |
| Create a page from a template inline (`@Name^`) | LegendKeeper | Strong |
| Proper-noun scan that offers new pages | Scabard | Basic, no autocomplete |
| Fuzzy, alias-aware linking | Infernote, Archivist, Scabard | Basic |
| Mentions sorted by date | Kanka 3.17 | Basic. Turns backlinks into an NPC's history |
| Field references listed apart from mentions | Kanka "Related elements" | Basic |
| Hidden link targets redacted | Kanka "Unknown", Chronica "Unavailable" (unverified), Notebook.ai "Private character", Grimoire hides the whole block | Grimoire is the strictest |
| Graph of links | Saga20, Dungeon Ledger, Kanka (premium), Loreforge, Alkemion boards | Basic |

### Session prep

| Feature | Who has it | How well |
| --- | --- | --- |
| Eight-step session template | Lazy GM's Resource Document (CC BY 4.0) | Strong and openly licensed |
| Dramatic question per scene, and "What the NPC knows" | Arcane Library format | Strong as a format, no tool |
| Scene pins on a map, and a board for play without maps | D&D Beyond Scene Prep | Basic, tied to its tabletop |
| Master plot and subplots | World Anvil | Partial, loops break it |
| Seeds widget and a weekly loop | Kanka | Basic |
| Beats checklist with featured entities | Loreforge | Basic |
| Promises, open questions, players owed a spotlight | StormScape Prep Plan (AI) | Unverified quality |
| Session planner of drag-and-drop modules | Infernote | Unverified (beta) |
| Prep that becomes the recap | TTRPG Manager | Basic |
| Boards as DM screens | LegendKeeper, Alkemion, World Anvil whiteboards | Strong in LegendKeeper |

### Live capture

| Feature | Who has it | How well |
| --- | --- | --- |
| A session log panel that becomes the report | World Anvil GM screen | Strong, but slow pages and no app |
| Quick jot on a hotkey | D&D Beyond (J key) | Basic. Only inside Maps, and entries cannot be re-dated |
| Short tagged entries with a session prefix | Campaign Logger | Strong on a laptop, weak on a phone |
| A log written by several players with roles (names, loot) | Dungeon Ledger | Basic (closed) |
| Player scrapbook during play | World Anvil | Basic |
| Dice and generator results into the log | Campaign Logger | Basic |
| Audio recording | Saga20, Archivist, StormScape | AI, out of scope for Scribe today |
| Shared counters | Dungeon Ledger kill counter, LegendKeeper meters | Basic |
| Player actions logged against a node | Alkemion | Planned |

### Recaps

| Feature | Who has it | How well |
| --- | --- | --- |
| Live log turned into a report | World Anvil | Strong |
| Player journal entry with an in-world date, linked to a session | World Anvil | Basic |
| Player-safe recap behind a rotating link, with a feedback form | Campaign Keeper | Basic |
| Printable handout with chosen sections | Archivist | Basic |
| Recap date moves the campaign date | Grimoire | Basic |
| Recap posted to Discord | Saga20, World Anvil webhook | Basic |
| Public body per page, share per log entry | Campaign Logger | Basic |

### Secrets and reveals

| Feature | Who has it | How well |
| --- | --- | --- |
| Share one block with chosen players | Saga20, TTRPG Manager | Strong in both |
| Player-written secret seen by the author and DMs | Saga20, Chronica "Personal Secrets" | Strong |
| Player note the DM cannot see | Obsidian Portal, TTRPG Manager "Only me", Archivist (vendor) | Strong |
| DM notes on a secret that stay hidden after reveal | World Anvil | Basic |
| Secret relationship between known entities | Scabard | Basic, unique |
| A page whose existence is hidden | Scabard, LegendKeeper, Saga20 | Strong |
| "Glimpse" level for unmet entries | Grimoire | New, unverified in use |
| Reveal merges the secret into the text | Saga20 | Strong |
| Preview as a player | Saga20, Kanka, LegendKeeper 0.21, maps in LegendKeeper | Strong |
| Explains why something is hidden | Kanka 4.0 | Strong |
| Audit log of visibility changes | Kanka | Partial, 3 days on free campaigns |
| Former members keep what they learned | World Anvil, by a convention | Basic |
| Title spoiler warning | TTRPG Manager docs | Advice only, no check |
| Secrets inbox with UNREAD markers | Obsidian Portal | Basic |
| Update silently, so no one is pinged | Scabard, Kanka stealth edit, World Anvil "schedule silently" | Basic |

### Player features

| Feature | Who has it | How well |
| --- | --- | --- |
| Claim a character, then edit it | Saga20, Archivist, Scabard | Strong |
| Notes anchored to a page | World Anvil Memories, Kanka articles | Basic |
| Shared player journal with an edit lock per entry | D&D Beyond | Basic |
| Add notes without edit rights on the page | Kanka | Strong |
| Party shop, loot transfer, wealth per player | Chronica, World Anvil party assets, Game Master 5e | Basic |
| Read without an account | World Anvil 1.5, Encounter+ codes, Saga20 and Archivist public pages | New in World Anvil, unverified in use |
| Questions answered only from notes the asker can read | Dungeon Ledger, Archivist `/askprivate` | AI |

### Quests and threads

| Feature | Who has it | How well |
| --- | --- | --- |
| Quest states | World Anvil (six states), Kanka (four, plus ten custom) | Strong |
| Quest given to one player or the party, with a quest giver | World Anvil 1.5.14 | New |
| Quest elements with a role | Kanka | Strong |
| Quest date shown on the calendar | Kanka | Basic |
| Suggested quest updates that need approval | Archivist | AI |

### Timelines and calendars

| Feature | Who has it | How well |
| --- | --- | --- |
| Timeline views (Gantt, list, calendar), lanes, merged timelines | LegendKeeper 0.17 | Strong |
| Timeline joined to a map | World Anvil Chronicles | Strong, paid |
| Lanes per character or faction | World Anvil, Campfire | Basic |
| Moons, seasons, weather, eras | Kanka, World Anvil, LegendKeeper | Kanka calls its own "the most complicated" feature |
| Date advances on its own each night | Kanka | Basic |
| Reminders hidden when their target is hidden | Kanka | Strong |
| In-world date tags that build a timeline | Campaign Logger `%` | Basic |
| In-world and real dates on each note | Infernote | Basic |

### Maps

| Feature | Who has it | How well |
| --- | --- | --- |
| Marker groups per audience, switched on by players | World Anvil | Strong, paid |
| Fog revealed by brush or polygon, pins hidden under fog | LegendKeeper (November 2026), Infernote | New |
| Layers that appear at a zoom level | LegendKeeper | Strong |
| Paths with distance and travel time | LegendKeeper, Kanka | Strong |
| Live cursors on maps | Kanka, LegendKeeper | Strong |
| Hiding a page hides its pins | Saga20 | Strong |
| Explored areas shown on a tile or hex map | Chronica, Hexroll | Basic |
| Pins that link to encounter pages | Scabard, Encounter+ | Basic |
| Signed URLs for map images | TTRPG Manager | Basic |

### Relationships and family trees

| Feature | Who has it | How well |
| --- | --- | --- |
| Family trees | World Anvil, Kanka (premium), Chronica (secret heirs), Scabard | Basic. World Anvil shows one marriage only |
| Relations with attitude, mirrored and private flags | Kanka | Strong |
| Scores between organizations | World Anvil diplomacy webs | Basic |
| Two-way fields with a note on each link | Fantasia Archive | Strong |
| Secret connections | Scabard | Basic |

### Stat blocks and encounter prep

| Feature | Who has it | How well |
| --- | --- | --- |
| Stat block library to copy from | World Anvil | Basic |
| Encounters with initiative and conditions | Chronica | Basic |
| 2024 XP budget | Kobold+ Fight Club, D&D Beyond Maps | Strong in Kobold+ |
| Initiative list players can see | Shieldmaiden | Strong |
| Bestiary entries revealed to players | Chronica | Basic |
| Meter blocks for hit points and pools | LegendKeeper | Basic |
| DC check in text | LegendKeeper | Basic |
| Dice with a hidden roll | World Anvil, LegendKeeper | Basic |

### Search

| Feature | Who has it | How well |
| --- | --- | --- |
| `⌘K`, full text, tag filter | LegendKeeper | Strong |
| Highlight the term on the result page | Kanka 3.15 | Basic |
| Tags combined with negation | Campaign Logger | Strong |
| Search filtered per viewer | Grimoire, hunter-read/grimoire | Strong |
| Map markers in search | World Anvil (August 2026) | Basic |
| Weak search | Kanka (complaint) | |

### Templates and custom fields

| Feature | Who has it | How well |
| --- | --- | --- |
| Writing prompts per template | World Anvil | Strong, praised |
| New pages inherit the template's visibility | LegendKeeper | Strong |
| Property kits and computed properties | Kanka | Strong |
| A custom field marked GM Secret | Grimoire | Basic |
| Custom statuses per type | Kanka 4.0 | Premium |
| Openly licensed prep templates | Lazy GM's Resource Document | Content only |

### Collaboration

| Feature | Who has it | How well |
| --- | --- | --- |
| Live co-editing with cursors | LegendKeeper, Kanka maps and whiteboards | Strong |
| Activity feed and chat with page cards | LegendKeeper 0.21 | New |
| Presence showing which note each person reads | Dungeon Ledger | Basic, opt-in |
| Roles such as Power Player and Assistant GM | Scabard | Basic |
| Viewer, commenter and editor roles | Campfire | Basic |
| Comments without edit rights | World Anvil (Scabard lacks it) | Basic |
| Edit lock per entry | D&D Beyond Player Journal | Basic |

### Sharing and publishing

| Feature | Who has it | How well |
| --- | --- | --- |
| Public read-only link that drops GM material, killed on unpublish | Archivist, LegendKeeper, Saga20 | Strong |
| Share link that can be rotated | Campaign Keeper, Alkemion, DnD Campaign Notes | Basic |
| Player wiki as one HTML file | Loreforge | Basic |
| Players see changes only when the author publishes | Campfire | Basic |
| Discord notice only to the page's audience | World Anvil | Basic, manual button |
| Password-protected pages | Notebook.ai, World Anvil (top tier) | Basic |

### Import and export

| Feature | Who has it | How well |
| --- | --- | --- |
| Export on every plan | LegendKeeper ("never ... behind a paywall"), Grimoire | Strong |
| Export only on paid plans, through Google Drive | World Anvil | Partial |
| Daily JSON or Markdown export | Kanka | Basic |
| Markdown with front matter | Dungeon Ledger | Basic (closed) |
| Obsidian vault with an option to flatten links | Archivist | Strong |
| Spoiler-free export | Fantasia Archive, Loreforge | Basic |
| Import from Obsidian, Google Docs, World Anvil | Saga20, LegendKeeper | Basic |
| CSV import | Kanka (paid) | Basic |
| Archived campaigns kept read-only | Archivist | Basic |

### Mobile and offline

| Feature | Who has it | How well |
| --- | --- | --- |
| Phone app | Saga20, Archivist, Encounter+, Game Master 5e, DnD Campaign Notes | Saga20 edits only online |
| Phone web layout with bottom bar and jump list | Kanka 4.0 | New |
| Offline edits merged later | LegendKeeper | Strong, with the datamining caveat |
| Fully offline on the device | Encounter+, Infernote, Loreforge | Strong, no sharing |
| None | World Anvil, Campaign Logger | |

### Safety tools

| Feature | Who has it | How well |
| --- | --- | --- |
| Built into a campaign manager | None found | Gap |
| Anonymous group checklist | linesandveils.com | Strong, separate site |
| Lines and veils on a player profile, seen only by the GM | Mostly Magic | Basic |
| Session zero checklist text | Lazy GM's Resource Document | Content only |
| Consent per player for recording | StormScape, Archivist | Basic |

### Accessibility

| Feature | Who has it | How well |
| --- | --- | --- |
| Screen reader work | Kanka 3.0 | Partial. The 3.9 editor launched without it |
| Image alt text | LegendKeeper 0.19 | Basic |
| Reduced-animation dice | LegendKeeper | Basic |
| Keyboard access | LegendKeeper | On the roadmap |
| Print layouts | Alkemion (20 themes), Sly Flourish two-column PDF | Basic |
| Light mode removed | World Anvil | A complaint in October 2026 |

## 11. New leak lessons

research.md lists leaks through backlinks, search, mention text, map pins,
link previews, exports, page source and overrides. These are new, and each
is a test case for Scribe's projection function.

1. **Aggregate views skip block filters.** Saga20's campaign journal shows
   players everything, private sessions included. Every view built from
   other content (journal, timeline, feed, digest, recap draft) must go
   through the same filter.
2. **Folders do not hide their contents.** Chronica's secret folder leaves a
   visible entity inside it in search and mentions. Inheritance has to be
   explicit and shown, as LegendKeeper and Grimoire now do.
3. **A visible block can name a hidden thing.** Grimoire now hides any block
   that mentions a hidden entity. Scribe renders such a link as plain text,
   so the name still shows. A warning to the DM is the fix (idea 3 below).
4. **Titles spoil.** TTRPG Manager warns that a visible title can name the
   villain. Scribe's alias titles help only if the DM is told.
5. **Counts leak.** Notebook.ai had to make association and timeline counts
   per viewer.
6. **Local caches leak.** LegendKeeper warns that offline sync lets a member
   "datamine their local database". Scribe's later offline reading must
   cache only the viewer's projection.
7. **A player's edit can delete what they cannot see.** LegendKeeper refuses
   such an edit. Obsidian Portal never solved it. Scribe's secret references
   in a party page need the same guard.
8. **Readers of a secret should not edit its audience.** In Obsidian Portal
   any reader can remove the GM from a player secret.
9. **Copies carry reveal state.** Chronica warns that duplicating copies it.
   A template or a cloned campaign must reset or ask.
10. **Empty headers leak.** World Anvil's Secrets tab is "visible to
    everyone" even when its contents are gated.
11. **Calendar items point at hidden pages.** Kanka hides a reminder whose
    target the viewer cannot see.
12. **Navigation is not access.** "a tidy sidebar isn't a security setting"
    (Kanka 4.0).
13. **Test as every visitor.** Notebook.ai requests every GET route as each
    kind of visitor. That fits beside Scribe's fast-check projection tests.
14. **Hosted services delete.** Dungeon Ledger deleted every campaign when it
    closed.

## 12. Top 15 ideas not yet in exploration.md section 5

Each idea was checked against section 5's first release, v1, later and
skipped lists.

1. **Session RSVP and attendance** (Chronica, TTRPG Manager polls, Campaign
   Keeper's login-free RSVP, Obsidian Portal's calendar). Scheduling is the
   first chore of every group, and attendance tells Scribe who was at the
   table. A player who missed a session can then get a "you missed this"
   recap, and the DM can see who heard a reveal.
2. **Safety tools at session zero** (linesandveils.com, Mostly Magic, Lazy
   GM's Resource Document). No campaign manager has them. Players submit
   lines and veils without names, update them privately later, and the DM
   and party see the combined list on the campaign home.
3. **Spoiler check before sharing** (Grimoire's mention rule, TTRPG
   Manager's title warning, Kanka 4.0's "why is this hidden"). Before a page
   or block goes to the party, flag every hidden page it names and any title
   that gives away a secret. DMs leak by accident far more often than through
   bugs.
4. **A start page for players** (World Anvil Primer, Sly Flourish's
   player-facing campaign guide). The DM pins a short list of pages new
   players read first, beside the house rules and the safety list. It fixes
   "no obvious starting page" and helps a player who joins mid-campaign.
5. **Party loot ledger** (Chronica shops and Transfer Item, World Anvil party
   assets, Dungeon Ledger shared inventory). Who carries what and how much
   gold the party has is the question players ask most, and today it lives
   in a spreadsheet or someone's memory.
6. **Open threads list that rolls forward** (StormScape's Prep Plan done by
   hand, Kanka seeds). Beside the secrets checklist: promises the DM made,
   open questions, and players owed a spotlight. Unresolved items carry to
   the next session's plan, as secrets already do.
7. **Player scribes** (Dungeon Ledger's co-written log, D&D Beyond's Player
   Journal, recap rewards in forum threads). Players add to the live log from
   their phones, a rotating recap writer is named on the session, and a flag
   records the Inspiration they earned. Rewards are what get players writing.
8. **Proper-noun pass after the session** (Scabard's Proper Noun Detector).
   Scan the log for capitalized names with no page and offer to create each
   as a stub, with nothing created until the DM accepts. It turns the messy
   live log into pages in a minute, with no AI.
9. **Appearances and "last seen"** (Kanka mentions sorted by date, Sly
   Flourish's Current and Past NPCs, Loreforge's featured entities). Each
   page lists the sessions that mention it, newest first. NPC lists split by
   recency. The DM finds who matters now, and the page doubles as the NPC's
   history.
10. **Roll tables in pages** (Alkemion, Chartopia, Campaign Logger
    generators). A table block of names or rumors that rolls with one tap and
    can send its result to the live log as a stub. research.md found a name
    list is one of the few things DMs use every week.
11. **Encounter block with the 2024 budget** (Kobold+ Fight Club, the 2024
    DMG). Pick SRD or custom creatures and a party, and see Low, Moderate or
    High as a ceiling. D&D Beyond's own builder is stuck on 2014 rules, and
    the block hands off to RaccoonVTT later.
12. **Table display** (World Anvil's Projector Table, Encounter+'s player
    screen, Foundry's Show Players). A read-only screen for a TV or tablet at
    an in-person table, where the DM pushes a handout, image or map. Most
    groups that play in person have a screen but no tabletop app.
13. **Built-in prep templates from openly licensed sources** (Lazy GM's
    Resource Document, CC BY 4.0, and the Arcane Library's scene shape). An
    eight-step session page, an NPC card with "What the NPC knows", and a
    scene with a dramatic question. A blank page is a known weight, and
    these are proven formats Scribe can ship with credit.
14. **Print a session sheet** (Sly Flourish's two-column binder PDF,
    Archivist handouts, Alkemion print preview). One page of prep, laid out
    to print, with DM-only content kept or left out by choice. Many DMs run
    from paper, and paper does not crash or run out of battery.
15. **Player access without a password** (World Anvil 1.5's account-free
    players, Encounter+ join codes, a LegendKeeper user's "my players refuse
    to make accounts"). A per-player sign-in link the DM can revoke, upgraded
    to a full account when the player wants one. Accounts are the most cited
    reason players never open shared notes.

Smaller ideas that did not make the list, all absent from section 5: quest
states with a quest giver (World Anvil), DM notes on a secret that stay
hidden after a reveal (World Anvil), secret relationships (Scabard), a
"former members" audience (World Anvil), silent edits (Scabard, Kanka),
meter and clock blocks (LegendKeeper), fog on region maps (LegendKeeper),
in-world and real dates on log entries (Infernote, Campaign Logger), and a
player-safe HTML export (Loreforge).
