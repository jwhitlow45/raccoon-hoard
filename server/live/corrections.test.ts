import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { Queryable } from "../auth/tx.ts";
import { RICH_BODY } from "../fixtures/richBody.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { checkPart, convertPart } from "./bounds.ts";
import { renewedHandle } from "#shared/editor/renewal.ts";
import { ApplyClock, ApplyPastClock } from "./conflicts.ts";
import { correctJson, handleKinds, planCorrections, renewals, ScratchMismatch, writeCorrected, type PageHandles } from "./corrections.ts";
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
    const labels = correctJson(json, { labels: new Map([[MENTION, "Mira Vell"], [kept, "Kept"]]) }, null);
    assert.ok(labels.changed);
    assert.deepEqual((labels.json.content![0] as { content: Array<{ attrs?: { text: string } }> }).content[1]!.attrs!.text, "Mira Vell");
    const all = correctJson(json, { dropMentions: new Set([MENTION]), unlink: new Set([PAGE_LINK]), dropImages: new Set([IMAGE]), renew: new Map([[kept, fresh]]), labels: new Map([[kept, "Kept's row"]]) }, null);
    assert.deepEqual(all.json, { type: "doc", content: [p(text("Ask "), text(" or "), mention(fresh, "Kept's row")), p(text("the inn", [{ type: "bold" }])), p(text("the docks", [linkMark(fresh)]))] });
    assert.deepEqual(all.removed, { handles: [MENTION, PAGE_LINK], images: [IMAGE] });
    assert.deepEqual(correctJson(json, {}, null), { json, changed: false, removed: { handles: [], images: [] }, dropped: new Set() }, "nothing to correct, the same JSON");
  });

  test("take away a mention the plan's labels do not name, so no client's text stands for it, and keep one where the plan gives no labels (EDIT-FABLE-7)", () => {
    const json: BodyJson = { type: "doc", content: [p(mention(MENTION, "Mira typed"), mention(PAGE_LINK, "Typed by the client"))] };
    const out = correctJson(json, { labels: new Map([[MENTION, "Mira Vell"]]) }, null);
    assert.deepEqual(out.json, { type: "doc", content: [p(mention(MENTION, "Mira Vell"))] });
    assert.deepEqual(out.removed.handles, [PAGE_LINK]);
    assert.equal(correctJson(json, { dropImages: new Set([IMAGE]) }, null).changed, false);
  });

  test("give a body, a secret, a quote, a table cell and a table header left with no block the empty paragraph (EDIT-FABLE-6)", () => {
    const img = { type: "image", attrs: { asset: IMAGE, alt: "" } };
    const drop = { dropImages: new Set([IMAGE]) };
    const only = { type: "doc", content: [img] } as BodyJson;
    assert.deepEqual(correctJson(only, drop, null).json, { type: "doc", content: [{ type: "paragraph" }] }, "a body or a secret's top level");
    assert.deepEqual(correctJson({ type: "doc" }, {}, null), { json: { type: "doc", content: [{ type: "paragraph" }] }, changed: true, removed: { handles: [], images: [] }, dropped: new Set() });
    const cell = (type: string) => ({ type, attrs: { colspan: 1, rowspan: 1, colwidth: null }, content: [img] });
    const nested = { type: "doc", content: [{ type: "blockquote", content: [img] }, { type: "table", content: [{ type: "tableRow", content: [cell("tableHeader"), cell("tableCell")] }] }] } as BodyJson;
    const corrected = correctJson(nested, drop, null);
    const filled = (type: string) => ({ ...cell(type), content: [{ type: "paragraph" }] });
    assert.deepEqual(corrected.json, { type: "doc", content: [{ type: "blockquote", content: [{ type: "paragraph" }] }, { type: "table", content: [{ type: "tableRow", content: [filled("tableHeader"), filled("tableCell")] }] }] });
    assert.ok(checkPart(corrected.json, false, null, null).ok, "the bounds take it");
    assert.ok(!checkPart({ type: "doc", content: [{ type: "blockquote", content: [] }] }, false, null, null).ok, "and refuse the quote left empty");
  });

  test("written into the scratch as the room's own, change only what they correct, pass the walk, and convert to the corrected JSON", () => {
    const scratch = scratchOf(RICH_BODY);
    const converted = convertPart(scratch, null);
    assert.ok(converted !== null);
    const fresh = randomUUID();
    const corrected = correctJson(converted.json, { labels: new Map([[MENTION, "Mira Vell"]]), renew: new Map([[PAGE_LINK, fresh]]), dropImages: new Set([IMAGE]) }, null);
    const before = Y.encodeStateVector(scratch.ydoc);
    writeCorrected(scratch, converted.json, corrected, null);
    const difference = Y.decodeUpdate(Y.encodeStateAsUpdate(scratch.ydoc, before));
    assert.ok(difference.structs.length > 0 && difference.structs.every((s) => s.id.client === ROOM_CLIENT), "the room's client wrote every struct");
    assert.ok(difference.structs.length < 8, `${difference.structs.length} structs, not the whole body again`);
    assert.ok(walkPasses(scratch.ydoc, null));
    const again = checkPart(convertPart(scratch, null)?.json, true, null, null);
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
    const converted = convertPart(scratch, null)!;
    assert.equal(checkPart(converted.json, true, null, null).ok, false, "merged, the bounds refuse it");
    const corrected = correctJson(converted.json, {}, null);
    assert.equal(corrected.changed, true);
    writeCorrected(scratch, converted.json, corrected, null);
    assert.ok(walkPasses(scratch.ydoc, null));
    const again = checkPart(convertPart(scratch, null)?.json, true, null, null);
    assert.ok(again.ok, "written, the bounds take it");
    assert.deepEqual(JSON.parse(JSON.stringify(again.json.content)), [
      p(text("the ", [{ type: "link", attrs: { href: "https://example.com/" } }]), text("sunken temple", [linkMark(PAGE_LINK)])),
    ]);
  });

  test("written for an empty body, leave the scratch one paragraph", () => {
    const scratch = scratchOf({ type: "doc", content: [p(text("gone"))] });
    scratch.fragment.delete(0, 1);
    const converted = convertPart(scratch, null)!;
    writeCorrected(scratch, converted.json, correctJson(converted.json, {}, null), null);
    assert.equal(scratch.fragment.length, 1);
    assert.deepEqual(convertPart(scratch, null)?.json, { type: "doc", content: [{ type: "paragraph" }] });
  });
});

