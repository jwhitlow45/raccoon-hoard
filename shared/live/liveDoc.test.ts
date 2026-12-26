import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { liveDoc } from "./liveDoc.ts";

/** The CPU time of `run` in milliseconds, this thread's alone. */
function cpu(run: () => void): number {
  const before = process.threadCpuUsage();
  run();
  const used = process.threadCpuUsage(before);
  return (used.user + used.system) / 1000;
}

/**
 * A room's paragraph of `n` letters, each typed before the one before it by
 * another client so no two merge, in a text that once held a mark taken off
 * again, and the edit that deletes the paragraph by its one item
 * (EDIT-OPUS-19). Yjs deletes the paragraph's children itself, and its own
 * cleanup then walks the whole run of letters again from each of them.
 */
function backwards(room: Y.Doc, n: number): Uint8Array {
  const tab = new Y.Doc();
  tab.clientID = 9;
  room.clientID = 7;
  const fragment = room.getXmlFragment("f");
  const p = new Y.XmlElement("p");
  p.insert(0, [new Y.XmlText("ab")]);
  const other = new Y.XmlElement("p");
  other.insert(0, [new Y.XmlText("cd")]);
  fragment.insert(0, [p, other]);
  const marked = new Y.Doc();
  marked.clientID = 8;
  Y.applyUpdate(marked, Y.encodeStateAsUpdate(room));
  for (const value of [{}, null]) {
    for (const i of [0, 1]) ((marked.getXmlFragment("f").get(i) as Y.XmlElement).get(0) as Y.XmlText).format(0, 1, { bold: value });
    Y.applyUpdate(room, Y.encodeStateAsUpdate(marked, Y.encodeStateVector(room)));
  }
  Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
  const text = (tab.getXmlFragment("f").get(0) as Y.XmlElement).get(0) as Y.XmlText;
  for (let i = 0; i < n; i++) {
    text.insert(2, "x");
    Y.applyUpdate(room, Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room)));
  }
  const cut = new Y.Doc();
  cut.clientID = 11;
  Y.applyUpdate(cut, Y.encodeStateAsUpdate(room));
  cut.transact(() => {
    ((cut.getXmlFragment("f").get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "y");
    cut.getXmlFragment("f").delete(0, 1);
  });
  return Y.encodeStateAsUpdate(cut, Y.encodeStateVector(room));
}

test("walks a run of deleted letters once, where Yjs's own cleanup walks it again from each letter, and leaves the same document (EDIT-OPUS-19)", () => {
  const plain = new Y.Doc();
  const live = liveDoc();
  const toPlain = backwards(plain, 8_000);
  const toLive = backwards(live, 8_000);
  const yjs = cpu(() => Y.applyUpdate(plain, toPlain));
  const ours = cpu(() => Y.applyUpdate(live, toLive));
  // 260 ms and 2.5 ms on a loaded Mac when this was written. The square grows with the run, so the gap holds.
  assert.ok(ours * 10 < yjs, `ours ${ours.toFixed(1)} ms, Yjs's ${yjs.toFixed(1)} ms`);
  assert.ok(Y.equalSnapshots(Y.snapshot(plain), Y.snapshot(live)));
});

/** Counts the splices of arrays of 1,000 entries or more while `run` runs, as Yjs's joins splice a client's struct array. */
function bigSplices(run: () => void): number {
  const splice = Array.prototype.splice;
  let count = 0;
  Array.prototype.splice = function (this: unknown[], ...args: unknown[]) {
    if (this.length >= 1_000) count++;
    return (splice as (...a: unknown[]) => unknown[]).apply(this, args);
  } as typeof Array.prototype.splice;
  try {
    run();
  } finally {
    Array.prototype.splice = splice;
  }
  return count;
}

/**
 * A paragraph of `n` letters, each typed before the one before it, so no
 * two join, then all deleted, as a tab sends it to a room that collects,
 * and the 6-byte edit that deletes the paragraph (EDIT-FABLE-31).
 */
function gone(n: number): { history: Uint8Array[]; edit: Uint8Array } {
  const tab = new Y.Doc();
  tab.clientID = 77;
  const history: Uint8Array[] = [];
  tab.on("update", (update: Uint8Array) => history.push(update));
  const fragment = tab.getXmlFragment("f");
  const paragraph = new Y.XmlElement("p");
  fragment.insert(0, [new Y.XmlElement("p"), paragraph]);
  const text = new Y.XmlText();
  paragraph.insert(0, [text]);
  tab.transact(() => {
    for (let i = 0; i < n; i++) text.insert(0, "a");
  });
  text.delete(0, text.length);
  const cut = new Y.Doc();
  cut.clientID = 99;
  for (const update of history) Y.applyUpdate(cut, update);
  let edit: Uint8Array = new Uint8Array();
  cut.on("update", (update: Uint8Array) => (edit = update));
  cut.getXmlFragment("f").delete(1, 1);
  return { history, edit };
}

test("joins the deleted letters of a deleted paragraph in one splice a run, where Yjs joins one a splice, and leaves Yjs's own state byte for byte (EDIT-FABLE-31)", () => {
  const { history, edit } = gone(20_000);
  const live = liveDoc({ gc: true });
  const plain = new Y.Doc({ gc: true });
  live.clientID = plain.clientID = 6;
  for (const update of history) {
    Y.applyUpdate(live, update);
    Y.applyUpdate(plain, update);
  }
  const yjs = bigSplices(() => Y.applyUpdate(plain, edit));
  const ours = bigSplices(() => Y.applyUpdate(live, edit));
  assert.ok(edit.length <= 8, `an edit of ${edit.length} bytes`);
  assert.ok(yjs > 10_000, `Yjs's own ${yjs} splices`);
  assert.ok(ours <= 4, `ours ${ours} splices`);
  assert.deepEqual(Y.encodeStateAsUpdate(live), Y.encodeStateAsUpdate(plain));
});
