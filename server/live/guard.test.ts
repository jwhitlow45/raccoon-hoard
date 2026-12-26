import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Y from "yjs";
import { secretAction, type DeleteSet } from "#shared/live/secretAction.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { actionBlocks, actionRecord, checkCopy, GuardRecords, mergeRanges, namesOf, NAME_BYTES, RANGE_BYTES, readersKept, RECORD_BYTES, RECORD_MS, RECORDS_MAX_BYTES, touchedBlocks, type RelayRecord } from "./guard.ts";
import { makeScratch, type Scratch } from "./scratch.ts";

/** The merge-loss guard (docs/design/m5-coediting.md, section 5.5 and Appendix L step 6). */

const ROOM_CLIENT = 2 ** 30;
const SECRET = "33333333-3333-4333-8333-333333333333";
const [A, B] = [1, 2];

const para = (text: string) => {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  return p;
};
const fragmentOf = (doc: Y.Doc) => doc.getXmlFragment(BODY_FRAGMENT);
const textOf = (doc: Y.Doc, i: number) => (fragmentOf(doc).get(i) as Y.XmlElement).get(0) as Y.XmlText;

function seeded(...texts: string[]): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = 7;
  fragmentOf(doc).insert(0, texts.map(para));
  return doc;
}

function tabOf(room: Y.Doc, client: number): Y.Doc {
  const doc = new Y.Doc({ gc: false });
  doc.clientID = client;
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(room));
  return doc;
}

/** A change made in a tab, as its binding sends it: the transaction's own structs and deletions alone. */
function change(doc: Y.Doc, fn: () => void): Uint8Array {
  let out: Uint8Array | null = null;
  const take = (u: Uint8Array) => (out = u);
  doc.on("update", take);
  doc.transact(fn);
  doc.off("update", take);
  assert.ok(out !== null);
  return out;
}

function scratchOf(room: Y.Doc, update: Uint8Array): Scratch {
  const made = makeScratch(Y.encodeStateAsUpdate(room), update, ROOM_CLIENT);
  assert.ok(made.ok);
  return made.scratch;
}

/** **Make secret** of the body's block `i` in a tab: the body deletes it and the secret gains a copy. */
function makeSecret(body: Y.Doc, secret: Y.Doc, i: number): { body: Uint8Array; secret: Uint8Array } {
  const text = textOf(body, i).toString();
  return { body: change(body, () => fragmentOf(body).delete(i, 1)), secret: change(secret, () => fragmentOf(secret).insert(fragmentOf(secret).length, [para(text)])) };
}

/** The action an edit of the body and a secret is, read on its scratches as the executor reads it. */
function actionOf(rooms: { body: Y.Doc; secret: Y.Doc }, updates: { body: Uint8Array; secret: Uint8Array }) {
  const body = scratchOf(rooms.body, updates.body);
  const secret = scratchOf(rooms.secret, updates.secret);
  const action = secretAction(
    [
      { doc: "body", fragment: body.fragment, deletions: Y.decodeUpdate(updates.body).ds, gains: Y.decodeUpdate(updates.body).structs.length > 0 },
      { doc: SECRET, fragment: secret.fragment, deletions: Y.decodeUpdate(updates.secret).ds, gains: Y.decodeUpdate(updates.secret).structs.length > 0 },
    ],
    [],
    [],
  );
  assert.ok(action !== null);
  return { action, body, secret };
}

