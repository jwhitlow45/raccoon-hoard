import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { initProseMirrorDoc, prosemirrorJSONToYXmlFragment, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { holds } from "#core/testing/property.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import { documents, type Json } from "#shared/editor/generated.ts";
import { renewedHandle } from "#shared/editor/renewal.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { convertPart } from "./bounds.ts";
import { type CorrectionPlan, correctJson, writeCorrected } from "./corrections.ts";
import { makeScratch, ROOM_ORIGIN, type Scratch } from "./scratch.ts";
import { walkPasses } from "./walk.ts";

/*
 * The corrections' own writer against the way before it, y-prosemirror's
 * `updateYFragment()` over the whole fragment (docs/design/m5-coediting.md,
 * section 5.7, EDIT-FABLE-30, ruling 86): over generated documents, a
 * tab's changes to them and generated plans, the scratch converts to the
 * same JSON both ways, passes the walk, and the writer writes no more
 * words anew than the way before.
 */

const SECRET = "33333333-3333-4333-8333-333333333333";

/** The way before: the whole corrected JSON written over the fragment by y-prosemirror's difference. */
function writtenBefore(scratch: Scratch, json: BodyJson): void {
  const { meta } = scratch.ydoc.transact(() => initProseMirrorDoc(scratch.fragment, editorSchema), ROOM_ORIGIN);
  scratch.ydoc.transact(() => updateYFragment(scratch.ydoc, scratch.fragment, editorSchema.nodeFromJSON(json), meta), ROOM_ORIGIN);
}

/** The UTF-16 units of text a scratch's change since `vector` writes. */
function wordsWritten(scratch: Scratch, vector: Uint8Array): number {
  let n = 0;
  for (const s of Y.decodeUpdate(Y.encodeStateAsUpdate(scratch.ydoc, vector)).structs) if (s instanceof Y.Item && s.content instanceof Y.ContentString) n += s.content.str.length;
  return n;
}

/** Each node of a JSON value, the document first. */
function nodesOf(json: Json): Json[] {
  const out: Json[] = [];
  const stack = [json];
  while (stack.length > 0) {
    const node = stack.pop()!;
    out.push(node);
    stack.push(...(node.content ?? []));
  }
  return out;
}

/** A document whose page-linked texts carry an outside link too when `both`, as two writers' merged edits leave them. */
function merged(json: Json, both: boolean): Json {
  if (!both) return json;
  const copy = structuredClone(json);
  for (const node of nodesOf(copy)) if (node.type === "text" && node.marks?.some((m) => m.type === "pageLink")) node.marks = [...node.marks, { type: "link", attrs: { href: "https://example.com/" } }];
  return copy;
}

/** A plan over the handles and images a converted part holds, each choice read in turn. */
function planOf(json: BodyJson, choices: readonly number[], labeled: boolean): CorrectionPlan {
  const mentions = new Set<string>();
  const links = new Set<string>();
  const images = new Set<string>();
  for (const node of nodesOf(json as Json)) {
    if (node.type === "pageMention" && typeof node.attrs?.link === "string") mentions.add(node.attrs.link);
    if (node.type === "image" && typeof node.attrs?.asset === "string") images.add(node.attrs.asset);
    for (const mark of node.marks ?? []) if (mark.type === "pageLink" && typeof mark.attrs?.link === "string") links.add(mark.attrs.link);
  }
  let at = 0;
  const choice = () => choices[at++ % choices.length]!;
  const labels = new Map<string, string>();
  const dropMentions = new Set<string>();
  const unlink = new Set<string>();
  const renew = new Map<string, string>();
  for (const handle of [...mentions].sort()) {
    const c = choice();
    if (c === 0) dropMentions.add(handle);
    else if (c === 1) renew.set(handle, renewedHandle(handle, SECRET));
    if (c !== 2) labels.set(handle, c === 3 ? "Mira" : `Label ${c}`);
  }
  for (const handle of [...links].sort()) {
    const c = choice();
    if (c === 0) unlink.add(handle);
    else if (c === 1) renew.set(handle, renewedHandle(handle, SECRET));
  }
  const dropImages = new Set([...images].sort().filter(() => choice() % 2 === 0));
  return { ...(labeled ? { labels } : {}), dropMentions, unlink, dropImages, renew };
}

test("write each plan's corrections as the way before did, to the same JSON, passing the walk, with no more words written anew", () => {
  let wrote = 0;
  let runs = 0;
  holds(
    fc.property(documents, fc.array(documents, { maxLength: 2 }), fc.boolean(), fc.array(fc.nat({ max: 5 }), { minLength: 1, maxLength: 12 }), fc.boolean(), (first, later, both, choices, labeled) => {
      runs++;
      const room = new Y.Doc();
      room.clientID = 2 ** 29;
      prosemirrorJSONToYXmlFragment(editorSchema, merged(first, both), room.getXmlFragment(BODY_FRAGMENT));
      // A tab's changes, as the binding writes them, so texts stand split and joined as a tab leaves them.
      const tab = new Y.Doc({ gc: false });
      tab.clientID = 41;
      Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
      const fragment = tab.getXmlFragment(BODY_FRAGMENT);
      const { meta } = initProseMirrorDoc(fragment, editorSchema);
      for (const json of later) tab.transact(() => updateYFragment(tab, fragment, editorSchema.nodeFromJSON(merged(json, both)), meta));
      const update = Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room));
      const scratches = [0, 1].map(() => {
        const made = makeScratch(Y.encodeStateAsUpdate(room), update, 2 ** 30);
        assert.ok(made.ok);
        return made.scratch;
      });
      const [ours, theirs] = scratches as [Scratch, Scratch];
      const converted = convertPart(ours, null)!;
      const corrected = correctJson(converted.json, planOf(converted.json, choices, labeled), null);
      const vectors = scratches.map((s) => Y.encodeStateVector(s.ydoc));
      writeCorrected(ours, converted.json, corrected, null);
      writtenBefore(theirs, corrected.json);
      if (corrected.changed) wrote++;
      assert.deepEqual(convertPart(ours, null)!.json, convertPart(theirs, null)!.json);
      assert.ok(walkPasses(ours.ydoc, null));
      assert.ok(wordsWritten(ours, vectors[0]!) <= wordsWritten(theirs, vectors[1]!), "no more words written anew");
    }),
    200,
  );
  assert.ok(wrote > runs / 4, `${wrote} of ${runs} runs corrected something`);
});

