import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { newGuard, World } from "./guardModel.ts";

/**
 * The guard of D-261225-33 over any interleaving of what tabs do in a
 * collecting room: typing, splits, joins, drags, cuts, copies, pastes,
 * undo and redo, every secret action, going offline and back, records
 * aging out, and copies' edits. The claim: no word made secret stands in
 * public unless somebody copied it (docs/design/m5-coediting.md, section
 * 5.5). A reload forgets the marks, the limit the note names, so with
 * reloads a fault counts only where a reload dropped one.
 */

const KINDS = [
  ["type", 6],
  ["del", 2],
  ["split", 3],
  ["join", 2],
  ["heading", 1],
  ["drag", 2],
  ["cut", 2],
  ["copy", 1],
  ["paste", 3],
  ["cutBlock", 1],
  ["removeBlock", 1],
  ["undo", 2],
  ["redo", 1],
  ["makeSecret", 3],
  ["dragOut", 1],
  ["moveBetween", 1],
  ["deleteSecret", 1],
  ["send", 6],
  ["process", 8],
  ["deliver", 8],
  ["offline", 1],
  ["online", 1],
  ["later", 1],
] as const;
type Kind = (typeof KINDS)[number][0] | "reload";
type Op = { kind: Kind; tab: number; a: number; b: number; c: number; d: number };

/** Ops with their default weights, any of them changed: races want sends and actions close together, undo wants cuts and pastes. */
function ops(changes: Partial<Record<Kind, number>> = {}, reloads = false): fc.Arbitrary<Op[]> {
  const kinds: Array<[Kind, number]> = [...KINDS, ...(reloads ? [["reload", 1] as [Kind, number]] : [])].map(([k, w]) => [k, changes[k] ?? w]);
  const op = fc.record({
    kind: fc.oneof(...kinds.map(([k, weight]) => ({ arbitrary: fc.constant(k), weight }))),
    tab: fc.nat({ max: 2 }),
    a: fc.nat(),
    b: fc.nat(),
    c: fc.nat(),
    d: fc.nat(),
  });
  return fc.array(op, { minLength: 5, maxLength: 80, size: "max" });
}

function step(w: World, op: Op): void {
  const t = op.tab;
  const docs = w.docsOf(t);
  const doc = docs[op.a % docs.length]!;
  const secrets = docs.filter((d) => d !== "body");
  switch (op.kind) {
    case "type": w.type(t, doc, op.b, op.c); break;
    case "del": w.del(t, doc, op.b, op.c, op.d); break;
    case "split": w.split(t, doc, op.b, op.c); break;
    case "join": w.join(t, doc, op.b); break;
    case "heading": w.heading(t, doc, op.b); break;
    case "drag": w.drag(t, doc, op.b, op.c); break;
    case "cut": w.cut(t, doc, op.b, op.c, op.d); break;
    case "copy": w.copy(t, doc, op.b, op.c, op.d); break;
    case "paste": w.paste(t, doc, op.b, op.c); break;
    case "cutBlock": w.cutBlock(t, doc, op.b); break;
    case "removeBlock": w.removeBlock(t, doc, op.b); break;
    case "undo": w.undo(t, doc); break;
    case "redo": w.undo(t, doc, true); break;
    case "makeSecret": w.makeSecret(t, op.b, op.c, op.d % 3 === 0 || secrets.length === 0 ? null : secrets[op.d % secrets.length]!); break;
    case "dragOut": if (secrets.length > 0) w.dragOut(t, secrets[op.a % secrets.length]!, op.b, op.c); break;
    case "moveBetween": if (secrets.length > 1) w.moveBetween(t, secrets[op.a % secrets.length]!, op.b, secrets[op.c % secrets.length]!); break;
    case "deleteSecret": if (secrets.length > 0) w.deleteSecret(t, secrets[op.a % secrets.length]!); break;
    case "send": w.send(t); break;
    case "process": w.process(t); break;
    case "deliver": w.deliver(t); break;
    case "offline": w.offline(t); break;
    case "online": w.online(t); break;
    case "later": w.later(op.a % 4 === 0 ? 130_000 : 1_000); break;
    case "reload": w.reload(); break;
  }
}

function play(tabs: number, list: readonly Op[]): World {
  const w = new World({ guard: newGuard, tabs, body: ["ab", "cdef", "gh", "ijk", "lm"], secrets: { s1: ["xy", "zw"] } });
  for (const op of list) {
    step(w, { ...op, tab: op.tab % tabs });
    if (w.bad.length > 0) break;
  }
  return w;
}

function claim(tabs: number) {
  return (list: Op[]) => {
    const w = play(tabs, list);
    assert.deepEqual(w.bad, [], w.log.join("\n"));
    assert.ok(w.drain(), "the room settles");
    assert.deepEqual(w.bad, [], w.log.join("\n"));
  };
}

const RACES = { send: 15, process: 10, deliver: 3, makeSecret: 5, type: 8, split: 4 };
const UNDO = { undo: 12, cut: 8, paste: 10, cutBlock: 4, drag: 4, send: 12, process: 8, makeSecret: 4 };

test("two tabs never leave a word made secret in public unless one copied it", () => {
  holds(fc.property(ops(), claim(2)), 400);
  holds(fc.property(ops(RACES), claim(2)), 400);
  holds(fc.property(ops(UNDO), claim(2)), 400);
});

test("three tabs never leave a word made secret in public unless one copied it", () => {
  holds(fc.property(ops(), claim(3)), 300);
  holds(fc.property(ops(RACES), claim(3)), 300);
  holds(fc.property(ops(UNDO), claim(3)), 300);
});

test("with reloads, a word made secret stands in public only where a reload forgot a mark", () => {
  holds(
    fc.property(fc.nat({ max: 1 }), ops(RACES, true), (three, list) => {
      const w = play(2 + three, list);
      w.drain();
      if (w.bad.length > 0) assert.ok(w.markLost, w.log.join("\n"));
    }),
    400,
  );
});