describe("the records", () => {
  test("are charged 64 bytes a record, 8 a number, document, block or secret, and 16 a range", () => {
    const records = new GuardRecords(() => 0);
    records.record({ from: A, numbers: [[A, 1], [B, 1]], blocks: new Map([["body", [{ client: 1, clock: 0 }, { client: 1, clock: 5 }]]]) });
    assert.equal(records.bytes, RECORD_BYTES + NAME_BYTES * 2 + NAME_BYTES * 3);
    records.record({ from: A, numbers: [[A, 2]], blocks: new Map(), action: { took: new Map([["body", [{ client: 1, clock: 0, len: 3 }, { client: 1, clock: 3, len: 2 }, { client: 9, clock: 0, len: 1 }]]]), secrets: [SECRET] } });
    assert.equal(records.bytes, RECORD_BYTES + NAME_BYTES * 5 + RECORD_BYTES + NAME_BYTES + RANGE_BYTES * 2 + NAME_BYTES, "adjacent ranges join");
  });

  test("live 2 minutes, after which an edit that had not seen them waits, and a quiet page refuses nothing", () => {
    let now = 0;
    const records = new GuardRecords(() => now);
    records.meet(B, 0);
    records.record({ from: A, numbers: [[B, 1]], blocks: new Map() });
    const edit = { sub: B, seen: 0, last: 1, from: B, names: new Map(), action: null };
    assert.equal(records.checkLive(edit), "pass");
    now = RECORD_MS + 1;
    assert.equal(records.bytes, 0);
    assert.equal(records.checkLive(edit), "waiting");
    assert.equal(records.checkLive({ ...edit, seen: 1 }), "pass", "it had seen every relay");
    const fresh = new GuardRecords(() => 0);
    assert.equal(fresh.checkLive({ ...edit, seen: 3, last: 3 }), "pass", "a room loaded since, with no relay above seen");
    assert.equal(fresh.checkLive({ ...edit, seen: 2, last: 3 }), "waiting", "a relay before the load");
  });

  test("hold at most 128 KiB a room, the oldest going first, and a record past it alone is lost at once", () => {
    const records = new GuardRecords(() => 0);
    records.meet(B, 0);
    const blocks = Array.from({ length: 100 }, (_, i) => ({ client: 1, clock: i }));
    const each = RECORD_BYTES + NAME_BYTES + NAME_BYTES * 101;
    let n = 0;
    while ((n + 1) * each <= RECORDS_MAX_BYTES) records.record({ from: A, numbers: [[B, ++n]], blocks: new Map([["body", blocks]]) });
    assert.equal(records.bytes, n * each);
    const edit = { sub: B, seen: 0, last: n, from: B, names: new Map(), action: null };
    assert.equal(records.checkLive(edit), "pass");
    records.record({ from: A, numbers: [[B, ++n]], blocks: new Map([["body", blocks]]) });
    assert.ok(records.bytes <= RECORDS_MAX_BYTES);
    assert.equal(records.checkLive({ ...edit, last: n }), "waiting", "the first relay's record went");
    assert.equal(records.checkLive({ ...edit, seen: 1, last: n }), "pass");
    const huge: RelayRecord = { from: A, numbers: [[B, ++n]], blocks: new Map(), action: { took: new Map([["body", Array.from({ length: RECORDS_MAX_BYTES / RANGE_BYTES }, (_, i) => ({ client: 1, clock: 2 * i, len: 1 }))]]), secrets: [] } };
    const before = records.bytes;
    records.record(huge);
    assert.equal(records.bytes, before, "the other records stay");
    assert.equal(records.checkLive({ ...edit, seen: n - 1, last: n }), "waiting");
  });
});

test("a record holding a value past 32 bits is lost, never wrapped into another, and its relays wait (LIVE-ASTRA-02)", () => {
  const records = new GuardRecords(() => 0);
  records.meet(B, 0);
  const edit = { sub: B, seen: 0, last: 1, from: B, names: new Map(), action: null };
  const wraps: RelayRecord[] = [
    { from: A, numbers: [[B, 1]], blocks: new Map([["body", [{ client: 2 ** 32 + 1, clock: 0 }]]]) },
    { from: A, numbers: [[B, 1]], blocks: new Map([["body", [{ client: 1, clock: 2 ** 32 }]]]) },
    { from: 2 ** 32 + B, numbers: [[B, 1]], blocks: new Map() },
    { from: A, numbers: [[B, 1]], blocks: new Map(), action: { took: new Map([["body", [{ client: 1, clock: 0, len: 2 ** 32 }]]]), secrets: [] } },
  ];
  for (const relay of wraps) {
    const fresh = new GuardRecords(() => 0);
    fresh.meet(B, 0);
    fresh.record(relay);
    assert.equal(fresh.bytes, 0);
    assert.equal(fresh.checkLive(edit), "waiting");
    assert.equal(fresh.checkLive({ ...edit, seen: 1 }), "pass");
  }
  records.record({ from: A, numbers: [[B, 2 ** 32 + 1]], blocks: new Map() });
  assert.equal(records.bytes, 0);
  assert.equal(records.checkLive({ ...edit, seen: 1, last: 2 ** 32 + 1 }), "waiting", "a number past 32 bits is not read as 1");
});

