import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import { editorSchema } from "#shared/editor/schema.ts";

/**
 * The document shapes of the full-load memory run
 * (docs/design/m5-coediting.md, Appendix F): ordinary paragraphs, long
 * ASCII runs, runs with one wide character, CJK, a full page of few long
 * paragraphs, and the densest valid shape, one-letter runs marked bold and
 * italic between hard breaks, grown by scattered edits from four tabs to
 * its compaction bound, 2 times its build count plus 128 structs.
 *
 * Each is a body as ProseMirror JSON of about `bytes` of JSON, built into
 * a Yjs document the way the server builds one (`prosemirrorJSONToYXmlFragment`
 * with the editor's own schema), and every state carries its struct count
 * and the estimate the server charges: structs times 704 plus twice the
 * state's bytes plus 3 KiB for the document itself (D-261222-40,
 * D-261223-118).
 */

export const BYTES_A_STRUCT = 704;

/**
 * A decoded document's own objects, its `Y.Doc` and root fragment, which
 * no struct pays for: 2,563 bytes of heap on Node 24 and 2,547 on Node 26.
 * A document of few long runs has too few structs for their 704 bytes to
 * hide it, and a run with one wide character leaves no room in twice the
 * state's bytes, since V8 holds the run at two bytes a character. The rest
 * of the 3 KiB covers the half KiB the same copy measured differently from
 * one run to the next.
 */
export const BYTES_A_DOCUMENT = 3 * 1024;

export type ShapeName = "ordinary" | "longAscii" | "oneWide" | "cjk" | "fewLong" | "dense";

export type Built = { shape: string; state: Uint8Array; structs: number; estimate: number; jsonBytes: number };

type Json = Record<string, unknown>;

const paragraph = (content: Json[]): Json => ({ type: "paragraph", content });
const text = (t: string, marks?: string[]): Json => (marks ? { type: "text", text: t, marks: marks.map((type) => ({ type })) } : { type: "text", text: t });

/** Letters for runs, so no two neighbors merge into one run by accident. */
const ASCII = "The innkeeper of the Golden Eel keeps a ledger of every guest who crosses the marsh road at night. ";

function repeatTo(unit: string, chars: number): string {
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

/** A value's bytes of JSON and its comma. */
const sized = (value: Json) => Buffer.byteLength(JSON.stringify(value)) + 1;

/** A body in the given shape, at most `bytes` of JSON and close to it. */
export function body(shape: Exclude<ShapeName, "dense">, bytes: number): Json {
  const content: Json[] = [];
  // The doc and `count` paragraphs of one empty run each, so what is left is the runs' own characters.
  const room = (count: number) => bytes - sized({ type: "doc", content: [] }) - count * sized(paragraph([text("")]));
  switch (shape) {
    case "ordinary": {
      // A bold name and 110 characters, the first probe's paragraph, about 230 bytes of JSON.
      let used = sized({ type: "doc", content: [] });
      for (let i = 0; ; i++) {
        const next = paragraph([text(`Corin ${i}`, ["bold"]), text(` ${repeatTo(ASCII, 110)}`)]);
        if (used + sized(next) > bytes) break;
        content.push(next);
        used += sized(next);
      }
      break;
    }
    case "longAscii": {
      // Four long paragraphs.
      const each = Math.floor(room(4) / 4);
      for (let i = 0; i < 4; i++) content.push(paragraph([text(repeatTo(ASCII, each))]));
      break;
    }
    case "oneWide": {
      // Four long paragraphs, each with one emoji, four bytes of JSON, which makes V8 hold the run at two bytes a character.
      const each = Math.floor(room(4) / 4) - 4;
      for (let i = 0; i < 4; i++) {
        const run = repeatTo(ASCII, each);
        content.push(paragraph([text(`${run.slice(0, each >> 1)}🦝${run.slice(each >> 1)}`)]));
      }
      break;
    }
    case "cjk": {
      // Three bytes a character in JSON's UTF-8.
      const unit = "沼地の宿屋は夜ごとに客の名を帳面に書き留める。";
      const each = Math.floor(room(20) / 20 / 3);
      for (let i = 0; i < 20; i++) content.push(paragraph([text(repeatTo(unit, each))]));
      break;
    }
    case "fewLong": {
      // A full page of ten long paragraphs, an emoji in each.
      const each = Math.floor(room(10) / 10) - 4;
      for (let i = 0; i < 10; i++) {
        const run = repeatTo(ASCII, each);
        content.push(paragraph([text(`${run.slice(0, 100)}🗝${run.slice(100)}`)]));
      }
      break;
    }
  }
  return { type: "doc", content };
}

/** The densest valid body: one-letter runs marked bold and italic between hard breaks, at most `bytes` of JSON. */
export function denseBody(bytes: number): Json {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  // A letter, its hard break and their commas, and an empty paragraph with its comma, counted as the JSON writes them.
  const pair = sized(text("a", ["bold", "italic"])) + sized({ type: "hardBreak" });
  const wrapper = sized(paragraph([]));
  const content: Json[] = [];
  let used = sized({ type: "doc", content: [] });
  while (used + wrapper + pair <= bytes) {
    const inline: Json[] = [];
    used += wrapper;
    for (let i = 0; i < 200 && used + pair <= bytes; i++) {
      inline.push(text(letters[i % letters.length]!, ["bold", "italic"]));
      inline.push({ type: "hardBreak" });
      used += pair;
    }
    content.push(paragraph(inline));
  }
  return { type: "doc", content };
}

/** A body built into a new document, as the server builds one from JSON. */
export function build(shape: string, json: Json, clientID?: number): Built {
  const doc = new Y.Doc({ gc: true });
  if (clientID !== undefined) doc.clientID = clientID;
  prosemirrorJSONToYXmlFragment(editorSchema, json, doc.getXmlFragment("prosemirror"));
  return measure(shape, doc, Buffer.byteLength(JSON.stringify(json)));
}

/** A document's state with its count and estimate. */
export function measure(shape: string, doc: Y.Doc, jsonBytes: number): Built {
  const state = Y.encodeStateAsUpdate(doc);
  const structs = Y.decodeUpdate(state).structs.length;
  return { shape, state, structs, estimate: structs * BYTES_A_STRUCT + 2 * state.length + BYTES_A_DOCUMENT, jsonBytes };
}

/** A decoded copy of a state, as a room or a scratch holds one. */
export function decode(state: Uint8Array): Y.Doc {
  const doc = new Y.Doc({ gc: true });
  Y.applyUpdate(doc, state);
  return doc;
}

/** Every text node under an element, for edits at random places. */
function texts(node: Y.XmlFragment | Y.XmlElement, into: Y.XmlText[] = []): Y.XmlText[] {
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText) into.push(child);
    else if (child instanceof Y.XmlElement) texts(child, into);
  }
  return into;
}