describe("the corrections' writer (EDIT-FABLE-30, EDIT-FABLE-32, ruling 86)", () => {
  /** A JSON as it is written out: ProseMirror's gives attributes with no prototype, which a strict comparison counts. */
  const plain = (json: unknown): unknown => JSON.parse(JSON.stringify(json));

  const empty = { type: "paragraph" };
  const quote = (...content: unknown[]) => ({ type: "blockquote", content });

  /** Converts a scratch, corrects it by `plan`, writes it, and answers the nodes compared, with the scratch converted again. */
  function corrected(scratch: Scratch, plan: Parameters<typeof correctJson>[1], clock: Parameters<typeof writeCorrected>[3] = null) {
    const converted = convertPart(scratch, null)!;
    const fixed = correctJson(converted.json, plan, null);
    const compared = writeCorrected(scratch, converted.json, fixed, clock);
    return { compared, json: fixed.json, again: convertPart(scratch, null)!.json };
  }

  test("compare each block once between two corrected mentions, 2,000 empty paragraphs and a quote in a quote of 2,000, where y-prosemirror compared blocks times blocks", () => {
    const [m, n] = [2_000, 2_000];
    const inner = quote(...Array.from({ length: n - 1 }, () => p(text("line"))), p(text("ask "), mention(MENTION, "Mira typed")));
    const scratch = scratchOf({ type: "doc", content: [p(mention(MENTION, "Mira typed")), ...Array.from({ length: m }, () => empty), quote(inner)] });
    const out = corrected(scratch, { labels: new Map([[MENTION, "Mira Vell"]]) });
    // The top level's blocks, the quote's one, the inner quote's and each changed paragraph's inline nodes.
    assert.ok(out.compared <= m + n + 10, `${out.compared} nodes compared`);
    assert.deepEqual(plain(out.again), plain(out.json));
  });

  test("delete each image a plan drops as that very item, so a word another tab typed unseen into the paragraph between stays in \"word1000\"", () => {
    const image = { type: "image", attrs: { asset: IMAGE, alt: "" } };
    const room = new Y.Doc();
    room.clientID = 41;
    prosemirrorJSONToYXmlFragment(editorSchema, { type: "doc", content: Array.from({ length: 2_000 }, (_, i) => p(text(`word${i}`))) }, room.getXmlFragment(BODY_FRAGMENT));
    // The edit adds an image at each end, which the page's budget cannot hold.
    const tab = new Y.Doc();
    tab.clientID = 42;
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
    const fragment = tab.getXmlFragment(BODY_FRAGMENT);
    const element = () => {
      const el = new Y.XmlElement("image");
      el.setAttribute("asset", IMAGE);
      el.setAttribute("alt", "");
      return el;
    };
    tab.transact(() => {
      fragment.insert(0, [element()]);
      fragment.insert(fragment.length, [element()]);
    });
    // Another tab types X at the end of "word1000" before it sees the correction.
    const other = new Y.Doc();
    other.clientID = 43;
    Y.applyUpdate(other, Y.encodeStateAsUpdate(room));
    ((other.getXmlFragment(BODY_FRAGMENT).get(1000) as Y.XmlElement).get(0) as Y.XmlText).insert(8, "X");
    const made = makeScratch(Y.encodeStateAsUpdate(room), Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room)), ROOM_CLIENT);
    assert.ok(made.ok);
    const out = corrected(made.scratch, { dropImages: new Set([IMAGE]) });
    assert.deepEqual(plain(out.again), plain(out.json));
    const roomVector = Y.encodeStateVector(room);
    const difference = Y.encodeStateAsUpdate(made.scratch.ydoc, roomVector);
    assert.equal(Y.decodeUpdate(difference).structs.filter((s) => s.id.client === ROOM_CLIENT).length, 0, "the room wrote no struct, only the two deletions");
    Y.applyUpdate(room, difference);
    Y.applyUpdate(room, Y.encodeStateAsUpdate(other, roomVector));
    const words = room.getXmlFragment(BODY_FRAGMENT).toArray().map((el) => ((el as Y.XmlElement).get(0) as Y.XmlText).toString());
    assert.equal(words[1000], "word1000X");
    assert.equal(words.length, 2_000);
  });

  test("join the texts a removed mention leaves side by side into the longest, writing the shorter one's words anew and no others", () => {
    const scratch = scratchOf({ type: "doc", content: [p(text("ab", [{ type: "bold" }]), mention(MENTION, "Mira"), text("a longer sentence here"), mention(PAGE_LINK, "Inn"), text("c"))] });
    const before = Y.encodeStateVector(scratch.ydoc);
    const out = corrected(scratch, { dropMentions: new Set([MENTION, PAGE_LINK]) });
    assert.deepEqual(out.again, { type: "doc", content: [p(text("ab", [{ type: "bold" }]), text("a longer sentence herec"))] });
    const paragraph = scratch.fragment.get(0) as Y.XmlElement;
    assert.equal(paragraph.length, 1, "one text left in the paragraph");
    const written = Y.decodeUpdate(Y.encodeStateAsUpdate(scratch.ydoc, before)).structs.filter((s) => s instanceof Y.Item && s.content instanceof Y.ContentString);
    assert.deepEqual(written.map((s) => ((s as Y.Item).content as Y.ContentString).str).sort(), ["ab", "c"]);
  });

  test("compare a text block of 10,000 inline nodes once each, its first and last mentions relabeled", () => {
    const inline = Array.from({ length: 5_000 }, (_, i) => [text(`t${i} `), mention(PAGE_LINK, "Inn")]).flat();
    const scratch = scratchOf({ type: "doc", content: [p(mention(MENTION, "Mira typed"), ...inline, mention(MENTION, "Mira typed"))] });
    const out = corrected(scratch, { labels: new Map([[MENTION, "Mira Vell"], [PAGE_LINK, "Inn"]]) });
    assert.ok(out.compared <= 10_010, `${out.compared} nodes compared`);
    assert.deepEqual(plain(out.again), plain(out.json));
  });

  test("look at the clock it runs on for each node, so a spent clock stops a write of one label among many blocks (ruling 77)", () => {
    const json = { type: "doc", content: [...Array.from({ length: 500 }, () => empty), p(mention(MENTION, "Mira typed"))] };
    assert.throws(() => corrected(scratchOf(json), { labels: new Map([[MENTION, "Mira Vell"]]) }, new ApplyClock(0)), ApplyPastClock);
    assert.ok(corrected(scratchOf(json), { labels: new Map([[MENTION, "Mira Vell"]]) }, 5_000).compared > 500);
  });

  test("refuse a scratch whose types do not stand where its JSON says, which the walk lets no edit bring", () => {
    const scratch = scratchOf({ type: "doc", content: [p(mention(MENTION, "Mira typed"))] });
    const converted = convertPart(scratch, null)!;
    scratch.fragment.insert(0, [new Y.XmlElement("paragraph")]);
    assert.throws(() => writeCorrected(scratch, converted.json, correctJson(converted.json, { labels: new Map([[MENTION, "Mira Vell"]]) }, null), null), ScratchMismatch);
  });
});

