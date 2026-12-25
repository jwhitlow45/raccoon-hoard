import type { PageAudience } from "#shared/pages.ts";
import { PARTY, type KnowsEntriesAnswer, type KnowsEntry } from "#shared/whoKnows.ts";
import { ApiError } from "./api.ts";
import { appendEntries, keepEntries } from "./whoKnows.ts";

/*
 * The lists of **Who knows what** as one page holds them
 * (docs/design/m4-audiences.md, section 5.5): the party's, and one for each
 * Player with what they know beyond it. Every line says how much its list
 * holds while it is shut, so all of them are read as the page opens, one
 * after another, the party's first and one the DM opens before its turn next.
 */

/** One list as the page shows it. */
export type KnowsList =
  | { status: "loading" }
  | { status: "failed"; error: unknown }
  | {
      status: "ready";
      entries: readonly KnowsEntry[];
      /** The last entry's key when more follow. */
      after: string | null;
      counts: KnowsEntriesAnswer["counts"];
      /** The next entries are on their way. */
      asking: boolean;
      /** The audience that a change made on this page left an entry with since the list was read, by the entry's key. */
      given: ReadonlyMap<string, PageAudience>;
    };

export type KnowsListsDeps = {
  /** Reads a list, `party` or a Player's by account ID, from its start or after an entry. Null when the screen answered the refusal itself. */
  read: (key: string, after?: string) => Promise<KnowsEntriesAnswer | null>;
  /** Whether a list's entry was shared again from that list and can still be undone, so it keeps its place with **Undo**. */
  kept: (key: string, entry: string) => boolean;
};

/** What a read is for: the rows, or after a change made here the counts alone, since rows that came or went would move the one just pressed. */
type Wanted = "rows" | "counts";

const NOTHING: ReadonlyMap<string, PageAudience> = new Map();

/** The lists as an external store for React (`useSyncExternalStore`). */
export class KnowsLists {
  #lists: ReadonlyMap<string, KnowsList> = new Map([[PARTY, { status: "loading" }]]);
  readonly #listeners = new Set<() => void>();
  readonly #deps: KnowsListsDeps;
  /** What is still to be read, in its order. */
  #wanted = new Map<string, Wanted>();
  #reading = false;
  /** Raised as the page starts and ends, so an answer to a page that ended reaches nothing. */
  #life = 0;
  #ended = true;
  /** Raised by each change made here, which an answer asked for before it may not hold. */
  #changes = 0;