/**
 * The dense shape grown to its compaction bound, 2 times its build count
 * plus 128 structs, by scattered edits from four tabs, each a document of
 * its own client whose updates the others apply, as typing in four tabs
 * reaches a room: an insertion of one letter with the run's marks, or a
 * deletion of one, at a random place. The random choices come from a
 * fixed seed, so each run grows the same document.
 */
export function denseAtBound(bytes: number, seed = 1): Built {
  const json = denseBody(bytes);
  const built = build("dense", json, 1);
  const bound = 2 * built.structs + 128;
  const tabs = [2, 3, 4, 5].map((id) => {
    const doc = decode(built.state);
    doc.clientID = id;
    return doc;
  });
  for (const [i, doc] of tabs.entries()) {
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === "remote") return;
      for (const [j, other] of tabs.entries()) if (j !== i) Y.applyUpdate(other, update, "remote");
    });
  }
  let random = seed;
  const next = () => {
    random = (random * 1103515245 + 12345) & 0x7fffffff;
    return random / 0x7fffffff;
  };
  let structs = built.structs;
  for (let edit = 0; structs < bound; edit++) {
    const doc = tabs[edit % tabs.length]!;
    const nodes = texts(doc.getXmlFragment("prosemirror"));
    const node = nodes[Math.floor(next() * nodes.length)]!;
    const at = Math.floor(next() * (node.length + 1));
    if (next() < 0.8 || node.length < 2) node.insert(at, "x", { bold: {}, italic: {} });
    else node.delete(Math.min(at, node.length - 1), 1);
    if (edit % 200 === 199) structs = Y.decodeUpdate(Y.encodeStateAsUpdate(tabs[0]!)).structs.length;
  }
  const grown = measure("dense at its bound", tabs[0]!, built.jsonBytes);
  for (const doc of tabs) doc.destroy();
  return grown;
}

/** The densest valid DM page at its bound: a 256 KiB body and 100 secrets filling the 512 KiB document, each document at its bound. */
export function densestDmPage(scale = 1): Built[] {
  const docs = [denseAtBound(Math.floor(256 * 1024 * scale), 11)];
  // A small run's secrets keep a paragraph each.
  const secret = Math.max(1024, Math.floor(((512 - 256) * 1024 * scale) / 100));
  for (let i = 0; i < Math.max(1, Math.round(100 * scale)); i++) docs.push(denseAtBound(secret, 100 + i));
  return docs;
}
