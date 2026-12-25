import { useEffect, useRef, useSyncExternalStore } from "react";

/**
 * History-based navigation for the small path router (lib/router.ts).
 * `popstate` covers back and forward, and `navigate` notifies directly,
 * because pushState fires no event.
 *
 * From raccoon-vtt's client/lib/navigation.ts at commit d2768be0258d, with
 * the query in the location, which the sign-in page reads its return path
 * from. Its sheet entries are this module's own, since an entry here also
 * says which lines stand open on the page.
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
  /** It stands for the sheets open over the page, which it takes with it. */
  sheet?: true;
};

const entry = (): Entry => (history.state as Entry | null) ?? {};

/**
 * Where the browser is on its way back to from a line or a sheet shut by
 * hand, and what stands open there: the lines `kept`, and those `opened`
 * since. The entry it leaves still says what stood open on it, so each step
 * of the history shows another view, and Forward opens the line again.
 * `path` is where the page went meanwhile, in the place of that entry.
 */
let settling: { over: number; kept: readonly string[]; opened: readonly string[]; path?: string } | null = null;

/** Where the page was asked to go meanwhile. It waits, or the step back under way would leave the page it came to. */
let after: (() => void) | null = null;

/** What shuts each sheet that is open, the first opened first. */
const sheets: Array<() => void> = [];

/** The page is about to be loaded again. A step of the history now would take the place of that, and nothing would load. */
let reloading = false;

function moved(event: Event): void {
  if (settling !== null) {
    // Nobody pressed Back for this step, so a menu that has opened meanwhile stays open (components/Menu.tsx).
    event.stopImmediatePropagation();
    const { over = 0 } = entry();
    if (over > settling.over) {
      // Two lines shut within that moment leave two entries to go back.
      if (settling.path === undefined) return history.go(settling.over - over);
      // A page that was replaced takes each of its steps along, as those of a shut sheet, so Forward finds none of them.
      history.replaceState({ ...entry(), lines: [], sheet: true }, "", settling.path);
      return history.back();
    }
    settled(over);
  } else if (entry().sheet === true && sheets.length === 0) {
    // Forward, onto the step of a sheet that was shut. Nothing brings the sheet back, so the step is taken back too, or the
    // next Back would seem to do nothing.
    return sheetEntry();
  } else if (entry().sheet !== true && sheets.length > 0) {
    sheets.at(-1)!();
    // One that asks first, or one under it, is still open once the page is drawn again, and gets a step for the next Back.
    // Chrome's own Back button may pass over a step that no tap came before, and then that one leaves the page.
    setTimeout(sheetEntry);
  }
  notify();
}

/** The browser stands where it was on its way to, or goes nowhere, with `over` entries of the page under it: its entry says what is open on it. */
function settled(over: number): void {
  if (settling === null) return;
  const { kept, opened, path } = settling;
  settling = null;
  history.replaceState({ ...withoutSheet(entry()), over, lines: kept }, "", path);
  opened.forEach(openLine);
  sheetEntry();
  const go = after;
  after = null;
  go?.();
}

function withoutSheet({ sheet: _sheet, ...at }: Entry): Entry {
  return at;
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener("popstate", moved);
    leaveSheetEntry();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("popstate", moved);
  };
}

/**
 * Goes to `path`, a path on this origin. A link to the page on show adds no
 * entry, as with any link, so one step back always leaves it, and what is
 * open there stays open. `line` stands open when the page shows, as the one
 * that a trip to the sign-in provider began on (lib/ssoTrip.ts). A page
 * opened from a sheet, as from the index on a phone, takes the place of the
 * sheet's entry, or Back would come to one with nothing open. One that
 * replaces the page, as when a session ends, takes the place of all of its
 * entries, those of its lines too, or Back would come to the page that was
 * replaced.
 */
export function navigate(path: string, options: { replace?: boolean; line?: string | undefined } = {}): void {
  if (settling !== null) {
    after = () => navigate(path, options);
    return;
  }
  const { came = false, over = 0, lines: open, sheet } = entry();
  const here = path === location.pathname + location.search;
  const lines = options.line !== undefined ? { lines: [options.line] } : here && open !== undefined ? { lines: open } : {};
  if (options.replace || here) {
    const steps = over > 0 && !here && !reloading;
    history.replaceState({ came, over, ...lines, ...(sheet || steps ? { sheet: true } : {}) }, "", path);
    if (steps) {
      settling = { over: 0, kept: lines.lines ?? [], opened: [], path };
      history.back();
    }
  }
  else if (sheet) history.replaceState({ came: true, ...lines }, "", path);
  else history.pushState({ came: true, ...lines }, "", path);
  history.scrollRestoration = "auto";
  notify();
}

