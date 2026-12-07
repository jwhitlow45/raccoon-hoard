import { useEffect, useSyncExternalStore } from "react";
import type { PageType } from "#shared/pageTypes.ts";
import { ApiError, restorePage, trashPage } from "./api.ts";
import { released } from "./preview.ts";
import { fenceNow, forgetCopies, stands, type Fence } from "./fence.ts";
import type { ScreenSession } from "./pageSession.ts";

/*
 * **Delete page** and its **Undo** (docs/design/m3-pages.md, section 5.10).
 * The page moves to the trash once its screen's last writes have gone. Its
 * type's list says "Moving Saltmere to the trash…" meanwhile, then
 * "Saltmere is in the trash." with **Undo**, which restores it. The delete
 * outlives the page's screen, which closes as the list opens, so its state
 * lives here, one at a time, and the list shows it while it names the
 * list's campaign and type.
 */

/** Where the last **Delete page** stands. */
export type Trashing = {
  campaignId: string;
  pageId: string;
  title: string;
  type: PageType;
  /**
   * The fence it began under (client/lib/fence.ts), so a later sign-in
   * never sees it, and nothing it does after a wait acts for one.
   */
  fence: Fence;
  /** Which delete this is, so an older one's answer never moves a newer one on, of the same page included. */
  serial: number;
  /** Moving to the trash, moved, refused, restoring, or back out of it. */
  status: "sending" | "trashed" | "failed" | "undoing" | "back" | "undoFailed";
  error: unknown;
};

let current: Trashing | null = null;
let serials = 0;
const listeners = new Set<() => void>();
/** The lists showing the current delete, so it goes once none does. */
let shownBy = 0;

function set(next: Trashing | null): void {
  current = next;
  for (const listener of listeners) listener();
}

/** Moves on only the delete it was started for, so a newer one is never overwritten by an older one's answer. */
function update(of: Trashing, change: Partial<Trashing>): Trashing | null {
  if (current === null || current.serial !== of.serial) return null;
  const next = { ...current, ...change };
  set(next);
  return next;
}

/**
 * Moves a page to the trash once `drained` says its screen's last writes
 * have gone, so a title or body typed just before still lands first
 * (D-261202-33), under the session the page's screen began with. `moved`
 * runs once it is in the trash, for the index's counts.
 */
export async function deletePage(opts: { session: ScreenSession; campaignId: string; pageId: string; title: string; type: PageType; drained: Promise<void>; moved: () => void }): Promise<void> {
  const started: Trashing = { campaignId: opts.campaignId, pageId: opts.pageId, title: opts.title, type: opts.type, fence: fenceNow(), serial: ++serials, status: "sending", error: null };
  set(started);
  await opts.drained;
  // A preview started meanwhile holds the move until it ends, as it holds every write (docs/design/m4-audiences.md, section 5.4).
  await released();
  // The drain can take 10 seconds, and a sign-in that changed meanwhile sends nothing for the one that began it.
  if (!stands(started.fence)) {
    if (current === started) set(null);
    return;
  }
  try {
    await opts.session.run((id) => trashPage(id, opts.campaignId, opts.pageId));
  } catch (error) {
    gone(error, started);
    settle(update(started, { status: "failed", error }));
    return;
  }
  const moved = update(started, { status: "trashed" });
  if (moved !== null && stands(started.fence)) opts.moved();
  settle(moved);
}

/**
 * A page this account can no longer read takes its copies on this device
 * with it as the request that met the `404` is answered, those of the
 * sign-in the flow began under, while its fence stands
 * (docs/design/m3-pages.md, section 5.6).
 */
function gone(error: unknown, of: Trashing): void {
  if (error instanceof ApiError && error.code === "not_found") forgetCopies({ page: of.pageId }, of.fence);
}

/** A delete or an undo that answered after its list closed, as when the reader moved on at once, is said nowhere later. */
function settle(done: Trashing | null): void {
  if (done !== null && shownBy === 0 && current === done) set(null);
}

/** **Undo**: brings the page back out of the trash, which answers the same when it is already out, so a second tap does no harm. */
export async function undoDelete(session: ScreenSession, moved: () => void): Promise<void> {
  const shown = current;
  if (shown === null || !stands(shown.fence) || (shown.status !== "trashed" && shown.status !== "undoFailed")) return;
  update(shown, { status: "undoing", error: null });
  try {
    await session.run((id) => restorePage(id, shown.campaignId, shown.pageId));
  } catch (error) {
    gone(error, shown);
    settle(update(shown, { status: "undoFailed", error }));
    return;
  }
  const back = update(shown, { status: "back" });
  if (back !== null && stands(shown.fence)) moved();
  settle(back);
}

/** The last **Delete page** of this sign-in, when it names `campaignId`'s list of `type`. */
export function trashingFor(campaignId: string, type: PageType): Trashing | null {
  const t = current;
  return t !== null && t.campaignId === campaignId && t.type === type && stands(t.fence) ? t : null;
}

/**
 * The last **Delete page** for a type's list, kept current. It goes once no
 * list shows it any more, as when the reader moves on, a moment after the
 * last one closes, so a list mounted twice in a row, as React's
 * development checks do, keeps it.
 */
export function useTrashing(campaignId: string, type: PageType): Trashing | null {
  const shown = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => trashingFor(campaignId, type),
  );
  useEffect(showTrashing, [campaignId, type]);
  return shown;
}

/**
 * A list shows the last delete until the function this answers is called.
 * Once no list shows it, a moment later, it goes, unless a request is
 * still out, when its answer finds no list and it goes then.
 */
export function showTrashing(): () => void {
  shownBy += 1;
  return () => {
    shownBy -= 1;
    const was = current;
    setTimeout(() => {
      if (shownBy === 0 && current === was && was !== null && was.status !== "sending" && was.status !== "undoing") set(null);
    }, 0);
  };
}

/** Forgets the last delete, for the tests. */
export function forgetTrashing(): void {
  set(null);
}
