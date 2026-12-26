import type { Role } from "#shared/campaigns.ts";
import { splitDocument } from "#shared/editor/secrets.ts";
import { BASE_MAX, cleanTitle, fieldValue, pageTitleProblem, pageWideFields, textFieldProblem, type AudienceIds, type FieldValue, type LinkMap, type LinkTarget, type Page, type PageAudience, type PageCover, type PageProperties, type PageSecret, type PropertiesInput, type RevealItem } from "#shared/pages.ts";
import { fieldOf, OTHER_NAMES, type PageType } from "#shared/pageTypes.ts";
import { wellFormed } from "#shared/wellFormed.ts";
import { ApiError } from "./api.ts";
import { idsOf } from "./audienceIds.ts";
import type { SaveRequest } from "./autosave.ts";
import { applyNames, changedNames, DRAFT_MAX, editsChanging, mergeNames, NAMES_MAX, namesEdits, ownEdits, propertiesInput, withSent, withTitle, type CopyDrafts, type CopyProps, type KeptNameEdit, type NamesEdit } from "./deviceStore.ts";
import { DMS_ALONE, moreSee, refusedUnseen, type NotSeen } from "./moreSee.ts";
import { fieldGoneWords, PAGE_WORDS, pageReadWords, pageRefusal, textProblemWords, titleProblemWords } from "./pageWords.ts";
import { withItemAudience } from "./revealWords.ts";
import { saveFailure } from "./saveOutcome.ts";
import { valueRefusal } from "./valueRefusal.ts";
import { keysOf, later, latestOf, mergeProps, onlyKey, onlyOf, partOf, seenIn, textIn, TITLE, upTo, withDraft, withoutKeys, withoutOlder, withoutTyped, type Edit, type Typed } from "./typedEdits.ts";

export { NAMES_MAX, namesEdits, TITLE };
export type { NamesEdit };

/**
 * What a page's screen knows of its page, and every change to it, as one
 * reducer (docs/design/m3-pages.md, sections 5.3 and 8, and commit 2's
 * review, rounds 1 and 2). pageStore.ts runs it: it sends what
 * `nextToSend()` names and feeds each answer back as an event.
 *
 * - **One request at a time.** Reads and writes wait in one queue and go
 *   one by one, so the server sees them in the order they were made and
 *   each answer is the newest the screen has: no read can overtake a
 *   write, or answer over one (M3B-ASTRA-07).
 * - **`server` is the last answer.** What shows is that page, with each
 *   field's draft over it. Writes are built from `server` when their turn
 *   comes, so a quick second removal builds on the first (M3B-ASTRA-02),
 *   and a failed read leaves the last answer to build on.
 * - **Drafts.** Typing makes a draft, and Enter, blur, the title's pause or
 *   a choice submits it. A draft goes only once its last write is answered,
 *   so neither an answer nor a read replaces newer typing or a newer
 *   submission (M3B-ASTRA-01), a choice shows its pick until then
 *   (OPUS-14), and a draft that keeps what the server stored stays as
 *   typed, with its spaces, until the server's value changes (OPUS-13).
 *   A submission is sent unless a queued write already sets its value,
 *   so a revert while a save is out is sent rather than skipped.
 * - **Values only some read.** A field's true value is a draft under a key
 *   of its own (`onlyKey()`) beside the field's page-wide one, so its text
 *   waits, goes and is kept on the device as every other does
 *   (docs/design/m4-audiences.md, section 5.10). Its write, and a real
 *   name's, says what the screen its text was typed on showed (`Seen`),
 *   and where the page holds something its DM has not seen the field asks
 *   (`asksOf()`, D-261225-15, D-261225-21).
 * - **Access.** A change of role or archive starts a new epoch: the page
 *   hides at once and the writes wait, until a read of the new epoch says
 *   what the account may still do. Drafts and queued writes go only when
 *   the page can no longer be written (M3B-SEC-01, M3B-ASTRA-09). Every
 *   change hides it, a promotion too, since what shows may have been read
 *   under a role the shell never saw, such as a DM's for a moment between
 *   two answers that both said Player.
 * - **Close.** When the screen closes, `close` submits each typed draft
 *   that parses and the name being added, as a blur would, and drops the
 *   reads. The writes still go,
 *   one at a time, each checked against the sign-in before it goes, and the
 *   store ends once none is left (D-261202-33). An edit is never lost to a
 *   tap away during a slow save.
 * - **End.** `end` drops everything unsent. The store ends when the
 *   sign-in it began under has ended, and on `409 session_changed`, which
 *   the server answers to a request named for a session the cookie no
 *   longer is, so the page says another sign-in took over and keeps
 *   nothing it read (M3B-ASTRA-06, D-261202-34, M3B-ASTRA-18).
 * - **The body.** The editor's saves are writes in the same queue
 *   (section 5.5), so a body save never overlaps a read or another write,
 *   waits behind a membership change's read, and goes with the other
 *   writes when the page can no longer be written, and with them when the
 *   screen closes. The editor builds each from its own document and
 *   handles its own refusals, so its answer only sets the body, its
 *   revision and the links on `server`.
 * - **Kept on the device.** While the tab holds the page's lock, its copy
 *   on the device keeps every property write not yet acknowledged
 *   (docs/design/m3-pages.md, section 5.6), so a title, Other names or a
 *   field changed offline is not refused: a write that met no answer waits
 *   in `held`, its draft still submitted, until the connection comes back
 *   (`resend`). A copy's own properties go back through the queue as one
 *   write (`props`), whose refusals its sender handles. Every property
 *   write made or held while the copy is kept is the copy's (`kept`): it
 *   asks the copy just before it goes, and goes with the copy when this
 *   tab lets it go (M3D-ASTRA-22).
 * - **Owed, not dropped.** While the copy is kept, a title, a name or a
 *   field leaves it only when an answer to that very write says so: it was
 *   stored, or it was refused where the person reads why. A write this
 *   screen gives up, as a page turns read only under it, and one refused
 *   where nobody reads the words, moves to `owed`, which the copy keeps
 *   for whoever takes it up next to send (TYP-OPUS-2).
 * - **Other names are one list.** The screen keeps the whole list it
 *   intends (`names`), at most 10, and nothing else for them: an add or a
 *   remove changes that list, and a names write, built from it when its
 *   turn comes, sends it whole, so a write sent again lands as once and
 *   no edit goes twice or is lost to another (M3D-ASTRA-15). A copy's list
 *   sent again joins it, with the person's edits made before over it.
 * - **Other names across writers.** The intended list keeps the server's
 *   list it was built on (`namesBase`), which each write sends as
 *   `otherNamesBase`. A `409 names_changed` answers with the list another
 *   writer left, and this screen's edits since the base go once onto it,
 *   by `matchKey()`, and are sent again. A second refusal shows the stored
 *   list and says so, rather than merging without end
 *   (docs/design/m4-audiences.md, section 5.8, M4-NAMES-BASE).
 */

export type Membership = { role: Role; archived: boolean };

/** What the screen a text's typing began on showed of what it goes over, which its write and the page's copy carry. */
export type Seen = {
  /**
   * The title's alone: whether the screen showed an alias when the DM began
   * typing it, so the write says the name the DM wrote, the real one or the
   * page's own, whatever a read shows later (B3-FABLE-17, M4C3-ASTRA-08).
   * Recorded as true or false on each title draft. Absent reads as false.
   */
  sawAlias?: boolean;
  /** Whom a value only some read, or the real name while an alias stood, was set for, so the server refuses a text typed for fewer than see it by now (D-261225-15). Absent reads as the DMs alone. */
  saw?: AudienceIds;
  /**
   * A value's alone: the text its own was typed over, "" for none, then each
   * this screen sent since that may be stored though its answer was lost, so
   * it never goes over another DM's (D-261225-21). The title's are the
   * page's (`knownTitles()`).
   */
  base?: readonly string[];
};

export type Draft = Seen & {
  /** What the field shows, as typed. */
  value: string;
  /** Raised by each keystroke, so a write knows which draft it carries. */
  version: number;
  /**
   * `typing`: changed since it was last submitted. `submitted`: its value
   * is queued, sent, or what the queued writes leave. `saved`: the server
   * stores its value, kept as typed. `refused`: its write was refused.
   */
  state: "typing" | "submitted" | "saved" | "refused";
  /** A refusal's words, or a problem found before sending. */
  error: string | null;
  /** It did not go as it was submitted: its field asked first, or it met no answer. So the page says it is not saved yet, and a question that comes stands beside it (`asksOf()`). */
  waited?: true;
  /** What the refusal that made its field ask said the page holds, until an answer shows it. */
  refused?: NotSeen;
  /** Which edit it is, one for each keystroke, which its write and the page's copy carry. */
  edit: Edit;
};

/** A field write refused as `invalid_body`, read again to tell whether the page's type took the field away. */
export type GoneCheck = { key: string; value: FieldValue | null; type: PageType; words: string };

/**
 * A write waiting in the queue. `kept` marks a property write made or held
 * while this tab keeps the page's copy: the copy's, it goes only while the
 * copy is still its hold's, and goes with it (M3D-ASTRA-22).
 */
export type Op =
  | { id: number; epoch: number; kind: "read"; check?: GoneCheck; /** The page's audience changed on this screen after it was sent. */ shared?: true }
  /**
   * What its draft's screen showed goes with it, through a hold, a retry and
   * the device's copy (M4C3-ASTRA-08, D-261225-15).
   * `itself` marks one nobody pressed for, as its question went
   * (`answeredItself()`): refused as well, it says so in words, so a
   * screen and a server that disagree never go on asking each other.
   */
  | ({ id: number; epoch: number; kind: "set"; key: string; value: string | number | null; version: number; edit: Edit; kept?: true; itself?: true } & Seen)
  /** A names write's turn. It carries no names: its request is the intended list as it stands when the turn comes. */
  | { id: number; epoch: number; kind: "names"; kept?: true }
  | { id: number; epoch: number; kind: "type"; to: PageType }
  /**
   * `ask` is the store's own number for the editor's call, which its answer
   * settles. `follows` names the body save this one was handed over behind
   * as the screen closed: once that save is stored, this one builds on its
   * revision (D-261202-33). `again` marks a save the store sends a second
   * time, ahead of the one behind it, because its first answer was lost
   * (`followUp()`).
   */
  | { id: number; epoch: number; kind: "body"; req: SaveRequest; ask: number; follows?: string; again?: true }
  /**
   * A device copy's title and fields, sent again as one write, settling the
   * sender's call `ask` (section 5.6), which `again` says, or a page picked
   * in a field, the person's own. `names` sends the intended Other names
   * with a copy's, as its list joined it.
   */
  | { id: number; epoch: number; kind: "props"; input: CopyProps; ask: number; names?: true; again?: true; kept?: true }
  /**
   * A DM's alias or a value only the DMs see (client/lib/trueValues.ts),
   * settling its caller's `ask` with the route's answer or its error. It
   * goes in its turn, so no read sent before it answers after it
   * (M4C3-ASTRA-12), but it is never the copy's, never held and never sent
   * again: its caller shows a refusal and the DM acts on it.
   */
  | { id: number; epoch: number; kind: "values"; body: PropertiesInput; ask: number }
  /**
   * A DM's reveal or hide of one of the page's items, a secret, the real
   * name or a value (client/lib/reveals.ts), sent through the audience
   * route by the store's caller and settling its `ask`. It goes in its
   * turn, as a value's write does, so no read sent before it answers after
   * it and shows the item's audience as it was (M4C3-ASTRA-12), and like
   * one it is never the copy's, never held and never sent again. A
   * writer's change to the cover (client/lib/covers.ts) goes as one too,
   * through the cover route.
   */
  | { id: number; epoch: number; kind: "reveal"; ask: number };

