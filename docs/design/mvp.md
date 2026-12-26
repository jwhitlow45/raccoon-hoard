# Raccoon Hoard feature set

A self-hosted campaign notebook for D&D groups playing the 2024 rules, and a sibling of RaccoonVTT. Each campaign holds a wiki of people, places, factions, items and quests, a lane of sessions with a plan, a live log and a recap, and the secrets a DM reveals to the party or to chosen players when the story reaches them. Every member signs in with an account and has a role, and the server sends each person's device only what that person may read. Phones come first, and it also works on tablets and laptops. One server hosts many campaigns behind an HTTPS reverse proxy or tunnel. Maps with tokens, initiative and dice everyone sees stay in RaccoonVTT, and Hoard hands creatures over to it (section 20).

This list comes from research into ScribesBlade, World Anvil, Kanka, LegendKeeper, Obsidian Portal, Chronica, Scabard, Campaign Logger, Saga20, Archivist, Grimoire, TTRPG Manager, Dungeon Ledger, Notebook.ai, Fantasia Archive, Alkemion Studio, Infernote and Loreforge, the journals of Foundry VTT (with Monk's Enhanced Journal, Gremlim's Quest Log, Calendaria, Red Book and Sephral's modules), Roll20, Fantasy Grounds, Alchemy, Shard, Quest Portal and Owlbear Rodeo, D&D Beyond's Journals and Scene Prep, Obsidian with its TTRPG plugins, Notion and OneNote setups, EncounterPlus, MythForge and Campaign Codex for iPad, Kobold+ Fight Club, Sly Flourish's Lazy GM's Resource Document, the Arcane Library's adventure format, SessionRoll's session template, and the safety tools linesandveils.com, Deck of Player Safety and TiltTek's table-safety. The sources are in [research.md](research.md), [research-managers.md](research-managers.md) and [research-notes-vtt.md](research-notes-vtt.md). Ideas are borrowed, never code. This list replaces the tiers in [exploration.md section 5](exploration.md#5-features), and an item that moved from there says why.

Tiers:

- **MVP**: needed for a group's first real campaign on a self-hosted server.
- **v1**: high value, built right after the MVP works at a real table.
- **Later**: worth doing once the core is solid.
- **Skip**: not planned. The reason is in section 22.

## 1. Accounts, campaigns and security

**MVP**

- An account is an email address, a display name and a password. One account can be the DM of one campaign and a player in another. Other members see the display name, never the address.
- Sign up, sign in, sign out, and change the password or the email address ([D-261129-14](m1-accounts.md#14-decisions)).
  - A password is 15 to 128 characters, with no rules about character classes. The form suggests a generated passphrase, and a password on the bundled common-password list is refused.
  - Sign-in, sign-up and **Forgot password** answer the same whether or not an address has an account.
  - Sign-in failures are limited per address. An account under attack asks for a Turnstile check when the server has Turnstile, and is never locked.
- Sign-up is invite only by default. A person signs up from a campaign invite, or from a sign-up invite that the server's owner makes with an admin command. The owner can switch sign-up to open, which needs SMTP, or to closed.
  - Closed means only the owner's sign-up invites make accounts, and campaign invites take existing accounts only ([D-261129-13](m1-accounts.md#14-decisions)).
  - The owner's own first account comes from a sign-up invite, and so does a friend's who wants to run a campaign of their own.
- With SMTP set, an account confirms its email address before it creates a campaign, makes or redeems an invite, or makes a share link. **Forgot password** sends a link that works for 30 minutes.
- Without SMTP, the owner resets a forgotten password with an admin command.
- The owner can add one OpenID Connect provider, such as Authelia, Pocket ID, authentik, Keycloak or Google, and people then sign in with it beside the password or in place of it ([sso.md](sso.md)).
  - An account links to the provider in account settings, after its current password, never by matching email addresses.
  - An invite makes an account with the provider as it does with a password. A person with no invite can make one only when the owner turns that on. Either needs an address the provider verified.
- **Signed-in devices** in account settings lists each signed-in device with its last use and signs any of them out. **Sign out all other devices** and a password change sign out every other device at once ([D-261129-17](m1-accounts.md#14-decisions)).
- **Download my data** gives a zip of the account and of every campaign it belongs to (section 17).
- **Delete account** needs the current password, or a fresh sign-in at the provider for an account that has none.
  - The server's owner can also delete an account with an admin command, for a spam or abandoned account ([D-261129-25](m1-accounts.md#14-decisions)).
  - It deletes the person's "only me" notes and their Journal at once. A Journal entry the party can edit stays with the campaign's DMs, since others wrote in it.
  - Campaign content they wrote stays for the campaign's DMs to keep or delete.
  - The only DM of a campaign hands it to another DM or deletes it first.
- A new campaign asks only for a name. Its DMs rename it, archive it (read only for everyone until a DM reopens it), or delete it after typing its name.
- Roles:
  - **DM**: reads everything in the campaign except players' "only me" pages and notes, and changes everything except what players wrote. Of what players wrote, a DM writes the text of a page or note the party can edit, as every party editor does, renames a page in it through an alias, adds secrets and DM-only fields to a player's Character page, and can take a player's shared page or note down into its owner's trash, never otherwise editing it, changing who reads it or deleting it. A campaign can have several DMs (co-DMs) with the same rights, so each DM reads the others' secrets.
  - **Player**: reads what their audiences allow, writes notes and Journal pages, and edits party pages and their own Character page.
  - **Viewer**: reads what the party reads and writes nothing, for someone who follows along.
- Invites:
  - A DM makes an invite with its role set in it: DM, Player or Viewer. It is a link, or a 10-character code to type, with **Copy**, **Share** and a QR code for phones at the table.
  - It lasts 7 days by default (30 at most, and a code 24 hours at most), works for 1 to 50 people as the DM chooses, and any DM can revoke it at once. A DM invite works for one person and has no code ([D-261201-8](m2-campaigns.md#15-decisions)).
  - With SMTP, a DM can send an invite to an email address.
  - Opening an invite shows the campaign's name and who sent it before you join (Grimoire).
- A DM changes a member's role or removes them, and any member can leave. The last DM makes another member a DM before leaving.
- A removed member, or one whose role narrows, loses access at once, and pages they may no longer read close on their devices.
- What each person's device receives is in section 5, and how the server enforces it is in [assurance-case.md](../assurance-case.md).

**v1**

- Passkeys, as a second factor or in place of a password.
- **Sign in with Discord** when the server's owner sets it up. A Discord identity links to an account only from a session already signed in to it, never by matching email addresses.

**Later**

- A sign-in link per player, for a player who will not make an account (World Anvil's account-free players, EncounterPlus join codes). The DM revokes it, and the player turns it into an account when they want one. Later, because it adds a second kind of identity to every permission and every limit.

## 2. Getting started and the demo campaign

**MVP**

- A new campaign opens on **Day one**: three numbered steps (invite players, add who they'll meet first, plan session 1), a "Who sees what" card that teaches the three audiences, and links to the demo campaign and to import (section 17).
- Hints sit where the action is ("Type / for blocks, @ to link a page"), and an empty section says what goes there.
- The demo campaign ships with the app: a short invented campaign with every feature filled in, so a new DM or player sees how Hoard is used before starting their own.
  - Its content is invented text and SRD 5.2.1 creatures only, with no third-party art.
  - It holds pages of every type, secrets kept from the party and one shared with a single player, an alias name and a DM-only field value, player notes and Journal pages, a party page, played sessions with logs and recaps, a planned session with secrets and clues waiting, open quests and stat blocks.
  - Its sample players, Bree and Corin, are not accounts, so **Preview as** and **Who knows what** show real content.
  - **Open the demo** shows it to any signed-in user from the DM's side, read only, with **Preview as** for each sample player.
  - **Copy the demo** makes a campaign of the user's own from it, with the user as its DM. The sample players stay as placeholders who never sign in, until the DM removes them.
  - Each release updates the demo to show that release's features. A copy already made keeps what it had.

**v1**

- **Demo mode**, a setting of the normal server rather than a separate build, so a demo always runs the release people install. J will run a demo server for each app on the project's domain ([exploration.md section 14](exploration.md#14-demo-servers)).
  - It turns off sign-up, email, invites, share links, the RaccoonVTT link, outbound fetches such as the D&D Beyond import, and uploads beyond a small size.
  - A visitor gets a temporary demo account, held only by a session cookie, with no email address or password, and picks whether to look around as the DM or as a player of the demo campaign.
  - The demo campaign resets on a schedule, nightly by default, and a banner says when the next reset is. The banner's page has a short note on the session cookie and the rate limits by address.
  - Rate limits, the egress proxy, the Content Security Policy and every other protection stay on, and logs keep no note text.
  - Whether visitors share one copy of the demo campaign or each get their own is for demo mode's design note.

## 3. Pages, types and fields

**MVP**

- Everything in a campaign is a page with a type: Person, Place, Faction, Item, Quest, Session, Lore, Creature, Character, Handout, Map or Journal entry, the last added by milestone 6 for the Journal ([D-261222-209](m6-players.md#15-decisions)). A type adds fields and a place in the index, never a new kind of screen.
- Fields hold text, a number, a choice, a date or links to other pages. Each type starts with a few, such as a Person's Location, Faction and Status. An empty field shows only to people who can edit the page.
  - A date field takes a real date. In-world dates are text until the calendar arrives (section 9).
- A Status of Dead, Missing or Destroyed marks the page's name wherever it appears: links, lists and search (Fantasia Archive). The mark follows the value each reader sees, so a death the DM keeps secret shows no mark to players.
- Every page can have one cover image, set from the page's header by an upload, a paste, an image's address, or an image already on the page. It appears wherever the page appears, as an image dropped on an element does in ScribesBlade.
  - Its shape follows the type: a round portrait for a Person, Character or Creature, a wide banner for a Place, Faction, Quest, Lore or Session, a square picture for an Item, and the map or handout itself for a Map or Handout.
  - It shows as a small avatar in index rows and link chips, and in the `@` menu, link previews, search results, both homes and **Who knows what**.
  - Whoever may edit the page drags the cover to set its focal point, so a crop keeps a face in view.
  - Only the page's readers see it, as with every image on a page (section 4).
  - An alias name can carry its own cover, so a disguised person shows the party a different face, and the real cover never reaches them until the DM reveals the name (section 5).
  - A creature's or NPC's cover is its portrait, the one **Send to RaccoonVTT** carries with its stat block (section 20).
- Tabs under the title hold the parts of a page. A Person has Overview, Stat block and Notes, and Relations and History join them in v1. A tab appears to a reader only when it holds something they may read, and editors add one from the **+** beside the tabs. **Notes** is the exception: it shows on every page to every DM and Player, so it never tells anyone that notes they cannot read exist.
- The properties panel on the right holds the fields, the page's audience, **Linked from** and **Mentioned without a link**. On a phone they follow the page's text.
- The sidebar index lists the types, each with its icon in the type's color beside its name and a count of the pages the reader can see.
- **Pin** (DMs only) puts a page in the pinned list on the home of everyone who can read it, as a start page for new players (World Anvil's Primer). **Favorite** adds a page to your own list.
- **Duplicate** copies a page's text and fields into a new page that starts as only you, with no reveals and no notes.
- **Delete** moves a page to the trash for 30 days, and **Restore** brings it back with its links. Links to a page in the trash read as plain text meanwhile.
  - A DM deletes any page the DMs own. A DM takes a player's page or note down instead: it goes to its owner's trash, where only its owner and the DMs see it. Its owner restores it as "only me" or deletes it, a DM can restore it, and otherwise it goes with the trash after 30 days. A player deletes their own notes and Journal pages, and party pages they made.

**v1**

- Templates per type: a template sets a new page's fields and starting text, with writing prompts shown as placeholder text (World Anvil). A page made from a template starts as only you, whatever the template's own audience. (exploration.md section 5, v1)
  - Typing `@`, a new name and `^` creates the page from a template (LegendKeeper).
  - Built-in templates for a person (a look, a mannerism or two, a want, a detail the table sees and a hidden truth), a place (what the party notices first, then DM notes) and a scene with the question it answers, shaped after the Arcane Library's format and SessionRoll's template.
- Custom fields on any type, each with its own audience, so a field can be DM only from the start (Grimoire). (exploration.md section 5, v1)
- Custom types, with their own name, color, icon and fields. (exploration.md section 5, v1)
- Custom statuses per type, such as a faction's (Kanka 4.0).
- Relationship fields that fill in both pages: Mira's Faction lists her on the Harbor Guild's page as a member. (exploration.md section 5, v1)
  - Each direction has its own label ("Mother of", "Daughter of"), and a link can carry a short note (Fantasia Archive, the Relations plugin).
  - A relationship has its own audience, so the party can know two people without knowing they are linked (Scabard, Monk's Enhanced Journal).
  - A relationship can be marked **Former**, for an ally lost or a guild left (Monk's Enhanced Journal).
- Tags on any page, with tag filters in search and lists (section 13). Tag counts include only pages the reader can see.
- Live list blocks: a block that lists pages by type, field, tag or link, such as "People in Saltmere" or "Open quests", picked from menus (Obsidian's Dataview and Bases, Notion views). Each reader's copy lists only pages they may read.

**Later**

- A board page: cards for pages and sticky notes joined by arrows, for flowcharts, pointcrawls and a DM screen (LegendKeeper, Alkemion, Kanka).
- A relationship graph of people, places and factions, drawn from the relationship fields. (exploration.md section 5, Later)
- Family trees from parent, child and spouse relationships, with room for more than one marriage (World Anvil, Kanka).
- **Merge** two pages that turn out to be the same thing, such as a player's stub for Mira and the DM's hidden page for her. Later, because the notes and links on the player's page need rules for a page some of their readers cannot see.
- Read a region as a book: a Place and every page set in it, in order, for reading before a session (Fantasy Grounds, Shard).

## 4. Editor and linking

**MVP**

- A rich text editor: headings, bold, italic, lists, checklists, quotes, tables, dividers, links and images.
- `/` opens a menu of blocks, secret blocks included. On a phone the formatting bar sits above the keyboard.
- The last row of every page reads "Click any text to edit it. Type / for blocks, @ to link a page", with **Add text** and **Add a secret**. On a phone it says Tap.
- Every edit saves as it is typed. A status beside the breadcrumb reads **Saved**, **Saving…** or **Offline, saved on this device**.
- Undo and redo take back your own edits, never someone else's: Ctrl+Z and Ctrl+Shift+Z, or the formatting bar's buttons on a phone.
- Mentions and links:
  - `@` or `[[` and a few letters lists the matching pages the writer can read, each with its type.
  - A name with no page offers **Create Person "Mira"**, with the type picked from the list, and makes a stub page. A DM's stub starts as only you and a player's as only me, and the create row says which.
  - Names match whatever their case, accents, apostrophes and spacing, so "ser aldric" finds Ser Aldríc (ScribesBlade).
  - A page's Other names field (a nickname, a title) matches too, for readers who can see it.
  - A link shows the page's current title, or the alias its reader sees, so a rename updates every link. Text the writer typed for a link stays as typed.
  - A link to a page the reader cannot see shows as the plain text its author wrote, with nothing to click.
- On a laptop, hovering a link previews the page as its reader may see it. On a phone a tap opens the page.
- **Linked from** lists every page that links here, with the sentence around each link, taken only from text the reader can read.
- **Mentioned without a link** lists the places where this page's name appears as plain text, with **Link** on each and **Link all** (ScribesBlade, Kanka, Obsidian).
- Images come from an upload, a paste, or an image's address, which the server fetches and re-encodes. Each image takes alt text (LegendKeeper), and shows only to readers of a page or block that uses it.
- Links to outside sites open only `https:` and `mailto:` addresses.
- Pasting from a word processor or as Markdown keeps headings, lists, tables and links, and drops other formatting.

**v1**

- Links to a heading: `[[Saltmere#The docks]]` opens the page at that heading (Foundry, Obsidian, OneNote).
- Inline dice in pages and stat blocks, from RaccoonVTT's dice code: `1d20+5`, `2d6` or `DC 15 Wisdom` becomes a button that rolls (Obsidian's Dice Roller, LegendKeeper). (exploration.md section 5, v1)
  - The result shows only on the device that rolled it, and nothing is saved. Rolls everyone sees belong to RaccoonVTT.
  - During a session the DM can add a result to the log.
- Roll tables: a list, or a table with a dice column, rolls with one tap, and a result can link a page or roll on another table (Dice Roller, Alkemion, Fantasy Grounds, the Lazy GM's d20 tables). A result can go to the live log, where a new name in it offers a stub.
- A name generator from word lists: **New name** swaps the selected text for a name, and **Another** draws again from the same list (fantasy-name-gen). The lists are the project's own or openly licensed and credited.
- **Find and replace** in a page, with **Replace with a link** (ScribesBlade).

**Later**

- Counter and progress clock blocks with plus and minus buttons, for a ritual's six steps or a rival's plan (LegendKeeper's meters, Foundry's Notebook module).

## 5. Secrets, reveals and who sees what

**MVP**

- Everything has an audience: each page, secret block, field value, note, Journal page and log entry. The audiences are **Only you** (the DM, or **Only the DMs** where there are co-DMs) or **Only me** (a player), **The party**, and chosen players, shown as **Shared with Bree**. A player also has **Me and the DM**.
- Each audience shows in words, with its color and icon: amber with a lock for only you or only me, no tint with an eye for the party, and blue with an eye for chosen players, named. Color never stands alone.
- A DM's new page starts as only you, and a player's new note as only me. The picker remembers each person's last choice for notes.
- A row of chips under each title says who sees what: "The party sees this page" (a button that changes it), "Only you: 2 secrets, 1 value", "Bree: 1 secret".
- Secret blocks:
  - **Add a secret**, `/secret`, or select text and **Make secret** (Saga20). A secret only you see has an amber dashed border, and one shared with chosen players a blue one.
  - A reader outside a secret's audience receives nothing of it: no gap, marker or count. A revealed secret reads as ordinary text to its readers.
  - A secret keeps its place when the text around it changes. A player who deletes the text around a secret they cannot see leaves the secret in place: it moves to the nearest position left, and the DM sees it there.
- Alias names: a page can show players another title, such as "The Harbormaster" for Mira Vell, until the DM reveals the real one. Links, search, the index and the jump box use the alias for those readers, and the real name never matches their search.
- DM-only field values: a field can show players one value and the DM another (Status: Alive for the party, Dead for the DM), or stay DM only.
- The label of a secret, an alias, a field value or a page, which says who sees it, opens a small panel:
  - **Only you**, **The party** or **Chosen players**.
  - A line on what happens: "They see it right away, with a notice. You can hide it again, but anyone who read it will remember."
  - The button that says who learns it, **Share with the party** or **Share with Bree**, then **Save for Session 12** or **Cancel**.
- Each reveal is recorded with its time and the session it happened in. The same panel hides it again, with **Hide from Bree**, and says plainly that readers may remember.
- A reveal reaches each player's device at once, with a notice, and goes in their **New for you** list (section 13).
- **Preview as** a player shows a page exactly as that player's device receives it, from the server.
  - A banner reads "Previewing as Bree. This is exactly what Bree sees. Editing is off while you preview", with **Back to DM view**.
  - **Preview as** a Viewer shows what the party as a whole reads.
  - The preview never shows Bree's only-me notes or Journal.
- **Who knows what** lists, for each player, everything revealed to them, with when and in which session, and each secret shows its own reveal history. Only DMs see it.
- A page a player cannot read does not exist for them. It is left out of search, **Linked from**, mention suggestions, index counts, tags, activity, notifications, history and exports, and links to it read as plain text. Page addresses carry IDs, never titles.
- A player who edits a party page changes its text, never its audience, its secrets or its DM-only fields.

**v1**

- A spoiler check before sharing (Grimoire, TTRPG Manager). Before a page, block or field value reaches a wider audience, the panel lists:
  - every hidden page its text names, which the new readers would see as plain text with the name still in it,
  - every real name of an aliased page that appears in its text,
  - and the title the new readers will see, with **Use an alias**.
  - It matches plain text, and nothing more.
- **Why can't Bree see this?** on any item tells the DM which audience hides it (Kanka 4.0).
- A read-aloud box: a block for text to read out, styled apart for the DM and shared with the party in one tap once read (Roll20's map pin flavor text, published adventures).
- **Split into secrets** turns each item of a list or each row of a table into its own secret, so a rumor table reveals one row to one player (Monk's Enhanced Journal).
- On the DM's phone, secret blocks stay folded until tapped and fold again after a minute, so a player glancing across the table sees only that a secret is there (MythForge).
- **Don't notify** on an edit, so fixing a typo on a party page does not mark it changed for players (Scabard, Kanka's stealth edit).

**Later**

- **Reset reveals** turns a copy of a campaign back to its unrevealed state, to run it again for a new group (Realm Works). (exploration.md section 5, Later)

## 6. Player features

**MVP**

- A player writes notes on any page they can read and picks who reads each one: **Only me**, **Me and the DM**, **The party**, or chosen players.
  - **Only me** is for its author alone, never the DM, and the picker says so: "Only me. Not even the DM sees this."
  - Who may read a note is set apart from who may edit it, so a note the party reads can stay editable by its author alone (Dungeon Ledger).
  - Only a note's author changes who reads or edits it. A DM cannot widen a player's note.
- DMs write notes on pages too, with the same audiences, so a DM can leave a note for Bree on a page the party reads.
- **Journal**: a player's own pages, each with its own audience, starting as only me. An entry can be tied to any session, one already played included, so notes written days later sit in the right place.
- **Party notes**: pages the whole party edits, such as a party journal or a list of leads. A DM or a player makes one with **The party can edit**. Each player can let the party edit up to 20 pages and 50 notes, and the DMs up to 200 between them.
- A player makes their own Character page, edits its text and fields, and links their D&D Beyond sheet. A DM can add secrets and DM-only fields to it that the player never sees.
- On a phone, a player has the tabs **Home**, **Browse**, **Party notes** and **Journal**.

**v1**

- **Ask the DM**: a private thread between one player and the DMs, attached to a page, for a question that should not reach the table. (exploration.md section 5, v1)
- Character goals and hooks (Rise of the Lazy Gamemaster, Sephral's Player Notes, the Lazy DM's Workbook):
  - The player writes goals, wishes and campfire stories on their Character page, for the DM or the party as they choose.
  - The DM keeps hooks on it, only you, each with a status: Open, Next session or Done.
  - The plan's step for the characters lists both (section 7).
- A party loot ledger (Chronica, World Anvil's party assets, Campaign Codex for iPad):
  - Items, each linked to an Item page or named in plain text, with a quantity and who carries it: a character or the party pool.
  - Coins in cp, sp, ep, gp and pp, for the party and for each character.
  - **Give to** moves an item, and each change records who made it and when.
  - A log entry marked **Loot** offers **Add to the ledger**.
  - The party reads and edits it. An item linked to a page with an alias shows the alias, so a cursed ring keeps its secret.
- **Save to my Journal** on a revealed handout copies it into the player's Journal to write on (Shard).
- **Suggest a quest** (section 8).

## 7. Sessions: prep, live play and recap

**MVP**

- Sessions sit in a lane of chips that name their state: **Played**, **Tonight** and **Planned**. Each session is a page with a number, a real date and a title.
- A session page has the tabs **Plan**, **Log**, **Reveal** and **Recap**, and a side panel with the party and **End session**. In v1 the panel adds attendance, lines and veils, and open threads.
- **Plan** holds the **Opening scene**, the scenes, the people and places in play as links, and a **Secrets and clues** checklist (Sly Flourish).
  - The scenes drag into order, and one can be marked the main encounter (ScribesBlade's session beats).
  - **Where we stop** holds the cliffhanger the DM aims to end the session on (ScribesBlade).
- Secrets and clues:
  - Each item is a secret on the plan, or a link to a secret, page, handout or map elsewhere in the campaign.
  - **Save for Session 12** in the panel of who sees an item (section 5) adds that item to Session 12's checklist.
  - During play, each item reveals with one tap after the usual choice of who, and revealing ticks it.
  - At **End session**, every item left unrevealed rolls forward to the next session's plan, marked "From Session 11".
- **Start session**, under the title, "Starts the clock and opens the log here and on your phone". The clock shows on each DM's devices until **End session**.
- The live log, built for a phone:
  - One field, and Enter adds the entry, stamped with the session's clock.
  - `@` links a page or creates a stub, as in the editor.
  - An audience switch fixed to the field reads **Party** or **DM only**. When DM only, the field's border turns amber, the placeholder says "Log a note only you will see", and a line below says "Stays with you. Never goes in the recap".
  - Quick chips under the field: **Loot**, **New person** and **Name idea**. **DM only** is the switch above, not a chip (ux-pass.md).
  - Entries typed while the connection is down stay on the phone and are sent in order, with their times, when it returns.
  - An entry can be edited, given another time or deleted afterwards.
- **Spare names for improvised characters**: a list the DM keeps for the campaign. **Name idea** puts the next name in the log entry, and using it creates a stub Person and crosses the name off.
- The log doubles as a capture inbox. After the session, **Make a page** turns an entry into a page, and **Add to page** appends it to one.
- **Reveal** lists the session's checklist and every reveal made during the session, with who received each.
- **Recap**:
  - **Draft recap** copies the session's party log entries, in order, into the recap for the DM to edit. DM-only entries never go in, and no AI writes or rewrites it.
  - The recap starts as only you, and **Share with the party** shares it.
- On the DM's phone a running session has the tabs **Log**, **Plan**, **Reveal** and **People**.

**v1**

- **Prepare next session** makes the next plan from the eight steps of the Lazy GM's Resource Document (CC BY 4.0, credited) (Sly Flourish, SessionRoll).
  - It adds what moves if the party does nothing, scenes with a time hint of about one per 45 minutes of play, and rows for each NPC's want, visible detail and hidden truth.
  - It lists the characters' goals and hooks (section 6).
  - It carries over unrevealed secrets, unplayed scenes and open threads.
- Attendance and **What you missed** (Sephral's Session Chronicle, Quest Portal, Recap Raven):
  - **Start session** asks who is at the table, and the session records it.
  - A player who missed a session gets a **What you missed** card on their home, with the recaps and the reveals to the party since their last session, built from what that player may read.
- Scheduling: a planned session's date takes **Coming**, **Maybe** or **Can't** from each member, and the lane chip shows the count (Chronica, Quest Portal, Campaign Keeper). With SMTP, a reminder the day before carries the date and a link only.
- Player scribes (Dungeon Ledger, D&D Beyond's Player Journal):
  - Players add entries to the live log from their phones, as **Party** or **Me and the DM**, each with their name.
  - A session can name its recap writer, who drafts and shares the recap.
  - **Earned Inspiration** marks the player who wrote the recap, for the DM to honor at the next session.
- After **End session**, **Find new names** scans the log for capitalized words and phrases that match no page and offers each as a stub with a type to pick (Scabard's Proper Noun Detector). Nothing is created until the DM accepts. It matches plain text, with no AI.
- Signs in the log: `#` makes a place, `^` a faction and `!` an item, `%` marks an in-world date and `?` an open question (Campaign Logger, Red Book). An entry typed in the log panel while a page is open links that page (D&D Beyond's Quick Jot). Later than the MVP, because one sign (`@`) is enough to learn first.
- Appearances (Sly Flourish, Kanka, Campaign Codex for iPad):
  - Each page lists the sessions whose log or recap mention it, newest first, with "First met in Session 3" and "Last seen in Session 12".
  - The People list splits into **Current** and **Past** by when each was last seen.
  - For a player, appearances count only entries they may read.
- **Previously**: at **Start session** every member's device can show the last recap (Sephral's Session Chronicle).
- **Print** a session's plan on one or two pages, with DM-only content kept or left out (Sly Flourish's binder, Archivist).
- Encounter blocks in the plan (section 11).

**Later**

- Events from RaccoonVTT in the log (section 20).
- Arcs: sessions grouped under named arcs in the lane (ScribesBlade).

## 8. Quests and threads

**MVP**

- A Quest page has a Status (Rumor, Active, Done, Failed or Abandoned), a quest giver, and the people it is for, the party or chosen players, by its audience. Open quests show on the DM's home and active ones on each player's.

**v1**

- The quest board: columns **Rumor**, **Active**, **Done** and **Failed**, with cards dragged between them (Magnet's Notion planner, World Anvil, Kanka). (exploration.md section 5, v1)
  - Each player sees only the quests they may read, in the column their view of the Status puts them.
- Objectives on a quest, each revealed on its own, so the party learns the next step when they earn it. A personal quest goes to chosen players only (Gremlim's Quest Log).
- **Suggest a quest**: a player proposes one, which reaches the DMs as a Rumor that only they and that player see until a DM accepts it (Gremlim's Quest Log).
- Open threads (Red Book, SessionRoll, StormScape's prep plan done by hand):
  - A log entry marked **Question**, **Promise**, **Ruling** or **Spotlight** (a player owed a moment) joins the campaign's open threads.
  - Open threads show in the session's side panel and carry into each next plan until a DM closes them.
  - Rulings stay listed after they close, so the table rules the same way next time.
- A quest's deadline shows on the calendar (section 9).

**Later**

- Rumors that unlock a quest once the party has heard enough of them (Gremlim's Quest Log).

## 9. Time: calendar and timeline

**MVP**

- Each session has a real date. In-world dates are text in a field or a log entry until v1.

**v1**

- An in-world calendar from RaccoonVTT's calendar code: a day count, or the DM's own calendar of named months and week days. The campaign's current date shows on session pages and both homes. (exploration.md section 5, v1)
- **End session** asks how much in-world time passed and moves the campaign's date, and the session keeps its in-world start and end (ScribesBlade, Grimoire). (exploration.md section 5, v1)
- A page, log entry or Journal entry can carry an in-world date, and an entry can be dated after the fact.
- Events: dated pages and entries show on the calendar and on a timeline list, which filters by page ("everything with Mira"). Yearly events, such as a festival, repeat on their own (Calendarium).
- Date fog: players see only the dates and events revealed to them, and a future event starts as only you (Calendaria).
- An event that points at a page shows only to readers of that page (Kanka).
- Eras: named spans of years, such as "the Age of Ash", shown on the calendar and the timeline (ScribesBlade).

**Later**

- Moons with phases, seasons, and events that repeat by a rule such as "every full moon" (Kanka, Calendaria). Later, because Kanka's own docs call its calendar its most complex feature.
- Timeline lanes per character or faction, and a timeline joined to a map (World Anvil's Chronicles).
- A feed of planned sessions for a member's own calendar app.
- A world several campaigns share, with one history and one calendar, so a DM running two groups in one setting writes its places once (ScribesBlade). Later, because it changes what a campaign owns.

## 10. Maps, handouts and pins

**MVP**

- A Map page shows an uploaded region or world map, as large as RaccoonVTT's maps (8,192 px on its long side), with pan and zoom, and is revealed like any page.
- A Handout page holds an image and text, such as a letter the party found, and is revealed like any page.
- Both can be items in a session's secrets and clues, and a reveal brings them to the players' **New for you** with a notice.
- Pins (exploration.md section 5, v1), moved up because J asked for a world map whose pins lead to other maps and to pages:
  - The DM taps the map to place a pin with a label, a linked page, an icon and a color (ScribesBlade), and it starts as only you.
  - A pin reaches a player only when its audience includes them and its linked page is one they may read, so hiding a page hides its pins (Foundry, Saga20).
  - **Place on a map** on a Place page puts a pin linked to it.
  - A pin can open another Map page, so a world map leads to a region map and a region map to a city map (ScribesBlade, LegendKeeper).
  - A player can pin their own notes, with a note's audiences ("Our camp" for the party).
  - Pins show in search (section 13).
- Paths with distance and travel time at a chosen pace (LegendKeeper, Kanka, ScribesBlade):
  - The DM sets the map's scale once by marking a known distance on it.
  - The DM draws a path and sees its length and the days it takes at the 2024 rules' slow, normal and fast paces, and on horseback or by wagon (ScribesBlade).
  - A path starts as only you and is revealed like a pin.

**v1**

- Handouts from PDFs, and images revealed like secrets (exploration.md section 5, v1):
  - The DM picks pages of a PDF, and the DM's browser draws each one as an image and uploads it, as RaccoonVTT does, so the server never stores a PDF. Players page through the result.
  - An image inside a page can be its own secret, so a page can show the party a portrait and keep the map behind it.
  - **Show now** during a session opens a handout on the screens of the players it is revealed to, as a view they close (Foundry's Show Players, RaccoonVTT's handouts).
- A Map page can hold a marked-up image only you see beside the one players see (Sly Flourish's location template).
- Regions for territories: a faction's borders outlined and colored on a map and linked to its Faction page (World Anvil, LegendKeeper, ScribesBlade). A region has an audience and follows a pin's rule, so it reaches only players who may read that page.

**Later**

- Fog on a region map, revealed with a brush, with pins under the fog hidden (LegendKeeper). Fog on a battle map stays RaccoonVTT's.
- Pin groups as layers a player switches on (World Anvil, LegendKeeper).
- Hexes the party explored, marked on a hex map (Chronica, Hexroll).

## 11. Stat blocks, bestiary and encounters

**MVP**

- The SRD 5.2.1 bestiary: about 330 monsters from RaccoonVTT's data, with the CC BY 4.0 notice on the About page. Search by name, type and CR, such as "cr 5" or "dragon".
- A Creature or Person page can show a stat block in the 2024 layout: an SRD creature by reference, or the campaign's own.
- **Copy to edit** turns an SRD creature into the campaign's own stat block.
- Custom stat blocks: the DM fills in every part of a block in an editor, from abilities and saves to actions and legendary actions, stored in RaccoonVTT's stat block shape.
- **Paste a stat block**: the DM pastes a block from a book or page they own, the parser fills the editor from the 2024 or the 2014 layout, and nothing is saved until the DM has looked it over.
- The Stat block tab starts as only you, so the party can read a Creature page while its numbers stay hidden. A custom or pasted block never goes on a share link.

**v1**

- Stat blocks roll their attacks, damage and saves with a tap (section 4).
- Bestiary filters for CR range, type, size, legendary actions and immunities, as RaccoonVTT has.
- Public character import from a D&D Beyond link, ported from RaccoonVTT (exploration.md section 5, v1):
  - Only a character its owner made public, fetched by the server on a member's tap, with no copy of D&D Beyond's response kept.
  - It reads names and numbers into the Character page's stat block, never D&D Beyond's text, and saves nothing before the player looks it over. AC is marked "check it".
  - It is best effort, since it reads an unofficial format that can change. A paste-the-JSON fallback reads the same data in the browser.
  - The server's owner can turn it off.
- Encounter blocks in a session plan: SRD and campaign creatures with a count each, and the party by level, with the 2024 Low, Moderate and High XP budgets and the lowest budget the encounter stays within (the 2024 rules, Kobold+ Fight Club). Only DMs see them.

**Later**

- A browser extension that reads the stat block on a D&D Beyond page the user has open and fills the paste box for review, as Beyond20 reads pages. It makes no extra requests and holds no credentials. D&D Beyond's terms name "extraction tools", so it carries some risk. (exploration.md section 5, Later)

## 12. Game systems

**MVP**

- Each campaign names its game system, and the first release offers D&D 2024, the default. Pages, fields, secrets, sessions, notes and search work the same for any game.

**v1**

- D&D 2014: the SRD 5.1 monsters under their own CC BY 4.0 notice, and stat blocks in the 2014 layout. Both editions share one stat block shape and the paste parser already reads both, so a campaign switches with every page kept.

**Later**

- **Other**: a generic stat block with a title, a subtitle, labeled values (HP, Defense, Speed, anything) and sections of named entries with inline dice. It holds any game's creature, and the group types or pastes its own.
- Default page types and fields for each system.
- A system's own stat blocks, parser and built-in content ship only when it has open rules text under CC0, CC BY or CC BY-SA, or ORC after a review. Pathfinder 2e waits on that review, since it has no plain SRD.

## 13. Search and navigation

**MVP**

- Full text search across everything the reader may read: titles, other names, text, fields, notes, Journal pages and log entries. Results show a snippet with the words highlighted and filter by type (LegendKeeper, Kanka).
- `⌘K` (Ctrl+K) opens the jump box: a few letters of a name jump to the page, with recent pages first, and **New page** and **Start session** run from the same box. On a phone, **Search** in the bottom bar opens it.
- The sidebar index by type, and lists of each type sorted by name or by last change.
- The DM's home: the next session with **Start session**, recent changes, open quests and pinned pages.
- A player's home, so a player starts from their character's view rather than the DM's filing (Kanka's player dashboards):
  - **New for you** since the newest played session they can read, or over the last 30 days when there is none: reveals, and pages and notes newly shared with them.
  - The last recap.
  - The people they've met and the places they've been: Person and Place pages shared with them.
  - Active quests and pinned pages.
- Pins in search (section 10).
- **Open beside**: `⌘`-click (Ctrl-click) on a link, or **Open beside** in the page menu, opens a page in a column next to the current one. It is built for live play, so a session's plan and the person the party is talking to sit side by side (ScribesBlade's split screen).
  - Up to three columns fit from 1,600 px wide, and two from 1,024 px. Narrower, as on a phone, the page opens as a sheet over the current one.
  - Each device remembers its columns.

**v1**

- Tag filters with AND and NOT, such as everything tagged Saltmere and not Past (Campaign Logger).

## 14. Collaboration and notifications

**MVP**

- Live co-editing: everyone who may edit a page edits it at once, and each person's cursor shows with their name and color.
- The people on a page show by name beside **Saved**, such as "Corin is reading", only to others who can read that page.
- A secret block syncs only to devices allowed to read it, and a DM's cursor inside a secret shows only to the secret's readers.
- A member who may only read a page receives every change live and cannot send one.
- **Recent changes** on the DM's home and **New for you** on a player's list only changes the reader may see. A page's "edited" time for a reader is its newest change they can read.

**v1**

- Version history (exploration.md section 5, v1):
  - Automatic versions of each page kept for 90 days, named versions kept until deleted, and **Restore** for a whole page (LegendKeeper).
  - A player sees the history of their own and party pages, never of a DM page, since an old version may hold text the DM later made secret.
  - A secret's text keeps its own history, and restoring a page never deletes or moves a secret.
- In-app notifications for a reveal to you, a reply in **Ask the DM**, a shared recap, an invite and a scheduled session. (exploration.md section 5, v1)
- An optional email digest when SMTP is set, daily or weekly, that says how many things are new and links to the campaign, with no page titles or note text. (exploration.md section 5, v1)

**Later**

- Push notices on phones, carrying no campaign text.

## 15. Sharing outside the campaign

**v1**

- A read-only share link for the party's view of a campaign. (exploration.md section 5, v1)
  - It shows what the whole party can read, never content shared with chosen players, notes, Journals, members' email addresses, or custom and pasted stat blocks, since pasted official text is not the group's to publish.
  - A campaign has at most 5, each with an optional expiry, and any DM can show one again or revoke it at once.
  - It asks search engines not to index it.

**Later**

- A player guide as one self-contained HTML file of the party's view, to keep or pass around (Loreforge, Campaign Logger).
- A notice in a Discord channel when a recap is shared, carrying the campaign's name and a link only, once the server's owner adds Discord to the egress list (World Anvil, Saga20).

## 16. Safety tools

**MVP**

- **Day one** and the campaign's settings link to the TTRPG Safety Toolkit, for a group that sets out lines and veils at session zero.

**v1**

- Lines and veils without names (TiltTek's table-safety, Deck of Player Safety, Ardent Workshop, Sly Flourish):
  - A DM starts a list of topics, and any member can add one without their name on it.
  - Each member answers alone, for each topic: **Line**, **Veil**, **Ask first** or **Yes please**.
  - The answers merge to the strictest one, and nobody, DMs included, sees who answered what.
  - The merged list shows on the campaign's home and in the session's side panel once at least 3 members have answered.
  - A member changes their answers at any time, and a change joins the merged list at the next **Start session**, so it cannot be tied to whoever edited last.
  - The list asks everyone to look over their answers after sessions 3, 6 and 10, and when a new member joins.
- The X-card (John Stavropoulos's X-Card, credited on the About page):
  - It shows on every member's phone while a session is running.
  - A tap on its large X shows on every device in the campaign: "Someone used the X-card. Edit out what just happened, with no questions asked.", with **Dismiss**.
  - Nobody can tell who tapped it, since the app stores nothing about a tap. A proxy or tunnel in front of the server may still log each request's address.

## 17. Your data, on any server

J: "each campaign should support a data export so people own their data even if on an instance they don't run themselves. And data import conversely." Every campaign exports, and every export imports into any other Hoard server, so nobody depends on whoever runs theirs.

**MVP**

- **Export campaign** gives a DM the whole campaign: pages, fields, secrets with their audiences and reveal history, sessions and logs, the notes the DM may read, stat blocks and images.
  - Nothing a player marked only me goes in, note or Journal page.
  - No member's email address, password, session, invite or token goes in either.
- **Export what I can read** gives a player everything they can read in the campaign, plus all of their own notes and Journal pages, "only me" included.
- **Download my data** gathers the account's details and, for every campaign it belongs to, the export that person would get from it.
- The format is a zip that holds:
  - a JSON file with a format version, documented in the repository,
  - a Markdown copy of every page, readable in Obsidian, with front matter for its type, fields and audience and links written as `[[…]]`,
  - and the images.
  - Older exports keep importing after the format changes, through migration steps, as RaccoonVTT's room format does.
- **Import campaign** reads an export into a new campaign on any Hoard server, owned by the person importing.
  - Members come across as placeholders with their names. The DM invites each real person to take over their placeholder, so reveals and authorship survive the move.
  - A player's export imports the same way, as a campaign of what that player could read.
  - Images are processed again as untrusted uploads.
  - The reader checks every limit while it reads, counting entries and their unpacked bytes, and writes nothing until the whole file has passed. A file that fails changes nothing.
- **Import Markdown** reads a Markdown folder or an Obsidian vault, as a zip, into pages: one page per file, `[[links]]` matched by title, and images from the zip. Front matter sets a page's type and fields when it has them, and every imported page starts as only you.
- Round-trip tests check that exporting a campaign, importing it and exporting it again gives the same campaign.

**v1**

- **Print** a page or a session's plan (section 7).
- **Export** with links turned into plain text, for documents outside Hoard (Archivist).

**Later**

- Importers that read an Obsidian vault's TTRPG plugin blocks (Fantasy Statblocks, Dice Roller tables) as stat blocks and roll tables, and exports from World Anvil, Kanka and LegendKeeper. (exploration.md section 5, Later: a vault's plain pages already import in the MVP)
- CSV import of pages, one row each (Kanka).

## 18. Look, feel and accessibility

**MVP**

- The look is RaccoonVTT's: charcoal surfaces, Inter, crest yellow for the one primary action in each area, cream for links, amber dashed blocks for secrets only you see, and blue dashed blocks for content shared with chosen players.
- The layout: a sidebar index, a tab row under each title, a properties panel on the right, the `⌘K` jump box, and monospace for times, counts and modifiers.
- Dark by default, with RaccoonVTT's light theme, picked per device: Dark, Light or Auto.
- Type colors sit beside the type's name, never alone.
- The rules in [ux-pass.md](ux-pass.md) section 2 bind the build, and every label comes from its glossary.
- 4.5:1 text contrast, icons with color, the system's reduced motion setting respected, every action reachable by keyboard and by touch, and audiences read out to screen readers in words ("Secret, only you").
- Every image that ships comes from an openly licensed source and is credited in the app and in CREDITS.md. None of the art is AI generated.
- The first release waits on the moderated test with three DMs and three players in ux-pass.md section 4.
- An interface size setting (85%, 100%, 115% or 130%), as RaccoonVTT has, and an easy-read font (ScribesBlade).
  - The font is Atkinson Hyperlegible Next, under the SIL Open Font License, picked by milestone 6's design over OpenDyslexic ([D-261222-224](m6-players.md#15-decisions)) and credited in CREDITS.md.

**Later**

- The interface in more languages than English (ScribesBlade ships seven).

## 19. Phones and offline

**MVP**

- RaccoonVTT's phone rules: 44 px touch targets, 16 px inputs so iOS does not zoom, and room for the notch and home bar.
- Installable from the browser as a full-screen app. The screen stays awake while a session is running.
- A bottom bar on a phone, with the tabs in sections 6 and 7.
- Text stays tidy on narrow screens: tab rows, the session lane and chip rows scroll sideways, and buttons and tabs never wrap onto a second line (ux-pass.md rule 11).
- The connection recovers on its own: it reconnects and catches up without a reload, edits made while offline are kept on the device and sent on reconnect, and a banner appears only after a few seconds offline.
- Light on a phone: no polling, and images in phone sizes.

**Later**

- Reading recently opened pages without a connection. The device keeps only what it was sent, and drops it on sign out and when its access narrows. (exploration.md section 5, Later)
- A desktop app, reusing RaccoonVTT's Electron runtime, that keeps the campaigns a member can read on their own computer, lets them edit with no connection, and syncs with their server when back online (ScribesBlade works offline from local files). (exploration.md section 5, Later)
  - It holds only what that member may read, as a device copy does, and every change it sends passes the server's usual checks.
  - Edits made on two devices merge through the live co-editing of milestone 5 (section 14).

## 20. RaccoonVTT handoff

Maps with tokens, initiative, combat and dice everyone sees belong to RaccoonVTT. Hoard keeps the notes and hands the creatures over.

**v1**

- **Send to RaccoonVTT** saves a creature's or NPC's stat block and portrait (its cover image, section 3) as a file that RaccoonVTT's monster editor imports, with no network or setup between the two (moved up from Later in exploration.md section 5: the block is already stored in RaccoonVTT's shape, so the file is a download, and a group that plays in RaccoonVTT needs its monsters there early). RaccoonVTT needs an import button for the file.

**Later**

- A linked campaign. (exploration.md section 5, Later)
  - A DM links a RaccoonVTT room to a Hoard campaign with a read-only token for that campaign.
  - **Place from Raccoon Hoard** in RaccoonVTT's token picker lists the campaign's creatures and NPCs with their stat blocks and portraits, and **Place in RaccoonVTT** on a Hoard page starts the same from this side.
  - RaccoonVTT needs Hoard's host on its egress list and a way to reach a Hoard on the same machine or network.
- Encounter blocks sent to RaccoonVTT as saved encounters.
- Events from RaccoonVTT in Hoard's session log as DM-only entries: fights, notable rolls and handouts shown. (exploration.md section 5, Later)
- Handouts and journal pages moved both ways, and RaccoonVTT map pins that open a Hoard page.
- A table display for a TV at an in-person table: the DM shows a handout, image or map there, and it shows nothing else (World Anvil's Projector Table, EncounterPlus). For a game played in RaccoonVTT, its own table display already does this.

## 21. Operations and self-hosting

**MVP**

- A Docker image and a compose file with Postgres 17, the egress proxy and the backup service, taken from RaccoonVTT's setup.
  - No published ports and internal-only networks.
  - An HTTPS reverse proxy or tunnel, run as its own compose project, reaches the app.
- The egress proxy is the app's only way out: a strict port for the SMTP relay and Turnstile, and a public-image port for images fetched by address, which refuses private addresses.
- Settings are checked at boot, and a production server refuses to start with an origin that is not `https://` or with development cookies.
- Sign-up is invite only by default (section 1). The sign-in, sign-up, invite and email limits and the password hashing queue are always on, and Turnstile is optional.
- SMTP is optional. With it the server sends confirmation, reset and invite emails, which carry links, never passwords or note text.
- Admin commands on the server's command line: make a sign-up invite, reset a password, delete an account and back up now.
- A nightly backup, at 04:00 by default:
  - It reads each dump back before counting it good, keeps 7 daily and 4 weekly backups, and always leaves 2 GiB free.
  - The operator docs give the command to encrypt a copy that leaves the server, and a restore drill.
  - A restore deletes again every account deleted since its dump.
  - Backups restore a whole server. Moving one campaign to another server is an export and an import (section 17).
- Quotas the owner sets: 1 GiB of storage per campaign by default, 5 new campaigns a day and 20 in all per account, and upload limits per account and campaign. Uploads stop when the disk has under 2 GiB free.
- Uploaded images are recognized by their bytes, re-encoded to WebP without metadata, kept once per budget by their hash, and stored under names the server makes. SVG is refused.
- Images no page uses are deleted 48 hours after they fall out of use, and their files wait 48 hours more, so a backup running meanwhile still copies them.
- Structured logs that never hold passwords, tokens, email addresses or note text, resource limits on every container, and a health check.
- No analytics and no third-party script, apart from Turnstile where the owner turns it on.
- Signed releases: the image, the source archive and the SBOM are signed in GitHub Actions and carry build provenance.

**v1**

- An admin page behind its own password:
  - Accounts, campaigns and storage, and the last backup, with a warning when none has run for 36 hours.
  - It suspends an account, which ends its sessions at once.
  - It opens a private campaign only with a reason typed in and records each opening, and it never shows "only me" notes or Journals.
- A breached-password check through the Pwned Passwords range API, off by default, for the owner to turn on. Only a prefix of the password's hash leaves the server.

## 22. Skipped, and why

- **AI-generated art, and image generation of any kind.** Project rule.
- **AI text features**, such as recaps or summaries written from the log, generated names or descriptions, transcribed session audio, and answers drawn from a campaign's notes (Saga20, Archivist, StormScape). J's decision. The recap is copied from the log for the DM to edit, names come from word lists, and **Find new names** is plain text matching.
- **Game content that is not openly licensed.** The official books are not, so the only bestiary is the SRD's. Groups enter what they own in their own campaigns, and pasted text stays off share links.
- **Daggerheart content.** Its SRD's license has custom terms with an indemnity clause that do not plainly cover apps, so it fails the project's license rule. The generic stat block serves Daggerheart campaigns.
- **D&D Beyond sync through a user's cookie.** It breaks D&D Beyond's terms and would make a Hoard server hold a full login to the user's account.
- **Maps with tokens, initiative, combat, resource trackers and dice everyone sees.** That is RaccoonVTT's job, and Hoard hands off to it (section 20).
- **A character sheet builder.** D&D Beyond does this well. A Character page links to the sheet, and v1 imports a public character's numbers.
- **Plugins, scripting, macros, formulas in fields and a query language.** Every feature is built in, so every campaign works the same way. Live list blocks are built from menus instead.
- **Copying the TTRPG Safety Toolkit.** Its license forbids reposting its text, so Hoard links to it. The lines and veils list and the X-card are Hoard's own.
- **Chat and an activity feed** (LegendKeeper). Groups already talk at the table or in Discord, and **Ask the DM** covers a private question.
- **Shops that take payment and move items** (Monk's Enhanced Journal, Chronica). The loot ledger records who carries what, and buying and selling stay at the table.
- **Edit locks on an entry** (D&D Beyond's Player Journal). Live co-editing lets everyone edit at once.
- **Pages locked behind puzzles** (Unboxing the Mystery). The DM reveals a page when the party solves its puzzle.
- **Native phone apps.** The installable web app covers phones and tablets.
- **Features for a server open to strangers**: terms of use and a privacy policy for the public, a report and takedown flow, a minimum-age gate, quotas aimed at strangers and the cleanup of idle accounts. Hoard is self-hosted software, a server serves the people its owner invites, and a demo server keeps nothing personal (section 2). Each comes back only if a server is ever opened to the public with accounts.

## 23. Architecture notes that shape these features

- **The server filters, and the device never hides.**
  - One projection function per viewer builds what each device receives, on every read path: pages, live updates, search, exports, notifications, emails, share links and **Preview as**.
  - It is built from an allowlist, so a new table or column stays DM only until someone allows it on purpose.
  - Property tests (fast-check) build random campaigns and check that no projection carries a page, secret, field value, link, count or image outside the viewer's audience.
  - The rules, and the side channels they cover, are in [assurance-case.md](../assurance-case.md).
- **Secrets live apart from the page body.**
  - A secret is its own row with its own audience and its own Yjs document, placed in the page by a Yjs relative position stored on that row.
  - The co-edited body carries no marker of a secret, so a reader's device cannot tell that one exists, where it sits or how many there are.
  - A reveal is one row update, not a rewrite of the page.
  - A player who deletes the text around a secret cannot delete the secret: its anchor falls back to the nearest position left.
- **Yjs only for documents every reader may read whole.** Each page body, secret block and note is its own document, and a connection syncs only the documents its viewer may read. Audiences, roles and secret anchors sit in rows only the server writes. RaccoonVTT's design notes say a shared document cannot keep secrets from players, and this split is how Hoard keeps them anyway.
- **Relational tables.** Hoard keeps Postgres rows rather than RaccoonVTT's one snapshot per room, because it filters rows per viewer and searches and builds **Linked from** across thousands of pages. Links are kept per source block, so a link inside a secret stays secret. Search is indexed per audience, with Postgres full text search whose keys each start with their entry's audience ([m8-search.md](m8-search.md)).
- **Stack.**
  - Node 24 with Fastify 5 and WebSockets, serving the app, the JSON API and the co-editing connection from one process.
  - React 19 built with Vite 8, zustand for client state, and zod 4 schemas shared by the client and the server.
  - TipTap 3 (only its MIT parts) on ProseMirror, and Yjs with `y-prosemirror`.
  - Postgres 17, and sharp for images.
  - TypeScript 7 as a typechecker only.
- **Code shared with RaccoonVTT.** The only code Hoard takes from elsewhere is RaccoonVTT's, which has the same author and license: the account and security modules, the image pipeline, the stat block shape and parser, the SRD data, the D&D Beyond reader, dice, the calendar, and the Docker and backup setup. It arrives through raccoon-core's `core/` folder at a pinned tag and is never edited in place ([build-plan.md](build-plan.md)), and a test pins the stat block shape to RaccoonVTT's. The image pipeline is the one exception until after milestone 10: milestone 4b copies its modules into Hoard, each with a header naming RaccoonVTT's commit ([D-261208-102](m4b-images.md#15-decisions)).
- **Every stat block carries its game system and a schema version**, so the 2014 rules and other systems add data rather than change it.
- **Random IDs.** Every row has a random UUID, and page addresses carry IDs, never titles, so an address says nothing about pages a reader cannot see.
- **Attribution.** The SRD 5.2.1 and SRD 5.1 notices (CC BY 4.0), the Lazy GM's Resource Document (CC BY 4.0) once its templates ship, the X-Card's author, and every shipped image, icon and font are credited on the About page and in CREDITS.md.
