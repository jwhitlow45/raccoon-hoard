import { linkBlocks, type LinkBlock } from "#shared/editor/handles.ts";
import { SENTENCE_MAX } from "#shared/pages.ts";

/*
 * The sentence around each link, which Linked from shows
 * (docs/design/m3-pages.md, section 5.7, M3-ASTRA-09, SEC-10, OPUS-5).
 * Each block that holds a link is segmented into sentences once, with
 * `Intl.Segmenter`, and every link in it takes its sentence from that one
 * pass: segmenting again for each link took 566 ms for one body with 600
 * links, and one pass per block 1.49 ms (Appendix A). A sentence is the
 * one holding the link, joined to its neighbors while under 80 code
 * points, since the segmenter breaks after "Dr.", then cut to 300 code
 * points around the link with "…" at a cut end. Every sentence a page
 * stores is then charged against its 128 KiB of sentences, its fields'
 * first, then its body's in document order, and a link past what is left
 * keeps as much of its own words as fits, then an empty sentence. Since
 * milestone 4c each whole sentence also keeps where the other mentions it
 * holds sit (`marks`), and a sentence cut to its own words keeps none.
 */

/** A stored sentence, and where the link's own words sit in it, in UTF-16 units. */
export type Sentence = { sentence: string; at: number; len: number };

/**
 * Another mention in a link's sentence, `[handle, at, length]`: where its
 * text starts in the sentence and how long it is, in UTF-16 units, so the
 * projection can set it to the title each viewer reads
 * (docs/design/m4-audiences.md, section 5.11, `sentence_marks`).
 */
export type Mark = [string, number, number];

/**
 * A link of a body: its handle, whether a mention or a page link holds it,
 * its own words, its whole sentence before the budget is charged, and the
 * other mentions that sentence holds whole.
 */
export type BodyLink = { handle: string; kind: "mention" | "pageLink"; words: string; full: Sentence; marks: Mark[] };

/** Where a sentence's text came from in its block: `text.slice(start, end)`, after `head` units of "…". */
type Window = { start: number; end: number; head: number };

/** A sentence is joined to its neighbors while it is shorter than this, in code points (section 5.7). */
export const JOIN_UNDER = 80;

const ELLIPSIS = "…";

/** Splits a block's text into sentences, as the start of each. The test counts the calls. */
export type Segment = (text: string) => number[];

const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });

/** Where each sentence of `text` starts, by `Intl.Segmenter` with `en`, as Appendix A measured it. */
export const segmentSentences: Segment = (text) => {
  const starts: number[] = [];
  for (const piece of segmenter.segment(text)) starts.push(piece.index);
  return starts;
};

const encoder = new TextEncoder();

/** UTF-8 bytes of text, as Postgres's `octet_length()` counts them. */
export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

/** Whether the code unit at `i` is the second half of a pair, so a cut never falls between the halves. */
function lowHalf(text: string, i: number): boolean {
  const c = text.charCodeAt(i);
  return c >= 0xdc00 && c <= 0xdfff && i > 0 && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff;
}

/** The index one code point before `i`. */
function before(text: string, i: number): number {
  return i - (lowHalf(text, i - 1) ? 2 : 1);
}

/** The index one code point after `i`. */
function after(text: string, i: number): number {
  return i + (lowHalf(text, i + 1) ? 2 : 1);
}

/** Code points of `text` from `from` to `to`, counted no further than `cap`. */
function codePoints(text: string, from: number, to: number, cap: number): number {
  let n = 0;
  for (let i = from; i < to && n < cap; i = after(text, i)) n++;
  return n;
}

const SPACE = /\s/;

/**
 * The sentence of the link at `[from, to)` in a block's text, from the
 * block's one segmentation: the sentence holding its start, widened to
 * hold its end, joined to its neighbors while under 80 code points, the
 * previous one first, then the next, by turns, trimmed, then cut to 300
 * code points around the link.
 */
export function sentenceOf(text: string, starts: readonly number[], from: number, to: number): Sentence {
  return sentenceWindow(text, starts, from, to).sentence;
}

