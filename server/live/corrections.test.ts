import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { RICH_BODY } from "../fixtures/richBody.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { checkPart, convertPart } from "./bounds.ts";
import { renewedHandle } from "#shared/editor/renewal.ts";
import { correctJson, planCorrections, renewals, writeCorrected } from "./corrections.ts";
import { makeScratch, type Scratch } from "./scratch.ts";
import { walkPasses } from "./walk.ts";

/** The server's corrections of a part (docs/design/m5-coediting.md, section 5.7, Appendix L step 5). */

const ROOM_CLIENT = 2 ** 30;
const MENTION = "6c1f8f3d-2e4b-4d9f-8a32-8b7c6d5e4f30";
const PAGE_LINK = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
const IMAGE = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

function scratchOf(json: unknown): Scratch {
  const tab = new Y.Doc();
  tab.clientID = 41;
  prosemirrorJSONToYXmlFragment(editorSchema, json, tab.getXmlFragment(BODY_FRAGMENT));
  const made = makeScratch(null, Y.encodeStateAsUpdate(tab), ROOM_CLIENT);
  assert.ok(made.ok);
  return made.scratch;
}

const p = (...content: unknown[]) => ({ type: "paragraph", content });
const text = (t: string, marks?: unknown[]) => ({ type: "text", text: t, ...(marks ? { marks } : {}) });
const mention = (link: string, label: string) => ({ type: "pageMention", attrs: { link, text: label } });
const linkMark = (link: string) => ({ type: "pageLink", attrs: { link } });

describe("a part's corrections", () => {
  test("set a mention's label, take away a mention and an image, turn a page link to its words and renew handles, naming what they removed", () => {
    const [kept, fresh] = [randomUUID(), randomUUID()];
    const json: BodyJson = { type: "doc", content: [p(text("Ask "), mention(MENTION, "Mira typed"), text(" or "), mention(kept, "Kept")), p(text("the inn", [linkMark(PAGE_LINK), { type: "bold" }])), p(text("the docks", [linkMark(kept)])), { type: "image", attrs: { asset: IMAGE, alt: "" } }] };
    const labels = correctJson(json, { labels: new Map([[MENTION, "Mira Vell"]]) }, true);
    assert.ok(labels.changed);
    assert.deepEqual((labels.json.content![0] as { content: Array<{ attrs?: { text: string } }> }).content[1]!.attrs!.text, "Mira Vell");
    const all = correctJson(json, { dropMentions: new Set([MENTION]), unlink: new Set([PAGE_LINK]), dropImages: new Set([IMAGE]), renew: new Map([[kept, fresh]]), labels: new Map([[kept, "Kept's row"]]) }, true);
    assert.deepEqual(all.json, { type: "doc", content: [p(text("Ask "), text(" or "), mention(fresh, "Kept's row")), p(text("the inn", [{ type: "bold" }])), p(text("the docks", [linkMark(fresh)]))] });
    assert.deepEqual(all.removed, { handles: [MENTION, PAGE_LINK], images: [IMAGE] });
    assert.deepEqual(correctJson(json, {}, true), { json, changed: false, removed: { handles: [], images: [] } }, "nothing to correct, the same JSON");
  });

  test("give a body left with no block the empty paragraph, and a secret none", () => {
    const only = { type: "doc", content: [{ type: "image", attrs: { asset: IMAGE, alt: "" } }] } as BodyJson;
    assert.deepEqual(correctJson(only, { dropImages: new Set([IMAGE]) }, true).json, { type: "doc", content: [{ type: "paragraph" }] });
    assert.deepEqual(correctJson(only, { dropImages: new Set([IMAGE]) }, false).json, { type: "doc", content: [] });
    assert.deepEqual(correctJson({ type: "doc" }, {}, true), { json: { type: "doc", content: [{ type: "paragraph" }] }, changed: true, removed: { handles: [], images: [] } });
  });

  test("written into the scratch as the room's own, change only what they correct, pass the walk, and convert to the corrected JSON", () => {
    const scratch = scratchOf(RICH_BODY);
    const converted = convertPart(scratch);
    assert.ok(converted !== null);
    const fresh = randomUUID();
    const corrected = correctJson(converted.json, { labels: new Map([[MENTION, "Mira Vell"]]), renew: new Map([[PAGE_LINK, fresh]]), dropImages: new Set([IMAGE]) }, true);
    const before = Y.encodeStateVector(scratch.ydoc);
    writeCorrected(scratch, converted.meta, corrected.json);
    const difference = Y.decodeUpdate(Y.encodeStateAsUpdate(scratch.ydoc, before));
    assert.ok(difference.structs.length > 0 && difference.structs.every((s) => s.id.client === ROOM_CLIENT), "the room's client wrote every struct");
    assert.ok(difference.structs.length < 12, `${difference.structs.length} structs, not the whole body again`);
    assert.ok(walkPasses(scratch.ydoc));
    const again = checkPart(convertPart(scratch)?.json, true);
    const expected = checkPart(corrected.json, true);
    assert.ok(again.ok && expected.ok);
    assert.deepEqual(again.json, expected.json);
  });

  test("written for an empty body, leave the scratch one paragraph", () => {
    const scratch = scratchOf({ type: "doc", content: [p(text("gone"))] });
    scratch.fragment.delete(0, 1);
    const converted = convertPart(scratch)!;
    writeCorrected(scratch, converted.meta, correctJson(converted.json, {}, true).json);
    assert.equal(scratch.fragment.length, 1);
    assert.deepEqual(convertPart(scratch)?.json, { type: "doc", content: [{ type: "paragraph" }] });
  });
});

