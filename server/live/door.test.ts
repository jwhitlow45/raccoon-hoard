import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { initProseMirrorDoc, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { liveDoc } from "#shared/live/liveDoc.ts";
import { grow } from "../fixtures/liveStates.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument, indexIn } from "../pages/secrets.ts";
import { EditDoor, endingOf, gainsImage, type CopyBy, type EditIn, type FinishIn } from "./door.ts";
import { checkPart, convertPart } from "./bounds.ts";
import { compactedAnchors } from "./compact.ts";
import { ApplyClock, ApplyPastClock, clocked, useReadings } from "./conflicts.ts";
import { ScratchMismatch } from "./corrections.ts";
import { Executors } from "./executor.ts";
import { BASE_RANGES_MAX, countUpdate, SCRATCH_RANGES_MAX, SCRATCH_STRUCTS_MAX } from "./preflight.ts";
import { Rooms, type Loaded, type Room, type RoomSecret } from "./rooms.ts";
import { heldStructs } from "./scratch.ts";

/**
 * The edit door's check (docs/design/m5-coediting.md, Appendix L steps 1
 * to 5): what it answers for each document an edit names, the orders the
 * reviews found among them, and that a ticket holds every scratch until it
 * is taken or dropped.
 */

const CAMPAIGN = "c1";
const PAGE = "p1";
const B = "00000000-0000-4000-8000-00000000000b";
const A = "00000000-0000-4000-8000-00000000000a";
const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const doc = (...texts: string[]): BodyJson => ({ type: "doc", content: texts.map(paragraph) }) as BodyJson;

/**
 * A room of body "Ferry" and secret B holding "Vault", or the documents `docs` gives, with `deleted` among the page's
 * deleted secrets, its store refused for room where `refused`, a DM page where no `owner` is given. `stand` gives other secrets beside B or in its place,
 * each ID with its gap, those at one gap in the order given. `told` is what each drop of the room told its holders they
 * lost, and `errors` the door's error lines.
 */
async function opened(deleted: readonly string[] = [], refused = false, docs: { body?: BodyJson; b?: BodyJson; clockMs?: number; owner?: string; stand?: ReadonlyArray<readonly [id: string, at: number]> } = {}) {
  const told: string[][] = [];
  const rooms = new Rooms({
    load: async (_c, _a, page): Promise<Loaded> => {
      const body = buildDocument(docs.body ?? doc("Ferry"), 2 ** 28 + 1);
      const stand = docs.stand ?? [[B, 1]];
      const secretOf = ([id, at]: readonly [string, number], i: number): [string, RoomSecret] => {
        const secret = buildDocument(docs.b ?? doc("Vault"), 2 ** 28 + 2);
        return [id, { ydoc: secret, history: "h-b", storedSv: Y.encodeStateVector(secret), anchor: anchorsIn(body, [{ id, at }]).get(id)!, place: stand.slice(0, i).filter(([, other]) => other === at).length }];
      };
      const room: Room = { campaign: CAMPAIGN, page, loader: "a1", client: 2 ** 28 + 9, owner: docs.owner ?? null, body: { ydoc: body, history: "h-body", storedSv: Y.encodeStateVector(body) }, secrets: new Map(stand.map(secretOf)), handles: new Map(), deleted: new Set(deleted) };
      return { room, changed: new Set(), rev: 1 };
    },
    executors: new Executors(),
    log: { warn: () => undefined, error: () => undefined },
    told: {
      ...{ stored: () => undefined, unstored: () => undefined, lost: () => 0, compacted: () => undefined, loaded: () => undefined },
      changed: async (_room, lost) => void told.push([...lost].sort()),
    },
    ...(refused ? { store: async () => ({ refused: "page_space" as const }) } : {}),
    quietMs: 1,
    firstMs: 1,
  });
  const loaded = await rooms.open(CAMPAIGN, "a1", PAGE);
  assert.ok("room" in loaded);
  const errors: string[] = [];
  const door = new EditDoor({ rooms, log: { error: (_f, msg) => errors.push(msg) }, ...(docs.clockMs === undefined ? {} : { clockMs: docs.clockMs }) });
  return { rooms, room: loaded.room, door, errors, told };
}

/** The room takes a change of the body at once, and waits for its store, refused for room. */
async function bodyRefused(t: Awaited<ReturnType<typeof opened>>): Promise<void> {
  t.rooms.accepted(t.room, { account: "a1", tab: "t1", n: 1, at: "2026-12-31 10:00:00+00", docs: new Map([["body", { urgent: true }]]) });
  const end = Date.now() + 1_000;
  while (t.rooms.refused(CAMPAIGN, PAGE).get("body") !== "page_space") {
    if (Date.now() > end) throw new Error("no refused store");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A tab's copy of a room document, with a client of its own. */
function tabOf(room: Y.Doc, client: number): Y.Doc {
  const tab = liveDoc({ gc: true });
  tab.clientID = client;
  Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
  return tab;
}

/** What `change` writes into a tab's copy of `room`, as the update the tab sends. */
function updateOf(room: Y.Doc, change: (fragment: Y.XmlFragment) => void, client = 77): Uint8Array {
  const tab = tabOf(room, client);
  const sv = Y.encodeStateVector(tab);
  change(tab.getXmlFragment(BODY_FRAGMENT));
  const update = Y.encodeStateAsUpdate(tab, sv);
  tab.destroy();
  return update;
}

const typing = (at: number, words: string) => (fragment: Y.XmlFragment) => ((fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(at, words);

/**
 * What a test says of an edit, as the wire gives it: the tab's number, which the door does not read, a live edit's
 * `seen`, `last` and `own`, or a copy's `rev`, `base` and `own` with `seen` null.
 */
type EditMore = Partial<Omit<EditIn, "by">> & {
  n?: number;
  seen?: number | null;
  last?: number;
  own?: ReadonlyMap<string, Uint8Array>;
  copy?: CopyBy | null;
};

/** A live edit with nothing but what `more` gives, or a copy's where it gives one. */
function edit(more: EditMore = {}): EditIn {
  const { n: _n, seen, last = 0, own = new Map(), copy = null, ...rest } = more;
  const by = copy === null ? { live: { seen: seen ?? 0, last, own } } : { copy };
  return { sub: 1, from: 1, by, typed: false, parts: [], add: [], delete: [], move: [], order: [], reads: new Set([B]), ...rest };
}

/** A new secret's first state holding `words`, with a letter typed and deleted after them where `typo`, as a corrected typo leaves. */
function stateOf(words: string, typo = false): Uint8Array {
  const secret = buildDocument(doc(typo ? `${words}x` : words), 91);
  if (typo) ((secret.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(words.length, 1);
  const state = Y.encodeStateAsUpdate(secret);
  secret.destroy();
  return state;
}

describe("the door's check of an edit's documents (Appendix L step 1)", () => {
  test("applies nothing of an edit whose `add` names a deleted secret, and answers `gone` with its ID, in every order found (EDIT-OPUS-56, EDIT-FABLE-79)", async () => {
    const t = await opened([A]);
    const before = Y.encodeStateAsUpdate(t.room.body.ydoc);
    const body = updateOf(t.room.body.ydoc, typing(0, "Harbor "));
    // The add of A, whose state holds a deletion, beside the body's gain.
    const moved = await t.door.check(CAMPAIGN, PAGE, edit({ order: [A, B], add: [{ id: A, anchor: anchorsIn(t.room.body.ydoc, [{ id: A, at: 0 }]).get(A)!, state: stateOf("Harbor", true) }], parts: [{ doc: "body", history: "h-body", update: body }] }));
    assert.deepEqual(moved, { ok: false, refused: { why: "gone", doc: A } });
    // The adds come right after the mode, before any part's history (EDIT-FABLE-79).
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ order: [A, B], add: [{ id: A, anchor: anchorsIn(t.room.body.ydoc, [{ id: A, at: 0 }]).get(A)!, state: stateOf("Harbor") }], parts: [{ doc: "body", history: "h-old", update: body }] })), { ok: false, refused: { why: "gone", doc: A } });
    // The add of A with a corrected typo beside a letter typed in the body, and the body alone after.
    const q = updateOf(t.room.body.ydoc, typing(5, "q"));
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ order: [A, B], add: [{ id: A, anchor: anchorsIn(t.room.body.ydoc, [{ id: A, at: 0 }]).get(A)!, state: stateOf("Harbxr") }], parts: [{ doc: "body", history: "h-body", update: q }] })), { ok: false, refused: { why: "gone", doc: A } });
    const alone = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: "body", history: "h-body", update: q }] }));
    assert.ok(alone.ok, JSON.stringify(alone));
    assert.deepEqual(alone.changed, [{ doc: "body", json: doc("Ferryq") }], "the letter typed in the body goes on");
    t.door.drop(alone.ticket);
    // A block dragged into a deleted secret leaves the body as it was.
    const dock = updateOf(t.room.body.ydoc, (f) => f.delete(0, 1));
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ order: [A, B], add: [{ id: A, anchor: anchorsIn(t.room.body.ydoc, [{ id: A, at: 0 }]).get(A)!, state: stateOf("Ferry") }], parts: [{ doc: "body", history: "h-body", update: dock }] })), { ok: false, refused: { why: "gone", doc: A } });
    assert.deepEqual(Y.encodeStateAsUpdate(t.room.body.ydoc), before, "nothing applied");
    assert.equal(t.door.held, 0, "no ticket kept for a refusal");
    await t.rooms.stop();
  });

  test("applies nothing of an edit whose `add` names a secret the page holds, `stale` of the waiting kind for one the sender reads and `gone` for one it does not, in every order found (EDIT-FABLE-81)", async () => {
    const t = await opened();
    const body = updateOf(t.room.body.ydoc, typing(0, "Harbor "));
    const add = { id: B, anchor: t.room.secrets.get(B)!.anchor, state: stateOf("Vault words") };
    // Two tabs with different words both bring B back as an add after a restart.
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ order: [B], add: [add], parts: [{ doc: "body", history: "h-body", update: body }] })), { ok: false, refused: { why: "stale", waiting: true } });
    // A secret that landed: an add alone of one the page holds.
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ order: [B], add: [add] })), { ok: false, refused: { why: "stale", waiting: true } });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ order: [B], add: [add], reads: new Set() })), { ok: false, refused: { why: "gone", doc: B } }, "nothing tells a Player the secret exists");
    await t.rooms.stop();
  });

  test("checks each part: of a secret the edit adds `invalid`, of a document never on the page `gone`, of a deleted secret or under another history `stale`", async () => {
    const t = await opened([A]);
    const secret = updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "x"));
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const anchor = anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 0 }]).get(fresh)!;
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ order: [fresh, B], add: [{ id: fresh, anchor, state: stateOf("New") }], parts: [{ doc: fresh, history: "h", update: secret }] })), { ok: false, refused: { why: "invalid" } });
    const never = "00000000-0000-4000-8000-0000000000ee";
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: never, history: "h", update: secret }] })), { ok: false, refused: { why: "gone", doc: never } });
    // A part of the deleted A, stored, from a tab that read it.
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: A, history: "h-a", update: secret }], reads: new Set([A, B]) })), { ok: false, refused: { why: "stale" } });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: B, history: "h-other", update: secret }] })), { ok: false, refused: { why: "stale" } });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ delete: [never] })), { ok: false, refused: { why: "gone", doc: never } });
    for (const named of [{ delete: [A] }, { order: [A, B], move: [{ id: A, anchor }] }]) {
      const gone = await t.door.check(CAMPAIGN, PAGE, edit({ ...named, reads: new Set([A, B]) }));
      assert.ok(gone.ok, JSON.stringify(gone));
      assert.deepEqual(gone.removed, [A], "a delete or move of a deleted secret is left out, its removal sent");
      const finished = await t.door.finish(gone.ticket, NONE);
      assert.equal(finished.ok && finished.nothing, true);
      t.door.drop(gone.ticket);
    }
    await t.rooms.stop();
  });

  test("answers invalid for an edit that names one document twice, in `add`, in `move`, in two of the lists or in two parts, and reads a secret `delete` names twice as deleted once", async () => {
    const t = await opened();
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const anchor = anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!;
    const add = { id: fresh, anchor, state: stateOf("New") };
    const move = { id: B, anchor };
    const typed = bodyPart(updateOf(t.room.body.ydoc, typing(0, "a")));
    for (const [what, twice] of [
      ["two adds of one secret", { add: [add, add] }],
      ["two moves of one secret", { move: [move, move] }],
      ["a secret added and deleted", { add: [add], delete: [fresh] }],
      ["a secret added and moved", { add: [add], move: [{ ...move, id: fresh }] }],
      ["a secret deleted and moved", { delete: [B], move: [move] }],
      ["two parts of one document", { parts: [typed, bodyPart(updateOf(t.room.body.ydoc, typing(0, "b"), 78))] }],
    ] as const) {
      assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit(twice)), { ok: false, refused: { why: "invalid" } }, what);
    }
    assert.equal(t.door.held, 0);
    const once = await through(t, edit({ delete: [B, B] }));
    assert.ok(once.finished.ok, JSON.stringify(once.finished));
    assert.deepEqual(once.finished.action, { takes: [], deletes: [B] }, "deleted once");
    t.door.drop(once.ticket);
    await t.rooms.stop();
  });

  test("answers a part, a delete or a move of a secret its sender does not read, held or deleted, as of one the page never held, so no answer tells a writer that another's secret exists", async () => {
    const t = await opened([A]);
    const never = "00000000-0000-4000-8000-0000000000ee";
    const secret = updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "x"));
    const anchor = t.room.secrets.get(B)!.anchor;
    const answers = (id: string) =>
      Promise.all([
        t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: id, history: "h", update: secret }], reads: new Set() })),
        t.door.check(CAMPAIGN, PAGE, edit({ delete: [id], reads: new Set() })),
        t.door.check(CAMPAIGN, PAGE, edit({ order: [id], move: [{ id, anchor }], reads: new Set() })),
      ]);
    const unknown = await answers(never);
    assert.deepEqual(unknown, [never, never, never].map((doc) => ({ ok: false, refused: { why: "gone", doc } })));
    for (const id of [B, A]) assert.deepEqual(await answers(id), [id, id, id].map((doc) => ({ ok: false, refused: { why: "gone", doc } })), id === B ? "a secret the page holds" : "a deleted one");
    assert.equal(t.door.held, 0, "and nothing of it applied");
    await t.rooms.stop();
  });

  test("answers invalid for a copy's edit without `base` or `own` for one of its parts, before any scratch, where its finish threw", async () => {
    const t = await opened();
    const body = t.room.body.ydoc;
    const snap = Y.encodeSnapshot(Y.snapshot(body));
    const part = { doc: "body", history: "h-body", update: updateOf(body, typing(0, "Harbor ")) };
    const secret = { doc: B, history: "h-b", update: updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "x")) };
    const copy = (base: [string, Uint8Array][], own: [string, Uint8Array][]) => edit({ seen: null, copy: { rev: 1, base: new Map(base), own: new Map(own) }, parts: [part, secret] });
    for (const [name, sent] of [
      ["no own for the secret", copy([["body", snap], [B, snap]], [["body", snap]])],
      ["no base for the secret", copy([["body", snap]], [["body", snap], [B, snap]])],
      ["both crossed to a document it has no part of", copy([["body", snap], [A, snap]], [["body", snap], [A, snap]])],
    ] as const) {
      assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, sent), { ok: false, refused: { why: "invalid" } }, name);
    }
    assert.equal(t.door.held, 0);
    const whole = await t.door.check(CAMPAIGN, PAGE, copy([["body", snap], [B, snap]], [["body", snap], [B, snap]]));
    assert.ok(whole.ok, "with both for each part it goes on");
    t.door.drop(whole.ticket);
    await t.rooms.stop();
  });

  test("answers invalid for an empty text planted in a quote, a list item, a cell or a leaf, so the next person's edit there meets each line where the page shows it", async () => {
    const H = "00000000-0000-4000-8000-0000000000c1";
    const asset = "00000000-0000-4000-8000-0000000000d1";
    const quote = (...content: J[]): J => ({ type: "blockquote", content });
    const cell = (...content: J[]): J => ({ type: "tableCell", content });
    const t = await opened([], false, { body: page(quote(p(words("Quoted")), p(words("See "), mention(H, "Old"))), ul(li(p(words("one")))), { type: "table", content: [{ type: "tableRow", content: [cell(p(words("cell")))] }] }, { type: "image", attrs: { asset } }, p(words("Tail"))) });
    const body = t.room.body.ydoc;
    const plant = (path: number[]) => (f: Y.XmlFragment) => {
      let at: Y.XmlFragment | Y.XmlElement = f;
      for (const i of path) at = at.get(i) as Y.XmlElement;
      at.insert(0, [new Y.XmlText()]);
    };
    for (const [what, path] of [
      ["the page", []],
      ["a quote", [0]],
      ["a list", [1]],
      ["a list item", [1, 0]],
      ["a cell", [2, 0, 0]],
      ["an image", [3]],
    ] as const) {
      assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(updateOf(body, plant([...path])))] })), { ok: false, refused: { why: "invalid" } }, what);
    }
    // What the planted text broke: the label of a mention in that quote corrected beside a letter of the next person,
    // and a copy's edit that took the quote while another typed into its last line.
    const base = Y.encodeSnapshot(Y.snapshot(body));
    const removal = updateOf(body, (f) => f.delete(0, 1), 82);
    const letter = await taken(t, edit({ sub: 2, from: 2, parts: [bodyPart(updateOf(body, typeAt([0, 1], 2, "X"), 81))] }), [[2, 1]], { plans: new Map([["body", { labels: new Map([[H, "New"]]) }]]), readers: new Map() });
    assert.ok(letter.taken.ok, JSON.stringify(letter.taken));
    const { ticket, finished } = await through(t, copyRemoving(base, removal));
    assert.ok(finished.ok, JSON.stringify(finished));
    assert.deepEqual(structuredClone(finished.blocks.get("body")), [p(words("SeXe "), mention(H, "New"))]);
    t.door.drop(ticket);
    await t.rooms.stop();
  });

  test("answers invalid for a copy's delete of a secret the page holds with no part of it, which the guard reads what the copy never saw from, and gone first for one its sender does not read", async () => {
    const t = await opened([A]);
    const secret = t.room.secrets.get(B)!.ydoc;
    const base = Y.encodeSnapshot(Y.snapshot(secret));
    const none = Y.encodeSnapshot(Y.emptySnapshot);
    const copy = (more: EditMore) => edit({ copy: { rev: 1, base: new Map([[B, base]]), own: new Map([[B, none]]) }, ...more });
    const part = { doc: B, history: "h-b", update: Uint8Array.of(0, 0) };
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, copy({ delete: [B] })), { ok: false, refused: { why: "invalid" } });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, copy({ delete: [B], reads: new Set() })), { ok: false, refused: { why: "gone", doc: B } });
    const gone = await through(t, copy({ delete: [A], reads: new Set([A, B]) }));
    assert.ok(gone.finished.ok, "a secret deleted already needs none");
    t.door.drop(gone.ticket);
    // With the part, another person's letter the copy never saw refuses the delete.
    const seen = await through(t, copy({ delete: [B], parts: [part] }));
    assert.ok(seen.finished.ok, JSON.stringify(seen.finished));
    t.door.drop(seen.ticket);
    Y.applyUpdate(secret, updateOf(secret, typing(0, "new "), 70));
    const unseen = await t.door.check(CAMPAIGN, PAGE, copy({ delete: [B], parts: [part] }));
    assert.ok(unseen.ok);
    assert.deepEqual(await t.door.finish(unseen.ticket, NONE), { ok: false, refused: { why: "stale" } });
    await t.rooms.stop();
  });

  test("answers invalid for an add on a page with an owner, which holds no secret, and takes that owner's typing", async () => {
    const t = await opened([], false, { owner: "a1", stand: [] });
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const typed = bodyPart(updateOf(t.room.body.ydoc, typing(0, "a")));
    const add = { id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: stateOf("New") };
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [typed], order: [fresh], add: [add], reads: new Set() })), { ok: false, refused: { why: "invalid" } });
    assert.ok((await taken(t, edit({ parts: [typed], reads: new Set() }), [[1, 1]])).taken.ok);
    await t.rooms.stop();
  });

  test("reads no anchor of a move of a secret deleted already, so the letter typed beside it goes on and the removal is sent", async () => {
    const t = await opened([A]);
    const ahead = Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ item: { client: 99, clock: 5 }, assoc: -1 }));
    for (const anchor of [ahead, Uint8Array.of(9, 9, 9)]) {
      const sent = edit({ order: [A, B], parts: [bodyPart(updateOf(t.room.body.ydoc, typing(0, "a")))], move: [{ id: A, anchor }], reads: new Set([A, B]) });
      const checked = await t.door.check(CAMPAIGN, PAGE, sent);
      assert.ok(checked.ok, JSON.stringify(checked));
      assert.deepEqual([checked.removed, checked.changed], [[A], [{ doc: "body", json: doc("aFerry") }]]);
      t.door.drop(checked.ticket);
      assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, { ...sent, reads: new Set([B]) }), { ok: false, refused: { why: "gone", doc: A } }, "for a sender who does not read it");
    }
    await t.rooms.stop();
  });

  test("answers the room gone, and keeps no ticket", async () => {
    const t = await opened();
    t.rooms.unload(CAMPAIGN, PAGE, "left");
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit()), { ok: false, gone: true });
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
  });
});

