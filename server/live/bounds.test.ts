import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { Fragment } from "@tiptap/pm/model";
import { initProseMirrorDoc, prosemirrorJSONToYXmlFragment, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { BODY_MAX_BYTES, byteLength, checkDocument, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, type BodyJson } from "#shared/editor/check.ts";
import { LINK_MAX } from "#shared/editor/links.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import { RICH_BODY } from "../fixtures/richBody.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { checkPart, checkWhole, convertPart, measureWhole, type PartFacts, editCount, WEIGH_HANDLES_MAX, WEIGH_IMAGES_MAX, WEIGH_NODES_MAX, weighPart } from "./bounds.ts";
import { ApplyClock, ApplyPastClock } from "./conflicts.ts";
import { correctJson } from "./corrections.ts";
import { makeScratch, type Scratch } from "./scratch.ts";
import { walkPasses } from "./walk.ts";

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

function facts(json: BodyJson, body = false, before: { bytes: number; reach: number } | null = null): PartFacts {
  const checked = checkPart(json, body, before, null);
  assert.ok(checked.ok, JSON.stringify(checked));
  return checked.facts;
}

describe("the conversion", () => {
  test("gives the JSON a build holds", () => {
    const scratch = scratchFrom((f) => prosemirrorJSONToYXmlFragment(editorSchema, RICH_BODY, f));
    const [converted, sent] = [checkPart(convertPart(scratch, null)?.json, true, null, null), checkPart(RICH_BODY, true, null, null)];
    assert.ok(converted.ok && sent.ok);
    assert.deepEqual(converted.json, sent.json);
  });

  test("gives a part with no block no content, which a secret's bounds refuse", () => {
    const json = convertPart(scratchFrom(() => {}), null)?.json;
    assert.deepEqual(json, { type: "doc" });
    assert.deepEqual(checkPart(json, false, null, null), { ok: false, why: "invalid" }, "a secret holds a block at least");
  });

  test("answers null for a scratch y-prosemirror cannot convert, a text at the top level", () => {
    assert.equal(convertPart(scratchFrom((f) => f.insert(0, [new Y.XmlText("loose")])), null), null);
  });

  test("runs on the clock it is given and gives a spent clock's error on, never null, which would answer invalid (EDIT-FABLE-43)", () => {
    // A node the schema refuses, which y-prosemirror deletes in the scratch, a deletion the clock looks at.
    const refused = () => scratchFrom((f) => f.insert(0, [new Y.XmlElement("paragraph"), new Y.XmlElement("bulletList")]));
    assert.deepEqual(convertPart(refused(), 5_000)?.json, { type: "doc", content: [{ type: "paragraph" }] }, "a clock with time left");
    assert.throws(() => convertPart(refused(), new ApplyClock(0)), ApplyPastClock);
  });

  test("deletes thousands of nodes the schema refuses, each from a client of its own, in one transaction (EDIT-OPUS-22)", () => {
    const room = new Y.Doc();
    room.clientID = 7;
    prosemirrorJSONToYXmlFragment(editorSchema, doc(p("Harbor"), p("lights")), room.getXmlFragment(BODY_FRAGMENT));
    const tab = new Y.Doc();
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
    const fragment = tab.getXmlFragment(BODY_FRAGMENT);
    // Each an empty list, which the schema refuses, hung on the one before it, all in one transaction of the tab's,
    // since a transaction each would cost the tab the square of the clients as well.
    tab.transact(() => {
      for (let i = 0; i < 5_000; i++) {
        tab.clientID = 1_000 + i;
        fragment.insert(fragment.length, [new Y.XmlElement("bulletList")]);
      }
    });
    const made = makeScratch(Y.encodeStateAsUpdate(room), Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room)), 2 ** 30);
    assert.ok(made.ok);
    let transactions = 0;
    made.scratch.ydoc.on("afterTransaction", () => transactions++);
    const converted = convertPart(made.scratch, null);
    assert.equal(transactions, 1);
    assert.deepEqual(converted?.json, convertPart(scratchFrom((f) => prosemirrorJSONToYXmlFragment(editorSchema, doc(p("Harbor"), p("lights")), f)), null)?.json);
    assert.equal(made.scratch.fragment.length, 2, "the lists deleted in the scratch");
  });
});