test("a document's name goes with the last record naming it, and its index then names another (LIVE-ASTRA-07)", () => {
  let now = 0;
  const records = new GuardRecords(() => now);
  records.meet(B, 0);
  const [s1, s2, s3] = ["22222222-2222-4222-8222-222222222221", "22222222-2222-4222-8222-222222222222", "22222222-2222-4222-8222-222222222223"];
  const block = { client: 1, clock: 0 };
  records.record({ from: A, numbers: [[B, 1]], blocks: new Map([["body", [block]], [s1, [block]]]), action: { took: new Map([["body", [{ client: 1, clock: 0, len: 2 }, { client: 1, clock: 5, len: 1 }]], [s3, []]]), secrets: [s1] } });
  assert.equal(records.names, 2, "a document the action took no range from is not named");
  now = 1000;
  records.record({ from: A, numbers: [[B, 2]], blocks: new Map([["body", [block]]]) });
  assert.equal(records.names, 2);
  now = RECORD_MS + 500;
  assert.equal(records.names, 1, "the first record went, and with it the secret only it named");
  const huge: RelayRecord = { from: A, numbers: [[B, 3]], blocks: new Map([[s3, [block]]]), action: { took: new Map([[s3, Array.from({ length: RECORDS_MAX_BYTES / RANGE_BYTES }, (_, i) => ({ client: 1, clock: 2 * i, len: 1 }))]]), secrets: [] } };
  records.record(huge);
  records.record({ from: A, numbers: [[B, 4]], blocks: new Map([[s3, [{ client: 2 ** 32, clock: 0 }]]]) });
  assert.equal(records.names, 1, "a lost record keeps no name");
  records.record({ from: A, numbers: [[B, 5]], blocks: new Map([[s2, [block]]]) });
  assert.equal(records.names, 2);
  const edit = { sub: B, seen: 4, last: 5, from: B, names: new Map(), action: { taken: new Map(), blocks: new Map(), secrets: [s1] } };
  assert.equal(records.checkLive(edit), "pass", "the freed index now names s2, not s1");
  assert.equal(records.checkLive({ ...edit, action: { ...edit.action, secrets: [s2] } }), "stale");
  assert.equal(records.slots, 2, "each freed index named the next new document");
  now = 2 * RECORD_MS + 2000;
  assert.equal(records.names, 0);
});

