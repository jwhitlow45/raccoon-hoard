import { matchKey } from "#shared/pages.ts";

/*
 * Generated labels (docs/design/m4-audiences.md, section 5.11,
 * D-261206-46, D-261206-49): a mention's text and a pages field entry's
 * text belong to the server, which keeps each in its link row's `label`
 * and writes it into every body, secret and field that holds the handle,
 * so no client sets the name every reader of the source receives. A
 * handle the page stores takes its row's label, and a new handle takes
 * its target's page-wide Other name equal to the text sent by
 * `matchKey()`, else its page row title, which are the only names a label
 * ever holds: never one of `page_true_values`, whatever that row's
 * audience. This file holds the pure steps: choosing a new handle's label
 * and writing labels into stored JSON.
 */

/** A target of a new handle as its writer reads it under the policies: its page row title and its page-wide Other names. */
export type LabelTarget = { title: string; names: readonly string[] };

/**
 * A new handle's label (D-261206-49): the target's page-wide Other name
 * whose key equals the text sent, so a name picked from the menu stays as
 * chosen, else its page row title. A text whose key is empty matches no
 * name.
 */
export function newLabel(sent: string, target: LabelTarget): string {
  const key = matchKey(sent);
  if (key !== "") for (const name of target.names) if (matchKey(name) === key) return name;
  return target.title;
}

type Json = { type?: unknown; attrs?: unknown; content?: unknown };

function asNode(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

/** How deep the walk reads. A checked body is 20 levels at most, and a secret two more, so this only bounds a malformed one. */
const MAX_DEPTH = 40;

/**
 * `doc` with each mention's text set to its handle's label in `labels`, a
 * mention whose handle has none left as it is, and whether any text
 * changed. Nodes it does not change are shared with `doc`, so a body with
 * nothing to set costs one walk and no copy. `grew` is how many bytes the
 * stored JSON's text grows by (`textGrowth()`), or null when a mention had
 * no text to replace, which only a document no check passed holds.
 */
export function relabelDoc(doc: unknown, labels: ReadonlyMap<string, string>): { doc: unknown; changed: boolean; grew: number | null } {
  let changed = false;
  let grew: number | null = 0;
  const walk = (value: unknown, depth: number): unknown => {
    const node = asNode(value);
    if (node === null) return value;
    if (node.type === "pageMention") {
      const attrs = asNode(node.attrs) as Record<string, unknown> | null;
      const handle = attrs?.link;
      const label = typeof handle === "string" ? labels.get(handle) : undefined;
      if (attrs === null || label === undefined || attrs.text === label) return value;
      changed = true;
      grew = grew === null || typeof attrs.text !== "string" ? null : grew + textGrowth(attrs.text, label);
      return { ...node, attrs: { ...attrs, text: label } };
    }
    if (!Array.isArray(node.content) || depth >= MAX_DEPTH) return value;
    let copied: unknown[] | null = null;
    node.content.forEach((child, i) => {
      const next = walk(child, depth + 1);
      if (next !== child) {
        copied ??= [...(node.content as unknown[])];
        copied[i] = next;
      }
    });
    return copied === null ? value : { ...node, content: copied };
  };
  const out = walk(doc, 0);
  return { doc: out, changed, grew };
}

/**
 * How many bytes a JSON string grows by in its stored text when `was`
 * becomes `now`: each as `JSON.stringify()` writes it, which escapes the
 * same characters Postgres escapes when it writes `jsonb` as text, the
 * quote, the backslash and those below U+0020, and leaves every other
 * character as its UTF-8 bytes. A string is all that changes, so the
 * spaces Postgres puts between keys and values stay as they were.
 */
export function textGrowth(was: string, now: string): number {
  return Buffer.byteLength(JSON.stringify(now)) - Buffer.byteLength(JSON.stringify(was));
}

/**
 * A pages field's stored value with each entry's text set to its handle's
 * label, `[{link, text}]` as stored, and whether any changed. Anything
 * that is no such list comes back as it is.
 */
export function relabelEntries(value: unknown, labels: ReadonlyMap<string, string>): { value: unknown; changed: boolean } {
  if (!Array.isArray(value)) return { value, changed: false };
  let changed = false;
  const out = value.map((entry: unknown) => {
    const e = asNode(entry) as { link?: unknown; text?: unknown } | null;
    if (e === null || typeof e.link !== "string") return entry;
    const label = labels.get(e.link);
    if (label === undefined || label === e.text) return entry;
    changed = true;
    return { ...e, text: label };
  });
  return { value: changed ? out : value, changed };
}

/**
 * The text a viewer reads for each generated label in a stored document
 * (D-261206-35): each mention whose handle `titles` names takes that
 * title, the one the viewer reads for a target they read, and any other
 * keeps its stored label, a page-wide name.
 */
export function viewerDoc(doc: unknown, titles: ReadonlyMap<string, string>): unknown {
  return titles.size === 0 ? doc : relabelDoc(doc, titles).doc;
}

/** A stored sentence mark: another mention's handle, where its text starts in the sentence and how long it is, in UTF-16 units. */
export type SentenceMark = [string, number, number];

/**
 * A stored sentence as a viewer reads it (D-261206-35, OPUS-28): the link's
 * own words, when they are a generated label, become `own`, the title the
 * viewer reads for the page it names, and each other mention its marks
 * place, whose handle `titles` names, that title, the rest as stored. The
 * link's own place moves with the text before it, and a page link's typed
 * words grow or shrink with the names in them. A mention a cut sentence
 * splits has no mark, and a sentence stored before milestone 4c has none,
 * so those mentions keep their stored labels.
 */
export function viewerSentence(sentence: { text: string; at: number; length: number }, own: string | null, marks: readonly SentenceMark[] | null, titles: ReadonlyMap<string, string>): { text: string; at: number; length: number } {
  type Swap = { at: number; length: number; text: string; own: boolean };
  const end = sentence.at + sentence.length;
  const swaps: Swap[] = [];
  if (own !== null && sentence.length > 0) swaps.push({ at: sentence.at, length: sentence.length, text: own, own: true });
  for (const mark of marks ?? []) {
    const [handle, at, length] = mark;
    const title = titles.get(handle);
    if (title === undefined || at < 0 || length <= 0 || at + length > sentence.text.length) continue;
    // A name in a page link's typed words reads as any other. A mark that overlaps words `own` replaces whole, or that
    // reaches past the link's words, which no save stores, is left alone.
    if (at < end && sentence.at < at + length && (own !== null || at < sentence.at || at + length > end)) continue;
    swaps.push({ at, length, text: title, own: false });
  }
  swaps.sort((a, b) => a.at - b.at);
  let text = "";
  let from = 0;
  let at = sentence.at;
  let length = sentence.length;
  for (const swap of swaps) {
    if (swap.at < from) continue;
    text += sentence.text.slice(from, swap.at);
    if (swap.own) {
      at = text.length;
      length = swap.text.length;
    } else if (own === null) {
      // The link's own words were typed, so what changed before them moves them, and what changed in them resizes them.
      if (swap.at + swap.length <= sentence.at) at += swap.text.length - swap.length;
      else if (swap.at < end) length += swap.text.length - swap.length;
    }
    text += swap.text;
    from = swap.at + swap.length;
  }
  return { text: text + sentence.text.slice(from), at, length };
}

/** Whether a stored `sentence_marks` value is a list of marks, as a save writes it, else null for a row stored before them. */
export function marksOf(value: unknown): SentenceMark[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((m): m is SentenceMark => Array.isArray(m) && m.length === 3 && typeof m[0] === "string" && Number.isInteger(m[1]) && Number.isInteger(m[2]));
}