const noHandles = (order: string[]): PageHandles => ({ order, unchanged: new Map(), unstored: new Map() });

test("an image ID that is not a v4 UUID answers invalid before any query, which would fail at its uuid cast (LIVE-ASTRA-06)", async () => {
  const untouched = { query: () => Promise.reject(new Error("queried")) };
  const image = (asset: string): BodyJson => ({ type: "doc", content: [{ type: "image", attrs: { asset } }] });
  for (const asset of ["not-a-uuid", "22222222-2222-1222-8222-222222222222", "22222222-2222-4222-8222-22222222222A", ""]) {
    const secret = randomUUID();
    assert.equal(await planCorrections(untouched, randomUUID(), randomUUID(), null, [{ doc: "body", json: image("22222222-2222-4222-8222-222222222222") }, { doc: secret, json: image(asset) }], {}, noHandles(["body", secret]), null), "invalid", asset);
  }
  await assert.rejects(planCorrections(untouched, randomUUID(), randomUUID(), null, [{ doc: "body", json: image("22222222-2222-4222-8222-222222222222") }], {}, noHandles(["body"]), null), /queried/, "a UUID goes on to the query");
});

test("an edit whose parts hold one handle as a mention and a page link answers invalid before any query, in either order (EDIT-FABLE-8)", async () => {
  const untouched = { query: () => Promise.reject(new Error("queried")) };
  const secret = randomUUID();
  const asMention: BodyJson = { type: "doc", content: [p(mention(MENTION, "Mira"))] };
  const asLink: BodyJson = { type: "doc", content: [p(text("the inn", [linkMark(MENTION)]))] };
  const both: BodyJson = { type: "doc", content: [p(mention(MENTION, "Mira"), text("the inn", [linkMark(MENTION)]))] };
  for (const parts of [[{ doc: "body", json: asMention }, { doc: secret, json: asLink }], [{ doc: "body", json: asLink }, { doc: secret, json: asMention }], [{ doc: "body", json: both }]]) {
    assert.equal(await planCorrections(untouched, randomUUID(), randomUUID(), null, parts, {}, noHandles(["body", secret]), null), "invalid");
  }
});