describe("the door's scratches, walk, anchors and count (Appendix L steps 2 to 5)", () => {
  test("answers `invalid` for bytes no tab sends, `stale` of the waiting kind for an update waiting on another, and `invalid` for a structure the walk refuses", async () => {
    const t = await opened();
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: "body", history: "h-body", update: Uint8Array.of(1, 2, 3) }] })), { ok: false, refused: { why: "invalid" } });
    // A copy's snapshot the preflight reads alone.
    const body = updateOf(t.room.body.ydoc, typing(0, "a"));
    const copy = { rev: 1, base: new Map([["body", Uint8Array.of(0, 0)]]), own: new Map([["body", Uint8Array.of(5, 5)]]) };
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ seen: null, copy, parts: [{ doc: "body", history: "h-body", update: body }] })), { ok: false, refused: { why: "invalid" } });
    // An update whose structs follow another the room never got.
    const tab = tabOf(t.room.body.ydoc, 55);
    typing(0, "a")(tab.getXmlFragment(BODY_FRAGMENT));
    const sv = Y.encodeStateVector(tab);
    typing(1, "b")(tab.getXmlFragment(BODY_FRAGMENT));
    const later = Y.encodeStateAsUpdate(tab, sv);
    tab.destroy();
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: "body", history: "h-body", update: later }] })), { ok: false, refused: { why: "stale", waiting: true } });
    // A map entry on the fragment itself, which the walk refuses.
    const mapped = updateOf(t.room.body.ydoc, (f) => (f.get(0) as Y.XmlElement).setAttribute("style", "red"));
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: "body", history: "h-body", update: mapped }] })), { ok: false, refused: { why: "invalid" } });
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
  });

  test("answers `invalid` for an anchor that resolves nowhere, `stale` of the waiting kind for one beside a block the body does not hold yet, and the body's refusal for one beside a block its stored state lacks", async () => {
    const t = await opened([], true);
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const add = (anchor: Uint8Array) => edit({ order: [fresh, B], add: [{ id: fresh, anchor, state: stateOf("New") }] });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, add(Uint8Array.of(9, 9, 9))), { ok: false, refused: { why: "invalid" } });
    // A block a tab wrote that the room has not taken yet.
    const tab = tabOf(t.room.body.ydoc, 56);
    const block = new Y.XmlElement("paragraph");
    block.insert(0, [new Y.XmlText("Dock")]);
    tab.getXmlFragment(BODY_FRAGMENT).insert(1, [block]);
    const ahead = anchorsIn(tab, [{ id: fresh, at: 2 }]).get(fresh)!;
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, add(ahead)), { ok: false, refused: { why: "stale", waiting: true } });
    // The room takes the block, its store refused for room, so the stored body lacks it.
    const sv = Y.encodeStateVector(t.room.body.ydoc);
    Y.applyUpdate(t.room.body.ydoc, Y.encodeStateAsUpdate(tab, sv));
    await bodyRefused(t);
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, add(ahead)), { ok: false, refused: { why: "page_space" } });
    tab.destroy();
    await t.rooms.stop();
  });

  test("counts each part's JSON and answers `too_big` past twice its bound", async () => {
    const t = await opened();
    const big = updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "x".repeat(2 * 64 * 1024 + 10)));
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: B, history: "h-b", update: big }] })), { ok: false, refused: { why: "too_big", part: "secret" } });
    await t.rooms.stop();
  });

  test("counts a part against what the room measured for it, so a cut of a secret that long labels left past twice its bound passes (Appendix L step 5)", async () => {
    const H = "00000000-0000-4000-8000-0000000000c1";
    // 600 lines each naming one page under a label of 200 letters, about 160 KB, as labels a rename lengthened leave it.
    const t = await opened([], false, { b: page(...Array.from({ length: 600 }, () => p(mention(H, "L".repeat(200)), words("ab")))) });
    const cut = updateOf(t.room.secrets.get(B)!.ydoc, (f) => f.delete(3, 1));
    const made = await through(t, edit({ parts: [{ doc: B, history: "h-b", update: cut }] }));
    assert.ok(made.finished.ok, JSON.stringify(made.finished));
    t.door.drop(made.ticket);
    await t.rooms.stop();
  });

  test("reads a room document again once its count is another, as a compaction's new count at the same number of changes, never as the old document", async () => {
    const H1 = "00000000-0000-4000-8000-0000000000c1";
    const t = await opened([], false, { body: page(p(words("Ferry to "), mention(H1, "Harbor"))) });
    const secretEdit = () => edit({ parts: [{ doc: B, history: "h-b", update: updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "x")) }] });
    const before = await t.door.check(CAMPAIGN, PAGE, secretEdit());
    assert.ok(before.ok);
    assert.ok(before.unchanged.get("body")?.has(H1));
    t.door.drop(before.ticket);
    // The compaction's swap, by hand, to a body without the mention, under a new history and a count of its own, which
    // starts at 0 changes as the old one stood.
    t.room.body.ydoc = buildDocument(page(p(words("Dock"))), 2 ** 28 + 3);
    t.room.body.history = "h-body-2";
    delete t.room.body.count;
    const after = await t.door.check(CAMPAIGN, PAGE, secretEdit());
    assert.ok(after.ok);
    assert.equal(after.unchanged.get("body")?.has(H1), false, "the body as it now stands");
    t.door.drop(after.ticket);
    await t.rooms.stop();
  });

  test("keeps no ticket where the check throws for a fault of the room's own, as a secret the edit leaves that does not convert", async () => {
    const t = await opened();
    t.room.secrets.get(B)!.ydoc.getXmlFragment(BODY_FRAGMENT).insert(0, [new Y.XmlText("no block")]);
    await assert.rejects(t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(updateOf(t.room.body.ydoc, typing(0, "a")))] })), /did not convert/);
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
  });

  test("answers invalid, logged, for a part's or an added secret's scratch of more structs than the preflight's count allows", async () => {
    const t = await opened();
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const add = { id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: stateOf("New") };
    // No update the preflight counts brings more, so the test plays a reader that is wrong: blocks no count saw come in
    // beside the first words an edit's own apply integrates.
    const integrate = Y.ContentString.prototype.integrate;
    for (const [what, sent, words] of [
      ["a part", edit({ parts: [bodyPart(updateOf(t.room.body.ydoc, typing(0, "xyz")))] }), "xyz"],
      ["an added secret", edit({ order: [B, fresh], add: [add] }), "New"],
    ] as const) {
      Y.ContentString.prototype.integrate = function (this: Y.ContentString, transaction: Y.Transaction, item: Y.Item): void {
        integrate.call(this, transaction, item);
        if (this.str === words) transaction.doc.getXmlFragment(BODY_FRAGMENT).insert(0, Array.from({ length: 40 }, () => new Y.XmlElement("paragraph")));
      };
      try {
        assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, sent), { ok: false, refused: { why: "invalid" } }, what);
      } finally {
        Y.ContentString.prototype.integrate = integrate;
      }
      assert.deepEqual(t.errors.splice(0), ["scratch past the preflight's bound"], what);
    }
    await t.rooms.stop();
  });

  test("keeps the scratches under a ticket, with the JSON of each part the edit changes in page order and the handle kinds of the rest, until it is dropped", async () => {
    const t = await opened();
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const checked = await t.door.check(
      CAMPAIGN,
      PAGE,
      edit({ order: [fresh, B], parts: [{ doc: "body", history: "h-body", update: updateOf(t.room.body.ydoc, typing(5, " boat")) }], add: [{ id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 0 }]).get(fresh)!, state: stateOf("New") }] }),
    );
    assert.ok(checked.ok, JSON.stringify(checked));
    assert.deepEqual(checked, {
      ok: true,
      ticket: checked.ticket,
      changed: [
        { doc: "body", json: doc("Ferry boat") },
        { doc: fresh, json: doc("New") },
      ],
      // The added secret before B, at the index its anchor names.
      order: ["body", fresh, B],
      unchanged: new Map([[B, new Map()]]),
      removed: [],
    });
    assert.equal(t.door.held, 1);
    t.door.drop(checked.ticket);
    assert.equal(t.door.held, 0);
    const same = await through(t, edit({ parts: [{ doc: "body", history: "h-body", update: Uint8Array.of(0, 0) }] }));
    assert.ok(same.finished.ok && same.finished.nothing, "an edit that changes nothing says so");
    t.door.drop(same.ticket);
    await t.rooms.stop();
  });
});

