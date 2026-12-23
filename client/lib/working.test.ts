import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Working, WORKING_AFTER_MS } from "./working.ts";

/** A clock that moves only when told to, and what the voice did, in order. */
function heard() {
  let now = 0;
  const due = new Map<object, { at: number; run: () => void }>();
  const said: string[] = [];
  const at: Record<string, { name: string }> = {};
  const homes: string[] = [];
  const working = new Working<string, { name: string }>(
    {
      set: (run, ms) => {
        const handle = {};
        due.set(handle, { at: now + ms, run });
        return handle;
      },
      clear: (handle) => void due.delete(handle as object),
    },
    {
      // "Save in the sheet" is a tap in the sheet, and "Save" alone one on the page.
      home: (place) => {
        const name = place.split(" in ")[1] ?? "the page";
        homes.push(name);
        return (at[name] ??= { name });
      },
      say: (home, words) => void said.push(home === at["the page"] ? words : `${home.name}: ${words}`),
    },
  );
  const pass = (ms: number) => {
    now += ms;
    for (const [handle, { at, run }] of [...due]) {
      if (at > now) continue;
      due.delete(handle);
      run();
    }
  };
  return { working, pass, said, homes };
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
    const { working, said, homes } = heard();
    working.begin("Save in the sheet", "Saving");
    assert.deepEqual([homes, said], [["the sheet"], []]);
  });

  test("each wait is said, and ends, in the dialog or the page it began in", () => {
    const { working, pass, said } = heard();
    const page = working.begin("Restore", "Restoring");
    // A dialog opens before the page's wait has a word.
    pass(WORKING_AFTER_MS - 1);
    const sheet = working.begin("Save in the sheet", "Saving");
    pass(WORKING_AFTER_MS);
    assert.deepEqual(said, ["Restoring", "the sheet: Saving"]);
    page();
    assert.deepEqual(said.slice(2), [""], "the page's word goes, though the sheet spoke since");
    sheet();
    assert.deepEqual(said.slice(3), ["the sheet: "]);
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
