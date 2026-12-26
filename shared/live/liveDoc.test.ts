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