type J = Record<string, unknown>;
const p = (...content: J[]): J => ({ type: "paragraph", content });
const words = (text: string, marks: string[] = []): J => ({ type: "text", text, ...(marks.length > 0 ? { marks: marks.map((type) => ({ type })) } : {}) });
const page = (...content: J[]): BodyJson => ({ type: "doc", content }) as BodyJson;
const li = (...content: J[]): J => ({ type: "listItem", content });
const ul = (...content: J[]): J => ({ type: "bulletList", content });
const mention = (link: string, text: string): J => ({ type: "pageMention", attrs: { link, text } });
const NONE: FinishIn = { plans: new Map(), readers: new Map() };
const REMOTE = Symbol("remote");

/** What the tab's writer, y-prosemirror's `updateYFragment()`, sends to turn its copy of `room` into `next`. */
function written(room: Y.Doc, next: BodyJson, client = 77): Uint8Array {
  const tab = tabOf(room, client);
  const fragment = tab.getXmlFragment(BODY_FRAGMENT);
  const { meta } = initProseMirrorDoc(fragment, editorSchema);
  const sv = Y.encodeStateVector(tab);
  updateYFragment(tab, fragment, editorSchema.nodeFromJSON(next), meta);
  const update = Y.encodeStateAsUpdate(tab, sv);
  tab.destroy();
  return update;
}

/** A copy's edit made from `base`, the room's snapshot then, whose one change `removal` is all its person deleted. */
function copyRemoving(base: Uint8Array, removal: Uint8Array): EditIn {
  const own = Y.encodeSnapshot(Y.createSnapshot(Y.decodeUpdate(removal).ds, new Map()));
  return edit({ seen: null, copy: { rev: 1, base: new Map([["body", base]]), own: new Map([["body", own]]) }, parts: [bodyPart(removal)] });
}

/**
 * The session of launder7: tab B nests an item as `nested`, which reaches the room first, while tab A turns its copy into
 * `mine`, then takes B's relay, after which A's binding draws the item the schema refuses. Answers A's one edit of all
 * of it and the `own` of what A's person deleted.
 */
function drawn(body: Y.Doc, nested: BodyJson, mine: BodyJson): { own: Uint8Array; update: Uint8Array } {
  const relay = written(body, nested, 12);
  const a = tabOf(body, 11);
  Y.applyUpdate(body, relay);
  const kept: Uint8Array[] = [];
  a.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE) kept.push(update);
  });
  const fragment = a.getXmlFragment(BODY_FRAGMENT);
  const { meta } = initProseMirrorDoc(fragment, editorSchema);
  updateYFragment(a, fragment, editorSchema.nodeFromJSON(mine), meta);
  const own = Y.encodeSnapshot(Y.createSnapshot(Y.mergeDeleteSets(kept.map((update) => Y.decodeUpdate(update).ds)), new Map()));
  Y.applyUpdate(a, relay, REMOTE);
  initProseMirrorDoc(fragment, editorSchema);
  const update = Y.mergeUpdates(kept);
  a.destroy();
  return { own, update };
}

/** The letters of `room` an encoded snapshot's delete set names, in the page's order. */
function named(room: Y.Doc, unseen: Uint8Array | undefined): string {
  if (unseen === undefined) return "";
  const ds = Y.decodeSnapshot(unseen).ds;
  let letters = "";
  const walk = (type: { _start: Y.Item | null }): void => {
    for (let item = type._start; item !== null; item = item.right) {
      if (item.content instanceof Y.ContentString) for (let i = 0; i < item.length; i++) if (Y.isDeleted(ds, Y.createID(item.id.client, item.id.clock + i))) letters += item.content.str[i];
      if (item.content instanceof Y.ContentType) walk(item.content.type);
    }
  };
  walk(room.getXmlFragment(BODY_FRAGMENT));
  return letters;
}

/** Letters typed into the text of the block at `path` of the fragment, at `at`. */
const typeAt = (path: number[], at: number, text: string) => (fragment: Y.XmlFragment) => {
  let type: Y.XmlFragment | Y.XmlElement = fragment;
  for (const i of path) type = type.get(i) as Y.XmlElement;
  (type.get(0) as Y.XmlText).insert(at, text);
};

const bodyPart = (update: Uint8Array) => ({ doc: "body", history: "h-body", update });

/** The door's check and then its finish of `e`. */
async function through(t: Awaited<ReturnType<typeof opened>>, e: EditIn, input: FinishIn = NONE) {
  const checked = await t.door.check(CAMPAIGN, PAGE, e);
  assert.ok(checked.ok, JSON.stringify(checked));
  return { ticket: checked.ticket, finished: await t.door.finish(checked.ticket, input) };
}