describe("a part's own bounds", () => {
  test("refuses a body past 256 KiB and a secret past 64 KiB with their sizes, and what the schema refuses as invalid", () => {
    const big = (bytes: number) => doc(...Array.from({ length: Math.ceil(bytes / 1000) }, () => p("x".repeat(1000))));
    const body = checkPart(big(BODY_MAX_BYTES), true, null, null);
    assert.ok(!body.ok && body.why === "too_big" && body.part === "body" && body.max === BODY_MAX_BYTES && body.bytes > BODY_MAX_BYTES);
    const secret = checkPart(big(SECRET_MAX_BYTES), false, null, null);
    assert.ok(!secret.ok && secret.why === "too_big" && secret.part === "secret" && secret.max === SECRET_MAX_BYTES);
    assert.ok(checkPart(big(SECRET_MAX_BYTES), true, null, null).ok, "the same blocks fit a body");
    assert.deepEqual(checkPart(doc({ type: "bulletList", content: [] }), true, null, null), { ok: false, why: "invalid" });
    assert.deepEqual(checkPart(doc({ type: "secret", attrs: { id: randomUUID() }, content: [p("a")] }), true, null, null), { ok: false, why: "invalid" });
  });

  test("gives its canonical JSON and the handles of its mentions and page links and its images", () => {
    const [a, b, img] = [randomUUID(), randomUUID(), randomUUID()];
    const checked = checkPart(doc(mention(a), linked(b), image(img)), true, null, null);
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
    const refused = checkWhole({ ...facts(body, true), bytes: facts(body, true).bytes + DOCUMENT_MAX_BYTES - bytes + 1 }, secrets.map((s) => facts(s)), null, null);
    assert.ok(!refused.ok && refused.why === "too_big" && refused.part === "document" && refused.bytes === DOCUMENT_MAX_BYTES + 1, JSON.stringify(refused));
    assert.ok(checkWhole({ ...facts(body, true), bytes: facts(body, true).bytes + DOCUMENT_MAX_BYTES - bytes }, secrets.map((s) => facts(s)), null, null).ok, "at 512 KiB exactly");
  });

  test("refuse 101 secrets, 501 handles, 101 images, a handle a mention and a page link both name, and one two secrets hold", () => {
    const one = facts(doc(p("a")));
    const body = facts(doc(p("body")), true);
    assert.ok(checkWhole(body, Array.from({ length: 100 }, () => one), null, null).ok);
    assert.deepEqual(checkWhole(body, Array.from({ length: 101 }, () => one), null, null), { ok: false, why: "too_many_secrets" }, "as a save answers (EDIT-FABLE-13)");
    assert.deepEqual(checkWhole(body, Array.from({ length: 100 }, () => one), null, null), { ok: true });
    const handles = (n: number) => facts(doc(...Array.from({ length: n }, () => mention(randomUUID()))), true);
    assert.ok(checkWhole(handles(500), [], null, null).ok);
    assert.deepEqual(checkWhole(handles(250), [handles(251)], null, null), { ok: false, why: "invalid" }, "counted across the document");
    const images = (n: number) => facts(doc(...Array.from({ length: n }, () => image(randomUUID()))));
    assert.deepEqual(checkWhole(body, [images(50), images(51)], null, null), { ok: false, why: "invalid" });
    const h = randomUUID();
    assert.deepEqual(checkWhole(facts(doc(mention(h)), true), [facts(doc(linked(h)))], null, null), { ok: false, why: "invalid" }, "mixed across parts");
    assert.deepEqual(checkWhole(body, [facts(doc(mention(h))), facts(doc(mention(h)))], null, null), { ok: false, why: "invalid" }, "two secrets");
    assert.ok(checkWhole(facts(doc(mention(h)), true), [facts(doc(mention(h), mention(h)))], null, null).ok, "the body and one secret, and twice in one secret");
  });
});