test("the plan runs on the edit's clock in its own spans alone, looking at it for each node, never across its reads of the database, and takes it without a default (EDIT-OPUS-30)", async () => {
  const threadMs = () => {
    const used = process.threadCpuUsage();
    return (used.user + used.system) / 1000;
  };
  const burn = (ms: number) => {
    const end = threadMs() + ms;
    while (threadMs() < end);
  };
  // Each read waits on a timer in which another task spends 40 ms, as other rooms run while the database answers.
  const busy = {
    query: () =>
      new Promise((resolve) =>
        setTimeout(() => {
          burn(40);
          resolve({ rows: [] });
        }, 1),
      ),
  } as unknown as Queryable;
  const fresh = randomUUID();
  const json: BodyJson = { type: "doc", content: Array.from({ length: 2_000 }, (_, i) => p(text(`line ${i}`), mention(fresh, "Mira"))) };
  const plan = (clock: ApplyClock) => planCorrections(busy, randomUUID(), randomUUID(), null, [{ doc: "body", json }], { [fresh]: randomUUID() }, noHandles(["body"]), clock);
  const clock = new ApplyClock(30);
  const plans = await plan(clock);
  assert.ok(plans !== "invalid");
  assert.deepEqual([...plans.get("body")!.dropMentions!], [fresh], "a target nobody reads drops the mention");
  assert.ok(!clock.running);
  assert.ok(clock.used > 0 && clock.used < 30, `its own spans alone, read ${clock.used}`);
  await assert.rejects(plan(new ApplyClock(0)), ApplyPastClock);
  assert.deepEqual([planCorrections.length, correctJson.length, writeCorrected.length], [8, 3, 4], "no clock has a default");
});

