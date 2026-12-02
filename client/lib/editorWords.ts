import type { LinkProblem } from "#shared/editor/links.ts";
import { ApiError } from "./api.ts";
import { EDIT_FIXES, type Halt, type SaveStatus, type Temporary } from "./autosave.ts";
import { pageTooBig } from "./pageSize.ts";
import { pageSpaceWords } from "./pageWords.ts";

/*
 * The editor's words (docs/design/m3-pages.md, Appendix G). Until commit 4
 * keeps unsaved edits on the device, nothing here says they are kept
 * there: the offline status reads "Offline" alone, and the lines that
 * Appendix G ends with "kept on this device" say what is true in a tab
 * that holds the edits in memory alone.
 */

export const EDITOR_WORDS = {
  saved: "Saved",
  saving: "Saving…",
  offline: "Offline",
  notSaved: "Not saved",
  hint: (touch: boolean) => `${touch ? "Tap" : "Click"} any text to edit it. Type / for blocks`,
  addText: "Add text",
  noLocks: "This browser can't edit pages. Open this page in a current Chrome, Edge, Firefox or Safari to edit it.",
  otherTab: "This page is open for editing in another tab.",
  editHere: "Edit here",
  movedAway: "Editing moved to another tab.",
  couldNotHandOver: "The other tab couldn't save its newest changes.",
  discardAndEditHere: "Discard and edit here",
  discardStep: "Edit here and lose the other tab's newest changes?",
  editHereAnyway: "Edit here anyway",
  stolen: "Editing moved to another tab. Your newest changes here weren't kept.",
  conflict: "This page changed somewhere else while you were writing. Your version is still in this tab.",
  keepMine: "Keep my version",
  useNewer: "Use the newer page",
  useNewerStep: "Load the newer page and delete your changes?",
  deleteMine: "Delete my changes",
  trashed: "This page was moved to the trash while you were writing, so your last changes aren't saved.",
  archived: "This campaign was archived while you were writing, so your last changes aren't saved.",
  gone: "This page isn't available to you any more, so your last changes aren't saved.",
  readOnly: "You can't edit this page any more, so your last changes aren't saved.",
  copyMyText: "Copy my text",
  copied: "Your text is copied.",
  invalid: "This page holds something it can't save. Undo your last change, then keep writing.",
  reload: "Your last changes can't be saved. Copy your text, then reload the page.",
  image: "Images can't go in a page yet.",
  tooMuch: "That's too much to paste into one page.",
  shortOfSpace: "The server is short of space, so your changes wait in this tab.",
  noBlock: "No block matches.",
} as const;

/** The status beside the page's title row. */
export function statusWords(status: SaveStatus): string {
  switch (status) {
    case "saved":
      return EDITOR_WORDS.saved;
    case "saving":
      return EDITOR_WORDS.saving;
    case "offline":
      return EDITOR_WORDS.offline;
    case "not_saved":
      return EDITOR_WORDS.notSaved;
  }
}

/** What waits beside "Saving…" after a temporary failure: the server short of space, or when the next try goes. */
export function waitingWords(why: Temporary, at: number, now: number): string | null {
  if (why === "storage") return EDITOR_WORDS.shortOfSpace;
  if (why === "network") return null;
  const seconds = Math.max(1, Math.ceil((at - now) / 1_000));
  return `Trying again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}

/** The line above the body when autosave has stopped, saying why and what to do (section 5.5). */
export function haltWords(halt: Halt): string {
  switch (halt.kind) {
    case "conflict":
      return EDITOR_WORDS.conflict;
    case "too_big":
      return pageTooBig(halt.bytes);
    case "invalid":
      return EDITOR_WORDS.invalid;
    case "signed_out":
      return EDITOR_WORDS.gone;
    case "refused":
      switch (halt.code) {
        case "page_in_trash":
          return EDITOR_WORDS.trashed;
        case "campaign_archived":
          return EDITOR_WORDS.archived;
        case "not_found":
          return EDITOR_WORDS.gone;
        case "read_only":
          return EDITOR_WORDS.readOnly;
        case "page_space":
          return pageSpaceWords(new ApiError(409, "page_space", null, halt.detail), true);
        case "page_too_big": {
          const bytes = halt.detail.bytes;
          return pageTooBig(typeof bytes === "number" ? bytes : 262_145);
        }
        default:
          // A refusal an edit can fix says to undo the last change. Nothing in the tab can fix any other (M3C-OPUS-5).
          return EDIT_FIXES.has(halt.code) ? EDITOR_WORDS.invalid : EDITOR_WORDS.reload;
      }
  }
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