describe("the door's finish of an edit (Appendix L steps 5 to 7)", () => {
  test("finishes an edit the guard and the bounds pass, stored first only for an add, a secret action or a change of the body's blocks", async () => {
    const t = await opened();
    const typed = await through(t, edit({ parts: [bodyPart(updateOf(t.room.body.ydoc, typing(5, " boat")))] }));
    assert.deepEqual(typed.finished, { ok: true, first: false, action: null, unseen: new Map(), blocks: new Map(), removed: { handles: [], images: [] }, imaged: [], roomWrote: false, nothing: false, changed: ["body"] });
    assert.equal(t.door.held, 1, "the ticket waits for the take");
    t.door.drop(typed.ticket);
    const block = await through(t, edit({ parts: [bodyPart(written(t.room.body.ydoc, page(p(words("Ferry")), p(words("Dock")))))] }));
    assert.ok(block.finished.ok && block.finished.first, "a block added to the body");
    t.door.drop(block.ticket);
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const added = await through(t, edit({ order: [B, fresh], add: [{ id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: stateOf("New") }] }));
    assert.ok(added.finished.ok && added.finished.first && added.finished.action === null, "an add");
    t.door.drop(added.ticket);
    await assert.rejects(t.door.finish(added.ticket, NONE), /finished twice or never checked/);
    await t.rooms.stop();
  });

  test("writes the planned corrections into the scratches, a part the edit leaves unchanged through a scratch of its own, and names what they removed from the edit's own parts and added secrets alone, since its sender may not read the other", async () => {
    const H1 = "00000000-0000-4000-8000-0000000000c1";
    const H2 = "00000000-0000-4000-8000-0000000000c2";
    const t = await opened([], false, { body: page(p(words("Ferry to "), mention(H1, "Harbor"))), b: page(p(words("Vault of "), mention(H2, "Keep"))) });
    const plans = new Map([
      ["body", { dropMentions: new Set([H1]) }],
      [B, { dropMentions: new Set([H2]) }],
    ]);
    const typed = bodyPart(updateOf(t.room.body.ydoc, typing(0, "A ")));
    const H3 = "00000000-0000-4000-8000-0000000000c3";
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const named = buildDocument(page(p(words("New "), mention(H3, "Mill"))), 91);
    const add = { id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: Y.encodeStateAsUpdate(named) };
    for (const [what, sent, handles] of [
      ["a renewal's part", edit({ parts: [typed], reads: new Set() }), [H1]],
      ["both parts the edit's own", edit({ parts: [typed, { doc: B, history: "h-b", update: updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "A ")) }] }), [H1, H2]],
      ["an added secret", edit({ order: [B, fresh], parts: [typed], add: [add] }), [H1, H3]],
    ] as const) {
      const { ticket, finished } = await through(t, sent, { plans: new Map([...plans, ...(sent.add.length > 0 ? [[fresh, { dropMentions: new Set([H3]) }] as const] : [])]), readers: new Map() });
      assert.ok(finished.ok, JSON.stringify(finished));
      assert.deepEqual(finished.removed.handles.sort(), handles, what);
      assert.equal(finished.roomWrote, true, "the room wrote into the scratches, so the relay is news to its sender too");
      t.door.drop(ticket);
    }
    await t.rooms.stop();
  });

  test("answers the waiting stale for a renewal in a document whose state passes its clock, and names the document to build again for the wiring alone", async () => {
    const H1 = "00000000-0000-4000-8000-0000000000c1";
    const t = await opened([], false, { b: page(p(words("Vault of "), mention(H1, "Keep"))) });
    const secret = t.room.secrets.get(B)!.ydoc;
    grow(secret, 700);
    const checked = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(updateOf(t.room.body.ydoc, typing(0, "a")))], reads: new Set() }));
    assert.ok(checked.ok, JSON.stringify(checked));
    // 10 ms at each reading, so a state of 700 structs passes a clock of 5 seconds and the edit's own few looks do not.
    let now = 0;
    useReadings({ cpu: () => (now += 10), wall: () => (now += 10) });
    try {
      const renewal = { plans: new Map([[B, { labels: new Map([[H1, "Keep"]]), renew: new Map([[H1, "00000000-0000-4000-8000-0000000000c2"]]) }]]), readers: new Map() };
      assert.deepEqual(await t.door.finish(checked.ticket, renewal), { ok: false, refused: { why: "stale", waiting: true }, rebuild: B });
    } finally {
      useReadings(null);
    }
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
  });

  test("answers stale of the waiting kind for a live edit past its seen whose subscription the room never met, and drops the ticket", async () => {
    const t = await opened();
    const checked = await t.door.check(CAMPAIGN, PAGE, edit({ seen: 0, last: 2, parts: [bodyPart(updateOf(t.room.body.ydoc, typing(0, "a")))] }));
    assert.ok(checked.ok);
    assert.deepEqual(await t.door.finish(checked.ticket, NONE), { ok: false, refused: { why: "stale", waiting: true } });
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
  });

  test("answers stale for a whole block moved between secrets whose readers differ, and takes it between secrets read alike as a secret action (D-261222-37)", async () => {
    const t = await opened([], false, { b: page(p(words("Vault")), p(words("Key"))) });
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const moved = () => edit({ order: [B, fresh], parts: [{ doc: B, history: "h-b", update: written(t.room.secrets.get(B)!.ydoc, page(p(words("Vault")))) }], add: [{ id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: stateOf("Key") }] });
    const apart = await t.door.check(CAMPAIGN, PAGE, moved());
    assert.ok(apart.ok);
    assert.deepEqual(await t.door.finish(apart.ticket, { plans: new Map(), readers: new Map([[B, "dm"], [fresh, "dm p1"]]) }), { ok: false, refused: { why: "stale" } });
    const alike = await through(t, moved(), { plans: new Map(), readers: new Map([[B, "dm"], [fresh, "dm"]]) });
    assert.ok(alike.finished.ok, JSON.stringify(alike.finished));
    assert.deepEqual(alike.finished.action, { takes: [B], deletes: [] });
    assert.equal(alike.finished.first, true);
    t.door.drop(alike.ticket);
    await t.rooms.stop();
  });

  test("holds the part of a secret the same edit deletes to no bound, as an unwrap leaves it with no block, and still reads it for the secret action and the guard", async () => {
    const t = await opened();
    const secret = t.room.secrets.get(B)!.ydoc;
    const gain = bodyPart(written(t.room.body.ydoc, page(p(words("Ferry")), p(words("Vault")))));
    const emptied = { doc: B, history: "h-b", update: updateOf(secret, (f) => f.delete(0, 1)) };
    const { ticket, finished } = await through(t, edit({ delete: [B], parts: [gain, emptied] }));
    assert.ok(finished.ok, JSON.stringify(finished));
    assert.deepEqual(finished.action, { takes: [B], deletes: [B] });
    t.door.drop(ticket);
    const alone = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [emptied] }));
    assert.ok(alone.ok);
    assert.deepEqual(await t.door.finish(alone.ticket, NONE), { ok: false, refused: { why: "invalid" } }, "a secret the page keeps needs a block, which its corrections give it");
    await t.rooms.stop();
  });

  test("reads a live edit's whole delete set for the secret action, where its `own` leaves out what its tab drew (LIVE-SONNET-1, EDIT-OPUS-59)", async () => {
    const t = await opened([], false, { body: page(p(words("Ferry")), p(words("Dock"))) });
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const nothingOwn = new Map([["body", Y.encodeSnapshot(Y.createSnapshot(Y.createDeleteSet(), new Map()))]]);
    const made = await through(t, edit({ order: [B, fresh], own: nothingOwn, parts: [bodyPart(written(t.room.body.ydoc, page(p(words("Ferry")))))], add: [{ id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: stateOf("Dock") }] }));
    assert.ok(made.finished.ok, JSON.stringify(made.finished));
    assert.deepEqual(made.finished.action, { takes: ["body"], deletes: [] }, "the block the edit took is taken, whoever drew its deletion");
    t.door.drop(made.ticket);
    await t.rooms.stop();
  });

  test("reads whether a part gains before the corrections, so a label the room sets makes no secret action of a plain deletion, with a cleanup of marks beside it too", async () => {
    const H = "00000000-0000-4000-8000-0000000000c1";
    for (const cleanup of [false, true]) {
      const t = await opened([], false, { body: page(p(words("Ferry")), p(words("Dock")), p(words("End"))), b: page(p(words("ab", ["bold"]), words(" of "), mention(H, "Old"))) });
      const secret = t.room.secrets.get(B)!.ydoc;
      const text = (f: Y.XmlFragment) => (f.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      // The body loses a block and the secret a letter. With the cleanup, another tab's deletion of the bold's other
      // letter reached the room first, the order of Probe 5, so the bold's marks go with the last of them.
      const other = updateOf(secret, (f) => text(f).delete(0, 1), 81);
      const letter = updateOf(secret, (f) => text(f).delete(1, 1), 78);
      if (cleanup) Y.applyUpdate(secret, other);
      const parts = [bodyPart(written(t.room.body.ydoc, page(p(words("Ferry")), p(words("End"))))), { doc: B, history: "h-b", update: letter }];
      const plain = await through(t, edit({ parts }));
      assert.ok(plain.finished.ok, JSON.stringify(plain.finished));
      assert.equal(plain.finished.roomWrote, cleanup, cleanup ? "the cleanup of marks writes into the secret's scratch" : "nothing of the room's writes");
      assert.equal(plain.finished.action, null);
      t.door.drop(plain.ticket);
      const label = { plans: new Map([[B, { labels: new Map([[H, "New"]]) }]]), readers: new Map() };
      const made = await through(t, edit({ parts }), label);
      assert.ok(made.finished.ok, JSON.stringify(made.finished));
      assert.equal(made.finished.action, null, cleanup ? "with the cleanup of marks" : "the reader's order");
      t.door.drop(made.ticket);
      await t.rooms.stop();
    }
  });

  test("names each document the edit puts an image into that the room's document did not hold, which stores at once, and none for an image it held already", async () => {
    const asset = "00000000-0000-4000-8000-0000000000d1";
    const t = await opened();
    const secret = t.room.secrets.get(B)!.ydoc;
    const image = { type: "image", attrs: { asset } };
    const added = await through(t, edit({ parts: [{ doc: B, history: "h-b", update: written(secret, page(p(words("Vault")), image)) }] }));
    assert.ok(added.finished.ok, JSON.stringify(added.finished));
    assert.deepEqual(added.finished.imaged, [B]);
    t.door.drop(added.ticket);
    const u = await opened([], false, { b: page(p(words("Vault")), image) });
    const typedBeside = await through(u, edit({ parts: [{ doc: B, history: "h-b", update: updateOf(u.room.secrets.get(B)!.ydoc, typing(0, "x")) }] }));
    assert.ok(typedBeside.finished.ok, JSON.stringify(typedBeside.finished));
    assert.deepEqual(typedBeside.finished.imaged, [], "the image stood there before");
    u.door.drop(typedBeside.ticket);
    await t.rooms.stop();
    await u.rooms.stop();
  });

  test("answers too_big for a part past its bound under twice it, which the count passed", async () => {
    const t = await opened();
    const big = updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "x".repeat(64 * 1024 + 10)));
    const checked = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: B, history: "h-b", update: big }] }));
    assert.ok(checked.ok, "the count holds a part to twice its bound");
    assert.deepEqual(await t.door.finish(checked.ticket, NONE), { ok: false, refused: { why: "too_big", part: "secret" } });
    await t.rooms.stop();
  });

  test("answers an edit that writes into a document past twice its bound with its store refused for room with that refusal, and takes one that makes its text smaller (D-261225-53, D-261225-58)", async () => {
    const t = await opened([], true);
    await bodyRefused(t);
    grow(t.room.body.ydoc, 2 * (2 * t.rooms.counted(t.room, "body")!.build + 128));
    const grew = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(written(t.room.body.ydoc, page(p(words("Ferry boat")))))] }));
    assert.ok(grew.ok);
    assert.deepEqual(await t.door.finish(grew.ticket, NONE), { ok: false, refused: { why: "page_space" } });
    const cut = await through(t, edit({ parts: [bodyPart(written(t.room.body.ydoc, page(p(words("Ferr")))))] }));
    assert.ok(cut.finished.ok, JSON.stringify(cut.finished));
    t.door.drop(cut.ticket);
    await t.rooms.stop();
  });

  test("takes an edit that changes nothing of a document past twice its bound with its store refused, an edit sent again and an empty body part beside a secret's letter or move (D-261225-53)", async () => {
    const t = await opened([], true, { body: page(p(words("Ferry")), p(words("Dock"))) });
    const body = t.room.body.ydoc;
    const typed = bodyPart(updateOf(body, typing(0, "a")));
    assert.ok((await taken(t, edit({ parts: [typed] }), [[1, 1]])).taken.ok);
    await bodyRefused(t);
    grow(body, 2 * (2 * t.rooms.counted(t.room, "body")!.build + 128));
    const empty = bodyPart(Uint8Array.of(0, 0));
    const letter = { doc: B, history: "h-b", update: updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "x")) };
    const move = { id: B, anchor: anchorsIn(body, [{ id: B, at: 2 }]).get(B)! };
    for (const [what, sent, nothing] of [
      // The same bytes in another array, as a second frame gives them.
      ["the letter sent again", edit({ parts: [bodyPart(Uint8Array.from(typed.update))] }), true],
      ["an empty part alone", edit({ parts: [empty] }), true],
      ["one beside a secret's letter", edit({ parts: [empty, letter] }), false],
      ["one beside a secret's move", edit({ parts: [empty], order: [B], move: [move] }), false],
    ] as const) {
      const { ticket, finished } = await through(t, sent);
      assert.ok(finished.ok, `${what}: ${JSON.stringify(finished)}`);
      assert.equal(finished.nothing, nothing, what);
      t.door.drop(ticket);
    }
    const more = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(updateOf(body, typing(0, "b"), 78)), letter] }));
    assert.ok(more.ok);
    assert.deepEqual(await t.door.finish(more.ticket, NONE), { ok: false, refused: { why: "page_space" } }, "a letter in the body itself");
    await t.rooms.stop();
  });

  test("weighs an edit's result after its corrections, so a letter cut in an edit that corrects many stale labels stays refused past twice the bound, while a word or a line cut passes (LHS-OPUS-11, HIST-FABLE-8)", async () => {
    const handles = Array.from({ length: 12 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    const line = [words("Ferry"), ...handles.flatMap((h) => [words(" "), mention(h, "Old")])];
    const t = await opened([], true, { body: page(p(words("Head")), p(...line)) });
    await bodyRefused(t);
    grow(t.room.body.ydoc, 2 * (2 * t.rooms.counted(t.room, "body")!.build + 128));
    // The server's label of each handle, which a rename changed since the mentions were written: each correction
    // writes a mention anew, a struct each, and a label moves no reach.
    const input: FinishIn = { plans: new Map([["body", { labels: new Map(handles.map((h) => [h, "New name"])) }]]), readers: new Map() };
    const letter = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(written(t.room.body.ydoc, page(p(words("Hed")), p(...line))))] }));
    assert.ok(letter.ok);
    assert.deepEqual(await t.door.finish(letter.ticket, input), { ok: false, refused: { why: "page_space" } });
    for (const [what, next] of [
      ["a word", page(p(words("Head")), p(...line.slice(1)))],
      ["a line", page(p(...line))],
    ] as const) {
      const cut = await through(t, edit({ parts: [bodyPart(written(t.room.body.ydoc, next))] }), input);
      assert.ok(cut.finished.ok, `${what}: ${JSON.stringify(cut.finished)}`);
      t.door.drop(cut.ticket);
    }
    await t.rooms.stop();
  });

  test("answers invalid for a scratch that does not hold the JSON it converted to, as past the clock, where the finish threw, and lets any other throw go on", () => {
    assert.deepEqual(endingOf(new ScratchMismatch()), { refused: { why: "invalid" } });
    assert.deepEqual(endingOf(new ApplyPastClock()), { refused: { why: "invalid" } });
    assert.equal(endingOf(new TypeError("a fault of the door's own")), null);
  });

  test("answers invalid for an edit past its clock, in its check or its finish, and keeps no ticket", async () => {
    const t = await opened([], false, { clockMs: 0 });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(updateOf(t.room.body.ydoc, typing(0, "a")))] })), { ok: false, refused: { why: "invalid" } });
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
    // Readings of the test's own, still through the check and then 10 seconds a reading, so the finish's first look
    // finds its clock spent.
    const u = await opened();
    let step = 0;
    let cpu = 0;
    let wall = 0;
    useReadings({ cpu: () => (cpu += step), wall: () => (wall += step) });
    try {
      const checked = await u.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(updateOf(u.room.body.ydoc, typing(0, "a")))] }));
      assert.ok(checked.ok, JSON.stringify(checked));
      step = 10_000;
      assert.deepEqual(await u.door.finish(checked.ticket, NONE), { ok: false, refused: { why: "invalid" } });
    } finally {
      useReadings(null);
    }
    assert.equal(u.door.held, 0);
    await u.rooms.stop();
  });

  test("counts a cleanup of a text's marks that deleted what the edit did not as the room's own write, the order of Probe 5 (EDIT-FABLE-28)", async () => {
    const t = await opened([], false, { body: page(p(words("ab", ["bold"]), words(" rest"))) });
    const body = t.room.body.ydoc;
    const a = updateOf(body, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 1), 81);
    const b = updateOf(body, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(1, 1), 82);
    Y.applyUpdate(body, a);
    const { ticket, finished } = await through(t, edit({ parts: [bodyPart(b)] }));
    assert.ok(finished.ok, JSON.stringify(finished));
    assert.equal(finished.roomWrote, true, "the bold's marks went with its last letter, which the edit did not delete");
    t.door.drop(ticket);
    await t.rooms.stop();
  });
});

