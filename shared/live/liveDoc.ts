import * as Y from "yjs";

/*
 * Yjs's cleanup of a text's marks after a remote change (yjs 13.6.33,
 * `cleanupYTextAfterTransaction` in src/types/YText.js), with one change:
 * each run of deleted items is walked once (D-261225-38). Yjs walks the
 * whole run again from each of its items, so one edit that deletes k items
 * beside a run of R deleted ones costs k times R: a paragraph of 46,000
 * letters typed backwards, deleted by one item, cost the room 13 to 25
 * seconds (EDIT-OPUS-19), and 1,000 letters deleted beside 40,000 others
 * 504 ms in the image. A living document keeps `_hasFormatting` on a text
 * that once held a mark, where a copy made from its state does not, so no
 * scratch or trial elsewhere sees that cost: it has to be gone wherever a
 * document applies a remote change, in the scratch, the room and the tab.
 *
 * It reads fields Yjs does not publish (`_needFormattingCleanup`,
 * `_hasFormatting`, a transaction's `beforeState` and `afterState`), so
 * package.json pins yjs to 13.6.33, and a property test holds this
 * cleanup to Yjs's own over generated sessions, which an update of Yjs
 * that changes its cleanup fails.
 */

/** A transaction's fields the cleanup reads, which Yjs keeps out of its types. */
type Cleanup = { _needFormattingCleanup: boolean; beforeState: Map<number, number>; afterState: Map<number, number> };

/** A type that once held a mark, as Yjs marks a text when a format item joins it. */
type Formatted = Y.AbstractType<unknown> & { _hasFormatting?: boolean };

/**
 * A new document whose marks are cleaned after a remote change with each
 * run of deleted items walked once. A scratch and a room's documents are
 * made with it, and the tab's take it with the editor's binding
 * (docs/design/m5-coediting.md, section 13, item 5, LIVE-ASTRA-14).
 */
export function liveDoc(opts: { gc?: boolean } = {}): Y.Doc {
  const ydoc = new Y.Doc(opts);
  ydoc.on("afterTransaction", (transaction: Y.Transaction) => cleanMarks(ydoc, transaction));
  return ydoc;
}

function cleanMarks(ydoc: Y.Doc, transaction: Y.Transaction): void {
  const tr = transaction as unknown as Cleanup;
  if (!tr._needFormattingCleanup) return;
  // Yjs runs its own cleanup after the last afterTransaction listener, and only while this is set.
  tr._needFormattingCleanup = false;
  // A text that gained a mark is cleaned whole, as Yjs does, since only a walk from its start knows the marks in force.
  const whole = new Set<Formatted>();
  for (const [client, after] of tr.afterState) {
    const before = tr.beforeState.get(client) ?? 0;
    if (after === before) continue;
    const structs = ydoc.store.clients.get(client)!;
    for (let i = Y.findIndexSS(structs, before); i < structs.length; i++) {
      const s = structs[i];
      if (s instanceof Y.Item && !s.deleted && s.content instanceof Y.ContentFormat) whole.add(s.parent as Formatted);
    }
  }
  const walked = new Set<Y.Item>();
  ydoc.transact((t) => {
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (s) => {
      if (!(s instanceof Y.Item)) return;
      const parent = s.parent as Formatted;
      if (parent._hasFormatting !== true || whole.has(parent)) return;
      if (s.content instanceof Y.ContentFormat) {
        whole.add(parent);
        return;
      }
      // Every item of one run of deleted or uncountable items walks that same run, so the first walk is all of them.
      if (walked.has(s)) return;
      let item: Y.Item = s;
      while (item.right !== null && (item.right.deleted || !item.right.countable)) item = item.right;
      const keys = new Set<string>();
      for (let at: Y.Item | null = item; at !== null && (at.deleted || !at.countable); at = at.left) {
        walked.add(at);
        if (at.deleted || !(at.content instanceof Y.ContentFormat)) continue;
        if (keys.has(at.content.key)) at.delete(t);
        else keys.add(at.content.key);
      }
    });
    for (const text of whole) Y.cleanupYTextFormatting(text as unknown as Y.Text);
  });
}
