import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { newGuard, World } from "./guardModel.ts";

/**
 * The guard of D-261225-33 over any interleaving of what tabs do in a
 * collecting room: typing, splits, joins, drags, cuts, copies, pastes,
 * undo and redo, every secret action, going offline and back, records
 * aging out, copies' edits, and corrections the room writes into an edit. The claim: no word made secret stands in
 * public unless somebody copied it (docs/design/m5-coediting.md, section
 * 5.5). A reload forgets the marks, the limit the note names, so with
 * reloads a fault counts only where a reload dropped one. Tabs of one
 * device share its clipboard, and a tab's own reload draws it a new key
 * (EDIT-OPUS-11).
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
  ["correct", 1],
  ["reloadTab", 0],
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
    case "reloadTab": w.reloadTab(t); break;
    case "correct": w.correctNext(t, op.b); break;
  }
}

function play(tabs: number, list: readonly Op[], devices?: number[]): World {
  const w = new World({ guard: newGuard, tabs, body: ["ab", "cdef", "gh", "ijk", "lm"], secrets: { s1: ["xy", "zw"] }, ...(devices ? { devices } : {}) });
  for (const op of list) {
    step(w, { ...op, tab: op.tab % tabs });
    if (w.bad.length > 0) break;
  }
  return w;
}

function claim(tabs: number, devices?: number[]) {
  return (list: Op[]) => {
    const w = play(tabs, list, devices);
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

/**
 * Two tabs that cut the same words at once, one then pasting its copy
 * and making it secret while the other brings its copy back, by a paste,
 * an undo, or a paste sent with typing: that way back is what the mark is
 * for (ruling 32), and random lists reach the race too seldom to test the
 * typed flag. Random ops stand between the steps. With `device`, tab 1's
 * person brings the words back from tab 2 on the same device, or from
 * tab 1 once it reloaded under a new key (EDIT-OPUS-11).
 */
function holderPastes(device = false): fc.Arbitrary<Op[]> {
  const n = fc.nat();
  const noise = fc.array(fc.tuple(fc.nat({ max: 15 }), ops(UNDO).map((l) => l[0]!)), { maxLength: 12 });
  return fc.tuple(n, n, n, n, n, n, n, fc.nat({ max: 3 }), fc.nat({ max: 3 }), fc.boolean(), fc.nat({ max: 2 }), noise, fc.boolean()).map(([b, c, d, p, q, r, s, early, late, aFirst, back, extra, reload]) => {
    const at = (kind: Kind, tab: number, x = 0, y = 0, z = 0): Op => ({ kind, tab, a: 0, b: x, c: y, d: z });
    const from = device && !reload ? 2 : 1;
    const steps: Op[][] = [
      [at("cut", 0, b, c, d), at("cut", 1, b, c, d)],
      [at("send", 0), at("send", 1)],
      aFirst ? [at("process", 0), at("process", 1)] : [at("process", 1), at("process", 0)],
      [...Array.from({ length: early + 1 }, () => at("deliver", 0)), ...Array.from({ length: early + 1 }, () => at("deliver", 1)), ...(device ? Array.from({ length: early + 1 }, () => at("deliver", 2)) : [])],
      device && reload ? [at("reloadTab", 1), at("send", 1), at("process", 1), at("deliver", 1)] : [],
      [...[[at("paste", from, q, r)], [at("undo", from)], [at("type", from, q, r), at("paste", from, q, r)]][back]!, at("send", from), at("process", from)],
      [...Array.from({ length: late }, () => at("deliver", 0))],
      [at("paste", 0, p, s), at("makeSecret", 0, p, 1, 0), at("send", 0), at("process", 0)],
    ];
    const out: Op[] = [];
    steps.forEach((group, i) => {
      for (const [where, op] of extra) if (where === i) out.push(op);
      out.push(...group);
    });
    return out;
  });
}

test("a tab that brings back words two tabs cut at once never leaves a word made secret in public", () => {
  holds(fc.property(holderPastes(), claim(2)), 400);
});

test("nor does another tab of the same device, nor the cutting tab once reloaded (EDIT-OPUS-11)", () => {
  holds(fc.property(holderPastes(true), claim(3, [0, 1, 1])), 400);
});