describe("the words an edit's apply deleted that its sender never saw (D-261225-49)", () => {
  const FOUR = page(p(words("ab")), p(words("cdef")), p(words("gh")), p(words("ij")));
  const WITHOUT = page(p(words("ab")), p(words("gh")), p(words("ij")));

  test("names a letter another typed into a block a live edit deleted unseen, when the letter reached the room first, the fixed orders of plain6", async () => {
    const t = await opened([], false, { body: FOUR });
    const body = t.room.body.ydoc;
    const letter = updateOf(body, typeAt([1], 2, "X"), 81);
    const removal = written(body, WITHOUT, 82);
    Y.applyUpdate(body, letter);
    const { ticket, finished } = await through(t, edit({ parts: [bodyPart(removal)] }));
    assert.ok(finished.ok, JSON.stringify(finished));
    assert.equal(named(body, finished.unseen.get("body")), "X");
    assert.deepEqual(finished.blocks, new Map(), "a live edit's sender gets no lines");
    t.door.drop(ticket);
    await t.rooms.stop();
    // The removal first: the letter lands in a deleted block, and no word the room held goes.
    const u = await opened([], false, { body: FOUR });
    const letter2 = updateOf(u.room.body.ydoc, typeAt([1], 2, "X"), 81);
    Y.applyUpdate(u.room.body.ydoc, written(u.room.body.ydoc, WITHOUT, 82));
    const late = await through(u, edit({ parts: [bodyPart(letter2)] }));
    assert.ok(late.finished.ok);
    assert.equal(late.finished.unseen.has("body"), false);
    u.door.drop(late.ticket);
    await u.rooms.stop();
  });

  test("names for a copy's edit the words typed since its base into a block it deletes, with the line they stood in from the room before the apply, the order of plain6b", async () => {
    const t = await opened([], false, { body: FOUR });
    const body = t.room.body.ydoc;
    const base = Y.encodeSnapshot(Y.snapshot(body));
    const removal = written(body, WITHOUT, 82);
    for (const [i, letter] of ["X", "Y", "Z"].entries()) Y.applyUpdate(body, updateOf(body, typeAt([1], 2 + i, letter), 81));
    const { ticket, finished } = await through(t, copyRemoving(base, removal));
    assert.ok(finished.ok, JSON.stringify(finished));
    assert.equal(named(body, finished.unseen.get("body")), "XYZ");
    assert.deepEqual(finished.blocks.get("body"), [p(words("cdXYZef"))]);
    t.door.drop(ticket);
    await t.rooms.stop();
  });

  test("gives a copy's sender the innermost line around each word, the paragraph of a list item and never the list (BROWSER-FABLE-4)", async () => {
    const t = await opened([], false, { body: page(p(words("head")), ul(li(p(words("one"))), li(p(words("two"))))) });
    const body = t.room.body.ydoc;
    const base = Y.encodeSnapshot(Y.snapshot(body));
    const removal = written(body, page(p(words("head"))), 82);
    Y.applyUpdate(body, updateOf(body, typeAt([1, 1, 0], 3, "X"), 81));
    const { ticket, finished } = await through(t, copyRemoving(base, removal));
    assert.ok(finished.ok, JSON.stringify(finished));
    assert.equal(named(body, finished.unseen.get("body")), "X");
    assert.deepEqual(finished.blocks.get("body"), [p(words("twoX"))]);
    t.door.drop(ticket);
    await t.rooms.stop();
  });

  test("reads the words after the conversion, which deletes a merge the schema refuses, the fixed orders of refuse7", async () => {
    const start = page(p(words("head")), ul(li(p(words("one")), p(words("two words")))));
    for (const order of ["A then B", "B then A"]) {
      const t = await opened([], false, { body: start });
      const body = t.room.body.ydoc;
      const a = written(body, page(p(words("head")), ul(li(p(words("two words"))))), 11);
      const b = written(body, page(p(words("head")), ul(li(p(words("one")), ul(li(p(words("two words"))))))), 12);
      const [first, second] = order === "A then B" ? [a, b] : [b, a];
      Y.applyUpdate(body, first);
      const { ticket, finished } = await through(t, edit({ parts: [bodyPart(second)] }));
      assert.ok(finished.ok, JSON.stringify(finished));
      assert.equal(finished.roomWrote, true, `${order}: the conversion deleted the item the schema refuses`);
      // A then B: the nesting tab had the words on its screen and its writer wrote them anew, so the words the conversion
      // takes are its own, and losing them is its own act as the room sees it. It is told by the relay, news to it since
      // the room wrote, and has them in a box. `unseen` names what somebody deleted without having seen it
      // (D-261225-49), which is not the case here. B then A: A's removal meets B's words alive in the room.
      assert.equal(named(body, finished.unseen.get("body")), order === "A then B" ? "" : "two words", order);
      t.door.drop(ticket);
      await t.rooms.stop();
    }
  });

  test("subtracts a live edit's `own` where it names one, so words its tab's drawing deleted are named, the order of launder7", async () => {
    const start = page(p(words("head")), ul(li(p(words("one")), p(words("two words")))));
    const t = await opened([], false, { body: start });
    const body = t.room.body.ydoc;
    // A's own change, then B's relay, then the drawing of the item the schema refuses, all in one edit of A's.
    const { own, update } = drawn(body, page(p(words("head")), ul(li(p(words("one")), ul(li(p(words("two words"))))))), page(p(words("head")), ul(li(p(words("two words"))))));
    const withOwn = await through(t, edit({ own: new Map([["body", own]]), parts: [bodyPart(update)] }));
    assert.ok(withOwn.finished.ok, JSON.stringify(withOwn.finished));
    assert.equal(named(body, withOwn.finished.unseen.get("body")), "two words");
    t.door.drop(withOwn.ticket);
    const without = await through(t, edit({ parts: [bodyPart(update)] }));
    assert.ok(without.finished.ok);
    assert.equal(without.finished.unseen.has("body"), false, "the whole delete set hides what the drawing took");
    t.door.drop(without.ticket);
    await t.rooms.stop();
  });

  test("names each document's words apart, so the wiring gives each reader only those of the documents it reads", async () => {
    const t = await opened([], false, { body: FOUR, b: page(p(words("Vault")), p(words("Key"))) });
    const body = t.room.body.ydoc;
    const secret = t.room.secrets.get(B)!.ydoc;
    const removal = written(body, WITHOUT, 82);
    const emptied = written(secret, page(p(words("Vault"))), 83);
    Y.applyUpdate(body, updateOf(body, typeAt([1], 2, "X"), 81));
    Y.applyUpdate(secret, updateOf(secret, typeAt([1], 3, "!"), 84));
    const { ticket, finished } = await through(t, edit({ parts: [bodyPart(removal), { doc: B, history: "h-b", update: emptied }] }));
    assert.ok(finished.ok, JSON.stringify(finished));
    assert.deepEqual([...finished.unseen.keys()].sort(), [B, "body"].sort());
    assert.equal(named(body, finished.unseen.get("body")), "X");
    assert.equal(named(secret, finished.unseen.get(B)), "!");
    t.door.drop(ticket);
    await t.rooms.stop();
  });
});

/** An edit through the door's check, finish and take, with `numbers` for its relay. */
async function taken(t: Awaited<ReturnType<typeof opened>>, e: EditIn, numbers: ReadonlyArray<readonly [number, number]>, input: FinishIn = NONE) {
  const { ticket, finished } = await through(t, e, input);
  assert.ok(finished.ok, JSON.stringify(finished));
  return { finished, taken: await t.door.take(ticket, numbers, numbers) };
}

