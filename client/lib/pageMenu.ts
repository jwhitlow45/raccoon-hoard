import { cleanTitle, MATCH_TEXT_MAX, matchKey, pageTitle, type MatchAnswer, type MatchRow } from "#shared/pages.ts";
import { isPageType, type PageType } from "#shared/pageTypes.ts";

/*
 * The page menu's state (docs/design/m3-pages.md, section 5.7, Appendix
 * G), which `@` and `[[` open in the editor, the link field opens for a
 * page, and a pages field opens in the properties panel: each letter asks
 * the match route again 150 ms later, canceling the ask before it, and the
 * menu shows the readable pages it answers, then the create row unless
 * the route says a page has the text's key. A plain class with no timers or network of
 * its own, so a test drives it through any order of typing and answers.
 */

/** How long after a letter the menu asks the match route. */
export const MATCH_DELAY_MS = 150;

/** Asks the match route for `q`, limited to `types` when a pages field asks. */
export type MatchCall = (q: string, types: readonly PageType[] | undefined, signal: AbortSignal) => Promise<MatchAnswer>;

/** What the menu shows. `rows` answer `answered`, which can trail the text typed while the next ask waits. */
export type MenuState = {
  query: string;
  /** The text the rows and the create row answer, or null before the first answer. */
  answered: string | null;
  status: "waiting" | "ready" | "failed" | "offline";
  rows: MatchRow[];
  /** Whether the rows are the pages changed last, for text with no letters or digits yet. */
  recent: boolean;
  /** The create row's title, when it shows. */
  create: string | null;
  /** The create row's type. */
  type: PageType;
  /** The highlighted row: a match, or the create row after them. */
  index: number;
};

export type MenuDeps = {
  /** The campaign the menu's pages are of, whose covers its rows draw (docs/design/m4b-covers.md, section 5.3). */
  campaignId: string;
  match: MatchCall;
  /** The types a pages field takes, or undefined for every type. */
  types?: readonly PageType[] | undefined;
  /** Whether the reader may make a page here: a DM or Player of an open campaign. */
  canCreate: boolean;
  online: () => boolean;
  schedule: (run: () => void, ms: number) => () => void;
};

const LAST_TYPE = "hoard.lastPageType";

/** The type made last on this device from the menu, else Person, or for a pages field the first type it takes unless that is one. */
export function startingType(types?: readonly PageType[]): PageType {
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_TYPE);
  } catch {
    // No storage: Person, as for a device that made none.
  }
  const allowed = types ?? null;
  if (last !== null && isPageType(last) && (allowed === null || allowed.includes(last))) return last;
  return allowed?.[0] ?? "person";
}

/** Remembers the type a page was made with, for the next create row on this device. */
export function rememberType(type: PageType): void {
  try {
    localStorage.setItem(LAST_TYPE, type);
  } catch {
    // A device that keeps nothing starts at Person next time.
  }
}

/**
 * The create row's title for typed text, or null when it does not show:
 * text that makes no title by the title's rule, or text the route found a
 * page for by its whole key, from its title, a later word of it or any
 * Other name (`exact`), so "mira vell" offers Mira Vell and no second
 * page. A row's shown name cannot say so, since a page whose title also
 * matches shows no Other name (M3E-ASTRA-06).
 */
export function createTitle(query: string, exact: boolean): string | null {
  const title = pageTitle(cleanTitle(query));
  if (title === null || exact) return null;
  return matchKey(title) === "" ? null : title;
}

/** A row the keys or Enter act on: a match, or the create row. */
export type Current = { kind: "page"; row: MatchRow } | { kind: "create"; title: string; type: PageType };

export class PageMenu {
  readonly #deps: MenuDeps;
  readonly campaignId: string;
  #state: MenuState;
  readonly #listeners = new Set<() => void>();
  #cancel: (() => void) | null = null;
  #abort: AbortController | null = null;
  #ended = false;
  /** Choices made while the rows answered older text, each waiting for the answer to the text typed then: true once it comes, false once the text changes, the choice is dropped or the menu ends. */
  #waiting: Array<{ query: string; resolve: (fresh: boolean) => void }> = [];
  /**
   * The interaction now: one opening of the menu's field with the text
   * typed in it. Closing, reopening (`drop()`), a changed text and the
   * menu's end each start another (M3E-SEC-06, M3E-ASTRA-11).
   */
  #turn = 0;

