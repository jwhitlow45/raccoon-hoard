import { TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from "#shared/editor/extensions.ts";
import type { LinkProblem } from "#shared/editor/links.ts";
import { ApiError } from "./api.ts";
import { EDIT_FIXES, type Halt, type SaveStatus, type Temporary } from "./autosave.ts";
import { pageTooBig } from "./pageSize.ts";
import { documentTooBig, SECRET_WORDS, secretTooBig } from "./secretWords.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { fieldGoneWords, PAGE_WORDS, pageSpaceWords, secretLimitWords } from "./pageWords.ts";

/*
 * The editor's words (docs/design/m3-pages.md, Appendix G). A line says the
 * edits are kept on this device only while the page's copy holds them
 * (section 5.6). When the device keeps no copy, as with no storage or past
 * its 20 pages, it says what is true of a tab that holds them in memory.
 */

export const EDITOR_WORDS = {
  saved: "Saved",
  saving: "Saving…",
  offline: "Offline, saved on this device",
  offlineUnkept: "Offline, and this device couldn't keep a copy. Keep this page open until you're back online.",
  unreached: "Can't reach the server, saved on this device",
  unreachedUnkept: "Can't reach the server, and this device couldn't keep a copy. Keep this page open until it's saved.",
  propsUnkept: "This device couldn't keep a copy of your changes. Keep this page open until they're saved.",
  keptDropped: "This page had more values kept apart than this device keeps, so the oldest of them went.",
  notSaved: "Not saved",
  notSavedYet: "Not saved yet",
  notSavedInBar: "Not saved. The reason is at the top of the page.",
  notSavedYetInBar: "Not saved yet. What waits is at the top of the page.",
  hint: (touch: boolean) => `${touch ? "Tap" : "Click"} any text to edit it. Type / for blocks, @ to link a page`,
  addText: "Add text",
  /** On the one empty line of a page without text. */
  writeHere: "Write here",
  noLocks: "This browser can't edit pages. Open this page in a current Chrome, Edge, Firefox or Safari to edit it.",
  otherTab: "This page is open for editing in another tab.",
  editHere: "Edit here",
  movedAway: "Editing moved to another tab.",
  takeUpDropped: "This tab's sign-in changed before editing could start here.",
  /** This device sent something of the page since it was read here, and the page could not be read again. */
  takeUpBehind: "This page couldn't load its newest changes, so you can't edit it here yet.",
  couldNotHandOver: "The other tab couldn't keep its newest changes on this device.",
  discardAndEditHere: "Discard and edit here",
  discardStep: "Edit here and lose the other tab's newest changes?",
  editHereAnyway: "Edit here anyway",
  stolen: "Editing moved to another tab. Your newest changes here weren't kept.",
  conflict: "This page changed somewhere else while you were writing. Your version is kept on this device.",
  conflictInTab: "This page changed somewhere else while you were writing. Your version is still in this tab.",
  keepMine: "Keep my version",
  useNewer: "Use the newer page",
  useNewerStep: "Load the newer page and delete your changes?",
  deleteMine: "Delete my changes",
  trashed: "This page was moved to the trash while you were writing, so your last changes aren't saved.",
  trashedKept: "This page was moved to the trash while you were writing, so your last changes aren't saved. They're kept on this device.",
  archived: "This campaign was archived while you were writing, so your last changes aren't saved.",
  archivedKept: "This campaign was archived while you were writing, so your last changes aren't saved. They stay on this device until a DM reopens it.",
  gone: "This page isn't available to you any more, so your last changes aren't saved.",
  goneDeleted: PAGE_WORDS.notAvailableCopyDeleted,
  readOnly: "You can't edit this page any more, so your last changes aren't saved.",
  readOnlyKept: "You can't edit this page any more. Your unsaved changes are kept on this device.",
  copyMyText: "Copy my text",
  discardMine: "Discard my changes",
  discardMineStep: "Discard your changes to this page? This can't be undone.",
  discard: "Discard",
  /** The step before what this device kept of one field goes, which is a change that wasn't saved, whatever kept it from it. */
  discardKeptStep: (label: string) => `Discard this change to ${label}? This can't be undone.`,
  copied: "Your text is copied.",
  invalid: "This page holds something it can't save. Undo your last change, then keep writing.",
  reload: "Your last changes can't be saved. Copy your text, then reload the page.",
  imageHeld: "An image here isn't available to this page, so your changes aren't saved. Remove the image to save them.",
  removeImage: "Remove image",
  linkHeld: "A link here points to a page that isn't available, so your changes aren't saved. Remove the link to save them.",
  removeLink: "Remove link",
  tooMuch: "That's too much to paste into one page.",
  secretStays: "A secret stays until you choose Delete secret, the bin on its first line.",
  shortOfSpace: "The server is short of space, so your changes wait on this device.",
  shortOfSpaceInTab: "The server is short of space, so your changes wait in this tab.",
  noBlock: "No block matches.",
  tableRowsFull: `A table holds up to ${TABLE_MAX_ROWS} rows.`,
  tableColumnsFull: `A table holds up to ${TABLE_MAX_COLUMNS} columns.`,
} as const;

/** What the row under the page's title shows at its end: the save status and, after a temporary failure, what waits. */
export type StatusLine = { words: string; detail: string | null; tone: "quiet" | "warning"; /** The count of what went wrong with the text's saves (`Autosave.news()`), since two of them can read the same. */ news?: number; /** A line over the page's text holds one that wasn't saved, as after a reload one whose field is gone. */ keeps?: boolean };

/**
 * That status for the whole page, whose reader takes the editor's "Saved" for
 * all of it: "Saving…" as long as the page's store has a write queued or
 * out (`writes`), and then "Not saved yet" while a text of the title or a
 * field `waits` for an answer or in a line of its own (D-261225-15).
 * Anything else the `editor` says of the page's text comes first.
 */
export function pageStatusLine(editor: StatusLine | null, { writes, waits }: { writes: boolean; waits: boolean }): StatusLine | null {
  if (editor !== null && editor.words !== EDITOR_WORDS.saved) return editor;
  if (writes) return { words: EDITOR_WORDS.saving, detail: null, tone: "quiet" };
  return waits ? { words: EDITOR_WORDS.notSavedYet, detail: null, tone: "warning" } : editor;
}

/** What the page's status can say: the body's own, or that the server can't be reached. */
export type ShownStatus = SaveStatus | "unreached";

/**
 * The page's status, from the body's and what else waits: `held` for
 * changes of the title or a field that go again later, `offline` for a
 * browser with no connection, and `unanswered` for the page's writes in a
 * row that met no answer. The first is most often over in a moment, so it
 * reads as a save under way does. From the second on the page says why
 * nothing is stored, which a browser that calls itself online would not:
 * the server is down, or a network has no way out (D-261225-25).
 */
export function shownStatus({ body, held, offline, unanswered }: { body: SaveStatus; held: boolean; offline: boolean; unanswered: number }): ShownStatus {
  if (body === "not_saved" || body === "offline" || (body === "saved" && !held)) return body;
  if (offline) return "offline";
  return unanswered > 1 ? "unreached" : "saving";
}

/** The status beside the page's title row. While nothing reaches the server, it says whether the device keeps the edits (`kept`). */
export function statusWords(status: ShownStatus, kept = true): string {
  switch (status) {
    case "saved":
      return EDITOR_WORDS.saved;
    case "saving":
      return EDITOR_WORDS.saving;
    case "offline":
      return kept ? EDITOR_WORDS.offline : EDITOR_WORDS.offlineUnkept;
    case "unreached":
      return kept ? EDITOR_WORDS.unreached : EDITOR_WORDS.unreachedUnkept;
    case "not_saved":
      return EDITOR_WORDS.notSaved;
  }
}

/**
 * What the formatting bar says of the save, where the page's own status is
 * out of sight: all but "Saved", and but a plain "Saving…", which comes and
 * goes at each pause and would cover a line of the text each time. Of a
 * save that has stopped it says where the reason stands, since the line
 * over the text is out of sight too. Of a title or a field that waits it
 * says where, since the text right under the bar is saved (WORDS-FABLE-19).
 */
export function barSays(status: { words: string; detail: string | null } | null): string | null {
  if (status === null || status.words === EDITOR_WORDS.saved) return null;
  if (status.words === EDITOR_WORDS.notSaved) return EDITOR_WORDS.notSavedInBar;
  if (status.words === EDITOR_WORDS.notSavedYet) return EDITOR_WORDS.notSavedYetInBar;
  if (status.detail !== null) return `${status.words} ${status.detail}`;
  return status.words === EDITOR_WORDS.saving ? null : status.words;
}

/** What waits beside "Saving…" after a temporary failure: the server short of space, or when the next try goes. */
export function waitingWords(why: Temporary, at: number, now: number, kept = true): string | null {
  if (why === "storage") return kept ? EDITOR_WORDS.shortOfSpace : EDITOR_WORDS.shortOfSpaceInTab;
  if (why === "network") return null;
  const seconds = Math.max(1, Math.ceil((at - now) / 1_000));
  return `Trying again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}

/**
 * The line above the body when autosave has stopped, saying why and what to
 * do (section 5.5). `kept` says whether the device keeps the edits, which a
 * page that is no longer available has deleted.
 */
export function haltWords(halt: Halt, kept = true): string {
  switch (halt.kind) {
    case "conflict":
      return kept ? EDITOR_WORDS.conflict : EDITOR_WORDS.conflictInTab;
    case "too_big":
      return sizeWords(halt.bytes, halt.part);
    case "invalid":
      return halt.secrets === true ? SECRET_WORDS.tooMany : EDITOR_WORDS.invalid;
    case "signed_out":
      return EDITOR_WORDS.gone;
    case "refused":
      switch (halt.code) {
        case "page_in_trash":
          return kept ? EDITOR_WORDS.trashedKept : EDITOR_WORDS.trashed;
        case "campaign_archived":
          return kept ? EDITOR_WORDS.archivedKept : EDITOR_WORDS.archived;
        case "not_found":
          return kept ? EDITOR_WORDS.goneDeleted : EDITOR_WORDS.gone;
        case "read_only":
          return kept ? EDITOR_WORDS.readOnlyKept : EDITOR_WORDS.readOnly;
        case "page_space":
          return pageSpaceWords(new ApiError(409, "page_space", null, halt.detail), true);
        case "secret_limit":
          return secretLimitWords(new ApiError(409, "secret_limit", null, halt.detail), true);
        case "image_refused":
          return EDITOR_WORDS.imageHeld;
        case "link_refused":
          return EDITOR_WORDS.linkHeld;
        case "page_too_big": {
          const bytes = halt.detail.bytes;
          const part = halt.detail.part === "secret" || halt.detail.part === "document" ? halt.detail.part : undefined;
          return sizeWords(typeof bytes === "number" ? bytes : 262_145, part);
        }
        default:
          // A refusal an edit can fix says to undo the last change. Nothing in the tab can fix any other (M3C-OPUS-5).
          return EDIT_FIXES.has(halt.code) ? EDITOR_WORDS.invalid : EDITOR_WORDS.reload;
      }
  }
}

/**
 * A size past its bound (docs/design/m4-audiences.md, section 7): the
 * public body's 256 KiB in milestone 3's words, a secret's 64 KiB, or the
 * whole document's 512 KiB.
 */
function sizeWords(bytes: number, part: "document" | "secret" | undefined): string {
  if (part === "secret") return secretTooBig(bytes);
  if (part === "document") return documentTooBig(bytes);
  return pageTooBig(bytes);
}

/** A title a refusal kept apart, which says the title, as the page's heading shows another (D-261223-47). */
export function keptTitleWords(title: string, why: string): string {
  return `Changing the title to ${title} wasn't saved. ${why} It's kept on this device.`;
}

/**
 * A field value the page's type no longer has, kept apart (Appendix G): "Status isn't part of a Place any more, so your
 * change to it wasn't saved. It's kept on this device." Or a copy's property a refusal kept, with its words
 * (M3D-R2-OPUS-2): "Your change to Status wasn't saved. This campaign's DM pages hold 256 MB, ... It's kept on this device."
 * `lacks` is that type, or null once the page's type has the field again, as after another **Change type**.
 */
export function keptFieldWords(label: string, lacks: PageType | null, why?: string, cleared = false, removed?: string, added?: string, respelled?: string): string {
  const because = why === undefined ? "" : ` ${why}`;
  // An Other name that was to be removed, so a refused removal is said too (M3D-R4-OPUS-4).
  if (removed !== undefined) return `Removing ${removed} from ${label} wasn't saved.${because} It's kept on this device until you discard it.`;
  // An Other name that was to be respelled says both spellings, so it never reads as a removal (round 3, ASTRA-06).
  if (added !== undefined && respelled !== undefined) return `Changing ${respelled} to ${added} in ${label} wasn't saved.${because} It's kept on this device.`;
  // An Other name that was to be added says which, as a list can keep several apart (M4-NAMES-BASE).
  if (added !== undefined) return `Adding ${added} to ${label} wasn't saved.${because} It's kept on this device.`;
  if (cleared) return `Clearing ${label} wasn't saved.${because} It's kept on this device until you discard it.`;
  if (why === undefined && lacks !== null) return `${fieldGoneWords(label, lacks)} It's kept on this device.`;
  return `Your change to ${label} wasn't saved.${because} It's kept on this device.`;
}

/** The same of a text that this tab alone holds, as in one that keeps no copy of the page. */
export function strayWords(label: string, type: PageType): string {
  return `${fieldGoneWords(label, type)} It's still in this tab.`;
}

/** The link popover's words for an address it refuses (Appendix G). */
export function linkProblemWords(problem: LinkProblem): string {
  switch (problem) {
    case "empty":
    case "scheme":
      return "Use an address that starts with https:// or mailto:.";
    case "long":
      return "Use an address of at most 2,000 characters.";
  }
}