/** `sentenceOf()` with the window of the block's text it kept, from which the other mentions' marks are read. */
function sentenceWindow(text: string, starts: readonly number[], from: number, to: number): { sentence: Sentence; window: Window } {
  // The sentence holding the link's start, then each sentence up to the one holding its last unit.
  const at = (index: number) => {
    let i = 0;
    let hi = starts.length - 1;
    while (i < hi) {
      const mid = (i + hi + 1) >> 1;
      if (starts[mid]! <= index) i = mid;
      else hi = mid - 1;
    }
    return i;
  };
  let first = at(from);
  let last = Math.max(first, at(Math.max(from, to - 1)));
  const startOf = (i: number) => starts[i] ?? 0;
  const endOf = (i: number) => starts[i + 1] ?? text.length;
  let turn = 0;
  while (codePoints(text, startOf(first), endOf(last), JOIN_UNDER) < JOIN_UNDER) {
    const previous = first > 0;
    const next = last < starts.length - 1;
    if (!previous && !next) break;
    if (previous && (turn % 2 === 0 || !next)) first--;
    else last++;
    turn++;
  }
  // Trimmed, but never into the link's own words.
  let s = startOf(first);
  let e = endOf(last);
  while (s < from && SPACE.test(text[s]!)) s++;
  while (e > to && SPACE.test(text[e - 1]!)) e--;
  return cutWindow(text, s, e, from, to);
}

/**
 * `text` from `s` to `e`, cut to 300 code points around the link at
 * `[from, to)`, with "…" at each end it cuts. A link longer than that
 * keeps its start. The context grows by turns, before then after, one
 * code point at a time, so the walk never reads more than 300 code points
 * beyond the link however long its sentence.
 */
export function cutAround(text: string, s: number, e: number, from: number, to: number): Sentence {
  return cutWindow(text, s, e, from, to).sentence;
}

/** `cutAround()` with the window of `text` it kept. */
function cutWindow(text: string, s: number, e: number, from: number, to: number): { sentence: Sentence; window: Window } {
  const linkFrom = Math.max(s, Math.min(from, e));
  const linkTo = Math.max(linkFrom, Math.min(to, e));
  if (codePoints(text, s, e, SENTENCE_MAX + 1) <= SENTENCE_MAX) return { sentence: { sentence: text.slice(s, e), at: linkFrom - s, len: linkTo - linkFrom }, window: { start: s, end: e, head: 0 } };
  // Code points kept, and whether each end is cut, which costs one more for its "…".
  const cost = (a: number, b: number, used: number) => used + (a > s ? 1 : 0) + (b < e ? 1 : 0);
  let a = linkFrom;
  let b = linkFrom;
  let used = 0;
  // The link's own words, as many as fit.
  while (b < linkTo && cost(a, after(text, b), used + 1) <= SENTENCE_MAX) {
    b = after(text, b);
    used++;
  }
  const wordsTo = b;
  let turn = 0;
  for (;;) {
    const canBefore = a > s && cost(before(text, a), b, used + 1) <= SENTENCE_MAX;
    const canAfter = b === wordsTo && wordsTo < linkTo ? false : b < e && cost(a, after(text, b), used + 1) <= SENTENCE_MAX;
    if (!canBefore && !canAfter) break;
    if (canBefore && (turn % 2 === 0 || !canAfter)) a = before(text, a);
    else b = after(text, b);
    used++;
    turn++;
  }
  const head = a > s ? ELLIPSIS : "";
  const tail = b < e ? ELLIPSIS : "";
  return { sentence: { sentence: head + text.slice(a, b) + tail, at: head.length + (linkFrom - a), len: wordsTo - linkFrom }, window: { start: a, end: b, head: head.length } };
}

/**
 * The marks of the other mentions a sentence's window holds whole, in the
 * order they stand: a mention cut by the window keeps its stored label as
 * it stands, a page-wide name, so it needs none. A link of the same handle
 * as the sentence's own is no other mention.
 */
function marksIn(window: Window, own: string, others: ReadonlyArray<{ handle: string; kind: "mention" | "pageLink"; from: number; to: number }>): Mark[] {
  const marks: Mark[] = [];
  for (const o of others) {
    if (o.kind !== "mention" || o.handle === own || o.from < window.start || o.to > window.end || o.to <= o.from) continue;
    marks.push([o.handle, window.head + (o.from - window.start), o.to - o.from]);
  }
  return marks;
}

