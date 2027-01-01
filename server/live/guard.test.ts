import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Y from "yjs";
import { secretAction, type DeleteSet } from "#shared/live/secretAction.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { ApplyClock, ApplyPastClock, clocked } from "./conflicts.ts";
import { actionDocs, checkCopy, GuardRecords, markAfter, readMark, NAME_BYTES, readersKept, RECORD_BYTES, RECORD_MS, RECORDS_MAX_BYTES, type CopyPart, type DocMark, type RelayRecord } from "./guard.ts";
import { mergeRanges } from "./ranges.ts";
import { makeScratch, type Scratch } from "./scratch.ts";
import { takeEdit } from "./take.ts";

/** The merge-loss guard (docs/design/m5-coediting.md, section 5.5 and Appendix L step 6, D-261225-33). */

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

const svOf = (doc: Y.Doc) => Y.decodeStateVector(Y.encodeStateVector(doc));

describe("the records", () => {
  test("are charged 64 bytes a record and 8 a number or document", () => {
    const records = new GuardRecords(() => 0);
    records.record({ from: A, numbers: [[A, 1], [B, 1]], changed: ["body"], took: [] });
    assert.equal(records.bytes, RECORD_BYTES + NAME_BYTES * 3);
    records.record({ from: A, numbers: [[A, 2]], changed: ["body", SECRET, "body"], took: ["body"] });
    assert.equal(records.bytes, RECORD_BYTES + NAME_BYTES * 3 + RECORD_BYTES + NAME_BYTES * 4, "a document named twice in one list counts once");
  });

  test("live 2 minutes, after which an edit that had not seen them waits, and a quiet page refuses nothing", () => {
    let now = 0;
    const records = new GuardRecords(() => now);
    records.meet(B, 0);
    records.record({ from: A, numbers: [[B, 1]], changed: ["body"], took: [] });
    const edit = { sub: B, seen: 0, last: 1, from: B, docs: ["body"], took: [] };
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
    const docs = Array.from({ length: 100 }, (_, i) => `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`);
    const each = RECORD_BYTES + NAME_BYTES * 101;
    let n = 0;
    while ((n + 1) * each <= RECORDS_MAX_BYTES) records.record({ from: A, numbers: [[B, ++n]], changed: docs, took: [] });
    assert.equal(records.bytes, n * each);
    const edit = { sub: B, seen: 0, last: n, from: B, docs: ["body"], took: [] };
    assert.equal(records.checkLive(edit), "pass");
    records.record({ from: A, numbers: [[B, ++n]], changed: docs, took: [] });
    assert.ok(records.bytes <= RECORDS_MAX_BYTES);
    assert.equal(records.checkLive({ ...edit, last: n }), "waiting", "the first relay's record went");
    assert.equal(records.checkLive({ ...edit, seen: 1, last: n }), "pass");
    const many = Array.from({ length: RECORDS_MAX_BYTES / NAME_BYTES }, (_, i) => `doc-${i}`);
    const before = records.bytes;
    records.record({ from: A, numbers: [[B, ++n]], changed: many, took: [] });
    assert.equal(records.bytes, before, "the other records stay");
    assert.equal(records.names, 100, "and the lost record keeps none of its names");
    assert.equal(records.checkLive({ ...edit, seen: n - 1, last: n }), "waiting");
  });
});

