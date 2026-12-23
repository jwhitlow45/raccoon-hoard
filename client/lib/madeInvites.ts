import { useEffect, useState, useSyncExternalStore } from "react";
import type { CampaignInvite, MadeInvite } from "#shared/campaigns.ts";
import { useUnsaved } from "../live/reload.ts";
import { LIVE_WORDS } from "./liveWords.ts";
import { sessionGeneration } from "./session.ts";

/**
 * The invite links and codes this tab made, which the server shows once
 * and keeps only as hashes (docs/design/m2-campaigns.md, section 5.2,
 * D-261201-10). They live in the tab's memory, keyed by campaign, so they
 * stay while the DM moves around the app and Day one and Members show the
 * same one, and a reload drops them. A sign-in or sign-out since drops
 * them too, since they belong to the account that made them.
 *
 * `codes` holds the fresh code of each invite given **New code**, by the
 * invite's ID, which its row shows once in the same way. A new code for
 * the invite in `made` replaces its code there too, since the old one no
 * longer works.
 *
 * Every change takes `since`, the sign-in its request was made under, and
 * one from before a sign-in or sign-out changes nothing: a late answer
 * must not leave one account's secret in the next account's tab.
 */
type FreshCode = { code: string; expiresAt: string | null };
type Held = { made: MadeInvite | null; codes: ReadonlyMap<string, FreshCode>; since: number };

const held = new Map<string, Held>();
const listeners = new Set<() => void>();
const EMPTY: Held = { made: null, codes: new Map(), since: -1 };

function notify(): void {
  for (const listener of listeners) listener();
}

function current(campaignId: string): Held {
  const entry = held.get(campaignId);
  return entry && entry.since === sessionGeneration() ? entry : EMPTY;
}

function put(campaignId: string, since: number, change: (was: Held) => Omit<Held, "since">): void {
  if (since !== sessionGeneration()) return;
  held.set(campaignId, { ...change(current(campaignId)), since });
  notify();
}

/** The invite this tab made last in the campaign, now the one to show. */
export function rememberMadeInvite(campaignId: string, made: MadeInvite, since: number): void {
  put(campaignId, since, (was) => ({ made, codes: was.codes }));
}

/** A fresh code for one of the campaign's invites, with the invite as the answer gave it. */
export function rememberNewCode(campaignId: string, invite: CampaignInvite, code: string, since: number): void {
  put(campaignId, since, (was) => ({
    made: was.made?.invite.id === invite.id ? { ...was.made, invite, code } : was.made,
    codes: new Map([...was.codes, [invite.id, { code, expiresAt: invite.codeExpiresAt }]]),
  }));
}

/** Drops what the tab holds for each invite `gone` names. */
function forget(campaignId: string, since: number, gone: (id: string) => boolean): void {
  const was = current(campaignId);
  const madeGoes = was.made !== null && gone(was.made.invite.id);
  if (!madeGoes && ![...was.codes.keys()].some(gone)) return;
  put(campaignId, since, () => ({ made: madeGoes ? null : was.made, codes: new Map([...was.codes].filter(([id]) => !gone(id))) }));
}

/** An invite revoked, or found ended or deleted, whose secrets no longer open anything, so the tab stops showing them. */
export function forgetInvite(campaignId: string, inviteId: string, since: number): void {
  forget(campaignId, since, (id) => id === inviteId);
}

/** The IDs of the invites the tab holds secrets for, read as a list of the live invites is asked for. */
export function heldInviteIds(campaignId: string): ReadonlySet<string> {
  const was = current(campaignId);
  return new Set([...(was.made ? [was.made.invite.id] : []), ...was.codes.keys()]);
}

/**
 * Drops the invites of `asked`, those held when the list was asked for,
 * that the list of live invites left out: revoked by another DM, used up,
 * ended or deleted. One made after the list was asked for is not in
 * `asked`, so a list that left it out because it came first keeps it.
 */
export function forgetMissing(campaignId: string, asked: ReadonlySet<string>, live: readonly { id: string }[], since: number): void {
  const liveIds = new Set(live.map((invite) => invite.id));
  forget(campaignId, since, (id) => asked.has(id) && !liveIds.has(id));
}

/** What the tab holds for the campaign, shown or not. */
export function madeInvites(campaignId: string): Held {
  return current(campaignId);
}

/** What to show of what the tab holds: the invite while it still works, its code and each new code while they still work. */
export type ShownInvites = { made: MadeInvite | null; code: string | null; codes: ReadonlyMap<string, string> };

export function shownInvites(was: Pick<Held, "made" | "codes">, now: number): ShownInvites {
  const works = (until: string | null) => until !== null && Date.parse(until) > now;
  const made = was.made !== null && works(was.made.invite.expiresAt) ? was.made : null;
  return {
    made,
    code: made !== null && made.code !== null && works(made.invite.codeExpiresAt) ? made.code : null,
    codes: new Map([...was.codes].filter(([, fresh]) => works(fresh.expiresAt)).map(([id, fresh]) => [id, fresh.code])),
  };
}

/** The next moment something held stops working, so the page can drop it then. */
function nextEnd(was: Held, now: number): number | null {
  const ends = [was.made?.invite.expiresAt, was.made?.invite.codeExpiresAt, ...[...was.codes.values()].map((fresh) => fresh.expiresAt)]
    .map((until) => (until ? Date.parse(until) : NaN))
    .filter((at) => at > now);
  return ends.length > 0 ? Math.min(...ends) : null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The longest delay `setTimeout` keeps, about 24.8 days. A longer one fires at once. */
const LONGEST_TIMER = 2 ** 31 - 1;

/**
 * Calls `fn` once the clock reaches `at`, however far off, and returns the
 * cancel. A moment past `setTimeout`'s longest delay, as a 30-day invite's
 * end is, waits in steps of that delay, each set again until the moment
 * comes, so the invite still leaves an idle page when it ends. Every step,
 * the last included, reads the clock again before `fn`, since timers run
 * on a steady clock and `Date.now()` on the wall clock, which a correction
 * can set back during a long wait.
 */
export function atMoment(at: number, fn: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    const left = at - Date.now();
    timer = setTimeout(left > 0 ? wait : fn, Math.min(Math.max(0, left), LONGEST_TIMER));
  };
  wait();
  return () => clearTimeout(timer);
}

/** What the tab shows for the campaign, re-rendering as it changes and as an invite or a code stops working. */
export function useMadeInvites(campaignId: string): ShownInvites {
  const was = useSyncExternalStore(subscribe, () => current(campaignId));
  const [, rerender] = useState(0);
  const now = Date.now();
  const end = nextEnd(was, now);
  useEffect(() => (end === null ? undefined : atMoment(end + 1, () => rerender((n) => n + 1))), [end]);
  return shownInvites(was, now);
}

/**
 * Counts what of the campaign's invites a screen shows, by `shows`, in
 * **Reload**'s check, with a sentence of its own, since a reload drops its
 * link and code and the server can't show them again (M5A1-ASTRA-16,
 * H-M5A1-07). It is registered as the screen mounts and reads what the tab
 * holds at each check, so an invite whose answer lands while a press
 * waits counts from that moment.
 */
export function useInvitesOnScreen(campaignId: string, shows: (shown: ShownInvites) => boolean): void {
  useUnsaved({ unsaved: () => shows(shownInvites(current(campaignId), Date.now())), note: LIVE_WORDS.inviteShown });
}
