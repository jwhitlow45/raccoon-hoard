# UX pass: ease of use first

Status: done on the mockups, November 2026. The rules in section 2 bind the
build.

J asked, after reviewing the "Den look, Atlas layout" boards: "please run a
ui ux design pass with ease of use and intuitiveness as a core focus". The
boards live on the private style canvas, "Raccoon Hoard styles", on its
second page.

## 1. What the pass found

| Problem | Where | Change |
| --- | --- | --- |
| Nothing said whether an edit was saved, who else was on the page, or that the DM was previewing | NPC page | A **Saved** status beside the breadcrumb, the other people on the page by name ("Corin is reading"), and a blue banner while previewing: "Previewing as Bree. This is exactly what Bree sees. Editing is off while you preview", with **Back to DM view** |
| A page's audience sat in the far right panel | NPC page | A row of chips under the title: "The party sees this page" (a button that changes it), "1 secret only you see", "1 shared with Bree" |
| Five crest-yellow buttons on one screen, so none stood out | NPC page, session page | One crest-yellow action per area. **New page**, **Place in RaccoonVTT** in the side panel and **Send to RaccoonVTT** became secondary |
| Revealing was one tap with no choice of who learns it | Secret block | **Reveal…** opens a small panel: the whole party or chosen players, a line on what happens ("They see it right away, with a notice. You can hide it again, but anyone who read it will remember"), then **Reveal now**, **Save for Session 12** or **Cancel** |
| Words a new DM would not know: Queue, Strong start, Backlinks, Unlinked mentions, View as, Names ready, a bare End | Everywhere | Save for Session 12, Opening scene, Linked from, Mentioned without a link, Preview as, Spare names for improvised characters, End session |
| No sign of how to edit or what can be added | NPC page | A dashed row at the end of the page: "Click any text to edit it. Type / for blocks, @ to link a page", with **Add text** and **Add a secret** |
| The DM-only chip under the phone's log field did not say what it applied to | DM phone | An audience switch fixed to the field itself, reading **Party** or **DM only**. When DM only, the field's border turns amber, the placeholder says "Log a note only you will see", and a line below says "Stays with you. Never goes in the recap" |
| The session lane used a legend to explain its colors | Session page | Each chip names its own state: Played, Tonight, Planned |
| No clear way to begin play | Session page | **Start session** under the title: "Starts the clock and opens the log here and on your phone" |
| "Party" and "My notes" tabs on the player's phone read alike | Player phone | Home, Browse, Party notes, Journal |
| A new campaign gave no starting point | New board | **Day one**: three numbered steps (invite players, add who they'll meet first, plan session 1), a "Who sees what" card that teaches the three audiences, and links to the sample campaign and to import |

## 2. Rules for the build

1. **Every audience is shown in words, with its color and icon.** Amber with
   a lock means only you (the DM), or only me (a player). No tint with an eye
   means the party. Blue with an eye means chosen players, named. Never color
   alone.
2. **Nothing is shared by accident.** A DM's new page starts as only you, a
   player's new note as only me. The picker remembers each person's last
   choice for notes. Revealing always asks who.
3. **Preview is unmistakable.** While a DM previews as a player, a banner
   says so, editing is off, and one button returns.
4. **Show the state of the system.** Saved or saving, who else is here, the
   live session clock, and what is new since a player's last visit.
5. **One primary action per area**, in crest yellow, as RaccoonVTT uses it.
   Everything else is a secondary button.
6. **Plain words.** A label says what happens ("Save for Session 12"), not
   what the feature is called inside the app. The glossary in section 3 is
   the source for labels.
7. **Teach in place.** Hints sit where the action is ("Type / for blocks"),
   empty sections say what goes there, and a new campaign shows its first
   three steps. There is no tour to click through.
8. **Forgiving.** Undo on reveals and deletions, a 30-day trash, autosave.
   A reveal's undo hides the content again and says plainly that readers
   may remember it.
9. **The same pattern everywhere.** Tabs under a title, a properties panel
   on the right, chips for audiences, the same controls on phone and
   laptop.
10. **Thumbs and keys.** 44 px targets and 16 px inputs on phones, `⌘K`,
    `/` and `@` on a keyboard, and every action reachable both ways.
11. **Text stays tidy on narrow screens.** J: "we should just be cognizant
    of text wrapping in narrow screens and becoming ugly".
    - Tab rows, the session lane and chip rows scroll sideways instead of
      wrapping onto a second line.
    - Buttons and tabs never wrap. A label that does not fit gets a shorter
      word from the glossary, never a second line.
    - Headings balance their lines (`text-wrap: balance`), and paragraphs
      avoid a lone last word (`text-wrap: pretty`).
    - A long title ends with an ellipsis in breadcrumbs and lists. The page
      heading and the accessible name keep it whole.
    - Secondary words (such as "Corin is reading" beside an avatar) hide
      below 640 px, and the avatar keeps the name as its label.
    - The browser tests check every screen at 320, 360, 390 and 768 px wide,
      take a screenshot at each, and fail when an element overflows its
      container sideways.

## 3. Glossary for labels

| Say | Not |
| --- | --- |
| Preview as | View as, impersonate |
| Only you / only me | Private, GM only, admin |
| The party | Everyone, public, all players |
| Shared with Bree | Revealed to member 4 |
| Reveal… / Reveal now | Publish, unhide |
| Save for Session 12 | Queue, schedule |
| Opening scene | Strong start |
| Linked from | Backlinks |
| Mentioned without a link | Unlinked mentions |
| Start session / End session | Go live, End |
| Journal | My notes, personal pages |
| Signed-in devices | Sessions (for devices) |
| Sign out all other devices | Sign out everywhere |

## 4. Checks before the first release

A short moderated test with three DMs and three players who have not seen
the app, each task timed and each wrong turn noted:

1. A DM reveals one secret to one player only, then checks what that player
   sees.
2. A DM logs three things during a pretend session on a phone, one of them
   DM only, then shares the recap.
3. A player finds the NPC they met last session and adds a note only they
   can read.
4. A new DM creates a campaign and invites a player without help.

A task most people cannot finish unaided is a bug, fixed before the first
release.