test("a record holding a value past 32 bits is lost, never wrapped into another, and its relays wait (LIVE-ASTRA-02)", () => {
  const edit = { sub: B, seen: 0, last: 1, from: B, docs: ["body"], took: [] };
  const wraps: RelayRecord[] = [
    { from: 2 ** 32 + B, numbers: [[B, 1]], changed: ["body"], took: [] },
    { from: A, numbers: [[B, 1], [2 ** 32 + B, 1]], changed: [], took: [] },
  ];
  for (const relay of wraps) {
    const fresh = new GuardRecords(() => 0);
    fresh.meet(B, 0);
    fresh.record(relay);
    assert.equal(fresh.bytes, 0);
    assert.equal(fresh.checkLive(edit), "waiting");
    assert.equal(fresh.checkLive({ ...edit, seen: 1 }), "pass");
  }
  const records = new GuardRecords(() => 0);
  records.meet(B, 0);
  records.record({ from: A, numbers: [[B, 2 ** 32 + 1]], changed: [], took: [] });
  assert.equal(records.bytes, 0);
  assert.equal(records.checkLive({ ...edit, seen: 1, last: 2 ** 32 + 1 }), "waiting", "a number past 32 bits is not read as 1");
});

test("a document's name goes with the last record naming it, and its index then names another (LIVE-ASTRA-07)", () => {
  let now = 0;
  const records = new GuardRecords(() => now);
  records.meet(B, 0);
  const [s1, s2, s3] = ["22222222-2222-4222-8222-222222222221", "22222222-2222-4222-8222-222222222222", "22222222-2222-4222-8222-222222222223"];
  records.record({ from: A, numbers: [[B, 1]], changed: ["body", s1], took: ["body", s1] });
  assert.equal(records.names, 2);
  now = 1000;
  records.record({ from: A, numbers: [[B, 2]], changed: ["body"], took: [] });
  assert.equal(records.names, 2);
  now = RECORD_MS + 500;
  assert.equal(records.names, 1, "the first record went, and with it the secret only it named");
  records.record({ from: A, numbers: [[B, 3]], changed: [s3, ...Array.from({ length: RECORDS_MAX_BYTES / NAME_BYTES }, (_, i) => `doc-${i}`)], took: [] });
  records.record({ from: 2 ** 32, numbers: [[B, 4]], changed: [s3], took: [] });
  assert.equal(records.names, 1, "a lost record keeps no name");
  records.record({ from: A, numbers: [[B, 5]], changed: [s2], took: [s2] });
  assert.equal(records.names, 2);
  const edit = { sub: B, seen: 4, last: 5, from: B, docs: [s1], took: [s1] };
  assert.equal(records.checkLive(edit), "pass", "the freed index now names s2, not s1");
  assert.equal(records.checkLive({ ...edit, docs: [s2], took: [s2] }), "waiting");
  assert.equal(records.slots, 2, "each freed index named the next new document");
  now = 2 * RECORD_MS + 2000;
  assert.equal(records.names, 0);
});

test("a record that names a document again keeps it when the only other record naming it goes to make room (LIVE-ASTRA-08)", () => {
  const records = new GuardRecords(() => 1000);
  records.meet(A, 0);
  records.meet(B, 0);
  records.record({ from: 9, numbers: [[B, 1]], changed: [SECRET], took: [] });
  const one = records.bytes;
  let n = 0;
  while (records.bytes + one <= RECORDS_MAX_BYTES) records.record({ from: 9, numbers: [[A, ++n]], changed: ["body"], took: [] });
  records.record({ from: 9, numbers: [[A, ++n]], changed: [SECRET], took: [] });
  assert.equal(records.checkLive({ sub: A, from: 3, seen: n - 1, last: n, docs: ["body", SECRET], took: [SECRET] }), "waiting", "the new record still names the secret");
  assert.equal(records.names, 2);
  records.record({ from: 9, numbers: [[A, ++n]], changed: ["22222222-2222-4222-8222-222222222222"], took: [] });
  assert.equal(records.checkLive({ sub: A, from: 3, seen: n - 2, last: n, docs: [SECRET], took: [SECRET] }), "waiting", "and a new name took another index");
  assert.equal(records.names, 3);
});

