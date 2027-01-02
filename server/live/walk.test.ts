import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { initProseMirrorDoc, prosemirrorJSONToYXmlFragment, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { MENTION_TEXT_MAX, TABLE_MAX_COLUMNS } from "#shared/editor/extensions.ts";
import { LINK_MAX } from "#shared/editor/links.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { RICH_BODY } from "../fixtures/richBody.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { ApplyClock, ApplyPastClock, clocked } from "./conflicts.ts";
import { collect, heldStructs, makeScratch, sameAsRoom, type Scratch } from "./scratch.ts";
import { ATTR_VALUES, checkAnchor, walkPasses } from "./walk.ts";

/**
 * The structure walk of an edit's scratch and its anchors
 * (docs/design/m5-coediting.md, section 5.5 step 3, Appendix L step 4), and
 * the scratch itself (Appendix L step 3).
 */

const ROOM_CLIENT = 2 ** 30 + 7;

/** A room's document of the rich body, built as the server builds one. */
function roomDoc(): Y.Doc {
  const ydoc = new Y.Doc({ gc: true });
  ydoc.clientID = 2 ** 29;
  prosemirrorJSONToYXmlFragment(editorSchema, RICH_BODY, ydoc.getXmlFragment(BODY_FRAGMENT));
  return ydoc;
}

/** A tab's copy of a document, writing as a client of its own, keeping what it deletes, as a client made by hand can. */
function tabOf(room: Y.Doc, client = 41): Y.Doc {
  const tab = new Y.Doc({ gc: false });
  tab.clientID = client;
  Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
  return tab;
}

/** What a tab's change sends: its update against the room's state. */
function editOf(room: Y.Doc, change: (fragment: Y.XmlFragment, tab: Y.Doc) => void): Uint8Array {
  const tab = tabOf(room);
  tab.transact(() => change(tab.getXmlFragment(BODY_FRAGMENT), tab));
  return Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room));
}

function scratchOf(room: Y.Doc, update: Uint8Array): Scratch {
  const made = makeScratch(Y.encodeStateAsUpdate(room), update, ROOM_CLIENT);
  assert.ok(made.ok, "the scratch applies");
  return made.scratch;
}

function passes(change: (fragment: Y.XmlFragment, tab: Y.Doc) => void): boolean {
  const room = roomDoc();
  return walkPasses(scratchOf(room, editOf(room, change)).ydoc, null);
}

const firstParagraph = (fragment: Y.XmlFragment) => fragment.get(1) as Y.XmlElement;
const firstText = (fragment: Y.XmlFragment) => firstParagraph(fragment).get(0) as Y.XmlText;
const HREF = "https://example.com/";

/** A change that adds an element at the top with one attribute, and deletes it again when `deleted`. */
const withAttr = (node: string, key: string, value: unknown, deleted = false) => (f: Y.XmlFragment) => {
  const el = new Y.XmlElement(node);
  f.insert(0, [el]);
  el.setAttribute(key, value as string);
  if (deleted) f.delete(0, 1);
};

/** A change that adds an element at the top holding a text of `words`, and deletes that text again when `deleted`. */
const withText = (node: string, words: string, deleted = false) => (f: Y.XmlFragment) => {
  const el = new Y.XmlElement(node);
  f.insert(0, [el]);
  el.insert(0, [new Y.XmlText(words)]);
  if (deleted) el.delete(0, 1);
};

