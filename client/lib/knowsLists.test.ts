import assert from "node:assert/strict";
import { test } from "node:test";
import type { PageAudience } from "#shared/pages.ts";
import { PARTY, type KnowsEntriesAnswer, type KnowsEntry } from "#shared/whoKnows.ts";
import { ApiError } from "./api.ts";
import { KnowsLists, type KnowsList } from "./knowsLists.ts";

/** The lists of Who knows what as one page reads and holds them (docs/design/m4-audiences.md, section 5.5). */

const dms: PageAudience = { kind: "dms", readers: [] };
const theParty: PageAudience = { kind: "party", readers: [] };

function entry(id: string, reads: boolean): KnowsEntry {
  return { entry: id, item: "page", pageId: id, title: id, type: "lore", reads, trashed: false, audience: reads ? theParty : dms, change: null, cover: null };
}

const answer = (entries: KnowsEntry[], after: string | null = null): KnowsEntriesAnswer => ({ entries, after, counts: { reads: entries.filter((e) => e.reads).length, hidden: entries.filter((e) => !e.reads).length } });

/** The lists over a server whose every answer the test gives. */
function lists() {
  const asked: Array<{ of: string; answer: (a: KnowsEntriesAnswer | null) => Promise<void>; refuse: (e: unknown) => Promise<void> }> = [];
  const kept = new Set<string>();
  const touched = new Set<string>();
  const said: unknown[] = [];
  const made = new KnowsLists({
    read: (key, after) =>
      new Promise((resolve, reject) => {
        const settled = async (settle: () => void) => {
          settle();
          await new Promise((r) => setImmediate(r));
        };
        asked.push({ of: after === undefined ? key : `${key} after ${after}`, answer: (a) => settled(() => resolve(a)), refuse: (e) => settled(() => reject(e)) });
      }),
    kept: (key, id) => kept.has(`${key} ${id}`),
    touched: (key) => touched.has(key),
    noMore: (error) => void said.push(error),
  });
  const ready = (key: string) => {
    const list = made.snapshot().get(key);
    assert.equal(list?.status, "ready", key);
    return list as Extract<KnowsList, { status: "ready" }>;
  };
  return { made, asked, kept, touched, said, ready, ids: (key: string) => ready(key).entries.map((e) => e.entry), last: () => asked.at(-1)! };
}

/** The lists with the party's and two Players' read. */
async function read(party: KnowsEntry[], bree: KnowsEntry[], corin: KnowsEntry[]) {
  const l = lists();
  l.made.start();
  l.made.players(["bree", "corin"]);
  for (const list of [party, bree, corin]) await l.last().answer(answer(list));
  l.asked.length = 0;
  return l;
}

test("the lists are read one after another, the party's first, and one that is opened goes next", async () => {
  const l = lists();
  l.made.start();
  l.made.players(["bree", "corin", "dana"]);
  assert.deepEqual(l.asked.map((a) => a.of), [PARTY], "one at a time");
  l.made.turned("dana", true);
  for (const next of ["dana", "bree", "corin"]) {
    await l.last().answer(answer([]));
    assert.equal(l.last().of, next);
  }
  await l.last().answer(answer([]));
  assert.equal(l.asked.length, 4);
});

test("a list that couldn't be read says so and lets the next go on, and one read before keeps its rows", async () => {
  const l = lists();
  l.made.start();
  l.made.players(["bree"]);
  await l.last().answer(answer([entry("a", true)]));
  await l.last().refuse(new Error("away"));
  assert.equal(l.made.snapshot().get("bree")!.status, "failed");
  l.made.retry("bree");
  assert.equal(l.made.snapshot().get("bree")!.status, "loading");
  await l.last().answer(answer([entry("b", true)]));
  l.made.again();
  await l.last().refuse(new Error("away"));
  await l.last().answer(null);
  assert.deepEqual([l.ids(PARTY), l.ids("bree")], [["a"], ["b"]]);
});

