import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

/**
 * The secret a link carries in its fragment: a sign-up invite's
 * `/signup#invite=<token>`, an email link's `/welcome#token=`,
 * `/reset#token=` or `/confirm#token=`, or an email change link's
 * `/confirm#change=` (docs/design/m1-accounts.md, section 4.1, and As
 * built, commit 10). A fragment never reaches the server in a request
 * line, a Referer or a log, and main.tsx takes it out of the address bar
 * with `replaceState` before the app first renders, so it stays out of the
 * history, a screenshot and a copied address too. It then waits here, in
 * memory only, for its page.
 *
 * The shape of raccoon-vtt's client/lib/playerLink.ts at commit
 * d2768be0258d, which holds a player link's password the same way.
 */

/**
 * An invite, an email link's token, or an email change link's, which the
 * page it opens on reads as its own kind of link. An invite opened on
 * `/join` is a campaign invite (docs/design/m2-campaigns.md, section 5.3),
 * kept as its own kind, so it never meets Sign up's check of a sign-up
 * invite, wherever the page goes next. A change link names its
 * kind so that Confirm email can say why one no longer works, which the
 * server, answering every refused link alike, never says.
 *
 * `opened` counts the links this tab has opened, so the same link opened
 * twice is two links: the second gets a fresh check and a fresh form, and
 * the first one's answer leaves it alone. A page guards answers, reruns
 * its check and keys its form by that one number, never by the token,
 * which a link opened again does not change.
 */
export type LinkSecret = { kind: "invite" | "campaign_invite" | "token" | "change"; token: string; opened: number };

let taken: LinkSecret | null = null;
let opened = 0;
const listeners = new Set<() => void>();

/**
 * Reads `#invite=`, `#token=` or `#change=` from a location hash, or null for none,
 * with `#invite=` on `/join` read as a campaign invite.
 * Any value up to the body's bound is kept as it is, so a link mangled on
 * its way answers as one that no longer works: only the server decides
 * what a token is (section 4.1).
 */
export function parseLinkFragment(hash: string, pathname = ""): Omit<LinkSecret, "opened"> | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  for (const kind of ["invite", "token", "change"] as const) {
    const value = params.get(kind)?.trim();
    if (!value) continue;
    const campaign = kind === "invite" && pathname.replace(/\/+$/, "") === "/join";
    return { kind: campaign ? "campaign_invite" : kind, token: value.slice(0, 256) };
  }
  return null;
}

/** Whether a hash carries a link's secret, even an empty one, which still leaves the address bar. */
const CARRIES_SECRET = /(^#|&)(invite|token|change)=/;

/** Takes the link's secret out of the address, keeping it for its page. */
export function captureLinkFragment(loc: Pick<Location, "href" | "hash">, replace: (url: string) => void): void {
  const hash = loc.hash;
  if (!CARRIES_SECRET.test(hash)) return;
  // Read before the address changes, since `loc` is usually the live location.
  const parsed = parseLinkFragment(hash, new URL(loc.href).pathname);
  taken = parsed && { ...parsed, opened: ++opened };
  // The whole address, not the path: a path such as `//evil.example/x`
  // would resolve to another origin, which `replaceState` refuses by
  // throwing before the app first renders.
  const url = new URL(loc.href);
  url.hash = "";
  replace(url.href);
  for (const listener of listeners) listener();
}

/** Puts back a link the tab held before a trip to the sign-in provider, whose full page load dropped it, unless a newer one opened (docs/design/sso.md, D-261223-509). */
export function restoreLink(link: Pick<LinkSecret, "kind" | "token">): LinkSecret | null {
  if (taken !== null) return null;
  taken = { kind: link.kind, token: link.token, opened: ++opened };
  for (const listener of listeners) listener();
  return taken;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The secret the last link brought, or null. */
export function linkSecret(): LinkSecret | null {
  return taken;
}

/** The same, re-rendering when a new link arrives in an open page. */
export function useLinkSecret(): LinkSecret | null {
  return useSyncExternalStore(subscribe, linkSecret);
}

/** Drops the secret once its page has used it, so nothing holds it longer than it must. */
export function forgetLinkSecret(): void {
  taken = null;
  for (const listener of listeners) listener();
}

/**
 * Whether `link`, the secret a page read as it sent a request, is still
 * the one this tab holds. A link opened in the same tab since then
 * replaced it, and the earlier request's answer must then leave the page
 * alone: no clearing, no outcome, no error words and no navigation, so the
 * newer link is not wiped by the older one's answer. The page still
 * clears its own busy state, since the form can outlive the link, such as
 * open sign-up's form, which a link of another kind leaves in place.
 */
export function linkStillOpen(link: LinkSecret | null): boolean {
  return taken?.opened === link?.opened;
}

/**
 * An outcome a link's page reached, such as "Email confirmed." or the
 * address a sign-up link went to, bound to `from`, the link it came from
 * as its request read it. It stays when the page drops that link's spent
 * secret, and goes when another link opens in the same tab, which changes
 * only the hash, so the page shows the new link rather than the last
 * one's outcome.
 */
export function useLinkOutcome<T>(): [T | null, (outcome: T, from: LinkSecret | null) => void] {
  const secret = useLinkSecret();
  const [held, setHeld] = useState<{ outcome: T; from: LinkSecret | null } | null>(null);
  const stale = held !== null && secret !== null && secret.opened !== held.from?.opened;
  useEffect(() => {
    if (stale) setHeld(null);
  }, [stale]);
  const set = useCallback((outcome: T, from: LinkSecret | null) => setHeld({ outcome, from }), []);
  return [held === null || stale ? null : held.outcome, set];
}