describe("the structure walk", () => {
  test("passes every struct y-prosemirror writes for every node, attribute and mark, and the editor's changes over them, deleted ones included", () => {
    const room = roomDoc();
    assert.ok(walkPasses(room, null), "the build");
    const tab = tabOf(room);
    const fragment = tab.getXmlFragment(BODY_FRAGMENT);
    const { doc, meta } = initProseMirrorDoc(fragment, editorSchema);
    // Typing, a mark, a heading's level, a cut of a whole block and a new block, as the binding writes each.
    let next = doc;
    const edits = [
      () => next.type.schema.nodeFromJSON({ ...next.toJSON(), content: [...(next.toJSON().content as unknown[]).slice(0, 3), { type: "paragraph", content: [{ type: "text", text: "new", marks: [{ type: "italic" }] }] }] }),
      () => {
        const json = next.toJSON() as { content: Array<{ attrs?: unknown }> };
        json.content[0] = { ...json.content[0], attrs: { level: 3 } };
        return next.type.schema.nodeFromJSON(json);
      },
    ];
    for (const edit of edits) {
      next = edit();
      tab.transact(() => updateYFragment(tab, fragment, next, meta));
    }
    const update = Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room));
    const scratch = scratchOf(room, update);
    assert.ok(walkPasses(scratch.ydoc, null), "the scratch, its deleted blocks kept");
    collect(scratch);
    assert.ok(walkPasses(scratch.ydoc, null), "collected");
  });

  test("refuses y-prosemirror's hashed key for a mark that may overlap itself, which no mark of the schema does", () => {
    for (const type of Object.values(editorSchema.marks)) assert.ok(type.excludes(type), `${type.name} excludes itself, so no writer hashes its key`);
    assert.ok(!passes((f) => firstText(f).insert(0, "x", { "bold--a1B2+/=9": {} })));
    assert.ok(passes((f) => firstText(f).insert(0, "x", { bold: {} })));
  });

  const refused: Array<[string, (fragment: Y.XmlFragment, tab: Y.Doc) => void]> = [
    ["another root", (_f, tab) => tab.getMap("other").set("a", 1)],
    ["an attribute its node does not have", (f) => firstParagraph(f).setAttribute("onclick", "x")],
    ["an object as an attribute's value", (f) => (f.get(0) as Y.XmlElement).setAttribute("level", { a: 1 } as unknown as string)],
    ["an array of arrays as an attribute's value", (f) => (f.get(0) as Y.XmlElement).setAttribute("level", [[1]] as unknown as string)],
    ["a number JSON does not hold", (f) => (f.get(0) as Y.XmlElement).setAttribute("level", Number.POSITIVE_INFINITY as unknown as string)],
    ["bytes as an attribute's value", (f) => (f.get(0) as Y.XmlElement).setAttribute("level", new Uint8Array([1]) as unknown as string)],
    ["a shared type as an attribute's value", (f) => (f.get(0) as Y.XmlElement).setAttribute("level", new Y.Array() as unknown as string)],
    ["a secret", (f) => f.insert(0, [new Y.XmlElement("secret")])],
    ["a document inside the fragment", (f) => f.insert(0, [new Y.XmlElement("doc")])],
    ["a text element", (f) => f.insert(0, [new Y.XmlElement("text")])],
    ["a node the schema does not have", (f) => f.insert(0, [new Y.XmlElement("script")])],
    ["a hook", (f) => f.insert(0, [new Y.XmlHook("x") as unknown as Y.XmlElement])],
    ["an attribute on a text", (f) => firstText(f).setAttribute("a", "b")],
    ["an embed in a text", (f) => firstText(f).insertEmbed(0, { a: 1 })],
    ["a type inside a text", (f) => firstText(f).insertEmbed(0, new Y.XmlText())],
    ["a mark the schema does not have", (f) => firstText(f).insert(0, "x", { underline: {} })],
    ["a mark's attribute it does not have", (f) => firstText(f).insert(0, "x", { link: { href: "https://example.com/", onclick: "y" } })],
    ["a mark's value that is no object", (f) => firstText(f).insert(0, "x", { bold: true })],
    ["a mark's attribute holding an object", (f) => firstText(f).insert(0, "x", { link: { href: { a: 1 } } })],
    ["a bad attribute, deleted again", (f) => {
      const el = new Y.XmlElement("paragraph");
      f.insert(0, [el]);
      el.setAttribute("onclick", "x");
      f.delete(0, 1);
    }],
    ["a secret, deleted again", (f) => {
      f.insert(0, [new Y.XmlElement("secret")]);
      f.delete(0, 1);
    }],
    ["an href past the schema's 2,000 units (EDIT-OPUS-27)", (f) => firstText(f).insert(0, "x", { link: { href: HREF + "a".repeat(LINK_MAX) } })],
    ["an href that is a list (EDIT-OPUS-27)", (f) => firstText(f).insert(0, "x", { link: { href: Array.from({ length: 50 }, () => 0) } })],
    ["a page link's handle longer than a UUID", (f) => firstText(f).insert(0, "x", { pageLink: { link: "a".repeat(37) } })],
    ["a heading's level that is a list, as an attribute's value took one before (EDIT-OPUS-27)", (f) => (f.get(0) as Y.XmlElement).setAttribute("level", [3] as unknown as string)],
    ["a heading's level that is a string", (f) => (f.get(0) as Y.XmlElement).setAttribute("level", "3")],
    ["a list's start that is a boolean", withAttr("orderedList", "start", true)],
    ["a task's check that is a number", withAttr("taskItem", "checked", 1)],
    ["a mention's text past 200 code points' units", withAttr("pageMention", "text", "M".repeat(2 * MENTION_TEXT_MAX + 1))],
    ["a mention's long text, deleted again", withAttr("pageMention", "text", "M".repeat(2 * MENTION_TEXT_MAX + 1), true)],
    ["a cell's widths past a table's columns", withAttr("tableCell", "colwidth", Array.from({ length: TABLE_MAX_COLUMNS + 1 }, () => 100))],
    ["a cell's width that is a string", withAttr("tableCell", "colwidth", ["100"])],
    ["a cell's widths holding a list", withAttr("tableCell", "colwidth", [[100]])],
    ["a cell's span that is a string", withAttr("tableCell", "colspan", "2")],
    ["an empty text at the top level", (f) => f.insert(0, [new Y.XmlText()])],
    ["a text with words in a quote", withText("blockquote", "x")],
    ["an empty text in a quote, deleted again", withText("blockquote", "", true)],
    ...["blockquote", "bulletList", "listItem", "taskItem", "table", "tableRow", "tableCell", "image", "horizontalRule", "pageMention", "hardBreak"].map((node): [string, (fragment: Y.XmlFragment) => void] => [`an empty text under a ${node} node, which holds no inline content`, withText(node, "")]),
  ];
  for (const [name, change] of refused) test(`refuses ${name}`, () => assert.equal(passes(change), false));

  test("passes an empty text in a line, beside another or alone, which converts to nothing and moves no block", () => {
    for (const node of ["paragraph", "heading"]) assert.ok(passes(withText(node, "")), node);
    assert.ok(passes((f) => firstParagraph(f).insert(0, [new Y.XmlText()])));
  });

  test("holds each attribute and mark to the kind and the length the schema holds there, and passes values at those lengths (EDIT-OPUS-27)", () => {
    const keys = new Set<string>();
    for (const [name, type] of Object.entries(editorSchema.nodes)) if (name !== "doc" && name !== "text" && name !== "secret") for (const key of Object.keys(type.spec.attrs ?? {})) keys.add(key);
    for (const type of Object.values(editorSchema.marks)) for (const key of Object.keys(type.spec.attrs ?? {})) keys.add(key);
    assert.deepEqual([...keys].sort(), [...ATTR_VALUES.keys()].sort(), "one bound for each attribute of the schema, and none for another");
    const passing: Array<[string, (fragment: Y.XmlFragment, tab: Y.Doc) => void]> = [
      ["an href of 2,000 units", (f) => firstText(f).insert(0, "x", { link: { href: HREF + "a".repeat(LINK_MAX - HREF.length) } })],
      ["a mention's text of 200 code points of two units each", withAttr("pageMention", "text", "😀".repeat(MENTION_TEXT_MAX))],
      ["a cell's 20 widths", withAttr("tableCell", "colwidth", Array.from({ length: TABLE_MAX_COLUMNS }, () => 100))],
      ["a cell's widths of null", withAttr("tableCell", "colwidth", null)],
      ["an image's empty description", withAttr("image", "alt", "")],
    ];
    for (const [name, change] of passing) assert.ok(passes(change), name);
  });

  test("looks at the clock it runs on for each struct, so a spent clock stops it with nothing Yjs writes (ruling 77)", () => {
    const room = roomDoc();
    assert.ok(walkPasses(room, 5_000), "a clock with time left");
    assert.throws(() => walkPasses(room, new ApplyClock(0)), ApplyPastClock);
  });

  test("refuses a map entry on the fragment, sent under its root name", () => {
    const room = roomDoc();
    const other = new Y.Doc();
    other.clientID = 43;
    other.getMap(BODY_FRAGMENT).set("a", 1);
    assert.equal(walkPasses(scratchOf(room, Y.encodeStateAsUpdate(other)).ydoc, null), false);
  });

  test("refuses a root no struct holds, made by a resent struct that names another root by name", () => {
    const room = roomDoc();
    const varuint = (n: number) => {
      const out: number[] = [];
      for (; n >= 0x80; n = Math.floor(n / 0x80)) out.push((n % 0x80) | 0x80);
      return [...out, n];
    };
    const name = [...Buffer.from("other")];
    // The room's own first struct again, a text type (ref 7, type 6) under the root "other": Yjs makes the root as it reads it and skips the struct it already holds.
    const resent = Uint8Array.from([1, 1, ...varuint(2 ** 29), 0, 7, 1, name.length, ...name, 6, 0]);
    const scratch = scratchOf(room, resent);
    assert.ok(scratch.ydoc.share.has("other") && sameAsRoom(room, scratch));
    assert.equal(walkPasses(scratch.ydoc, null), false);
  });

  test("refuses a live attribute item holding two values, which no editor writes and Yjs reads as its last", () => {
    const room = roomDoc();
    const level = (room.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement)._map.get("level")!.lastId;
    const varuint = (n: number) => {
      const out: number[] = [];
      for (; n >= 0x80; n = Math.floor(n / 0x80)) out.push((n % 0x80) | 0x80);
      return [...out, n];
    };
    // One client, one struct as client 41 at clock 0: a value list (ref 8) whose origin (0x80) is the level's value, so it takes the key after it.
    const item = (values: number[]) => Uint8Array.from([1, 1, 41, 0, 0x88, ...varuint(level.client), ...varuint(level.clock), values.length, ...values.flatMap((v) => [125, v]), 0]);
    assert.ok(walkPasses(scratchOf(room, item([3])).ydoc, null), "one value");
    assert.equal(walkPasses(scratchOf(room, item([3, 4])).ydoc, null), false);
  });

  test("refuses an item whose origin or right origin stands in another text than its own, which crosses the two lists (EDIT-OPUS-9)", () => {
    const room = roomDoc();
    const texts: Y.XmlText[] = [];
    const visit = (type: Y.XmlFragment | Y.XmlElement) => {
      for (const child of type.toArray()) {
        if (child instanceof Y.XmlText && child._start !== null && child._start.length > 1) texts.push(child);
        else if (child instanceof Y.XmlElement) visit(child);
      }
    };
    visit(room.getXmlFragment(BODY_FRAGMENT));
    const [one, two] = texts as [Y.XmlText, Y.XmlText];
    const at = (text: Y.XmlText, i: number) => Y.createID(text._start!.id.client, text._start!.id.clock + i);
    // One struct as client 41 at clock 0: "hello" between two IDs, its parent taken from the first.
    const hello = (origin: Y.ID, right: Y.ID) => {
      const enc = new Y.UpdateEncoderV1();
      new Y.Item(Y.createID(41, 0), null, origin, null, right, null, null, new Y.ContentString("hello")).write(enc, 0);
      return Uint8Array.from([1, 1, 41, 0, ...enc.toUint8Array(), 0]);
    };
    assert.ok(walkPasses(scratchOf(room, hello(at(one, 0), at(one, 1))).ydoc, null), "inside one text");
    assert.equal(walkPasses(scratchOf(room, hello(at(one, 0), at(two, 1))).ydoc, null), false, "a right origin in another text");
    assert.equal(walkPasses(scratchOf(room, hello(at(two, 0), at(one, 1))).ydoc, null), false, "an origin in another text");
  });

  test("bounds how deep types nest at the body's 20 levels, a deleted chain included", () => {
    const chain = (levels: number, deleted: boolean) => (f: Y.XmlFragment) => {
      const top = new Y.XmlElement("blockquote");
      let at = top;
      for (let i = 1; i < levels; i++) {
        const inner = new Y.XmlElement("blockquote");
        at.insert(0, [inner]);
        at = inner;
      }
      f.insert(0, [top]);
      if (deleted) f.delete(0, 1);
    };
    assert.ok(passes(chain(20, false)), "20 levels");
    assert.equal(passes(chain(21, false)), false, "21");
    assert.equal(passes(chain(21, true)), false, "21, deleted");
  });

  test("refuses a chain of 30,000 levels without recursing, and a deletion of one answers invalid at the apply", () => {
    const room = roomDoc();
    // Each level goes into a type already in the document, so the tab never integrates the chain by recursion.
    const deep = (f: Y.XmlFragment) => {
      let at: Y.XmlFragment | Y.XmlElement = f;
      for (let i = 0; i < 30_000; i++) {
        const inner = new Y.XmlElement("blockquote");
        at.insert(0, [inner]);
        at = inner;
      }
    };
    const built = editOf(room, deep);
    assert.equal(walkPasses(scratchOf(room, built).ydoc, null), false);
    // The chain's first element is client 41's first struct: a delete set of it alone, sent with the chain.
    const deletion = Uint8Array.of(0, 1, 41, 1, 0, 1);
    assert.deepEqual(makeScratch(Y.encodeStateAsUpdate(room), Y.mergeUpdates([built, deletion]), ROOM_CLIENT), { ok: false, why: "invalid" }, "Yjs deletes a type's children by recursion");
  });
});