export type PageState = {
  /** The last ID or version given out. */
  next: number;
  /** Raised by each change of membership. */
  epoch: number;
  membership: Membership;
  view: "loading" | "checking" | "ready" | "gone" | "failed";
  /** Why the page could not load, while `view` is `failed`. */
  error: unknown;
  /** The page as the last answer gave it. */
  server: Page | null;
  drafts: Readonly<Record<string, Draft>>;
  /**
   * The Other name being added, open while not null. `submitted` makes Enter
   * then blur one add (M3B-ASTRA-08). `held` is a name typed as the names
   * locked, or carried from the page's last screen in this tab: it shows
   * as typed, and is added once the names open (D-261202-43).
   */
  nameDraft: { value: string; version: number; submitted: boolean; held?: true } | null;
  /** The whole list of Other names the screen intends, while it may differ from the server's, else null (M3D-ASTRA-15). */
  names: readonly string[] | null;
  /**
   * The server's list `names` was built on, which a names write sends as
   * `otherNamesBase`, so the server takes it only over that list
   * (M4-NAMES-BASE). Read only while `names` is not null.
   */
  namesBase: readonly string[];
  /** The list the names write out now sends, while one is out. */
  namesOut: readonly string[] | null;
  /** The base the names write out now sends, while one is out. */
  namesOutBase: readonly string[] | null;
  /**
   * The intended list was merged once onto the list a `names_changed`
   * answered, so another such refusal shows the stored list and stops
   * (M4-NAMES-BASE).
   */
  namesMerged: boolean;
  /**
   * A names write met no answer, so the server may hold its list or not:
   * until an answer says, the intended list goes whatever the last answer
   * showed, as the server may hold one this screen never saw (M3D-ASTRA-14).
   */
  namesUnsure: boolean;
  /**
   * The lists names writes sent that met no answer since the last answer
   * that showed the stored list, newest last: the server may hold any of
   * them. A stored list equal to one of them is this screen's own, so the
   * intended list goes on it as its base rather than merging this
   * screen's edits again (M4-NAMES-BASE).
   */
  namesSent: ReadonlyArray<readonly string[]>;
  /**
   * Other names edits this screen gave up, each with why, waiting for the
   * page's copy to keep them apart as values to add or remove again: the
   * names a merge or a copy's list put past the bound, and every edit a
   * second `names_changed` stopped. So no name the person typed goes
   * without a word (M4-NAMES-BASE). The copy takes them (`namesAsideKept`).
   */
  namesAside: ReadonlyArray<{ edit: KeptNameEdit; why: string }>;
  /**
   * Why the Other names wait, read only, showing `list` (D-261202-42): a
   * copy of this page on the device holds that list and this screen has not
   * taken it up, or the list went without a take-up and the names wait for
   * the read that shows them as stored, any read from the op `after` on,
   * with that read's refusal while it failed (M3D-R7-OPUS-1).
   */
  namesWait: NamesWait | null;
  /**
   * Whether the list a copy on the device holds is this screen's own: it
   * took that list up (`adoptNames`), or the list is the one it wrote into
   * the copy it holds. Taking the copy up (`keep`) alone never makes it so,
   * so the names open with the copy's list as their base (M3D-ASTRA-37).
   */
  namesOwn: boolean;
  namesError: string | null;
  queue: readonly Op[];
  /** The requests out now: one at most, as `nextToSend()` allows. */
  sent: readonly Op[];
  /** Property writes that met no answer while the device keeps a copy, waiting for the connection (`resend`). */
  held: readonly Op[];
  /**
   * How many requests in a row that carried something of the person's met no
   * answer. From the second on, the status of what waits says that the
   * server can't be reached (`shownStatus()` in client/lib/editorWords.ts).
   * Any answer ends the row, also a read's. A read that meets none counts
   * for nothing: it may have failed hours before anything was typed
   * (WORDS-OPUS-11).
   */
  unanswered: number;
  /** The last edit of the title and each field on this screen, by key. */
  typed: Typed;
  /**
   * What this screen wrote, no longer sends and has no answer for, and the
   * text it no longer shows, while this tab keeps the copy they stay in.
   */
  owed: CopyProps | null;
  owedDrafts: CopyDrafts | null;
  /**
   * The title this screen's own was typed over, and each title it sent since
   * one was last stored, which the page may hold though its answer was lost.
   * The page's copy keeps them (`knownTitles()`), so the server can tell a
   * newer name from this device's own (D-261223-47). One refused for good
   * leaves them, since another DM may give the page that very name later,
   * unless an earlier try of it met no answer (`unheard`, TWS-05).
   */
  titleOver: string;
  titlesSent: readonly TitleSent[];
  /**
   * The texts this device held of the page to send as the screen opened, by
   * key: its person's own, which this tab's sender may store before the
   * screen has read them (SAY-OPUS-10), until one saved here goes over them
   * or an answer tells of them (`devicesUntold()`).
   */
  deviceTexts: Readonly<Record<string, string>>;
  /** The last title of this screen's the server stored, which a later one of the device's goes over, typed in another tab before it read this one (TYP-OPUS-7). */
  titleStored: { title: string; edit: Edit | undefined } | null;
  /** Whether this tab keeps the page's copy on the device, so a write that meets no answer waits rather than being refused. */
  keeps: boolean;
  /** Writes wait for a read of the current epoch, after a change of membership. */
  paused: boolean;
  /** Appendix G's words for a field the type took away, shown at the top of the panel. */
  notice: string | null;
  /** Field checks whose read failed, or that a closed screen makes no more, run again on the next read that answers (M3B-ASTRA-12). */
  checks: readonly GoneCheck[];
  /** Why that read failed, shown with the panel's notice until a read answers. */
  readError: string | null;
  typeError: string | null;
  /** The screen closed: the writes left still go, and the store ends once none is left (D-261202-33). */
  closing: boolean;
  /** Ended by `409 session_changed`: another sign-in took over this device (D-261202-34). */
  sessionChanged: boolean;
  ended: boolean;
};

/** A title this screen sent, by its edit, or with `along` one of the device's that the title typed meanwhile goes over (`devicesUntold()`), and no title typed after that one (NL-07). */
export type TitleSent = { title: string; edit: Edit | undefined; unheard: boolean; along?: true };

/** Why the Other names wait, and the list they show meanwhile (`PageState.namesWait`). `error` is why the read they wait for failed, null where it hasn't. */
export type NamesWait = { list: readonly string[]; until: "copy" } | { list: readonly string[]; until: "read"; after: number; error: unknown };

/** A properties write's answer: the properties, the link map, and for a writer the labels that go with that map (M4C3-OPUS-13). */
export type PropertiesAnswer = { properties: PageProperties; links: LinkMap; labels?: Record<string, string> };

/** A body save's answer: the body sent and its revision, the link map, and for a writer the labels that go with that map (M4C3-OPUS-14). */
export type BodySaved = { bodySaved: { body: unknown; bodyRev: number }; links: LinkMap; labels?: Record<string, string> };

export type Outcome = { page: Page } | PropertiesAnswer | BodySaved | { revealed: true } | { error: unknown };

export type PageEvent =
  /** `byItself`, nobody pressed for it, so what the screen says of the last one stands until its answer. */
  | { type: "read"; byItself?: boolean }
  /**
   * `edit` is the keystroke's own, which the page's store gives it, or the
   * one a text typed on another screen was typed as, with what that screen
   * showed (`seen`), else this one's.
   */
  | { type: "type"; key: string; value: string; edit?: Edit; seen?: Seen }
  /** `clears`: a value only some read goes with its reveal history, which an emptied field alone never does (B4-FABLE-4). */
  | { type: "submit"; key: string; clears?: true }
  | { type: "choose"; key: string; value: string; edit?: Edit }
  | { type: "openName" }
  | { type: "typeName"; value: string }
  | { type: "submitName" }
  | { type: "removeName"; name: string }
  | { type: "changeType"; to: PageType }
  | { type: "saveBody"; req: SaveRequest; ask: number; follows?: string }
  /** A body save handed over behind another met no answer: that one goes again first, unchanged, for its own call. */
  | { type: "sendAgain"; req: SaveRequest; ask: number }
  | { type: "sendProps"; input: CopyProps; ask: number; names?: boolean; again?: boolean }
  /** Edits typed in another tab, which the page's copy brought: what this screen holds of those keys from before them goes. */
  | { type: "supersede"; by: Typed }
  /** Edits another tab took out of the page's copy, stored or gone over by a later one: they and any before them leave this screen too, which reads the page again when it held one. */
  | { type: "takenOut"; edits: Typed }
  | { type: "sendValues"; body: PropertiesInput; ask: number }
  | { type: "sendReveal"; ask: number }
  /**
   * A copy's Other names, taken up again, join the list this screen
   * intends, on the base the copy kept with them, if any, and with the
   * lists its writes sent that may have been stored without an answer.
   */
  | { type: "adoptNames"; list: readonly string[]; base?: readonly string[]; sent?: ReadonlyArray<readonly string[]> }
  /** The page's copy kept the first `count` of `namesAside` apart. */
  | { type: "namesAsideKept"; count: number }
  /** A copy's Other names were refused for good and kept apart: the list goes back to the server's. */
  | { type: "dropNames" }
  /** The Other names list this device's copy of the page holds now, or null for none (D-261202-42). */
  | { type: "deviceNames"; list: readonly string[] | null }
  /** A name typed on the page's last screen in this tab as its names locked, typed again here (D-261202-43). */
  | { type: "carryName"; value: string }
  /** A held name goes: handed to the page's next screen, or its sign-in or epoch ended (D-261202-43). */
  | { type: "dropName" }
  /**
   * The page's copy sends the edit `edit` of `key` again: its field shows
   * its text, submitted, until that write is answered, so what a person
   * typed never jumps back to the page's older value while it waits.
   * `seen` is what the copy says of it.
   */
  | { type: "waits"; key: string; value: string; edit: Edit; seen: Seen }
  /** A text of the page's copy, sent again as the edit `edit`, was refused by `refused`: its field asks (`asksOf()`). */
  | { type: "ask"; key: string; value: string; edit: Edit; seen: Seen; refused: NotSeen }
  /** The field of `key` is taken off the page with what was typed in it, which goes as a field left does. */
  | { type: "leave"; key: string }
  /** The DM read a text's question, which named those who see its part, `saw`, and what it holds, `over`, and saves it all the same. */
  | { type: "save"; key: string; saw: AudienceIds; over: string }
  /** The text typed of `key` goes, and what the page holds shows. */
  | { type: "drop"; key: string }
  /** The page's copy keeps these edits apart with why, by ID: their fields show the page's values again. */
  | { type: "keptApart"; edits: ReadonlySet<string> }
  /** This tab took or let go of the page's copy on the device. */
  | { type: "keep"; on: boolean; /** The edits the device said it recorded, by ID. */ recorded?: ReadonlySet<string> }
  /**
   * The audience a DM's change of the page, or of `item` inside it, answered
   * (docs/design/m4-audiences.md, sections 5.2 and 5.12), shown at once,
   * with a read queued behind any out now. A page's change goes beside the
   * queue, so a read may be out that began before it: the answer to one
   * keeps this audience, or the page would show the old one for a moment.
   */
  | { type: "audience"; audience: PageAudience; item?: RevealItem }
  /**
   * The page's cover a write answered (docs/design/m4b-covers.md, section
   * 5.1), with the page's `updatedAt`, shown at once with a read queued
   * behind any out now, as the audience's is, so an answer to a read sent
   * before the write never leaves the old cover.
   */
  | { type: "cover"; cover: PageCover | null; updatedAt: string }
  /** The connection came back, or the tab was shown again: held writes go again. */
  | { type: "resend" }
  /** The connection came back. What failed without it counts as one failed try. */
  | { type: "connected" }
  | { type: "membership"; role: Role; archived: boolean }
  | { type: "close" }
  | { type: "sending"; id: number }
  | { type: "skip"; id: number }
  | { type: "answer"; id: number; outcome: Outcome }
  | { type: "end" };

/** What a queued op sends: a read, a properties write, **Change type**, a body save, a copy's properties, which settle `ask`, or a DM's alias or value only the DMs see or reveal of an item, which settles its own. */
export type Request =
  | { kind: "read" }
  | { kind: "write"; body: PropertiesInput; ask?: number; copy?: true }
  | { kind: "retype"; to: PageType }
  | { kind: "body"; req: SaveRequest; ask: number }
  | { kind: "values"; body: PropertiesInput; ask: number }
  | { kind: "reveal"; ask: number };

/** A write of the page's copy that never went: the copy ended or another tab holds it now. Neither held nor said. `recorded`: the edits the device said it recorded, by ID, which are the copy's to send. */
export class CopyEnded extends Error {
  readonly recorded: ReadonlySet<string>;
  constructor(recorded: ReadonlySet<string>) {
    super("The page's copy on this device has ended.");
    this.recorded = recorded;
  }
}

/** A write of the page's copy that never went, since another tab of this device took an edit of it out of the copy. Neither held nor said. */
export class TakenOut extends CopyEnded {}

export function initialPage(membership: Membership, deviceTexts: PageState["deviceTexts"] = {}): PageState {
  return {
    next: 1,
    epoch: 0,
    membership,
    view: "loading",
    error: null,
    server: null,
    drafts: {},
    nameDraft: null,
    names: null,
    namesBase: [],
    namesOut: null,
    namesOutBase: null,
    namesMerged: false,
    namesUnsure: false,
    namesSent: [],
    namesAside: [],
    namesWait: null,
    namesOwn: false,
    namesError: null,
    queue: [{ id: 1, epoch: 0, kind: "read" }],
    sent: [],
    held: [],
    unanswered: 0,
    typed: {},
    owed: null,
    owedDrafts: null,
    titleOver: "",
    titlesSent: [],
    deviceTexts,
    titleStored: null,
    keeps: false,
    paused: false,
    notice: null,
    checks: [],
    readError: null,
    typeError: null,
    closing: false,
    sessionChanged: false,
    ended: false,
  };
}