describe("a live edit", () => {
  function page() {
    const rooms = { body: seeded("one", "two", "three", "four", "five"), secret: seeded() };
    const a = { body: tabOf(rooms.body, 11), secret: tabOf(rooms.secret, 12) };
    const b = { body: tabOf(rooms.body, 21) };
    const records = new GuardRecords(() => 0);
    records.meet(A, 0);
    records.meet(B, 0);
    return { rooms, a, b, records };
  }

  /** A's **Make secret** of "two", recorded as the room relays it to both subscriptions. */
  function recordAction(p: ReturnType<typeof page>) {
    const updates = makeSecret(p.a.body, p.a.secret, 1);
    const { action, body, secret } = actionOf(p.rooms, updates);
    p.records.record({ from: A, numbers: [[A, 1], [B, 1]], blocks: new Map([["body", touchedBlocks(body, updates.body)], [SECRET, touchedBlocks(secret, updates.secret)]]), action: actionRecord(action) });
    return { updates, action, body };
  }

  test("is stale when it names a block a secret action it had not seen took, by typing, a split or a join, and passes elsewhere or once seen", () => {
    const p = page();
    recordAction(p);
    // Each change from a fresh copy of B's tab, as the room held the page before the action.
    const fromB = (fn: (doc: Y.Doc) => void) => {
      const doc = tabOf(p.rooms.body, 21);
      return change(doc, () => fn(doc));
    };
    const facts = (update: Uint8Array, seen = 0) => ({ sub: B, seen, last: 1, from: B, names: namesOf([{ doc: "body", update }]), action: null });
    const typing = fromB((doc) => textOf(doc, 1).insert(1, "X"));
    assert.equal(p.records.checkLive(facts(typing)), "stale");
    assert.equal(p.records.checkLive(facts(typing, 1)), "pass", "seen");
    const join = fromB((doc) => {
      const text = textOf(doc, 1).toString();
      fragmentOf(doc).delete(1, 1);
      textOf(doc, 0).insert(textOf(doc, 0).length, text);
    });
    assert.equal(p.records.checkLive(facts(join)), "stale");
    const split = fromB((doc) => {
      textOf(doc, 1).delete(1, 2);
      fragmentOf(doc).insert(2, [para("wo")]);
    });
    assert.equal(p.records.checkLive(facts(split)), "stale");
    const elsewhere = fromB((doc) => textOf(doc, 3).insert(1, "X"));
    assert.equal(p.records.checkLive(facts(elsewhere)), "pass");
    assert.equal(p.records.checkLive({ ...facts(typing), from: A, sub: A }), "pass", "a tab's own action is never news to it");
  });

  test("that is a secret action is stale when a relay it had not seen touched a block it takes or one beside it, and passes past them", () => {
    for (const [at, expected] of [
      [1, "stale"],
      [0, "stale"],
      [2, "stale"],
      [4, "pass"],
    ] as const) {
      const p = page();
      const typing = change(p.b.body, () => textOf(p.b.body, at).insert(1, "X"));
      const scratch = scratchOf(p.rooms.body, typing);
      p.records.record({ from: B, numbers: [[A, 1], [B, 1]], blocks: new Map([["body", touchedBlocks(scratch, typing)]]) });
      Y.applyUpdate(p.rooms.body, typing);
      const updates = makeSecret(p.a.body, p.a.secret, 1);
      const { action } = actionOf(p.rooms, updates);
      const answer = p.records.checkLive({ sub: A, seen: 0, last: 1, from: A, names: namesOf([{ doc: "body", update: updates.body }]), action: actionBlocks(action) });
      assert.equal(answer, expected, `typing in block ${at}`);
    }
  });

  test("that is a secret action is stale when a relay it had not seen touched a secret it draws from", () => {
    const p = page();
    p.records.record({ from: B, numbers: [[A, 1]], blocks: new Map([[SECRET, [{ client: 99, clock: 0 }]]]) });
    const action = { taken: new Map(), blocks: new Map(), secrets: [SECRET] };
    assert.equal(p.records.checkLive({ sub: A, seen: 0, last: 1, from: A, names: new Map(), action }), "stale");
    assert.equal(p.records.checkLive({ sub: A, seen: 0, last: 1, from: A, names: new Map(), action: { ...action, secrets: [] } }), "pass");
  });
});

describe("the readers of a move", () => {
  test("must be equal between secrets, never for the body", () => {
    const body = seeded("one");
    const other = "44444444-4444-4444-8444-444444444444";
    const action = { takes: new Map([[SECRET, [fragmentOf(body).get(0) as unknown as Y.Item]]]), deletes: [] };
    const readers = (s: string) => (s === SECRET ? "dm" : "dm,player");
    assert.equal(readersKept(action, [other], readers), false);
    assert.equal(readersKept(action, ["body"], readers), true);
    assert.equal(readersKept(action, [other], () => "dm"), true);
  });
});