test("three tabs on two devices, which reload between a cut and a paste, never leave a word made secret in public unless one copied it", () => {
  holds(fc.property(ops({ ...UNDO, reloadTab: 3 }), claim(3, [0, 1, 1])), 300);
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

/**
 * Two tabs that only type, make blocks secret, send, take what the room
 * sends and reload: nobody deletes a word, so a word that stands nowhere
 * at the end went silently, unless a refusal that met the conflict words
 * showed it, on the screen or in the kept text, which a person reads,
 * never because bytes hold it (EDIT-OPUS-32, EDIT-FABLE-34, EDIT-FABLE-48).
 * Excusing every word of a tab refused once hid a word a later relay took
 * (LIVE-ASTRA-19), and only a refusal shown after a word was typed can
 * show it: a word typed after a refusal, before the fresh opened, is shown
 * by the copy that opened keeps or by nothing (LIVE-ASTRA-22). Several
 * relays can take a tab's waiting words before it reloads, and half the
 * runs play ruling 89's order, so they reach that often. A word is told
 * by its block: it stands where a block of the room that began as its
 * block holds it, and is shown where a line of a refusal, one block on the
 * screen or one entry of the kept text, began as its block and holds it.
 * Each word is a character of its own in half the sessions. In the other
 * half each block's words are the same few letters, the first word typed
 * into a block the same letter as every other block's first, and the page
 * holds a block whose text begins another's and one whose text ends it, so
 * a block's text stands in another block's text too, as a short word does,
 * which an entry of another block kept in its place hid (EDIT-OPUS-43).
 * The page holds no empty block until commit 4, and no word is typed into
 * one: **Make secret** of the body's last block still leaves an empty
 * paragraph in its place (EDIT-FABLE-69). Two tabs that type into one
 * each put a text of their own into it, and the binding then writes
 * the block anew for one tab's next letter, deleting the other's text with
 * letters it never saw, so a word goes with nobody told (EDIT-FABLE-58).
 * The tab's writer by offset ends that (D-261225-50). Until then the fixed
 * tests of two texts in one line hold the loss by name.
 */
const SILENT = { ...Object.fromEntries(KINDS.map(([k]) => [k, 0])), type: 30, makeSecret: 8, send: 17, process: 20, deliver: 20, reloadTab: 5 };

/**
 * Ruling 89's order with random ops between its steps: tab 1 types into a
 * block tab 0 then makes secret, takes that relay, types into another
 * block, and takes the relay of tab 0's second action before it reloads.
 * Random lists of the kinds above reach a second relay over a kept copy
 * almost never, since a tab sends its words long before two actions pass.
 * Where only actions take words, the copy's first word is refused whether
 * or not the copy was renewed, so what the renewal saves shows only after
 * a plain removal, which the model's fixed test of ruling 89 plays. With
 * up to two reloads and opens between the second word and the action that
 * takes it (ruling 94), a renewal asked of whole changes keeps no copy
 * though actions alone take words, which this order finds by itself.
 */
function renewalOrders(): fc.Arbitrary<Op[]> {
  const n = fc.nat();
  const noise = fc.array(fc.tuple(fc.nat({ max: 12 }), ops(SILENT).map((l) => l[0]!)), { maxLength: 10 });
  return fc.tuple(n, n, n, n, fc.nat({ max: 2 }), fc.nat({ max: 2 }), fc.boolean(), fc.nat({ max: 2 }), noise).map(([i, x, j, y, early, late, sendFirst, reloads, extra]) => {
    const at = (kind: Kind, tab: number, b = 0, c = 0): Op => ({ kind, tab, a: 0, b, c, d: 0 });
    const steps: Op[][] = [
      [at("type", 1, i, x)],
      sendFirst ? [at("send", 1)] : [],
      [at("makeSecret", 0, i), at("send", 0), at("process", 0)],
      Array.from({ length: early + 1 }, () => at("deliver", 1)),
      [at("type", 1, j, y)],
      // Ruling 94's reloads and opens between the second word and the action that takes it.
      Array.from({ length: reloads }, () => [at("reloadTab", 1), at("process", 1), at("deliver", 1)]).flat(),
      Array.from({ length: early + 1 }, () => at("deliver", 0)),
      [at("makeSecret", 0, j), at("send", 0), at("process", 0)],
      Array.from({ length: late + 1 }, () => at("deliver", 1)),
      [at("reloadTab", 1)],
    ];
    const out: Op[] = [];
    steps.forEach((group, k) => {
      for (const [where, op] of extra) if (where === k) out.push(op);
      out.push(...group);
    });
    return out;
  });
}

/** The first letter the silent property types, past every letter its blocks begin with. */
const TYPED = 0x5000;

/** A block's text with the letters typed into it taken out: the text it began with, which tells one block from another. */
function blockOf(text: string): string {
  return [...text].filter((c) => c.charCodeAt(0) < TYPED).join("");
}

test("tabs that only type, make secrets and reload never lose a word with nobody told", () => {
  let renewed = 0;
  let runs = 0;
  holds(
    fc.property(fc.boolean(), fc.oneof(ops(SILENT), renewalOrders()), (shared, list) => {
      // With shared letters, one block's text begins another's and one ends it, so one block's text can stand in another's.
      const w = new World({ guard: newGuard, tabs: 2, body: shared ? ["ab", "b", "a", "cd"] : ["ab", "cdef", "gh", "ij"] });
      // Each word typed, by its block and its letter, with its tab and how many refusals that tab had shown then: only
      // one shown after can hold it.
      const typed: Array<{ block: string; word: string; t: number; toldBefore: number }> = [];
      const words = new Map<string, number>();
      let next = 0;
      for (const op of list) {
        const t = op.tab % 2;
        if (op.kind === "type") {
          const docs = w.docsOf(t);
          const doc = docs[op.a % docs.length]!;
          const text = w.blockText(t, doc, op.b % 4);
          if (text === null || text === "") continue;
          const block = blockOf(text);
          const count = words.get(block) ?? 0;
          const word = String.fromCharCode(TYPED + (shared ? count : next));
          if (w.type(t, doc, op.b % 4, op.c % 4, word)) {
            words.set(block, count + 1);
            next++;
            typed.push({ block, word, t, toldBefore: (w.told.get(t) ?? []).length });
          }
        } else if (op.kind === "makeSecret") w.makeSecret(t, op.b % 4, 0, null);
        else step(w, { ...op, tab: t });
      }
      assert.ok(w.drain(), "the room settles");
      assert.deepEqual(w.keptMisjudged, [], w.log.join("\n"));
      const holding = (lines: readonly string[], block: string, word: string) => lines.some((line) => blockOf(line) === block && line.includes(word));
      const stands = w.docs.flatMap((d) => w.blockTexts(d));
      const shown = (x: (typeof typed)[number]) => (w.told.get(x.t) ?? []).slice(x.toldBefore).some((s) => holding(s.split("\n"), x.block, x.word));
      assert.deepEqual(
        typed.filter((x) => !holding(stands, x.block, x.word) && !shown(x)),
        [],
        w.log.join("\n"),
      );
      runs++;
      if (w.reloadsRenewed > 0) renewed++;
    }),
    600,
  );
  assert.ok(renewed > runs / 100, `${renewed} of ${runs} runs reloaded a copy a second relay renewed`);
});
