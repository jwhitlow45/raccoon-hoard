import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Working, WORKING_AFTER_MS } from "./working.ts";

/** A clock that moves only when told to, and what the voice did, in order. */
function heard() {
  let now = 0;
  const due = new Map<object, { at: number; run: () => void }>();
  const said: string[] = [];
  const places: string[] = [];
  const working = new Working<string>(
    {
      set: (run, ms) => {
        const handle = {};
        due.set(handle, { at: now + ms, run });
        return handle;
      },
      clear: (handle) => void due.delete(handle as object),
    },
    { near: (place) => void places.push(place), say: (words) => void said.push(words) },
  );
  const pass = (ms: number) => {
    now += ms;
    for (const [handle, { at, run }] of [...due]) {
      if (at > now) continue;
      due.delete(handle);
      run();
    }
  };
  return { working, pass, said, places };
}

describe("what a screen reader hears of a tap on its way", () => {
  test("a quick answer says nothing", () => {
    const { working, pass, said } = heard();
    const end = working.begin("Save", "Saving");
    pass(WORKING_AFTER_MS - 1);
    end();
    pass(10_000);
    assert.deepEqual(said, []);
  });

  test("a wait says its word once, and takes it away as it ends", () => {
    const { working, pass, said } = heard();
    const end = working.begin("Save", "Saving");
    pass(WORKING_AFTER_MS);
    pass(60_000);
    assert.deepEqual(said, ["Saving"]);
    end();
    assert.deepEqual(said, ["Saving", ""]);
    end();
    assert.deepEqual(said, ["Saving", ""], "it ends once");
  });

  test("the voice is in its place before it has words", () => {
    const { working, said, places } = heard();
    working.begin("the cover's sheet", "Saving");
    assert.deepEqual([places, said], [["the cover's sheet"], []]);
  });

  test("one that ends leaves the word of another that still goes on", () => {
    const { working, pass, said } = heard();
    const first = working.begin("Restore", "Restoring");
    pass(WORKING_AFTER_MS);
    const second = working.begin("Delete for good", "Deleting");
    pass(WORKING_AFTER_MS);
    first();
    assert.deepEqual(said, ["Restoring", "Deleting"]);
    second();
    assert.deepEqual(said, ["Restoring", "Deleting", ""]);
  });
});