/** A stored value as the field's text: "" for none. */
export function asText(value: FieldValue | string | number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

/** What the server stored as a draft's key reads to a writer: the title the writer reads, a field's page-wide value, which a field write changes, and a value only some read. */
function serverText(page: Page, key: string): string {
  if (key === TITLE) return page.title;
  const only = onlyOf(key);
  if (only === null) return asText(pageWideFields(page)[key]);
  return page.values?.parts.some((p) => p.part === only) === true ? asText(page.fields[only]) : "";
}

/** A draft's text as a write would send it, or the words that keep it from going, or `gone` for a field the type lacks. */
export function parseDraft(type: PageType, key: string, text: string): { ok: string | number | null } | { problem: string } | { gone: true } {
  if (key === TITLE) {
    const title = cleanTitle(wellFormed(text));
    const problem = pageTitleProblem(title);
    return problem === null ? { ok: title } : { problem: titleProblemWords(problem) };
  }
  const field = fieldOf(type, partOf(key));
  switch (field?.kind) {
    case "choice":
    case "date":
      return { ok: text === "" ? null : text };
    case "number": {
      const typed = wellFormed(text).trim();
      if (typed === "") return { ok: null };
      const n = Number(typed);
      if (!/^-?\d+$/.test(typed) || n < field.min || n > field.max) return { problem: `Use a whole number from ${field.min.toLocaleString("en-US")} to ${field.max.toLocaleString("en-US")}.` };
      return { ok: n };
    }
    case "text": {
      const typed = wellFormed(text).trim();
      if (typed === "") return { ok: null };
      const problem = textFieldProblem(typed);
      return problem === null ? { ok: typed } : { problem: textProblemWords(problem) };
    }
    default:
      return { gone: true };
  }
}

/** A draft's text in the form the server would store it, or null when it would not send. */
function canonical(type: PageType, key: string, text: string): string | null {
  const parsed = parseDraft(type, key, text);
  return "ok" in parsed ? asText(parsed.ok) : null;
}

/** Whether the account may write the page as the last answer and the membership say. */
export function editable(state: PageState): boolean {
  return state.view === "ready" && state.server !== null && state.server.canEdit && !state.server.trashed && !state.membership.archived;
}

/** Whether the account only reads the page, as a Player does a page shared with them. A DM who can't change it, as in an archived campaign, still reads who sees each part, which `values` says to DMs alone. */
export function readsAlone(state: PageState): boolean {
  return state.server !== null && !editable(state) && state.server.values === undefined;
}

/**
 * Whether a submission may queue a write: the page is writable, or its
 * writes wait on a membership change's read, out or failed, when the write
 * waits for a read that answers and goes only if the page can still be
 * written. So the title's pause still saves across a role change that
 * keeps the page writable, a failed read and **Try again** included
 * (M3B-ASTRA-09, M3B-ASTRA-11).
 */
function mayQueue(state: PageState): boolean {
  if (editable(state)) return true;
  return state.paused && state.server !== null && state.server.canEdit && !state.server.trashed && !state.membership.archived;
}

/** The page as it shows: null unless ready. */
export function shownPage(state: PageState): Page | null {
  return state.view === "ready" ? state.server : null;
}

/** What a field or the title shows: its draft, else the last answer's value. */
export function textOf(state: PageState, key: string): string {
  const draft = state.drafts[key];
  if (draft !== undefined) return draft.value;
  return state.server === null ? "" : serverText(state.server, key);
}

/**
 * What the screen shows of what a text of `key` typed now goes over
 * (`Seen`, M4C3-ASTRA-08, D-261225-15): a text typed on, or typed again
 * while its last write waits, keeps what the screen showed when its typing
 * began, and one begun anew takes what the screen shows now. So every
 * keystroke of one edit says the same, and a write the DM made for one
 * name, or for some people, is refused rather than stored as the other or
 * shown to more.
 */
function seenNow(state: PageState, key: string): Seen {
  const draft = begun(state, key) ? state.drafts[key] : undefined;
  if (key === TITLE) {
    if (draft !== undefined) return seenOf(draft);
    const real = partNow(state, TITLE);
    return { sawAlias: state.server?.values?.alias != null, ...(real === null ? {} : { saw: idsOf(real.audience) }) };
  }
  if (onlyOf(key) === null || state.server === null) return {};
  return { saw: draft === undefined ? idsOf((partNow(state, key) ?? NOBODYS).audience) : (draft.saw ?? DMS_ALONE), base: andSent(state, key, draft?.base ?? [serverText(state.server, key)]) };
}

/** `over`, and the text of `key` the device had to send as the screen opened (`deviceTexts`). */
function andDevices(state: PageState, key: string, over: readonly string[]): string[] {
  const text = state.deviceTexts[key];
  return text === undefined ? [...over] : withTitle(over, text);
}

/** `base`, the device's own, and each text of the value of `key` this screen still has on its way, which may be stored by the time one typed over it goes (SAY-OPUS-9). */
function andSent(state: PageState, key: string, base: readonly string[]): string[] {
  const sent = pending(state).flatMap((op) => (op.kind === "set" && op.key === key ? [asText(op.value)] : op.kind === "props" && op.input.fields?.[key] !== undefined ? [asText(op.input.fields[key] as string | number | null)] : []));
  return sent.reduce(withTitle, andDevices(state, key, base));
}

/** What a draft or a write says its screen showed. */
function seenOf({ sawAlias, saw, base }: Seen): Seen {
  return { ...(sawAlias === undefined ? {} : { sawAlias }), ...(saw === undefined ? {} : { saw }), ...(base === undefined ? {} : { base }) };
}

/** Whether the typing of `key` goes on from an edit begun already, rather than anew. A title refused with words is written anew over what the page shows by now, as the words say. */
function begun(state: PageState, key: string): boolean {
  const draft = state.drafts[key];
  return draft !== undefined && (draft.state === "typing" || draft.state === "submitted" || draft.waited === true || (draft.state === "refused" && key !== TITLE));
}

type PartNow = { audience: PageAudience; value: string | number | null };

/** A value nobody has yet, which starts as the DMs' alone. */
const NOBODYS: PartNow = { audience: { kind: "dms", readers: [] }, value: null };

/** Whom the real name or a value only some read is set for as last answered, and what it is, or null for none, as the title of a page without an alias. */
function partNow(state: PageState, key: string): PartNow | null {
  const part = state.server?.values?.parts.find((p) => p.part === partOf(key));
  if (part === undefined || state.server === null) return null;
  return { audience: { kind: part.audience, readers: part.readers }, value: serverText(state.server, key) };
}

/**
 * What the field of a text asks before the text goes: whom it was typed
 * for (`saw`), whom its part is set for `now`, those of these it was not
 * typed for (`more`), and what the part holds (`stored`, "" for nothing),
 * which another DM wrote since (`other`).
 */
export type Asks = { saw: AudienceIds; now: PageAudience; more: PageAudience | null; stored: string; other: boolean };

/**
 * What the text `draft` of `key` would go over that its DM has not seen, or
 * null for nothing: more people see the real name or the value by now than
 * as its typing began (D-261225-15), or another DM wrote another
 * (D-261225-21). The text as stored shows nobody anything new, and an
 * emptied field holds none, whose own question is whether the value goes.
 */
function unseen(state: PageState, key: string, draft: Draft): Asks | null {
  if (state.server === null || (key === TITLE ? draft.sawAlias !== true : onlyOf(key) === null)) return null;
  const now = draft.refused ?? partNow(state, key) ?? (key === TITLE ? null : NOBODYS);
  if (now === null) return null;
  const stored = asText(now.value);
  if (canonical(state.server.type, key, draft.value) === stored || emptied(state, key)) return null;
  const saw = draft.saw ?? DMS_ALONE;
  const more = moreSee(saw, now.audience);
  const other = !(key === TITLE ? knownTitles(state) : (draft.base ?? [])).includes(stored);
  return more === null && !other ? null : { saw, now: now.audience, more, stored, other };
}

/** What the field of `key` asks (`unseen()`), or null for nothing. The question goes by itself once there is nothing left to ask, and the text is then saved (`answeredItself()`). */
export function asksOf(state: PageState, key: string): Asks | null {
  const draft = state.drafts[key];
  return draft?.waited !== true || draft.state === "submitted" || !editable(state) || (state.server !== null && fieldless(state.server, key)) ? null : unseen(state, key, draft);
}

/** Whether the page's type has no field for the text of `key`, as after another DM's **Change type**. */
function fieldless(page: Pick<Page, "type">, key: string): boolean {
  return key !== TITLE && !["text", "number", "date", "choice"].includes(fieldOf(page.type, partOf(key))?.kind ?? "");
}

/** `draft` once the page has no field for it, which waits to be copied or discarded, or saved once the field is back. One with nothing unsaved goes. */
function stray(draft: Draft): Draft | null {
  return draft.state === "saved" || draft.value === "" ? null : { ...draft, state: "refused", error: null, waited: true };
}

/** The texts typed here whose fields the page's type no longer has, by their keys, for its lines with **Copy my text** and **Discard**. */
export function strays(state: PageState): Array<[string, string]> {
  const { server } = state;
  return server === null ? [] : Object.entries(state.drafts).flatMap(([key, { value }]): Array<[string, string]> => (fieldless(server, key) ? [[key, value]] : []));
}

/** Whether a text of this screen is not stored and did not go as it was submitted: it was refused, its field asks, or it is on its way after it waited. */
export function textWaits(state: PageState): boolean {
  return Object.values(state.drafts).some((draft) => draft.state === "refused" || draft.waited === true);
}

/** The title a write sets, or undefined for one that sets none. */
function titleOf(op: Op): string | undefined {
  if (op.kind === "set") return op.key === TITLE ? asText(op.value) : undefined;
  return op.kind === "props" ? op.input.title : undefined;
}

/** The parts whose true value a write stores where they have one, `title` for the page's name: what the DM typed on this screen. */
export function partsOf(op: Op): string[] {
  const fields = op.kind === "values" ? op.body.trueValues : op.kind === "set" ? { [op.key]: op.value } : op.kind === "props" ? op.input.fields : undefined;
  const values = Object.entries(fields ?? {}).flatMap(([key, value]) => (value === null || (op.kind !== "values" && onlyOf(key) === null) ? [] : [partOf(key)]));
  return titleOf(op) === undefined ? values : [TITLE, ...values];
}

/** The edit of the title a write sets, or undefined for none, as from a copy written before copies kept edits. */
function titleEdit(op: Op): Edit | undefined {
  return op.kind === "set" ? op.edit : op.kind === "props" ? op.input.typed?.[TITLE] : undefined;
}

/** Why the read that the Other names wait for failed, which their lines say with **Try again**, or null. */
export function namesUnread(state: PageState): unknown {
  return state.namesWait?.until === "read" ? state.namesWait.error : null;
}

/** Whether a property write that met no answer waits to go again, or is out again now. */
export function goesAgain(state: PageState): boolean {
  return state.held.length > 0 || (state.unanswered > 0 && [...state.sent, ...state.queue].some((op) => "kept" in op));
}

/** The titles a title of this screen's may go over, as its page's copy keeps them. */
function knownTitles(state: PageState): string[] {
  return state.titlesSent.reduce<string[]>((titles, sent) => withTitle(titles, sent.title), andDevices(state, TITLE, [state.titleOver]));
}

/** The field checks the reads among `ops` make. */
function checksIn(ops: readonly Op[]): GoneCheck[] {
  return ops.flatMap((op) => (op.kind === "read" && op.check !== undefined ? [op.check] : []));
}

/** The writes not yet answered, oldest first: those held for the connection, then those out and queued. */
function pending(state: PageState): Op[] {
  return [...state.held, ...state.sent, ...state.queue];
}

/**
 * The Other names as they show: while they wait for this device's copy,
 * its list, else the list the screen intends, else the last answer's.
 */
export function namesOf(state: PageState): string[] {
  if (namesLocked(state) && state.namesWait !== null) return [...state.namesWait.list];
  return [...(state.names ?? serverNames(state))];
}

/**
 * Whether the Other names wait, read only: for a copy on this device that
 * holds a list of them and that this screen has not taken up, as while the
 * editor loads, a background send holds the page or another tab holds it,
 * or, once that list went without a take-up, for the read that shows them
 * as stored, so no edit builds on the list from before (D-261202-42,
 * M3D-R7-OPUS-1).
 */
export function namesLocked(state: PageState): boolean {
  return state.namesWait !== null && (state.namesWait.until === "read" || !state.namesOwn);
}

function serverNames(state: PageState): string[] {
  return state.server === null ? [] : otherNamesOf(state.server);
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, i) => name === b[i]);
}

/**
 * The title, Other names and fields this screen has written and the server
 * has not acknowledged, those it no longer sends included (`owed`), as the
 * page's copy on the device keeps them (section 5.6), or null for none.
 */
export function unsentProperties(state: PageState): CopyProps | null {
  let props: CopyProps | null = null;
  for (const op of pending(state)) props = mergeProps(props, propsOf(state, op));
  return mergeProps(mergeProps(props, namesOwed(state)), state.owed);
}

/**
 * The title and the fields `op` writes, as the copy keeps them. What the
 * screen showed when the title was typed goes with it, kept only when it
 * showed an alias, since the server reads none as none (B3-FABLE-17). A
 * copy's own title keeps what its own screen showed and went over, whatever
 * this one shows (M4C3-ASTRA-08).
 */
function propsOf(state: PageState, op: Op): CopyProps | null {
  if (op.kind === "props") return keysOf(op.input).length === 0 ? null : op.input;
  if (op.kind !== "set") return null;
  const base = op.key === TITLE ? knownTitles(state) : op.base;
  const said = { ...(op.saw === undefined ? {} : { saw: { [op.key]: op.saw } }), ...(base === undefined ? {} : { base: { [op.key]: [...base] } }), typed: { [op.key]: op.edit } };
  if (op.key !== TITLE) return { fields: { [op.key]: op.value }, ...said };
  return { title: asText(op.value), ...(op.sawAlias === true ? { sawAlias: true } : {}), ...said };
}

/** The whole list of Other names the screen intends, so the copy never keeps part of it (M3D-ASTRA-15), or null for none. */
function namesOwed(state: PageState): Pick<CopyProps, "otherNames" | "otherNamesBase" | "otherNamesSent"> | null {
  if (state.names === null || state.server === null) return null;
  // A write out now may be stored with its answer lost to a reload, so its list is kept as one this screen sent.
  const sent = state.namesOut === null ? state.namesSent : withSent(state.namesSent, state.namesOut);
  return { otherNames: [...state.names], otherNamesBase: [...state.namesBase], ...(sent.length > 0 ? { otherNamesSent: sent.map((list) => [...list]) } : {}) };
}

/**
 * The text typed into the title, the fields and a new Other name and not
 * yet submitted, or refused, as the page's copy keeps it apart from the
 * values submitted (M3D-ASTRA-06), or null for none, each with what its
 * screen showed, for the page's next opening to send (M4C3-ASTRA-08). A
 * draft longer than any value the route takes never parses, and the copy's
 * shape bounds it, so it stays in the tab alone.
 */
export function unsentDrafts(state: PageState): CopyDrafts | null {
  // One no longer shown keeps what it had as it was given up.
  let drafts = state.owedDrafts;
  for (const [key, draft] of Object.entries(state.drafts)) if (draft.state === "typing" || draft.state === "refused") drafts = withDraftOf(state, drafts, key, draft);
  const name = state.nameDraft;
  if (name === null) return drafts;
  const { name: _owed, ...rest } = drafts ?? {};
  const left: CopyDrafts = !name.submitted && name.value !== "" && name.value.length <= DRAFT_MAX ? { ...rest, name: name.value } : rest;
  return Object.keys(left).length === 0 ? null : left;
}

/** `drafts` with the draft of `key` as a copy keeps it. The emptied field of a value only some read is none, since the value stands until its own question is answered. */
function withDraftOf(state: PageState, drafts: CopyDrafts | null, key: string, draft: Draft): CopyDrafts | null {
  if (draft.value.length > DRAFT_MAX || emptied(state, key)) return drafts;
  // One whose write is out or met no answer may be stored, and is no other DM's to its page's next screen.
  const sent = draft.state === "submitted" && state.server !== null ? canonical(state.server.type, key, draft.value) : null;
  const base = key === TITLE ? knownTitles(state) : draft.base === undefined || sent === null ? draft.base : withTitle(draft.base, sent);
  const asks = draft.waited === true && (draft.refused !== undefined || (state.server !== null && fieldless(state.server, key)) || unseen(state, key, draft) !== null);
  return withDraft(drafts, key, draft.value, { ...seenOf(draft), ...(base === undefined ? {} : { base }), ...(asks ? { asks: true } : {}), edit: draft.edit });
}

/**
 * The real name's text and those of the values only some read that a DM's
 * screen holds unsaved, and every text whose field is gone (`strays()`), or
 * may be, as its write was refused and no read has told since (`GoneCheck`),
 * on a Player's own page too, but for the edits `recorded`, which the
 * device holds. Every other text may go over a newer one, as it always did
 * there.
 */