test("a change brings a shut list's rows anew at once, and an open one's with their count, once no finger, focus or Undo is at one of them (MFL-SOL-02)", async () => {
  const l = await read([], [entry("x", false), entry("z", true)], [entry("x", false), entry("y", true)]);
  l.made.turned(PARTY, true);
  l.kept.add("bree x");
  l.made.changed("x", theParty, new Set([PARTY, "bree"]));
  assert.equal(l.made.entry("bree", "x")!.audience, theParty, "what the next change builds on");
  assert.equal(l.ready("corin").given.get("x"), theParty, "in every list that has it");
  // Corin's is shut.
  assert.deepEqual(l.asked.map((a) => a.of), ["corin"]);
  await l.last().answer(answer([entry("y", true)]));
  assert.deepEqual(l.ids("corin"), ["y"]);
  assert.equal(l.ready("corin").given.size, 0, "read since, so its rows say it themselves");
  // The party's is open, with a finger on it: it says neither the new row nor the new count.
  l.touched.add(PARTY);
  l.made.rested();
  assert.equal(l.asked.length, 1);
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).counts], [[], { reads: 0, hidden: 0 }]);
  // The finger went, and is there again before the answer is.
  l.touched.clear();
  l.made.rested();
  assert.equal(l.last().of, PARTY);
  l.touched.add(PARTY);
  await l.last().answer(answer([entry("x", true)]));
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).counts], [[], { reads: 0, hidden: 0 }]);
  l.touched.clear();
  l.made.rested();
  await l.last().answer(answer([entry("x", true)]));
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).counts], [["x"], { reads: 1, hidden: 0 }]);
  // Bree's own holds the Undo, so it waits for its line to shut, and the row stands there still, counted where it stands.
  l.made.rested();
  assert.equal(l.asked.length, 3);
  assert.deepEqual(l.ready("bree").counts, { reads: 1, hidden: 1 });
  l.made.turned("bree", false);
  assert.equal(l.last().of, "bree");
  await l.last().answer(answer([entry("w", true), entry("z", true)]));
  assert.deepEqual([l.ids("bree"), l.ready("bree").counts], [["w", "z", "x"], { reads: 2, hidden: 1 }]);
  l.made.turned("bree", true);
  l.made.rested();
  assert.equal(l.asked.length, 4, "nothing is behind any more");
});

test("an open list that a change left behind is read again after a read that failed or came before another change, as deep as it shows, and its rows and its count change together (MFL-SOL-02, MFL-SOL-08)", async () => {
  const l = lists();
  l.made.start();
  await l.last().answer(answer([entry("a", true), entry("b", true)], "b"));
  void l.made.more(PARTY);
  await l.last().answer(answer([entry("c", true), entry("d", true)], "d"));
  l.asked.length = 0;
  l.made.changed("x", theParty, new Set([PARTY]));
  l.made.rested();
  await l.last().refuse(new Error("away"));
  assert.deepEqual(l.ids(PARTY), ["a", "b", "c", "d"]);
  l.made.rested();
  const early = l.last();
  l.made.changed("b", dms, new Set([PARTY]));
  await early.answer(answer([entry("x", true), entry("a", true)], "a"));
  assert.equal(l.asked.length, 2, "nor does it go on from one that shows nothing");
  assert.deepEqual(l.ids(PARTY), ["a", "b", "c", "d"], "it doesn't hold the second change");
  l.made.rested();
  const counts = { reads: 5, hidden: 0 };
  await l.last().answer({ ...answer([entry("x", true), entry("a", true)], "a"), counts });
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).counts], [["a", "b", "c", "d"], { reads: 2, hidden: 0 }], "nothing of it shows before all of it is read");
  assert.equal(l.last().of, `${PARTY} after a`);
  await l.last().answer({ ...answer([entry("c", true), entry("e", true)], "e"), counts });
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).after, l.ready(PARTY).counts], [["x", "a", "c", "e"], "e", counts]);
  assert.equal(l.ready(PARTY).given.size, 0);
  l.made.rested();
  assert.equal(l.asked.length, 4, "as many rows as it showed, and no more");
});

test("a list that somebody else changes between two of its reads is read from its start again, and one read again without its last rows has none left over (MFL-SOL-08)", async () => {
  const l = lists();
  l.made.start();
  const [all, one] = [{ reads: 3, hidden: 0 }, { reads: 2, hidden: 0 }];
  await l.last().answer({ ...answer([entry("a", true), entry("b", true)], "b"), counts: all });
  void l.made.more(PARTY);
  await l.last().answer({ ...answer([entry("c", true)]), counts: all });
  assert.deepEqual(l.ids(PARTY), ["a", "b", "c"]);
  l.asked.length = 0;
  l.made.again();
  await l.last().answer({ ...answer([entry("a", true), entry("b", true)], "b"), counts: all });
  // Another DM hid a meanwhile, so the next rows and the count are not of the list that the first ones are.
  await l.last().answer({ ...answer([entry("c", true)]), counts: one });
  assert.deepEqual([l.last().of, l.ids(PARTY)], [PARTY, ["a", "b", "c"]]);
  await l.last().answer({ ...answer([entry("b", true), entry("c", true)], "c"), counts: one });
  // The row it goes on from is gone for good.
  await l.last().refuse(new ApiError(400, "invalid_body", null, { field: "after" }));
  assert.equal(l.last().of, PARTY);
  await l.last().answer(answer([entry("b", true)]));
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).counts, l.ready(PARTY).after], [["b"], { reads: 1, hidden: 0 }, null]);
  assert.equal(l.asked.length, 5);
  assert.deepEqual(l.said, []);
});