describe("an anchor", () => {
  test("resolves to the top-level index it was made at, its bytes encoded again", () => {
    const room = roomDoc();
    const fragment = room.getXmlFragment(BODY_FRAGMENT);
    for (const at of [0, 1, 4, fragment.length]) {
      const bytes = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(fragment, at, -1));
      const checked = checkAnchor(room, Uint8Array.from([...bytes, 7, 7]), null);
      assert.deepEqual(checked, { anchor: bytes, at }, `at ${at}, a trailing byte dropped`);
    }
  });

  test("refuses bytes that do not decode, a place inside a block, another root, and a type the body does not hold, and makes no root", () => {
    const room = roomDoc();
    const inner = firstParagraph(room.getXmlFragment(BODY_FRAGMENT));
    const cases = [
      Uint8Array.of(9),
      Uint8Array.of(),
      Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(inner, 0, -1)),
      Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(new Y.Doc().getXmlFragment("other"), 0, -1)),
      Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: { client: 99, clock: 0 }, assoc: -1 })),
    ];
    for (const bytes of cases) assert.equal(checkAnchor(room, bytes, null), null, `${Buffer.from(bytes).toString("hex")}`);
    assert.deepEqual([...room.share.keys()], [BODY_FRAGMENT]);
  });

  test("waits for a block of an edit the room was too busy for, and refuses a place beside an item the body held, which is no block's", () => {
    const room = roomDoc();
    const text = firstText(room.getXmlFragment(BODY_FRAGMENT));
    // The tab splits a block, an edit the room answers busy, and anchors a new secret after the block it made.
    const tab = tabOf(room);
    tab.getXmlFragment(BODY_FRAGMENT).insert(1, [new Y.XmlElement("paragraph")]);
    const split = Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room));
    const anchor = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(tab.getXmlFragment(BODY_FRAGMENT), 2, -1));
    assert.equal(checkAnchor(room, anchor, null), "ahead");
    Y.applyUpdate(room, split);
    assert.deepEqual(checkAnchor(room, anchor, null), { anchor, at: 2 }, "once the room holds the block");
    const client = room.clientID;
    assert.equal(checkAnchor(room, Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ item: { client: 99, clock: 0 }, assoc: -1 })), null), "ahead", "a client the body has not met");
    text.insert(0, "ab");
    const inside = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, 1, -1));
    assert.equal(checkAnchor(room, inside, null), null, "a place inside a block's text");
    assert.equal(checkAnchor(room, Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ item: { client, clock: Y.getState(room.store, client) - 1 }, assoc: -1 })), null), null, "beside a letter the body holds");
  });

  test("refuses a root's name whose bytes stand past its own, in the buffer it is a view of (EDIT-FABLE-14, which lib0 0.2.120 refuses too)", () => {
    const room = roomDoc();
    const buffer = Buffer.from([1, BODY_FRAGMENT.length, ...Buffer.from(BODY_FRAGMENT)]);
    assert.ok(checkAnchor(room, buffer, null) !== null, "the whole name resolves");
    assert.equal(checkAnchor(room, buffer.subarray(0, 2), null), null, "its first two bytes alone do not");
  });

  test("looks at the edit's clock once an anchor resolves, and never answers a spent clock as a bad anchor (ruling 81)", () => {
    const room = roomDoc();
    const anchor = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(room.getXmlFragment(BODY_FRAGMENT), 1, -1));
    // Spent before it looks, so one look throws whatever the grain of the thread's CPU time.
    const spent = () => {
      const clock = new ApplyClock(1);
      clocked(clock, () => {
        while (clock.used < 2);
      });
      return clock;
    };
    assert.throws(() => checkAnchor(room, anchor, spent()), ApplyPastClock);
    assert.throws(() => checkAnchor(room, Uint8Array.from([9, 9, 9]), spent()), ApplyPastClock, "a bad anchor too");
    assert.deepEqual(checkAnchor(room, anchor, new ApplyClock(5_000)), { anchor, at: 1 });
  });
});

