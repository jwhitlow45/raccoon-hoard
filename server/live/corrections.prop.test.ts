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
      const converted = convertPart(ours)!;
      const corrected = correctJson(converted.json, planOf(converted.json, choices, labeled), null);
      const vectors = scratches.map((s) => Y.encodeStateVector(s.ydoc));
      writeCorrected(ours, converted.json, corrected, null);
      writtenBefore(theirs, corrected.json);
      if (corrected.changed) wrote++;
      assert.deepEqual(convertPart(ours)!.json, convertPart(theirs)!.json);
      assert.ok(walkPasses(ours.ydoc, null));
      assert.ok(wordsWritten(ours, vectors[0]!) <= wordsWritten(theirs, vectors[1]!), "no more words written anew");
    }),
    200,
  );
  assert.ok(wrote > runs / 4, `${wrote} of ${runs} runs corrected something`);
});
