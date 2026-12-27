import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Y from "yjs";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { ApplyClock, ApplyPastClock, boundedApply, clocked, CONFLICT_STEPS, ConflictsPastBound, CpuMeter, useReadings } from "./conflicts.ts";
import { collect, makeScratch, type ScratchMade } from "./scratch.ts";

/**
 * The bound on Yjs's conflict loop (docs/design/m5-coediting.md, section
 * 5.5 step 2, D-261225-34), against the constructions that made Yjs apply
 * a small update in seconds (EDIT-OPUS-3, EDIT-OPUS-20), and against
 * writers who wrote at one spot together, which must pass. Then the clock
 * inside the apply (D-261225-38).
 */

function varuint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

/** An update of the given clients' structs, each client's from clock 0, and no deletions, in Yjs's first format. */
function structsUpdate(clients: ReadonlyArray<readonly [number, readonly Y.Item[]]>): Uint8Array {
  const bytes: number[] = varuint(clients.length);
  for (const [client, items] of clients) {
    const enc = new Y.UpdateEncoderV1();
    for (const item of items) item.write(enc, 0);
    bytes.push(...varuint(items.length), ...varuint(client), ...varuint(0), ...enc.toUint8Array());
  }
  bytes.push(0);
  return new Uint8Array(bytes);
}

