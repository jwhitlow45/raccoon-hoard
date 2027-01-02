import assert from "node:assert/strict";
import { describe, test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { placeAsSent, sentOrder, type Ordered, type Stand } from "./secretOrder.ts";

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
        const sent = sentOrder(named.map((id) => ({ id, order })), known);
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
        const entries: Ordered[] = moves.map((m) => ({ id: m.id, order: wanted.map((s) => s.id) })).reverse();
        const made = placeAsSent(stood, new Map(entries.map((e) => [e.id, gapOf.get(e.id)!])), sentOrder(entries, reads));
        assert.deepEqual(visible(made.order), wanted);
        assert.equal(made.placed.size > 0, moves.length > 0);
      }),
      2_000,
    );
  });

  test("puts D above B from moves listed C, B, D, where one put back at a time ended A, D, C, B", () => {
    const order = ["A", "D", "B", "C"];
    const entries = ["C", "B", "D"].map((id) => ({ id, order }));
    const stood = ["A", "B", "C", "D"].map((id) => ({ id, at: 1 }));
    assert.deepEqual(placeAsSent(stood, new Map(entries.map((e) => [e.id, 1])), sentOrder(entries, reads)).order.map((s) => s.id), order);
  });
});

describe("the sender's order", () => {
  test("has each secret where its own entry has it, in an edit that joins an older change of the order and a newer one", () => {
    // Every secret moved as a block went in before them, then A and B changed places.
    const entries = [
      { id: "A", order: ["B", "A", "C"] },
      { id: "B", order: ["B", "A", "C"] },
      { id: "C", order: ["A", "B", "C"] },
    ];
    for (const listed of [entries, [...entries].reverse()]) assert.deepEqual(sentOrder(listed, reads), ["B", "A", "C"]);
  });

  test("names no secret its sender does not know, and has one its own entry leaves out last", () => {
    assert.deepEqual(sentOrder([{ id: "A", order: ["h", "B", "A"] }], reads), ["B", "A"]);
    assert.deepEqual(sentOrder([{ id: "A", order: ["C", "B"] }], reads), ["C", "B", "A"]);
  });
});
