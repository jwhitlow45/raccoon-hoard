import type { BodyJson } from "#shared/editor/check.ts";
import type { Halt } from "./autosave.ts";
import type { KnownRecord } from "./deviceStore.ts";
import { onTakenOver, signInTakenOver } from "./pageSession.ts";
import { SecretDeletes } from "./secretDeletes.ts";
import { onNewSignIn, sessionGeneration } from "./session.ts";

/*
 * Text an editor held unsaved when it closed and could not save, kept in
 * this tab for the page's next editor (docs/design/m3-pages.md, section
 * 5.5, D-261202-6, M3C-ASTRA-01). A change of role or archive hides the
 * page while the membership is checked, which closes its editor, and a save
 * refused for that change would otherwise take the text and the line that
 * says why with it. The page's next editor shows them again, read only,
 * with **Not saved** and **Copy my text**, once the page shows again.
 *
 * Each entry is the sign-in's that wrote it, as `sessionGeneration()`
 * numbers it when the editor opens, and every call names that sign-in: an
 * editor's text is kept, told, shown or dropped only while the sign-in it
 * was written under is the tab's, never under the one that comes after,
 * even when its last save is answered after a sign-out (M3C-ASTRA-08). A
 * new sign-in, a sign-out, and another sign-in taking this one over clear
 * every entry at once, from the signals themselves, whatever screen is
 * open (M3C-ASTRA-11). The page screen drops its page's entry when the
 * page is no longer there to read. Commit 4's device copies keep unsaved
 * text across reloads too.
 *
 * The page's deletions and its saves of unknown outcome live here too, one
 * `SecretDeletes` for each page and sign-in, which every editor of the
 * page in the tab shares (client/lib/secretDeletes.ts,
 * docs/design/m4-audiences.md, section 5.9). So the next editor, after a
 * stop or a close, names the deletions the last one kept and sends first
 * the save it left whose answer was lost, and an answer that comes after
 * the last editor closed still reaches it, so a deletion outlives an
 * editor on a device that keeps no copy.
 */

/**
 * What an editor left: its document, the revision that document builds on,
 * the targets of the links in it that no stored save named yet, why it was
 * not saved, and whether the page's copy on the device holds the document
 * too, or the browser refused to keep it there. Without its targets a
 * page link would turn dead and a mention would refuse every save
 * (TYP-OPUS-9). `older`, when the copy's record holds an older text of
 * this tab's, is the record as this tab last knew it, by its stamp and its
 * body (`recordKnown()`). The next editor's take-up leaves out the record's
 * body while it is still that one, so the document stays, and opens it once
 * another tab wrote it since (M5A1-FABLE-33, M5A1-ASTRA-20, M5A1-ASTRA-22).
 */
export type Kept = { doc: BodyJson; baseRev: number; newLinks: Readonly<Record<string, string>>; halt: Halt; inCopy: boolean; older: KnownRecord | null };

const kept = new Map<string, { signIn: number; entry: Kept }>();
const listeners = new Map<string, Set<{ signIn: number; heard: (entry: Kept) => void }>>();
const deletions = new Map<string, { signIn: number; deletes: SecretDeletes; dm: boolean; inCopy: boolean }>();

/** Clears every entry and every page's deletions, as a new sign-in does and another sign-in taking this one over does. */
export function clearKept(): void {
  kept.clear();
  deletions.clear();
}

onNewSignIn(clearKept);
onTakenOver(clearKept);

/**
 * Whether this tab keeps, under the sign-in now, text an editor could not
 * save as it closed, or a page's deletion a stored save has not yet named
 * or a save whose outcome is not known, that the page's copy on the device
 * does not hold, for **Reload**'s question (client/live/reload.ts). Each
 * outlives its editor in this tab's memory alone, so a reload takes it on
 * a device that keeps no copy, or refused to keep it (M5A1-OPUS-22,
 * M5A1-FABLE-25). What the copy holds outlives the reload, and the copy's
 * sender sends it, so a question about it would say something could be
 * lost when nothing can, and teach people to press through the one that
 * is true.
 */
