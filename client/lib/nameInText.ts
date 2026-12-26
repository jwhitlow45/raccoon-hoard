/*
 * Where a page's text says the real name an alias stands in for
 * (docs/design/m4-audiences.md, section 5.10, D-261225-20). An alias
 * changes the title and the links. What somebody wrote in the text stays,
 * and is theirs to change, so the app says where.
 */

/** Words that begin many sentences, so a name that holds one isn't said by it alone. */
const COMMON = new Set(["The", "And", "For", "From", "With"]);

/** A place in a text that says the name, and which of the ways to say it stands there, in the name's own letters. */
export type NamePlace = { from: number; to: number; says: string };

/**
 * Finds what says a name in a text: the whole name, or one of its words that
 * begins with a capital letter and has three letters or more, each as whole
 * words in the same case or all in capitals, as a heading may have it. "The
 * Harbor of the North" is said by "Harbor" and "NORTH". The whole name
 * comes first, so in one place it counts once. What the alias says too
 * gives nothing away, as "Vosk" where Captain Vosk stands in for Maren
 * Vosk. Null when nothing would say it.
 */
export function nameFinder(name: string, alias: string): ((text: string) => NamePlace[]) | null {
  const words = name.split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => /^\p{Lu}/u.test(word) && (word.match(/\p{L}/gu) ?? []).length >= 3 && !COMMON.has(word));
  const ways = new Map<string, string>();
  for (const way of [name, ...words]) {
    const written = [way, way.toUpperCase()].map((one) => one.normalize("NFC"));
    if (!wholeWords(written).test(alias.normalize("NFC"))) for (const one of written) if (!ways.has(one)) ways.set(one, way);
  }
  if (ways.size === 0) return null;
  const found = wholeWords([...ways.keys()].sort((a, b) => b.length - a.length));
  return (text) => {
    const { signs, at } = asOneSign(text);
    return [...signs.matchAll(found)].map(({ 0: match, index }) => ({ from: at(index), to: at(index + match.length), says: ways.get(match) ?? match }));
  };
}

/** A letter with the marks after it, and a Korean syllable written as its parts. */
const LETTER_AND_MARKS = /[^][\p{M}\u1160-\u11ff]*/gu;

/**
 * A text with each letter and its marks as the one sign there is for them,
 * as the name is looked for, and where a place in it stands in the text as
 * it is written. A letter with two marks has three spellings or more that
 * look the same, and Windows' Vietnamese keyboard writes one with a sign for
 * the letter and another for its tone (WORDS-08).
 */
function asOneSign(text: string): { signs: string; at: (place: number) => number } {
  if (text.normalize("NFC") === text) return { signs: text, at: (place) => place };
  let signs = "";
  const places: number[] = [];
  for (const { 0: written, index } of text.matchAll(LETTER_AND_MARKS)) {
    const one = written.normalize("NFC");
    for (let i = 0; i < one.length; i++) places.push(one === written ? index + i : i === 0 ? index : index + written.length);
    signs += one;
  }
  return { signs, at: (place) => places[place] ?? text.length };
}

/** A letter of a script that writes its words without a space between them, so one may stand right before or after a name. */
const RUNS_ON = "[\\p{scx=Han}\\p{scx=Hira}\\p{scx=Kana}\\p{scx=Bopo}\\p{scx=Thai}\\p{scx=Laoo}\\p{scx=Khmr}\\p{scx=Mymr}\\p{scx=Tibt}]";
const STARTS_RUNNING = new RegExp(`^${RUNS_ON}`, "u");
const ENDS_RUNNING = new RegExp(`${RUNS_ON}$`, "u");
const LETTER = "[\\p{L}\\p{M}\\p{N}]";

const asPattern = (way: string) => way.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** Any of these, the first that fits, where no letter or number runs on before or after it. */
const wholeWords = (ways: readonly string[]) =>
  new RegExp(ways.map((way) => `${STARTS_RUNNING.test(way) ? "" : `(?<!${LETTER})`}${asPattern(way)}${ENDS_RUNNING.test(way) ? "" : `(?!${LETTER})`}`).join("|"), "gu");

/** The real name that is looked for, and the alias that stands in for it, or "" while the page has none. */
export type LookedFor = { name: string; alias: string };

/** How often the text says the name, and what it says, or null where that is the name in some places and a part of it in others. `goesOn` while the next place shown is the one after another and not the first, and `at` is the number, from the first, of the one that has the thicker ring, or null while none does. */
export type NameSaid = { places: number; says: string | null; goesOn: boolean; at: number | null };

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

  /** Rings every place that says the name and brings the one after that shown last into view, from the first on, or null when there is none. */
  next(what: LookedFor): NameShown | null {
    const shown = this.#source?.next(what) ?? null;
    this.changed();
    return shown;
  }

  /** Takes the rings off, so the next place shown is the first again. */
  clear(): void {
    this.#source?.clear();
    this.changed();
  }

  readonly version = (): number => this.#version;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
}
