import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { BODY_MAX_BYTES, byteLength, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, type BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import { RICH_BODY } from "../fixtures/richBody.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { checkPart, checkWhole, convertPart, type PartFacts } from "./bounds.ts";
import { makeScratch, type Scratch } from "./scratch.ts";

/** The conversion of an edit's scratches and milestone 4c's bounds on them (docs/design/m5-coediting.md, Appendix L step 7). */

function scratchFrom(change: (fragment: Y.XmlFragment) => void): Scratch {
  const tab = new Y.Doc();
  tab.clientID = 41;
  tab.transact(() => change(tab.getXmlFragment(BODY_FRAGMENT)));
  const made = makeScratch(null, Y.encodeStateAsUpdate(tab), 2 ** 30);
  assert.ok(made.ok);
  return made.scratch;
}

const p = (text: string, marks?: unknown[]) => ({ type: "paragraph", content: [{ type: "text", text, ...(marks ? { marks } : {}) }] });
const mention = (link: string) => ({ type: "paragraph", content: [{ type: "pageMention", attrs: { link, text: "Mira" } }] });
const linked = (link: string) => p("the inn", [{ type: "pageLink", attrs: { link } }]);
const image = (asset: string) => ({ type: "image", attrs: { asset, alt: "" } });
const doc = (...content: unknown[]): BodyJson => ({ type: "doc", content });

function facts(json: BodyJson, body = false): PartFacts {
  const checked = checkPart(json, body);
  assert.ok(checked.ok, JSON.stringify(checked));
  return checked.facts;
}

describe("the conversion", () => {
  test("gives the JSON a build holds", () => {
    const scratch = scratchFrom((f) => prosemirrorJSONToYXmlFragment(editorSchema, RICH_BODY, f));
    const [converted, sent] = [checkPart(convertPart(scratch, true), true), checkPart(RICH_BODY, true)];
    assert.ok(converted.ok && sent.ok);
    assert.deepEqual(converted.json, sent.json);
  });

  test("gives a body with no block the empty paragraph, written into the scratch as the room's own, and leaves a secret with none to its bounds", () => {
    const empty = scratchFrom((f) => {
      f.insert(0, [new Y.XmlElement("paragraph")]);
      f.delete(0, 1);
    });
    const before = Y.encodeStateVector(empty.ydoc);
    assert.deepEqual(convertPart(empty, true), { type: "doc", content: [{ type: "paragraph" }] });
    assert.equal(empty.fragment.length, 1);
    const difference = Y.decodeUpdate(Y.encodeStateAsUpdate(empty.ydoc, before));
    assert.deepEqual(difference.structs.map((s) => s.id.client), [2 ** 30], "the room's client wrote it");
    const secret = scratchFrom(() => {});
    const json = convertPart(secret, false);
    assert.deepEqual(json, { type: "doc" });
    assert.deepEqual(checkPart(json, false), { ok: false, why: "invalid" }, "a secret holds a block at least");
  });

  test("answers null for a scratch y-prosemirror cannot convert, a text at the top level", () => {
    assert.equal(convertPart(scratchFrom((f) => f.insert(0, [new Y.XmlText("loose")])), true), null);
  });
});

describe("a part's own bounds", () => {
  test("refuses a body past 256 KiB and a secret past 64 KiB with their sizes, and what the schema refuses as invalid", () => {
    const big = (bytes: number) => doc(...Array.from({ length: Math.ceil(bytes / 1000) }, () => p("x".repeat(1000))));
    const body = checkPart(big(BODY_MAX_BYTES), true);
    assert.ok(!body.ok && body.why === "too_big" && body.part === "body" && body.max === BODY_MAX_BYTES && body.bytes > BODY_MAX_BYTES);
    const secret = checkPart(big(SECRET_MAX_BYTES), false);
    assert.ok(!secret.ok && secret.why === "too_big" && secret.part === "secret" && secret.max === SECRET_MAX_BYTES);
    assert.ok(checkPart(big(SECRET_MAX_BYTES), true).ok, "the same blocks fit a body");
    assert.deepEqual(checkPart(doc({ type: "bulletList", content: [] }), true), { ok: false, why: "invalid" });
    assert.deepEqual(checkPart(doc({ type: "secret", attrs: { id: randomUUID() }, content: [p("a")] }), true), { ok: false, why: "invalid" });
  });

  test("gives its canonical JSON and the handles of its mentions and page links and its images", () => {
    const [a, b, img] = [randomUUID(), randomUUID(), randomUUID()];
    const checked = checkPart(doc(mention(a), linked(b), image(img)), true);
    assert.ok(checked.ok);
    assert.equal(checked.facts.bytes, byteLength(JSON.stringify(checked.json)));
    assert.deepEqual([...checked.facts.mentions], [a]);
    assert.deepEqual([...checked.facts.pageLinks], [b]);
    assert.equal(checked.facts.images, 1);
  });
});

describe("the whole document's bounds", () => {
  test("count the bytes of the document a DM's next read gives, the secrets spliced in", () => {
    const body = doc(p("first"), p("second ✓"), mention(randomUUID()));
    const secrets = [doc(p("hidden")), doc(p("also"), image(randomUUID())), doc(linked(randomUUID()))];
    const whole = spliceDocument(body, secrets.map((s, i) => ({ id: randomUUID(), at: i, body: s })));
    const bytes = byteLength(JSON.stringify(whole));
    const refused = checkWhole({ ...facts(body, true), bytes: facts(body, true).bytes + DOCUMENT_MAX_BYTES - bytes + 1 }, secrets.map((s) => facts(s)));
    assert.ok(!refused.ok && refused.why === "too_big" && refused.part === "document" && refused.bytes === DOCUMENT_MAX_BYTES + 1, JSON.stringify(refused));
    assert.ok(checkWhole({ ...facts(body, true), bytes: facts(body, true).bytes + DOCUMENT_MAX_BYTES - bytes }, secrets.map((s) => facts(s))).ok, "at 512 KiB exactly");
  });

  test("refuse 101 secrets, 501 handles, 101 images, a handle a mention and a page link both name, and one two secrets hold", () => {
    const one = facts(doc(p("a")));
    const body = facts(doc(p("body")), true);
    assert.ok(checkWhole(body, Array.from({ length: 100 }, () => one)).ok);
    assert.deepEqual(checkWhole(body, Array.from({ length: 101 }, () => one)), { ok: false, why: "invalid" });
    const handles = (n: number) => facts(doc(...Array.from({ length: n }, () => mention(randomUUID()))), true);
    assert.ok(checkWhole(handles(500), []).ok);
    assert.deepEqual(checkWhole(handles(250), [handles(251)]), { ok: false, why: "invalid" }, "counted across the document");
    const images = (n: number) => facts(doc(...Array.from({ length: n }, () => image(randomUUID()))));
    assert.deepEqual(checkWhole(body, [images(50), images(51)]), { ok: false, why: "invalid" });
    const h = randomUUID();
    assert.deepEqual(checkWhole(facts(doc(mention(h)), true), [facts(doc(linked(h)))]), { ok: false, why: "invalid" }, "mixed across parts");
    assert.deepEqual(checkWhole(body, [facts(doc(mention(h))), facts(doc(mention(h)))]), { ok: false, why: "invalid" }, "two secrets");
    assert.ok(checkWhole(facts(doc(mention(h)), true), [facts(doc(mention(h), mention(h)))]).ok, "the body and one secret, and twice in one secret");
  });
});
