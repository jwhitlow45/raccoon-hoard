import type { LinkedFromAnswer, LinkedFromRow } from "#shared/pages.ts";

/*
 * Linked from's answer as the panel lists it (docs/design/m3-pages.md,
 * section 5.8): by the page each link comes from, and each sentence with
 * the link's own words apart, for bold.
 */

/** A page that links here, with the sentences of its links in the order the server gave them. */
export type Source = { pageId: string; title: string; row: LinkedFromRow; sentences: LinkedFromRow[] };

/** The answer's rows by the page they come from, each page once, in the server's order (by title). */
export function sourcesOf(answer: LinkedFromAnswer): Source[] {
  const sources = new Map<string, Source>();
  for (const row of answer.links) {
    const source = sources.get(row.pageId) ?? { pageId: row.pageId, title: row.title, row, sentences: [] };
    if (row.sentence !== "") source.sentences.push(row);
    sources.set(row.pageId, source);
  }
  return [...sources.values()];
}

/** A link's sentence with the link's own words in bold, as UTF-16 offsets give them. */
export function sentenceParts(row: Pick<LinkedFromRow, "sentence" | "at" | "length">): { before: string; words: string; after: string } {
  const at = Math.max(0, Math.min(row.at, row.sentence.length));
  const end = Math.max(at, Math.min(row.at + row.length, row.sentence.length));
  return { before: row.sentence.slice(0, at), words: row.sentence.slice(at, end), after: row.sentence.slice(end) };
}


/**
 * Linked from's reads, numbered so only the newest one's answer shows:
 * the page opening and the tab shown again can each start one, and an
 * older answer that lands late must not bring back a source a newer one
 * no longer lists (M3E-ASTRA-07). A failed newest read is the caller's to
 * show or not.
 */
export class LinkedFromReads {
  readonly #read: () => Promise<LinkedFromAnswer>;
  readonly #answered: (answer: LinkedFromAnswer) => void;
  readonly #failed: () => void;
  #asked = 0;
  #ended = false;

  constructor(read: () => Promise<LinkedFromAnswer>, answered: (answer: LinkedFromAnswer) => void, failed: () => void) {
    this.#read = read;
    this.#answered = answered;
    this.#failed = failed;
  }

  ask(): void {
    const asked = ++this.#asked;
    const newest = () => !this.#ended && asked === this.#asked;
    this.#read().then(
      (answer) => newest() && this.#answered(answer),
      () => newest() && this.#failed(),
    );
  }

  end(): void {
    this.#ended = true;
  }
}
