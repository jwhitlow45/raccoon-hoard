import { useSyncExternalStore } from "react";

/**
 * The secret a link carries in its fragment, such as a sign-up invite's
 * `/signup#invite=<token>` (docs/design/m1-accounts.md, section 4.1). A
 * fragment never reaches the server in a request line, a Referer or a log,
 * and main.tsx takes it out of the address bar with `replaceState` before
 * the app first renders, so it stays out of the history, a screenshot and
 * a copied address too. It then waits here, in memory only, for its page.
 *
 * The shape of raccoon-vtt's client/lib/playerLink.ts at commit
 * d2768be0258d, which holds a player link's password the same way.
 */

export type LinkSecret = { kind: "invite"; token: string };

let taken: LinkSecret | null = null;
const listeners = new Set<() => void>();

/**
 * Reads `#invite=` from a location hash, or null for none. Any value up to
 * the body's bound is kept as it is, so a link mangled on its way answers
 * as an invite that no longer works: only the server decides what a token
 * is (section 4.1).
 */
export function parseLinkFragment(hash: string): LinkSecret | null {
  const invite = new URLSearchParams(hash.replace(/^#/, "")).get("invite")?.trim();
  return invite ? { kind: "invite", token: invite.slice(0, 256) } : null;
}

/** Takes the link's secret out of the address, keeping it for its page. */
export function captureLinkFragment(loc: Pick<Location, "pathname" | "search" | "hash">, replace: (url: string) => void): void {
  const hash = loc.hash;
  if (!/(^#|&)invite=/.test(hash)) return;
  // Read before the address changes, since `loc` is usually the live location.
  taken = parseLinkFragment(hash);
  replace(loc.pathname + loc.search);
  for (const listener of listeners) listener();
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