describe("a part past its bound (D-261225-28, M4C-ALIAS-CYCLE)", () => {
  const filler = (bytes: number) => Array.from({ length: Math.ceil(bytes / 1000) }, () => p("x".repeat(990)));
  const named = (text: string) => ({ type: "paragraph", content: [{ type: "pageMention", attrs: { link: randomUUID(), text } }] });
  /** A part's facts whatever its size, as the room measured it before the edit. */
  const measured = (json: BodyJson) => facts(json, true, { bytes: Number.MAX_SAFE_INTEGER, reach: Number.MAX_SAFE_INTEGER });

  test("is refused with no measure before it, and for an edit that raises its JSON, and passes one that cuts it", () => {
    const blocks = filler(BODY_MAX_BYTES + 3000);
    const before = measured(doc(...blocks));
    assert.ok(before.bytes > BODY_MAX_BYTES);
    const refused = checkPart(doc(...blocks), true, null, null);
    assert.ok(!refused.ok && refused.why === "too_big" && refused.part === "body");
    assert.ok(checkPart(doc(...blocks.slice(1)), true, before, null).ok, "a cut");
    assert.ok(checkPart(doc(...blocks), true, before, null).ok, "nothing raised");
    const grown = checkPart(doc(...blocks, p("y")), true, before, null);
    assert.ok(!grown.ok && grown.why === "too_big");
  });

  test("is refused for an edit that adds a mention there, though its JSON shrinks, and passes an alias's shorter labels", () => {
    const blocks = filler(BODY_MAX_BYTES + 3000);
    const before = measured(doc(...blocks));
    // A paragraph swapped for one 110 characters shorter that ends in a mention: a few bytes fewer, and 316 more of reach.
    const swapped = doc(...blocks.slice(1), { type: "paragraph", content: [{ type: "text", text: "x".repeat(880) }, { type: "pageMention", attrs: { link: randomUUID(), text: "Mira" } }] });
    assert.ok(measured(swapped).bytes < before.bytes && measured(swapped).reach > before.reach);
    assert.ok(!checkPart(swapped, true, before, null).ok, "a mention raised its reach");
    // Long labels, then an alias that shortens them: the JSON falls, the reach stays, and a mention added back is refused.
    const long = doc(...blocks, ...Array.from({ length: 5 }, () => named("M".repeat(80))));
    const aliased = JSON.parse(JSON.stringify(long).replaceAll("M".repeat(80), "M")) as BodyJson;
    const atLong = measured(long);
    assert.equal(measured(aliased).reach, atLong.reach);
    assert.ok(checkPart(aliased, true, atLong, null).ok);
    assert.ok(!checkPart(doc(...(aliased.content as unknown[]), named("M")), true, measured(aliased), null).ok, "a sixth mention");
  });

  test("holds the whole document to the same rule", () => {
    const body = facts(doc(p("body")), true);
    const big = measured(doc(...filler(240 * 1024)));
    const secrets = [big, big, big];
    const whole = measureWhole(body, secrets);
    assert.ok(whole.bytes > DOCUMENT_MAX_BYTES);
    assert.ok(!checkWhole(body, secrets, null, null).ok);
    assert.ok(checkWhole(body, secrets, whole, null).ok);
    assert.ok(!checkWhole(body, secrets, { bytes: whole.bytes, reach: whole.reach - 1 }, null).ok);
    assert.ok(!checkWhole(body, secrets, { bytes: whole.bytes - 1, reach: whole.reach }, null).ok);
  });
});