export function textsLeft(state: PageState, recorded: ReadonlySet<string>): CopyDrafts | null {
  const { server } = state;
  if (server === null || (server.values === undefined && !server.canEdit)) return null;
  const guarded = (key: string, sawAlias: boolean | undefined) => server.values !== undefined && (key === TITLE ? sawAlias === true : onlyOf(key) !== null);
  const unread = [...state.checks, ...checksIn([...state.sent, ...state.queue])];
  const gone = (key: string) => onlyOf(key) === null && (fieldless(server, key) || unread.some((check) => check.key === key));
  const goes = (key: string, sawAlias: boolean | undefined, edit: Edit | undefined) => (guarded(key, sawAlias) || gone(key)) && !recorded.has(edit?.id ?? "");
  const owed = state.owed ?? {};
  let left: CopyDrafts | null = null;
  for (const key of keysOf(owed)) if (textIn(owed, key) !== "" && goes(key, owed.sawAlias, owed.typed?.[key])) left = withDraft(left, key, textIn(owed, key), { ...seenIn(owed, key), edit: owed.typed?.[key] });
  for (const [key, draft] of Object.entries(state.drafts)) if (draft.state !== "saved" && goes(key, draft.sawAlias, draft.edit)) left = withDraftOf(state, left, key, draft);
  return left;
}

/** Whether the field of a value only some read stands emptied, which its own question answers. */
function emptied(state: PageState, key: string): boolean {
  const draft = state.drafts[key];
  return onlyOf(key) !== null && draft !== undefined && state.server !== null && canonical(state.server.type, key, draft.value) === "";
}

/**
 * Whether a refusal's words show where the person reads them: the screen is
 * open on a page that takes writes. Elsewhere a refused write stays in the
 * copy (`owe()`).
 */
export function wordsShow(state: PageState): boolean {
  return !state.ended && !state.closing && editable(state);
}

/** Whether the page's own lines say a refusal, which may pass, as a page in the trash does once it is restored. */
export function pageSays(error: unknown): boolean {
  return error instanceof ApiError && PAGE_SAYS.includes(error.code ?? "");
}

/** Whether a names write of this screen's own is out, held or in its turn. */
export function namesOnTheirWay(state: PageState): boolean {
  return pending(state).some((op) => op.kind === "names");
}

/** Whether **Change type** is waiting on an answer. */
export function typeChanging(state: PageState): boolean {
  return pending(state).some((op) => op.kind === "type");
}

/** The page's Other names, or none. */
export function otherNamesOf(page: Pick<Page, "fields" | "values">): string[] {
  const names = pageWideFields(page)[OTHER_NAMES];
  return Array.isArray(names) ? names.filter((n): n is string => typeof n === "string") : [];
}

/**
 * Whether a field write refused as `invalid_body` was refused because the
 * page's type moved on since the screen drew it: the type changed, or no
 * longer has the field, or no longer takes the value, such as a Status
 * the new type does not list. Otherwise the refusal is the write's own.
 */
export function fieldGone(drawn: Pick<Page, "type">, now: Pick<Page, "type">, key: string, value: FieldValue | null): boolean {
  if (drawn.type !== now.type) return true;
  const field = fieldOf(now.type, key);
  if (field === undefined) return true;
  return value !== null && fieldValue(field, value) === undefined;
}

/**
 * The op the store sends next, if any: none while one is out, only a read
 * while writes wait on a membership change's read, and only writes once
 * the screen has closed, which the server checks for itself.
 */
export function nextToSend(state: PageState): Op | null {
  if (state.ended || state.sent.length > 0) return null;
  if (state.closing) return state.queue.find((op) => op.kind !== "read") ?? null;
  if (state.paused) return state.queue.find((op) => op.kind === "read") ?? null;
  return state.queue[0] ?? null;
}

/**
 * The later edits `by` go over what this screen holds of their keys: each
 * draft, each write held, a copy's properties sent again and what it owes,
 * so an older value never lands after a newer (M3D-ASTRA-10). An op left
 * with nothing to send goes. A write of this screen's own already out or in
 * its turn stays: it goes before any submitted since, and a title may say
 * another name than the later one does (M4C3-ASTRA-08).
 */
function supersede(state: PageState, by: Typed): PageState {
  return without(state, (key, edit) => later(by[key], edit));
}

/** Which edits of a key go. */
type Goes = (key: string, edit: Edit | undefined) => boolean;

/** `state` without the edits `goes` names, but for this screen's own writes out or in their turn. */
function without(state: PageState, goes: Goes): PageState {
  const trim = (ops: readonly Op[]): Op[] =>
    ops.flatMap((op): Op[] => {
      if (op.kind !== "props") return [op];
      const { props: input } = withoutTyped({ props: op.input }, goes);
      if (input === null && op.names !== true) return [];
      return [input === op.input ? op : { ...op, input: input ?? {} }];
    });
  const { props: owed, drafts: owedDrafts } = withoutTyped({ props: state.owed, drafts: state.owedDrafts }, goes);
  // One that says what the server stores is no edit to come, and goes with that value.
  const drafts = Object.fromEntries(Object.entries(state.drafts).filter(([key, draft]) => draft.state === "saved" || !goes(key, draft.edit)));
  return { ...state, drafts, held: withoutSets(trim(state.held), goes), queue: trim(state.queue), owed, owedDrafts };
}

/** Whether this screen holds an edit `goes` names that is not out: in a field, waiting, or owed. */
function holdsTyped(state: PageState, goes: Goes): boolean {
  const drafts = Object.entries(state.drafts).some(([key, draft]) => draft.state !== "saved" && goes(key, draft.edit));
  const typed = [state.owed?.typed, state.owedDrafts?.typed, ...[...state.queue, ...state.held].map(typedOf)];
  return drafts || typed.some((held) => Object.entries(held ?? {}).some(([key, edit]) => goes(key, edit)));
}

/** `ops` without the writes of this screen's own whose edit `goes` names. */
function withoutSets(ops: readonly Op[], goes: Goes): readonly Op[] {
  return ops.filter((op) => op.kind !== "set" || !goes(op.key, op.edit));
}

/** The last edit of each key the writes `ops` carry. */
function typedIn(ops: readonly Op[]): Typed {
  return ops.reduce<Typed>((typed, op) => latestOf(typed, typedOf(op)), {});
}

/** The edits `op` carries, by key. */
export function typedOf(op: Op): Typed {
  return op.kind === "set" ? { [op.key]: op.edit } : op.kind === "props" ? (op.input.typed ?? {}) : {};
}

/**
 * The edits a person's own step `event` just wrote, which go over older
 * ones of their keys in a copy (M3D-ASTRA-10): a field or the title
 * submitted, a pages field's pick, or the drafts a closing screen submits.
 * Other names supersede nothing: while this device holds a copy's list, the
 * screen's names wait for it (D-261202-42).
 */
export function supersededBy(event: PageEvent, before: PageState, after: PageState): Typed {
  if (after === before) return {};
  const submitted = (keys: readonly string[]): Typed =>
    Object.fromEntries(keys.flatMap((key) => (after.drafts[key]?.state === "submitted" && after.drafts[key] !== before.drafts[key] ? [[key, after.drafts[key].edit]] : [])));
  switch (event.type) {
    case "submit":
    case "leave":
    case "choose":
    case "save":
      return submitted([event.key]);
    case "sendProps":
      return event.again === true ? {} : (event.input.typed ?? {});
    case "close":
      return submitted(Object.keys(after.drafts));
    default:
      return {};
  }
}

/**
 * The intended list `list`, within the route's bound: past it the newest
 * adds go, and the panel says the bound (M3D-SEC-14). Null once it is the
 * server's own and no names write is out to make it otherwise. A list
 * begun afresh is built on the server's list as last answered, and one
 * already intended keeps its base, unless `base` says otherwise.
 */
function intend(state: PageState, list: readonly string[], base?: readonly string[]): PageState {
  const over = list.length > NAMES_MAX;
  const names = over ? list.slice(0, NAMES_MAX) : [...list];
  const settled = state.namesOut === null && !state.namesUnsure && sameNames(names, serverNames(state));
  const fresh = state.names === null;
  const namesBase = base ?? (fresh ? serverNames(state) : state.namesBase);
  // A name being added closes once nothing is left to send for it, as when it was removed before its write went.
  const closed = settled && state.nameDraft?.submitted === true ? { nameDraft: null } : {};
  // The names past the bound are kept apart, never dropped without a word.
  const aside = over ? { namesError: PAGE_WORDS.upToTen, namesAside: [...state.namesAside, ...list.slice(NAMES_MAX).map((name) => ({ edit: { add: name }, why: PAGE_WORDS.upToTen }))] } : {};
  return { ...state, names: settled ? null : names, namesBase, ...closed, ...(fresh || settled ? { namesMerged: false } : {}), ...aside };
}

/** A names write's turn, unless one already waits in the queue, which then sends the newer list. */
function namesTurn(state: PageState): PageState {
  if (state.names === null || state.queue.some((op) => op.kind === "names")) return state;
  return enqueue(state, { kind: "names" });
}

/** The names `op` sends: the intended list when it differs from the server's, for a names turn or a copy's write that carries them. */
function namesCarried(state: PageState, op: Op): readonly string[] | null {
  if (op.kind !== "names" && !(op.kind === "props" && op.names === true)) return null;
  if (state.names === null || (!state.namesUnsure && sameNames(state.names, serverNames(state)))) return null;
  return state.names;
}

/** What `op` sends, built from the last answer, or null when it would change nothing. */
export function requestOf(state: PageState, op: Op): Request | null {
  if (op.kind === "read") return { kind: "read" };
  if (op.kind === "values") return { kind: "values", body: op.body, ask: op.ask };
  if (op.kind === "reveal") return { kind: "reveal", ask: op.ask };
  if (state.server === null) return null;
  if (op.kind === "type") return { kind: "retype", to: op.to };
  if (op.kind === "body") return { kind: "body", req: op.req, ask: op.ask };
  const copy = op.kept === true ? ({ copy: true } as const) : {};
  const names = namesCarried(state, op);
  // With the list it was built on, which the server compares with the stored one (M4-NAMES-BASE).
  const sent = names === null ? null : { otherNames: [...names], otherNamesBase: [...state.namesBase] };
  // A title written while the screen showed an alias says so, and the server refuses a title whose screen saw otherwise
  // than the page holds, rather than write the other name (B3-FABLE-17). Each write carries what its screen showed when
  // the DM began typing it, never what this one shows when it goes, so a read that lands meanwhile changes nothing it
  // says (M4C3-ASTRA-08). A copy's properties carry what their screen saw: a copy that says nothing saw no alias.
  if (op.kind === "props") {
    const body: PropertiesInput = { ...propertiesInput(op.input), ...sent };
    return Object.keys(body).length === 0 ? null : { kind: "write", body, ask: op.ask, ...copy };
  }
  if (op.kind === "set") {
    const input = propsOf(state, op) ?? {};
    const { base: _over, ...plain } = input;
    // The page's own title and a page-wide value are the last ones and win. Any other says what it goes over (D-261225-21).
    return { kind: "write", body: propertiesInput(op.key === TITLE && op.sawAlias !== true ? plain : input), ...copy };
  }
  // The whole list, so one sent again lands as once (M3D-ASTRA-14), and none when the server holds it already.
  return sent === null ? null : { kind: "write", body: sent, ...copy };
}

export function reducePage(state: PageState, event: PageEvent): PageState {
  return answeredItself(heldName(state, reduceEvent(state, event)));
}

/**
 * A name typed as the Other names locked is kept as typed, and once they
 * open again and the page has been read, it is added through **Add a
 * name**'s own path, on the list as stored (D-261202-43).
 */
/** The name held while the Other names wait, to show as typed with its words, or null (D-261202-43, M3D-R8-OPUS-2). */
export function heldNameOf(state: PageState): string | null {
  const draft = state.nameDraft;
  return draft?.held === true && !draft.submitted ? draft.value : null;
}

function heldName(before: PageState, state: PageState): PageState {
  const draft = state.nameDraft;
  if (state === before || state.ended || draft === null || draft.submitted || cleanTitle(wellFormed(draft.value)) === "") return state;
  if (namesLocked(state)) return draft.held === true ? state : { ...state, nameDraft: { ...draft, held: true } };
  // Only once the page's read has landed (`mayQueue`), as a carried name arrives before it. A closing screen has let
  // go of its held name already (`closeStore()`, M3D-ASTRA-35).
  if (draft.held !== true || !mayQueue(state)) return state;
  const tried = submitName(state);
  // Refused, as an 11th name is, it stays typed as any name being added, with the words, for the person to act on.
  if (tried.nameDraft === null || tried.nameDraft.submitted) return tried;
  const { held: _held, ...typed } = tried.nameDraft;
  return { ...tried, nameDraft: typed };
}