test("a list that ends with fewer rows than its counts say is read again, by itself and after Show more, and three times at most (MFL-SOL-15)", async () => {
  const l = lists();
  l.made.start();
  const counts = { reads: 3, hidden: 0 };
  const [first, rest] = [
    { ...answer([entry("a", true), entry("b", true)], "b"), counts },
    { ...answer([entry("c", true)]), counts },
  ];
  await l.last().answer(first);
  void l.made.more(PARTY);
  // Another DM's change put c before a since, so what follows b is nothing, and there are three still.
  await l.last().answer({ ...answer([]), counts });
  assert.equal(l.last().of, PARTY);
  await l.last().answer({ ...answer([entry("c", true), entry("a", true)], "a"), counts });
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).after], [["c", "a"], "a"], "as deep as it showed, with the rest to come");
  void l.made.more(PARTY);
  await l.last().answer({ ...answer([entry("b", true)]), counts });
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).after], [["c", "a", "b"], null]);
  // The same between two reads of the refresh. The next is right.
  l.asked.length = 0;
  l.made.again();
  await l.last().answer(first);
  await l.last().answer({ ...answer([]), counts });
  await l.last().answer(first);
  await l.last().answer(rest);
  assert.deepEqual([l.ids(PARTY), l.asked.length], [["a", "b", "c"], 4]);
  // One that never settles shows what it brought last, and nothing more is asked.
  l.asked.length = 0;
  l.made.again();
  for (let i = 0; i < 4; i++) {
    assert.equal(l.asked.length, 2 * i + 1);
    await l.last().answer(first);
    await l.last().answer({ ...answer([]), counts });
  }
  assert.deepEqual([l.ids(PARTY), l.asked.length], [["a", "b"], 8]);
  // Neither does one whose counts change each time, which in the end shows as deep as it did.
  l.made.again();
  for (let i = 0; i < 4; i++) {
    await l.last().answer({ ...answer([entry("a", true)], "a"), counts });
    await l.last().answer({ ...answer(i < 3 ? [entry("b", true)] : [], "b"), counts: { reads: 4 + i, hidden: 0 } });
  }
  await l.last().answer({ ...answer([entry("c", true)], "c"), counts: { reads: 7, hidden: 0 } });
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).after, l.ready(PARTY).counts.reads, l.asked.length], [["a", "c"], "c", 7, 17]);
});

test("a list that is still short after all its tries never stands as if it were whole: Show more reads it again from its start (MFL-SOL-15)", async () => {
  const l = lists();
  l.made.start();
  const [a, b, c] = [entry("a", true), entry("b", true), entry("c", true)];
  const tooFew = { ...answer([a, b]), counts: { reads: 3, hidden: 0 } };
  for (let i = 0; i < 4; i++) await l.last().answer(tooFew);
  assert.deepEqual([l.asked.length, l.ids(PARTY), l.ready(PARTY).after, l.ready(PARTY).short], [4, ["a", "b"], null, true]);
  void l.made.more(PARTY);
  void l.made.more(PARTY);
  assert.deepEqual([l.asked.length, l.last().of, l.ready(PARTY).asking], [5, PARTY, true], "once, however often it is pressed");
  await l.last().refuse(new Error("away"));
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).short, l.ready(PARTY).asking, l.said.length], [["a", "b"], true, false, 1], "one that brings nothing says so");
  void l.made.more(PARTY);
  await l.last().answer(answer([a, b, c]));
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).short, l.ready(PARTY).asking], [["a", "b", "c"], false, false]);
  void l.made.more(PARTY);
  assert.equal(l.asked.length, 6, "one that is whole has no more");
  // One that **Show more** ends short waits for its own new start.
  l.made.again();
  await l.last().answer({ ...answer([a, b], "b"), counts: { reads: 3, hidden: 0 } });
  await l.last().answer({ ...answer([]), counts: { reads: 3, hidden: 0 } });
  assert.equal(l.last().of, PARTY);
  await l.last().answer({ ...answer([a, b, c], "c"), counts: { reads: 4, hidden: 0 } });
  void l.made.more(PARTY);
  await l.last().answer({ ...answer([]), counts: { reads: 4, hidden: 0 } });
  assert.deepEqual([l.ready(PARTY).short, l.ready(PARTY).asking, l.last().of], [true, true, PARTY]);
});

test("a list read again keeps its rows and its count when a later part of it can't be read, and says nothing that nobody asked for", async () => {
  const l = lists();
  l.made.start();
  await l.last().answer(answer([entry("a", true)], "a"));
  void l.made.more(PARTY);
  await l.last().refuse(new Error("away"));
  assert.equal(l.said.length, 1, "Show more says that it brought nothing");
  void l.made.more(PARTY);
  await l.last().answer(answer([entry("b", true)], "b"));
  l.made.again();
  await l.last().answer(answer([entry("x", true)], "x"));
  await l.last().refuse(new Error("away"));
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).after, l.said.length], [["a", "b"], "b", 1]);
});