test("the corrections' JSON runs on the edit's clock and looks at it for each node (ruling 81)", () => {
  const json: BodyJson = { type: "doc", content: Array.from({ length: 2_000 }, () => p(mention(MENTION, "Mira"))) };
  const plan = { labels: new Map([[MENTION, "Mira Vell"]]) };
  assert.throws(() => correctJson(json, plan, new ApplyClock(0)), ApplyPastClock);
  const clock = new ApplyClock(5_000);
  assert.equal(correctJson(json, plan, clock).changed, true);
  assert.ok(!clock.running && clock.used > 0);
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

const RIGHT = Symbol("right");
let counting = false;
let reads = 0;

/**
 * Counts each read of an item's `right` from here on, by an accessor on
 * Yjs's item class that every item made after it uses, those a write makes
 * included: the structs Yjs passes over, counted, never timed, so a walk
 * from a text's start again for each run shows on any machine.
 */
function countPasses(): void {
  if (Object.getOwnPropertyDescriptor(Y.Item.prototype, "right") !== undefined) return;
  Object.defineProperty(Y.Item.prototype, "right", {
    configurable: true,
    get(this: { [RIGHT]?: Y.Item | null }) {
      if (counting) reads++;
      return this[RIGHT] ?? null;
    },
    set(this: { [RIGHT]?: Y.Item | null }, value: Y.Item | null) {
      this[RIGHT] = value;
    },
  });
}

/** The reads of `right` while `run` runs, on items made after `countPasses()`. */
function passes(run: () => void): number {
  reads = 0;
  counting = true;
  try {
    run();
  } finally {
    counting = false;
  }
  return reads;
}

function heldStructs(scratch: Scratch): number {
  return [...scratch.ydoc.store.clients.values()].reduce((n, structs) => n + structs.length, 0);
}

describe("the corrections' writer walks each text once (LIVE-ASTRA-20, EDIT-OPUS-35)", () => {
  /** A paragraph of `runs` page-linked letters, each between plain ones, every link refused, which formats `runs` ranges of one text. */
  function unlinked(runs: number): { reads: number; structs: number } {
    const handle = (i: number) => `6c1f8f3d-2e4b-4d9f-8a32-${String(i).padStart(12, "0")}`;
    countPasses();
    const content = Array.from({ length: runs }, (_, i) => [{ type: "text", text: "a", marks: [{ type: "pageLink", attrs: { link: handle(i % 500) } }] }, { type: "text", text: "b" }]).flat();
    const scratch = scratchOf({ type: "doc", content: [{ type: "paragraph", content }] });
    const before = convertPart(scratch, null)!.json;
    const fixed = correctJson(before, { unlink: new Set(Array.from({ length: 500 }, (_, i) => handle(i))) }, null);
    const structs = heldStructs(scratch);
    const reads = passes(() => writeCorrected(scratch, before, fixed, null));
    assert.ok(!JSON.stringify(convertPart(scratch, null)!.json).includes("pageLink"));
    return { reads, structs };
  }

  /** `texts` one-letter texts around a mention no row labels, which the corrections remove, so every text joins one. */
  function joinedAround(texts: number): { reads: number; structs: number } {
    countPasses();
    const tab = new Y.Doc();
    tab.clientID = 41;
    tab.transact(() => {
      const paragraph = new Y.XmlElement("paragraph");
      tab.getXmlFragment(BODY_FRAGMENT).insert(0, [paragraph]);
      const gone = new Y.XmlElement("pageMention");
      paragraph.insert(0, [gone]);
      gone.setAttribute("link", MENTION);
      gone.setAttribute("text", "x");
      paragraph.insert(1, Array.from({ length: texts / 2 }, () => new Y.XmlText("a")));
      paragraph.insert(0, Array.from({ length: texts / 2 }, () => new Y.XmlText("a")));
    });
    const made = makeScratch(null, Y.encodeStateAsUpdate(tab), ROOM_CLIENT);
    assert.ok(made.ok);
    const scratch = made.scratch;
    const before = convertPart(scratch, null)!.json;
    const fixed = correctJson(before, { labels: new Map() }, null);
    const structs = heldStructs(scratch);
    const reads = passes(() => writeCorrected(scratch, before, fixed, null));
    const paragraph = scratch.fragment.get(0) as Y.XmlElement;
    assert.deepEqual([paragraph.length, (paragraph.get(0) as Y.XmlText).toString()], [1, "a".repeat(texts)]);
    return { reads, structs };
  }

  for (const [name, shape, small] of [
    ["formats every run of a text in one pass", unlinked, 500],
    ["joins every text a removed mention leaves side by side in one pass", joinedAround, 1_000],
  ] as const) {
    test(name, () => {
      const once = shape(small);
      const twice = shape(2 * small);
      // A walk from the text's start for each run reads runs times the structs: twice the runs, four times the reads.
      assert.ok(twice.reads < 2.5 * once.reads, `${once.reads} reads for ${small}, ${twice.reads} for ${2 * small}`);
      assert.ok(twice.reads < 20 * twice.structs, `${twice.reads} reads over ${twice.structs} structs`);
    });
  }
});