  constructor(deps: KnowsListsDeps) {
    this.#deps = deps;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly snapshot = (): ReadonlyMap<string, KnowsList> => this.#lists;

  start(): void {
    this.#life++;
    this.#ended = false;
    this.again();
  }

  end(): void {
    this.#life++;
    this.#ended = true;
    this.#reading = false;
    this.#wanted.clear();
  }

  /** The Players there are now: one who is new gets a list, and one who left takes theirs along. */
  players(ids: readonly string[]): void {
    const had = this.#lists;
    this.#show(new Map([PARTY, ...ids].map((key) => [key, had.get(key) ?? { status: "loading" }])));
    for (const key of [...this.#wanted.keys()]) if (!this.#lists.has(key)) this.#wanted.delete(key);
    this.#want(ids.filter((id) => !had.has(id)), "rows");
  }

  /** Reads every list anew, as when the tab is shown again. */
  again(): void {
    this.#want([...this.#lists.keys()], "rows");
  }

  /** The DM opened a list, which is read next if it wasn't yet. */
  opened(key: string): void {
    const wanted = this.#wanted.get(key);
    if (wanted !== undefined) this.#wanted = new Map([[key, wanted], ...this.#wanted]);
  }

  /** Reads a list again that couldn't be read. */
  retry(key: string): void {
    this.#put(key, { status: "loading" });
    this.#want([key], "rows");
    this.opened(key);
  }

  /** Reads the next entries of a list. */
  async more(key: string): Promise<void> {
    const list = this.#lists.get(key);
    if (list?.status !== "ready" || list.after === null || list.asking) return;
    const asked: KnowsList = { ...list, asking: true };
    this.#put(key, asked);
    const life = this.#life;
    /** The list with the change `next` makes of it, unless its rows were read again meanwhile. */
    const settle = (next: (now: Extract<KnowsList, { status: "ready" }>) => KnowsList) => {
      const now = this.#lists.get(key);
      if (life === this.#life && now?.status === "ready" && now.asking) this.#put(key, next(now));
    };
    try {
      const answer = await this.#deps.read(key, list.after);
      settle((now) => (answer === null ? { ...now, asking: false } : { ...now, entries: appendEntries(now.entries, answer.entries), after: answer.after, asking: false }));
    } catch (error) {
      // The last entry shown no longer has a place in the list, as when its page went for good: read it again from the start.
      if (error instanceof ApiError && error.code === "invalid_body" && error.detail.field === "after") {
        if (life === this.#life) this.#want([key], "rows");
      } else settle((now) => ({ ...now, asking: false }));
    }
  }

  /**
   * A change made from the list `key` left `entry` with `audience`. It can
   * move other entries too, a page's items with their page, in any list. So
   * the counts of all are read again, and the rows of those that are shut,
   * where nobody's finger is on one.
   */
  changed(key: string, entry: string, audience: PageAudience, open: ReadonlySet<string>): void {
    this.#changes++;
    this.#show(new Map([...this.#lists].map(([of, list]) => [of, list.status === "ready" && list.entries.some((e) => e.entry === entry) ? { ...list, given: new Map([...list.given, [entry, audience]]) } : list])));
    this.#want([key], "counts");
    for (const of of this.#lists.keys()) if (of !== key) this.#want([of], open.has(of) ? "counts" : "rows");
  }

  /** An entry as its list holds it now, with the audience a change made here gave it since, or null once the list no longer holds it. */
  entry(key: string, entry: string): KnowsEntry | null {
    const list = this.#lists.get(key);
    const found = list?.status === "ready" ? list.entries.find((e) => e.entry === entry) : undefined;
    if (list?.status !== "ready" || found === undefined) return null;
    const given = list.given.get(entry);
    return given === undefined ? found : { ...found, audience: given };
  }

  #show(lists: ReadonlyMap<string, KnowsList>): void {
    this.#lists = lists;
    for (const listener of this.#listeners) listener();
  }

  /** Shows one list, unless it is gone. */
  #put(key: string, list: KnowsList): void {
    if (this.#lists.has(key)) this.#show(new Map([...this.#lists].map(([of, was]) => [of, of === key ? list : was])));
  }

  /** Puts reads last in the order, each list once. One already waiting for its rows needs no read for its counts. */
  #want(keys: readonly string[], what: Wanted): void {
    for (const key of keys) this.#wanted.set(key, this.#wanted.get(key) === "rows" ? "rows" : what);
    this.#next();
  }

  #next(): void {
    const [next] = this.#wanted;
    if (this.#reading || this.#ended || next === undefined) return;
    const [key, what] = next;
    this.#wanted.delete(key);
    this.#reading = true;
    const [life, changes] = [this.#life, this.#changes];
    const settled = (show: () => void) => {
      if (life !== this.#life) return;
      this.#reading = false;
      // It may not hold what was changed here since it was asked for.
      if (changes !== this.#changes) this.#want([key], what);
      else show();
      this.#next();
    };
    void this.#deps.read(key).then(
      (answer) => settled(() => (answer === null ? this.#kept(key) : this.#landed(key, what, answer))),
      (error: unknown) => settled(() => this.#kept(key, { status: "failed", error })),
    );
  }

  /** A read that brought nothing keeps the rows already shown, which were right a moment ago. */
  #kept(key: string, otherwise?: KnowsList): void {
    const list = this.#lists.get(key);
    if (list?.status === "ready") this.#put(key, { ...list, asking: false });
    else if (otherwise !== undefined) this.#put(key, otherwise);
  }

  #landed(key: string, what: Wanted, answer: KnowsEntriesAnswer): void {
    const list = this.#lists.get(key);
    if (list?.status !== "ready") return this.#put(key, { ...answer, status: "ready", asking: false, given: NOTHING });
    if (what === "counts") return this.#put(key, { ...list, counts: answer.counts });
    const kept = new Set(list.entries.map((e) => e.entry).filter((entry) => this.#deps.kept(key, entry)));
    this.#put(key, { ...answer, status: "ready", entries: keepEntries(list.entries, answer.entries, kept), asking: false, given: new Map([...list.given].filter(([entry]) => kept.has(entry))) });
  }
}
