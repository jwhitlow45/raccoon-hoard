import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Y from "yjs";
import { liveDoc } from "#shared/live/liveDoc.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { ApplyClock, ApplyPastClock, clocked, lookAtClock } from "./conflicts.ts";
import * as guard from "./guard.ts";
import { markAfter, readMark, type MarkFacts } from "./guard.ts";
import { collect, makeScratch, ROOM_ORIGIN, type Scratch } from "./scratch.ts";
import * as take from "./take.ts";
import { takeEdit, type TakePart } from "./take.ts";

/** The room's take of an accepted edit (docs/design/m5-coediting.md, Appendix L step 8, rulings 84, 90 and 91). */

const ROOM_CLIENT = 2 ** 30;
const fragmentOf = (doc: Y.Doc) => doc.getXmlFragment(BODY_FRAGMENT);

function para(text: string): Y.XmlElement {
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  return p;
}

function roomOf(...texts: string[]): Y.Doc {
  const doc = liveDoc({ gc: true });
  // Not the scratch's client, so a write the scratch makes as the room's never lands in the room as its own, which Yjs would answer by drawing a new client.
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
  const keep = (u: Uint8Array) => (out = u);
  doc.on("update", keep);
  doc.transact(fn);
  doc.off("update", keep);
  assert.ok(out !== null);
  return out;
}

/** The edit's collected scratch of a room document, as the executor hands it to the take. */
function scratchOf(room: Y.Doc, update: Uint8Array): Scratch {
  const made = makeScratch(Y.encodeStateAsUpdate(room), update, ROOM_CLIENT);
  assert.ok(made.ok);
  collect(made.scratch, null);
  return made.scratch;
}

const textOf = (doc: Y.Doc, i: number) => (fragmentOf(doc).get(i) as Y.XmlElement).get(0) as Y.XmlText;

function facts(room: Y.Doc, update: Uint8Array): MarkFacts {
  return { room, deletions: Y.decodeUpdate(update).ds, sawMark: true, update, base: null, mark: null, typed: false };
}

/** Spent before it looks, so one look throws whatever the grain of the thread's CPU time. */
function spent(): ApplyClock {
  const clock = new ApplyClock(1);
  clocked(clock, () => {
    while (clock.used < 2);
  });
  return clock;
}

describe("the room's take of an edit", () => {
  test("applies each scratch's difference to its room document, a new secret's too, and answers what each emitted, which brings a reader to the room's state", () => {
    const room = roomOf("one", "two");
    const reader = tabOf(room, 51);
    const tab = tabOf(room, 21);
    const edit = change(tab, () => {
      textOf(tab, 0).insert(3, "X");
      fragmentOf(tab).delete(1, 1);
    });
    const secret = new Y.Doc();
    secret.clientID = 21;
    fragmentOf(secret).insert(0, [para("hidden")]);
    const state = Y.encodeStateAsUpdate(secret);
    const made = makeScratch(null, state, ROOM_CLIENT);
    assert.ok(made.ok);
    collect(made.scratch, null);
    const added = liveDoc({ gc: true });
    const parts: TakePart[] = [
      { doc: "body", room, scratch: scratchOf(room, edit), update: edit },
      { doc: "33333333-3333-4333-8333-333333333333", room: added, scratch: made.scratch, update: state },
    ];
    const emitted = takeEdit(parts);
    assert.deepEqual(
      emitted.map((e) => e.doc),
      parts.map((p) => p.doc),
    );
    assert.equal(fragmentOf(room).toString(), "<paragraph>oneX</paragraph>");
    assert.equal(fragmentOf(added).toString(), "<paragraph>hidden</paragraph>");
    assert.ok(emitted.every((e) => e.updates.length > 0));
    for (const update of emitted[0]!.updates) Y.applyUpdate(reader, update);
    assert.equal(fragmentOf(reader).toString(), fragmentOf(room).toString());
    assert.ok(Y.equalSnapshots(Y.snapshot(reader), Y.snapshot(room)), "the reader holds what the room holds, from the bytes alone");
  });

  test("records the edit itself, so its mark read after the take throws, and the same bytes in another array read as adding nothing (EDIT-OPUS-33, EDIT-FABLE-29)", () => {
    const room = roomOf("one", "two");
    const tab = tabOf(room, 21);
    const typing = change(tab, () => textOf(tab, 0).insert(1, "X"));
    assert.equal(readMark(facts(room, typing), null).gains, true, "before the take");
    takeEdit([{ doc: "body", room, scratch: scratchOf(room, typing), update: typing }]);
    assert.throws(() => readMark(facts(room, typing), null), /after the room took the edit/);
    const again = readMark(facts(room, typing.slice()), null);
    assert.equal(again.gains, false);
    assert.equal(markAfter(again), null);
  });

  test("never records an update that holds nothing, which callers share between edits (EDIT-FABLE-36, ruling 91)", () => {
    const room = roomOf("one");
    const nothing = Uint8Array.of(0, 0);
    // A document only the room wrote into, as a renewal landing in a part the edit left unchanged.
    const made = makeScratch(Y.encodeStateAsUpdate(room), nothing, ROOM_CLIENT);
    assert.ok(made.ok);
    made.scratch.ydoc.transact(() => textOf(made.scratch.ydoc, 0).insert(0, "R"), ROOM_ORIGIN);
    takeEdit([{ doc: "body", room, scratch: made.scratch, update: nothing }]);
    assert.equal(fragmentOf(room).toString(), "<paragraph>Rone</paragraph>");
    assert.doesNotThrow(() => readMark(facts(room, nothing), null), "a later edit sharing the array reads it");
  });

  test("applies off a clock running outside it, which would break off the room's apply half done, and runs that clock again after (EDIT-FABLE-35, ruling 90)", () => {
    const room = roomOf("one", "two");
    const tab = tabOf(room, 21);
    const typing = change(tab, () => textOf(tab, 0).insert(1, "XYZ"));
    const scratch = scratchOf(room, typing);
    const plain = tabOf(room, 31);
    assert.throws(() => clocked(spent(), () => Y.applyUpdate(plain, Y.encodeStateAsUpdate(scratch.ydoc, Y.encodeStateVector(plain)))), ApplyPastClock, "a plain apply on that clock is broken off");
    let emitted: take.Emitted[] = [];
    assert.throws(
      () =>
        clocked(spent(), () => {
          emitted = takeEdit([{ doc: "body", room, scratch, update: typing }]);
          lookAtClock();
        }),
      ApplyPastClock,
      "the outer clock runs again once the take is done",
    );
    assert.equal(fragmentOf(room).toString(), "<paragraph>oXYZne</paragraph><paragraph>two</paragraph>");
    assert.equal(emitted.length, 1);
    assert.ok(emitted[0]!.updates.length > 0);
  });

  test("is the one way to apply an edit's scratch to a room and record it: neither half is exported", () => {
    assert.deepEqual(Object.keys(take).sort(), ["takeEdit", "tookEdit"]);
    assert.equal("roomTook" in guard, false);
  });
});
