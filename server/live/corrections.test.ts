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
import { correctJson, handleKinds, planCorrections, renewals, writeCorrected, type PageHandles } from "./corrections.ts";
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
    const labels = correctJson(json, { labels: new Map([[MENTION, "Mira Vell"], [kept, "Kept"]]) });
    assert.ok(labels.changed);
    assert.deepEqual((labels.json.content![0] as { content: Array<{ attrs?: { text: string } }> }).content[1]!.attrs!.text, "Mira Vell");
    const all = correctJson(json, { dropMentions: new Set([MENTION]), unlink: new Set([PAGE_LINK]), dropImages: new Set([IMAGE]), renew: new Map([[kept, fresh]]), labels: new Map([[kept, "Kept's row"]]) });
    assert.deepEqual(all.json, { type: "doc", content: [p(text("Ask "), text(" or "), mention(fresh, "Kept's row")), p(text("the inn", [{ type: "bold" }])), p(text("the docks", [linkMark(fresh)]))] });
    assert.deepEqual(all.removed, { handles: [MENTION, PAGE_LINK], images: [IMAGE] });
    assert.deepEqual(correctJson(json, {}), { json, changed: false, removed: { handles: [], images: [] } }, "nothing to correct, the same JSON");
  });

  test("take away a mention the plan's labels do not name, so no client's text stands for it, and keep one where the plan gives no labels (EDIT-FABLE-7)", () => {
    const json: BodyJson = { type: "doc", content: [p(mention(MENTION, "Mira typed"), mention(PAGE_LINK, "Typed by the client"))] };
    const out = correctJson(json, { labels: new Map([[MENTION, "Mira Vell"]]) });
    assert.deepEqual(out.json, { type: "doc", content: [p(mention(MENTION, "Mira Vell"))] });
    assert.deepEqual(out.removed.handles, [PAGE_LINK]);
    assert.equal(correctJson(json, { dropImages: new Set([IMAGE]) }).changed, false);
  });

  test("give a body, a secret, a quote, a table cell and a table header left with no block the empty paragraph (EDIT-FABLE-6)", () => {
    const img = { type: "image", attrs: { asset: IMAGE, alt: "" } };
    const drop = { dropImages: new Set([IMAGE]) };
    const only = { type: "doc", content: [img] } as BodyJson;
    assert.deepEqual(correctJson(only, drop).json, { type: "doc", content: [{ type: "paragraph" }] }, "a body or a secret's top level");
    assert.deepEqual(correctJson({ type: "doc" }, {}), { json: { type: "doc", content: [{ type: "paragraph" }] }, changed: true, removed: { handles: [], images: [] } });
    const cell = (type: string) => ({ type, attrs: { colspan: 1, rowspan: 1, colwidth: null }, content: [img] });
    const nested = { type: "doc", content: [{ type: "blockquote", content: [img] }, { type: "table", content: [{ type: "tableRow", content: [cell("tableHeader"), cell("tableCell")] }] }] } as BodyJson;
    const corrected = correctJson(nested, drop);
    const filled = (type: string) => ({ ...cell(type), content: [{ type: "paragraph" }] });
    assert.deepEqual(corrected.json, { type: "doc", content: [{ type: "blockquote", content: [{ type: "paragraph" }] }, { type: "table", content: [{ type: "tableRow", content: [filled("tableHeader"), filled("tableCell")] }] }] });
    assert.ok(checkPart(corrected.json, false, null, null).ok, "the bounds take it");
    assert.ok(!checkPart({ type: "doc", content: [{ type: "blockquote", content: [] }] }, false, null, null).ok, "and refuse the quote left empty");
  });

  test("written into the scratch as the room's own, change only what they correct, pass the walk, and convert to the corrected JSON", () => {
    const scratch = scratchOf(RICH_BODY);
    const converted = convertPart(scratch);
    assert.ok(converted !== null);
    const fresh = randomUUID();
    const corrected = correctJson(converted.json, { labels: new Map([[MENTION, "Mira Vell"]]), renew: new Map([[PAGE_LINK, fresh]]), dropImages: new Set([IMAGE]) });
    const before = Y.encodeStateVector(scratch.ydoc);
    writeCorrected(scratch, converted.meta, corrected.json);
    const difference = Y.decodeUpdate(Y.encodeStateAsUpdate(scratch.ydoc, before));
    assert.ok(difference.structs.length > 0 && difference.structs.every((s) => s.id.client === ROOM_CLIENT), "the room's client wrote every struct");
    assert.ok(difference.structs.length < 12, `${difference.structs.length} structs, not the whole body again`);
    assert.ok(walkPasses(scratch.ydoc, null));
    const again = checkPart(convertPart(scratch)?.json, true, null, null);
    const expected = checkPart(corrected.json, true, null, null);
    assert.ok(again.ok && expected.ok);
    assert.deepEqual(again.json, expected.json);
  });

  test("keep the page link of a text two writers' honest edits left holding a link too, which the bounds take once written into the scratch", () => {
    // One writer links "the sunken" outside the campaign while another links "sunken temple" to a page.
    const base = new Y.Doc();
    base.clientID = 41;
    prosemirrorJSONToYXmlFragment(editorSchema, { type: "doc", content: [p(text("the sunken temple"))] }, base.getXmlFragment(BODY_FRAGMENT));
    const writer = (client: number, from: number, length: number, mark: Record<string, unknown>) => {
      const tab = new Y.Doc();
      tab.clientID = client;
      Y.applyUpdate(tab, Y.encodeStateAsUpdate(base));
      ((tab.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).format(from, length, mark);
      return Y.encodeStateAsUpdate(tab, Y.encodeStateVector(base));
    };
    const outside = writer(42, 0, 10, { link: { href: "https://example.com/" } });
    const page = writer(43, 4, 13, { pageLink: { link: PAGE_LINK } });
    const room = new Y.Doc();
    Y.applyUpdate(room, Y.encodeStateAsUpdate(base));
    Y.applyUpdate(room, outside);
    const made = makeScratch(Y.encodeStateAsUpdate(room), page, ROOM_CLIENT);
    assert.ok(made.ok);
    const scratch = made.scratch;
    const converted = convertPart(scratch)!;
    assert.equal(checkPart(converted.json, true, null, null).ok, false, "merged, the bounds refuse it");
    const corrected = correctJson(converted.json, {});
    assert.equal(corrected.changed, true);
    writeCorrected(scratch, converted.meta, corrected.json);
    assert.ok(walkPasses(scratch.ydoc, null));
    const again = checkPart(convertPart(scratch)?.json, true, null, null);
    assert.ok(again.ok, "written, the bounds take it");
    assert.deepEqual(JSON.parse(JSON.stringify(again.json.content)), [
      p(text("the ", [{ type: "link", attrs: { href: "https://example.com/" } }]), text("sunken temple", [linkMark(PAGE_LINK)])),
    ]);
  });

  test("written for an empty body, leave the scratch one paragraph", () => {
    const scratch = scratchOf({ type: "doc", content: [p(text("gone"))] });
    scratch.fragment.delete(0, 1);
    const converted = convertPart(scratch)!;
    writeCorrected(scratch, converted.meta, correctJson(converted.json, {}).json);
    assert.equal(scratch.fragment.length, 1);
    assert.deepEqual(convertPart(scratch)?.json, { type: "doc", content: [{ type: "paragraph" }] });
  });
});