function reduceEvent(state: PageState, event: PageEvent): PageState {
  if (state.ended) return state;
  switch (event.type) {
    case "read": {
      // **Try again** on the read the names wait for clears its refusal.
      const wait = state.namesWait;
      if (event.byItself !== true && wait?.until === "read" && wait.error !== null) state = { ...state, namesWait: { ...wait, error: null } };
      // One read waiting is enough: it goes after the writes before it, and answers for all of them.
      if (state.queue.some((op) => op.kind === "read" && op.check === undefined)) return state;
      return enqueue(state, { kind: "read" });
    }
    case "type": {
      if (!editable(state)) return state;
      const next = state.next + 1;
      // The page's store gives each keystroke its edit. A step with none, as a test of this reducer's, takes its number.
      const edit = event.edit ?? { id: String(next), at: next };
      const before = state.drafts[event.key];
      // The question stands beside the text while it is typed on, and asks nothing twice.
      const waited = before?.waited === true ? { waited: true as const, ...(before.refused === undefined ? {} : { refused: before.refused }) } : {};
      const { base, ...seen } = event.seen ?? seenNow(state, event.key);
      const draft: Draft = { value: event.value, version: next, state: "typing", error: null, edit, ...seen, ...(event.key === TITLE || base === undefined ? {} : { base }), ...waited };
      // One edit goes over the title the screen showed when its typing began.
      const over = event.key !== TITLE ? {} : base !== undefined ? titlesOver(base) : !begun(state, TITLE) && state.server !== null ? { titleOver: serverText(state.server, TITLE), titlesSent: state.titlesSent.filter((sent) => sent.along !== true) } : {};
      return { ...state, ...over, next, typed: latestOf(state.typed, { [event.key]: edit }), drafts: { ...state.drafts, [event.key]: draft } };
    }
    case "submit":
      return submit(state, event.key, event.clears);
    case "leave":
      return left(state, event.key);
    case "choose":
      return submit(reducePage(state, { ...event, type: "type" }), event.key);
    case "openName": {
      if (!editable(state) || namesLocked(state) || state.nameDraft !== null) return state;
      const next = state.next + 1;
      return { ...state, next, nameDraft: { value: "", version: next, submitted: false }, namesError: null };
    }
    case "typeName": {
      if (state.nameDraft === null || namesLocked(state)) return state;
      const next = state.next + 1;
      return { ...state, next, nameDraft: { value: event.value, version: next, submitted: false } };
    }
    case "submitName":
      return submitName(state);
    case "removeName":
      if (!editable(state) || namesLocked(state)) return state;
      return removeName({ ...state, namesError: null, notice: null }, event.name);
    case "changeType":
      if (!editable(state)) return state;
      return enqueue({ ...state, typeError: null }, { kind: "type", to: event.to });
    case "saveBody":
      if (!mayQueue(state)) return state;
      return enqueue(state, { kind: "body", req: event.req, ask: event.ask, ...(event.follows === undefined ? {} : { follows: event.follows }) });
    case "sendAgain":
      // Only ahead of a save still waiting behind it, which never goes before this one is answered.
      if (!state.queue.some((o) => o.kind === "body" && o.follows === event.req.saveId)) return state;
      return enqueue(state, { kind: "body", req: event.req, ask: event.ask, again: true }, true);
    case "sendProps":
      if (!mayQueue(state)) return state;
      // The person's own, as a pages field's pick, is an edit made now, and goes over any of its fields waiting or owed.
      if (event.again !== true && event.input.typed !== undefined) state = supersede({ ...state, typed: latestOf(state.typed, event.input.typed) }, event.input.typed);
      return enqueue(state, { kind: "props", input: event.input, ask: event.ask, ...(event.names === true ? { names: true } : {}), ...(event.again === true ? { again: true } : {}) });
    case "supersede": {
      // Another tab sends those, in no order with this screen's queue.
      const goes: Goes = (key, edit) => later(event.by[key], edit);
      const next = without(state, goes);
      return { ...next, queue: withoutSets(next.queue, goes) };
    }
    case "takenOut": {
      const goes = upTo(event.edits);
      if (!holdsTyped(state, goes)) return state;
      const next = without(state, goes);
      return reducePage({ ...next, queue: withoutSets(next.queue, goes) }, { type: "read" });
    }
    case "sendValues":
      if (!mayQueue(state)) return state;
      return enqueue(state, { kind: "values", body: event.body, ask: event.ask });
    case "sendReveal":
      if (!mayQueue(state)) return state;
      return enqueue(state, { kind: "reveal", ask: event.ask });
    case "adoptNames": {
      if (!mayQueue(state) || state.server === null) return state;
      // A names edit still waiting goes over the copy's list (M3D-R4-OPUS-1). One can wait only from before this
      // device held a list for the page, as a copy's list keeps the names read only until it is taken up (D-261202-42).
      const mine = state.names === null ? [] : namesEdits(state.namesBase, state.names);
      // The copy's list becomes the one the screen intends, and the names open on it, in one step (M3D-ASTRA-37). It
      // goes on the base the copy kept, or, from a copy that kept none, on the list this screen read, with the lists the
      // copy's writes sent that may be stored, which a refusal then tells from another writer's list.
      const sent = [...state.namesSent, ...(event.sent ?? [])].reduce<string[][]>((lists, list) => withSent(lists, list), []);
      return intend({ ...state, namesOwn: true, namesMerged: false, namesSent: sent }, applyNames(event.list, mine), event.base ?? serverNames(state));
    }
    case "deviceNames": {
      // A list that appears in the copy this screen holds, with none waiting, is the one it wrote there.
      if (event.list !== null) return { ...state, namesWait: { list: [...event.list], until: "copy" }, namesOwn: state.namesOwn || (state.keeps && state.namesWait === null) };
      const wait = state.namesWait;
      if (wait === null || wait.until === "read") return state;
      // This screen's own list went with the copy's writes.
      if (state.namesOwn) return { ...state, namesWait: null };
      // Sent, discarded or deleted while this screen did not hold it: the names keep the list they showed, read only,
      // until a read shows them as stored (M3D-R7-OPUS-1).
      const next = reducePage(state, { type: "read" });
      const after = Math.min(next.next + 1, ...next.queue.filter((op) => op.kind === "read" && op.check === undefined).map((op) => op.id));
      return { ...next, namesWait: { list: wait.list, until: "read", after, error: null } };
    }
    case "carryName":
      if (state.nameDraft !== null) return state;
      return { ...state, next: state.next + 1, nameDraft: { value: event.value, version: state.next + 1, submitted: false, held: true } };
    case "waits": {
      const next = state.next + 1;
      const { base, ...seen } = event.seen;
      // A title typed on from here goes over what this one does, and over this one once it went.
      const known = event.key === TITLE ? titlesOver(base ?? []) : {};
      const draft: Draft = { value: event.value, version: next, state: "submitted", error: null, edit: event.edit, ...(event.key === TITLE ? seen : event.seen) };
      return setDraft({ ...state, ...known, next, typed: latestOf(state.typed, { [event.key]: event.edit }) }, event.key, draft);
    }
    case "ask": {
      const now = state.drafts[event.key];
      if (now !== undefined && now.edit.id !== event.edit.id) return state;
      // A field emptied holds no text to ask about, and shows what the page holds.
      if (event.value === "") return setDraft(state, event.key, null);
      const next = state.next + 1;
      const { base: _title, ...title } = event.seen;
      return setDraft({ ...state, next }, event.key, { value: now?.value ?? event.value, version: next, state: "refused", error: null, ...(event.key === TITLE ? title : event.seen), waited: true, refused: event.refused, edit: event.edit });
    }
    case "save": {
      const asking = state.drafts[event.key];
      if (asking === undefined || asksOf(state, event.key) === null) return state;
      const { refused: _refused, ...draft } = asking;
      const known = event.key === TITLE ? titlesOver([event.over]) : {};
      return submit(setDraft({ ...state, ...known }, event.key, { ...draft, state: "typing", saw: event.saw, ...(event.key === TITLE ? {} : { base: [event.over] }) }), event.key);
    }
    case "drop":
      return setDraft(state, event.key, null);
    case "keptApart":
      return { ...state, drafts: Object.fromEntries(Object.entries(state.drafts).filter(([, draft]) => draft.state !== "submitted" || !event.edits.has(draft.edit.id))) };
    case "dropName":
      return state.nameDraft === null || state.nameDraft.submitted ? state : { ...state, nameDraft: null };
    case "namesAsideKept":
      return { ...state, namesAside: state.namesAside.slice(event.count) };
    case "dropNames":
      return { ...state, names: null };
    case "keep":
      if (event.on === state.keeps) return state;
      return event.on ? { ...state, keeps: true } : letGo({ ...state, keeps: false }, event.recorded ?? new Set());
    case "resend":
      // The held writes are older than anything queued since, so they go first.
      if (state.held.length === 0) return state;
      return { ...state, queue: [...state.held, ...state.queue], held: [] };
    case "connected":
      return state.unanswered > 1 ? { ...state, unanswered: 1 } : state;
    case "membership":
      return membershipChanged(state, event.role, event.archived);
    case "audience": {
      // Only over a writer's DM-shaped answer: a share answered after a read under a role that no longer writes the
      // page, or no longer sees its readers' names, must not put them back before React ends the screen's sharing
      // (M4C-SOL-01).
      if (state.server === null || state.closing || !state.server.canEdit || state.server.audience.readers === undefined) return state;
      const item = event.item ?? { kind: "page" };
      const sent = item.kind === "page" ? state.sent.map((op) => (op.kind === "read" ? { ...op, shared: true as const } : op)) : state.sent;
      // The DM set it here, so a text they type meanwhile is typed for these.
      const known = item.kind === "title" ? typedFor(state, TITLE, event.audience) : item.kind === "field" ? typedFor(state, onlyKey(item.key), event.audience) : state;
      return reducePage({ ...known, sent, server: withItemAudience(state.server, item, event.audience) }, { type: "read" });
    }
    case "cover": {
      // Only over a page this screen still writes: a write answered after a read under a role that no longer writes the
      // page shows nothing over that read.
      if (state.server === null || state.closing || !state.server.canEdit) return state;
      return reducePage({ ...state, server: { ...state.server, cover: event.cover, updatedAt: event.updatedAt } }, { type: "read" });
    }
    case "close": {
      let next: PageState = { ...state, closing: true };
      for (const key of Object.keys(next.drafts)) next = left(next, key);
      // A held name is not added here: the page's next screen in this tab takes it (D-261202-43).
      if (next.nameDraft !== null && !next.nameDraft.submitted && next.nameDraft.held !== true) next = submitName(next);
      // Nothing will show a read now, and a field check waits for the page's next one (NEVER-OPUS-7).
      return { ...next, checks: [...next.checks, ...checksIn([...next.sent, ...next.queue])], queue: next.queue.filter((op) => op.kind !== "read") };
    }
    case "sending": {
      const op = state.queue.find((o) => o.id === event.id);
      if (op === undefined) return state;
      const names = namesCarried(state, op);
      return { ...state, titlesSent: titleGoes(state.titlesSent, op), sent: [...state.sent, op], queue: state.queue.filter((o) => o.id !== event.id), ...(names === null ? {} : { namesOut: names, namesOutBase: state.namesBase }) };
    }
    case "skip":
      return { ...state, queue: state.queue.filter((o) => o.id !== event.id) };
    case "answer": {
      const op = state.sent.find((o) => o.id === event.id);
      if (op === undefined) return state;
      const unanswered = "error" in event.outcome && noAnswer(event.outcome.error) ? state.unanswered + (op.kind === "read" ? 0 : 1) : 0;
      return answered({ ...state, unanswered, sent: state.sent.filter((o) => o.id !== event.id) }, op, event.outcome);
    }
    case "end":
      return { ...state, ended: true, queue: [], sent: [] };
  }
}

type NewOp = Op extends infer O ? (O extends Op ? Omit<O, "id" | "epoch"> : never) : never;

function enqueue(state: PageState, op: NewOp, front = false): PageState {
  if (state.closing && op.kind === "read") return state;
  const next = state.next + 1;
  // Made while the copy is kept, a property write is the copy's (M3D-ASTRA-22).
  const kept = state.keeps && (op.kind === "set" || op.kind === "names" || op.kind === "props") ? { kept: true } : {};
  const made = { ...op, ...kept, id: next, epoch: state.epoch } as Op;
  return { ...state, next, queue: front ? [made, ...state.queue] : [...state.queue, made] };
}

function setDraft(state: PageState, key: string, draft: Draft | null): PageState {
  const drafts = { ...state.drafts };
  if (draft === null) delete drafts[key];
  else drafts[key] = draft;
  return { ...state, drafts };
}

/** Whether a write of `edit`, an edit of `key`, is on its way: held, out or in its turn. */
export function onItsWay(state: PageState, key: string, edit: Edit | undefined): boolean {
  return edit !== undefined && pending(state).some((op) => (op.kind === "set" ? op.key === key && op.edit.id === edit.id : op.kind === "props" && op.input.typed?.[key]?.id === edit.id));
}

/** What a title says it goes over, `base`, as this screen keeps it: the one it was typed over, and those sent since that may be stored. None said changes nothing. */
function titlesOver(base: readonly string[]): Partial<Pick<PageState, "titleOver" | "titlesSent">> {
  const [over, ...sent] = base;
  return over === undefined ? {} : { titleOver: over, titlesSent: sent.map((title) => ({ title, edit: undefined, unheard: true })) };
}

/** The titles sent once `op` goes: a title sent again keeps whether an earlier try of it met no answer. */
function titleGoes(sent: readonly TitleSent[], op: Op): readonly TitleSent[] {
  const title = titleOf(op);
  if (title === undefined) return sent;
  const edit = titleEdit(op);
  const before = sent.find((t) => t.edit?.id === edit?.id);
  return [...sent.filter((t) => t !== before), { title, edit, unheard: before?.unheard === true }].slice(-BASE_MAX);
}

/** The titles sent once `op`'s was not stored: one refused for good leaves them, unless an earlier try of it met no answer, as this one may have (TWS-05). */
function titleFailed(sent: readonly TitleSent[], op: Op, error: unknown): readonly TitleSent[] {
  if (titleOf(op) === undefined) return sent;
  const id = titleEdit(op)?.id;
  const unheard = !(error instanceof CopyEnded) && mayHaveLanded(error);
  return sent.flatMap((t) => (t.edit?.id !== id ? [t] : unheard ? [{ ...t, unheard }] : t.unheard ? [t] : []));
}

/**
 * What is owed, without the refused `title` among those its own title goes
 * over, unless a try of it may still be stored (`sent`): the refusal can
 * come after the writes were given up, as by an archive (TWS-05).
 */
function owedOver<P extends CopyProps | CopyDrafts>(owed: P | null, title: string | undefined, sent: readonly TitleSent[]): P | null {
  if (title === undefined || owed?.base?.title === undefined || sent.some((t) => t.title === title)) return owed;
  return { ...owed, base: { title: owed.base.title.filter((t, i) => i === 0 || t !== title) } };
}

function submit(state: PageState, key: string, clears = false, itself = false): PageState {
  const draft = state.drafts[key];
  if (draft === undefined || draft.state !== "typing" || !mayQueue(state) || state.server === null) return state;
  const parsed = parseDraft(state.server.type, key, draft.value);
  if ("gone" in parsed) return setDraft(state, key, stray(draft));
  if ("problem" in parsed) return setDraft(state, key, { ...draft, error: parsed.problem });
  if (parsed.ok === null && !clears && onlyOf(key) !== null) return serverText(state.server, key) === "" ? setDraft(state, key, null) : state;
  // An older edit, held or a copy's sent again, must never go after this one (M3D-ASTRA-10). A value typed back to what
  // the last answer said, or to a write already waiting, is still sent, since another tab may have changed it since,
  // and the server writes nothing for a change of nothing.
  state = supersede({ ...state, notice: null }, { [key]: draft.edit });
  // It would go over something its DM has not seen, so it waits for their word.
  if (parsed.ok !== null && unseen(state, key, draft) !== null) return setDraft(state, key, { ...draft, state: "refused", error: null, waited: true });
  const { refused: _refused, ...plain } = draft;
  return enqueue(setDraft(state, key, { ...plain, state: "submitted", error: null }), { kind: "set", key, value: parsed.ok, version: draft.version, edit: draft.edit, ...seenOf(draft), ...(itself ? { itself: true } : {}) });
}