test("a lost record that names one document as changed and as taken frees its index once (LIVE-ASTRA-08)", () => {
  const records = new GuardRecords(() => 1000);
  records.meet(A, 0);
  records.record({ from: 9, numbers: [[A, 2 ** 40]], changed: ["x"], took: ["x"] });
  records.meet(B, 0);
  records.record({ from: 9, numbers: [[B, 1]], changed: ["a"], took: [] });
  records.record({ from: 9, numbers: [[B, 2]], changed: ["b"], took: [] });
  assert.equal(records.slots, 2, "two names, two indices");
  assert.equal(records.checkLive({ sub: B, from: 3, seen: 1, last: 2, docs: ["a"], took: ["a"] }), "pass", "b's record does not name a");
  assert.equal(records.checkLive({ sub: B, from: 3, seen: 0, last: 2, docs: ["a"], took: ["a"] }), "waiting");
});

describe("a live edit", () => {
  function records() {
    const r = new GuardRecords(() => 0);
    r.meet(A, 0);
    r.meet(B, 0);
    return r;
  }

  test("waits when a relay it had not seen was a secret action taking from a document it names, and passes past it", () => {
    const r = records();
    r.record({ from: A, numbers: [[A, 1], [B, 1]], changed: ["body", SECRET], took: ["body"] });
    const edit = { sub: B, seen: 0, last: 1, from: B, docs: ["body"], took: [] };
    assert.equal(r.checkLive(edit), "waiting");
    assert.equal(r.checkLive({ ...edit, seen: 1 }), "pass", "seen");
    assert.equal(r.checkLive({ ...edit, docs: [SECRET] }), "pass", "the action took nothing from the secret it filled");
    assert.equal(r.checkLive({ ...edit, sub: A, from: A }), "pass", "a tab's own action is never news to it");
  });

  test("that is a secret action waits when a relay it had not seen changed a document it takes from or deletes, and passes elsewhere", () => {
    const r = records();
    r.record({ from: B, numbers: [[A, 1], [B, 1]], changed: ["body"], took: [] });
    const action = { sub: A, seen: 0, last: 1, from: A, docs: ["body", SECRET], took: ["body"] };
    assert.equal(r.checkLive(action), "waiting");
    assert.equal(r.checkLive({ ...action, docs: [SECRET], took: [SECRET] }), "pass", "the relay changed only the body");
    assert.equal(r.checkLive({ ...action, took: [] }), "pass", "an edit that takes nothing waits for no typing");
    r.record({ from: 0, numbers: [[A, 2], [B, 2]], changed: [SECRET], took: [] });
    assert.equal(r.checkLive({ ...action, seen: 1, last: 2, docs: [SECRET], took: [SECRET] }), "waiting", "the room's own relay counts as another tab's");
  });

  test("has seen a relay it took, or one its own tab sent, and not another tab's, the room's or one whose record is gone", () => {
    const r = records();
    r.record({ from: A, numbers: [[A, 1], [B, 1]], changed: ["body"], took: [] });
    r.record({ from: A, numbers: [[A, 2], [B, 2]], changed: ["body"], took: [] });
    assert.ok(r.saw(A, A, 0, 2), "its own two relays, before they reached it");
    assert.ok(!r.saw(B, B, 0, 2), "another tab's");
    assert.ok(r.saw(B, B, 2, 2), "once it took them");
    r.record({ from: 0, numbers: [[A, 3], [B, 3]], changed: ["body"], took: [] });
    assert.ok(!r.saw(A, A, 0, 3), "the room's own");
    assert.ok(r.saw(A, A, 0, 2), "up to the relay asked about alone");
    const gone = new GuardRecords(() => 0);
    gone.meet(A, 1);
    assert.ok(!gone.saw(A, A, 0, 2), "a relay from before the room met it");
  });

  test("has not seen a relay whose record went by age or past the bound, though every record left is its own tab's (ruling 54)", () => {
    let now = 0;
    const r = new GuardRecords(() => now);
    r.meet(A, 0);
    r.meet(B, 0);
    r.record({ from: B, numbers: [[A, 1], [B, 1]], changed: ["body"], took: [] });
    now = RECORD_MS / 2;
    r.record({ from: A, numbers: [[A, 2], [B, 2]], changed: ["body"], took: [] });
    assert.ok(!r.saw(A, A, 0, 2), "another tab's relay, kept");
    now = RECORD_MS + 1;
    assert.ok(!r.saw(A, A, 0, 2), "the same relay once its record went by age");
    assert.ok(r.saw(A, A, 1, 2), "above it, its own relay alone");
    // A record past the bound alone is lost at once, and its tab's own next relay is all that is left.
    const names = Math.ceil((RECORDS_MAX_BYTES - RECORD_BYTES) / NAME_BYTES);
    r.record({ from: B, numbers: [[A, 3], [B, 3]], changed: Array.from({ length: names }, (_, i) => `d${i}`), took: [] });
    r.record({ from: A, numbers: [[A, 4], [B, 4]], changed: ["body"], took: [] });
    assert.ok(!r.saw(A, A, 2, 4), "a relay whose record the bound lost");
    assert.ok(r.saw(A, A, 3, 4), "above it, its own relay alone");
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

/** A room of five blocks, B's offline copy of it with its base, the deletions B's own changes make, and another tab A. */
function offline() {
  const room = seeded("one", "two", "three", "four", "five");
  const copy = tabOf(room, 21);
  const base = Y.snapshot(copy);
  const own: DeleteSet[] = [];
  copy.on("afterTransaction", (tr: Y.Transaction) => own.push(tr.deleteSet));
  const a = tabOf(room, 11);
  return { room, copy, base, own: () => Y.mergeDeleteSets(own), a };
}
type Offline = ReturnType<typeof offline>;
const sendCopy = (o: Offline) => Y.encodeStateAsUpdate(o.copy, Y.encodeStateVector(o.room));

function partOf(o: Offline, more: Partial<CopyPart> = {}): CopyPart {
  const update = sendCopy(o);
  return { doc: "body", room: o.room, update, base: o.base, own: o.own(), mine: new Set([o.copy.clientID]), secretRev: 0, mark: null, gains: Y.decodeUpdate(update).structs.length > 0, typed: false, ...more };
}

/** The copy's **Make secret** of its block `i`, read as the executor reads it. */
function takeBlock(o: Offline, i: number) {
  fragmentOf(o.copy).delete(i, 1);
  const update = sendCopy(o);
  const scratch = scratchOf(o.room, update);
  const action = secretAction([{ doc: "body", fragment: scratch.fragment, deletions: o.own(), gains: false }], [SECRET], []);
  assert.ok(action !== null);
  return actionDocs(action);
}

describe("a copy's edit", () => {
  test("in a document a secret action took from since its rev is stale when it types into a block deleted unseen, and passes elsewhere or before the action", () => {
    const o = offline();
    Y.applyUpdate(o.room, change(o.a, () => fragmentOf(o.a).delete(1, 1)));
    textOf(o.copy, 1).insert(1, "X");
    assert.equal(checkCopy([partOf(o, { secretRev: 5 })], 4, null, null), "stale");
    assert.equal(checkCopy([partOf(o, { secretRev: 4 })], 4, null, null), "pass", "no action since its rev");
    const p = offline();
    Y.applyUpdate(p.room, change(p.a, () => fragmentOf(p.a).delete(1, 1)));
    textOf(p.copy, 2).insert(1, "X");
    assert.equal(checkCopy([partOf(p, { secretRev: 5 })], 4, null, null), "pass");
  });

  test("is stale when its own deletion meets an item the room deleted since, as a join of a taken block does", () => {
    const o = offline();
    Y.applyUpdate(o.room, change(o.a, () => fragmentOf(o.a).delete(1, 1)));
    fragmentOf(o.copy).delete(1, 1);
    assert.equal(checkCopy([partOf(o, { secretRev: 5 })], 4, null, null), "stale");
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
    assert.equal(checkCopy([{ doc: "body", room, update, base, own: Y.mergeDeleteSets(own), mine: new Set([copy.clientID]), secretRev: 5, mark: null, gains: false, typed: false }], 4, null, null), "stale");
  });

  test("holding a secret action is stale when another tab typed inside the block it takes, and passes for typing in a block beside it", () => {
    for (const [at, expected] of [
      [2, "stale"],
      [1, "pass"],
      [3, "pass"],
      [0, "pass"],
    ] as const) {
      const o = offline();
      Y.applyUpdate(o.room, change(o.a, () => textOf(o.a, at).insert(1, "X")));
      const action = takeBlock(o, 2);
      assert.equal(checkCopy([partOf(o)], 4, action, null), expected, `typing in block ${at}`);
    }
  });

  test("holding a secret action passes when another tab added a block beside the one it takes, which holds new words alone", () => {
    for (const at of [2, 3]) {
      const o = offline();
      Y.applyUpdate(o.room, change(o.a, () => fragmentOf(o.a).insert(at, [para("new")])));
      const action = takeBlock(o, 2);
      assert.equal(checkCopy([partOf(o)], 4, action, null), "pass", `a block added at ${at}`);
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
    assert.equal(checkCopy([partOf(o)], 4, actionDocs(action), null), "stale");
  });

  test("holding a secret action counts another writer's struct it sends along as unseen, whatever clients it claims beside its own (EDIT-OPUS-32)", () => {
    const o = offline();
    // A's letter in block 1 reaches the room and the copy, which then makes that block secret, its answer lost.
    const z = change(o.a, () => textOf(o.a, 1).insert(2, "z"));
    Y.applyUpdate(o.room, z);
    Y.applyUpdate(o.copy, z);
    const action = takeBlock(o, 1);
    // A reloaded copy's difference from its base, as a sender that never cut it to what the room lacks sends it.
    const uncut = Y.encodeStateAsUpdate(o.copy, Y.encodeStateVector(o.base.sv));
    assert.ok(Y.decodeUpdate(uncut).structs.some((s) => s.id.client === o.a.clientID), "it carries A's letter");
    assert.equal(checkCopy([partOf(o, { update: uncut })], 4, action, null), "stale");
    assert.equal(checkCopy([partOf(o, { update: uncut, mine: new Set([o.copy.clientID, o.a.clientID]) })], 4, action, null), "pass", "taken at its word, A's letter would read as its own");
    assert.equal(checkCopy([partOf(o)], 4, action, null), "stale", "cut to what the room lacks, it carries no letter of A's");
  });

  test("holding a secret action is stale when a secret it draws from holds an item it had not seen", () => {
    const o = offline();
    Y.applyUpdate(o.room, change(o.a, () => textOf(o.a, 4).insert(1, "X")));
    const part = partOf(o, { doc: SECRET });
    assert.equal(checkCopy([part], 4, { takes: [], secrets: [SECRET] }, null), "stale");
    assert.equal(checkCopy([part], 4, { takes: [], secrets: [] }, null), "pass");
  });

  test("holding a secret action is stale when the document's mark is past its base, and passes once its base holds it", () => {
    const o = offline();
    Y.applyUpdate(o.room, change(o.a, () => textOf(o.a, 0).insert(1, "X")));
    const mark: DocMark = { sv: svOf(o.room), relay: new Map([[B, 3]]) };
    const action = takeBlock(o, 2);
    assert.equal(checkCopy([partOf(o, { mark })], 4, action, null), "stale");
    const p = offline();
    const held: DocMark = { sv: svOf(p.room), relay: new Map([[B, 3]]) };
    assert.equal(checkCopy([partOf(p, { mark: held })], 4, takeBlock(p, 2), null), "pass");
    const q = offline();
    Y.applyUpdate(q.room, change(q.a, () => textOf(q.a, 0).insert(1, "X")));
    textOf(q.copy, 4).insert(1, "Y");
    assert.equal(checkCopy([partOf(q, { mark: { sv: svOf(q.room), relay: new Map([[B, 3]]) } })], 4, null, null), "pass", "an edit that takes nothing never reads the mark");
  });

  test("that would move the mark is stale in a document a secret action took from since its rev: the second copy of words moved twice, after the action took the first", () => {
    const o = offline();
    textOf(o.copy, 4).insert(1, "pasted");
    const mark: DocMark = { sv: svOf(o.room), relay: new Map([[B, 3]]) };
    assert.equal(checkCopy([partOf(o, { mark, secretRev: 5 })], 4, null, null), "stale", "not said to be typed, though its base holds the mark (EDIT-OPUS-11)");
    assert.equal(checkCopy([partOf(o, { mark, secretRev: 4 })], 4, null, null), "pass", "no action since its rev");
    assert.equal(checkCopy([partOf(o, { mark, secretRev: 5, typed: true })], 4, null, null), "pass", "a copy said to be typed, whose base holds the mark");
    const p = offline();
    Y.applyUpdate(p.room, change(p.a, () => textOf(p.a, 0).insert(1, "X")));
    textOf(p.copy, 4).insert(1, "pasted");
    assert.equal(checkCopy([partOf(p, { mark: { sv: svOf(p.room), relay: new Map([[B, 3]]) }, secretRev: 5 })], 4, null, null), "stale", "its base had not seen the mark");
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
    assert.equal(checkCopy([{ doc: "body", room, update, base, own: Y.mergeDeleteSets(own), mine: new Set([copy.clientID]), secretRev: 5, mark: null, gains: false, typed: false }], 4, actionDocs(action), null), "pass");
    const took = performance.now() - started;
    assert.ok(took < 2_000, `${Math.round(took)} ms for 20,000 structs and 10,000 ranges a side`);
  });
});

describe("the clock", () => {
  // Spent before it looks, so one look throws whatever the grain of the thread's CPU time.
  const spent = () => {
    const clock = new ApplyClock(1);
    clocked(clock, () => {
      while (clock.used < 2);
    });
    return clock;
  };

  test("is looked at for each range and struct read, in the copy's check, the mark's reading and the action's test (ruling 81)", () => {
    const room = seeded("x");
    const a = tabOf(room, 11);
    Y.applyUpdate(room, change(a, () => {
      for (let i = 0; i < 2_000; i++) textOf(a, 0).insert(0, "y");
    }));
    Y.applyUpdate(room, change(a, () => {
      for (let i = 0; i < 1_000; i++) textOf(a, 0).delete(i, 1);
    }));
    const copy = tabOf(room, 21);
    const base = Y.snapshot(copy);
    const own: DeleteSet[] = [];
    copy.on("afterTransaction", (tr: Y.Transaction) => own.push(tr.deleteSet));
    fragmentOf(copy).delete(0, 1);
    const update = Y.encodeStateAsUpdate(copy, Y.encodeStateVector(room));
    const scratch = scratchOf(room, update);
    const deletions = Y.mergeDeleteSets(own);
    let looks = 0;
    const action = secretAction([{ doc: "body", fragment: scratch.fragment, deletions, gains: false }], [SECRET], [], () => looks++);
    assert.ok(action !== null);
    assert.ok(rangeCount(deletions) >= 1_000 && looks >= rangeCount(deletions), `${looks} looks for ${rangeCount(deletions)} ranges`);

    const part: CopyPart = { doc: "body", room, update, base, own: deletions, mine: new Set([copy.clientID]), secretRev: 5, mark: null, gains: false, typed: false };
    assert.throws(() => checkCopy([part], 4, actionDocs(action), spent()), ApplyPastClock);
    const clock = new ApplyClock(5_000);
    assert.equal(checkCopy([part], 4, actionDocs(action), clock), "pass");
    assert.ok(!clock.running && clock.used > 0);

    const facts = { room, deletions, sawMark: false, update, base, mark: null, typed: false };
    assert.throws(() => readMark(facts, spent()), ApplyPastClock);
    assert.equal(markAfter(readMark(facts, 5_000)), null, "a deletion the base had seen all of");
  });
});

describe("the mark", () => {
  const facts = (room: Y.Doc, update: Uint8Array, more: { seen?: number; mark?: DocMark | null; typed?: boolean } = {}) => readMark({
    room,
    deletions: Y.decodeUpdate(update).ds,
    sawMark: more.mark === undefined || more.mark === null || (more.seen ?? 0) >= (more.mark.relay.get(B) ?? 0),
    update,
    base: null,
    mark: more.mark ?? null,
    typed: more.typed ?? false,
  }, null);

  test("is set by a live deletion of an item the room holds deleted already, a second cut of the same words, and by nothing else", () => {
    const room = seeded("one", "two", "three");
    const a = tabOf(room, 11);
    const b = tabOf(room, 21);
    Y.applyUpdate(room, change(a, () => fragmentOf(a).delete(1, 1)));
    const again = change(b, () => fragmentOf(b).delete(1, 1));
    assert.equal(markAfter(facts(room, again)), "set");
    assert.equal(markAfter(facts(room, again, { typed: true })), "set", "typed or not");
    const c = tabOf(room, 31);
    assert.equal(markAfter(facts(room, change(c, () => fragmentOf(c).delete(0, 1)))), null, "a deletion of what stands");
    const d = tabOf(room, 41);
    assert.equal(markAfter(facts(room, change(d, () => textOf(d, 0).insert(1, "X")))), null, "typing, with no mark");
  });

  test("moves for structs any edit not said to be typed adds, whoever sends it, and for typed ones from a tab that had not seen the mark (EDIT-OPUS-11)", () => {
    const room = seeded("one", "two");
    const mark: DocMark = { sv: svOf(room), relay: new Map([[B, 4]]) };
    const tab = (client: number) => tabOf(room, client);
    const typed = (text: string) => {
      const t = tab(21);
      return change(t, () => textOf(t, 0).insert(1, text));
    };
    assert.equal(markAfter(facts(room, typed("X"), { seen: 3, mark })), "move", "a tab behind the mark");
    assert.equal(markAfter(facts(room, typed("X"), { seen: 3, mark, typed: true })), "move", "a tab behind the mark, typed");
    assert.equal(markAfter(facts(room, typed("X"), { seen: 4, mark })), "move", "a tab that had seen it, its letter not said to be typed: a clipboard is the device's, so any tab may paste the other copy");
    assert.equal(markAfter(facts(room, typed("X"), { seen: 4, mark, typed: true })), null, "a tab that had seen it, said to be typed");
    const mention = tab(22);
    const withMention = change(mention, () => (fragmentOf(mention).get(0) as Y.XmlElement).insert(1, [new Y.XmlElement("pageMention")]));
    assert.equal(markAfter(facts(room, withMention, { seen: 9, mark })), "move", "a mention");
    const deleting = tab(24);
    assert.equal(markAfter(facts(room, change(deleting, () => fragmentOf(deleting).delete(0, 1)), { seen: 9, mark })), null, "a deletion adds nothing");
  });

  test("is read from the room before it takes the edit: one the room took throws, and a correction adds no structs (EDIT-FABLE-20)", () => {
    const room = seeded("one", "two");
    const t = tabOf(room, 21);
    const typing = change(t, () => textOf(t, 0).insert(1, "X"));
    const mark: DocMark = { sv: svOf(room), relay: new Map([[B, 4]]) };
    assert.equal(markAfter(facts(room, typing, { seen: 4, mark })), "move", "before the apply");
    takeEdit([{ doc: "body", room, scratch: scratchOf(room, typing), update: typing }]);
    assert.throws(() => facts(room, typing, { seen: 4, mark }), /after the room took the edit/);
    const d = tabOf(room, 31);
    const cut = change(d, () => fragmentOf(d).delete(1, 1));
    assert.equal(markAfter(facts(room, cut, { seen: 4, mark })), null, "a cut's own update adds no structs, and its scratch, which a correction writes into, is never read");
  });

  test("reads a live edit that comes again with structs the room holds as adding nothing, with no throw, and its deletions as meeting the room's (EDIT-FABLE-29)", () => {
    const room = seeded("one", "two");
    const t = tabOf(room, 21);
    const typing = change(t, () => textOf(t, 0).insert(1, "X"));
    const mark: DocMark = { sv: svOf(room), relay: new Map([[B, 4]]) };
    takeEdit([{ doc: "body", room, scratch: scratchOf(room, typing), update: typing }]);
    // The same bytes sent again by a changed client: another array, as a second frame's is.
    const replayed = typing.slice();
    const reading = facts(room, replayed, { seen: 4, mark });
    assert.equal(reading.gains, false);
    assert.equal(markAfter(reading), null, "typing that adds nothing moves no mark");
    const d = tabOf(room, 31);
    const cut = change(d, () => fragmentOf(d).delete(1, 1));
    takeEdit([{ doc: "body", room, scratch: scratchOf(room, cut), update: cut }]);
    assert.equal(markAfter(facts(room, cut.slice(), { seen: 4, mark })), "set", "a deletion sent again meets the room's, the safe side");
  });

  test("reads a copy by its base: its own deletions the base had not seen, and its added structs against the mark's state", () => {
    const o = offline();
    Y.applyUpdate(o.room, change(o.a, () => fragmentOf(o.a).delete(1, 1)));
    fragmentOf(o.copy).delete(1, 1);
    const copyFacts = (p: Offline, mark: DocMark | null, typed = false) => {
      const update = sendCopy(p);
      return readMark({ room: p.room, deletions: p.own(), sawMark: false, update, base: p.base, mark, typed }, null);
    };
    assert.equal(markAfter(copyFacts(o, null)), "set");
    const p = offline();
    Y.applyUpdate(p.room, change(p.a, () => textOf(p.a, 0).insert(1, "X")));
    textOf(p.copy, 3).insert(1, "Y");
    assert.equal(markAfter(copyFacts(p, { sv: svOf(p.room), relay: new Map([[B, 2]]) })), "move", "its base had not seen the mark");
    assert.equal(markAfter(copyFacts(p, { sv: p.base.sv, relay: new Map([[B, 1]]) })), "move", "its base holds the mark, not said to be typed");
    assert.equal(markAfter(copyFacts(p, { sv: p.base.sv, relay: new Map([[B, 1]]) }, true)), null, "its base holds the mark, said to be typed");
    assert.equal(markAfter(copyFacts(p, { sv: svOf(p.room), relay: new Map([[B, 2]]) }, true)), "move", "typed, when its base had not seen the mark");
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

test("a copy's own deletion of a block stands for what the block held, and meets what another tab deleted inside it", () => {
  const o = offline();
  Y.applyUpdate(o.room, change(o.a, () => textOf(o.a, 1).delete(0, 1)));
  const block = (fragmentOf(o.copy).get(1) as Y.XmlElement)._item!.id;
  fragmentOf(o.copy).delete(1, 1);
  const own = (ranges: Array<{ client: number; clock: number; len: number }>) => partOf(o, { own: deleteSetOf(ranges), secretRev: 5 });
  assert.equal(checkCopy([own([{ client: block.client, clock: block.clock, len: 1 }])], 4, null, null), "stale", "its block's deletion names the letter deleted inside it");
  assert.equal(checkCopy([own([])], 4, null, null), "pass");
});

test("ranges join when they overlap or touch, by client", () => {
  assert.deepEqual(mergeRanges([{ client: 2, clock: 0, len: 1 }, { client: 1, clock: 4, len: 2 }, { client: 1, clock: 0, len: 4 }, { client: 1, clock: 5, len: 3 }]), [{ client: 1, clock: 0, len: 8 }, { client: 2, clock: 0, len: 1 }]);
});
