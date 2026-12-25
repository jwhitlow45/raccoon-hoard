import type { PageAudience } from "#shared/pages.ts";
import { PARTY, type KnowsEntriesAnswer, type KnowsEntry } from "#shared/whoKnows.ts";
import { ApiError } from "./api.ts";
import { appendEntries, countsOver, keepEntries, withFurther } from "./whoKnows.ts";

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
      /** How much its rows say there is, which is never newer than they are. */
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
  /** Whether a finger or the focus is on a row of the list, which would move under it. */
  touched: (key: string) => boolean;
};

/** Whether a list shows what a read brings as it comes, or only while nobody is at its rows. */
type Wanted = "now" | "atRest";

const NOTHING: ReadonlyMap<string, PageAudience> = new Map();

/** The lists as an external store for React (`useSyncExternalStore`). */
export class KnowsLists {
  #lists: ReadonlyMap<string, KnowsList> = new Map([[PARTY, { status: "loading" }]]);
  readonly #listeners = new Set<() => void>();
  readonly #deps: KnowsListsDeps;
  /** What is still to be read, in its order. */
  #wanted = new Map<string, Wanted>();
  /** The open lists that a change made here left behind, until nobody is at their rows (`rested()`). */
  readonly #behind = new Set<string>();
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
    this.#behind.clear();
  }

  /** The Players there are now: one who is new gets a list, and one who left takes theirs along. */
  players(ids: readonly string[]): void {
    const had = this.#lists;
    this.#show(new Map([PARTY, ...ids].map((key) => [key, had.get(key) ?? { status: "loading" }])));
    for (const waits of [this.#wanted, this.#behind]) for (const key of [...waits.keys()]) if (!this.#lists.has(key)) waits.delete(key);
    this.#want(ids.filter((id) => !had.has(id)), "now");
  }

  /** Reads every list anew, as when the tab is shown again. */
  again(): void {
    this.#want([...this.#lists.keys()], "now");
  }

  /** The DM opened or shut a list, whose rows come or go anyway, so one left behind is read at once. One that opens is read next if it wasn't yet. */
  turned(key: string, open: boolean): void {
    if (this.#behind.has(key)) this.#want([key], "now");
    if (open) this.#first(key);
  }

  /** Reads the open lists that a change left behind, but for one whose rows somebody is at, or that holds an **Undo**. The screen calls it as a finger or the focus leaves a row. */
  rested(): void {
    this.#want([...this.#behind].filter((key) => this.#rests(key)), "atRest");
  }

  #rests(key: string): boolean {
    const list = this.#lists.get(key);
    return !this.#deps.touched(key) && !(list?.status === "ready" && list.entries.some((e) => this.#deps.kept(key, e.entry)));
  }

  #first(key: string): void {
    const wanted = this.#wanted.get(key);
    if (wanted !== undefined) this.#wanted = new Map([[key, wanted], ...this.#wanted]);
  }

  /** Reads a list again that couldn't be read. */
  retry(key: string): void {
    this.#put(key, { status: "loading" });
    this.#want([key], "now");
    this.#first(key);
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
        if (life === this.#life) this.#want([key], "now");
      } else settle((now) => ({ ...now, asking: false }));
    }
  }

  /**
   * A change made here left `entry` with `audience`. It can move other
   * entries too, a page's items with their page, in any list. So the lists
   * that are shut are read again at once, and those that stand open once
   * nobody is at their rows, or a row would come or go under a finger. Until
   * then an open one keeps its count too, which its rows would contradict.
   */
  changed(entry: string, audience: PageAudience, open: ReadonlySet<string>): void {
    this.#changes++;
    this.#show(new Map([...this.#lists].map(([of, list]) => [of, list.status === "ready" && list.entries.some((e) => e.entry === entry) ? { ...list, given: new Map([...list.given, [entry, audience]]) } : list])));
    for (const of of this.#lists.keys()) {
      if (open.has(of)) this.#behind.add(of);
      else this.#want([of], "now");
    }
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

  /** Puts reads last in the order, each list once. */
  #want(keys: readonly string[], what: Wanted): void {
    for (const key of keys) {
      this.#wanted.set(key, this.#wanted.get(key) === "now" ? "now" : what);
      this.#behind.delete(key);
    }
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
      // It may not hold what was changed here since it was asked for, and somebody may be at the rows again.
      if (what === "atRest" && (changes !== this.#changes || !this.#rests(key))) this.#later(key);
      else if (changes !== this.#changes) this.#want([key], what);
      else show();
      this.#next();
    };
    void this.#deps.read(key).then(
      (answer) => settled(() => (answer === null ? this.#kept(key) : this.#landed(key, what, answer))),
      (error: unknown) =>
        settled(() => {
          if (what === "atRest") this.#later(key);
          this.#kept(key, { status: "failed", error });
        }),
    );
  }

  /** Leaves a list for `rested()`, unless its next read waits already. */
  #later(key: string): void {
    if (this.#lists.has(key) && !this.#wanted.has(key)) this.#behind.add(key);
  }

  /** A read that brought nothing keeps the rows already shown, which were right a moment ago. */
  #kept(key: string, otherwise?: KnowsList): void {
    const list = this.#lists.get(key);
    if (list?.status === "ready") this.#put(key, { ...list, asking: false });
    else if (otherwise !== undefined) this.#put(key, otherwise);
  }

  #landed(key: string, what: Wanted, read: KnowsEntriesAnswer): void {
    const list = this.#lists.get(key);
    if (list?.status !== "ready") return this.#put(key, { ...read, status: "ready", asking: false, given: NOTHING });
    const answer = what === "atRest" ? withFurther(list, read) : read;
    const kept = new Set(list.entries.map((e) => e.entry).filter((entry) => this.#deps.kept(key, entry)));
    const entries = keepEntries(list.entries, answer.entries, kept);
    /** What the answer didn't bring says what was done to it here since, and so does a row that holds its place. */
    const older = new Set(entries.filter((e) => kept.has(e.entry) || !read.entries.includes(e)).map((e) => e.entry));
    this.#put(key, {
      ...answer,
      status: "ready",
      entries,
      counts: countsOver(
        answer,
        list.entries.filter((e) => kept.has(e.entry)),
      ),
      asking: false,
      given: new Map([...list.given].filter(([entry]) => older.has(entry))),
    });
  }
}