/** What is typed in the field of `key` is submitted as its field goes. One left empty keeps its value, since nobody answered whether that goes. */
function left(state: PageState, key: string): PageState {
  const next = submit(state, key);
  return next.drafts[key]?.state === "typing" && emptied(next, key) ? setDraft(next, key, null) : next;
}

/** `state` with the text of `key`, typed or on its way, as typed for `audience`. A title is typed for somebody only while an alias stands. */
function typedFor(state: PageState, key: string, audience: PageAudience): PageState {
  const saw = idsOf(audience);
  const guarded = (seen: Seen | undefined) => seen !== undefined && (key !== TITLE || seen.sawAlias === true);
  const op = <O extends Op>(o: O): O => {
    if (o.kind === "set") return o.key === key && guarded(o) ? { ...o, saw } : o;
    return o.kind === "props" && keysOf(o.input).includes(key) && guarded({ ...(o.input.sawAlias === undefined ? {} : { sawAlias: o.input.sawAlias }) }) ? { ...o, input: { ...o.input, saw: { ...o.input.saw, [key]: saw } } } : o;
  };
  const draft = state.drafts[key];
  const next = draft === undefined || !guarded(draft) ? state : setDraft(state, key, { ...draft, saw, ...(draft.refused === undefined ? {} : { refused: { ...draft.refused, audience } }) });
  return { ...next, queue: state.queue.map(op), held: state.held.map(op) };
}

/** A text whose question nobody has to answer any more, as once its value is hidden from those it named, is saved. */
function answeredItself(state: PageState): PageState {
  if (state.ended || state.closing || !editable(state)) return state;
  let next = state;
  for (const [key, draft] of Object.entries(state.drafts)) if (draft.waited === true && draft.state === "refused" && draft.error === null && (state.server === null || !fieldless(state.server, key)) && unseen(next, key, draft) === null) next = submit(setDraft(next, key, { ...draft, state: "typing" }), key, false, true);
  return next;
}

function submitName(state: PageState): PageState {
  const draft = state.nameDraft;
  // As for a field, a name goes behind a membership's read too, which the server then allows or refuses (M3B-ASTRA-17).
  if (draft === null || draft.submitted || !mayQueue(state) || namesLocked(state)) return state;
  const name = cleanTitle(wellFormed(draft.value));
  if (name === "") return { ...state, nameDraft: null };
  const problem = pageTitleProblem(name);
  if (problem !== null) return { ...state, namesError: titleProblemWords(problem) };
  // The panel counts the list the screen intends, a copy's names included, so an 11th is refused here (M3D-SEC-14).
  const shown = namesOf(state);
  if (shown.length >= NAMES_MAX) return { ...state, namesError: PAGE_WORDS.upToTen };
  // The name shows in the list at once, and its field stays, submitted, until the server has it, so Enter then blur
  // adds it once (M3B-ASTRA-08).
  return namesTurn(intend({ ...state, nameDraft: { ...draft, submitted: true }, namesError: null, notice: null }, [...shown, name]));
}

/**
 * **Remove** on an Other name: the list the screen intends loses it, and
 * a names write sends that list whole in its turn, so a name removed
 * while its add was out or held never comes back, and a quick second
 * removal never brings the first back (M3D-OPUS-4, M3D-ASTRA-14,
 * M3B-ASTRA-02).
 */
function removeName(state: PageState, name: string): PageState {
  const shown = namesOf(state);
  const at = shown.indexOf(name);
  if (at < 0) return state;
  return namesTurn(intend(state, shown.filter((_, i) => i !== at)));
}

/**
 * Drafts, the Other name being added and every queued write go, as no
 * write of this page can be saved. What the copy keeps of them is owed. A
 * write out now still has its answer to come, so it is not among them, but
 * for the names, whose whole list the screen no longer intends.
 */
function dropWrites(state: PageState): PageState {
  const owing = state.keeps ? oweNames({ ...state, owed: unsentProperties({ ...state, sent: [] }), owedDrafts: unsentDrafts(state) }) : state;
  return { ...owing, drafts: {}, nameDraft: null, names: null, held: [], queue: state.queue.filter((op) => op.kind === "read") };
}

/**
 * The intended Other names, once they are owed: the list is the copy's to
 * bring back, so the names wait for it read only, as for any copy's list
 * this screen has not taken up (D-261202-42), and no edit is built beside it.
 */
function oweNames(state: PageState): PageState {
  const list = state.owed?.otherNames;
  if (list === undefined || state.names === null) return state;
  return { ...state, names: null, namesOwn: false, namesWait: { list: [...list], until: "copy" }, ...(state.nameDraft?.submitted === true ? { nameDraft: null } : {}) };
}

/** Nothing is owed any more, as the copy it was kept in goes too: the words are no longer this reader's to see. */
function forgetOwed(state: PageState): PageState {
  return { ...state, owed: null, owedDrafts: null, namesWait: null, titleOver: "", titlesSent: [], deviceTexts: {}, titleStored: null };
}

/** The refusals the page's own lines say, and that may pass: a write that met one waits in the copy for the page to take writes again. */
const PAGE_SAYS = ["read_only", "campaign_archived", "page_in_trash", "not_found"];

/**
 * A refused property write whose words nobody reads stays in the copy, for
 * the page's next opening to send and to say what became of it: any, once
 * the screen closed or the page takes no writes, and Other names or a
 * copy's own properties refused as the page's lines say. A key a later
 * edit set, waiting or owed, is that edit's.
 */
function owe(state: PageState, op: Extract<Op, { kind: "set" | "names" | "props" }>): PageState {
  let next: PageState = op.kind === "set" ? state : { ...state, namesOut: null, namesOutBase: null };
  const { props: left } = withoutOlder({ props: propsOf(state, op) }, typedIn(pending(next)));
  // Another names write waiting sends the whole list in its turn, so the list stays this screen's until then.
  const carried = op.kind === "names" || (op.kind === "props" && op.names === true);
  const names = carried && ![...next.queue, ...next.held].some((o) => o.kind === "names") ? namesOwed(next) : null;
  next = { ...next, owed: mergeProps(mergeProps(left, names), next.owed) };
  if (names !== null) next = oweNames(next);
  return withoutSubmitted(next, op);
}

/** The keys whose fields show the very edit `op` carried, still waiting on it. */
function submittedAs(state: PageState, op: Op): string[] {
  return Object.entries(typedOf(op)).flatMap(([key, edit]) => (state.drafts[key]?.state === "submitted" && state.drafts[key].edit.id === edit.id ? [key] : []));
}

/** `state` with the page's values shown again in the fields that waited on `op`. */
function withoutSubmitted(state: PageState, op: Op): PageState {
  return submittedAs(state, op).reduce((next, key) => setDraft(next, key, null), state);
}

/**
 * `state` once nothing here sends what the fields `keys` waited to have
 * sent, as this tab let the copy go. A text the device `recorded` is the
 * copy's, for whoever holds it next, and its field shows the last answer
 * again. Any other is this tab's alone, and is saved or asks from here, as
 * in a tab with no copy.
 */
function handedOver(state: PageState, keys: readonly string[], recorded: ReadonlySet<string>): PageState {
  const ours = textsLeft(state, recorded)?.fields ?? {};
  return keys.reduce((next, key) => (ours[key] === undefined ? setDraft(next, key, null) : submit(setDraft(next, key, { ...next.drafts[key]!, state: "typing" }), key)), state);
}

/** `state` once `op`, a write of the copy, was given up: nothing here sends it again after this tab let the copy go, so no field waits on it. */
function followed(state: PageState, op: Op): PageState {
  return state.keeps ? state : withoutSubmitted(state, op);
}

/** The names a write of this screen's stored are owed no more, and ones intended since it go over the list it stored. */
function namesStored(owed: CopyProps | null, sent: readonly string[], stored: readonly string[]): CopyProps | null {
  if (owed?.otherNames === undefined) return owed;
  const rest = withoutKeys(owed, [OTHER_NAMES]);
  return sameNames(owed.otherNames, sent) ? rest : { ...rest, otherNames: owed.otherNames, otherNamesBase: [...stored] };
}

/** Whether `op` is the copy's: made or held while this tab kept it, or a copy's properties sent again. */
function copyBacked(op: Op): boolean {
  return op.kind === "props" || ((op.kind === "set" || op.kind === "names") && op.kept === true);
}

/**
 * This tab let the page's copy go, to another tab or as its editor ended,
 * as after a sign-out: every property write made or held while it kept
 * the copy is the copy's, for whoever holds it next, so they leave this
 * screen with their drafts, which show the last answer again, and the
 * intended Other names with them. None of them goes from here, as their
 * epoch may have ended (M3D-SEC-03, M3D-ASTRA-22), but for a text the
 * device never `recorded` (`handedOver()`).
 */
function letGo(state: PageState, recorded: ReadonlySet<string>): PageState {
  const next: PageState = { ...state, held: [], owed: null, owedDrafts: null, queue: state.queue.filter((op) => !copyBacked(op)), names: null, namesOwn: false, ...(state.nameDraft?.submitted === true ? { nameDraft: null } : {}) };
  const waiting = [...next.sent, ...next.queue].flatMap((op) => Object.values(typedOf(op)).map(({ id }) => id));
  // A submitted draft whose own write went with the copy, though an older write of it out still lands, and a text whose
  // question nobody answered: the next holder's page asks, and this one not beside it.
  const theirs = Object.entries(next.drafts).flatMap(([key, draft]) => ((draft.state === "submitted" ? !waiting.includes(draft.edit.id) : asksOf(state, key) !== null || (draft.waited === true && draft.state === "refused")) ? [key] : []));
  return handedOver(next, theirs, recorded);
}

/** Whether a write met no answer at all, which a copy on the device waits out. */
function noAnswer(error: unknown): boolean {
  return error instanceof ApiError && error.code === "network";
}

function membershipChanged(state: PageState, role: Role, archived: boolean): PageState {
  const before = state.membership;
  if (before.role === role && before.archived === archived) return state;
  let next: PageState = { ...state, membership: { role, archived }, epoch: state.epoch + 1 };
  if (archived) next = dropWrites(next);
  // One read under the new membership, ahead of everything waiting, replaces any read already queued.
  next = { ...next, queue: next.queue.filter((op) => op.kind !== "read" || op.check !== undefined) };
  next = enqueue(next, { kind: "read" }, true);
  return { ...next, paused: true, view: next.view === "ready" ? "checking" : next.view };
}

/**
 * `draft` once its text is stored: kept as typed while it says what `page`
 * holds, else none. A field emptied goes back to **Add**, so its draft goes
 * too, while the title keeps the spaces typed (M3B-ASTRA-13).
 */
function storedDraft(page: Page, key: string, draft: Draft): Draft | null {
  const { waited: _waited, refused: _refused, ...rest } = draft;
  const stored = serverText(page, key);
  return canonical(page.type, key, draft.value) === stored && (key === TITLE || stored !== "") ? { ...rest, state: "saved", error: null } : null;
}

/**
 * The device's texts an answer `page` leaves untold: of one it shows, or
 * shows gone over by another than the last answer did, nothing is left to
 * land unseen. From then on the same text stored is another DM's, to be
 * asked about (NEVER-OPUS-1). A title typed since before that answer goes
 * over it all the same, as a value's draft says itself.
 */
function devicesUntold(state: PageState, page: Page): Pick<PageState, "deviceTexts" | "titlesSent"> {
  const { server, deviceTexts, titlesSent } = state;
  const untold = ([key, text]: [string, string]) => serverText(page, key) !== text && (server === null || serverText(page, key) === serverText(server, key));
  const left = Object.fromEntries(Object.entries(deviceTexts).filter(untold));
  const title = deviceTexts[TITLE];
  const typedOver = title !== undefined && left[TITLE] === undefined && begun(state, TITLE);
  return { deviceTexts: left, titlesSent: typedOver ? [...titlesSent, { title, edit: undefined, unheard: true, along: true }] : titlesSent };
}

/**
 * The last answer is `page`: drafts of fields its type lacks wait apart
 * (`strays()`), a refused one it holds is saved, as one whose answer was
 * lost, an emptied field too, and kept drafts whose stored value changed
 * go. An answer that says what the server holds of the properties
 * (`names`), not a body save's, settles the intended Other names once the
 * server holds them and no names write is out.
 *
 * The page kept gives each mention of its body, and each entry of its
 * pages fields, the label its labels hold for it (`withLabels()`). Every
 * answer that sets the page comes here, so none can pair labels with a
 * stored text from before them.
 */
function withServer(state: PageState, answer: Page, names = true): PageState {
  const page = withLabels(answer);
  const drafts: Record<string, Draft> = {};
  for (const [key, draft] of Object.entries(state.drafts)) {
    // A value only some read is a DM's to write.
    if (onlyOf(key) !== null && page.values === undefined) continue;
    if (fieldless(page, key)) {
      const left = stray(draft);
      if (left !== null) drafts[key] = left;
      continue;
    }
    if (draft.state === "saved" || (names && draft.state === "refused" && canonical(page.type, key, draft.value) === serverText(page, key))) {
      const stored = storedDraft(page, key, draft);
      if (stored !== null) drafts[key] = stored;
      continue;
    }
    const { refused: _shown, ...rest } = draft;
    drafts[key] = names ? rest : draft;
  }
  if (!names) return { ...state, server: page, drafts };
  const stored = otherNamesOf(page);
  const settled = state.names !== null && state.namesOut === null && sameNames(state.names, stored);
  // A write that met no answer and stored its list after all: the intended list, made since that list, goes on it.
  const landed = !settled && state.names !== null && state.namesSent.some((list) => sameNames(list, stored));
  // A name being added closes once the server holds the list it joined (M3D-ASTRA-14).
  return {
    ...state,
    ...devicesUntold(state, page),
    server: page,
    drafts,
    namesUnsure: false,
    // A list sent with no answer that this read does not show may have been stored and changed since by another
    // writer, so it is kept while the intended list waits, for the merge to make its keys as the person left them.
    namesSent: landed || settled || state.names === null ? [] : state.namesSent,
    ...(landed ? { namesBase: stored } : {}),
    ...(settled ? { names: null, ...(state.nameDraft?.submitted === true ? { nameDraft: null } : {}) } : {}),
  };
}

