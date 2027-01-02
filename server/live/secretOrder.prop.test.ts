import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { placeAsSent, sentOrder, type Stand } from "./secretOrder.ts";

/**
 * Where an edit's moves and adds put their secrets among the page's (docs/design/m5-coediting.md, Appendix L step 4,
 * STORE-FABLE-9), over random pages of two gaps, some of whose secrets the sender does not read.
 */

const SEEN: readonly string[] = ["A", "B", "C", "D", "E"];
const HIDDEN: readonly string[] = ["h", "k", "m"];
const reads = (id: string) => SEEN.includes(id);

/** The page's secrets in the room's order, each at one of two gaps, some of them hidden from the sender. */
const pageArb = fc
  .tuple(fc.shuffledSubarray([...SEEN], { minLength: 1 }), fc.subarray([...HIDDEN]), fc.array(fc.nat(), { minLength: 8, maxLength: 8 }), fc.array(fc.nat(1), { minLength: 8, maxLength: 8 }))
  .map(([seen, hidden, spots, gaps]): Stand[] => {
    const ids: string[] = [...seen];
    for (const [i, id] of hidden.entries()) ids.splice(spots[i]! % (ids.length + 1), 0, id);
    return ids.map((id, i) => ({ id, at: gaps[i]! })).sort((a, b) => a.at - b.at);
  });

const visible = (stood: readonly Stand[]) => stood.filter((s) => reads(s.id));

describe("where an edit's moves and adds put their secrets", () => {
  test("reads the same with the secrets its sender does not read as without them, whatever order the sender names", () => {
    holds(
      fc.property(pageArb, fc.subarray([...SEEN], { minLength: 1 }), fc.shuffledSubarray([...SEEN, ...HIDDEN]), fc.array(fc.nat(1), { minLength: 5, maxLength: 5 }), (stood, named, order, to) => {
        // A secret the page does not hold is one the edit adds.
        const goes = new Map(named.map((id, i) => [id, to[i]!] as const));
        const known = (id: string) => reads(id) && (goes.has(id) || stood.some((s) => s.id === id));
        const sent = sentOrder(order, named, known);
        const whole = placeAsSent(stood, goes, sent);
        const without = placeAsSent(visible(stood), goes, sent);
        assert.deepEqual(visible(whole.order), without.order, "the order its sender sees");
        assert.deepEqual([...whole.placed].sort(), [...without.placed].sort(), "the secrets it placed");
        assert.deepEqual(whole.order.filter((s) => !reads(s.id)), stood.filter((s) => !reads(s.id)), "the others keep their gaps and their order");
        // The same edit again changes nothing, as one sent again after a lost answer.
        const again = placeAsSent(whole.order, goes, sent);
        assert.deepEqual(again.order, whole.order);
        assert.equal(again.placed.size, 0);
      }),
      2_000,
    );
  });

  test("gives the sender the page it arranged, with the moves its tab names: each secret put at another gap, and each whose position differs from where its anchor alone leaves it", () => {
    holds(
      fc.property(pageArb, fc.shuffledSubarray([...SEEN], { minLength: 5 }), fc.array(fc.nat(1), { minLength: 5, maxLength: 5 }), (stood, shuffled, to) => {
        const before = visible(stood);
        const wanted = shuffled.flatMap((id, i) => (before.some((s) => s.id === id) ? [{ id, at: to[i]! }] : [])).sort((a, b) => a.at - b.at);
        const gapOf = new Map(wanted.map((s) => [s.id, s.at]));
        const stand = before.map((s) => ({ id: s.id, at: gapOf.get(s.id)! })).sort((a, b) => a.at - b.at);
        const moves = wanted.filter((s, i) => before.find((b) => b.id === s.id)!.at !== s.at || stand[i]!.id !== s.id);
        // The edit lists its moves in no order that means anything.
        const goes = new Map(moves.map((m) => [m.id, m.at] as const).reverse());
        const made = placeAsSent(stood, goes, sentOrder(wanted.map((s) => s.id), goes.keys(), reads));
        assert.deepEqual(visible(made.order), wanted);
        assert.equal(made.placed.size > 0, moves.length > 0);
      }),
      2_000,
    );
  });

  test("gives the sender the page it shows after any number of drags joined into one edit, which names each secret a drag moved with its newest gap and the newest order alone", () => {
    const drags = fc.array(fc.record({ from: fc.nat(), to: fc.nat(), at: fc.nat(3) }), { minLength: 1, maxLength: 6 });
    holds(
      fc.property(pageArb, drags, (stood, made) => {
        let shown = visible(stood).map((s) => ({ ...s }));
        const goes = new Map<string, number>();
        for (const drag of made) {
          const before = shown;
          const wanted = before.map((s) => ({ ...s }));
          const [one] = wanted.splice(drag.from % wanted.length, 1);
          wanted.splice(drag.to % (wanted.length + 1), 0, { id: one!.id, at: drag.at });
          wanted.sort((a, b) => a.at - b.at);
          // As the tab names them: each at another gap than before, and each whose position its anchor alone does not give.
          const stand = before.map((s) => ({ id: s.id, at: wanted.find((w) => w.id === s.id)!.at })).sort((a, b) => a.at - b.at);
          for (const [i, w] of wanted.entries()) if (before.find((b) => b.id === w.id)!.at !== w.at || stand[i]!.id !== w.id) goes.set(w.id, w.at);
          shown = wanted;
        }
        const placed = placeAsSent(stood, goes, sentOrder(shown.map((s) => s.id), goes.keys(), reads));
        assert.deepEqual(visible(placed.order), shown);
      }),
      2_000,
    );
  });

  test("ends four drags joined into one edit as the tab shows them, where each secret's place in the order of its own drag put E above D (DOOR-ASTRA-04)", () => {
    // D to gap 2, A to gap 3, B after A, then E after D.
    const stood = [["A", 1], ["B", 1], ["D", 3], ["E", 4]].map(([id, at]) => ({ id: id as string, at: at as number }));
    const goes = new Map([["D", 2], ["A", 3], ["B", 3], ["E", 2]]);
    assert.deepEqual(placeAsSent(stood, goes, sentOrder(["D", "E", "A", "B"], goes.keys(), reads)).order.map((s) => s.id), ["D", "E", "A", "B"]);
  });

  test("puts D above B from moves listed C, B, D, where one put back at a time ended A, D, C, B", () => {
    const order = ["A", "D", "B", "C"];
    const goes = new Map(["C", "B", "D"].map((id) => [id, 1]));
    const stood = ["A", "B", "C", "D"].map((id) => ({ id, at: 1 }));
    assert.deepEqual(placeAsSent(stood, goes, sentOrder(order, goes.keys(), reads)).order.map((s) => s.id), order);
  });
});

test("the sender's order names no secret its sender does not know, has one it leaves out last, and one named twice where it is named first", () => {
  assert.deepEqual(sentOrder(["h", "B", "A"], ["A"], reads), ["B", "A"]);
  assert.deepEqual(sentOrder(["C", "B"], ["A"], reads), ["C", "B", "A"]);
  assert.deepEqual(sentOrder(["A", "B", "A"], ["A", "B"], reads), ["A", "B"]);
});
