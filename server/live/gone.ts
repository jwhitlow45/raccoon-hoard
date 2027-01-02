import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { DeleteSet, IdRange } from "#shared/live/secretAction.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { lookAtClock } from "./conflicts.ts";
import { asDeleteSet, mergeRanges, RangeIndex, rangesOf, structsIn, subtract } from "./ranges.ts";

/*
 * What an edit's apply deleted in its scratch that its sender did not, read
 * from what the scratch deleted after its room's state applied
 * (`deletedSince()`), never from the whole of either document, so a letter
 * typed on a full page with a long history reads a few structs
 * (docs/design/m5-coediting.md, section 7, Pacing).
 */

/**
 * The words of `room` alive there that `since`, what the scratch deleted after the room's state, names, less `did`,
 * the edit's own deletions: each letter of a text and each mention as one element, never a format, an attribute or
 * a letter the edit itself wrote (D-261225-49). Null when there are none. It runs on the edit's clock, which it looks
 * at for each range and struct it reads.
 */
export function wordsGone(room: Y.Doc, since: DeleteSet, did: DeleteSet): DeleteSet | null {
  const found: IdRange[] = [];
  for (const r of rangesOf(since)) {
    const end = Math.min(r.clock + r.len, Y.getState(room.store, r.client));
    if (r.clock >= end) continue;
    structsIn(room.store, { client: r.client, clock: r.clock, len: end - r.clock }, (s) => {
      if (!(s instanceof Y.Item) || s.deleted) return;
      const word = s.content instanceof Y.ContentString || (s.content instanceof Y.ContentType && s.content.type instanceof Y.XmlElement && s.content.type.nodeName === "pageMention");
      const from = Math.max(r.clock, s.id.clock);
      if (word) found.push({ client: r.client, clock: from, len: Math.min(end, s.id.clock + s.length) - from });
    });
  }
  const words = subtract(mergeRanges(found), new RangeIndex(rangesOf(did)));
  return words.length === 0 ? null : asDeleteSet(words);
}

/**
 * Whether the scratch holds deleted anything the room's document and the edit's update do not: the cleanup of a text's
 * marks deleted items the edit did not, so the room wrote into the scratch (EDIT-FABLE-28). That is what the scratch
 * deleted after the room's state (`since`), and each struct the edit brought that landed deleted with no deletion of
 * its own, as a letter typed into a block the room deleted becomes, whose parent is gone. It reads those and the
 * edit's new structs, never the page's history, and looks at the edit's clock for each range and struct it reads.
 */
export function cleanedUp(room: Y.Doc, scratch: Y.Doc, since: DeleteSet, update: DeleteSet): boolean {
  const gone: IdRange[] = rangesOf(since);
  for (const client of scratch.store.clients.keys()) {
    const held = Y.getState(room.store, client);
    const now = Y.getState(scratch.store, client);
    if (held >= now) continue;
    structsIn(scratch.store, { client, clock: held, len: now - held }, (s) => {
      if (s instanceof Y.Item && !s.deleted) return;
      const from = Math.max(held, s.id.clock);
      gone.push({ client, clock: from, len: s.id.clock + s.length - from });
    });
  }
  return subtract(mergeRanges(gone), new RangeIndex(rangesOf(update))).length > 0;
}

/**
 * The lines `words` stand in, in page order, as the editor's JSON from `room`, whose JSON is `json`: each the innermost
 * line around a word, a paragraph, a heading, a code block or the paragraph in a cell or a list item, and never the
 * list, quote or table around it, whose other lines can stand on the page still (BROWSER-FABLE-4). Each text or
 * element the words stand in is found once, however many letters stand in it, so a copy's edit that took a long page
 * costs its blocks, not its letters times its blocks. It looks at the clock for each struct and each line.
 *
 * The walk holds a room's types to the places its JSON gives them (server/live/walk.ts). A path that leads to no line
 * of the JSON all the same answers none for its words and never throws, since the person whose edit asks did nothing
 * wrong.
 */
export function linesOf(room: Y.Doc, json: BodyJson, words: DeleteSet): unknown[] {
  const root = room.getXmlFragment(BODY_FRAGMENT);
  const parents = new Set<Y.XmlFragment>();
  for (const [client, ranges] of words.clients) {
    const structs = room.store.clients.get(client);
    if (structs === undefined) continue;
    for (const { clock, len } of ranges) {
      for (let i = Y.findIndexSS(structs, clock); i < structs.length && structs[i]!.id.clock < clock + len; i++) {
        lookAtClock();
        const s = structs[i]!;
        if (s instanceof Y.Item) parents.add(s.parent as Y.XmlFragment);
      }
    }
  }
  const page: ProseMirrorNode = editorSchema.nodeFromJSON(json);
  const pathOf = (type: Y.XmlFragment): number[] => {
    if (type === root) return [];
    const parent = type._item!.parent as Y.XmlFragment;
    return [...pathOf(parent), parent.toArray().indexOf(type as Y.XmlElement)];
  };
  const lines = new Map<number, ProseMirrorNode>();
  for (const parent of parents) {
    lookAtClock();
    let [node, pos] = [page, 0];
    for (const at of pathOf(parent)) {
      const child = node.isTextblock ? null : node.maybeChild(at);
      if (child === null) break;
      for (let before = 0; before < at; before++) pos += node.child(before).nodeSize;
      [node, pos] = [child, pos + 1];
    }
    if (node.isTextblock) lines.set(pos, node);
  }
  return [...lines].sort(([a], [b]) => a - b).map(([, line]) => line.toJSON() as unknown);
}
