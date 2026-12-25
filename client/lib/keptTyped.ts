import type { AudienceIds } from "#shared/pages.ts";
import type { CopyDrafts } from "./deviceStore.ts";
import { onTakenOver, signInTakenOver } from "./pageSession.ts";
import { onNewSignIn, sessionGeneration } from "./session.ts";

/*
 * What a DM typed into a value or a title and left the page with, while
 * more people saw it than the DM's screen had shown
 * (docs/design/m4-audiences.md, D-261225-15). No words can show any more by
 * then, so it stays in this tab for the page's next screen, whose field asks
 * what to do with it. A title comes here only from a screen whose tab kept
 * no copy of the page on the device, which holds it otherwise.
 *
 * As with the text an editor could not save (client/lib/keptText.ts), each
 * entry is the sign-in's that typed it, which its page's key names
 * (`pageKey()`), and a new sign-in or another one that takes this one over
 * clears them all.
 */

/** A value's text as typed, and whom the value was set for on the screen its typing began on. */
export type TypedValue = { text: string; saw: AudienceIds };

type Kept = { values: Map<string, TypedValue>; title: CopyDrafts | null };

const kept = new Map<string, Kept>();

export function clearTyped(): void {
  kept.clear();
}

onNewSignIn(clearTyped);
onTakenOver(clearTyped);

/** A page's key under the sign-in now. */
export function pageKey(campaignId: string, pageId: string): string {
  return `${sessionGeneration()}:${campaignId}:${pageId}`;
}

const current = (key: string): boolean => key.startsWith(`${sessionGeneration()}:`) && !signInTakenOver();

function keep(key: string, change: (held: Kept) => void): void {
  if (!current(key)) return;
  const held = kept.get(key) ?? { values: new Map<string, TypedValue>(), title: null };
  change(held);
  kept.set(key, held);
}

/** Keeps the text of the value of the field `field` for the page's next screen. */
export function keepValue(key: string, field: string, typed: TypedValue): void {
  keep(key, (held) => void held.values.set(field, typed));
}

/** Keeps the page's title for it, as its draft was. */
export function keepTitle(key: string, title: CopyDrafts): void {
  keep(key, (held) => void (held.title = title));
}

/** The values kept for the page, by field, which are the screen's from here. */
export function takeValues(key: string): Map<string, TypedValue> {
  const held = current(key) ? kept.get(key) : undefined;
  if (held === undefined) return new Map();
  const { values } = held;
  held.values = new Map();
  return values;
}

/** The same for the title, or null for none. */
export function takeTitle(key: string): CopyDrafts | null {
  const held = current(key) ? kept.get(key) : undefined;
  if (held === undefined) return null;
  const { title } = held;
  held.title = null;
  return title;
}

/** Drops what is kept for the page, as once it is gone or its reader is no DM of it any more. */
export function dropTyped(key: string): void {
  kept.delete(key);
}

/** Whether this tab keeps any, for **Reload**'s question (client/live/reload.ts), since a reload takes it. */
export function typedUnsaved(): boolean {
  return [...kept].some(([key, held]) => current(key) && (held.values.size > 0 || held.title !== null));
}