/** Mark sets in the schema's order, as ProseMirror's JSON holds them, each as the text's Yjs attributes too. */
const MARK_SETS: ReadonlyArray<Json["marks"]> = [
  [],
  [{ type: "bold" }],
  [{ type: "italic" }],
  [{ type: "bold" }, { type: "italic" }],
  [{ type: "link", attrs: { href: "https://example.com/a" } }],
  [{ type: "link", attrs: { href: "https://example.com/b" } }, { type: "bold" }],
];

function attributesOf(marks: Json["marks"] = []): Record<string, unknown> {
  return Object.fromEntries(marks.map((mark) => [mark.type, mark.attrs ?? {}]));
}

type DeltaOp = { insert: string; attributes?: Record<string, unknown> };

/** A text's delta with neighboring runs of the same marks joined, as its words and marks read whatever formats stand between. */
function joined(delta: DeltaOp[]): DeltaOp[] {
  const out: DeltaOp[] = [];
  for (const op of delta) {
    const prev = out[out.length - 1];
    if (prev !== undefined && JSON.stringify(prev.attributes ?? {}) === JSON.stringify(op.attributes ?? {})) prev.insert += op.insert;
    else out.push({ ...op });
  }
  return out;
}

/** The ContentFormat structs a scratch's change since `vector` writes. */
function formatsWritten(scratch: Scratch, vector: Uint8Array): number {
  return Y.decodeUpdate(Y.encodeStateAsUpdate(scratch.ydoc, vector)).structs.filter((s) => s instanceof Y.Item && s.content instanceof Y.ContentFormat).length;
}

