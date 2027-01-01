import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { liveDoc } from "#shared/live/liveDoc.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument } from "../pages/secrets.ts";
import { EditDoor, type EditIn } from "./door.ts";
import { Executors } from "./executor.ts";
import { Rooms, type Loaded, type Room, type RoomSecret } from "./rooms.ts";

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

/** A room of body "Ferry" and secret B holding "Vault", with `deleted` among the page's deleted secrets. */
async function opened(deleted: readonly string[] = [], refused = false) {
  const rooms = new Rooms({
    load: async (_c, _a, page): Promise<Loaded> => {
      const body = buildDocument(doc("Ferry"), 2 ** 28 + 1);
      const secret = buildDocument(doc("Vault"), 2 ** 28 + 2);
      const b: RoomSecret = { ydoc: secret, history: "h-b", storedSv: Y.encodeStateVector(secret), anchor: anchorsIn(body, [{ id: B, at: 1 }]).get(B)!, place: 0 };
      const room: Room = { campaign: CAMPAIGN, page, loader: "a1", client: 2 ** 28 + 9, owner: null, body: { ydoc: body, history: "h-body", storedSv: Y.encodeStateVector(body) }, secrets: new Map([[B, b]]), handles: new Map(), deleted: new Set(deleted) };
      return { room, changed: new Set(), rev: 1 };
    },
    executors: new Executors(),
    log: { warn: () => undefined, error: () => undefined },
    ...(refused ? { store: async () => ({ refused: "page_space" as const }) } : {}),
    quietMs: 1,
    firstMs: 1,
  });
  const loaded = await rooms.open(CAMPAIGN, "a1", PAGE);
  assert.ok("room" in loaded);
  const errors: string[] = [];
  const door = new EditDoor({ rooms, log: { error: (_f, msg) => errors.push(msg) } });
  return { rooms, room: loaded.room, door, errors };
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

/** A live edit with nothing but what `more` gives. */
function edit(more: Partial<EditIn> = {}): EditIn {
  return { n: 1, sub: 1, from: 1, seen: 0, copy: null, own: new Map(), typed: false, parts: [], links: {}, add: [], delete: [], move: [], reads: new Set([B]), ...more };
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
    const moved = await t.door.check(CAMPAIGN, PAGE, edit({ add: [{ id: A, anchor: anchorsIn(t.room.body.ydoc, [{ id: A, at: 0 }]).get(A)!, order: [A, B], state: stateOf("Harbor", true) }], parts: [{ doc: "body", history: "h-body", update: body }] }));
    assert.deepEqual(moved, { ok: false, refused: { why: "gone", doc: A } });
    // The adds come right after the mode, before any part's history (EDIT-FABLE-79).
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ add: [{ id: A, anchor: anchorsIn(t.room.body.ydoc, [{ id: A, at: 0 }]).get(A)!, order: [A, B], state: stateOf("Harbor") }], parts: [{ doc: "body", history: "h-old", update: body }] })), { ok: false, refused: { why: "gone", doc: A } });
    // The add of A with a corrected typo beside a letter typed in the body, and the body alone after.
    const q = updateOf(t.room.body.ydoc, typing(5, "q"));
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ add: [{ id: A, anchor: anchorsIn(t.room.body.ydoc, [{ id: A, at: 0 }]).get(A)!, order: [A, B], state: stateOf("Harbxr") }], parts: [{ doc: "body", history: "h-body", update: q }] })), { ok: false, refused: { why: "gone", doc: A } });
    const alone = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: "body", history: "h-body", update: q }] }));
    assert.ok(alone.ok, JSON.stringify(alone));
    assert.deepEqual(alone.changed, [{ doc: "body", json: doc("Ferryq") }], "the letter typed in the body goes on");
    t.door.drop(alone.ticket);
    // A block dragged into a deleted secret leaves the body as it was.
    const dock = updateOf(t.room.body.ydoc, (f) => f.delete(0, 1));
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ add: [{ id: A, anchor: anchorsIn(t.room.body.ydoc, [{ id: A, at: 0 }]).get(A)!, order: [A, B], state: stateOf("Ferry") }], parts: [{ doc: "body", history: "h-body", update: dock }] })), { ok: false, refused: { why: "gone", doc: A } });
    assert.deepEqual(Y.encodeStateAsUpdate(t.room.body.ydoc), before, "nothing applied");
    assert.equal(t.door.held, 0, "no ticket kept for a refusal");
    await t.rooms.stop();
  });

  test("applies nothing of an edit whose `add` names a secret the page holds, `stale` of the waiting kind for one the sender reads and `gone` for one it does not, in every order found (EDIT-FABLE-81)", async () => {
    const t = await opened();
    const body = updateOf(t.room.body.ydoc, typing(0, "Harbor "));
    const add = { id: B, anchor: t.room.secrets.get(B)!.anchor, order: [B], state: stateOf("Vault words") };
    // Two tabs with different words both bring B back as an add after a restart.
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ add: [add], parts: [{ doc: "body", history: "h-body", update: body }] })), { ok: false, refused: { why: "stale", waiting: true } });
    // A secret that landed: an add alone of one the page holds.
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ add: [add] })), { ok: false, refused: { why: "stale", waiting: true } });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ add: [add], reads: new Set() })), { ok: false, refused: { why: "gone", doc: B } }, "nothing tells a Player the secret exists");
    await t.rooms.stop();
  });

  test("checks each part: of a secret the edit adds `invalid`, of a document never on the page `gone`, of a deleted secret or under another history `stale`", async () => {
    const t = await opened([A]);
    const secret = updateOf(t.room.secrets.get(B)!.ydoc, typing(0, "x"));
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const anchor = anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 0 }]).get(fresh)!;
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ add: [{ id: fresh, anchor, order: [fresh, B], state: stateOf("New") }], parts: [{ doc: fresh, history: "h", update: secret }] })), { ok: false, refused: { why: "invalid" } });
    const never = "00000000-0000-4000-8000-0000000000ee";
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: never, history: "h", update: secret }] })), { ok: false, refused: { why: "gone", doc: never } });
    // A part of the deleted A, stored.
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: A, history: "h-a", update: secret }] })), { ok: false, refused: { why: "stale" } });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: B, history: "h-other", update: secret }] })), { ok: false, refused: { why: "stale" } });
    assert.deepEqual(await t.door.check(CAMPAIGN, PAGE, edit({ delete: [never] })), { ok: false, refused: { why: "gone", doc: never } });
    const gone = await t.door.check(CAMPAIGN, PAGE, edit({ delete: [A], move: [{ id: A, anchor, order: [A, B] }] }));
    assert.ok(gone.ok, JSON.stringify(gone));
    assert.deepEqual(gone.removed, [A, A], "a delete or move of a deleted secret is left out, its removal sent");
    assert.equal(gone.nothing, true);
    t.door.drop(gone.ticket);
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
    const add = (anchor: Uint8Array) => edit({ add: [{ id: fresh, anchor, order: [fresh, B], state: stateOf("New") }] });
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
    t.rooms.accepted(t.room, { account: "a1", tab: "t1", n: 1, at: "2026-12-31 10:00:00+00", docs: new Map([["body", { urgent: true }]]) });
    const end = Date.now() + 1_000;
    while (t.rooms.refused(CAMPAIGN, PAGE).get("body") !== "page_space") {
      if (Date.now() > end) throw new Error("no refused store");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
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

  test("keeps the scratches under a ticket, with the JSON of each part the edit changes in page order and the handle kinds of the rest, until it is dropped", async () => {
    const t = await opened();
    const fresh = "00000000-0000-4000-8000-0000000000ff";
    const checked = await t.door.check(
      CAMPAIGN,
      PAGE,
      edit({ parts: [{ doc: "body", history: "h-body", update: updateOf(t.room.body.ydoc, typing(5, " boat")) }], add: [{ id: fresh, anchor: anchorsIn(t.room.body.ydoc, [{ id: fresh, at: 0 }]).get(fresh)!, order: [fresh, B], state: stateOf("New") }] }),
    );
    assert.ok(checked.ok, JSON.stringify(checked));
    assert.deepEqual(checked.changed, [
      { doc: "body", json: doc("Ferry boat") },
      { doc: fresh, json: doc("New") },
    ]);
    assert.deepEqual(checked.order, ["body", fresh, B], "the added secret before B, at the index its anchor names");
    assert.deepEqual([...checked.unchanged.keys()], [B]);
    assert.equal(checked.nothing, false);
    assert.equal(t.door.held, 1);
    t.door.drop(checked.ticket);
    assert.equal(t.door.held, 0);
    const same = await t.door.check(CAMPAIGN, PAGE, edit({ parts: [{ doc: "body", history: "h-body", update: Uint8Array.of(0, 0) }] }));
    assert.ok(same.ok && same.nothing, "an edit that changes nothing says so");
    t.door.drop(same.ticket);
    await t.rooms.stop();
  });
});
