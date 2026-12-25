/*
 * Where a page's text still says the real name an alias stands in for
 * (docs/design/m4-audiences.md, section 5.10, D-261225-20). An alias
 * changes the title and the links. What somebody wrote in the text stays,
 * and is theirs to change, so the app says where.
 */

/** Words that begin many sentences, so a name that holds one isn't said by it alone. */
const COMMON = new Set(["The", "And", "For", "From", "With"]);

/**
 * What says a name in a text: the whole name, or one of its words that
 * begins with a capital letter and has three letters or more, each as whole
 * words in the same case. "The Harbor of the North" is said by "Harbor" and
 * "North". The whole name comes first, so in one place it counts once. What
 * the alias says too gives nothing away, as "Vosk" where Captain Vosk
 * stands in for Maren Vosk. Null when nothing would.
 */
export function namePattern(name: string, alias: string): RegExp | null {
  const words = name.split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => /^\p{Lu}/u.test(word) && (word.match(/\p{L}/gu) ?? []).length >= 3 && !COMMON.has(word));
  const ways = [name, ...new Set(words)].filter((way) => !wholeWords([way]).test(alias));
  return ways.length === 0 ? null : wholeWords(ways.sort((a, b) => b.length - a.length));
}

/** Any of these, the first that fits, where no letter or number runs on before or after it. */
const wholeWords = (ways: readonly string[]) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${ways.map((way) => way.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")).join("|")})(?![\\p{L}\\p{M}\\p{N}])`, "gu");

/** The real name that is looked for, and the alias that stands in for it, or "" while the page has none. */
export type LookedFor = { name: string; alias: string };

/** How often the text says the name, and what it says, or null where that is the name in some places and a part of it in others. */
export type NameSaid = { places: number; says: string | null };

/** What was gone to: its number from the first, how many there are, and the words around it, for a screen reader. */
export type NameShown = { place: number; places: number; around: string };

/** What an editor that shows the page's text answers about a name in it. */
export type NameSource = { said: (what: LookedFor) => NameSaid; next: (what: LookedFor) => NameShown | null; clear: () => void };

/**
 * The page's text as the parts of the screen around the editor ask it for a
 * name. The editor comes later than they do and goes before them, and hands
 * itself in as it does.
 */
export class PageText {
  #source: NameSource | null = null;
  #version = 0;
  readonly #listeners = new Set<() => void>();

  /** The editor that shows the text now. Answers how to take it out again. */
  shows(source: NameSource): () => void {
    this.#source = source;
    this.changed();
    return () => {
      if (this.#source !== source) return;
      this.#source = null;
      this.changed();
    };
  }

  /** The text, or who reads a part of it, changed. */
  changed(): void {
    this.#version++;
    for (const listener of [...this.#listeners]) listener();
  }

  /** Null while no editor shows the text. */
  said(what: LookedFor): NameSaid | null {
    return this.#source?.said(what) ?? null;
  }

  /** Brings the next place that says the name into view, after the one shown last, or null when none is left. */
  next(what: LookedFor): NameShown | null {
    return this.#source?.next(what) ?? null;
  }

  /** Takes the ring off the place shown last. */
  clear(): void {
    this.#source?.clear();
  }

  readonly version = (): number => this.#version;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
}