test("write a text's changed marks as format() over each run writes them, in one pass, with no format written twice (LIVE-ASTRA-20)", () => {
  const segment = fc.record({ text: fc.constantFrom("a", "bc", "def"), marks: fc.nat({ max: MARK_SETS.length - 1 }), dead: fc.boolean(), other: fc.boolean() });
  holds(
    fc.property(fc.array(segment, { minLength: 1, maxLength: 14 }), fc.array(fc.option(fc.nat({ max: MARK_SETS.length - 1 })), { minLength: 1, maxLength: 14 }), (segments, plan) => {
      // Two writers type the runs in turn, so a text of the JSON stands over several items, with tombstones between.
      const writers = [41, 42].map((client) => {
        const doc = new Y.Doc({ gc: false });
        doc.clientID = client;
        return doc;
      }) as [Y.Doc, Y.Doc];
      writers[0].transact(() => {
        const paragraph = new Y.XmlElement("paragraph");
        writers[0].getXmlFragment(BODY_FRAGMENT).insert(0, [paragraph]);
        paragraph.insert(0, [new Y.XmlText()]);
      });
      const textOf = (doc: Y.Doc) => (doc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
      const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
      sync(writers[0], writers[1]);
      for (const s of segments) {
        const [writer, reader] = s.other ? [writers[1], writers[0]] : writers;
        const text = textOf(writer);
        writer.transact(() => text.insert(text.length, s.text, { ...attributesOf(MARK_SETS[s.marks]) }));
        if (s.dead) {
          writer.transact(() => text.insert(text.length, "z"));
          writer.transact(() => text.delete(text.length - 1, 1));
        }
        sync(writer, reader);
      }
      const state = Y.encodeStateAsUpdate(writers[0]);
      const [ours, theirs] = [0, 1].map(() => {
        const made = makeScratch(state, new Uint8Array([0, 0]), 2 ** 30, { built: true });
        assert.ok(made.ok);
        return made.scratch;
      }) as [Scratch, Scratch];
      const before = convertPart(ours, null)!.json as Json;
      const paragraph = before.content![0]!;
      let changed = false;
      const content = (paragraph.content ?? []).map((node, i) => {
        const pick = plan[i % plan.length];
        if (pick === null || pick === undefined) return node;
        changed = true;
        return { ...node, marks: MARK_SETS[pick] };
      });
      if (!changed) return;
      const json = { ...before, content: [{ ...paragraph, content }, ...before.content!.slice(1)] } as BodyJson;
      const vectors = [ours, theirs].map((s) => Y.encodeStateVector(s.ydoc));
      writeCorrected(ours, before as BodyJson, { json, changed: true, removed: { handles: [], images: [] }, dropped: new Set() }, null);
      // The way before: format() over each changed run, each from the text's start.
      const text = textOf(theirs.ydoc);
      theirs.ydoc.transact(() => {
        let offset = 0;
        (paragraph.content ?? []).forEach((node, i) => {
          const now = content[i]!;
          const size = (node.text as string).length;
          if (now !== node) {
            const was = attributesOf(node.marks);
            const after = attributesOf(now.marks);
            const formats = { ...Object.fromEntries(Object.keys(was).filter((k) => !(k in after)).map((k) => [k, null])), ...after };
            text.format(offset, size, formats);
          }
          offset += size;
        });
      }, ROOM_ORIGIN);
      assert.deepEqual(convertPart(ours, null)!.json, convertPart(theirs, null)!.json);
      assert.deepEqual(joined(textOf(ours.ydoc).toDelta()), joined(text.toDelta()));
      assert.ok(formatsWritten(ours, vectors[0]!) <= formatsWritten(theirs, vectors[1]!), "no more formats written than format() wrote");
    }),
    300,
  );
});
