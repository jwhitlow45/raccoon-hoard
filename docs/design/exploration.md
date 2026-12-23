# Exploration: a campaign notebook for DMs and players

Status: exploration, November 2026. Nothing here is built yet. The decisions
J has made, and the ones still open, are in [section 12](#12-decisions).

## What was asked

J asked: "Please do some exploratory work for creating the most feature full
but elegant to use with intuitive ui ux version of an application like
scribes blade which is an organizational tool for dnd dms. In particular I'd
love this to allow sign up from players and dms so the dm can have a public
version of notes for players and a private one. Player should also be able
to create public snd private notes etc, and everything should be organized
at a high level under campaigns. I'll let you pick the stack, but I'm biased
towards the same stack as raccoon vtt."

And: "Long tail ideal is to have dndbeyond sync for easy stat block import
and also be able to import scribe info into raccoon vtt so you could do
something like "place token from raccoon scribe" then import a stat block
into raccooon vtt directly but this is a ways off. The same baseline rules
regarding content should be followed as raccooon vtt. No ai art is a big
one."

## 1. Summary

1. **What it is.** A self-hosted campaign notebook: a wiki of people, places,
   factions, items and quests, a session log, and a tool for revealing
   secrets to players at the right moment. Every user has an account, and
   everything lives inside a campaign. ScribesBlade, the inspiration, is a
   single-user desktop app with no sharing, and among about 35 surveyed
   tools none is clearly self-hosted, open source and multi-user with
   per-player secrets, so that is the gap Hoard fills.
2. **The core is one visibility model**, applied to every page, secret,
   field, note, pin and log entry, and enforced on the server. A player's
   device receives only what that player may read. RaccoonVTT's journal
   already works this way (`shared/project.ts` in raccoon-vtt), so Hoard
   extends a pattern that is proven, rather than inventing one
   ([section 4](#4-the-visibility-model)).
3. **The DM's public and private versions live on one page.** A page the
   party can read holds secret blocks and secret field values that only the
   DM sees, and a page can show players a different name ("The
   Harbormaster") until the DM reveals the real one. **View as** shows the
   page exactly as a chosen player receives it.
4. **Players are first-class authors.** A player writes notes on any page
   they can read, and a personal journal, and picks who reads each one: only
   them, them and the DM, the party, or chosen players.
5. **Stack: RaccoonVTT's own**, so the two apps share code: Node 24,
   Fastify 5, React 19, Vite 8, Postgres 17, zod 4, zustand, pnpm and
   TypeScript 7. Hoard adds TipTap (ProseMirror) for rich text and Yjs for
   live co-editing ([section 7](#7-stack-and-architecture)).
6. **D&D Beyond.** D&D Beyond has no official API, and its monster data is
   reachable only with a user's login cookie, which its terms forbid and
   which would put the user's account at risk. Hoard ships the SRD 5.2.1
   monsters, a paste-a-stat-block parser, and RaccoonVTT's public character
   import, and stops there ([section 8](#8-dd-beyond-and-stat-blocks)).
7. **RaccoonVTT bridge.** Hoard stores stat blocks in RaccoonVTT's
   `StatBlock` shape from day one, so "Place from Raccoon Hoard" later is a
   fetch and a token, not a conversion ([section 9](#9-the-raccoonvtt-bridge)).
8. **Look.** Three styles are drawn on a style canvas for J to choose from
   ([section 10](#10-look)).
9. **Rules.** RaccoonVTT's license and content rules are imported: AGPL-3.0,
   the DCO, openly licensed and credited art only, no AI-generated art, and
   SRD 5.2.1 as the only game content ([section 11](#11-content-and-licensing)).

## 2. Research

The full survey, with sources, is in [research.md](research.md).

- **ScribesBlade is a desktop app**, not a web app: offline, no account, a
  world kept as plain files, $47 once, by a one-person studio, 1.0 in July
  2026. It has no player accounts, permissions or sharing. Its whole
  visibility model is a line for what the players know and a line for what
  only the DM knows on each element. Its strengths are fast `@` linking that
  creates elements, a session lane, a timeline, map pins and plain files the
  DM owns. Hoard keeps those and adds the multi-user half ScribesBlade does
  not have.
- **The niche is open, with one tool to check.** No surveyed tool is
  clearly self-hosted, open source and multi-user with per-block and
  per-player visibility. Kanka self-hosts under the Commons Clause with no
  support, and Fantasia Archive is single-user. Dungeon Ledger, the closest
  web analog, closed on 2026-11-15 and deleted every campaign. Hosted tools
  now offer per-player secrets (Saga20, TTRPG Manager), and hunter-read's
  Grimoire (GPL-3.0, Docker) needs a closer look before the project claims
  to be the only open one ([research-managers.md](research-managers.md)).
- **What others do well:** inline secret blocks with a reveal button
  (Foundry, LegendKeeper), reveals to chosen players (World Anvil, Obsidian
  Portal), View as a member (Kanka), creating a page from a mention (Kanka,
  ScribesBlade), and server-side filtering that turns a link to a hidden
  page into plain text (Dungeon Ledger, Obsidian's Player Facing Notes).
- **Where they leak:** backlinks ("Mentioned In" in LegendKeeper until a
  fix), search, link previews, map pins, exports, page source when secrets
  are hidden by CSS, and co-author overrides (World Anvil's Open Secrets).
- **What weighs them down:** setup before the first note, feature tiers,
  four layers of visibility settings (Kanka), plugin stacks, slow loads at
  the table, and lost work.
- **What DMs use every week** is small: a prep page, NPC and PC lists, a
  secrets and clues checklist that rolls forward, and a list of names for
  improvised NPCs.
- **Gaps nobody fills:** quick capture and reading on a phone, a capture
  inbox to tidy after the session, a per-note choice of who reads a
  player's note, a record of who knows what, and a player's own view of
  "what my character knows".

## 3. Core concepts

| Concept | What it is |
| --- | --- |
| Account | A person, with an email, a display name and a password (later a passkey or Discord sign-in). One account can be a DM in one campaign and a player in another. |
| Campaign | The top-level container. Everything else belongs to exactly one campaign. |
| Member | An account's place in a campaign, with a role: **DM** (more than one is allowed, for co-DMs), **Player**, or **Viewer** (reads what the party reads, writes nothing). A player member can link to their character's page. |
| Page | Everything is a page with a type: Person, Place, Faction, Item, Quest, Session, Lore, Creature, Character, Handout or Map. The type adds fields and a place in the index, not a new kind of screen. Custom types come later. |
| Field | A typed property of a page (text, link to another page, number, date, choice). A field can hold a separate DM-only true value. |
| Secret | A block inside a page with its own, narrower audience. |
| Audience | Who can read something: the author alone, the DMs, the party, or chosen members. |
| Reveal | Widening an audience, recorded with the time and the session it happened in. |
| Note | Text a member attaches to a page, with an audience the author picks. |
| Session | A dated page with a plan, a live log and a recap. |

## 4. The visibility model

### Who sees what by default

| Content | DM | Player who wrote it | Other players |
| --- | --- | --- | --- |
| DM page marked DM only | Yes | | No |
| DM page shared with the party | Yes | | Yes, without its secrets |
| Secret block, DM only | Yes | | No |
| Secret block revealed to Bree | Yes | | Only Bree |
| Player note, "only me" | See [question 2](#12-open-questions) | Yes | No |
| Player note, "me and the DM" | Yes | Yes | No |
| Player note, "party" | Yes | Yes | Yes |
| Session log entry marked DM only | Yes | | No |

### Rules

1. **The server filters, the device never hides.** Every read and every live
   update goes through one projection function per viewer, as in
   RaccoonVTT. Nothing a viewer may not read leaves the server, so the
   browser's developer tools show nothing extra.
2. **Secrets are stored apart from the page body.** A secret block is its own
   row with its own audience, and it keeps its place in the page as a Yjs
   relative position on that row. The co-edited body carries no marker at
   all, so a reader's device cannot tell that a secret exists, where it sits
   or how many there are. Devices that may read the secret place it in the
   page from that position. A reveal is one row update rather than a rewrite
   of the page, and a DM's cursor inside a secret is shared only with its
   readers.
3. **Alias names and true values.** A page can show players a different
   title, and a field can show players one value and the DM another. A
   reveal swaps them in for its audience.
4. **A hidden page does not exist for a player.** A link to it renders as
   plain text, and it is left out of search, backlinks, mention suggestions,
   index counts, tags, activity, notifications, history, exports and
   printouts. URLs carry ids, not titles.
5. **Images follow their page.** An uploaded image is served only to a viewer
   who can read a page or block that uses it, as RaccoonVTT serves only a
   viewer's visible assets.
6. **History is per audience.** A player sees the history of their own and
   party pages, never of a DM page, since an old revision may hold text the
   DM later moved into a secret.
7. **View as is the real projection.** The preview renders through the same
   server path as the player's own device, so the preview is exactly what
   the player receives.
8. **Reveals are visible events.** A player's home shows what is new to them
   since the last session, and a live reveal arrives with a notice.
9. **Tested like RaccoonVTT's fog.** Property tests (fast-check) build random
   campaigns and check that no projection ever carries a page, secret, field
   value, link, count or image outside the viewer's audience.

## 5. Features

The full list, sorted into MVP, v1, Later and Skip from all three surveys, is
[mvp.md](mvp.md), and it replaces the tiers below where they differ. This
section keeps the first sketch.

### First release

- **Accounts.** Sign up, sign in, sign out, change password. The server's
  owner sets sign-up to open, invite only or closed. A forgotten password is
  reset by email when the server has SMTP settings, and by the owner's admin
  command otherwise.
- **Campaigns.** Create, rename, archive. Invite by link or code, with the
  role set in the invite. Leave, remove a member, hand the campaign to
  another DM.
- **Pages.** Types and fields, a rich text editor (headings, lists, quotes,
  checklists, tables, links, images), a slash menu, `@` mentions and `[[`
  links, backlinks, and a preview on hover. Pin and favorite pages.
- **Safe defaults for who sees what.** A DM's new page starts as "only
  you", and a player's new note as "only me", so nothing is shared by
  accident. The audience picker remembers each person's last choice for
  notes, and every block and note shows its audience in words beside its
  color.
- **Linking that keeps up with play.** Typing `@` and a name that has no
  page yet creates a stub page of the right type. Names match regardless of
  case, accents and apostrophes, a rename updates every link, and a page
  lists the unlinked mentions of its name with one-tap linking.
- **Secrets and reveals.** Secret blocks, alias names, DM-only field values,
  Reveal to the party or to chosen players, and View as. Each secret keeps
  its reveal history, and **Who knows what** lists, per player, everything
  revealed to them.
- **Player notes.** Notes on any readable page, a personal journal, and
  party pages that every player can edit. Who may read a note is set apart
  from who may edit it.
- **Sessions.** A lane of played, current and upcoming sessions. Each has a
  plan, a live log built for a phone (one field, `@` to link, a chip to mark
  an entry DM only), and a recap drafted from the log. Any log entry can be
  turned into a page after the session, so the log doubles as a capture
  inbox.
- **Secrets and clues.** The session plan holds a checklist of secrets,
  maps and handouts to reveal. Each reveals with one tap during play, and
  whatever stays unrevealed rolls forward to the next session's plan.
- **Search.** Full text across everything the viewer may read, and a
  `⌘K` quick switcher.
- **Home.** For the DM: the next session, recent changes and open quests.
  For a player: what was revealed to them since the last session, the last
  recap, people they've met, places they've been and active quests, so a
  player starts from their character's view, not the DM's filing.
- **Trash and autosave.** Every edit saves as it is typed, and a deleted
  page waits 30 days in the trash.
- **Live co-editing.** Several people edit a page they may edit at once, with
  each person's cursor and name shown. A secret block is its own document,
  so it syncs only to devices allowed to read it, and a member who may only
  read a page receives updates but cannot send them.
- **Bestiary.** The SRD 5.2.1 monsters built in, custom stat blocks, and the
  paste-a-stat-block parser from RaccoonVTT.
- **Your data is yours, on any server.** J: "each campaign should support a
  data export so people own their data even if on an instance they don't
  run themselves". Every campaign exports, and the export imports into any
  other Hoard server, so nobody depends on whoever runs their server.
  - **A DM's export** holds the whole campaign: pages, fields, secrets with
    their audiences and reveal history, sessions and logs, notes the DM may
    read, stat blocks and images. Players' "only me" notes are never in it.
  - **A player's export** holds what that player can read, plus all of
    their own notes, "only me" included. An account's export gathers every
    campaign it belongs to.
  - **The format** is a zip with a versioned, documented JSON file, a
    Markdown copy of every page readable in Obsidian, and the images. Older
    exports keep importing after the format changes, through migration steps
    as RaccoonVTT's room format has.
  - **Import** creates a new campaign owned by the person importing. Members
    come across as placeholders with their names, and the DM invites each
    real person to take over their placeholder, so reveals and authorship
    survive the move. Imported images are processed again as untrusted
    uploads. As in RaccoonVTT's room import (`server/rooms/importRoom.ts`),
    the reader counts entries and their inflated bytes while it reads them,
    since a zip's own size fields can lie, and checks every limit before
    anything is written. A Markdown folder or Obsidian vault imports too, as
    pages.
  - Round-trip tests check that export, then import, then export again gives
    the same campaign.
- **Phones first.** The same layout rules as RaccoonVTT: 44 px touch
  targets, 16 px inputs, installable web app, light and dark themes, the
  OS's reduced motion setting respected.
- **Self-hosting.** A Docker image, compose with the egress proxy, and a
  nightly backup, taken from RaccoonVTT's operations setup.

### v1

- A quest board, an in-game calendar and timeline (RaccoonVTT's
  `shared/calendar.ts`), and maps with pins, each pin with its own audience.
- Handouts, images and PDFs, revealed like secrets.
- Public character import from a D&D Beyond link, as RaccoonVTT does it, with
  the server's switch to turn it off.
- Inline dice in notes and stat blocks (`1d20+5` becomes a roll), from
  RaccoonVTT's dice code.
- **Ask the DM**: a private thread between one player and the DM, attached to
  a page.
- Templates per type, custom fields and custom types. Relationship fields
  that fill in both pages (a member of a faction appears on the faction).
- Version history.
- Completing a session advances the in-world date.
- In-app notifications, and an optional email digest.
- Passkeys, and Sign in with Discord when the server's owner sets it up.
- A read-only share link for the party's view of a campaign.

### Later

- The RaccoonVTT bridge ([section 9](#9-the-raccoonvtt-bridge)).
- Session events from RaccoonVTT (fights, notable rolls, handouts shown)
  written into the session log.
- A browser extension that reads a stat block from a D&D Beyond page the user
  already has open, for review in the paste box
  ([section 8](#8-dd-beyond-and-stat-blocks) explains the risk).
- The desktop app, reusing RaccoonVTT's Electron runtime.
- Reading recently opened pages without a connection.
- Import from an Obsidian vault and other tools' exports.
- A relationship graph of people, places and factions, drawn from the
  relationship fields.
- Resetting a campaign's reveals, to run the same campaign for a new group.

### Skipped

- **AI-generated art, and image generation of any kind.** Project rule.
- **Content from outside the SRD.** The official books are not openly
  licensed. Groups enter what they own in their own campaigns.
- **D&D Beyond sync with an account cookie.** It breaks D&D Beyond's terms
  and makes a Hoard server hold a full login to the user's account.
- **Maps with tokens, initiative and combat.** That is RaccoonVTT's job.
  Hoard hands off to it.
- **A character sheet builder.** D&D Beyond does this well, as RaccoonVTT's
  roadmap says too.
- **Plugins and scripting.** Features are built in, so every campaign works
  the same way.

## 6. Experience principles

1. **Capture in two seconds.** During play the DM logs from a phone in one
   field, links with `@`, and marks an entry DM only with one chip. Tidying
   happens after the session, from the log.
2. **Secrets live where they belong.** The truth about an NPC sits on that
   NPC's page, not in a separate DM notebook, so the DM keeps one page per
   thing.
3. **The preview is the truth.** View as uses the server's projection.
4. **Everything is a page.** Types add fields, never new screens to learn.
5. **Nothing to set up first.** A new campaign asks for a name. Types, fields
   and templates appear when someone uses them.
6. **Players see what changed for them.** Their home opens on new reveals and
   the last recap.
7. **Keyboard on a laptop, thumbs on a phone.** `⌘K` and the slash menu on
   one, a bottom bar and big targets on the other.
8. **RaccoonVTT's accessibility rules.** 4.5:1 text contrast, icons and color
   together, never color alone, reduced motion respected.

### Key flows

1. **Start a campaign.** The DM signs up, creates a campaign and copies an
   invite link. A player opens it, signs up or signs in, and lands on the
   campaign's home.
2. **Run a session.** The DM opens the session, logs as play goes, and taps
   Reveal on queued secrets. Each player's device shows the reveal at once.
3. **Wrap up.** The DM turns the log into a recap, which drops the DM-only
   entries, edits it and shares it with the party.
4. **Take player notes.** A player opens an NPC page, writes a note and picks
   who reads it.

## 7. Stack and architecture

J's default for a new web app is Next.js.
Hoard should use RaccoonVTT's stack instead. Its value comes from sharing
code with RaccoonVTT: the auth and security modules, the asset pipeline,
the stat block types and parser, the SRD data, the D&D Beyond reader, dice,
the calendar, and the Docker, backup and desktop setup. The live
co-editing server also sits naturally beside Fastify's WebSocket. Next.js
would add a second server model with nothing to share.

| Part | Choice | Notes |
| --- | --- | --- |
| Runtime | Node 24, TypeScript run by type stripping | `tsc --noEmit` with TypeScript 7 as the typechecker |
| Server | Fastify 5 with `@fastify/websocket`, `cookie`, `rate-limit`, `static` | One process serves the app, the JSON API and the WebSocket, as in RaccoonVTT |
| Client | React 19, Vite 8, zustand | Inline styles from a `theme.ts`, as in RaccoonVTT |
| Validation | zod 4, shared by client and server | |
| Database | Postgres 17 with `pg` and a self-applying `db/schema.sql` | Relational tables, not RaccoonVTT's one jsonb snapshot per room, because Hoard filters rows per viewer, searches and builds backlinks across thousands of pages |
| Search | Postgres full text search, one GIN index whose keys each start with their entry's audience | Indexed per audience, so a search never matches text the viewer cannot read and reads only its viewer's entries ([m8-search.md](m8-search.md)) |
| Editor | TipTap 3 (MIT) on ProseMirror (MIT) | Custom nodes for secret blocks, mentions, dice and stat blocks. TipTap's paid extensions are not used |
| Co-editing | Yjs (MIT) with `y-prosemirror` | One document per page body and one per secret block, so a connection only syncs documents its viewer may read. The body holds no marker of a secret ([section 4](#4-the-visibility-model), rule 2) |
| Auth | RaccoonVTT's `tokens.ts`, `passwords.ts`, `SlowLimits`, `security.ts` plus a `users` table | Hashed session tokens in a `__Host-` cookie, argon2id, CSRF by Sec-Fetch-Site and Origin, strict CSP. SMTP through nodemailer (MIT-0) when configured |
| Images | RaccoonVTT's `sharp` pipeline | WebP variants, kept once per budget by their hash and named by each image's random ID ([D-261208-128](m4b-images.md#15-decisions)). JPEG, PNG, WebP and GIF, recognized by their first bytes in place of `file-type` ([D-261208-144](m4b-images.md#15-decisions)) |
| Icons | Lucide (ISC) path data, as RaccoonVTT does, and game-icons.net for game concepts | Credited in CREDITS.md |
| Tests | `node --test`, fast-check, integration tests on Postgres, playwright-core | Same layout and names as RaccoonVTT |
| Operations | Dockerfile, compose with squid egress, nightly backup, self-host compose | Copied from RaccoonVTT and renamed |

### Main tables

`users`, `auth_sessions`, `campaigns`, `members` (campaign, user, role),
`pages` (campaign, type, title, alias title, author, audience, body, fields),
`secrets` (page, body, audience, revealed at, revealed in session),
`audience_members`, `links` (for backlinks, kept per source block so a link
inside a secret stays secret), `notes`, `log_entries`, `reveals`,
`stat_blocks` (RaccoonVTT's `StatBlock` shape, as jsonb), `assets`.

### Sharing code with RaccoonVTT

Start by copying the few modules Hoard needs, each with a comment naming
the raccoon-vtt commit it came from, and a test that pins the `StatBlock`
schema to RaccoonVTT's. Both projects are J's and AGPL-3.0, so copying is
fine. When the bridge is built, move the shared parts (stat block schema,
SRD data and notice, parser, D&D Beyond reader, dice, calendar) into one
package both apps depend on.

## 8. D&D Beyond and stat blocks

Findings, with sources in [research.md](research.md#dd-beyond):

- D&D Beyond has **no official public API**, and former staff have refused
  exceptions for side projects.
- RaccoonVTT's character import calls the **unofficial** character-service
  v5 endpoint for **public characters only**, with no cookie, a fixed URL,
  hourly budgets, no cache and no prose read, and the server's owner can
  turn it off (raccoon-vtt `server/http/ddbImport.ts`). A 2020 staff post
  said D&D Beyond would not block that endpoint. It is still a gray area
  under their terms (sections 5.2 V and VI) and it can break without notice.
- **Monsters**, including a user's own homebrew, are reachable only by
  trading the user's `CobaltSession` cookie for a token. That cookie is a
  full login to their D&D Beyond account, and the terms forbid reaching
  non-public servers.

What Hoard does:

1. **First release:** the SRD 5.2.1 monsters from RaccoonVTT's
   `shared/srd/monsters.json`, with the exact CC BY 4.0 notice, and the
   paste parser (raccoon-vtt `client/features/monsters/parse.ts`), which
   reads the 2024 and 2014 layouts. A DM pastes a block from a book or page
   they own into their own campaign. Pasted official text stays out of any
   public share link.
2. **v1:** public character import by link, ported from RaccoonVTT with all
   of its limits, labeled best effort, and the paste-JSON fallback beside it.
3. **Later, if wanted:** a browser extension that reads the stat block on a
   D&D Beyond page the user has open, in the way Beyond20 does, and fills
   the paste box for review. It makes no extra requests and holds no
   credentials. The terms name "mods" and "extraction tools", so this
   carries some risk even though such tools have been tolerated for years.
4. **Never:** asking for the D&D Beyond cookie, a hosted library of non-SRD
   monsters, or bulk sync of books.
5. **The only route to real sync** is written permission from Wizards. Their
   terms invite requests.

### Other editions and game systems

J: "we'll probably want to think about supporting 2014 and also other
common rpgs going forward (though I think the generic organization of info
will support most as is as that's the core offering just the stat blocks
are implicated I think but up to you to figure out)".

Pages, fields, secrets, reveals, sessions, notes, maps and search know
nothing about any game, so they serve every system as they are. What
depends on the system is narrow:

| Part | Depends on the system because |
| --- | --- |
| Stat blocks | Their fields and layout differ: a 5e block, a Pathfinder 2e creature, a Daggerheart adversary |
| Built-in content | Each system has its own open rules text, or none |
| The paste parser | It reads one system's printed layout |
| Inline dice | Most rolls are `NdM + K`. Some systems add their own: percentile rolls under a skill, Daggerheart's Hope and Fear dice, Pathfinder's degrees of success |
| Page types and field templates | A Daggerheart campaign may want a Domain type, a Call of Cthulhu one a Mythos tome |
| The RaccoonVTT bridge | RaccoonVTT runs D&D 5e only |

The design:

1. **A campaign names its system**: D&D 2024 (the default), D&D 2014, or
   Other. The system sets the default page types and field templates, which
   built-in content is offered, and how stat blocks are shown and parsed.
   Changing it later keeps every page.
2. **Every stored stat block carries its system and a schema version**, for
   example `dnd5e` with the 2024 or 2014 layout. RaccoonVTT's `StatBlock`
   shape is the `dnd5e` schema, so the bridge reads it without conversion.
3. **D&D 2014 is a layout of the same `dnd5e` schema.** The 2014 and 2024
   blocks hold the same fields, and differ in how saves, initiative and
   Challenge are printed. RaccoonVTT's parser already reads both. The 2014
   monsters can ship too: SRD 5.1 has been under CC BY 4.0 since 27 January
   2023, with its own notice.
4. **Every other system starts with a generic stat block**: a title, a
   subtitle, labeled values (HP, Defense, Speed, anything), and sections of
   named entries with inline dice. It holds any game's creature without
   shipping that game's text, and the group types or pastes their own.
5. **A system gets its own schema, parser and built-in content only when it
   has open rules text** under a license the project accepts (CC0, CC BY,
   CC BY-SA, or a review of ORC first). Systems are built into the app, not
   plugins, as RaccoonVTT does it.
6. **Known licenses**, to recheck before any work: Pathfinder 2e Remaster is
   under the ORC license, but it has no plain SRD and the status of the
   Archives of Nethys text is disputed, so it needs a careful review.
   Daggerheart's SRD is under the Darrington Press Community Gaming License,
   custom terms with an indemnity clause that do not plainly cover apps, so
   it fails the project's license rule and ships nothing. Call of Cthulhu
   has no open rules text. Generic stat blocks still serve all three.
7. **In raccoon-core**, rules code is grouped by system (`rules/dnd5e/` for
   both 5e layouts), so a second system adds a folder and changes nothing
   else.

## 9. The RaccoonVTT bridge

1. **One format.** Hoard stores stat blocks in RaccoonVTT's `StatBlock`
   shape (raccoon-vtt `shared/model.ts`, validated by `statBlockFields` in
   `shared/protocol.ts`) and keeps SRD creatures by `srdId`.
2. **File handoff.** Hoard exports a creature as a JSON file, and
   RaccoonVTT's monster editor imports it. No network, nothing to configure.
3. **Linked campaign.** The DM links a RaccoonVTT room to a Hoard campaign
   with a read-only token scoped to that campaign. **Place from Raccoon
   Hoard** in the token picker lists the campaign's creatures and NPCs with
   their stat blocks and portraits. RaccoonVTT's server fetches the chosen
   one, and its client then sends the usual `monster.create` and token ops,
   as the D&D Beyond import does. RaccoonVTT needs three changes for this:
   Hoard's host on the strict egress list, a dispatcher that may reach a
   Hoard on the same machine or network (the egress proxy refuses private
   addresses today), and nothing in its CSP, since the fetch is
   server-side.
4. **Later, both ways.** Handouts and journal pages move between the two, and
   session events flow into Hoard's log.

## 10. Look

The style canvas (the private claude.ai artifact "Raccoon Hoard styles")
draws each style twice: an NPC page on a laptop, with a working View as
switch (DM, Bree, Party), and the live session log on a phone. The content is
the same in all three, so only the look differs.

| Style | Look | Strength | Cost |
| --- | --- | --- | --- |
| A. Field Journal | Warm paper, deep ink, Newsreader serif for writing and Inter for controls, a wax-red dashed seal on secrets | Best for long reading and writing, and reads as a DM's notebook | Furthest from RaccoonVTT. A dark theme needs its own design |
| B. Den | RaccoonVTT's own tokens: charcoal, crest yellow for actions, Inter, amber dashed secrets | The two apps feel like one product, and the tokens, light theme and contrast rules already exist | Dark-first suits play at a dim table more than long writing sessions |
| C. Atlas | White and cool grey, IBM Plex Sans and Mono, color-coded page types, dark redaction bars for secrets | Fast to scan, and keyboard-first, like a modern productivity tool | The least D&D in feel. Type colors need care to stay readable |

### Decision

J chose B's look with C's layout and features: "I like the style of b but
please include the layout and features of c as the tabbed views of info
look great." The canvas's second page, "Den look, Atlas layout", draws it:

- **Look from Den.** RaccoonVTT's tokens (`client/lib/theme.ts`): charcoal
  surfaces, Inter, crest yellow `#f7df00` for actions and the current
  selection, cream `#ffe8a3` for links, amber dashed blocks for DM-only
  secrets and blue dashed blocks for content shared with one player.
  RaccoonVTT's light theme comes with the tokens.
- **Layout from Atlas.** A sidebar index with a colored mark and a count per
  page type, a tab row under each page's title (a person has Overview, Stat
  block, Notes, Relations and History), a properties panel on the right with
  backlinks and unlinked mentions, a `⌘K` jump box, and monospace for times,
  counts and modifiers.
- **Type colors** are picked for the dark surfaces and always sit beside the
  type's name, never alone.
- **Session pages** use the same pattern: a lane of played, current and
  planned sessions, then Plan, Log, Reveal and Recap tabs, and a side panel
  with who is at the table, the campaign's lines and veils, open threads and
  End session.
- **Phones** get the tabs too. The DM's live session has Log, Plan, Reveal
  and People, with quick chips (DM only, Loot, New person, Name idea) under
  the log field. A player's home opens on what is new for them, the last
  recap, people they've met and active quests.

## 11. Content and licensing

Imported from RaccoonVTT into this repository:

- [LICENSE](../../LICENSE): AGPL-3.0-only, the same text.
- [CONTRIBUTING.md](../../CONTRIBUTING.md): the DCO 1.1, tests with every
  change, Conventional Commits, and the art and game content rules.
- [CREDITS.md](../../CREDITS.md): every shipped image, icon, font and text,
  with its author, license and source, and none of it AI generated.
- [CODE_OF_CONDUCT.md](../../CODE_OF_CONDUCT.md): Contributor Covenant 2.1.
- [GOVERNANCE.md](../../GOVERNANCE.md): the single-maintainer model.

Still to bring over once the GitHub repository exists: SECURITY.md, the pull
request and issue templates, the SRD notice (`shared/srd/NOTICE.md`, with
its test), and the credits test that fails when a shipped file is missing
from CREDITS.md.

## 12. Decisions

J's answers on 2026-11-29:

1. **Hosting.** Self-hosted software, built the way RaccoonVTT is, with no
   hosted service. J will later run a demo server for each app on the
   project's domain ([section 14](#14-demo-servers)).
2. **Player privacy.** "Only me" means the player alone, never the DM. "Me
   and the DM" is the shared choice.
3. **No AI text features**, such as a recap written from the log, on top of
   no AI art. The recap is drafted by copying the party-visible log entries
   in order, for the DM to edit.
4. **Live co-editing ships in the first release.**
5. **Style:** B's look with C's layout ([section 10](#10-look)).
6. **Name: Raccoon Hoard** ([section 13](#13-names)).
7. **Game systems.** D&D 2024 first, with 2014 and other common RPGs
   planned ([Other editions and game systems](#other-editions-and-game-systems)).
8. **Data ownership.** Every campaign exports and imports, for DMs and for
   players, on any server ([section 5](#5-features)).

## 13. Names

J chose **Raccoon Hoard**: raccoons hoard shiny things, DMs hoard lore, and
dragons hoard treasure. The repository is `raccoon-hoard`. In prose the app
is "Raccoon Hoard", beside "RaccoonVTT". A web search on 2026-11-28 found
no product by that name, which is not a trademark search, so a trademark
check is worth doing before the repository goes public.

The other names considered were Raccoon Scribe (the working name), Raccoon
Trove, Raccoon Ledger (close to Dungeon Ledger, a similar tool) and Raccoon
Codex (now also suggests OpenAI's coding tool).

## 14. Demo servers

J: "build this intending it to be self hosted as raccoon vtt is built, but
I'm going to eventually want demo's for both". Earlier: the demo runs "at a
bespoke domain", and it is not a public service.

Hoard is built as self-hosted software, the same way RaccoonVTT is. Every
server is invite only by default, and nothing in the app is built for
strangers. A demo is a server started in a **demo mode**, run by J for
each app on the project's domain:

- **Nothing personal is kept.** Demo mode turns sign-up, email and invites
  off. A visitor gets a temporary demo account with no email or password,
  held by a session cookie, and chooses to look around as the DM or as a
  player of the demo campaign.
- **Everything resets on a schedule**, nightly by default, back to the demo
  campaign: invented content and SRD material, with no third-party art. A
  banner says when the next reset is.
- **Risky features are off**: uploads beyond a small size, outbound fetches
  such as the D&D Beyond import, share links and the RaccoonVTT link.
- **The usual protections stay on**: rate limits, the egress proxy, CSP and
  the rest of the assurance case. Logs keep no note text.

The same demo campaign ships with every server, so any user can open or
copy it to see the features filled in. Demo mode is a setting of the normal
server, not a second build, so the demo always runs the release people
install.

RaccoonVTT will want the same mode. The banner, the reset schedule and the
temporary demo accounts are candidates for raccoon-core, and the
RaccoonVTT agent decides how its side looks.

The demo needs no terms of use or privacy policy beyond a short note on the
banner's page about the session cookie and IP-based rate limits, since it
keeps nothing personal. That changes if a demo ever keeps accounts.
