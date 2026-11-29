// From raccoon-vtt d2768be0258d shared/passphrase.test.ts, for five
// different words. The word list's own checks are in words.test.ts.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { generatePassphrase, randomIndex, type RandomSource } from "./passphrase.ts";
import { WORDS } from "./words.ts";

/** A random source that returns the given values in order, and fails once they run out. */
function scripted(values: number[]): RandomSource {
  let i = 0;
  return (buffer) => {
    const value = values[i++];
    if (value === undefined) throw new Error("the scripted source ran out");
    buffer[0] = value;
    return buffer;
  };
}

describe("randomIndex", () => {
  test("maps a draw into the range", () => {
    assert.equal(randomIndex(10, scripted([23])), 3);
  });

  test("redraws values from the uneven tail so every index is equally likely", () => {
    // 2^32 % 10 = 6, so the last 6 values of the 32-bit range are rejected.
    const tail = 2 ** 32 - 1;
    assert.equal(randomIndex(10, scripted([tail, tail - 5, 7])), 7);
  });

  test("rejects an empty range", () => {
    assert.throws(() => randomIndex(0));
  });
});

describe("generatePassphrase", () => {
  test("joins five different listed words with hyphens, at least 19 characters", () => {
    for (let i = 0; i < 200; i++) {
      const p = generatePassphrase();
      const parts = p.split("-");
      assert.equal(parts.length, 5);
      assert.equal(new Set(parts).size, 5, p);
      for (const part of parts) assert.ok(WORDS.includes(part), part);
      assert.ok(p.length >= 19, p);
    }
  });

  test("uses the random source for each word", () => {
    const words = ["otter", "lantern", "maple", "harbor", "kettle"];
    assert.equal(generatePassphrase({ words, random: scripted([0, 1, 2, 3, 4]) }), "otter-lantern-maple-harbor-kettle");
  });

  test("redraws a word it already picked", () => {
    const words = ["otter", "lantern", "maple", "harbor", "kettle", "anvil"];
    assert.equal(generatePassphrase({ words, random: scripted([5, 5, 0, 5, 0, 1, 2, 3]) }), "anvil-otter-lantern-maple-harbor");
  });

  test("refuses to pick more different words than the list has", () => {
    assert.throws(() => generatePassphrase({ words: ["otter", "otter", "maple"], count: 3 }), RangeError);
    assert.equal(generatePassphrase({ words: ["otter", "otter", "maple"], count: 2, random: scripted([0, 1, 2]) }), "otter-maple");
  });

  test("varies between calls", () => {
    const seen = new Set(Array.from({ length: 50 }, () => generatePassphrase()));
    assert.equal(seen.size, 50);
  });
});