const noHandles = (order: string[]): PageHandles => ({ order, unchanged: new Map(), unstored: new Map() });

test("an image ID that is not a v4 UUID answers invalid before any query, which would fail at its uuid cast (LIVE-ASTRA-06)", async () => {
  const untouched = { query: () => Promise.reject(new Error("queried")) };
  const image = (asset: string): BodyJson => ({ type: "doc", content: [{ type: "image", attrs: { asset } }] });
  for (const asset of ["not-a-uuid", "22222222-2222-1222-8222-222222222222", "22222222-2222-4222-8222-22222222222A", ""]) {
    const secret = randomUUID();
    assert.equal(await planCorrections(untouched, randomUUID(), randomUUID(), null, [{ doc: "body", json: image("22222222-2222-4222-8222-222222222222") }, { doc: secret, json: image(asset) }], {}, noHandles(["body", secret])), "invalid", asset);
  }
  await assert.rejects(planCorrections(untouched, randomUUID(), randomUUID(), null, [{ doc: "body", json: image("22222222-2222-4222-8222-222222222222") }], {}, noHandles(["body"])), /queried/, "a UUID goes on to the query");
});

test("an edit whose parts hold one handle as a mention and a page link answers invalid before any query, in either order (EDIT-FABLE-8)", async () => {
  const untouched = { query: () => Promise.reject(new Error("queried")) };
  const secret = randomUUID();
  const asMention: BodyJson = { type: "doc", content: [p(mention(MENTION, "Mira"))] };
  const asLink: BodyJson = { type: "doc", content: [p(text("the inn", [linkMark(MENTION)]))] };
  const both: BodyJson = { type: "doc", content: [p(mention(MENTION, "Mira"), text("the inn", [linkMark(MENTION)]))] };
  for (const parts of [[{ doc: "body", json: asMention }, { doc: secret, json: asLink }], [{ doc: "body", json: asLink }, { doc: secret, json: asMention }], [{ doc: "body", json: both }]]) {
    assert.equal(await planCorrections(untouched, randomUUID(), randomUUID(), null, parts, {}, noHandles(["body", secret])), "invalid");
  }
});

describe("the renewals after a merge", () => {
  const body = (...content: unknown[]) => ({ type: "doc", content });
  const [a, b] = ["0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f", "1c2d3e4f-5061-4728-9930-4b5c6d7e8f90"];

  test("renew a handle in the later of two secrets as the editor's step does, and never in the public body", () => {
    const out = renewals([
      { doc: "body", kinds: handleKinds(body(p(mention(MENTION, "Mira")))) },
      { doc: a, kinds: handleKinds(body(p(mention(MENTION, "Mira"), mention(PAGE_LINK, "Inn")))) },
      { doc: b, kinds: handleKinds(body(p(text("the inn", [linkMark(PAGE_LINK)])))) },
    ], null);
    assert.deepEqual([...out], [[b, new Map([[PAGE_LINK, renewedHandle(PAGE_LINK, b)]])]], "the body and one secret share a handle freely");
  });

  test("renew in a secret a handle the body holds as the other kind, and leave a part holding both kinds to the bounds", () => {
    const out = renewals([
      { doc: "body", kinds: handleKinds(body(p(mention(MENTION, "Mira"), text("x", [linkMark(PAGE_LINK)])))) },
      { doc: a, kinds: handleKinds(body(p(text("y", [linkMark(MENTION)]), mention(PAGE_LINK, "Inn")))) },
    ], null);
    assert.deepEqual([...out], [[a, new Map([[MENTION, renewedHandle(MENTION, a)], [PAGE_LINK, renewedHandle(PAGE_LINK, a)]])]]);
    assert.equal(renewals([{ doc: a, kinds: handleKinds(body(p(text("y", [linkMark(MENTION)]), mention(MENTION, "Mira")))) }], null).size, 0);
  });
});