describe("the door's take of an edit (Appendix L step 8)", () => {
  test("takes an edit into its room and answers what each document emitted, which brings a tab's copy to the room's state, and keeps no ticket", async () => {
    const t = await opened();
    const tab = tabOf(t.room.body.ydoc, 90);
    t.door.meet(CAMPAIGN, PAGE, 2, 0);
    const { taken: done } = await taken(t, edit({ parts: [bodyPart(updateOf(t.room.body.ydoc, typing(5, " boat")))] }), [
      [1, 1],
      [2, 1],
    ]);
    assert.ok(done.ok, JSON.stringify(done));
    assert.deepEqual(done.emitted.map((e) => e.doc), ["body"]);
    for (const update of done.emitted[0]!.updates) Y.applyUpdate(tab, update);
    assert.equal(tab.getXmlFragment(BODY_FRAGMENT).toString(), t.room.body.ydoc.getXmlFragment(BODY_FRAGMENT).toString());
    assert.match(t.room.body.ydoc.getXmlFragment(BODY_FRAGMENT).toString(), /Ferry boat/);
    assert.equal(t.door.held, 0);
    t.door.leave(CAMPAIGN, PAGE, 2);
    tab.destroy();
    await t.rooms.stop();
  });

  test("sets a document's mark, as of the relay's numbers, when the edit's deletions meet what the room deleted already, and marks only for an edit that changes nothing (D-261225-33)", async () => {
    const t = await opened();
    const body = t.room.body.ydoc;
    const cut = (client: number) => updateOf(body, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 1), client);
    const first = cut(81);
    const second = cut(82);
    const third = cut(83);
    const a = await taken(t, edit({ parts: [bodyPart(first)] }), [[1, 1]]);
    assert.ok(a.taken.ok);
    assert.equal(t.door.markOf(CAMPAIGN, PAGE, "body"), null, "a deletion of what stands sets no mark");
    // The same letter deleted again unseen: no deletion new to the room, which marks as of each subscription's number now.
    const b = await taken(t, edit({ sub: 2, from: 2, parts: [bodyPart(second)] }), [[1, 1], [2, 0]]);
    assert.equal(b.finished.ok && b.finished.nothing, true);
    assert.deepEqual(b.taken, { ok: true, emitted: [], moved: [] });
    assert.deepEqual(t.door.markOf(CAMPAIGN, PAGE, "body"), { history: "h-body", sv: Y.decodeStateVector(Y.encodeStateVector(body)), relay: new Map([[1, 1], [2, 0]]) });
    // With a letter typed beside it, the edit changes the room and sets the mark as of its relay.
    const c = await taken(t, edit({ sub: 3, from: 3, parts: [bodyPart(Y.mergeUpdates([third, updateOf(body, typing(4, "!"), 84)]))] }), [[1, 2], [3, 1]]);
    assert.ok(c.taken.ok);
    assert.deepEqual(t.door.markOf(CAMPAIGN, PAGE, "body")?.relay, new Map([[1, 2], [3, 1]]));
    await t.rooms.stop();
  });

  test("keeps in a mark a number for every writer, the relay's where it reaches one and else its last, and answers the documents the edit changed alone (OPUS-10, SOCKET-ASTRA-01)", async () => {
    const t = await opened();
    const body = t.room.body.ydoc;
    const cut = (client: number) => updateOf(body, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 1), client);
    const first = cut(81);
    const second = cut(82);
    assert.ok((await taken(t, edit({ parts: [bodyPart(first)] }), [[1, 1]])).taken.ok);
    // The same letter deleted again unseen beside a letter in the secret: the body changes nothing and marks.
    const secret = t.room.secrets.get(B)!.ydoc;
    const e = edit({ sub: 2, from: 2, reads: new Set([B]), parts: [bodyPart(second), { doc: B, history: "h-b", update: updateOf(secret, typing(0, "x"), 85) }] });
    const { ticket, finished } = await through(t, e);
    assert.ok(finished.ok && !finished.nothing);
    assert.deepEqual(finished.changed, [B], "the body part changed nothing");
    // The relay reaches a holder of the secret alone, and the body's other writer keeps its last number in the mark.
    assert.ok((await t.door.take(ticket, [[2, 1]], [[1, 1], [2, 1]])).ok);
    assert.deepEqual(t.door.markOf(CAMPAIGN, PAGE, "body")?.relay, new Map([[1, 1], [2, 1]]));
    await t.rooms.stop();
  });

  test("keeps in the relay's record the documents the edit changed alone, so a secret action from a document its part changed nothing in does not wait for that relay (OPUS-17)", async () => {
    const t = await opened([], false, { b: page(p(words("Vault")), p(words("Key"))) });
    t.door.meet(CAMPAIGN, PAGE, 3, 0);
    // A letter in the body beside a part of the secret that holds nothing, whose relay reaches subscription 3.
    const typed = await taken(t, edit({ sub: 2, from: 2, parts: [bodyPart(updateOf(t.room.body.ydoc, typing(0, "a"), 86)), { doc: B, history: "h-b", update: new Uint8Array([0, 0]) }] }), [[1, 1], [2, 1], [3, 1]]);
    assert.ok(typed.taken.ok);
    assert.deepEqual(typed.finished.ok && typed.finished.changed, ["body"]);
    // Subscription 3, which has not seen that relay, moves the secret's last block into a new one: an action taking from the secret alone.
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const moved = edit({ sub: 3, from: 3, seen: 0, last: 1, order: [B, fresh], parts: [{ doc: B, history: "h-b", update: written(t.room.secrets.get(B)!.ydoc, page(p(words("Vault")))) }], add: [{ id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: stateOf("Key") }] });
    const { ticket, finished } = await through(t, moved, { plans: new Map(), readers: new Map([[B, "dm"], [fresh, "dm"]]) });
    assert.ok(finished.ok, JSON.stringify(finished));
    assert.deepEqual(finished.action, { takes: [B], deletes: [] });
    t.door.drop(ticket);
    await t.rooms.stop();
  });

  test("sets no mark for an edit whose tab's drawing deleted a node the schema refuses, on the page with a list (LIVE-SONNET-1, EDIT-OPUS-59)", async () => {
    // A first item the list keeps, so the edit changes no top-level block and the room takes it with no store first.
    const start = page(p(words("head")), ul(li(p(words("zero"))), li(p(words("one")), p(words("two words")))));
    const t = await opened([], false, { body: start });
    const body = t.room.body.ydoc;
    const { own, update } = drawn(body, page(p(words("head")), ul(li(p(words("zero"))), li(p(words("one")), ul(li(p(words("two words"))))))), page(p(words("head")), ul(li(p(words("zero"))), li(p(words("two words"))))));
    const done = await taken(t, edit({ own: new Map([["body", own]]), parts: [bodyPart(update)] }), [[1, 1]]);
    assert.ok(done.taken.ok, JSON.stringify(done.taken));
    assert.equal(t.door.markOf(CAMPAIGN, PAGE, "body"), null);
    await t.rooms.stop();
  });

  test("moves a secret to its new anchor with its place from the room's order, and answers it moved (STORE-FABLE-9)", async () => {
    const t = await opened([], false, { body: page(p(words("Ferry")), p(words("Dock"))) });
    const anchor = anchorsIn(t.room.body.ydoc, [{ id: B, at: 2 }]).get(B)!;
    const done = await taken(t, edit({ order: [B], move: [{ id: B, anchor }] }), [[1, 1]]);
    assert.ok(done.finished.ok && !done.finished.first, "a move alone is no store first");
    assert.deepEqual(done.taken, { ok: true, emitted: [], moved: [{ id: B, anchor }] });
    assert.deepEqual(t.room.secrets.get(B)!.anchor, anchor);
    assert.equal(t.room.secrets.get(B)!.place, 0);
    await t.rooms.stop();
  });

  test("keeps and answers only the server's own encoding of a moved anchor, whatever bytes come after the position (D-261222-135)", async () => {
    const t = await opened([], false, { body: page(p(words("Ferry")), p(words("Dock"))) });
    const anchor = anchorsIn(t.room.body.ydoc, [{ id: B, at: 2 }]).get(B)!;
    const sent = Uint8Array.from([...anchor, ...Buffer.from("SECRET-NOTE")]);
    const done = await taken(t, edit({ order: [B], move: [{ id: B, anchor: sent }] }), [[1, 1]]);
    assert.deepEqual(done.taken, { ok: true, emitted: [], moved: [{ id: B, anchor }] });
    assert.deepEqual(t.room.secrets.get(B)!.anchor, anchor);
    await t.rooms.stop();
  });

  test("answers invalid for an edit whose collect runs past its clock, the room's documents untouched, and the room gone once it went", async () => {
    const t = await opened([], false, { body: page(ul(li(p(words("one"))), li(p(words("two"))))) });
    const before = Y.encodeStateAsUpdate(t.room.body.ydoc);
    let step = 0;
    let cpu = 0;
    let wall = 0;
    useReadings({ cpu: () => (cpu += step), wall: () => (wall += step) });
    try {
      // A list item deleted whole, so the collect joins its deleted structs, each join looking at the clock, with no
      // top-level block changed, which the room would store first.
      const { ticket, finished } = await through(t, edit({ parts: [bodyPart(written(t.room.body.ydoc, page(ul(li(p(words("one")))))))] }));
      assert.ok(finished.ok, JSON.stringify(finished));
      step = 10_000;
      assert.deepEqual(await t.door.take(ticket, [[1, 1]], [[1, 1]]), { ok: false, refused: { why: "invalid" } });
    } finally {
      useReadings(null);
    }
    assert.deepEqual(Y.encodeStateAsUpdate(t.room.body.ydoc), before);
    assert.equal(t.door.held, 0);
    const { ticket } = await through(t, edit({ parts: [bodyPart(written(t.room.body.ydoc, page(ul(li(p(words("one!"))), li(p(words("two")))))))] }));
    t.rooms.unload(CAMPAIGN, PAGE, "left");
    assert.deepEqual(await t.door.take(ticket, [[1, 1]], [[1, 1]]), { ok: false, gone: true });
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
  });

  test("throws for an edit whose room another edit or a compaction changed between its calls, and keeps nothing of it", async () => {
    for (const between of ["check and finish", "finish and take"]) {
      for (const change of ["an edit", "a compaction", "a secret's letter"]) {
        const t = await opened([], false, { body: page(p(words("One"))) });
        const body = t.room.body.ydoc;
        const secret = t.room.secrets.get(B)!.ydoc;
        const other = await through(t, edit({ sub: 2, from: 2, parts: [change === "a secret's letter" ? { doc: B, history: "h-b", update: updateOf(secret, typing(0, "b"), 82) } : bodyPart(updateOf(body, typing(3, " b"), 82))] }));
        const checked = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(updateOf(body, typing(3, " a")))] }));
        assert.ok(checked.ok);
        if (between === "finish and take") assert.ok((await t.door.finish(checked.ticket, NONE)).ok);
        if (change === "a compaction") compacted(t.room, "h-body-2", 2 ** 28 + 77);
        else assert.ok((await t.door.take(other.ticket, [[2, 1]], [[2, 1]])).ok);
        const before = Y.encodeStateAsUpdate(t.room.body.ydoc);
        await assert.rejects(between === "finish and take" ? t.door.take(checked.ticket, [[1, 1]], [[1, 1]]) : t.door.finish(checked.ticket, NONE), /changed between two calls of one edit/, `${change} between ${between}`);
        assert.deepEqual(Y.encodeStateAsUpdate(t.room.body.ydoc), before);
        t.door.drop(other.ticket);
        assert.equal(t.door.held, 0);
        await t.rooms.stop();
      }
    }
  });

  test("throws for a take before the finish and for an edit the room stores first", async () => {
    const t = await opened();
    const checked = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(updateOf(t.room.body.ydoc, typing(0, "a")))] }));
    assert.ok(checked.ok);
    await assert.rejects(t.door.take(checked.ticket, [], []), /taken before its finish/);
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const add = await through(t, edit({ order: [B, fresh], add: [{ id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: stateOf("New") }] }));
    await assert.rejects(t.door.take(add.ticket, [], []), /stores first/);
    t.door.drop(checked.ticket);
    assert.equal(t.door.held, 0, "the edit stored first went with its throw");
    await t.rooms.stop();
  });

  test("drops the room where its own apply throws part way, tells its holders, logs the throw and answers that the room went", async () => {
    const t = await opened([], false, { stand: [[B, 1], [A, 1]] });
    t.rooms.accepted(t.room, { account: "a1", tab: "t1", n: 1, at: "2026-12-31 10:00:00+00", docs: new Map([[A, { urgent: false }]]) });
    const secret = t.room.secrets.get(B)!.ydoc;
    const parts = [bodyPart(updateOf(t.room.body.ydoc, typing(0, "a"))), { doc: B, history: "h-b", update: updateOf(secret, typing(0, "b")) }];
    const { ticket, finished } = await through(t, edit({ parts }));
    assert.ok(finished.ok && !finished.first);
    // The body takes its part, and the secret's document throws as it takes its own.
    secret.on("beforeTransaction", () => {
      throw new Error("a fault of the apply");
    });
    assert.deepEqual(await t.door.take(ticket, [[1, 1]], [[1, 1]]), { ok: false, gone: true });
    assert.equal(t.rooms.get(CAMPAIGN, PAGE), null);
    assert.deepEqual(t.told, [[A, B, "body"]], "the edit's documents and the one no store took");
    assert.deepEqual(t.errors, ["edit half taken"]);
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
  });

  test("tells of a room its apply left half taken the holders of what the edit changed alone, never of a part that changed nothing (OPUS-18)", async () => {
    const t = await opened();
    const secret = t.room.secrets.get(B)!.ydoc;
    // The two bytes 0 and 0: a body part that holds nothing, beside a letter in the secret.
    const parts = [bodyPart(new Uint8Array([0, 0])), { doc: B, history: "h-b", update: updateOf(secret, typing(0, "b")) }];
    const { ticket, finished } = await through(t, edit({ parts }));
    assert.ok(finished.ok && !finished.first);
    assert.deepEqual(finished.changed, [B]);
    secret.on("beforeTransaction", () => {
      throw new Error("a fault of the apply");
    });
    assert.deepEqual(await t.door.take(ticket, [[1, 1]], [[1, 1]]), { ok: false, gone: true });
    assert.deepEqual(t.told, [[B]], "the body's readers hear nothing");
    await t.rooms.stop();
  });

  test("builds a document that takes a fresh client once built, and no conversion of a room's document or a scratch writes a text as their own client (EDIT-FABLE-47)", async () => {
    const built = buildDocument(page(p(words("Ferry")), ul(li(p(words("one")), p(words("two"))))), 2 ** 28 + 5);
    assert.notEqual(built.clientID, 2 ** 28 + 5);
    const t = await opened([], false, { body: page(p(words("head")), ul(li(p(words("one")), p(words("two words"))))) });
    const body = t.room.body.ydoc;
    Y.applyUpdate(body, written(body, page(p(words("head")), ul(li(p(words("two words"))))), 11));
    const { ticket } = await through(t, edit({ parts: [bodyPart(written(body, page(p(words("head")), ul(li(p(words("one")), ul(li(p(words("two words"))))))), 12))] }));
    const textsOf = (ydoc: Y.Doc, client: number) => (ydoc.store.clients.get(client) ?? []).filter((s) => s instanceof Y.Item && s.content instanceof Y.ContentString).length;
    assert.equal(textsOf(body, body.clientID), 0, "the room's document");
    assert.equal(textsOf(body, t.room.client), 0, "the room's own client, which a scratch writes as");
    t.door.drop(ticket);
    built.destroy();
    await t.rooms.stop();
  });

  test("keeps a taken edit's JSON as its room document's, the same a conversion of that document gives, a correction's and a mark's among them", async () => {
    const H1 = "00000000-0000-4000-8000-0000000000c1";
    const t = await opened([], false, { body: page(p(words("Ferry to "), mention(H1, "Harbor")), p(words("Dock"))) });
    const body = t.room.body.ydoc;
    const canonical = () => {
      const checked = checkPart(convertPart({ ydoc: body, fragment: body.getXmlFragment(BODY_FRAGMENT) }, null)!.json, true, { bytes: Number.MAX_SAFE_INTEGER, reach: Number.MAX_SAFE_INTEGER }, null);
      assert.ok(checked.ok);
      return checked.json;
    };
    const steps: Array<[string, () => Uint8Array, FinishIn]> = [
      ["a letter typed", () => updateOf(body, typing(0, "A ")), NONE],
      ["a label corrected", () => updateOf(body, typing(1, "b")), { plans: new Map([["body", { labels: new Map([[H1, "Harbor master"]]) }]]), readers: new Map() }],
      ["a word made bold", () => written(body, page(p(words("Ab Ferry to ", ["bold"]), mention(H1, "Harbor master")), p(words("Dock")))), NONE],
    ];
    for (const [i, [what, update, input]] of steps.entries()) {
      const done = await taken(t, edit({ n: i + 1, parts: [bodyPart(update())] }), [[1, i + 1]], input);
      assert.ok(done.taken.ok, what);
      assert.deepEqual(t.door.measuredOf(CAMPAIGN, PAGE, "body"), canonical(), what);
    }
    await t.rooms.stop();
  });

  test("answers plain data alone, which a structured clone keeps whole, so the door's work can move out of the thread", async () => {
    const t = await opened();
    const checked = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [bodyPart(updateOf(t.room.body.ydoc, typing(5, " boat")))] }));
    assert.deepEqual(structuredClone(checked), checked);
    assert.ok(checked.ok);
    const finished = await t.door.finish(checked.ticket, NONE);
    assert.deepEqual(structuredClone(finished), finished);
    const done = await t.door.take(checked.ticket, [[1, 1]], [[1, 1]]);
    assert.deepEqual(structuredClone(done), done);
    await t.rooms.stop();
  });
});