function textDoc(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = 1;
  doc.getText("t").insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

/** A scratch's answer, without its document, whose printing in a failed assertion would take minutes. */
function answer(made: ScratchMade): string {
  if (made.ok) made.scratch.ydoc.destroy();
  return made.ok ? "ok" : made.why;
}

/** Applies `base`, then `update` under the bound alone, no clock: the steps it counted, or "past" and the milliseconds it took. */
function applyBounded(base: Uint8Array, update: Uint8Array, steps?: number): { steps: number | "past"; ms: number; doc: Y.Doc } {
  const doc = new Y.Doc({ gc: false });
  Y.applyUpdate(doc, base);
  const t0 = performance.now();
  try {
    return { steps: boundedApply(doc, update, steps, null), ms: performance.now() - t0, doc };
  } catch (err) {
    assert.ok(err instanceof ConflictsPastBound, String(err));
    return { steps: "past", ms: performance.now() - t0, doc };
  }
}

describe("the bound on Yjs's conflict loop", () => {
  test("stops many writers' one-letter items at one origin, each right origin nearer than the last, at its budget in time (Yjs alone took 110 s for 16,000)", () => {
    const n = 16_000;
    const update = structsUpdate(
      Array.from({ length: n }, (_, j) => [1000 + j, [new Y.Item(Y.createID(1000 + j, 0), null, Y.createID(1, 0), null, Y.createID(1, n + 1 - j), null, null, new Y.ContentString("x"))]] as const),
    );
    assert.ok(update.length < 200_000);
    const got = applyBounded(textDoc("a" + "b".repeat(n + 1)), update);
    assert.equal(got.steps, "past");
    assert.ok(got.ms < 2_000, `${got.ms} ms`);
  });

  test("stops one writer's chain and then items at the chain's origin with right origins along it, at its budget in time (Yjs alone took 4 s for 8,000)", () => {
    const n = 8_000;
    const items: Y.Item[] = [];
    for (let k = 0; k < n; k++) items.push(new Y.Item(Y.createID(7, k), null, k === 0 ? Y.createID(1, 0) : Y.createID(7, k - 1), null, null, null, null, new Y.ContentString("c")));
    for (let i = 0; i < n; i++) items.push(new Y.Item(Y.createID(7, n + i), null, Y.createID(1, 0), null, Y.createID(7, i), null, null, new Y.ContentString("x")));
    const got = applyBounded(textDoc("a"), structsUpdate([[7, items]]));
    assert.equal(got.steps, "past");
    assert.ok(got.ms < 2_000, `${got.ms} ms`);
  });

  test("counts the walk to a key's first value, for writers who set one key of a map at once with no origin (Yjs alone took 1.7 s for 16,000)", () => {
    const base = new Y.Doc();
    base.clientID = 1;
    const map = base.getMap("m");
    map.set("k", 0);
    const n = 16_000;
    const update = structsUpdate(Array.from({ length: n }, (_, j) => [1000 + j, [new Y.Item(Y.createID(1000 + j, 0), null, null, null, null, map, "k", new Y.ContentAny([j]))]] as const));
    const got = applyBounded(Y.encodeStateAsUpdate(base), update);
    assert.equal(got.steps, "past");
    assert.ok(got.ms < 2_000, `${got.ms} ms`);
  });

  test("counts the walk that links in each value of a key placed before the key's first, and answers invalid for a heading's level set so 16,000 times (EDIT-OPUS-20)", () => {
    const room = new Y.Doc();
    room.clientID = 7;
    const heading = new Y.XmlElement("heading");
    heading.insert(0, [new Y.XmlText("ab")]);
    room.getXmlFragment(BODY_FRAGMENT).insert(0, [heading]);
    const state = Y.encodeStateAsUpdate(room);
    const n = 16_000;
    // A new heading after the first and its level, then each value placed before the one written just before it. Yjs never
    // compares them, so its conflict loop runs for none, and links each in by a walk from the key's last value to its first.
    const items = [
      new Y.Item(Y.createID(9, 0), null, heading._item!.id, null, null, null, null, new Y.ContentType(new Y.XmlElement("heading"))),
      new Y.Item(Y.createID(9, 1), null, null, null, null, Y.createID(9, 0) as unknown as Y.AbstractType<unknown>, "level", new Y.ContentAny([3])),
      ...Array.from({ length: n - 1 }, (_, k) => new Y.Item(Y.createID(9, k + 2), null, null, null, Y.createID(9, k + 1), null, null, new Y.ContentAny([3]))),
    ];
    const update = structsUpdate([[9, items]]);
    assert.equal(applyBounded(state, update).steps, "past", "the bound alone stops it");
    const t0 = performance.now();
    assert.equal(answer(makeScratch(state, update, 2 ** 30)), "invalid");
    assert.ok(performance.now() - t0 < 2_000, `${performance.now() - t0} ms`);
    // A level set as an editor sets it hangs on the value before, and walks nothing.
    const tab = new Y.Doc();
    tab.clientID = 5;
    Y.applyUpdate(tab, state);
    const own = tab.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement;
    for (let level = 1; level <= 300; level++) own.setAttribute("level", String(1 + (level % 3)));
    assert.equal(applyBounded(state, Y.encodeStateAsUpdate(tab, Y.encodeStateVectorFromUpdate(state))).steps, 0);
  });

  test("passes writers who wrote at one spot together, counting Yjs's own walk, and leaves the document as Yjs alone does", () => {
    // Five tabs that mostly type at the end of one text and add blocks at the end of one list, each seeing the others only now and then.
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const tabs = Array.from({ length: 5 }, (_, i) => {
      const doc = new Y.Doc();
      doc.clientID = 100 + i;
      return doc;
    });
    const updates: Uint8Array[] = [];
    for (let op = 0; op < 6_000; op++) {
      const tab = tabs[Math.floor(random() * tabs.length)]!;
      const text = tab.getText("t");
      const list = tab.getArray<string>("l");
      const at = random() < 0.8 ? text.length : Math.floor(random() * (text.length + 1));
      if (random() < 0.7) text.insert(at, "ab".slice(0, 1 + Math.floor(random() * 2)), random() < 0.2 ? { bold: true } : undefined);
      else list.insert(random() < 0.8 ? list.length : Math.floor(random() * (list.length + 1)), ["b"]);
      if (op % 300 === 0) {
        const to = tabs[Math.floor(random() * tabs.length)]!;
        for (const from of tabs) if (from !== to) Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
      }
    }
    for (const tab of tabs) updates.push(Y.encodeStateAsUpdate(tab));
    const merged = Y.mergeUpdates(updates);
    const bounded = applyBounded(new Uint8Array([0, 0]), merged);
    assert.equal(typeof bounded.steps, "number");
    // Counting every item between an origin and its right origin counted over a million here: Yjs's loop stops at the first item placed after its own.
    assert.ok((bounded.steps as number) < CONFLICT_STEPS / 10, `${bounded.steps} steps`);
    const alone = new Y.Doc({ gc: false });
    Y.applyUpdate(alone, merged);
    assert.deepEqual(Y.encodeStateAsUpdate(bounded.doc), Y.encodeStateAsUpdate(alone));
    assert.equal(bounded.doc.getText("t").toString(), alone.getText("t").toString());
  });

  test("counts nothing for an item whose writer saw everything between its origin and right origin, and answers past for a budget of one step under a walk", () => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    doc.getText("t").insert(0, "ab");
    const base = Y.encodeStateAsUpdate(doc);
    const one = (client: number) => {
      const tab = new Y.Doc();
      tab.clientID = client;
      Y.applyUpdate(tab, base);
      tab.getText("t").insert(1, "x");
      return Y.encodeStateAsUpdate(tab, Y.encodeStateVector(doc));
    };
    assert.equal(applyBounded(base, one(5)).steps, 0);
    // Two writers at one spot: the second Yjs integrates walks over the first, one step.
    const both = Y.mergeUpdates([one(5), one(6)]);
    assert.equal(applyBounded(base, both).steps, 1);
    assert.equal(applyBounded(base, both, 0).steps, "past");
  });

  test("leaves every other apply unbounded, after a bounded one threw and inside none", () => {
    const n = 600;
    const update = structsUpdate(
      Array.from({ length: n }, (_, j) => [1000 + j, [new Y.Item(Y.createID(1000 + j, 0), null, Y.createID(1, 0), null, Y.createID(1, n + 1 - j), null, null, new Y.ContentString("x"))]] as const),
    );
    const base = textDoc("a" + "b".repeat(n + 1));
    assert.equal(applyBounded(base, update, 1_000).steps, "past");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, base);
    Y.applyUpdate(doc, update);
    assert.equal(doc.getText("t").length, 2 * n + 2);
  });

  test("refuses as invalid an edit whose scratch walks past the bound, and answers rebuild for a room's state that does, before the edit is read", () => {
    // 600 such items walk 360,000 steps, and Yjs alone builds the costly state below in well under a second.
    const n = 600;
    const room = textDoc("a" + "b".repeat(n + 1));
    const attack = structsUpdate(
      Array.from({ length: n }, (_, j) => [1000 + j, [new Y.Item(Y.createID(1000 + j, 0), null, Y.createID(1, 0), null, Y.createID(1, n + 1 - j), null, null, new Y.ContentString("x"))]] as const),
    );
    let t0 = performance.now();
    assert.deepEqual(makeScratch(room, attack, 2 ** 30), { ok: false, why: "invalid" });
    assert.ok(performance.now() - t0 < 2_000);
    // The room's state once it holds the same structs, taken by some way the bound did not see, then any edit.
    const held = new Y.Doc();
    Y.applyUpdate(held, room);
    Y.applyUpdate(held, attack);
    const costly = Y.encodeStateAsUpdate(held);
    const tab = new Y.Doc();
    tab.clientID = 5;
    Y.applyUpdate(tab, room);
    tab.getText("t").insert(0, "q");
    t0 = performance.now();
    assert.deepEqual(makeScratch(costly, Y.encodeStateAsUpdate(tab, Y.encodeStateVectorFromUpdate(room)), 2 ** 30), { ok: false, why: "rebuild" });
    assert.ok(performance.now() - t0 < 2_000);
    const made = makeScratch(room, Y.encodeStateAsUpdate(tab, Y.encodeStateVectorFromUpdate(room)), 2 ** 30);
    assert.ok(made.ok, "the same edit on an honest state");
  });
});