/**
 * A body save handed over behind `saveId` as the screen closed builds on
 * the revision that save was stored as, as every write is built from the
 * last answer when its turn comes. One whose predecessor was not stored
 * keeps that save's base, and carries its body too, since each save carries
 * the whole body (D-261202-33). It goes only once the outcome of the save
 * it follows is known, so no two saves from one base are ever of unknown
 * outcome together (docs/design/m4-audiences.md, section 5.9): the page's
 * store sends a save that met no answer again first (`sendAgain`), and
 * holds back the saves behind one whose outcome stays unknown.
 */
function followUp(state: PageState, saveId: string, bodyRev: number): PageState {
  if (!state.queue.some((o) => o.kind === "body" && o.follows === saveId)) return state;
  return { ...state, queue: state.queue.map((o) => (o.kind === "body" && o.follows === saveId ? { ...o, req: { ...o.req, baseRev: bodyRev } } : o)) };
}

/**
 * The writes still in their turn once one of `keys` was stored: each goes
 * over what the page holds now and the texts ahead of it, and no more over
 * those from before, which another DM may write again meanwhile (NL-01).
 */
function overStored(state: PageState, keys: readonly string[]): PageState {
  const { server } = state;
  if (server === null) return state;
  const over = new Map(keys.map((key) => [key, [serverText(server, key)]]));
  const inTurn = (op: Op): Op => {
    const base = op.kind === "set" ? over.get(op.key) : undefined;
    if (op.kind !== "set" || op.base === undefined || base === undefined) return op;
    over.set(op.key, withTitle(base, asText(op.value)));
    return { ...op, base };
  };
  return { ...state, held: state.held.map(inTurn), queue: state.queue.map(inTurn) };
}

function answered(state: PageState, op: Op, outcome: Outcome): PageState {
  if ("error" in outcome) return refused(state, op, outcome.error);
  if ("page" in outcome) return readAnswered(state, op, outcome.page);
  // A reveal's caller shows the audience its answer brought, and a cover's its cover, each with a read behind it.
  if ("revealed" in outcome) return state;
  if ("bodySaved" in outcome) {
    const next = op.kind === "body" ? followUp(state, op.req.saveId, outcome.bodySaved.bodyRev) : state;
    if (next.server === null) return next;
    // As a properties answer's map does (M4C3-OPUS-13), a save's map comes in only with its labels, and `withServer()`
    // gives the body sent those labels as each mention's text, as the editor's own does (`labelStep()`). So the body
    // drawn without the editor, and an editor made from this state, never pair the new map with labels or texts from
    // before a hide (M4C3-OPUS-14). The answer holds no fields, which a hide rewrites without a revision, so
    // `withServer()` gives the fields kept those labels too, and a pages field's entry never copies a name from before
    // the hide beside the new map (M4C3-SOL-07).
    const { body, bodyRev } = outcome.bodySaved;
    const secrets = op.kind === "body" ? savedSecrets(next.server, op.req) : next.server.secrets;
    if (outcome.labels === undefined) return withServer(next, { ...next.server, bodyRev, body, secrets }, false);
    // Another writer may have taken a pages field's entry away since the page was read, which deleted its row and moved
    // no revision, so no label renews its text. It goes from the fields kept, where neither the panel nor a copy finds
    // it, until the read queued here shows the fields as stored (M4C3-ASTRA-15). Only this answer brings labels without
    // the fields they go with: a read's and a properties answer's fields are their own, so an entry whose row holds no
    // label never sends one read after another.
    const kept = withoutGone(next.server, outcome.labels, outcome.links);
    const saved = withServer(next, { ...kept, bodyRev, body, secrets, links: outcome.links, labels: outcome.labels }, false);
    return kept === next.server ? saved : reducePage(saved, { type: "read" });
  }
  if (state.server === null) return state;
  // A name being added closes once a names write that carried it is stored, though edits made since still wait.
  const draft = state.nameDraft;
  const carried = draft?.submitted === true && state.namesOut !== null && state.namesOut.includes(cleanTitle(wellFormed(draft.value)));
  // The link map only with the labels it came with, in one step, never alone: a map whose live target left it, as a
  // page moved to the trash leaves, turns the editor's mention into its text, which must then be the label a hide
  // stored since, not the name the editor opened with (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-13).
  // The answer holds no body, so `withServer()` gives the body kept those labels too: an alias, or Other names moved
  // to a list only the DMs read, rewrites them, and the body drawn without the editor copies a mention's text
  // (M4C3-ASTRA-14).
  const mapped = outcome.labels === undefined ? {} : { links: outcome.links, labels: outcome.labels };
  let next = withServer({ ...state, namesOut: null, namesOutBase: null, ...(carried ? { nameDraft: null } : {}) }, { ...state.server, ...outcome.properties, ...mapped });
  // The server holds the list this write sent, which the edits made since build on (M4-NAMES-BASE).
  if (state.namesOut !== null && next.server !== null) {
    const stored = otherNamesOf(next.server);
    next = { ...next, namesMerged: false, ...(next.names === null ? {} : { namesBase: stored }), owed: namesStored(next.owed, state.namesOut, stored) };
  }
  // The page holds this screen's title now, which one typed on since goes over.
  const title = titleOf(op);
  if (title !== undefined && next.server !== null) next = { ...next, titleOver: serverText(next.server, TITLE), titlesSent: [], titleStored: { title, edit: titleEdit(op) } };
  for (const key of submittedAs(next, op)) if (next.server !== null) next = setDraft(next, key, storedDraft(next.server, key, next.drafts[key]!));
  // One typed on since goes over what this write stored, which went over the device's.
  const typed = Object.keys(typedOf(op));
  next = { ...next, deviceTexts: Object.fromEntries(Object.entries(next.deviceTexts).filter(([key]) => !typed.includes(key))) };
  next = overStored(next, typed);
  for (const key of typed) {
    const draft = next.drafts[key];
    if (draft?.base !== undefined && draft.state !== "saved" && next.server !== null) next = setDraft(next, key, { ...draft, base: andSent(next, key, [serverText(next.server, key)]) });
  }
  if (op.kind === "names") next = { ...next, namesError: null };
  if (op.kind === "type") next = { ...next, typeError: null, notice: null };
  return next;
}

/**
 * The page's secrets once a body save of `req` is stored
 * (docs/design/m4-audiences.md, section 5.9), as the next read would give
 * them, so a secret's label and the words under the title count a secret the DM
 * just made or deleted without waiting for a read (B4-FABLE-1). A secret
 * the document holds that the page did not is new, which only the DMs read
 * until it is revealed, and one the save deleted goes. Every other keeps
 * what the last read said of it, its audience above all, and a stored
 * secret the document left out stays, as the server keeps it. The same
 * array when none came or went.
 */
export function savedSecrets(page: Pick<Page, "secrets" | "updatedAt">, req: Pick<SaveRequest, "doc" | "deleted">): PageSecret[] {
  const stored = page.secrets ?? [];
  const known = new Set(stored.map((s) => s.id));
  const sent = splitDocument(req.doc).secrets;
  const held = new Set(sent.map((s) => s.id));
  const deleted = new Set((req.deleted ?? []).filter((id) => !held.has(id)));
  const added = sent.filter((s) => !known.has(s.id));
  if (added.length === 0 && !stored.some((s) => deleted.has(s.id))) return page.secrets;
  // A new secret's time is the server's, which the save's answer does not carry. Nothing on a DM's screen reads it.
  const made = added.map((s): PageSecret => ({ id: s.id, at: s.at, body: s.body, updatedAt: page.updatedAt, audience: "dms", readers: [] }));
  return [...stored.filter((s) => !deleted.has(s.id)), ...made];
}

/**
 * `page` with its body's mentions and its pages fields' entries holding
 * its labels (`labeled()`, `labeledFields()`), the same object when they
 * hold them already, as a read's do: the server writes each label into
 * every body, secret, field and value only some read that holds its
 * handle. Reads splice the secrets a reader reads into `body`, so theirs
 * are covered too, and a DM's `fields` hold the values only the DMs read
 * where one stands, beside the page-wide ones in `values.fields`. A page
 * with no labels, a reader's, is left as it came.
 */
function withLabels(page: Page): Page {
  const labels = page.labels;
  if (labels === undefined) return page;
  const body = labeled(page.body, labels);
  const fields = labeledFields(page.fields, labels);
  const wide = page.values === undefined ? undefined : labeledFields(page.values.fields, labels);
  if (body === page.body && fields === page.fields && wide === page.values?.fields) return page;
  return { ...page, body, fields, ...(page.values === undefined || wide === undefined ? {} : { values: { ...page.values, fields: wide } }) };
}

/**
 * `page` without each pages field entry, in `fields` and in
 * `values.fields`, whose handle a body save's answer names in neither its
 * labels nor its link map, and with no field whose every entry went, as
 * the server stores none, the same object when none went. A writer's
 * labels hold every row of the page that has a label, and every field
 * write and the label run give each entry's row one, so the entry's row
 * is gone. The map is asked too because the schema does not hold a field
 * row to a label: a row with none whose target the writer reads outside
 * the trash still stands. One with none and a dead target goes until the
 * read that follows brings it back.
 */
function withoutGone(page: Page, labels: Readonly<Record<string, string>>, links: LinkMap): Page {
  const held = (handle: string) => Object.hasOwn(labels, handle) || Object.hasOwn(links, handle);
  const fields = entriesHeld(page.fields, held);
  const wide = page.values === undefined ? undefined : entriesHeld(page.values.fields, held);
  if (fields === page.fields && wide === page.values?.fields) return page;
  return { ...page, fields, ...(page.values === undefined || wide === undefined ? {} : { values: { ...page.values, fields: wide } }) };
}

/** `fields` with only the pages field entries whose handle `held` keeps, the same object when it keeps them all. */
function entriesHeld(fields: Record<string, FieldValue>, held: (handle: string) => boolean): Record<string, FieldValue> {
  let out: Record<string, FieldValue> | null = null;
  for (const [key, value] of Object.entries(fields)) {
    if (!Array.isArray(value)) continue;
    const kept = value.filter((entry: unknown) => {
      const link = typeof entry === "object" && entry !== null ? (entry as { link?: unknown }).link : undefined;
      return typeof link !== "string" || held(link);
    });
    if (kept.length === value.length) continue;
    out ??= { ...fields };
    if (kept.length === 0) delete out[key];
    else out[key] = kept as FieldValue;
  }
  return out ?? fields;
}

/**
 * `fields` with each pages field entry's text the label `labels` gives its
 * handle, where that differs, as the server's rewrite sets them, and the
 * same object when none does. A value that is no list of entries, Other
 * names' among them, stays as it is.
 */
export function labeledFields(fields: Record<string, FieldValue>, labels: Readonly<Record<string, string>>): Record<string, FieldValue> {
  let out: Record<string, FieldValue> | null = null;
  for (const [key, value] of Object.entries(fields)) {
    if (!Array.isArray(value)) continue;
    let changed = false;
    const entries = value.map((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) return entry;
      const e = entry as { link?: unknown; text?: unknown };
      const label = typeof e.link === "string" && Object.hasOwn(labels, e.link) ? labels[e.link] : undefined;
      if (label === undefined || label === e.text) return entry;
      changed = true;
      return { ...e, text: label };
    });
    if (changed) (out ??= { ...fields })[key] = entries as FieldValue;
  }
  return out ?? fields;
}

/**
 * A mention's or a pages field entry's stored text: the label the page's
 * labels give its handle, else the text it holds, as the editor's
 * `LinkView.storedText()` reads a mention's. So a text older than the
 * labels still draws and copies a name every reader of the page may read
 * (M4C3-ASTRA-14, M4C3-SOL-07).
 */
export function storedLabel(labels: Readonly<Record<string, string>> | undefined, handle: unknown, text: unknown): string {
  if (labels !== undefined && typeof handle === "string" && Object.hasOwn(labels, handle)) return labels[handle]!;
  return typeof text === "string" ? text : "";
}

/** A pages field's entry as the panel draws it: its handle, its live target or null, and its stored text. */
export type PagesEntry = { link: string; target: LinkTarget | null; text: string };

/**
 * The entries of a pages field's value as the panel draws them
 * (client/components/PagesField.tsx): each one's live target, the map's
 * entry for its handle only when that entry is of field `key`, else null,
 * and its stored text (`storedLabel()`), which a dead entry draws and a
 * copy of a live one carries (docs/design/m4-audiences.md, section 5.11).
 */
export function pagesEntries(value: FieldValue | undefined, key: string, links: LinkMap, labels: Readonly<Record<string, string>> | undefined): PagesEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || typeof (entry as { link?: unknown }).link !== "string") return [];
    const { link, text } = entry as { link: string; text?: unknown };
    const target = Object.hasOwn(links, link) ? links[link] : undefined;
    return [{ link, target: target !== undefined && target.part === key ? target : null, text: storedLabel(labels, link, text) }];
  });
}

/**
 * `doc` with each mention's text the label `labels` gives its handle, where
 * that differs, as the editor's `labelStep()` sets them, and the same
 * object when none does.
 */
export function labeled(doc: unknown, labels: Readonly<Record<string, string>>): unknown {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return doc;
  const node = doc as { type?: unknown; attrs?: Record<string, unknown>; content?: unknown };
  if (node.type === "pageMention") {
    const handle = node.attrs?.link;
    const label = typeof handle === "string" && Object.hasOwn(labels, handle) ? labels[handle] : undefined;
    return label === undefined || label === node.attrs?.text ? doc : { ...node, attrs: { ...node.attrs, text: label } };
  }
  if (!Array.isArray(node.content)) return doc;
  const content = node.content.map((child) => labeled(child, labels));
  return content.every((child, i) => child === (node.content as unknown[])[i]) ? doc : { ...node, content };
}

/** `op`'s field check kept for the next read that answers, when this one cannot run it. */
function keepCheck(state: PageState, op: Op): PageState {
  return op.kind === "read" && op.check !== undefined ? { ...state, checks: [...state.checks, op.check] } : state;
}