export function keptUnsaved(): boolean {
  for (const held of kept.values()) if (current(held.signIn) && !held.entry.inCopy) return true;
  for (const held of deletions.values()) if (current(held.signIn) && !held.inCopy && (held.deletes.owes() || held.deletes.unknown().length > 0)) return true;
  return false;
}

/** How many pages have text kept, for the tests. */
export function keptPages(): number {
  return kept.size;
}

/** Whether `signIn` is the tab's sign-in now, and no other sign-in took it over. */
function current(signIn: number): boolean {
  return signIn === sessionGeneration() && !signInTakenOver();
}

/** The key of a page's entry. */
export function keptKey(campaignId: string, pageId: string): string {
  return `${campaignId}:${pageId}`;
}

/** Keeps what an editor opened under `signIn` left, for the page's next editor, telling one open on the page under that sign-in at once. */
export function keepText(key: string, entry: Kept, signIn: number): void {
  if (!current(signIn)) return;
  kept.set(key, { signIn, entry });
  for (const listener of [...(listeners.get(key) ?? [])]) if (listener.signIn === signIn) listener.heard(entry);
}

/** The page's entry for an editor opened under `signIn`, or null. The editor that shows it drops it. */
export function peekKept(key: string, signIn: number): Kept | null {
  const held = kept.get(key);
  return held !== undefined && held.signIn === signIn && current(signIn) ? held.entry : null;
}

/** Drops the page's entry kept under `signIn`, as when the text was stored after all or the page is gone. */
export function dropKept(key: string, signIn: number): void {
  if (kept.get(key)?.signIn === signIn) kept.delete(key);
}

/**
 * The page's deletions in this tab for editors opened under `signIn`, the
 * same for each of them, made by the first. Under a sign-in that is no
 * longer the tab's, a fresh one that nothing keeps. `dm` says the page is a
 * DM page, one with no owner, as its newest editor read it.
 */
export function tabDeletes(key: string, signIn: number, dm = false): SecretDeletes {
  const held = deletions.get(key);
  if (held !== undefined && held.signIn === signIn && current(signIn)) {
    held.dm = dm;
    return held.deletes;
  }
  const deletes = new SecretDeletes();
  if (current(signIn)) deletions.set(key, { signIn, deletes, dm, inCopy: false });
  return deletes;
}

/**
 * Says whether the page's copy on the device holds the tab's deletions and
 * its save of unknown outcome under `signIn`: as an editor's copy closes
 * over them, or the device refuses its last write, and never while an
 * editor's copy writes them anew, which may be refused at any write.
 */
export function deletesInCopy(key: string, signIn: number, inCopy: boolean): void {
  const held = deletions.get(key);
  if (held !== undefined && held.signIn === signIn) held.inCopy = inCopy;
}

/**
 * Drops the deletions and the saves of unknown outcome this tab keeps for
 * the campaign's DM pages, under the sign-in now, as an answer that shows
 * this account is no DM there any more takes the device's copies of them
 * (`forgetDmCopies()` in fence.ts, docs/design/m4-audiences.md, section
 * 5.7, D-261206-42). Each is given up too, so an editor still open on such
 * a page, or the page's next one after a promotion back, sends nothing of
 * a DM's document again. Its own only-me pages keep theirs.
 */
export function forgetTabDeletes(campaign: string): void {
  for (const [key, held] of deletions) {
    if (!held.dm || !current(held.signIn) || !(key.startsWith(`${campaign}:`) || key.startsWith(`preview:${campaign}:`))) continue;
    held.deletes.discard();
    deletions.delete(key);
  }
}

/** Calls `heard` with an entry kept for the page under `signIn` while an editor opened under it is open. Answers how to stop. */
export function onKept(key: string, signIn: number, heard: (entry: Kept) => void): () => void {
  const set = listeners.get(key) ?? new Set();
  const listener = { signIn, heard };
  set.add(listener);
  listeners.set(key, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(key);
  };
}