  constructor(deps: MenuDeps) {
    this.#deps = deps;
    this.campaignId = deps.campaignId;
    this.#state = { query: "", answered: null, status: "waiting", rows: [], recent: true, create: null, type: startingType(deps.types), index: 0 };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly get = (): MenuState => this.#state;

  #set(next: MenuState): void {
    this.#state = next;
    for (const listener of this.#listeners) listener();
    // A choice waits for the answer to the text it was made on, and is dropped once the text changes.
    const waiting = this.#waiting;
    this.#waiting = waiting.filter((w) => w.query === next.query && next.answered !== next.query);
    for (const w of waiting) if (!this.#waiting.includes(w)) w.resolve(w.query === next.query);
  }

  /** Whether the rows answer the text typed, at once, or once the answer to it comes: false when the text changes first, the choice is dropped or the menu ends. */
  #fresh(): Promise<boolean> {
    const { query, answered } = this.#state;
    if (this.#ended) return Promise.resolve(false);
    if (answered === query) return Promise.resolve(true);
    return new Promise((resolve) => this.#waiting.push({ query, resolve }));
  }

  /** Drops every choice still waiting for an answer, as when the field closes or stops looking for a page (M3E-ASTRA-08). */
  drop(): void {
    this.#turn++;
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const w of waiting) w.resolve(false);
  }

  /** The interaction a key or a click starts under, which its action, once its answer comes, must `take()`. */
  turn(): number {
    return this.#turn;
  }

  /**
   * Takes interaction `turn` for its one action: true only while it is
   * the menu's interaction now, which then ends, so a second Enter, a
   * click or a page made for the same interaction acts on nothing.
   */
  take(turn: number): boolean {
    if (this.#ended || turn !== this.#turn) return false;
    this.#turn++;
    return true;
  }

  /** How many rows the keys move through: the matches, then the create row. */
  size(): number {
    return this.#state.rows.length + (this.#state.create !== null ? 1 : 0);
  }

  /** The text changed: the menu asks again 150 ms later, the ask before it canceled. */
  ask(query: string): void {
    if (this.#ended) return;
    const text = query.slice(0, MATCH_TEXT_MAX);
    if (text !== this.#state.query) this.#turn++;
    this.#cancel?.();
    this.#abort?.abort();
    this.#abort = null;
    // No create row until the route answers this text, since only its answer says whether a page has the name, and
    // none offline, where no page can be made (M3E-ASTRA-09, B5-OPUS-18). Enter and a click wait (`pick()`, `confirm()`).
    if (!this.#deps.online()) {
      this.#set({ ...this.#state, query: text, answered: text, status: "offline", rows: [], create: null, index: 0 });
      return;
    }
    this.#set({ ...this.#state, query: text, status: "waiting", create: null, index: Math.min(this.#state.index, Math.max(0, this.#state.rows.length - 1)) });
    this.#cancel = this.#deps.schedule(() => void this.#send(text), MATCH_DELAY_MS);
  }

  async #send(text: string): Promise<void> {
    this.#cancel = null;
    const abort = new AbortController();
    this.#abort = abort;
    try {
      const answer = await this.#deps.match(text, this.#deps.types, abort.signal);
      if (abort.signal.aborted || this.#ended || this.#state.query !== text) return;
      const create = this.#deps.canCreate ? createTitle(text, answer.exact) : null;
      this.#set({ ...this.#state, answered: text, status: "ready", rows: answer.pages, recent: matchKey(text) === "", create, index: 0 });
    } catch {
      if (abort.signal.aborted || this.#ended || this.#state.query !== text) return;
      const online = this.#deps.online();
      const create = this.#deps.canCreate && online ? createTitle(text, false) : null;
      this.#set({ ...this.#state, answered: text, status: online ? "failed" : "offline", rows: [], create, index: 0 });
    } finally {
      if (this.#abort === abort) this.#abort = null;
    }
  }

  /** Moves the highlight by `by`, around the ends. */
  move(by: number): void {
    const n = this.size();
    if (n === 0) return;
    this.#set({ ...this.#state, index: (this.#state.index + by + n) % n });
  }

  /** The highlighted row: a match, the create row, or none, and none while the rows answer older text than the text typed (B5-OPUS-05). */
  current(): Current | null {
    const { rows, index, create, type, query, answered } = this.#state;
    if (answered !== query) return null;
    const row = rows[index];
    if (row) return { kind: "page", row };
    if (create !== null && index === rows.length) return { kind: "create", title: create, type };
    return null;
  }

  /** Whether the rows answer older text than the text typed, while the next answer is on its way. */
  stale(): boolean {
    return this.#state.answered !== this.#state.query;
  }

  /**
   * The row Enter acts on: the highlighted one now, or, while the rows
   * answer older text, the one highlighted once the answer to the text
   * typed now comes, or null when the text changes first or the menu ends.
   */
  pick(): Promise<Current | null> {
    return this.#fresh().then((fresh) => (fresh ? this.current() : null));
  }

  /**
   * A row the pointer chose, acted on only once the rows answer the text
   * typed, and only when that answer still holds the same page or offers
   * the same create row, or null (M3E-ASTRA-09).
   */
  confirm(choice: Current): Promise<Current | null> {
    return this.#fresh().then((fresh) => {
      if (!fresh) return null;
      const { rows, create, type } = this.#state;
      if (choice.kind === "page") {
        const row = rows.find((r) => r.id === choice.row.id);
        return row === undefined ? null : { kind: "page", row };
      }
      return create === choice.title ? { kind: "create", title: create, type } : null;
    });
  }

  /** The create row's type, kept for the next create row on this device once a page is made. */
  setType(type: PageType): void {
    this.#set({ ...this.#state, type });
  }

  /** The menu closed: no ask goes, and an answer on its way changes nothing. */
  end(): void {
    this.#ended = true;
    this.#cancel?.();
    this.#abort?.abort();
    this.#listeners.clear();
    this.drop();
  }
}