/** An update of no struct and a delete set of `n` ranges of one item each, of a client no room holds, as Yjs writes one. */
const rangesOnly = (n: number) => Uint8Array.from([0, ...deletedRanges(n)]);

/** An encoded snapshot of the same delete set and a state vector of no client. */
const snapshotOfRanges = (n: number) => Uint8Array.from([...deletedRanges(n), 0]);

function deletedRanges(n: number): number[] {
  const out: number[] = [];
  const varuint = (value: number) => {
    let v = value;
    while (v > 127) {
      out.push((v & 127) | 128);
      v = Math.floor(v / 128);
    }
    out.push(v);
  };
  varuint(1);
  varuint(123_456);
  varuint(n);
  for (let i = 0; i < n; i++) {
    varuint(2 * i);
    varuint(1);
  }
  return out;
}

/** An update of one struct of `n` plain values in a root of its own, each counted as a struct, which the walk refuses. */
function valuesOnly(n: number): Uint8Array {
  const ydoc = new Y.Doc();
  ydoc.clientID = 555;
  ydoc.getArray("x").insert(0, Array.from({ length: n }, () => 1));
  const update = Y.encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return update;
}

describe("a delete of a secret deleted already (D-261222-160)", () => {
  /** What the store of another person's **Delete secret** of B leaves in the room. */
  function deletedB(room: Room): void {
    room.secrets.delete(B);
    room.deleted.add(B);
  }
  const NOTHING = Uint8Array.of(0, 0);
  const lone = { doc: B, history: "h-b", update: NOTHING };
  const snapshotOf = (ydoc: Y.Doc) => Y.encodeSnapshot(Y.snapshot(ydoc));

  test("leaves it out with the part its tab sends beside it, and answers its removal, for two people who delete one secret at once and for a copy's delete sent again", async () => {
    const t = await opened([], false, { body: page(p(words("Ferry")), p(words("Dock"))) });
    const secret = t.room.secrets.get(B)!.ydoc;
    const copy = edit({ copy: { rev: 1, base: new Map([[B, snapshotOf(secret)]]), own: new Map([[B, Y.encodeSnapshot(Y.emptySnapshot)]]) }, delete: [B], parts: [lone] });
    const typed = updateOf(secret, typing(0, "x"));
    const first = await through(t, copy);
    assert.ok(first.finished.ok, JSON.stringify(first.finished));
    assert.deepEqual(first.finished.action, { takes: [], deletes: [B] });
    t.door.drop(first.ticket);
    deletedB(t.room);
    const cut = bodyPart(updateOf(t.room.body.ydoc, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 1)));
    for (const [what, sent, nothing] of [
      ["the second person's", edit({ delete: [B], parts: [lone] }), true],
      ["one that typed in the secret first", edit({ delete: [B], parts: [{ ...lone, update: typed }] }), true],
      ["the copy's again", copy, true],
      ["one with no part", edit({ delete: [B] }), true],
      ["one beside a part that only deletes", edit({ delete: [B], parts: [cut, lone] }), false],
    ] as const) {
      const checked = await t.door.check(CAMPAIGN, PAGE, sent);
      assert.ok(checked.ok, `${what}: ${JSON.stringify(checked)}`);
      assert.deepEqual(checked.removed, [B], what);
      const finished = await t.door.finish(checked.ticket, NONE);
      assert.ok(finished.ok, `${what}: ${JSON.stringify(finished)}`);
      assert.deepEqual([finished.nothing, finished.action], [nothing, null], what);
      t.door.drop(checked.ticket);
    }
    await t.rooms.stop();
  });

  test("answers stale where another part gains or the edit adds a secret, the deleted secret's part with it or not, so its words never come back in public", async () => {
    const t = await opened([], false, { body: page(p(words("Ferry")), p(words("Dock"))) });
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    deletedB(t.room);
    const unwrapped = bodyPart(written(t.room.body.ydoc, page(p(words("Ferry")), p(words("Vault")), p(words("Dock")))));
    const add = { id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: stateOf("Vault") };
    for (const [what, sent] of [
      ["the unwrap with its part", edit({ delete: [B], parts: [unwrapped, lone] })],
      ["the unwrap with no part", edit({ delete: [B], parts: [unwrapped] })],
      ["its words in a new secret, with its part", edit({ delete: [B], order: [fresh], add: [add], parts: [lone] })],
      ["its words in a new secret, with no part", edit({ delete: [B], order: [fresh], add: [add] })],
      ["a part of it with no delete", edit({ parts: [lone] })],
    ] as const) assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, sent), { ok: false, refused: { why: "stale" } }, what);
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
  });

  test("answers one its sender does not read as one the page never held, with its part and beside another's", async () => {
    const t = await opened([A]);
    const never = "00000000-0000-4000-8000-0000000000ee";
    const other = { ...bodyPart(updateOf(t.room.body.ydoc, typing(0, "a"))), history: "h-old" };
    for (const parts of [(id: string) => [{ ...lone, doc: id }], (id: string) => [{ ...lone, doc: id }, other], (id: string) => [other, { ...lone, doc: id }]]) {
      const [held, unknown] = await Promise.all([A, never].map(async (id) => JSON.stringify(await t.door.check(CAMPAIGN, PAGE, edit({ delete: [id], parts: parts(id) }))).replaceAll(id, "ID")));
      assert.equal(held, unknown);
    }
    await t.rooms.stop();
  });
});

/** The swap a compaction's store makes in the room, by hand: the body built again from its own JSON under `history`, each secret's anchor with it. */
function compacted(room: Room, history: string, client: number): void {
  const old = room.body.ydoc;
  const built = buildDocument(convertPart({ ydoc: old, fragment: old.getXmlFragment(BODY_FRAGMENT) }, null)!.json, client);
  for (const [id, anchor] of compactedAnchors(old, built, new Map([...room.secrets].map(([id, s]) => [id, s.anchor])))) room.secrets.get(id)!.anchor = anchor;
  Object.assign(room.body, { ydoc: built, history, built: true });
  delete room.body.count;
}

describe("a document's mark across its histories (D-261225-33)", () => {
  const LINES = page(p(words("Head Keep me")), p(words("Mid")), p(words("Keep me")), p(words("Tail")));
  const textAt = (f: Y.XmlFragment, i: number) => (f.get(i) as Y.XmlElement).get(0) as Y.XmlText;

  /** A room whose body two people cut the same words of unseen, which sets its mark, and then compacted where `compact`. */
  async function marked(compact: boolean) {
    const t = await opened([], false, { body: LINES });
    const body = () => t.room.body.ydoc;
    const cuts = [81, 82].map((client) => updateOf(body(), (f) => textAt(f, 0).delete(4, 8), client));
    for (const [i, cut] of cuts.entries()) assert.ok((await taken(t, edit({ sub: i + 1, from: i + 1, parts: [bodyPart(cut)] }), [[1, 1], [2, 1]])).taken.ok);
    assert.notEqual(t.door.markOf(CAMPAIGN, PAGE, "body"), null);
    if (compact) compacted(t.room, "h-body-2", 2 ** 28 + 77);
    const part = (update: Uint8Array) => ({ doc: "body", history: t.room.body.history, update });
    /** DM 1's copy as it stands now, whose **Make secret** of the body's third block, its own paste, goes as a copy's edit. */
    const copy = () => {
      const secret = t.room.secrets.get(B)!.ydoc;
      const [mine, hers] = [tabOf(body(), 60), tabOf(secret, 61)];
      const base = new Map([["body", Y.encodeSnapshot(Y.snapshot(mine))], [B, Y.encodeSnapshot(Y.snapshot(hers))]]);
      const removal = updateOf(mine, (f) => f.delete(2, 1), 62);
      const gain = written(hers, page(p(words("Vault")), p(words("Keep me"))), 63);
      const own = new Map([["body", Y.encodeSnapshot(Y.createSnapshot(Y.decodeUpdate(removal).ds, new Map([[62, 0]])))], [B, Y.encodeSnapshot(Y.createSnapshot(Y.createDeleteSet(), new Map([[63, 0]])))]]);
      return edit({ sub: 9, from: 9, copy: { rev: 1, base, own }, parts: [part(removal), { doc: B, history: "h-b", update: gain }] });
    };
    return { t, part, copy };
  }

  test("answers stale for an action on one copy of the words two people moved, with a compaction between the cuts and the second paste as without one", async () => {
    for (const compact of [false, true]) {
      const { t, part, copy } = await marked(compact);
      const action = copy();
      // DM 2 pastes the words they cut into another block, which DM 1's copy never saw.
      const paste = updateOf(t.room.body.ydoc, (f) => textAt(f, 1).insert(3, " Keep me"), 70);
      assert.ok((await taken(t, edit({ sub: 2, from: 2, seen: 1, last: 1, parts: [part(paste)] }), [[1, 2], [2, 2]])).taken.ok);
      const mark = t.door.markOf(CAMPAIGN, PAGE, "body")!;
      assert.deepEqual([mark.history, mark.relay], [t.room.body.history, new Map([[1, 2], [2, 2]])], "the paste moved the mark");
      const checked = await t.door.check(CAMPAIGN, PAGE, action);
      assert.ok(checked.ok, JSON.stringify(checked));
      assert.deepEqual(await t.door.finish(checked.ticket, NONE), { ok: false, refused: { why: "stale" } }, compact ? "compacted" : "not compacted");
      await t.rooms.stop();
    }
  });

  test("passes the action of a copy opened after the compaction, a label the room wrote since or not, and carries the mark over to the document's new history with its relay's numbers", async () => {
    const { t, copy } = await marked(true);
    const before = t.door.markOf(CAMPAIGN, PAGE, "body")!;
    assert.equal(before.history, "h-body");
    const action = copy();
    // A write of the room's own in another block, as a label's, which the copy does not hold.
    Y.applyUpdate(t.room.body.ydoc, updateOf(t.room.body.ydoc, (f) => textAt(f, 1).insert(0, "R"), t.room.client));
    const { ticket, finished } = await through(t, action);
    assert.ok(finished.ok, JSON.stringify(finished));
    assert.deepEqual(finished.action, { takes: ["body"], deletes: [] });
    assert.deepEqual(t.door.markOf(CAMPAIGN, PAGE, "body"), { history: "h-body-2", sv: new Map(), relay: before.relay });
    t.door.drop(ticket);
    await t.rooms.stop();
  });
});

/** The page's secrets among `reads`, in the order the room gives every viewer, by their gap in its body and their place there. */
function seenBy(room: Room, reads: ReadonlySet<string>): string[] {
  const at = (id: string) => indexIn(room.body.ydoc, room.secrets.get(id)!.anchor)!;
  return [...room.secrets.keys()].filter((id) => reads.has(id)).sort((a, b) => at(a) - at(b) || room.secrets.get(a)!.place - room.secrets.get(b)!.place);
}

