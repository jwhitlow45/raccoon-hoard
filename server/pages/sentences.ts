import { linkBlocks, type LinkBlock } from "#shared/editor/handles.ts";
import { SENTENCE_MAX, SENTENCE_MAX_BYTES } from "#shared/pages.ts";

/*
 * The sentence around each link, which Linked from shows
 * (docs/design/m3-pages.md, section 5.7, M3-ASTRA-09, SEC-10, OPUS-5).
 * Each block that holds a link is segmented into sentences once, with
 * `Intl.Segmenter`, and every link in it takes its sentence from that one
 * pass: segmenting again for each link took 566 ms for one body with 600
 * links, and one pass per block 1.49 ms (Appendix A). A sentence is the
 * one holding the link, joined to its neighbors while under 80 code
 * points, since the segmenter breaks after "Dr.", then cut around the
 * link to 300 code points and 256 bytes of UTF-8 with "…" at a cut end.
 * Each sentence is a function of its own source's text alone: no other
 * row's text or audience shortens it, so no reader learns from a sentence
 * that text they cannot read stands beside it (docs/design/m4-audiences.md,
 * As built of milestone 4c's commit 4's review fixes). Since milestone 4c
 * each whole sentence also keeps where the other mentions it holds sit
 * (`marks`), and a cut sentence keeps none.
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
 * its own words, its sentence, and the other mentions that sentence holds
 * when it is whole.
 */
export type BodyLink = { handle: string; kind: "mention" | "pageLink"; words: string; full: Sentence; marks: Mark[] };

/** Where a sentence's text came from in its block: `text.slice(start, end)`, after `head` units of "…". */
type Window = { start: number; end: number; head: number };

/** A sentence is joined to its neighbors while it is shorter than this, in code points (section 5.7). */
export const JOIN_UNDER = 80;

const ELLIPSIS = "…";
/** The UTF-8 bytes of "…". */
const ELLIPSIS_BYTES = 3;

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

/** The UTF-8 bytes of the code point at `i`, as `octet_length()` counts them. A stored text is well formed, so a pair is whole. */
function pointBytes(text: string, i: number): number {
  const c = text.codePointAt(i) ?? 0;
  return c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
}

/** Whether `text` from `s` to `e` is a whole sentence: at most 300 code points and 256 bytes. The walk stops at the first past either. */
function fitsWhole(text: string, s: number, e: number): boolean {
  let points = 0;
  let bytes = 0;
  for (let i = s; i < e; i = after(text, i)) {
    points++;
    bytes += pointBytes(text, i);
    if (points > SENTENCE_MAX || bytes > SENTENCE_MAX_BYTES) return false;
  }
  return true;
}

const SPACE = /\s/;

/**
 * The sentence of the link at `[from, to)` in a block's text, from the
 * block's one segmentation: the sentence holding its start, widened to
 * hold its end, joined to its neighbors while under 80 code points, the
 * previous one first, then the next, by turns, trimmed, then cut around
 * the link to 300 code points and 256 bytes.
 */
export function sentenceOf(text: string, starts: readonly number[], from: number, to: number): Sentence {
  return sentenceWindow(text, starts, from, to).sentence;
}