describe("the scratch", () => {
  test("answers invalid for an update that does not apply, and stale for structs or deletions waiting on others", () => {
    const room = roomDoc();
    const state = Y.encodeStateAsUpdate(room);
    assert.deepEqual(makeScratch(state, Uint8Array.of(1, 1, 200, 1, 0, 4, 0, 1, 99), ROOM_CLIENT), { ok: false, why: "invalid" });
    const tab = tabOf(room);
    const text = firstText(tab.getXmlFragment(BODY_FRAGMENT));
    text.insert(0, "a");
    const afterFirst = Y.encodeStateVector(tab);
    text.insert(0, "b");
    assert.deepEqual(makeScratch(state, Y.encodeStateAsUpdate(tab, afterFirst), ROOM_CLIENT), { ok: false, why: "stale" }, "a struct after one the room lacks");
    const other = new Y.Doc();
    other.clientID = 77;
    other.getXmlFragment(BODY_FRAGMENT).insert(0, [new Y.XmlElement("paragraph")]);
    other.getXmlFragment(BODY_FRAGMENT).delete(0, 1);
    const deletion = Y.encodeStateAsUpdate(other, Y.encodeStateVector(other));
    assert.deepEqual(makeScratch(state, deletion, ROOM_CLIENT), { ok: false, why: "stale" }, "a deletion of a struct the room lacks");
  });

  test("writes as the room's client when the room's state already holds its corrections, and refuses a tab's struct under that client (LIVE-ASTRA-05)", () => {
    const room = roomDoc();
    const corrector = tabOf(room, ROOM_CLIENT);
    const before = Y.encodeStateVector(corrector);
    firstText(corrector.getXmlFragment(BODY_FRAGMENT)).insert(0, "a correction ");
    Y.applyUpdate(room, Y.encodeStateAsUpdate(corrector, before));
    assert.ok(Y.getState(room.store, ROOM_CLIENT) > 0);
    const held = Y.getState(room.store, ROOM_CLIENT);
    const scratch = scratchOf(room, editOf(room, (f) => firstText(f).insert(0, "typed ")));
    assert.equal(scratch.ydoc.clientID, ROOM_CLIENT);
    firstText(scratch.fragment).insert(0, "another ");
    assert.equal(Y.getState(scratch.ydoc.store, ROOM_CLIENT), held + "another ".length, "the scratch's own write is the room's");
    assert.deepEqual(makeScratch(Y.encodeStateAsUpdate(room), editOf(room, (f, tab) => {
      tab.clientID = ROOM_CLIENT;
      firstText(f).insert(0, "forged ");
    }), ROOM_CLIENT), { ok: false, why: "invalid" });
    assert.ok(makeScratch(Y.encodeStateAsUpdate(room), Y.encodeStateAsUpdate(room), ROOM_CLIENT).ok, "the room's own structs, sent again");
    assert.deepEqual(makeScratch(null, Y.encodeStateAsUpdate(corrector), ROOM_CLIENT), { ok: false, why: "invalid" }, "a new secret's state holding the room's client");
  });

  test("writes 40 corrected edits as one client, the room's (EDIT-OPUS-10)", () => {
    const room = roomDoc();
    const before = new Set(room.store.clients.keys());
    const tabs = Array.from({ length: 40 }, (_, i) => 100 + i);
    for (const client of tabs) {
      // A tab of its own each time, since a tab that applies a state holding its own client's structs takes another.
      const tab = tabOf(room, client);
      const roomState = Y.encodeStateVector(room);
      firstText(tab.getXmlFragment(BODY_FRAGMENT)).insert(0, "t");
      const scratch = scratchOf(room, Y.encodeStateAsUpdate(tab, roomState));
      firstText(scratch.fragment).insert(0, "c");
      Y.applyUpdate(room, Y.encodeStateAsUpdate(scratch.ydoc, Y.encodeStateVector(room)));
    }
    assert.deepEqual(new Set(room.store.clients.keys()), new Set([...before, ...tabs, ROOM_CLIENT]), "no client but the tabs' and the room's");
    assert.equal(Y.getState(room.store, ROOM_CLIENT), 40, "every correction written as the room");
  });

  test("reads the same as the room for an empty update and one the room already holds, and not for a new deletion", () => {
    const room = roomDoc();
    assert.ok(sameAsRoom(room, scratchOf(room, Y.encodeStateAsUpdate(new Y.Doc()))));
    assert.ok(sameAsRoom(room, scratchOf(room, Y.encodeStateAsUpdate(room))));
    const typed = editOf(room, (f) => firstText(f).insert(0, "a"));
    Y.applyUpdate(room, typed);
    assert.ok(sameAsRoom(room, scratchOf(room, typed)), "a resend");
    assert.equal(sameAsRoom(room, scratchOf(room, editOf(room, (f) => firstText(f).delete(0, 1)))), false);
  });

  test("collected, its difference from the room carries no deleted text, and holds at most 3 structs for each incoming one and 2 for each range more than the room", () => {
    const room = roomDoc();
    const update = editOf(room, (f) => {
      firstText(f).insert(3, "SECRET WORDS");
      firstText(f).delete(3, 12);
      f.delete(2, 1);
    });
    const scratch = scratchOf(room, update);
    const decoded = Y.decodeUpdate(update);
    const ranges = [...decoded.ds.clients.values()].reduce((n, r) => n + r.length, 0);
    assert.ok(heldStructs(scratch.ydoc) <= heldStructs(room) + 3 * decoded.structs.length + 2 * ranges);
    collect(scratch);
    const difference = Y.encodeStateAsUpdate(scratch.ydoc, Y.encodeStateVector(room));
    assert.ok(!Buffer.from(difference).includes("SECRET WORDS"));
    Y.applyUpdate(room, difference);
    assert.ok(sameAsRoom(room, scratch));
  });
});