test("an image ID that is not a v4 UUID answers invalid before any query, which would fail at its uuid cast (LIVE-ASTRA-06)", async () => {
  const untouched = { query: () => Promise.reject(new Error("queried")) };
  const image = (asset: string): BodyJson => ({ type: "doc", content: [{ type: "image", attrs: { asset } }] });
  for (const asset of ["not-a-uuid", "22222222-2222-1222-8222-222222222222", "22222222-2222-4222-8222-22222222222A", ""]) {
    assert.equal(await planCorrections(untouched, randomUUID(), randomUUID(), null, [{ doc: "body", json: image("22222222-2222-4222-8222-222222222222") }, { doc: randomUUID(), json: image(asset) }], {}), "invalid", asset);
  }
  await assert.rejects(planCorrections(untouched, randomUUID(), randomUUID(), null, [{ doc: "body", json: image("22222222-2222-4222-8222-222222222222") }], {}), /queried/, "a UUID goes on to the query");
});

describe("the renewals after a merge", () => {
  const body = (...content: unknown[]) => ({ type: "doc", content });
  const [a, b] = ["0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f", "1c2d3e4f-5061-4728-9930-4b5c6d7e8f90"];

  test("renew a handle in the later of two secrets as the editor's step does, and never in the public body", () => {
    const out = renewals([
      { doc: "body", json: body(p(mention(MENTION, "Mira"))) },
      { doc: a, json: body(p(mention(MENTION, "Mira"), mention(PAGE_LINK, "Inn"))) },
      { doc: b, json: body(p(text("the inn", [linkMark(PAGE_LINK)]))) },
    ]);
    assert.deepEqual([...out], [[b, new Map([[PAGE_LINK, renewedHandle(PAGE_LINK, b)]])]], "the body and one secret share a handle freely");
  });

  test("renew in a secret a handle the body holds as the other kind, and leave a part holding both kinds to the bounds", () => {
    const out = renewals([
      { doc: "body", json: body(p(mention(MENTION, "Mira"), text("x", [linkMark(PAGE_LINK)]))) },
      { doc: a, json: body(p(text("y", [linkMark(MENTION)]), mention(PAGE_LINK, "Inn"))) },
    ]);
    assert.deepEqual([...out], [[a, new Map([[MENTION, renewedHandle(MENTION, a)], [PAGE_LINK, renewedHandle(PAGE_LINK, a)]])]]);
    assert.equal(renewals([{ doc: a, json: body(p(text("y", [linkMark(MENTION)]), mention(MENTION, "Mira"))) }]).size, 0);
  });
});