test("an answer asked for before a change is thrown away and asked for again, as it may not hold it", async () => {
  const l = await read([entry("a", true)], [entry("x", false)], []);
  l.made.again();
  const old = l.last();
  assert.equal(old.of, PARTY);
  l.made.changed("x", theParty, new Set([PARTY, "bree"]));
  await old.answer(answer([]));
  assert.deepEqual(l.ids(PARTY), ["a"]);
  // Bree's was still to be read for its rows, and so is the party's now.
  l.kept.add("bree x");
  const next = new Map([["bree", answer([entry("b", true)])], ["corin", answer([])], [PARTY, answer([entry("x", true)])]]);
  while (l.asked.length < 4) await l.last().answer(next.get(l.last().of)!);
  await l.last().answer(next.get(l.last().of)!);
  assert.deepEqual([l.ids(PARTY), l.ids("bree")], [["x"], ["b", "x"]]);
});

test("a list read again keeps what was shared from it where it stood, while that can be undone", async () => {
  const l = await read([], [entry("a", true), entry("x", false), entry("y", false), entry("z", false)], []);
  l.kept.add("bree y");
  l.made.changed("y", theParty, new Set(["bree"]));
  l.made.again();
  while (l.last().of !== "bree" || l.asked.length < 2) await l.last().answer(answer([]));
  await l.last().answer(answer([entry("y", true), entry("a", true), entry("x", false), entry("z", false)]));
  assert.deepEqual(l.ids("bree"), ["a", "x", "y", "z"]);
  assert.equal(l.made.entry("bree", "y")!.audience, theParty);
});

test("an entry that somebody else changed since it was shared here goes where the list read again has it, as they left it", async () => {
  for (const fresh of [{ audience: dms }, { audience: theParty, valueAt: "2.000001" }]) {
    const l = await read([], [entry("a", true), { ...entry("x", false), valueAt: "1.000001" }, entry("z", false)], []);
    l.kept.add("bree x");
    l.made.changed("x", theParty, new Set(["bree"]));
    l.made.again();
    while (l.last().of !== "bree" || l.asked.length < 2) await l.last().answer(answer([]));
    await l.last().answer(answer([{ ...entry("x", true), valueAt: "1.000001", ...fresh }, entry("a", true), entry("z", false)]));
    assert.deepEqual([l.ids("bree"), l.ready("bree").counts], [["x", "a", "z"], { reads: 2, hidden: 1 }]);
    assert.equal(l.made.entry("bree", "x")!.audience, fresh.audience);
  }
});

test("Show more goes on from the last entry, waits for its answer, and starts again where that entry has gone", async () => {
  const l = lists();
  l.made.start();
  await l.last().answer(answer([entry("a", true)], "a"));
  void l.made.more(PARTY);
  void l.made.more(PARTY);
  assert.deepEqual(l.asked.map((a) => a.of), [PARTY, `${PARTY} after a`], "asked for once");
  assert.equal(l.ready(PARTY).asking, true);
  await l.last().answer(answer([entry("a", true), entry("b", true)], "b"));
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).after, l.ready(PARTY).asking], [["a", "b"], "b", false]);
  void l.made.more(PARTY);
  await l.last().refuse(new ApiError(400, "invalid_body", null, { field: "after" }));
  assert.equal(l.last().of, PARTY, "from the start");
  await l.last().answer(answer([entry("c", true)]));
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).asking], [["c"], false]);
});

test("the next entries of a list whose rows were read again meanwhile join nothing", async () => {
  const l = lists();
  l.made.start();
  await l.last().answer(answer([entry("a", true)], "a"));
  void l.made.more(PARTY);
  const more = l.last();
  l.made.again();
  await l.last().answer(answer([entry("c", true)], "c"));
  await more.answer(answer([entry("b", true)]));
  assert.deepEqual([l.ids(PARTY), l.ready(PARTY).after], [["c"], "c"]);
});

test("a Player who left takes their list along, and nothing reaches a page that ended until it starts again", async () => {
  const l = await read([], [entry("x", true)], []);
  l.made.players(["corin"]);
  assert.deepEqual([...l.made.snapshot().keys()], [PARTY, "corin"]);
  assert.equal(l.made.entry("bree", "x"), null);
  l.made.again();
  const late = l.last();
  l.made.end();
  await late.answer(answer([entry("z", true)]));
  assert.deepEqual(l.ids(PARTY), []);
  l.made.start();
  await l.last().answer(answer([entry("z", true)]));
  assert.deepEqual(l.ids(PARTY), ["z"]);
});
