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
| A page's audience sat in the far right panel | NPC page | A line under the title: a box that says "The party sees this page" and changes it, and under it, in words, "Only you: 1 secret · Bree: 1 secret" |
| Five crest-yellow buttons on one screen, so none stood out | NPC page, session page | One crest-yellow action per area. **New page**, **Place in RaccoonVTT** in the side panel and **Send to RaccoonVTT** became secondary |
| Revealing was one tap with no choice of who learns it | Secret block | **Reveal…** opens a small panel: the whole party or chosen players, a line on what happens ("They see it right away, with a notice. You can hide it again, but anyone who read it will remember"), then **Share with Bree**, **Save for Session 12** or **Cancel** |
| Words a new DM would not know: Queue, Strong start, Backlinks, Unlinked mentions, View as, Names ready, a bare End | Everywhere | Save for Session 12, Opening scene, Linked from, Mentioned without a link, Preview as, Spare names for improvised characters, End session |
| No sign of how to edit or what can be added | NPC page | A dashed row at the end of the page: "Click any text to edit it. Type / for blocks, @ to link a page", with **Add text** and **Add a secret** |
| The DM-only chip under the phone's log field did not say what it applied to | DM phone | An audience switch fixed to the field itself, reading **Party** or **DM only**. When DM only, the field's border turns amber, the placeholder says "Log a note only you will see", and a line below says "Stays with you. Never goes in the recap" |
| The session lane used a legend to explain its colors | Session page | Each chip names its own state: Played, Tonight, Planned |
| No clear way to begin play | Session page | **Start session** under the title: "Starts the clock and opens the log here and on your phone" |
| "Party" and "My notes" tabs on the player's phone read alike | Player phone | Home, Browse, Party notes, Journal |
| A new campaign gave no starting point | New board | **Day one**: three numbered steps (invite players, add who they'll meet first, plan session 1), a "Who sees what" card that teaches the three audiences, and links to the sample campaign and to import. Once the steps are done, the pages changed last stand in their place (D-261225-23) |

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
   A card has two only where there are two ways to what it is for, each with
   fields of its own, as an invite by link and one by email.
   Everything else is a secondary button.
6. **Plain words.** A label says what happens ("Save for Session 12"), not
   what the feature is called inside the app. The glossary in section 3 is
   the source for labels.
7. **Teach in place.** Hints sit where the action is ("Type / for blocks"),
   empty sections say what goes there, and a new campaign shows its first
   steps. There is no tour to click through.
8. **Forgiving.** Undo on reveals and deletions, a 30-day trash, autosave.
   A reveal's undo hides the content again and says plainly that readers
   may remember it. A tap that takes something away for good with no Undo
   asks first: in a step that says what is lost, as **Discard my changes**
   does, or on its own spot for what takes a moment to make again, as
   **Revoke** of an invite does (D-261223-27).
9. **The same pattern everywhere.** Tabs under a title, a properties panel
   on the right, a box under the title for who sees it, the same controls on phone and
   laptop.
10. **Thumbs and keys.** 44 px targets and 16 px inputs on phones, `⌘K`,
    `/` and `@` on a keyboard, and every action reachable both ways.
11. **Text stays tidy on narrow screens.** J: "we should just be cognizant
    of text wrapping in narrow screens and becoming ugly".
    - Tab rows and the session lane scroll sideways instead of
      wrapping onto a second line. So does the formatting bar where its
      icons would take three lines of what the keyboard leaves, as on a
      320 px phone (D-261223-625). Such a row ends inside a button while
      more come, whose icon dims over its last 8 px, to half its strength.
    - Buttons and tabs never wrap. A label that does not fit gets a shorter
      word from the glossary, never a second line. Three kinds of button take
      one all the same, inside their box and only where a whole line is too
      short for them: one that names the sign-in provider, since the owner
      chose that name and it can be 40 characters long, one that ends a form
      or a step or is long by itself, as **Sign out all other devices** is,
      for a reader who enlarges the letters, and any button in a layout
      under 320 px, the width a larger interface size leaves of a small phone
      ([D-261223-605](m6-players.md#15-decisions)). All of them look the same
      at it, with 8 px over and under their lines, which are centered, or
      begin beside the button's sign where it has one.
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
| Only you / only me, and Only the DMs where there is more than one | Private, GM only, admin |
| The party | Everyone, public, all players |
| Shared with Bree | Revealed to member 4 |
| Share with Bree | Publish, unhide, reveal |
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

## 5. Layout and spacing

**Every page stands in one column, `PageColumn`**
(`client/components/PageColumn.tsx`), and none sets a width of its own.
`client/lib/pageLayout.test.ts` fails on one that does.

- A page beside the index is left-aligned. The index fills the left of the
  window, so the page starts at one edge whatever its width, and going from
  a list to a page to Settings moves nothing.
- A page with no index is centered: Your campaigns, New campaign, Account,
  Join a campaign and a page not found. Nothing stands on its left, so at
  the edge it would leave the window lopsided. Its title stays at the
  column's left edge.
- A page is up to 680 px wide, a list and a campaign's Home up to 760 px,
  and Settings, Members, Account and every form up to 560 px.
- A page's title, the lines under it, formatting bar and pictures end where its text
  ends, so the page has one right edge.
- A page's details stand beside its text from 1,024 px. With less room they
  stand between the title and the text, since where a person is, is what a
  player looks up most. Somebody who only reads has four of them there, and
  **Show all details** opens the rest under itself. A writer has one line,
  **Details** with the first facts, that opens the fields under itself. The
  Status and who sees the page stand under the title and nowhere else.
- Selecting text moves nothing. The formatting bar shows the same buttons
  whatever is selected, one that has nothing to do turned off, and all of
  them fit one row of the page's whole width.

**The space between two things says how much they belong together.** The
steps are `gap` in `client/lib/theme.ts`, and no other size stands between
two things:

| Step | px | Between |
| --- | --- | --- |
| `line` | 4 | the parts of one thing: a label and its field, a title and the line that explains it |
| `within` | 8 | a heading and what it heads, buttons in a row, chips, rows of a list, one field's controls |
| `between` | 16 | the fields of a form, words and their buttons, the cards of a page |
| `section` | 24 | a page's title and what it holds, one part of a page and the next |

A card holds its content 20 px from its edge. The card of a page before
sign-in holds the page's title too, 16 px above the rest. Three places keep
a size of their own: the inside of a control, such as an icon and its word,
the index's rows, 2 px apart so each is a whole target and the list fits,
and what stands beside a page's column, 32 px from it. A target smaller
than 44 px to the eye, such as a link on a line of its own, reaches past
its line with a negative margin, so the words keep their step. Where such
a target stands in a row that wraps, as under a page's title, the lines
that hold targets stand 16 px apart, so no two overlap. The labels beside
them, which only tell something, keep to lines 8 px apart.

**A page's text has its own rhythm** (`client/body.css`), the same read and
edited:

- Letters of 17 px in lines 1.6 times as tall, and about 85 of them to a
  full line. A longer line makes the eye lose its place on the way back.
- 12 px between paragraphs, 4 px between a list's items, 16 px around a
  quote, a table, an image and a secret's box, 24 px around a divider.
- A heading stands closer to what it heads than to what it follows: 8 px
  below it, and 32, 28 or 24 px above it by its level.
- A checklist's box is a target 44 px wide and as tall as its line, the one
  exception to rule 10. At 44 px it would reach into the next item, and
  items 44 px tall would stand further apart than paragraphs.
- Two spaces that meet do not add up: the larger one holds. The start and
  the end of the text, of a box, of a quote and of a table's cell add none.

**Nothing moves under a finger.** A second tap comes before the eye has
found out that the first one moved the page, and a tap that lands on
another player's row, or on the next page's **Restore**, can show
something that can't be taken back. So:

- Words that change with a choice hold their room from the start. The
  place is as tall as the longest words any choice there can bring, at any
  width and with any names, and says what is so while there is nothing
  else to say: "Nothing changed yet." (`client/components/HeldRoom.tsx`)
  The save status under a page's title holds the room of **Saving…**, and
  of **Not saved yet** while a text waits for an answer. **Saving…** comes
  with each pause and as a field is left. Where it fits on the row no
  more, it would push what stands under it down a line, and the press that
  left the field would miss what it was made on.
- What a control brings in comes on the side where it moves neither the
  control nor the ones beside it. The formatting bar's rows, a link's
  address or the table's tools, stand under its buttons, and over them where
  the bar rides above a phone's keyboard, since either way the buttons stay.
- What an answer moves can't hold room, such as a list whose row goes or a
  refusal that comes in. Where the next tap could then show, give back or
  delete something else, no press there does anything for half a second
  after they moved, as long as a double click may take. The controls keep
  their look and their focus. A press is judged by when it was made, not by
  a timer, since a slow phone can run a tap long after the finger made it.
  `usePressGuard()` takes the click (`client/components/rowsInPlace.ts` and
  `client/lib/pressAgain.ts`, files that RaccoonVTT and Hoard keep alike),
  so a tap on a sheet doesn't fall through to the backdrop and close it
  either. Enter pressed twice counts once as well, and Enter after Tab or
  an arrow always counts, since somebody went there.
- A guard refuses no press that nothing moved under, or a first tap would
  do nothing. So a list names a row's state to it only where that state
  moves the rows under it, and a button that turns into another in place is
  guarded alone. Nor does a list judge a press in a dialog or a menu drawn
  over the page from one of its rows. What stands above a list and pushes
  all of it down, such as a line in the form over the invites, is a move
  like any other, and the guard sees it by the list's own place.
- A sheet comes up under the finger that opened it and goes from under the
  one that closed it. So nothing in it, nor its backdrop, counts for its
  first half second, and what stood behind it, or the page that a link in
  it opened, does nothing for half a second after it has closed. The second
  tap of a double tap on **Done** would land on the **Revoke** of an invite
  there. Every sheet takes both from `useSheetGuard()`, in the same file. A
  sheet that an answer may make taller or shorter gives it its content too,
  so any change of its height is a move.
- A menu in the text, and a row of the formatting bar, go as one of their
  lines is pressed, and the text comes up right there. The second tap would
  put the cursor in another paragraph, or on a phone choose a word that the
  next letter writes over. So for half a second after that a second tap
  there does nothing either. A menu that stays, as where the page couldn't
  be made, holds back nothing once a later press or key closes it.
- What a press brings in stands where the finger is: the page that an answer
  opens, the field behind an **Add**, the list that **Try again** reads.
  **Forgot password?** comes up under **Save password**, and a second tap
  would leave Sign in and its "Password saved." for it. A second tap beside
  a field that has just opened would shut it again while it is empty. So
  that second tap does nothing either: `openAfterPress()`, `Add`,
  `TryAgain`, **Sign out** on a page for somebody signed out, and each
  answer to the sign-in provider's questions on `/sso` call the same guard.
  The buttons of the page's menu and of the account's take one press for a
  double tap, so the menu it opened stays open. A line that opens and closes
  in place, such as **Details**, takes both, since nothing is lost with it.
- After a press that brought something in or took it away, only a press
  within 48 px of that one is held back (`guardDoubleTap()` in
  `client/components/doubleTap.ts`). The second tap of a double tap lands
  there, and a quick tap elsewhere is meant for what stands there. A press
  by a key, a switch or a screen reader has no place, so it always counts.
  The press is the last one that made a click, so one under way elsewhere as
  an answer comes keeps its own. A line of the `/` menu does what it says
  before its click, so it hands over its place (WORDS-OPUS-8).
  The guards of a list whose rows move by themselves, of a sheet and of what
  stood behind it hold back every press in them, since the finger may have
  been on its way to any of it. So does the page where the answer to a read
  that nobody pressed for takes **Try again** away (WORDS-OPUS-9). Where a
  press took it away while that read was out, as **Cancel** in its step or
  another order of the list, nothing came by itself, and the next press
  counts (WORDS-OPUS-12). The page holds back every press by a finger or
  the mouse too, and none by a key, where a step, a card or a menu goes
  without one here, as once another DM took away what it asks about
  (`useGuardAsTaken()`, D-261223-624).
- A press leaves the field that had the focus as it goes down, and what the
  field does then can move the rows under it, as a new name does that goes on
  its list. The press would come up beside the button it went down on, and do
  nothing. So the name goes on its list once the press is over
  (`client/lib/useAfterPress.ts`). A press is over once the button comes up,
  and also as the system's menu opens, a key is pressed, the browser cancels
  the press or the window loses the focus, since no button comes up then. A
  right click makes nothing wait.

**A line of a control or a label is 20 px tall whatever the size of its
letters.** The browser rounds each size's letters to whole pixels inside
its line, so lines of 15, 16 and 17 px in one row stand up to 1.4 px apart.
Lines of one height stand level. Text that runs over several lines keeps
1.5 times its size, a page's text 1.6 and a heading 1.2, each rounded to a
whole pixel, so what stands under any number of them starts on one too.

## 6. Controls

**A control's look says what a tap does, before the tap.** There are eleven
kinds, each named for what it does, and each has one sign that no other kind
uses. `client/lib/kindLooks.ts` holds how every kind looks in every state.
`client/lib/kinds.ts` gives it Hoard's colors and sizes, and the parts in
`client/components` draw from it. RaccoonVTT has a table of its own with the
same kinds and signs, so someone who uses both apps learns them once.

| Kind | A tap | Its sign | Part |
| --- | --- | --- | --- |
| **Main** | does what this area is for | Solid yellow | `Button kind="main"` |
| **Act** | does something now, beside the main step | A box | `Button` |
| **Remove** | takes something away that nothing else holds | A box with red words after a red bin, a red door where somebody or a device leaves and nothing is deleted, or a red broken chain where a way to sign in is unlinked | `Button kind="remove"`, `AskTwice.tsx` |
| **Leave** | backs out, or takes a line out of a list where what it names stands on elsewhere, and deletes nothing | Words alone, an arrow left or a cross | `Button kind="leave"` |
| **Add** | puts in an empty place to fill, and saves nothing yet | A plus before quiet words, no box | `Add` in an `AddLine` |
| **Open** | shows or hides more, right here | An arrow down, turned up while open | `OpenButton`, `ShowMore` |
| **Go** | takes you somewhere else | An underline in a sentence, an arrow right at the end of a row | `Link`, `GoRow` |
| **Choose** | picks one of a few | One frame around all of them, a yellow ring on the one picked, or, where each takes a line, a circle on each and a yellow one with a dot on the one picked | `Choose`, `Circle` in `OnOff.tsx` |
| **Turn on** | turns one thing on or off | A box with a check, a switch at the end of its line, or an icon with a yellow ring | `TickBox` and `Switch` in `OnOff.tsx`, a button of the formatting bar |
| **Type** | takes words | A dark field with a bright edge | `Field.tsx` |
| **Fill in** | types a ready value into the field above it, and saves nothing | A flat gray patch with no edge | `NewPasswordField` in `Form.tsx` |

- **A solid yellow button is Main and nothing else.** What is chosen or on
  has a ring. Color is never alone: every kind keeps a box, a sign, an
  underline or its words beside it.
- **A ticked box is yellow with a check**, in a sheet and in a page's text.
  In a text somebody only reads it is no control: a smaller box with a thin
  dim edge, a gray check where the item is done, and "Done:" or "Not done:"
  for a screen reader. A box that is drawn like one to tap makes a reader afraid of
  changing somebody's list.
- **A few to pick from stand in view, in one frame.** Status and the text
  style are lists all the same: the details panel and the bar over the text
  have no room for all their answers (D-261225-45).
- **One solid yellow button is in view at a time**, a card, a banner and a
  step counted together, but for two whole ways to one thing (rule 5). An
  open line of a card of lines counts as an area of its own, since its person
  opened it and folding another would move what they tapped. On a new
  campaign's Home the step to do next has it, and a finished one doesn't.
- **A sign means one thing.** The eye shows something to players, the lock
  hides it from them again, the bin deletes, the cross closes, or takes out
  of a list what stands on elsewhere, the door lets somebody or a device
  leave, the broken chain unlinks, the mask is the name players see in place
  of the real one, the person is the app as one person sees it, the open book
  is the campaigns, the card is the account, and the triangle is work that
  waits on the person, as pages not saved do.
- **Three dots after the words** stand on a verb whose tap asks for something
  first, as **Share again…** asks who with and **Change…** what to name
  instead. An arrow down stands on a label or a box that says how things
  stand and opens the choice of it, or that shows and hides more right here.
  Nothing has both. A Remove has no dots, since its red already says that a
  question or an Undo follows.
- **The arrow of a box is bright,** in one color whatever the words before it
  have, so two boxes side by side open alike. A quieter one, or one in an
  audience's color, stands only at words without a box.
- **An icon alone** is a shape a kind can take, not a kind. It has a name for
  a screen reader and a target of 44 px.
- **An Act that helps a value beside it,** such as copying it, may stand
  without a box: its own icon before its words and 44 px to tap
  (`actQuiet`). It is never what a card is for, never without its icon and
  never beside another one, so the three ways to hand on an invite's link
  stay boxes.
- **The label of a part of a page changes who sees it.** Over a value, beside
  a real name and on a secret's first line, the words **Only you** or
  **Shared with Bree** are an Open without a box, in the audience's own color
  between its sign and an arrow down (`AudienceOpen`). Who can't change it
  reads the same words on the same spot, without the arrow. **Undo** of a
  change stands beside them. The page's own label is a box (`AudienceBox`),
  since it stands alone among words that only tell. A part's has none: it is
  inside the secret's frame or right over its field, and a second box there
  would weigh more than what it labels.
- **In a bar, one icon in two forms** says whether a thing is on, before words
  that stay, with the yellow ring as well while it is on. A
  switch never stands inside a box, where it reads as two controls. Where no
  icon has two such forms the switch stands after the words, without a box.
  No bar has either yet.
- **A pill** puts one of many in or out. Nothing in the app is one yet.
  Picked, a check of 14 px
  stands 6 px before the words, and the two together in the middle, with 12 px
  to the edge on both sides. The pill gives the check that room from the
  start, so it keeps its width. Where a long name meets the narrowest phone,
  its words end in dots before the room at the edges gives way, and the check
  never shrinks.
- **The sign, the words and what turns stand on one middle line,** the
  middle of the capitals, at most half a pixel off, with the same room over
  the words as under them. A line of text alone lands beside it at some
  sizes, so the words of a control and of an audience go into `Words`, and one
  rule in `client/globals.css` trims them to their capitals. A row of several
  lines puts each sign on the line it belongs to. `e2e/middleLine.e2e.ts`
  reads it from the painted pixels, in every kind and on the app's screens,
  and at the usual size a page's labels, a member's row and **Share again…**
  where they stand.
- **A link is a real link,** so it opens in a new tab when asked to, also
  where a whole row taps.
- **Nothing is drawn by hand.** `client/components/rawControls.test.ts` reads
  the client's source and fails on a control that no kind draws, but for the
  few it names, each with its reason. It does not see the box of a checklist
  in the text being written, whose elements TipTap makes and `client/body.css`
  draws, so `client/lib/theme.test.ts` holds that box to the look of a form's.

**What an Add opens or a list empties keeps its place.** A field with
nothing in it is one line, a plus and its name, with no label above it. Once
its control has shown, its label and an Add stay until the page is opened
again, so a field emptied by a tap moves nothing below it. A list that stands
in the page has an arrow turned up at the end of its field, since a finger
has no Escape. It counts half a second after the list opened, because it
stands where the button that opened it stood. A tap beside such a list does
not shut it, as it does a menu's: the list pushes down what is under it, so
that would move the page under the finger.

**A menu is a list of lines.** The page's, a cover's and the account's are
one part, `Menu.tsx`: lines 44 px tall that touch, each with its sign, its
words on one shared edge and, where it opens more or goes elsewhere, its
arrow at the end. One line in it sets apart what takes something away.

- It hangs over the page, under what opened it, so opening it moves nothing.
  What a line asks for opens right under that line. For half a second after
  the lines under it have moved, none of them takes a tap (`useMenuGuard()`).
- It closes on Escape, which gives the focus back, on a tap beside it, as the
  focus leaves it, and on an Android phone's Back, which then stays on the
  page. A browser without `CloseWatcher` leaves the page, as from anywhere.
- A refusal that comes once it was closed opens it again, with the words
  under their line, and never while a sheet is open (`useMenuOpen()`). It
  comes at a moment nobody chose, so its lines wait half a second as well.
- It is plain buttons and links and no `role="menu"`, which would take the
  arrow keys and leave Tab out.

**A sheet over the page closes on the browser's Back,** as on Escape, since a
swipe from a phone's edge is how people get rid of what lies over a page. The
index on a phone, the audience picker, a cover's sheet, an image's, an
invite's QR code and the question before **Reload** hold one step of the
browser's history while they are open (`useBackShuts()` in
`client/lib/navigation.ts`). Closed any other way, a sheet takes its step with
it, so no Back does nothing, and a page opened from the index takes the
step's place.

**A card of lines shows what is there and opens one thing at a time**
(`client/components/Folds.tsx`), where every form at once would bury the
one somebody came for.

- A line is 56 px tall and all of it is the button. While it is shut it says
  what is in it, smaller than its title: a value, a count, or **Done** and what
  came of it. On Account, and on a phone's Who knows what, the title keeps one
  line, and a value that doesn't fit beside it goes under it. An account
  without a password reads "Not set".
- A tap opens the part right under its line, and more than one may stand
  open. What was typed in a part is still there after its line was shut.
- Nothing in the card opens or folds by itself while somebody looks at it. A
  step that gets done stays open until the page is opened again.
- On a page that is mostly such lines, as Account, a tap puts the cursor in
  the first field, unless the part also shows what somebody may only want to
  read, as who is linked. A screen reader says the words above a form with its
  button. **Cancel** shuts the line and drops what was typed, and the
  browser's Back shuts the line opened last before it leaves the page, since
  people press it to shut what they opened (`useOpenLines()`). Forward opens it
  again, and no two steps of that history show the same lines. A sheet that was
  shut stays shut, so Forward onto its step goes back from it at once.
- A form in a line says it worked in one word at the end of its buttons,
  "Saved", whose room is kept. On a phone, where the main button fills that
  line, the word stands under it. What takes a sentence, as an error, stands
  under the buttons too, so neither of them moves.
- For half a second after a line of Account shuts, or a form there gives way
  to what it did, nothing on the page takes a press, since what stood under it
  comes up to where a second tap lands.

**Every kind has the same states.**

- **Under a mouse** a box gets a brighter edge and a kind without a box the
  raised fill. Yellow never means "under the mouse". A finger leaves no such
  mark behind.
- **Focus** is the yellow ring, 2 px wide and 2 px out, and inside the edge
  where the parts of a frame touch.
- **Off** has no color: no yellow, no red and dim words. The button stays in
  reach of the keyboard, and words near it say what is missing.
- **Busy** keeps the color, the words, the width and the focus, and takes no
  second tap. Once the wait passes 300 ms a spinner takes the sign's place,
  or stands before the words of a button without one, and a screen reader
  hears once what goes on ("Saving"), since many say nothing of `aria-busy`.
  A circle of eight dots, from large to small, stands still in place of the
  spinner for whoever asked for less motion. What is armed or chosen keeps
  the colors that say so. Each row of a list waits for itself, so an answer
  to one row's question is never lost while another's is out. Numbers of a
  wait, as an upload's, stand beside the button and never in it.
- **A Remove that asks in a step** opens it under itself and stays where it
  is, open as **Open** is, so a double tap closes the step again and never
  answers it (D-261223-49). `AskStep.tsx` is that step, for every place that
  asks. It always says its question in words, "Leave Lanterns of Vel? You
  lose access at once.", with the red button and **Cancel** under them. The
  focus goes to the question and not to the button that acts, and **Cancel**
  gives it back to the button that asked. A step that opens past the
  window's edge scrolls into view, with none of its controls where the finger
  is (`client/lib/stepScroll.ts`). What deletes the most stands last on its
  page, which then has nothing more to scroll, so the page gets empty room
  under its last card for it. The step takes room under itself only where it
  holds what follows away from the finger. Where the window is too short for the question and the
  button that acts, the question stays in sight and the button waits under
  the finger's place. The step is about what stood there as it opened. Once
  that is gone, as when another tab or another DM took it away, wrote another
  or did the same, the step closes for good and the focus goes back to the
  button that asked. Where the change only words the question anew, as with
  the fields a new type would drop, the step stays and takes no press for half
  a second. An open picker follows the same rule. One question comes with no
  press on a button: a typed real name or value that more people see by now,
  or that another DM wrote anew meanwhile, asks under its own field
  (D-261225-15, D-261225-21). The focus stays where the person types, a
  screen reader hears it as a status, and it takes no press for its first
  half second either.
- **A Remove that asks on its own spot** keeps its bin and says "Revoke?"
  after it, with a red edge, over the end of its line, so nothing in the line
  moves. The next tap acts, though not within the first half second,
  so a double tap never answers its own question. A tap elsewhere, Escape and
  the focus leaving put it back. After a finger's tap or a mouse's click so do
  10 seconds without an answer. One the keyboard or a screen reader opened has
  no clock, and none ends while the keyboard is on it, since hearing the
  question may take longer than any time given it (D-261223-48). Rule 8 says
  which ones open a step instead.
- **In forced colors,** as Windows has them in high contrast, the browser
  drops every fill and every shadow and draws every edge. The end of
  `client/globals.css` brings back what only those say, in the system's own
  colors and on the same boxes: Main is solid, what is picked has an edge,
  and what is off is dim. An Add gets no box, since its box would lie over
  the words above it. `e2e/forcedColors.e2e.ts` checks it on the dark ground
  and on the light one.

**Where a control stands says as much as its look.**

- **A step ends at the right,** Cancel and then Main, where a thumb is: over
  the page, and in every column up to 480 px wide, as a phone's page, a
  laptop's side panel and the card of a page before sign-in are. In such a
  column Main fills what Cancel leaves, and a second step that doesn't fit
  beside Main fills the line it goes to. Where Main's words change with what
  is chosen, as in the sharing sheet, Cancel stands at the line's left end at
  every width, so no words of Main move it. On a laptop that Main is as wide
  as its words and stays 100 px away from Cancel, where nobody on the way
  back presses it, and a name too long for that is cut in the button and
  stands in full in the line above it. In a layout under 320 px that Main
  holds the room of two lines, since one is too short to say whom it shares
  with. Only a form of a page with more room ends at the left, Main and then
  Cancel, under its fields. Where the two don't fit one line, Cancel stands
  under Main on either side. `Foot` knows all of it. Any other button is as
  wide as its words, a red one always, since a wide red one looks like the
  thing to press.
- **What takes a whole thing away stands at the right end** of the last
  section of its page, with what is lost at its left (`LostLine.tsx`). Where
  those words need the width it stands under them, at the right end still.
  It always asks first, and the button that then does it never lies where
  that one was tapped. In a row or a menu what takes something away is the
  last thing at the right too, never beside a Main, so nobody looks for it in
  two places. Under a Main that fills its line it has a line of its own.
  **Delete page** and **Remove cover** stand there as well, and act at once,
  since the words that answer bring **Undo**.
- **An Add stands where what it adds will appear,** on the same left edge:
  its words 8 px under other words, and 16 px under something with a target
  of its own. Two Adds of one place share a line.
- **Words and icons without a box hang.** Their letters or their drawing stand
  on the column's edge, and the target reaches past it. `data-hangs` marks
  them for the layout checks (`e2e/layout.ts`).
- **An arrow comes last in what it goes with,** with the value or the count
  right before it. Other buttons of the row stand after the arrow where a list
  is wide, as in the Trash, or on a line of their own under it, from the edge
  of the row's words.
- **44 px to tap, and 4 px between two targets.** Three places keep a size of
  their own: the icons of the formatting bar touch, as one set, and are 36 px
  wide at the least beside a mouse alone, before their row breaks, but on a
  phone's bar 44 px always, the index's rows at the side are 36 px beside a
  mouse and 44 px where a finger can tap, and a checklist's box is as tall as
  its line.
- **Nothing moves under the finger.** The test: a second tap in the same
  place, half a second later, hits the same control or nothing. Words that a
  tap or a choice changes have the room of the longest of them from the
  start. What a line, a fold or a menu opens may push what is below it.
