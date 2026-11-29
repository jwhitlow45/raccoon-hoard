import { useSyncExternalStore } from "react";

/**
 * History-based navigation for the small path router (lib/router.ts).
 * `popstate` covers back and forward, and `navigate` notifies directly,
 * because pushState fires no event.
 *
 * From raccoon-vtt's client/lib/navigation.ts at commit d2768be0258d,
 * without its sheet entries, and with the query in the location, which
 * the sign-in page reads its return path from.
 */
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

/** Goes to `path`, a path on this origin. */
export function navigate(path: string, options: { replace?: boolean } = {}): void {
  if (options.replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  notify();
}

/** The current path and query, re-rendering on every change. */
export function useLocation(): { pathname: string; search: string } {
  const href = useSyncExternalStore(subscribe, () => location.pathname + location.search);
  const at = href.indexOf("?");
  return at === -1 ? { pathname: href, search: "" } : { pathname: href.slice(0, at), search: href.slice(at) };
}