describe("a copy's edit", () => {
  /** A room of five blocks, B's offline copy of it with its base, and the deletions B's own changes make. */
  function offline() {
    const room = seeded("one", "two", "three", "four", "five");
    const copy = tabOf(room, 21);
    const base = Y.snapshot(copy);
    const own: DeleteSet[] = [];
    copy.on("afterTransaction", (tr: Y.Transaction) => own.push(tr.deleteSet));
    const a = tabOf(room, 11);
    return { room, copy, base, own: () => Y.mergeDeleteSets(own), a };
  }
  const sendCopy = (o: ReturnType<typeof offline>) => Y.encodeStateAsUpdate(o.copy, Y.encodeStateVector(o.room));

  test("in a document a secret action took from since its rev is stale when it types into a block deleted unseen, and passes elsewhere or before the action", () => {
    const o = offline();
    Y.applyUpdate(o.room, change(o.a, () => fragmentOf(o.a).delete(1, 1)));
    textOf(o.copy, 1).insert(1, "X");
    const part = (secretRev: number) => ({ doc: "body", room: o.room, update: sendCopy(o), base: o.base, own: o.own(), secretRev });
    assert.equal(checkCopy([part(5)], 4, null), "stale");
    assert.equal(checkCopy([part(4)], 4, null), "pass", "no action since its rev");
    const p = offline();
    Y.applyUpdate(p.room, change(p.a, () => fragmentOf(p.a).delete(1, 1)));
    textOf(p.copy, 2).insert(1, "X");
    assert.equal(checkCopy([{ doc: "body", room: p.room, update: sendCopy(p), base: p.base, own: p.own(), secretRev: 5 }], 4, null), "pass");
  });

  test("is stale when its own deletion meets an item the room deleted since, as a join of a taken block does", () => {
    const o = offline();
    Y.applyUpdate(o.room, change(o.a, () => fragmentOf(o.a).delete(1, 1)));
    fragmentOf(o.copy).delete(1, 1);
    assert.equal(checkCopy([{ doc: "body", room: o.room, update: sendCopy(o), base: o.base, own: o.own(), secretRev: 5 }], 4, null), "stale");
  });

  test("is stale when its own deletion meets an item the room deleted since, though its base holds an earlier deletion of that client", () => {
    const room = seeded("one", "two", "three", "four", "five");
    const early = tabOf(room, 31);
    Y.applyUpdate(room, change(early, () => fragmentOf(early).delete(0, 1)));
    const copy = tabOf(room, 21);
    const base = Y.snapshot(copy);
    assert.ok(base.ds.clients.size > 0, "the base holds the first block's deletion");
    const own: DeleteSet[] = [];
    copy.on("afterTransaction", (tr: Y.Transaction) => own.push(tr.deleteSet));
    const a = tabOf(room, 11);
    Y.applyUpdate(room, change(a, () => fragmentOf(a).delete(0, 1)));
    fragmentOf(copy).delete(0, 1);
    const update = Y.encodeStateAsUpdate(copy, Y.encodeStateVector(room));
    assert.equal(checkCopy([{ doc: "body", room, update, base, own: Y.mergeDeleteSets(own), secretRev: 5 }], 4, null), "stale");
  });

  test("holding a secret action is stale when a block it takes or one beside it holds an item it had not seen, and passes past them", () => {
    for (const [at, expected] of [
      [2, "stale"],
      [1, "stale"],
      [3, "stale"],
      [0, "pass"],
    ] as const) {
      const o = offline();
      Y.applyUpdate(o.room, change(o.a, () => textOf(o.a, at).insert(1, "X")));
      fragmentOf(o.copy).delete(2, 1);
      const update = sendCopy(o);
      const scratch = scratchOf(o.room, update);
      const action = secretAction([{ doc: "body", fragment: scratch.fragment, deletions: o.own(), gains: false }], [SECRET], []);
      assert.ok(action !== null);
      assert.equal(checkCopy([{ doc: "body", room: o.room, update, base: o.base, own: o.own(), secretRev: 0 }], 4, actionBlocks(action)), expected, `typing in block ${at}`);
    }
  });

  test("holding a secret action is stale when another tab moved the block it takes since its base, which would leave the text public (LIVE-ASTRA-01)", () => {
    const o = offline();
    const secretRoom = seeded();
    const secretCopy = tabOf(secretRoom, 22);
    // Another tab drags "three" to the end: its block goes, and a new one holds the same words.
    Y.applyUpdate(
      o.room,
      change(o.a, () => {
        const words = textOf(o.a, 2).toString();
        fragmentOf(o.a).delete(2, 1);
        fragmentOf(o.a).insert(fragmentOf(o.a).length, [para(words)]);
      }),
    );
    // Offline, the copy makes "three" secret.
    const words = textOf(o.copy, 2).toString();
    fragmentOf(o.copy).delete(2, 1);
    fragmentOf(secretCopy).insert(0, [para(words)]);
    const update = sendCopy(o);
    const secretUpdate = Y.encodeStateAsUpdate(secretCopy, Y.encodeStateVector(secretRoom));
    const body = scratchOf(o.room, update);
    const secret = scratchOf(secretRoom, secretUpdate);
    const action = secretAction(
      [
        { doc: "body", fragment: body.fragment, deletions: o.own(), gains: false },
        { doc: SECRET, fragment: secret.fragment, deletions: Y.decodeUpdate(secretUpdate).ds, gains: true },
      ],
      [],
      [],
    );
    assert.ok(action !== null && action.takes.get("body")?.length === 1);
    // Were it let through, the merge would keep the moved words in the body, public, as well as in the secret.
    const merged = new Y.Doc();
    Y.applyUpdate(merged, Y.encodeStateAsUpdate(o.room));
    Y.applyUpdate(merged, update);
    assert.ok(fragmentOf(merged).toString().includes(words));
    assert.equal(checkCopy([{ doc: "body", room: o.room, update, base: o.base, own: o.own(), secretRev: 0 }], 4, actionBlocks(action)), "stale");
  });

  test("reads a large history in time, each range found by a binary search (LIVE-ASTRA-04)", () => {
    const room = seeded("x");
    const a = tabOf(room, 11);
    // 20,000 characters each typed before the last, so no two merge, and every other one deleted before the copy's base.
    Y.applyUpdate(room, change(a, () => {
      for (let i = 0; i < 20_000; i++) textOf(a, 0).insert(0, "y");
    }));
    Y.applyUpdate(room, change(a, () => {
      for (let i = 0; i < 10_000; i++) textOf(a, 0).delete(i, 1);
    }));
    const copy = tabOf(room, 21);
    const base = Y.snapshot(copy);
    const own: DeleteSet[] = [];
    copy.on("afterTransaction", (tr: Y.Transaction) => own.push(tr.deleteSet));
    fragmentOf(copy).delete(0, 1);
    const update = Y.encodeStateAsUpdate(copy, Y.encodeStateVector(room));
    const scratch = scratchOf(room, update);
    const action = secretAction([{ doc: "body", fragment: scratch.fragment, deletions: Y.mergeDeleteSets(own), gains: false }], [SECRET], []);
    assert.ok(action !== null);
    assert.ok(rangeCount(base.ds) >= 10_000 && rangeCount(Y.mergeDeleteSets(own)) >= 10_000);
    const started = performance.now();
    assert.equal(checkCopy([{ doc: "body", room, update, base, own: Y.mergeDeleteSets(own), secretRev: 5 }], 4, actionBlocks(action)), "pass");
    const took = performance.now() - started;
    assert.ok(took < 2_000, `${Math.round(took)} ms for 20,000 structs and 10,000 ranges a side`);
  });

  test("holding a secret action is stale when a secret it draws from holds an item it had not seen", () => {
    const o = offline();
    Y.applyUpdate(o.room, change(o.a, () => textOf(o.a, 4).insert(1, "X")));
    const part = { doc: SECRET, room: o.room, update: sendCopy(o), base: o.base, own: o.own(), secretRev: 0 };
    assert.equal(checkCopy([part], 4, { taken: new Map(), blocks: new Map(), secrets: [SECRET] }), "stale");
    assert.equal(checkCopy([part], 4, { taken: new Map(), blocks: new Map(), secrets: [] }), "pass");
  });
});

