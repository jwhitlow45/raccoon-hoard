import { useEffect, useSyncExternalStore } from "react";
import type { Page } from "#shared/pages.ts";
import { ApiError, duplicatePage } from "./api.ts";
import { fenceNow, forgetCopies, stands, type Fence } from "./fence.ts";
import type { ScreenSession } from "./pageSession.ts";
import { PAGE_WORDS, pageRefusal } from "./pageWords.ts";
import { released } from "./preview.ts";
import { signedOut } from "./session.ts";

/*
 * **Duplicate**, in the page's menu (docs/design/m4-audiences.md, section
 * 5.6, Appendix C). The page's last writes go first, as **Delete page**
 * sends them before the page moves (D-261202-33), so the copy holds what
 * its writer last typed, and no copy is made until they are all stored
 * (D-261207-11). Then the server makes the copy, and the new page
 * opens saying "Mira Vell (copy) is added." until the reader moves on. A
 * refusal has New page's words. The line outlives the screen it was made
 * on, which closes as the copy opens, so it lives here, one at a time.
 */

/**
 * What **Duplicate** came to: the copy, or words for a refusal and whether
 * it says the page or the campaign moved on, which the screen then reads
 * again, or nothing to say, as after a sign-in that changed meanwhile or
 * for a page whose copy was already on its way.
 */
export type Duplicated = { copy: Page } | { refused: string; again: boolean } | null;

/** "Mira Vell (copy) is added." (Appendix C). */
export function addedWords(title: string): string {
  return `${title} is added.`;
}

/** **Duplicate**'s label while it sends the page's last writes and copies the page. */
export const DUPLICATING = "Duplicating…";

/** What **Duplicate** says when the page's last writes are not all stored, so the copy would hold older text than the screen (D-261207-11). */
export const NOT_COPIED_YET = "Your last changes to this page aren't saved, so it isn't copied yet.";

/**
 * Copies a page once `settle()` says its screen's last writes are stored,
 * under the session the screen began with. When they are not, nothing is
 * asked, and the page stays open with its unsaved text. `made` runs once
 * the copy is made, for the index's counts. A page this account can no
 * longer read takes its copies on this device with it, as any request that
 * meets its `404` does (docs/design/m3-pages.md, section 5.6). A second
 * call for a page whose copy is on its way sends nothing and answers null.
 */
export async function duplicate(opts: CopyAsk): Promise<Duplicated> {
  // The copy already on its way is the one asked for, so a menu closed and opened again mid-copy makes no second
  // (hoard-m4-build6's OPUS-5).
  const key = flightKey(opts.campaignId, opts.pageId);
  if (inFlight.has(key)) return null;
  inFlight.add(key);
  notify();
  try {
    return await copyOnce(opts);
  } finally {
    inFlight.delete(key);
    notify();
  }
}

type CopyAsk = { session: ScreenSession; campaignId: string; pageId: string; settle: () => Promise<boolean>; made: () => void };

/** The pages a copy is being made of now, by campaign and page. */
const inFlight = new Set<string>();

function flightKey(campaignId: string, pageId: string): string {
  return `${campaignId} ${pageId}`;
}

/** Whether a copy of `pageId` is being made now. */
export function copying(campaignId: string, pageId: string): boolean {
  return inFlight.has(flightKey(campaignId, pageId));
}

async function copyOnce(opts: CopyAsk): Promise<Duplicated> {
  if (!navigator.onLine) return { refused: PAGE_WORDS.offline, again: false };
  const fence = fenceNow();
  const stored = await opts.settle();
  if (!stands(fence)) return null;
  if (!stored) return { refused: NOT_COPIED_YET, again: false };
  // A preview started meanwhile holds the copy until it ends, as it holds every write (docs/design/m4-audiences.md, section 5.4).
  await released();
  if (!stands(fence)) return null;
  try {
    const copy = await opts.session.run((id) => duplicatePage(id, opts.campaignId, opts.pageId));
    if (!stands(fence)) return null;
    noteAdded(opts.campaignId, copy, fence);
    opts.made();
    return { copy };
  } catch (err) {
    if (err instanceof ApiError && err.code === "not_found") forgetCopies({ page: opts.pageId }, fence);
    if (!stands(fence)) return null;
    if (err instanceof ApiError && err.code === "no_session") {
      signedOut(fence.since);
      return null;
    }
    // A page gone or no longer written, or a campaign archived, since the menu opened: the screen reads again and shows why.
    const again = err instanceof ApiError && (err.code === "not_found" || err.code === "read_only" || err.code === "campaign_archived");
    return { refused: pageRefusal(err, { change: false }), again };
  }
}

/** The last copy made, while its page's screen shows it. */
type Added = { campaignId: string; pageId: string; title: string; fence: Fence };

let current: Added | null = null;
const listeners = new Set<() => void>();
/** The page screens open now, so the line goes once none shows it. */
let shownBy = 0;

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function set(next: Added | null): void {
  current = next;
  notify();
}

function noteAdded(campaignId: string, copy: Page, fence: Fence): void {
  set({ campaignId, pageId: copy.id, title: copy.title, fence });
}

/** "Mira Vell (copy) is added." for the copy just made, when `pageId` is it and the sign-in that made it is still this tab's. */
export function addedFor(campaignId: string, pageId: string): string | null {
  const a = current;
  return a !== null && a.campaignId === campaignId && a.pageId === pageId && stands(a.fence) ? addedWords(a.title) : null;
}

/**
 * A page screen shows the line for its page while it is open. Another
 * page's screen opening means the reader moved on, so the line goes, and
 * it goes too a moment after the last screen closes, so a screen mounted
 * twice in a row, as React's development checks do, keeps it.
 */
export function showAdded(campaignId: string, pageId: string): () => void {
  shownBy += 1;
  const a = current;
  if (a !== null && (a.campaignId !== campaignId || a.pageId !== pageId)) set(null);
  return () => {
    shownBy -= 1;
    const was = current;
    setTimeout(() => {
      if (shownBy === 0 && current === was) set(null);
    }, 0);
  };
}

/** The line for `pageId`'s screen, kept current. */
export function useAdded(campaignId: string, pageId: string): string | null {
  const shown = useSyncExternalStore(subscribe, () => addedFor(campaignId, pageId));
  useEffect(() => showAdded(campaignId, pageId), [campaignId, pageId]);
  return shown;
}

/** Whether a copy of `pageId` is being made now, kept current, so the page's menu shows it busy however often it opens. */
export function useCopying(campaignId: string, pageId: string): boolean {
  return useSyncExternalStore(subscribe, () => copying(campaignId, pageId));
}

/** Forgets the last copy, for the tests. */
export function forgetAdded(): void {
  set(null);
}
