import type { BodyJson } from "#shared/editor/check.ts";
import type { Halt } from "./autosave.ts";
import type { StoredRead } from "./secretDeletes.ts";
import { onTakenOver, signInTakenOver } from "./pageSession.ts";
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
 */

/**
 * What an editor left: its document, the revision that document builds
 * on, why it was not saved, and the secrets **Delete secret** deleted that
 * the page may still store, with the stored secrets they were kept
 * against, as the server's answers gave them, which the next editor names
 * (client/lib/secretDeletes.ts, docs/design/m4-audiences.md, section 5.9),
 * so a deletion outlives a device that keeps no copy.
 */
export type Kept = { doc: BodyJson; baseRev: number; halt: Halt; deleted?: readonly string[]; stored?: StoredRead };

const kept = new Map<string, { signIn: number; entry: Kept }>();
const listeners = new Map<string, Set<{ signIn: number; heard: (entry: Kept) => void }>>();

/** Clears every entry, as a new sign-in does and another sign-in taking this one over does. */
export function clearKept(): void {
  kept.clear();
}

onNewSignIn(clearKept);
onTakenOver(clearKept);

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