/** Goes back to the page before this one, whatever was opened here since, or to `otherwise` where this tab has shown no other. */
export function goBack(otherwise: string): void {
  if (settling !== null) {
    after = () => goBack(otherwise);
    return;
  }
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
  const lines = useSyncExternalStore(subscribe, () => openLines().join(" ")).split(" ");
  return { isOpen: (line) => lines.includes(line), toggle: toggleLine };
}

/** The lines that stand open, before the browser has gone back from one that shut. */
export function openLines(): readonly string[] {
  return settling === null ? (entry().lines ?? []) : [...settling.kept, ...settling.opened];
}

function openLine(line: string): void {
  const at = withoutSheet(entry());
  history.pushState({ ...at, over: (at.over ?? 0) + 1, lines: [...(at.lines ?? []), line] }, "");
}

export function toggleLine(line: string): void {
  // Else the browser would scroll to where the page stood when the entry was last on show.
  history.scrollRestoration = "manual";
  const others = (lines: readonly string[]) => lines.filter((l) => l !== line);
  const { over = 0, lines = [] } = entry();
  if (settling !== null) {
    const { over: to, kept, opened } = settling;
    if (kept.includes(line)) settling = { ...settling, over: Math.max(0, to - 1), kept: others(kept) };
    else settling = { ...settling, opened: opened.includes(line) ? others(opened) : [...opened, line] };
  } else if (!lines.includes(line)) openLine(line);
  else if (over === 0) history.replaceState({ ...entry(), lines: others(lines) }, "");
  else {
    settling = { over: over - 1, kept: others(lines), opened: [] };
    history.back();
  }
  notify();
}

/** The entry on show stands for the open sheets, or for none once the last has closed. */
function sheetEntry(): void {
  if (settling !== null || reloading) return;
  const { over = 0, lines = [], sheet = false } = entry();
  if (sheets.length > 0 === sheet) return;
  if (sheets.length > 0) history.pushState({ ...entry(), over: over + 1, sheet: true }, "");
  else {
    settling = { over: over - 1, kept: lines, opened: [] };
    history.back();
  }
}

/** The part of the browser's Navigation API that names an entry, which TypeScript has no types for yet. */
type Entries = { currentEntry: { index: number; url: string | null } | null; entries(): Array<{ key: string; url: string | null }>; traverseTo(key: string): { finished: Promise<unknown> } };

/**
 * A page loaded again with a sheet open stands on the sheet's entry, with
 * no sheet. It goes to the page's own entry by name and never by a step
 * back: a reload within a few ms of the sheet's opening leaves Chrome one
 * entry off, and that step would leave the page. A browser that can't name
 * the entry, or won't go, stays and drops the mark, so one Back there shows
 * nothing new.
 */
function leaveSheetEntry(): void {
  const { over = 0, lines = [], sheet } = entry();
  if (sheet !== true || sheets.length > 0 || settling !== null) return;
  const browser = (window as unknown as { navigation?: Entries }).navigation;
  const now = browser?.currentEntry ?? null;
  const under = browser === undefined || now === null ? undefined : browser.entries()[now.index - 1];
  settling = { over: over - 1, kept: lines, opened: [] };
  if (browser === undefined || under === undefined || under.url !== now?.url) settled(over);
  // It won't go where it already stands, one entry off.
  else browser.traverseTo(under.key).finished.catch(() => settled(over - 1));
}

/**
 * Loads the page again. The question that asked for it goes meanwhile, and
 * leaves its entry for the page loaded again, which takes it back
 * (`leaveSheetEntry()`).
 */
export function reloadPage(): void {
  reloading = true;
  location.reload();
}

/** Whether the app's own **Reload** is loading the page again, which has asked about what goes with it. */
export const reloadsNow = (): boolean => reloading;

/** Stops a reload that never came, on a page that then goes on as it was. */
export function stopReload(): void {
  window.stop();
  reloading = false;
  sheetEntry();
}

/** A sheet opened over the page, which Back shuts with `shut` before it leaves the page. Returns what says that it closed. */
export function sheetOpened(shut: () => void): () => void {
  sheets.push(shut);
  sheetEntry();
  return () => {
    const at = sheets.indexOf(shut);
    if (at !== -1) sheets.splice(at, 1);
    sheetEntry();
  };
}

/**
 * While `open`, Back shuts the sheet as Escape does, since people press it,
 * or swipe from the edge on a phone, to be rid of what lies over the page.
 * `shut` may leave it open, as a sheet that goes back a step of its own.
 */
export function useBackShuts(open: boolean, shut: () => void): void {
  const latest = useRef(shut);
  latest.current = shut;
  useEffect(() => (open ? sheetOpened(() => latest.current()) : undefined), [open]);
}

/** The current path and query, re-rendering on every change. */
export function useLocation(): { pathname: string; search: string } {
  const href = useSyncExternalStore(subscribe, () => location.pathname + location.search);
  const at = href.indexOf("?");
  return at === -1 ? { pathname: href, search: "" } : { pathname: href.slice(0, at), search: href.slice(at) };
}