describe("the clock inside the apply", () => {
  /** A text of `letters` letters typed in turn by two tabs that each saw the other's: one item a letter and no conflict. */
  function typed(letters: number): Uint8Array {
    const doc = new Y.Doc();
    const text = doc.getText("t");
    for (let i = 0; i < letters; i++) {
      doc.clientID = 1 + (i % 2);
      text.insert(i, "a");
    }
    return Y.encodeStateAsUpdate(doc);
  }

  test("stops an apply that integrates past its share of the thread's CPU time, and leaves the same apply whole with no clock", () => {
    const state = typed(50_000);
    assert.throws(() => boundedApply(new Y.Doc({ gc: false }), state, CONFLICT_STEPS, 1), ApplyPastClock);
    const doc = new Y.Doc({ gc: false });
    assert.equal(boundedApply(doc, state, CONFLICT_STEPS, null), 0);
    assert.equal(doc.getText("t").length, 50_000);
  });

  test("stops a deletion alone past its clock, which integrates nothing", async () => {
    const state = typed(1_000);
    const tab = new Y.Doc();
    Y.applyUpdate(tab, state);
    tab.getText("t").delete(0, 1_000);
    const deletion = Y.encodeStateAsUpdate(tab, Y.encodeStateVectorFromUpdate(state));
    const doc = new Y.Doc({ gc: false });
    Y.applyUpdate(doc, state);
    // Each item deleted costs half a millisecond of the tests' own readings, so the clock of 1 ms is spent at the second.
    await onOwnReadings(() => {
      assert.equal(
        costlyDeletes(() => assert.throws(() => boundedApply(doc, deletion, CONFLICT_STEPS, 1), ApplyPastClock)),
        2,
        "the apply looks at the clock at each item it deletes and stops at the first that finds it spent",
      );
    });
  });

  test("judges the thread's CPU time, so an apply whose thread waits past the clock is refused nothing", () => {
    // Each letter's content sleeps 2 ms as it integrates: 80 ms on the clock and almost none of the thread's CPU time.
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    const contentIntegrate = Y.ContentString.prototype.integrate;
    Y.ContentString.prototype.integrate = function (this: Y.ContentString, transaction: Y.Transaction, item: Y.Item): void {
      Atomics.wait(sleep, 0, 0, 2);
      contentIntegrate.call(this, transaction, item);
    };
    try {
      const state = typed(40);
      const t0 = performance.now();
      const doc = new Y.Doc();
      assert.equal(boundedApply(doc, state, CONFLICT_STEPS, 20), 0);
      assert.ok(performance.now() - t0 >= 60, "it waited past the clock");
      assert.equal(doc.getText("t").length, 40);
    } finally {
      Y.ContentString.prototype.integrate = contentIntegrate;
    }
  });

  test("answers rebuild for a room's state past the clock and invalid for an update past it, and takes a state fresh from its JSON without the clock, never the update", () => {
    const big = typed(50_000);
    const small = typed(2);
    const letter = (state: Uint8Array) => {
      const tab = new Y.Doc();
      tab.clientID = 5;
      Y.applyUpdate(tab, state);
      tab.getText("t").insert(0, "q");
      return Y.encodeStateAsUpdate(tab, Y.encodeStateVectorFromUpdate(state));
    };
    assert.equal(answer(makeScratch(big, letter(big), 2 ** 30, { ms: 1 })), "rebuild");
    const made = makeScratch(big, letter(big), 2 ** 30, { ms: 1, built: true });
    assert.ok(made.ok && made.scratch.ydoc.getText("t").length === 50_001, "the built state and the letter");
    made.scratch.ydoc.destroy();
    assert.equal(answer(makeScratch(small, big, 2 ** 30, { ms: 1 })), "invalid");
    assert.equal(answer(makeScratch(small, big, 2 ** 30, { ms: 1, built: true })), "invalid");
  });

  test("stops a scratch's collect whose joins of deleted structs pass the clock, though it integrates and deletes nothing (EDIT-FABLE-27, EDIT-OPUS-25)", async () => {
    // 4,000 two-letter structs, each with its first letter deleted, before a tail of 20,000 one-letter ones. The edit
    // deletes each second letter, which joins its deleted neighbor at the collect with a splice of the array each.
    const tab = new Y.Doc();
    tab.clientID = 7;
    const text = new Y.XmlText();
    tab.transact(() => {
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [text]);
      tab.getXmlFragment(BODY_FRAGMENT).insert(0, [paragraph]);
      for (let i = 0; i < 4_000; i++) text.insert(0, "ab");
      for (let i = 0; i < 20_000; i++) text.insert(0, "x");
    });
    const room = new Y.Doc();
    Y.applyUpdate(room, Y.encodeStateAsUpdate(tab));
    const ranges = (from: number) => {
      // No structs, then a delete set of client 7 alone.
      const bytes = [0, 1, 7];
      const varuint = (n: number) => {
        for (; n > 127; n = Math.floor(n / 128)) bytes.push(128 | (n % 128));
        bytes.push(n);
      };
      varuint(4_000);
      for (let i = 0; i < 4_000; i++) {
        varuint(from + 2 * i);
        varuint(1);
      }
      return Uint8Array.from(bytes);
    };
    Y.applyUpdate(room, ranges(2));
    const state = Y.encodeStateAsUpdate(room);
    const scratch = () => {
      const made = makeScratch(state, ranges(3), 2 ** 30);
      assert.ok(made.ok, "the apply itself stays within its clock");
      return made.scratch;
    };
    const stopped = scratch();
    const whole = scratch();
    // Each join tried costs half a millisecond of the tests' own readings, so the clock of 2 ms is spent at the fourth.
    await onOwnReadings(() => {
      assert.equal(
        costlyJoins(() => assert.throws(() => collect(stopped, 2), ApplyPastClock)),
        4,
        "the collect looks at the clock at each join and stops at the first that finds it spent",
      );
      assert.ok(costlyJoins(() => collect(whole, null)) >= 4_000, "the whole collect tries a join for each deleted pair");
    });
  });

  test("stops a scratch's collect whose joins of a deleted block's collected children pass the clock (EDIT-FABLE-78)", async () => {
    // A block of 5,000 letters, each typed before the last, so no two of its items join, which the edit deletes whole.
    // The collect makes each child a collected struct and joins each with the next through `Y.GC.prototype.mergeWith`,
    // with no item integrated, deleted or joined.
    const tab = new Y.Doc();
    tab.clientID = 7;
    const text = new Y.XmlText();
    tab.transact(() => {
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [text]);
      tab.getXmlFragment(BODY_FRAGMENT).insert(0, [paragraph]);
      for (let i = 0; i < 5_000; i++) text.insert(0, "a");
    });
    const state = Y.encodeStateAsUpdate(tab);
    const edited = new Y.Doc();
    Y.applyUpdate(edited, state);
    edited.getXmlFragment(BODY_FRAGMENT).delete(0, 1);
    const deletion = Y.encodeStateAsUpdate(edited, Y.encodeStateVector(tab));
    const scratch = () => {
      const made = makeScratch(state, deletion, 2 ** 30);
      assert.ok(made.ok, "the apply itself stays within its clock");
      return made.scratch;
    };
    const stopped = scratch();
    const whole = scratch();
    // Each join tried costs half a millisecond of the tests' own readings, so the clock of 2 ms is spent at the fourth.
    await onOwnReadings(() => {
      assert.equal(
        costlyJoins(() => assert.throws(() => collect(stopped, 2), ApplyPastClock)),
        4,
        "the collect looks at the clock at each join of collected structs and stops at the first that finds it spent",
      );
      assert.ok(costlyJoins(() => collect(whole, null)) >= 5_000, "the whole collect joins each child with the next");
    });
  });

  function threadMs(): number {
    const used = process.threadCpuUsage();
    return (used.user + used.system) / 1000;
  }

  /** The tests' own reading of CPU time and time passed, while `onOwnReadings()` runs. */
  let own: number | null = null;

  /** Spends `ms` of the thread's CPU time, or moves the tests' own readings on by `ms`. */
  function burn(ms: number): void {
    if (own !== null) {
      own += ms;
      return;
    }
    const end = threadMs() + ms;
    while (threadMs() < end);
  }

  /**
   * Runs `work` with the clocks reading the tests' own CPU time and time
   * passed, which only `burn()` moves, so a count proves the clocks'
   * adding up whatever the machine's speed. On Linux the thread's CPU
   * time moves a scheduler tick at a time, 4 ms at 250 Hz, which put
   * 20.004 ms where 10 were spent.
   */
  async function onOwnReadings<T>(work: () => Promise<T> | T): Promise<T> {
    own = 0;
    useReadings({ cpu: () => own!, wall: () => own! });
    try {
      return await work();
    } finally {
      own = null;
      useReadings(null);
    }
  }

  /** Runs `work` with each letter costing half a millisecond of the thread's CPU as it integrates. */
  async function costlyLetters<T>(work: () => Promise<T> | T): Promise<T> {
    const contentIntegrate = Y.ContentString.prototype.integrate;
    Y.ContentString.prototype.integrate = function (this: Y.ContentString, transaction: Y.Transaction, item: Y.Item): void {
      burn(0.5);
      contentIntegrate.call(this, transaction, item);
    };
    try {
      return await work();
    } finally {
      Y.ContentString.prototype.integrate = contentIntegrate;
    }
  }

  /**
   * Runs `work` with each join of two structs that Yjs tries, an item's or a collected struct's, costing half a
   * millisecond of the tests' own readings before the clock's look, and answers how many it tried.
   */
  function costlyJoins(work: () => void): number {
    const itemJoin = Y.Item.prototype.mergeWith;
    const gcJoin = Y.GC.prototype.mergeWith;
    let joins = 0;
    Y.Item.prototype.mergeWith = function (this: Y.Item, right: Y.Item): boolean {
      joins++;
      burn(0.5);
      return itemJoin.call(this, right);
    };
    Y.GC.prototype.mergeWith = function (this: Y.GC, right: Y.GC): boolean {
      joins++;
      burn(0.5);
      return gcJoin.call(this, right);
    };
    try {
      work();
    } finally {
      Y.Item.prototype.mergeWith = itemJoin;
      Y.GC.prototype.mergeWith = gcJoin;
    }
    return joins;
  }

  /** Runs `work` with each item Yjs deletes costing half a millisecond of the tests' own readings before the clock's look, and answers how many it deleted. */
  function costlyDeletes(work: () => void): number {
    const deleteItem = Y.Item.prototype.delete;
    let deletes = 0;
    Y.Item.prototype.delete = function (this: Y.Item, transaction: Y.Transaction): void {
      deletes++;
      burn(0.5);
      deleteItem.call(this, transaction);
    };
    try {
      work();
    } finally {
      Y.Item.prototype.delete = deleteItem;
    }
    return deletes;
  }

  /** Updates of `counts` letters each, one after another, each letter an item of its own. */
  function letterRuns(...counts: number[]): Uint8Array[] {
    const tab = new Y.Doc();
    const text = tab.getText("t");
    const runs: Uint8Array[] = [];
    for (const count of counts) {
      const sv = Y.encodeStateVector(tab);
      for (let i = 0; i < count; i++) {
        tab.clientID = 1 + (text.length % 2);
        text.insert(text.length, "a");
      }
      runs.push(Y.encodeStateAsUpdate(tab, sv));
    }
    return runs;
  }

  test("charges a clock two applies share with their own work alone, never a state applied on its own clock, work on none, or another task's during a wait (LIVE-ASTRA-17)", async () => {
    const [first, second] = letterRuns(20, 20);
    const [costly] = letterRuns(120);
    const clock = new ApplyClock(30);
    const doc = new Y.Doc({ gc: false });
    await onOwnReadings(() => costlyLetters(async () => {
      boundedApply(doc, first!, CONFLICT_STEPS, clock);
      // 60 ms on a clock of its own, as a room's state applies in the edit's scratch.
      boundedApply(new Y.Doc({ gc: false }), costly!, CONFLICT_STEPS, 5_000);
      burn(40);
      await new Promise<void>((resolve) =>
        setTimeout(() => {
          burn(60);
          resolve();
        }, 1),
      );
      boundedApply(doc, second!, CONFLICT_STEPS, clock);
    }));
    assert.equal(doc.getText("t").length, 40);
    assert.ok(!clock.running);
    assert.equal(clock.used, 20, "the two applies' own 20 ms");
  });

  test("lets 20 parts share one clock whose updates fit it, though each part's state costs more than the whole clock (EDIT-OPUS-31)", async () => {
    // Each state 20 letters, 10 ms, applied on its own clock, and each update one letter, 0.5 ms, on the edit's.
    const parts = Array.from({ length: 20 }, () => letterRuns(20, 1));
    const clock = new ApplyClock(20);
    const made = await onOwnReadings(() => costlyLetters(() => parts.map(([state, update]) => makeScratch(state!, update!, 99, { clock }))));
    assert.deepEqual(made.map((m) => m.ok), parts.map(() => true));
    for (const m of made) if (m.ok) m.scratch.ydoc.destroy();
    assert.ok(!clock.running);
    assert.equal(clock.used, 10, "the updates' own 10 ms");
  });

  test("stops a clock while another runs inside it, null included, and adds up its own spans to its limit (LIVE-ASTRA-17)", async () => {
    const [first, second, third] = letterRuns(20, 20, 40);
    const outer = new ApplyClock(30);
    const doc = new Y.Doc({ gc: false });
    await onOwnReadings(() => costlyLetters(() => {
      clocked(outer, () => {
        boundedApply(doc, first!, CONFLICT_STEPS, outer);
        clocked(5_000, () => burn(60));
        // No clock, as a state fresh from its JSON, which uses up nothing (ruling 72).
        clocked(null, () => burn(60));
        boundedApply(doc, second!, CONFLICT_STEPS, outer);
      });
      assert.equal(outer.used, 20, "its own 20 ms");
      assert.throws(() => boundedApply(doc, third!, CONFLICT_STEPS, outer), ApplyPastClock, "its spans add up past 30 ms");
    }));
  });

  test("stops a clock spent before it starts at its first look, though the reading has not moved since", async () => {
    const [letters] = letterRuns(3);
    await onOwnReadings(() => {
      assert.throws(() => boundedApply(new Y.Doc(), letters!, CONFLICT_STEPS, new ApplyClock(0)), ApplyPastClock, "a limit of 0");
      const clock = new ApplyClock(4);
      clock.run(() => burn(4));
      assert.throws(() => boundedApply(new Y.Doc(), letters!, CONFLICT_STEPS, clock), ApplyPastClock, "a limit used up exactly");
    });
  });

  test("a meter adds up the thread's CPU time of its spans alone, and of an async span only the stretch before its first await (LIVE-ASTRA-17)", async () => {
    const meter = new CpuMeter();
    await onOwnReadings(async () => {
      meter.run(() => burn(20));
      await new Promise<void>((resolve) =>
        setTimeout(() => {
          burn(40);
          resolve();
        }, 1),
      );
      await meter.run(async () => {
        burn(20);
        await new Promise<void>((resolve) =>
          setTimeout(() => {
            burn(40);
            resolve();
          }, 1),
        );
      });
    });
    assert.ok(!meter.running);
    assert.equal(meter.used, 40, "its spans' 40 ms");
  });
});
