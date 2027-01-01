import * as Y from "yjs";
import type { DeleteSet } from "#shared/live/secretAction.ts";
import { lookAtClock } from "./conflicts.ts";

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
 * at for each struct and letter it reads.
 */
export function wordsGone(room: Y.Doc, since: DeleteSet, did: DeleteSet): DeleteSet | null {
  const clients = new Map<number, Array<{ clock: number; len: number }>>();
  for (const [client, deleted] of since.clients) {
    const structs = room.store.clients.get(client);
    if (structs === undefined) continue;
    const state = Y.getState(room.store, client);
    for (const { clock: from, len } of deleted) {
      const end = Math.min(from + len, state);
      if (from >= end) continue;
      for (let i = Y.findIndexSS(structs, from); i < structs.length && structs[i]!.id.clock < end; i++) {
        lookAtClock();
        const s = structs[i]!;
        if (!(s instanceof Y.Item) || s.deleted) continue;
        const word = s.content instanceof Y.ContentString || (s.content instanceof Y.ContentType && s.content.type instanceof Y.XmlElement && s.content.type.nodeName === "pageMention");
        if (!word) continue;
        for (let clock = Math.max(from, s.id.clock); clock < Math.min(end, s.id.clock + s.length); clock++) {
          lookAtClock();
          if (Y.isDeleted(did, Y.createID(client, clock))) continue;
          const ranges = clients.get(client) ?? [];
          clients.set(client, ranges);
          const last = ranges.at(-1);
          if (last !== undefined && last.clock + last.len === clock) last.len++;
          else ranges.push({ clock, len: 1 });
        }
      }
    }
  }
  return clients.size === 0 ? null : Object.assign(Y.createDeleteSet(), { clients: clients as DeleteSet["clients"] });
}

/**
 * Whether the scratch holds deleted anything the room's document and the edit's update do not: the cleanup of a text's
 * marks deleted items the edit did not, so the room wrote into the scratch (EDIT-FABLE-28). That is what the scratch
 * deleted after the room's state (`since`), and each struct the edit brought that landed deleted with no deletion of
 * its own, as a letter typed into a block the room deleted becomes, whose parent is gone. It reads those and the
 * edit's new structs, never the page's history, and looks at the edit's clock for each ID and struct it reads.
 */
export function cleanedUp(room: Y.Doc, scratch: Y.Doc, since: DeleteSet, update: DeleteSet): boolean {
  for (const [client, ranges] of since.clients) {
    for (const { clock, len } of ranges) {
      for (let c = clock; c < clock + len; c++) {
        lookAtClock();
        if (!Y.isDeleted(update, Y.createID(client, c))) return true;
      }
    }
  }
  for (const [client, structs] of scratch.store.clients) {
    const held = Y.getState(room.store, client);
    if (held >= Y.getState(scratch.store, client)) continue;
    for (let i = Y.findIndexSS(structs, held); i < structs.length; i++) {
      lookAtClock();
      const s = structs[i]!;
      if (s instanceof Y.Item && !s.deleted) continue;
      for (let c = Math.max(held, s.id.clock); c < s.id.clock + s.length; c++) {
        lookAtClock();
        if (!Y.isDeleted(update, Y.createID(client, c))) return true;
      }
    }
  }
  return false;
}