function readAnswered(state: PageState, op: Op, read: Page): PageState {
  // A read sent before the membership changed is never shown, nor builds on.
  if (state.paused && op.epoch < state.epoch) return keepCheck(state, op);
  // One sent before the page's audience changed here still shows a writer that change, which the read behind it confirms.
  const page = op.kind === "read" && op.shared === true && state.server !== null && read.canEdit && read.audience.readers !== undefined ? { ...read, audience: state.server.audience } : read;
  const checks = op.kind === "read" && op.check !== undefined ? [...state.checks, op.check] : state.checks;
  // The read the names waited for shows them as stored, which they open on (M3D-R7-OPUS-1).
  const wait = state.namesWait;
  const opened = wait?.until === "read" && op.id >= wait.after ? { namesWait: null } : {};
  let next = withServer({ ...state, view: "ready", error: null, paused: false, checks: [], readError: null, ...opened }, page);
  if (!editable(next)) next = dropWrites(next);
  // A DM's words on a page only DMs write go once its reader is no DM, whose answer names no readers (D-261206-42).
  if (page.audience.kind !== "author" && page.audience.readers === undefined) next = forgetOwed(next);
  for (const { key, value, type, words } of checks) {
    const draft = next.drafts[key];
    const field = partOf(key);
    if (fieldGone({ type }, page, field, value)) {
      // A text says it in a line of its own (`strays()`).
      if (draft === undefined || !fieldless(page, key)) next = { ...next, notice: fieldGoneWords(fieldOf(type, field)?.label ?? field, page.type) };
      if (draft?.state === "refused") next = setDraft(next, key, { ...draft, error: null });
    } else if (draft?.state === "refused") {
      next = setDraft(next, key, { ...draft, error: words });
    }
  }
  return next;
}

/**
 * Another sign-in took over (D-261202-34): the store ends, and everything it
 * read or held goes at once, the page's title included, since the screen
 * may now be another account's (M3B-ASTRA-18, M3B-SEC-11).
 */
function sessionEnded(state: PageState): PageState {
  return { ...state, sessionChanged: true, ended: true, queue: [], sent: [], held: [], owed: null, owedDrafts: null, titleOver: "", titlesSent: [], deviceTexts: {}, titleStored: null, server: null, drafts: {}, nameDraft: null, names: null, namesOut: null, namesOutBase: null, namesUnsure: false, notice: null, checks: [], readError: null, typeError: null, namesError: null, error: null };
}

/** A refusal that means the page or the campaign moved on, so the page is read again. */
export function movedOn(error: unknown): boolean {
  return error instanceof ApiError && ["not_found", "read_only", "campaign_archived", "page_in_trash", "alias_changed", "title_changed"].includes(error.code ?? "");
}

/**
 * A names write that did not land: the edits it carried go with it, and
 * those made since it went stay, on the server's list (M3B-ASTRA-02).
 */
function namesFailed(state: PageState): PageState {
  const out = state.namesOut;
  const now = state.names;
  const next: PageState = { ...state, namesOut: null, namesOutBase: null };
  if (out === null || now === null) return next;
  const since = namesEdits(out, now);
  return since.length === 0 ? { ...next, names: null } : intend(next, applyNames(serverNames(state), since), serverNames(state));
}

/**
 * A names write refused because another writer changed the list since its
 * base (`409 names_changed`, M4-NAMES-BASE). Nothing of the write was
 * stored, so the screen takes the stored list as the server's. The first
 * time, this screen's edits since the base go once onto that list, by
 * `matchKey()` and within the bound, and are sent again on it. A second
 * time, the stored list shows with words that it changed, and the name
 * being added closes, so the person checks the list and adds theirs again
 * rather than the two writers merging without end. A copy's properties
 * sent with the names go again either way, from the front of the queue,
 * since the refusal stored none of them: with the names after a merge, and
 * without once the names were given up.
 */
function namesChanged(state: PageState, op: Extract<Op, { kind: "names" | "props" }>, error: ApiError): PageState {
  const stored = changedNames(error.detail);
  const base = state.namesOutBase ?? state.namesBase;
  const intended = state.names;
  // A list this screen sent with no answer is stored: no other writer came between, so the intended list, made
  // since it, goes on it whole, as no merge is needed and none counts.
  const own = state.namesSent.some((list) => sameNames(list, stored));
  let next: PageState = { ...state, namesOut: null, namesOutBase: null, namesUnsure: false, namesSent: [], namesError: null, server: state.server === null ? null : withNames(state.server, stored) };
  const merge = intended !== null && (own || !state.namesMerged);
  if (intended !== null && own) {
    next = intend(next, intended, stored);
  } else if (intended !== null && merge) {
    next = intend(next, mergeNames(stored, ownEdits(base, state.namesSent, intended)), stored);
    next = { ...next, namesMerged: next.names !== null };
  } else if (intended !== null) {
    // This screen's edits since the base, a copy's typed offline among them, are kept apart to make again.
    // Only what the stored list lacks, so no name it holds is said to be unsaved.
    const aside = editsChanging(stored, ownEdits(base, state.namesSent, intended)).map((edit) => ({ edit, why: PAGE_WORDS.namesChanged }));
    next = { ...next, names: null, namesMerged: false, namesError: PAGE_WORDS.namesChanged, namesAside: [...next.namesAside, ...aside] };
  }
  // A name being added closes once nothing is left to send: the stored list holds it, or the person adds it again.
  if (next.names === null && next.nameDraft?.submitted === true) next = { ...next, nameDraft: null };
  if (op.kind === "props") {
    const { names: _names, ...plain } = op;
    return { ...next, queue: [merge ? op : plain, ...next.queue] };
  }
  if (next.names === null || next.queue.some((o) => o.kind === "names")) return next;
  return enqueue(next, { kind: "names" }, true);
}

/** `page` with `names` as its Other names. */
function withNames(page: Page, names: readonly string[]): Page {
  // A DM's page whose Other names only the DMs read in full keeps the page-wide list beside the true one.
  if (page.values?.parts.some((p) => p.part === OTHER_NAMES)) {
    const { [OTHER_NAMES]: _wide, ...wide } = page.values.fields;
    return { ...page, values: { ...page.values, fields: names.length === 0 ? wide : { ...wide, [OTHER_NAMES]: [...names] } } };
  }
  const { [OTHER_NAMES]: _old, ...fields } = page.fields;
  return { ...page, fields: names.length === 0 ? fields : { ...fields, [OTHER_NAMES]: [...names] } };
}

/** The names write out met no answer: the server may hold its list (`namesSent`). */
function mayHaveStored(state: PageState): PageState {
  const out = state.namesOut;
  if (out === null) return state;
  return { ...state, namesSent: withSent(state.namesSent, out) };
}

/** Whether a write that failed may have been stored all the same: no answer, a refusal for now, or an answer that could not be read. */
function mayHaveLanded(error: unknown): boolean {
  return !(error instanceof ApiError) || saveFailure(error).kind === "temporary";
}

/**
 * Whether a copy's write may pass later: no answer at all, or a failure
 * for now, as a server error, `429`, `507` or an answer that could not be
 * read, which `saveFailure()` counts as one (M3D-R4-OPUS-4, M3D-ASTRA-26).
 */
function forNow(op: Op, error: unknown): boolean {
  if (noAnswer(error)) return true;
  return op.kind !== "set" && saveFailure(error).kind === "temporary";
}

function refused(state: PageState, op: Op, error: unknown): PageState {
  if (error instanceof ApiError && error.code === "session_changed") return sessionEnded(state);
  const titlesSent = titleFailed(state.titlesSent, op, error);
  state = { ...state, titlesSent, owed: owedOver(state.owed, titleOf(op), titlesSent), owedDrafts: owedOver(state.owedDrafts, titleOf(op), titlesSent) };
  // The copy ended or another tab holds it: its write goes with it, and says nothing (M3D-ASTRA-22).
  // Once this tab keeps no copy, its fields that waited on the write follow the page again (TYP-OPUS-10), but for a
  // text the device had not recorded, as the write was on its way to be sent when the copy was let go (WYS-SOL-09).
  if (error instanceof CopyEnded) {
    const next = { ...state, namesOut: null, namesOutBase: null };
    return state.keeps ? next : handedOver(next, submittedAs(next, op), error.recorded);
  }
  const notSeen = refusedUnseen(error);
  if (notSeen !== null) {
    state = reducePage(state, { type: "read" });
    const own = op.kind === "set" ? state.drafts[op.key] : undefined;
    if (op.kind === "set" && own !== undefined) {
      if (own.state !== "submitted" || own.edit.id !== op.edit.id) return state;
      // A field emptied before another DM wrote its value holds no text to ask about, and shows theirs.
      if (op.value === null) return setDraft(state, op.key, null);
      // The answer says what the page holds, so the question needs no read first (D-261225-15).
      const asking: Draft = { ...own, state: "refused", error: null, waited: true, refused: notSeen };
      // On a closed screen too: the draft stays with the page, in its copy or this tab, and asks as the page opens again.
      // An answer that names nothing its DM has not seen asks nothing, and gets the words of any other refusal.
      if (state.closing || (op.itself !== true && unseen(state, op.key, asking) !== null)) return setDraft(state, op.key, asking);
    }
  }
  if (error instanceof ApiError && error.code === "names_changed" && (op.kind === "names" || (op.kind === "props" && op.names === true))) return namesChanged(state, op, error);
  // With the copy kept on the device, a property write that met no answer waits for the connection, its draft as it
  // was, and so do the intended Other names and a copy's properties refused for now, on the store's clock.
  if (state.keeps && (op.kind === "set" || op.kind === "names" || op.kind === "props") && forNow(op, error)) {
    const kept = { ...op, kept: true } as Op;
    // A later edit of the same field, submitted while this one was out, goes over it: the older must never go after it.
    if (op.kind === "set" && later(typedIn(pending(state))[op.key], op.edit)) return state;
    // The intended list goes whole in a names turn waiting already, else in this one, held.
    if (op.kind === "names") {
      const next: PageState = { ...mayHaveStored(state), namesOut: null, namesOutBase: null, namesUnsure: true };
      return next.queue.some((o) => o.kind === "names") || next.held.some((o) => o.kind === "names") ? next : { ...next, held: [...next.held, kept] };
    }
    // A copy's properties sent again lose what the person wrote while they were out, which must never go after it
    // (M3D-ASTRA-10).
    if (op.kind === "props") {
      const { props: input } = withoutOlder({ props: op.input }, typedIn(pending(state)));
      const next: PageState = { ...mayHaveStored(state), namesOut: null, namesOutBase: null, namesUnsure: state.namesUnsure || state.namesOut !== null };
      return input === null && op.names !== true ? next : { ...next, held: [...next.held, { ...op, input: input ?? {}, kept: true }] };
    }
    const own = state.drafts[op.key];
    return { ...(own === undefined ? state : setDraft(state, op.key, { ...own, waited: true })), held: [...state.held, kept] };
  }
  if (state.keeps && (op.kind === "set" || op.kind === "names" || op.kind === "props") && (!wordsShow(state) || (op.kind !== "set" && pageSays(error)))) {
    const next = owe(state, op);
    const said = op.kind === "names" ? { ...next, namesError: pageRefusal(error, { change: true }) } : next;
    return movedOn(error) ? reducePage(said, { type: "read" }) : said;
  }
  // A names write that failed for now may have landed all the same, so the server's list is not known until an answer.
  if (state.namesOut !== null && (op.kind === "names" || op.kind === "props") && mayHaveLanded(error)) state = { ...mayHaveStored(state), namesUnsure: true };
  // A copy's write that carried them leaves the names to its sender, which keeps them apart when the refusal stands.
  if (op.kind === "names") state = namesFailed(state);
  else if (op.kind === "props") state = { ...state, namesOut: null, namesOutBase: null };
  if (op.kind === "read") {
    if (state.paused && op.epoch < state.epoch) return keepCheck(state, op);
    // The read the names wait for failed: they stay read only, and say so, with **Try again** (M3D-R7-OPUS-1).
    const wait = state.namesWait;
    if (wait?.until === "read" && op.id >= wait.after) state = { ...state, namesWait: { ...wait, error } };
    // A page deleted for good takes its copy with it, and what this screen owed (section 5.6).
    if (error instanceof ApiError && error.code === "not_found") return { ...forgetOwed(dropWrites(state)), view: "gone", server: null, paused: false, checks: [], readError: null };
    // A field check waits for the next read that answers, and the panel says this one failed.
    const next = keepCheck(state, op);
    const waiting = next.checks.length > 0 ? { readError: pageReadWords(error) } : {};
    return next.view === "ready" ? { ...next, ...waiting } : { ...next, ...waiting, view: "failed", error };
  }
  const words = op.kind === "set" && onlyOf(op.key) !== null ? valueRefusal(error, op.value) : pageRefusal(error, { change: true });
  let next = movedOn(error) ? reducePage(state, { type: "read" }) : state;
  // The editor says why its own save was refused, a copy's sender its properties', and the alias's, the values' and an
  // item's reveal controls their own.
  if (op.kind === "body" || op.kind === "props" || op.kind === "values" || op.kind === "reveal") return followed(next, op);
  if (op.kind === "type") return { ...next, typeError: error instanceof ApiError && error.code === "storage_full" ? PAGE_WORDS.typeShortOfSpace : words };
  // A refused names write says so, and the names it carried go back to the server's.
  if (op.kind === "names") return { ...next, namesError: words };
  if (submittedAs(next, op).length > 0) {
    const { waited: _waited, ...draft } = next.drafts[op.key]!;
    // One that may be stored all the same is no other DM's to whoever types on.
    const base = draft.base === undefined || !mayHaveLanded(error) ? {} : { base: withTitle(draft.base, asText(op.value)) };
    next = setDraft(next, op.key, { ...draft, ...base, state: "refused", error: words });
  }
  const field = error instanceof ApiError && error.code === "invalid_body" ? error.detail.field : undefined;
  if (field !== `${onlyOf(op.key) === null ? "fields" : "trueValues"}.${partOf(op.key)}` || next.server === null) return next;
  // Read again, first, to tell a field another tab's Change type took away from a value of its own. The
  // refusal's own words show until that read answers, so they show even when it fails (M3B-ASTRA-12). A closed screen
  // reads no more, and its text waits for the page's next one, whose read tells (NL-02).
  const check: GoneCheck = { key: op.key, value: op.value, type: next.server.type, words };
  return next.closing ? { ...next, checks: [...next.checks, check] } : enqueue(next, { kind: "read", check }, true);
}