describe("the count before the corrections (EDIT-OPUS-27, ruling 78)", () => {
  /** A plain handle of its own for each number. */
  const handle = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  /** Runs `work` with `JSON.stringify()` throwing, so a step that wrote its JSON out would fail. */
  const unwritten = <T>(work: () => T): T => {
    const stringify = JSON.stringify;
    JSON.stringify = () => {
      throw new Error("written out");
    };
    try {
      return work();
    } finally {
      JSON.stringify = stringify;
    }
  };

  test("stops a part whose JSON would write out past twice its bound, one href over a thousand texts, where it passes the limit and with nothing written", () => {
    // Inside the walk's bound for an href, 1,000 one-letter texts under it, split by bold on and off: 2 MB written out.
    const href = hrefOf(LINK_MAX - 10);
    const scratch = scratchFrom((f) => {
      const paragraph = new Y.XmlElement("paragraph");
      f.insert(0, [paragraph]);
      const text = new Y.XmlText();
      paragraph.insert(0, [text]);
      for (let i = 0; i < 1_000; i++) text.insert(i, "a", { link: { href }, bold: i % 2 === 0 ? {} : null });
    });
    assert.ok(walkPasses(scratch.ydoc, null), "the walk takes each value");
    const json = convertPart(scratch, null)!.json;
    const weighed = unwritten(() => weighPart(json, true, null, editCount(), null));
    assert.ok(weighed !== null && !weighed.ok && weighed.why === "too_big" && weighed.part === "body" && weighed.max === BODY_MAX_BYTES, JSON.stringify(weighed));
    assert.ok(weighed.bytes > 2 * BODY_MAX_BYTES && weighed.bytes <= 2 * BODY_MAX_BYTES + href.length + 2, `stopped at ${weighed.bytes} bytes, within one href of the limit`);
    const checked = unwritten(() => checkPart(json, true, null, null));
    assert.ok(!checked.ok && checked.why === "too_big", "checkBody() measures it without writing it out");
    const written = byteLength(JSON.stringify(json));
    assert.ok(written > 1_900_000, `${written} bytes written out`);
    assert.equal(checked.bytes, written, "and to the byte");
  });

  test("refuses past 40,000 nodes and past 2,000 handles as invalid, as checkPart() answers its own, and passes a part at each", () => {
    const paragraphs = (n: number) => doc(...Array.from({ length: n }, () => ({ type: "paragraph" })));
    // Its bytes past a body's bound but inside twice what the room measured, so only the nodes count.
    const wide = { bytes: BODY_MAX_BYTES * 2, reach: 0 };
    assert.equal(weighPart(paragraphs(WEIGH_NODES_MAX - 1), true, wide, editCount(), null), null, "40,000 with the document");
    assert.deepEqual(weighPart(paragraphs(WEIGH_NODES_MAX), true, wide, editCount(), null), { ok: false, why: "invalid" });
    const linkedText = (n: number, kind: "mention" | "pageLink") =>
      doc(...Array.from({ length: n }, (_, i) => (kind === "mention" ? mention(handle(i)) : linked(handle(i)))));
    for (const kind of ["mention", "pageLink"] as const) {
      assert.equal(weighPart(linkedText(WEIGH_HANDLES_MAX, kind), true, null, editCount(), null), null, `2,000 by ${kind}`);
      assert.deepEqual(weighPart(linkedText(WEIGH_HANDLES_MAX + 1, kind), true, null, editCount(), null), { ok: false, why: "invalid" }, `2,001 by ${kind}`);
    }
    assert.equal(weighPart(doc(...Array.from({ length: 3_000 }, () => mention(handle(1)))), true, null, editCount(), null), null, "one handle many times is one");
  });

  test("counts handles and images once for the whole edit, a handle once in each part it stands in (ruling 126)", () => {
    const linkedFrom = (from: number, n: number) => doc(...Array.from({ length: n }, (_, i) => mention(handle(from + i))));
    const images = (n: number) => doc(...Array.from({ length: n }, (_, i) => image(handle(10_000 + i))));
    const twoParts = (a: BodyJson, b: BodyJson) => {
      const count = editCount();
      return [weighPart(a, true, null, count, null), weighPart(b, false, null, count, null)] as const;
    };
    assert.deepEqual(twoParts(linkedFrom(0, 1_000), linkedFrom(1_000, 1_000)), [null, null], "2,000 over two parts");
    assert.deepEqual(twoParts(linkedFrom(0, 1_000), linkedFrom(1_000, 1_001)), [null, { ok: false, why: "invalid" }], "2,001 over two parts");
    assert.deepEqual(twoParts(linkedFrom(0, 1_000), linkedFrom(0, 1_001)), [null, { ok: false, why: "invalid" }], "one handle in two parts counts twice");
    assert.deepEqual(twoParts(images(100), images(100)), [null, null], "200 images over two parts");
    assert.deepEqual(twoParts(images(100), images(101)), [null, { ok: false, why: "invalid" }], "201 images over two parts");
  });

  test("passes a body and a secret that share 500 handles with a mention the corrections drop besides, 2,000 shared and not 2,001 (EDIT-OPUS-42)", () => {
    const linkedFrom = (from: number, n: number, more: readonly number[] = []) => doc(...[...Array.from({ length: n }, (_, i) => from + i), ...more].map((i) => mention(handle(i))));
    const weighBoth = (body: BodyJson, secret: BodyJson) => {
      const count = editCount();
      return [weighPart(body, true, null, count, null), weighPart(secret, false, null, count, null)] as const;
    };
    // A document its own bounds take: 500 handles, each in the body and in one secret, which the body may share.
    const refused = 10_000;
    const body = linkedFrom(0, 500, [refused]);
    const secret = linkedFrom(0, 500);
    assert.deepEqual(weighBoth(body, secret), [null, null], "1,001 counted");
    const corrected = correctJson(body, { dropMentions: new Set([handle(refused)]) }, null);
    assert.deepEqual(checkWhole(facts(corrected.json, true), [facts(secret)], null, null), { ok: true }, "and the corrections bring it inside the document's bounds");
    assert.deepEqual(weighBoth(linkedFrom(0, 1_000), linkedFrom(0, 1_000)), [null, null], "2,000 shared");
    assert.deepEqual(weighBoth(linkedFrom(0, 1_000, [refused]), linkedFrom(0, 1_000)), [null, { ok: false, why: "invalid" }], "2,001");
  });

  test("passes a merge of two tabs that each add 251 handles to the body and one secret, the second's targets gone when it comes, which the corrections bring to 251 (LIVE-ASTRA-23, ruling 130)", () => {
    const room = { body: new Y.Doc(), secret: new Y.Doc() };
    prosemirrorJSONToYXmlFragment(editorSchema, doc(p("the inn")), room.body.getXmlFragment(BODY_FRAGMENT));
    prosemirrorJSONToYXmlFragment(editorSchema, doc(p("a door")), room.secret.getXmlFragment(BODY_FRAGMENT));
    // A tab's edit: each handle from `from` mentioned at the end of the body and of the secret, as the room stood.
    const tabEdit = (client: number, from: number) => {
      const parts = new Map<"body" | "secret", { update: Uint8Array; json: BodyJson }>();
      for (const part of ["body", "secret"] as const) {
        const tab = new Y.Doc();
        tab.clientID = client;
        Y.applyUpdate(tab, Y.encodeStateAsUpdate(room[part]));
        const fragment = tab.getXmlFragment(BODY_FRAGMENT);
        const { doc: node, meta } = initProseMirrorDoc(fragment, editorSchema);
        const mentions = Array.from({ length: 251 }, (_, i) => editorSchema.nodeFromJSON(mention(handle(from + i))));
        const next = node.copy(node.content.append(Fragment.from(mentions)));
        const before = Y.encodeStateVector(tab);
        updateYFragment(tab, fragment, next, meta);
        parts.set(part, { update: Y.encodeStateAsUpdate(tab, before), json: next.toJSON() as BodyJson });
      }
      const local = spliceDocument(parts.get("body")!.json, [{ id: handle(9_000), at: 1, body: parts.get("secret")!.json }]);
      assert.ok(checkDocument(local).ok, "each tab's own document is within its bounds");
      return parts;
    };
    const a = tabEdit(11, 0);
    const b = tabEdit(12, 1_000);
    for (const part of ["body", "secret"] as const) Y.applyUpdate(room[part], a.get(part)!.update);
    // B's edit comes once its targets are gone, so the corrections drop its mentions.
    const count = editCount();
    const converted = (["body", "secret"] as const).map((part) => {
      const made = makeScratch(Y.encodeStateAsUpdate(room[part]), b.get(part)!.update, 2 ** 30);
      assert.ok(made.ok);
      const json = convertPart(made.scratch, null)?.json;
      assert.ok(json);
      assert.equal(weighPart(json, part === "body", null, count, null), null, `the count passes the ${part}`);
      return json;
    });
    assert.deepEqual(count, { handles: 1_004, images: 0 }, "502 handles in each part");
    assert.equal(checkPart(converted[0], true, null, null).ok, false, "the merge alone is past the body's bounds");
    const gone = { dropMentions: new Set(Array.from({ length: 251 }, (_, i) => handle(1_000 + i))) };
    const [body, secret] = converted.map((json, i) => facts(correctJson(json!, gone, null).json, i === 0));
    assert.equal(body!.mentions.size, 251);
    assert.equal(secret!.mentions.size, 251);
    assert.deepEqual(checkWhole(body!, [secret!], null, null), { ok: true }, "and the corrections bring it inside every bound");
  });

  test("refuses past 200 images as invalid, as it does past 2,000 handles, and passes a part at 200 (EDIT-FABLE-40)", () => {
    const images = (n: number) => doc(...Array.from({ length: n }, (_, i) => image(handle(i))));
    assert.equal(WEIGH_IMAGES_MAX, 200);
    assert.equal(weighPart(images(WEIGH_IMAGES_MAX), true, null, editCount(), null), null, "200 images");
    assert.deepEqual(weighPart(images(WEIGH_IMAGES_MAX + 1), true, null, editCount(), null), { ok: false, why: "invalid" }, "201 images");
    assert.deepEqual(weighPart(images(WEIGH_IMAGES_MAX + 1), false, null, editCount(), null), { ok: false, why: "invalid" }, "201 images in a secret");
  });

  test("lets a part weigh twice its bound, or twice what the room measured for a part already past it, a secret's 64 KiB included", () => {
    // 1,000 bytes a block with its comma, and 26 for the document around them.
    const blocks = (n: number) => doc(...Array.from({ length: n }, () => p("x".repeat(941))));
    const sized = (limit: number) => {
      const [under, over] = [blocks(Math.floor((limit - 100) / 1000)), blocks(Math.ceil(limit / 1000) + 1)];
      assert.ok(byteLength(JSON.stringify(under)) <= limit && byteLength(JSON.stringify(over)) > limit);
      return [under, over] as const;
    };
    const [bodyUnder, bodyOver] = sized(2 * BODY_MAX_BYTES);
    assert.equal(weighPart(bodyUnder, true, null, editCount(), null), null);
    assert.ok(weighPart(bodyOver, true, null, editCount(), null)?.ok === false);
    assert.equal(weighPart(bodyOver, true, { bytes: BODY_MAX_BYTES + 2_000, reach: 0 }, editCount(), null), null, "twice what the room measured");
    const [secretUnder, secretOver] = sized(2 * SECRET_MAX_BYTES);
    const secret = weighPart(secretOver, false, null, editCount(), null);
    assert.ok(secret !== null && !secret.ok && secret.why === "too_big" && secret.part === "secret" && secret.max === SECRET_MAX_BYTES);
    assert.equal(weighPart(secretUnder, false, null, editCount(), null), null);
  });

  test("runs the count, the part's bounds and the whole document's on the clock it is given, each looking at it in its loops (ruling 77)", () => {
    const json = doc(...Array.from({ length: 200 }, (_, i) => p(`line ${i}`)));
    assert.equal(weighPart(json, true, null, editCount(), 5_000), null, "a clock with time left");
    assert.throws(() => weighPart(json, true, null, editCount(), new ApplyClock(0)), ApplyPastClock);
    assert.ok(checkPart(json, true, null, 5_000).ok);
    assert.throws(() => checkPart(json, true, null, new ApplyClock(0)), ApplyPastClock);
    const one = facts(doc(p("a")));
    assert.ok(checkWhole(facts(json, true), Array.from({ length: 100 }, () => one), null, 5_000).ok);
    assert.throws(() => checkWhole(facts(json, true), Array.from({ length: 100 }, () => one), null, new ApplyClock(0)), ApplyPastClock);
  });
});

/** An https address of `length` UTF-16 units. */
function hrefOf(length: number): string {
  const head = "https://example.com/";
  return head + "a".repeat(length - head.length);
}