describe("the blocks an edit touched", () => {
  test("are those it types in, inserts beside and deletes", () => {
    const room = seeded("one", "two", "three", "four");
    const tab = tabOf(room, 21);
    const ids = () => fragmentOf(room).toArray().map((b) => (b as Y.XmlElement)._item!.id);
    const [one, two, three, four] = ids();
    const touched = (update: Uint8Array) => new Set(touchedBlocks(scratchOf(room, update), update).map((b) => `${b.client}:${b.clock}`));
    const key = (id: Y.ID) => `${id.client}:${id.clock}`;
    assert.deepEqual(touched(change(tab, () => textOf(tab, 1).insert(1, "X"))), new Set([key(two!)]));
    const deleting = tabOf(room, 23);
    assert.deepEqual(touched(change(deleting, () => fragmentOf(deleting).delete(2, 1))), new Set([key(three!)]));
    const inserting = tabOf(room, 24);
    const inserted = touched(change(inserting, () => fragmentOf(inserting).insert(3, [para("new")])));
    assert.ok(inserted.has(key(three!)) && inserted.has(key(four!)) && !inserted.has(key(one!)) && inserted.size === 3, "the new block and the two it sits between");
  });
});

function rangeCount(ds: DeleteSet): number {
  let n = 0;
  for (const ranges of ds.clients.values()) n += ranges.length;
  return n;
}