/**
 * Every distinct link of a body in document order, with its own words and
 * its whole sentence, each block segmented once. A handle that shows twice
 * takes its first place, and one `seen` already holds, as a DM's
 * document's earlier source does (server/pages/links.ts), takes none.
 */
export function bodySentences(doc: unknown, segment: Segment = segmentSentences, seen: Set<string> = new Set()): BodyLink[] {
  const out: BodyLink[] = [];
  for (const block of linkBlocks(doc)) out.push(...blockSentences(block, segment, seen));
  return out;
}

function blockSentences(block: LinkBlock, segment: Segment, seen: Set<string>): BodyLink[] {
  const fresh = [];
  for (const link of block.links) {
    if (seen.has(link.handle)) continue;
    seen.add(link.handle);
    fresh.push(link);
  }
  if (fresh.length === 0) return [];
  const starts = segment(block.text);
  if (starts.length === 0 || starts[0] !== 0) starts.unshift(0);
  return fresh.map((link) => {
    const { sentence, window } = sentenceWindow(block.text, starts, link.from, link.to);
    return { handle: link.handle, kind: link.kind, words: block.text.slice(link.from, link.to), full: sentence, marks: marksIn(window, link.handle, block.links) };
  });
}

/**
 * A pages field's sentence for each of its targets, "Location: Saltmere"
 * or "Factions: The Gilded Hand, The Tide", each marking its own title and
 * cut to 300 code points around it, with a mark for each other entry it
 * holds whole when `handles` names the entries, since each entry's text is
 * a generated label too (docs/design/m4-audiences.md, section 5.11).
 */
export function fieldSentences(label: string, titles: readonly string[], handles?: readonly string[]): Array<{ words: string; full: Sentence; marks: Mark[] }> {
  const head = `${label}: `;
  const text = head + titles.join(", ");
  const entries: Array<{ handle: string; kind: "mention"; from: number; to: number }> = [];
  let at = head.length;
  for (const [i, title] of titles.entries()) {
    entries.push({ handle: handles?.[i] ?? "", kind: "mention", from: at, to: at + title.length });
    at += title.length + 2;
  }
  return entries.map((entry, i) => {
    const { sentence, window } = cutWindow(text, 0, text.length, entry.from, entry.to);
    const marks = handles === undefined ? [] : marksIn(window, entry.handle, entries.filter((_, j) => j !== i));
    return { words: titles[i]!, full: sentence, marks };
  });
}

/** Marks as `jsonb::text` writes them, one space after each comma, so a write counts their bytes as `hoard_page_bytes()` does. */
export function marksText(marks: readonly Mark[]): string {
  return `[${marks.map(([handle, at, length]) => `[${JSON.stringify(handle)}, ${at}, ${length}]`).join(", ")}]`;
}

/**
 * Charges sentences against what is left of a page's 128 KiB, in order:
 * each keeps its whole sentence while it fits, then its own words, trimmed
 * and cut to 300 code points, as many as fit, then an empty sentence,
 * which Linked from shows by its page alone (M3-ASTRA-09, SEC-10). Every
 * stored sentence is charged, a fallback's included. Returns the
 * sentences and the bytes left.
 */
export function chargeSentences(links: ReadonlyArray<{ words: string; full: Sentence }>, left: number): { sentences: Sentence[]; left: number; whole: boolean[] } {
  const sentences: Sentence[] = [];
  const kept: boolean[] = [];
  let room = Math.max(0, left);
  for (const link of links) {
    const whole = utf8Bytes(link.full.sentence);
    kept.push(whole <= room);
    if (whole <= room) {
      sentences.push(link.full);
      room -= whole;
      continue;
    }
    const words = link.words.trim();
    let end = 0;
    let bytes = 0;
    let n = 0;
    while (end < words.length && n < SENTENCE_MAX) {
      const next = after(words, end);
      const more = utf8Bytes(words.slice(end, next));
      if (bytes + more > room) break;
      bytes += more;
      end = next;
      n++;
    }
    sentences.push({ sentence: words.slice(0, end), at: 0, len: end });
    room -= bytes;
  }
  return { sentences, left: room, whole: kept };
}
