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
