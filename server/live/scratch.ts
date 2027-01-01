import * as Y from "yjs";
import type { DeleteSet } from "#shared/live/secretAction.ts";
import { liveDoc } from "#shared/live/liveDoc.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { APPLY_CPU_MS, type ApplyClock, ApplyPastClock, boundedApply, CONFLICT_STEPS, clocked, ConflictsPastBound } from "./conflicts.ts";

/*
 * An edit's scratch (docs/design/m5-coediting.md, section 5.5 step 2 and
 * Appendix L step 3): a new document given the room's state and then the
 * edit's update, which the walk, the corrections, the guard and the bounds
 * read and change before anything reaches the room. A new secret's
 * scratch is its first state alone.
 *
 * The scratch keeps what it deletes until `collect()`: the secret-action
 * test takes every struct in the blocks an action took, and collected
 * blocks keep none of their children's links (`shared/live/secretAction.ts`).
 * A room's documents collect at every transaction, so the difference the
 * room takes from a collected scratch holds no deleted text.
 */

/**
 * The origin of what the room writes into a document itself, its
 * corrections and the empty body's paragraph (section 5.7). Origins never
 * leave the process: they only tell the room's own observers its writes
 * from an edit's.
 */
export const ROOM_ORIGIN: unique symbol = Symbol("room");

/** A scratch: its document and the body fragment it holds. */
export type Scratch = { ydoc: Y.Doc; fragment: Y.XmlFragment };

/**
 * A scratch, or why the edit stops: `invalid` for an update that does not
 * apply, as for a string that is not UTF-8 or a format that is not JSON,
 * which the preflight never decodes, or a chain of types deep enough to
 * overflow Yjs's recursion, or that walks past the bound on Yjs's conflict
 * loop or the apply's clock, `stale` for structs or deletions left
 * waiting on others, the waiting kind, after which the tab sends its
 * changes again as a copy's edit, and `rebuild` for a room's state that
 * walks past that bound or the clock itself before the edit's update is
 * read: the edit is not at fault, and the room builds the document again
 * from its JSON, as a load does (D-261225-34, D-261225-38).
 */
export type ScratchMade = { ok: true; scratch: Scratch } | { ok: false; why: "invalid" | "stale" | "rebuild" };

/**
 * Makes a scratch as `clientId`, the room's own client, so a correction
 * written into it reads as the room's. `state` is the room's state of the
 * document, or null for a secret the edit adds. An update holding a struct
 * of the room's client that the room lacks answers `invalid`: only the
 * room writes as it, and a tab's struct there would pass for a correction.
 *
 * `built` says the room's document was built from its JSON and has taken
 * no edit since: its state applies without the clock, or a server too slow
 * for the clock on that state would answer every edit `rebuild` and build
 * the same document again each time. `ms` is the clock, for tests. The
 * update applies on `clock` when one is given, a clock the rest of its
 * edit's work shares, and on one of `ms` of its own otherwise. The state
 * always applies on its own, which `clock` never counts (LIVE-ASTRA-17).
 */
export function makeScratch(state: Uint8Array | null, update: Uint8Array, clientId: number, opts: { built?: boolean; ms?: number; clock?: ApplyClock } = {}): ScratchMade {
  const ms = opts.ms ?? APPLY_CPU_MS;
  const ydoc = liveDoc({ gc: false });
  // Defined first, so an update naming the fragment by its root name finds this type.
  const fragment = ydoc.getXmlFragment(BODY_FRAGMENT);
  if (state !== null) {
    try {
      // A state applied whole takes an order of its own, so it can walk further than the edits that built it did.
      boundedApply(ydoc, state, CONFLICT_STEPS, opts.built === true ? null : ms);
    } catch (err) {
      ydoc.destroy();
      if (err instanceof ConflictsPastBound || err instanceof ApplyPastClock) return { ok: false, why: "rebuild" };
      throw err;
    }
  }
  const roomHeld = Y.getState(ydoc.store, clientId);
  // What each transaction deletes from here on, the update's apply, the cleanups after it, the conversion and the
  // corrections, which is all the scratch holds deleted and the room's state did not.
  const since: DeleteSet[] = [];
  SINCE.set(ydoc, since);
  ydoc.on("afterTransaction", (tr: Y.Transaction) => {
    if (tr.deleteSet.clients.size > 0) since.push(tr.deleteSet);
  });
  try {
    boundedApply(ydoc, update, CONFLICT_STEPS, opts.clock ?? ms);
  } catch {
    ydoc.destroy();
    return { ok: false, why: "invalid" };
  }
  if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) {
    ydoc.destroy();
    return { ok: false, why: "stale" };
  }
  if (Y.getState(ydoc.store, clientId) !== roomHeld) {
    ydoc.destroy();
    return { ok: false, why: "invalid" };
  }
  // Set last: Yjs gives a document a new client when an update it applies writes as the document's own, as the
  // room's state does once the room has corrected anything (LIVE-ASTRA-05).
  ydoc.clientID = clientId;
  return { ok: true, scratch: { ydoc, fragment } };
}

/** Each scratch's delete sets of the transactions after its room's state applied, in order. */
const SINCE = new WeakMap<Y.Doc, DeleteSet[]>();

/**
 * What a scratch deleted after its room's state applied, all of its delete set the room's document does not hold:
 * read from the transactions that deleted it, so its cost follows the edit and never the page's history.
 */
export function deletedSince(scratch: Scratch): DeleteSet {
  return Y.mergeDeleteSets(SINCE.get(scratch.ydoc) ?? []);
}

/**
 * The structs a document's store holds, the number the preflight's bound holds a scratch to and a history's
 * compaction bound counts: as many as `structCount()` reads from its encoded state, since the encoding writes each
 * struct the store holds once, with no encode. A room's document never holds pending structs, which the encoding would
 * add.
 */
export function heldStructs(ydoc: Y.Doc): number {
  let n = 0;
  for (const structs of ydoc.store.clients.values()) n += structs.length;
  return n;
}

/** Whether a scratch holds no struct and no deletion the room's document does not: an edit that changes nothing in it. */
export function sameAsRoom(room: Y.Doc, scratch: Scratch): boolean {
  return Y.equalSnapshots(Y.snapshot(room), Y.snapshot(scratch.ydoc));
}

/**
 * Collects what a scratch deleted, as a room's document does at the end
 * of each transaction, so a deleted block keeps only its IDs and the
 * difference from it carries no deleted content. It runs on `clock`, the
 * edit's when given, and throws `ApplyPastClock` past it, the scratch then
 * fit only to be thrown away and the edit answered `invalid`: joining the
 * deleted structs costs a splice of the struct array each, 0.2 to 3
 * seconds on edits whose apply cost milliseconds (EDIT-FABLE-27,
 * EDIT-OPUS-25), and the room's own apply of what the scratch took repeats
 * that cost where nothing can break it off.
 */
export function collect(scratch: Scratch, clock: ApplyClock | number | null = APPLY_CPU_MS): void {
  const { store } = scratch.ydoc;
  clocked(clock, () => Y.tryGc(Y.createDeleteSetFromStructStore(store), store, () => true));
}
