import * as Y from "yjs";
import { clocked } from "./conflicts.ts";
import type { Scratch } from "./scratch.ts";

/*
 * The room's take of an accepted edit (docs/design/m5-coediting.md,
 * Appendix L step 8, rulings 84, 90, 91 and 93). One function applies each
 * scratch's difference to the room's document and records that the
 * document took the edit, so no caller can apply without recording, or
 * record other bytes than the edit's own, and a `readMark()` read after
 * the take throws (EDIT-OPUS-33, EDIT-FABLE-36). Nothing else in the
 * server applies an edit's scratch to a room's document or records an
 * edit. It is the edit door's `take`: it gives back only bytes, what each
 * document emitted, and the relay sends those, so nothing is read from a
 * document between the take and the relay.
 */

/**
 * One document an accepted edit changes: `"body"` or a secret's ID, the
 * room's document, a new one for a secret the edit adds, the edit's
 * scratch of it, collected, and the edit's own update to it, the bytes
 * `readMark()` was given, or `Uint8Array.of(0, 0)` for a document only the
 * room wrote into.
 */
export type TakePart = { doc: string; room: Y.Doc; scratch: Scratch; update: Uint8Array };

/**
 * What one document emitted as it took its part, in order: the edit's
 * update and, when the cleanup of a text's marks deleted items, its own,
 * which the relay carries under one relay number (EDIT-FABLE-28).
 */
export type Emitted = { doc: string; updates: Uint8Array[] };

/** The edits each room document took, by the identity of their own update. */
const taken = new WeakMap<Y.Doc, WeakSet<Uint8Array>>();

/**
 * Takes each part into its room document, in order, and answers what each
 * emitted. The apply runs off every clock, an outer one too: a clock that
 * ran out inside Yjs's cleanup would leave the room's document half
 * applied, and silent from then on, with no relay and no store
 * (EDIT-FABLE-35). What bounds it stands before it: the most structs and
 * ranges the preflight takes of one document into one scratch, which hold
 * it near a second at worst, and the scratch's own clock (Appendix M).
 *
 * The edit is recorded by the identity of its update, before the apply,
 * so a reading of it after throws. The same bytes in another array, as a
 * changed client's second frame gives, are another edit, which
 * `readMark()` reads as adding nothing (EDIT-FABLE-29). An update that
 * holds nothing is never recorded: it reads the same before the take and
 * after, and one such array shared between edits, as `Uint8Array.of(0,
 * 0)` held in a constant would be, would make a later edit's reading
 * throw (EDIT-FABLE-36).
 */
export function takeEdit(parts: readonly TakePart[]): Emitted[] {
  return parts.map((part) => {
    const difference = Y.encodeStateAsUpdate(part.scratch.ydoc, Y.encodeStateVector(part.room));
    if (!holdsNothing(part.update)) record(part.room, part.update);
    const updates: Uint8Array[] = [];
    const emitted = (update: Uint8Array): void => {
      updates.push(update);
    };
    part.room.on("update", emitted);
    try {
      clocked(null, () => Y.applyUpdate(part.room, difference));
    } finally {
      part.room.off("update", emitted);
    }
    return { doc: part.doc, updates };
  });
}

/** Whether the room's document took an edit by this very update, which `readMark()` asks. */
export function tookEdit(room: Y.Doc, update: Uint8Array): boolean {
  return taken.get(room)?.has(update) === true;
}

function record(room: Y.Doc, update: Uint8Array): void {
  let updates = taken.get(room);
  if (updates === undefined) taken.set(room, (updates = new WeakSet()));
  updates.add(update);
}

/** Whether an update holds no struct and no deletion, which Yjs writes as the two bytes 0 and 0. */
function holdsNothing(update: Uint8Array): boolean {
  return update.length === 2 && update[0] === 0 && update[1] === 0;
}