/** `sentenceOf()` with the window of the block's text it kept, from which the other mentions' marks are read, and whether it was cut. */
function sentenceWindow(text: string, starts: readonly number[], from: number, to: number): Cut {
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

/** A sentence, the window of its block's text it kept, and whether that window is shorter than the sentence it was cut from. */
type Cut = { sentence: Sentence; window: Window; cut: boolean };

/**
 * `text` from `s` to `e`, cut around the link at `[from, to)` to 300 code
 * points and 256 bytes of UTF-8, "…" at each end it cuts counting one code
 * point and 3 bytes. A link longer than that keeps its start. The context
 * grows by turns, before then after, one code point at a time, so the walk
 * never reads more than 300 code points beyond the link however long its
 * sentence. The bounds are the row's own, so a page's rows, at most about
 * 512, hold at most 128 KiB of sentences by construction
 * (docs/design/m3-pages.md, section 5.7).
 */
export function cutAround(text: string, s: number, e: number, from: number, to: number): Sentence {
  return cutWindow(text, s, e, from, to).sentence;
}

/** `cutAround()` with the window of `text` it kept, and whether it cut. */
function cutWindow(text: string, s: number, e: number, from: number, to: number): Cut {
  const linkFrom = Math.max(s, Math.min(from, e));
  const linkTo = Math.max(linkFrom, Math.min(to, e));
  if (fitsWhole(text, s, e)) return { sentence: { sentence: text.slice(s, e), at: linkFrom - s, len: linkTo - linkFrom }, window: { start: s, end: e, head: 0 }, cut: false };
  // Whether the window from `a` to `b` fits with `points` code points and `bytes` bytes kept, each cut end costing its "…".
  const fits = (a: number, b: number, points: number, bytes: number) => {
    const ends = (a > s ? 1 : 0) + (b < e ? 1 : 0);
    return points + ends <= SENTENCE_MAX && bytes + ends * ELLIPSIS_BYTES <= SENTENCE_MAX_BYTES;
  };
  let a = linkFrom;
  let b = linkFrom;
  let points = 0;
  let bytes = 0;
  // The link's own words, as many as fit.
  while (b < linkTo && fits(a, after(text, b), points + 1, bytes + pointBytes(text, b))) {
    bytes += pointBytes(text, b);
    b = after(text, b);
    points++;
  }
  const wordsTo = b;
  let turn = 0;
  for (;;) {
    const canBefore = a > s && fits(before(text, a), b, points + 1, bytes + pointBytes(text, before(text, a)));
    const canAfter = b === wordsTo && wordsTo < linkTo ? false : b < e && fits(a, after(text, b), points + 1, bytes + pointBytes(text, b));
    if (!canBefore && !canAfter) break;
    if (canBefore && (turn % 2 === 0 || !canAfter)) {
      a = before(text, a);
      bytes += pointBytes(text, a);
    } else {
      bytes += pointBytes(text, b);
      b = after(text, b);
    }
    points++;
    turn++;
  }
  const head = a > s ? ELLIPSIS : "";
  const tail = b < e ? ELLIPSIS : "";
  return { sentence: { sentence: head + text.slice(a, b) + tail, at: head.length + (linkFrom - a), len: wordsTo - linkFrom }, window: { start: a, end: b, head: head.length }, cut: true };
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
    const { sentence, window, cut } = sentenceWindow(block.text, starts, link.from, link.to);
    return { handle: link.handle, kind: link.kind, words: block.text.slice(link.from, link.to), full: sentence, marks: cut ? [] : marksIn(window, link.handle, block.links) };
  });
}

/**
 * A pages field's sentence for each of its targets, "Location: Saltmere"
 * or "Factions: The Gilded Hand, The Tide", each marking its own title and
 * cut around it to 300 code points and 256 bytes, with a mark for each
 * other entry when `handles` names the entries and the sentence is whole,
 * since each entry's text is a generated label too
 * (docs/design/m4-audiences.md, section 5.11).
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
    const { sentence, window, cut } = cutWindow(text, 0, text.length, entry.from, entry.to);
    const marks = handles === undefined || cut ? [] : marksIn(window, entry.handle, entries.filter((_, j) => j !== i));
    return { words: titles[i]!, full: sentence, marks };
  });
}

/** Marks as `jsonb::text` writes them, one space after each comma, so a write counts their bytes as `hoard_page_bytes()` does. */
export function marksText(marks: readonly Mark[]): string {
  return `[${marks.map(([handle, at, length]) => `[${JSON.stringify(handle)}, ${at}, ${length}]`).join(", ")}]`;
}
