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

/** What an entry of the browser's history says of how it was reached. A page can keep words of its own beside these (pages/Join.tsx). */
type Entry = {
  /** This tab showed another page of the app before this one. */
  came?: boolean;
  /** How many entries under this one belong to the same page, one for each line that was opened on it. */
  over?: number;
  /** The lines open on the page, the first opened first. */
  lines?: readonly string[];
};

const entry = (): Entry => (history.state as Entry | null) ?? {};

/** What stands open while the browser is on its way back from a line shut by hand, for the entry it lands on. */
let settling: readonly string[] | null = null;

function moved(): void {
  if (settling !== null) {
    const { over = 0 } = entry();
    history.replaceState({ ...entry(), lines: settling }, "");
    // Two lines shut within that moment leave two entries to go back.
    const left = over - settling.length;
    if (left > 0) history.go(-left);
    else settling = null;
  }
  notify();
}

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("popstate", moved);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("popstate", moved);
  };
}

/**
 * Goes to `path`, a path on this origin. A link to the page on show adds no
 * entry, as with any link, so one step back always leaves it. `line` stands
 * open when the page shows, as the one that a trip to the sign-in provider
 * began on (lib/ssoTrip.ts).
 */
export function navigate(path: string, options: { replace?: boolean; line?: string | undefined } = {}): void {
  const { came = false, over = 0 } = entry();
  const lines = options.line === undefined ? {} : { lines: [options.line] };
  if (options.replace || path === location.pathname + location.search) history.replaceState({ came, over, ...lines }, "", path);
  else history.pushState({ came: true, ...lines }, "", path);
  history.scrollRestoration = "auto";
  notify();
}

/** Goes back to the page before this one, whatever was opened here since, or to `otherwise` where this tab has shown no other. */
export function goBack(otherwise: string): void {
  const { came = false, over = 0 } = entry();
  if (came) history.go(-1 - over);
  else navigate(otherwise);
}

/**
 * The lines open on this page, for a card that opens one form at a time
 * (components/Folds.tsx). Each is an entry of the browser's history, since
 * people press Back to shut what they opened, and it would leave the page.
 * A line shut by hand takes its entry with it, so Back never does nothing.
 */
export function useOpenLines(): { isOpen: (line: string) => boolean; toggle: (line: string) => void } {
  const lines = useSyncExternalStore(subscribe, () => (entry().lines ?? []).join(" ")).split(" ");
  return { isOpen: (line) => lines.includes(line), toggle: toggleLine };
}

function toggleLine(line: string): void {
  const at = entry();
  const { over = 0, lines = [] } = at;
  const open = lines.includes(line) ? lines.filter((l) => l !== line) : [...lines, line];
  // Else the browser would scroll to where the page stood when the entry was last on show.
  history.scrollRestoration = "manual";
  if (settling !== null) settling = open;
  if (open.length > lines.length) history.pushState({ ...at, over: over + 1, lines: open }, "");
  else {
    // At once, since the browser takes a moment to go back.
    history.replaceState({ ...at, lines: open }, "");
    if (over > 0 && settling === null) {
      settling = open;
      history.back();
    }
  }
  notify();
}

/** The current path and query, re-rendering on every change. */
export function useLocation(): { pathname: string; search: string } {
  const href = useSyncExternalStore(subscribe, () => location.pathname + location.search);
  const at = href.indexOf("?");
  return at === -1 ? { pathname: href, search: "" } : { pathname: href.slice(0, at), search: href.slice(at) };
}
