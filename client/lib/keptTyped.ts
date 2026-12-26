import { useMemo, useSyncExternalStore } from "react";
import type { Role } from "#shared/campaigns.ts";
import { useCopies, type CopyListing } from "./device.ts";
import type { CopyDrafts } from "./deviceStore.ts";
import { onTakenOver, signInTakenOver } from "./pageSession.ts";
import { onNewSignIn, sessionGeneration } from "./session.ts";
import { draftsWithout, onlyOf, TITLE, withoutTyped } from "./typedEdits.ts";

/*
 * What a DM typed into a real name or a value only some read, or into a
 * field the page has no more, and neither the server nor this device has
 * stored (docs/design/m4-audiences.md, D-261225-15): the same drafts the
 * page's copy holds, in this tab's memory, from the first key until the
 * device says it recorded that very edit, so the header, **Sign out** and
 * **Reload** count them as they count a copy, and the page's next screen
 * here takes them up as it takes up a copy's (`textsLeft()`). In a tab that
 * keeps no copy, or whose device takes none, they stay here.
 *
 * As with the text an editor could not save (client/lib/keptText.ts), each
 * entry is the sign-in's that typed it, which its page's key names
 * (`pageKey()`), and a new sign-in or another one that takes this one over
 * clears them all.
 */

/** The page the drafts are of, as the header names it, and whether it is its writer's own, which only they read. */
type PageNamed = Pick<CopyListing, "campaign" | "page" | "title"> & { own: boolean };

const kept = new Map<string, { page: PageNamed; drafts: CopyDrafts; stays: boolean }>();
/** What this account is in each campaign read since the sign-in, or null once it is out of it. */
const roles = new Map<string, Role | null>();
const listeners = new Set<() => void>();
let listed: readonly CopyListing[] = [];

function changed(): void {
  const now = [...kept.values()].map(({ page: { own: _own, ...page }, drafts, stays }): CopyListing => ({ ...page, stuck: null, kept: 0, asks: stays || drafts.asks !== undefined }));
  // Each key changes the text, and nobody who counts the pages has to hear it.
  if (JSON.stringify(now) === JSON.stringify(listed)) return;
  listed = now;
  for (const listener of [...listeners]) listener();
}

export function clearTyped(): void {
  kept.clear();
  roles.clear();
  changed();
}

onNewSignIn(clearTyped);
onTakenOver(clearTyped);

/** A page's key under the sign-in now. */
export function pageKey(campaignId: string, pageId: string): string {
  return `${sessionGeneration()}:${campaignId}:${pageId}`;
}

const current = (key: string): boolean => key.startsWith(`${sessionGeneration()}:`) && !signInTakenOver();

/** `drafts` without what a DM alone may write. */
function pageWide(drafts: CopyDrafts): CopyDrafts | null {
  return draftsWithout(drafts, Object.keys(drafts.fields ?? {}).filter((field) => field === TITLE || onlyOf(field) !== null));
}

/** What of `drafts` this account may keep of the page: as no DM any more only the page-wide texts of its own, and out of the campaign nothing. */
function allowed(page: PageNamed, drafts: CopyDrafts): CopyDrafts | null {
  const role = roles.get(page.campaign);
  if (role === undefined || role === "dm") return drafts;
  return page.own && role !== null ? pageWide(drafts) : null;
}

/** Keeps `drafts` as all the page's screen holds, null for nothing. `stays`: that screen has closed and sends nothing more, so they wait for the page's next one. */
export function keepTyped(key: string, page: PageNamed, drafts: CopyDrafts | null, stays: boolean): void {
  const may = drafts === null || !current(key) ? null : allowed(page, drafts);
  if (may === null) kept.delete(key);
  else kept.set(key, { page, drafts: may, stays });
  changed();
}

/**
 * The campaign's read says this account is `role` there, or out of it
 * (null). What it may no longer keep goes from this tab's memory as it goes
 * from the device (`forgetDmCopies()` and `forgetCopies()`,
 * client/lib/fence.ts), and a screen still closing brings none back.
 */
export function typedAs(campaign: string, role: Role | null): void {
  roles.set(campaign, role);
  for (const [key, { page, drafts, stays }] of [...kept]) if (page.campaign === campaign) keepTyped(key, page, drafts, stays);
}

/** The device recorded the edits `recorded`, or the page was read with them stored, so this tab keeps those texts no more. */
export function recordedTyped(key: string, recorded: ReadonlySet<string>): void {
  const before = kept.get(key);
  if (before === undefined) return;
  const { drafts } = withoutTyped({ props: null, drafts: before.drafts }, (_, edit) => recorded.has(edit?.id ?? ""));
  if (drafts !== before.drafts) keepTyped(key, before.page, drafts, before.stays);
}

/** What is kept for the page, for its next screen to take up, or null for nothing. */
export function typedLeft(key: string): CopyDrafts | null {
  return current(key) ? (kept.get(key)?.drafts ?? null) : null;
}

/** Drops what is kept for the page, as once it is gone, or with `guarded` only what a DM alone may write there, once its writer is no DM of it any more. */
export function dropTyped(key: string, guarded = false): void {
  const before = kept.get(key);
  const drafts = before === undefined || !guarded ? null : pageWide(before.drafts);
  if (before === undefined || drafts === null) kept.delete(key);
  else kept.set(key, { ...before, drafts });
  changed();
}

/** Whether this tab keeps any, for **Reload**'s question (client/live/reload.ts) and the browser's own, since a reload takes it. */
export function typedUnsaved(): boolean {
  return [...kept.keys()].some(current);
}

/** Hears each time a page's texts come to this tab's memory or leave it. */
export function onTyped(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The pages whose copies on this device, or whose text in this tab alone, are not stored yet, for the header and the sign-out step, each page once. */
export function useUnsavedPages(account: string | null): readonly CopyListing[] {
  const copies = useCopies(account);
  const typed = useSyncExternalStore(onTyped, () => listed);
  return useMemo(() => unsavedPages(copies, account === null ? [] : typed), [account, copies, typed]);
}

/** `copies` and the pages `typed` holds text of, each page once. */
export function unsavedPages(copies: readonly CopyListing[], typed: readonly CopyListing[]): readonly CopyListing[] {
  if (typed.length === 0) return copies;
  const both = copies.map((copy) => ({ ...copy, asks: copy.asks || typed.some((t) => t.page === copy.page && t.asks) }));
  return [...both, ...typed.filter((t) => !copies.some((copy) => copy.page === t.page))];
}