/** A delete set naming exactly `ranges`, as a tab's `own` names a deleted block once for all it held. */
function deleteSetOf(ranges: Array<{ client: number; clock: number; len: number }>): DeleteSet {
  const bytes: number[] = [];
  const uint = (n: number) => {
    while (n > 0x7f) {
      bytes.push((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    bytes.push(n);
  };
  const clients = [...new Set(ranges.map((r) => r.client))];
  uint(clients.length);
  for (const client of clients) {
    const own = ranges.filter((r) => r.client === client);
    uint(client);
    uint(own.length);
    for (const r of own) {
      uint(r.clock);
      uint(r.len);
    }
  }
  uint(0);
  return Y.decodeSnapshot(Uint8Array.from(bytes)).ds;
}

test("a copy's own deletion of a block stands for what the block held, where the room keeps its items", () => {
  // A room that collects keeps no link from a deleted block's children to it, so only a room that keeps them reads this.
  const room = new Y.Doc({ gc: false });
  room.clientID = 7;
  fragmentOf(room).insert(0, ["one", "two", "three"].map(para));
  const copy = tabOf(room, 21);
  const base = Y.snapshot(copy);
  const block = (fragmentOf(copy).get(1) as Y.XmlElement)._item!.id;
  // The copy's deletion reached the room once, but its answer did not reach the tab, which sends it again.
  Y.applyUpdate(room, change(copy, () => fragmentOf(copy).delete(1, 1)));
  const part = (own: DeleteSet) => ({ doc: SECRET, room, update: Y.encodeStateAsUpdate(copy, Y.encodeStateVector(room)), base, own, secretRev: 0 });
  const drawn = { taken: new Map(), blocks: new Map(), secrets: [SECRET] };
  assert.equal(checkCopy([part(deleteSetOf([{ client: block.client, clock: block.clock, len: 1 }]))], 4, drawn), "pass");
  assert.equal(checkCopy([part(deleteSetOf([]))], 4, drawn), "stale", "a deletion it never named");
});

test("ranges join when they overlap or touch, by client", () => {
  assert.deepEqual(mergeRanges([{ client: 2, clock: 0, len: 1 }, { client: 1, clock: 4, len: 2 }, { client: 1, clock: 0, len: 4 }, { client: 1, clock: 5, len: 3 }]), [{ client: 1, clock: 0, len: 8 }, { client: 2, clock: 0, len: 1 }]);
});