describe("the order of the secrets at one gap (Appendix L step 4, STORE-FABLE-9)", () => {
  const C = "00000000-0000-4000-8000-00000000000c";
  const D = "00000000-0000-4000-8000-00000000000d";
  const U = "00000000-0000-4000-8000-0000000000aa";
  const names = new Map([[A, "A"], [B, "B"], [C, "C"], [D, "D"], [U, "U"]]);
  const spell = (ids: readonly string[]) => ids.map((id) => names.get(id)).join(" ");
  const READS = new Set([A, B, C, D]);
  const BODY = page(p(words("Ferry")), p(words("Dock")));

  /** One edit through the door on a page whose secrets stand at `stand`, and all its sender is told of it or sees after. */
  async function told(stand: ReadonlyArray<readonly [string, number]>, moves: ReadonlyArray<readonly [id: string, at: number]>, order: readonly string[]) {
    const t = await opened([], false, { body: BODY, stand });
    const at = new Map(anchorsIn(t.room.body.ydoc, moves.map(([id, to]) => ({ id, at: to }))));
    const done = await taken(t, edit({ reads: READS, move: moves.map(([id]) => ({ id, anchor: at.get(id)! })), order }), [[1, 1]]);
    assert.ok(done.taken.ok && done.finished.ok);
    const out = { finished: done.finished, taken: done.taken, order: spell(seenBy(t.room, READS)), whole: spell(seenBy(t.room, new Set(names.keys()))) };
    await t.rooms.stop();
    return out;
  }

  test("keeps a secret dragged above another at its gap, answers it moved, and numbers the places from the room's whole order", async () => {
    const made = await told([[B, 1], [A, 1]], [[A, 1], [B, 1]], [A, B]);
    assert.equal(made.order, "A B");
    assert.equal(made.finished.nothing, false);
    assert.deepEqual(made.taken.moved.map((m) => m.id), [A, B]);
    // The unread secret at that gap keeps its place before or after them, and only the room's own order holds it.
    const beside = await told([[B, 1], [U, 1], [A, 1]], [[A, 1], [B, 1]], [A, B]);
    assert.equal(beside.order, "A B");
    assert.equal(beside.whole, "U A B");
  });

  test("puts a secret dropped at another gap where it was dropped there, at its top, between two and at its bottom", async () => {
    for (const order of [[C, A, B], [A, C, B], [A, B, C]]) {
      const made = await told([[A, 1], [U, 1], [B, 1], [C, 2]], [[C, 1]], order);
      assert.equal(made.order, spell(order));
      assert.deepEqual(made.taken.moved.map((m) => m.id), [C]);
    }
  });

  test("puts an added secret where its order has it among those at its gap", async () => {
    const fresh = C;
    for (const [order, expected] of [[[fresh, A, B], "C A B"], [[A, fresh, B], "A C B"], [[A, B, fresh], "A B C"]] as const) {
      const t = await opened([], false, { body: BODY, stand: [[A, 1], [B, 1]] });
      const checked = await t.door.check(CAMPAIGN, PAGE, edit({ reads: READS, add: [{ id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state: stateOf("New") }], order }));
      assert.ok(checked.ok, JSON.stringify(checked));
      assert.equal(spell(checked.order.slice(1)), expected);
      t.door.drop(checked.ticket);
      await t.rooms.stop();
    }
  });

  test("changes nothing for a move to the gap its secret stands at in the order its sender sees, a move sent again among them, whatever the bytes of its anchor", async () => {
    const t = await opened([], false, { body: BODY, stand: [[A, 1], [B, 1]] });
    const held = t.room.secrets.get(A)!.anchor;
    // The gap named from the block after it, which the room's own anchor names from the block before.
    const other = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(t.room.body.ydoc.getXmlFragment(BODY_FRAGMENT), 1, 0));
    for (const anchor of [held, other]) {
      const done = await taken(t, edit({ order: [A, B], reads: READS, move: [{ id: A, anchor }] }), [[1, 1]]);
      assert.ok(done.finished.ok && done.finished.nothing);
      assert.deepEqual(done.taken, { ok: true, emitted: [], moved: [] });
    }
    assert.deepEqual(t.room.secrets.get(A)!.anchor, held);
    await t.rooms.stop();
  });

  test("tells its sender nothing of a secret at the gap it does not read: every answer and the order it sees are the same as without it", async () => {
    const at1 = (...ids: string[]) => ids.map((id) => [id, 1] as const);
    for (const [what, stand, moves, order, changes] of [
      ["a move sent again after someone added U before A's end", at1(A, U), [A], [A], false],
      ["a move in the order its sender sees already", at1(A, U, B), [A], [A, B], false],
      ["a move whose order names the unread U, above A", at1(A, U), [A], [U, A], false],
      ["a move whose order names the unread U among others", at1(B, D, C, A, U), [A], [B, U, A, C, D], true],
      ["a reorder around U", at1(A, U, B), [A, B], [B, A], true],
    ] as const) {
      const sent = moves.map((id) => [id, 1] as const);
      const withU = await told(stand, sent, order);
      const without = await told(stand.filter(([id]) => id !== U), sent, order);
      const { whole: _w, ...told1 } = withU;
      const { whole: _o, ...told2 } = without;
      assert.deepEqual(told1, told2, what);
      assert.equal(withU.finished.nothing, !changes, what);
    }
  });

  test("reads the gaps in the body the edit leaves, so a block put in above two secrets moves neither, and one put between a block and its secret does", async () => {
    const t = await opened([], false, { body: BODY, stand: [[A, 1], [B, 1]] });
    const body = t.room.body.ydoc;
    const above = written(body, page(p(words("Top")), p(words("Ferry")), p(words("Dock"))));
    const first = await t.door.check(CAMPAIGN, PAGE, edit({ order: [A, B], reads: READS, parts: [bodyPart(above)], move: [{ id: A, anchor: t.room.secrets.get(A)!.anchor }] }));
    assert.ok(first.ok);
    assert.deepEqual(spell(first.order.slice(1)), "A B");
    t.door.drop(first.ticket);
    // Enter after "Ferry", before A: A goes after the new block, and B stays where it stood.
    const tab = tabOf(body, 77);
    const sv = Y.encodeStateVector(tab);
    const line = new Y.XmlElement("paragraph");
    line.insert(0, [new Y.XmlText("New")]);
    tab.getXmlFragment(BODY_FRAGMENT).insert(1, [line]);
    const enter = Y.encodeStateAsUpdate(tab, sv);
    const after = anchorsIn(tab, [{ id: A, at: 2 }]).get(A)!;
    tab.destroy();
    const second = await t.door.check(CAMPAIGN, PAGE, edit({ order: [B, A], reads: READS, parts: [bodyPart(enter)], move: [{ id: A, anchor: after }] }));
    assert.ok(second.ok, JSON.stringify(second));
    assert.equal(spell(second.order.slice(1)), "B A");
    t.door.drop(second.ticket);
    await t.rooms.stop();
  });
});

describe("the structs and ranges one document's updates bring into one scratch", () => {
  test("answers too_big with history for one struct or one range past its limit, before any scratch is made, and goes on at each limit", async () => {
    const t = await opened();
    const part = (update: Uint8Array) => edit({ parts: [bodyPart(update)] });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, part(rangesOnly(SCRATCH_RANGES_MAX + 1))), { ok: false, refused: { why: "too_big", part: "history" } });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, part(rangesOnly(SCRATCH_RANGES_MAX))), { ok: false, refused: { why: "stale", waiting: true } }, "at the limit the scratch is made, and waits for the deleted items");
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, part(valuesOnly(SCRATCH_STRUCTS_MAX + 1))), { ok: false, refused: { why: "too_big", part: "history" } });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, part(valuesOnly(SCRATCH_STRUCTS_MAX))), { ok: false, refused: { why: "invalid" } }, "at the limit the walk meets the root of its own");
    // A new secret's first state is counted by itself.
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const add = (state: Uint8Array) => edit({ order: [B, fresh], add: [{ id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, state }] });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, add(valuesOnly(SCRATCH_STRUCTS_MAX + 1))), { ok: false, refused: { why: "too_big", part: "history" } });
    assert.equal(t.door.held, 0);
    await t.rooms.stop();
  });

  test("holds a live edit's and a copy's `own` to the ranges of a scratch and a copy's `base` to more, each document by itself, and goes on at each limit", async () => {
    const t = await opened();
    const parts = [bodyPart(updateOf(t.room.body.ydoc, typing(0, "a"))), { doc: B, history: "h-b", update: updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "b")) }];
    const both = (bytes: Uint8Array, secret = bytes) => new Map([["body", bytes], [B, secret]]);
    const few = snapshotOfRanges(1);
    const [own, base] = [snapshotOfRanges(SCRATCH_RANGES_MAX), snapshotOfRanges(BASE_RANGES_MAX)];
    const copy = (more: Partial<CopyBy>) => edit({ parts, copy: { rev: 1, base: both(few), own: both(few), ...more } });
    for (const [what, sent] of [
      ["a live edit's own", edit({ parts, own: both(few, snapshotOfRanges(SCRATCH_RANGES_MAX + 1)) })],
      ["a copy's own", copy({ own: both(few, snapshotOfRanges(SCRATCH_RANGES_MAX + 1)) })],
      ["a copy's base", copy({ base: both(few, snapshotOfRanges(BASE_RANGES_MAX + 1)) })],
    ] as const) {
      assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, sent), { ok: false, refused: { why: "too_big", part: "history" } }, what);
    }
    for (const sent of [edit({ parts, own: both(own) }), copy({ own: both(own), base: both(base) })]) {
      const { ticket, finished } = await through(t, sent);
      assert.ok(finished.ok, JSON.stringify(finished));
      t.door.drop(ticket);
    }
    // The bound tells nothing of a secret its sender does not read.
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, { ...copy({ base: both(few, snapshotOfRanges(BASE_RANGES_MAX + 1)) }), reads: new Set() }), { ok: false, refused: { why: "gone", doc: B } });
    await t.rooms.stop();
  });

  test("passes the densest honest case, every other struct taken out of a document holding as many as the densest one at its bound", async () => {
    // Compaction's bound over the densest body that passes the check, whose build holds 19,937 structs (Appendix F).
    const densest = 2 * 19_937 + 128;
    const t = await opened([], false, { body: page(p(words("ab"))) });
    const body = t.room.body.ydoc;
    // Letters typed one at a time at the line's start, each a struct of its own, up to the densest document at its bound.
    const writer = tabOf(body, 100);
    const sv = Y.encodeStateVector(writer);
    const text = (writer.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const more = densest - heldStructs(body);
    for (let i = 0; i < more; i++) text.insert(0, "x");
    Y.applyUpdate(body, Y.encodeStateAsUpdate(writer, sv));
    writer.destroy();
    assert.equal(heldStructs(body), densest);
    const cut = tabOf(body, 101);
    const before = Y.encodeStateVector(cut);
    const line = (cut.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    cut.transact(() => {
      for (let i = Math.floor((line.length - 1) / 2); i >= 0; i--) line.delete(2 * i, 1);
    });
    const update = Y.encodeStateAsUpdate(cut, before);
    cut.destroy();
    const counted = countUpdate(update, Number.MAX_SAFE_INTEGER);
    assert.ok(counted.ok && counted.ranges > 20_000 && counted.ranges <= SCRATCH_RANGES_MAX, JSON.stringify(counted));
    const { ticket, finished } = await through(t, edit({ parts: [bodyPart(update)] }));
    assert.ok(finished.ok, JSON.stringify(finished));
    t.door.drop(ticket);
    await t.rooms.stop();
  });

  test("passes the longest offline session the note counts, 90,000 letters typed in runs of 40 with one in ten deleted", async () => {
    const t = await opened([], false, { body: page(...Array.from({ length: 20 }, (_, i) => p(words(`Line ${i} of the page as it stood`)))) });
    const tab = tabOf(t.room.body.ydoc, 102);
    const sv = Y.encodeStateVector(tab);
    const fragment = tab.getXmlFragment(BODY_FRAGMENT);
    // mulberry32, so the session is the same at each run.
    let seed = 1;
    const rnd = (n: number) => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let x = seed;
      x = Math.imul(x ^ (x >>> 15), x | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return Math.floor((((x ^ (x >>> 14)) >>> 0) / 2 ** 32) * n);
    };
    for (let typed = 0; typed < 90_000; ) {
      const line = (fragment.get(rnd(fragment.length)) as Y.XmlElement).get(0) as Y.XmlText;
      let at = rnd(line.length + 1);
      for (let k = 0; k < 40 && typed < 90_000; k++, typed++) {
        line.insert(at++, "abcdefghij"[typed % 10]!);
        if (rnd(10) === 0) {
          line.delete(at - 1 - rnd(Math.min(at, 5)), 1);
          at--;
        }
      }
    }
    const update = Y.encodeStateAsUpdate(tab, sv);
    tab.destroy();
    const counted = countUpdate(update, Number.MAX_SAFE_INTEGER);
    assert.ok(counted.ok && counted.structs < SCRATCH_STRUCTS_MAX && counted.ranges < SCRATCH_RANGES_MAX, JSON.stringify(counted));
    const { ticket, finished } = await through(t, edit({ parts: [bodyPart(update)] }));
    assert.ok(finished.ok, JSON.stringify(finished));
    t.door.drop(ticket);
    await t.rooms.stop();
  });
});

describe("an edit's new images (section 5.8, FABLE-8)", () => {
  const image = (asset: string): J => ({ type: "image", attrs: { asset, alt: "" } });
  const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
  const B = "6c1f8f3d-2e4b-4d9f-8a32-8b7c6d5e4f30";
  const facts = (images: number) => ({ bytes: 0, reach: 0, mentions: new Set<string>(), pageLinks: new Set<string>(), images });
  const withA = page(p(words("x")), ul(li(p(words("one")), image(A))));
  const withB = page(p(words("x")), ul(li(p(words("one")), image(A), image(B))));

  test("names a part that gains an image the room's document did not hold, and walks each JSON only where its count says an image stands", () => {
    assert.equal(gainsImage({ json: withB, facts: facts(2) }, { json: withA, facts: facts(1) }), true);
    assert.equal(gainsImage({ json: withA, facts: facts(1) }, { json: withA, facts: facts(1) }), false);
    // The counts rule: a part whose count holds none is not walked, and a room's whose count holds none is not either.
    assert.equal(gainsImage({ json: withB, facts: facts(0) }, null), false, "the part's walk skipped");
    assert.equal(gainsImage({ json: withA, facts: facts(1) }, { json: withA, facts: facts(0) }), true, "the room's walk skipped");
  });

  test("looks at the running clock for each node it walks, and at none where it walks nothing", (t) => {
    let now = 0;
    useReadings({ cpu: () => (now += 10), wall: () => (now += 10) });
    t.after(() => useReadings(null));
    assert.throws(() => clocked(new ApplyClock(5), () => gainsImage({ json: withA, facts: facts(1) }, null)), ApplyPastClock);
    assert.doesNotThrow(() => clocked(new ApplyClock(5), () => gainsImage({ json: withA, facts: facts(0) }, { json: withA, facts: facts(1) })));
  });
});
