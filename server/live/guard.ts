import * as Y from "yjs";
import type { DeleteSet, IdRange, SecretAction } from "#shared/live/secretAction.ts";
import { BODY_FRAGMENT } from "../pages/secrets.ts";
import { type ApplyClock, clocked, lookAtClock } from "./conflicts.ts";
import { tookEdit } from "./take.ts";

/*
 * The merge-loss guard (docs/design/m5-coediting.md, section 5.5 and
 * Appendix L step 6, D-261225-33, D-261222-159, D-261222-163,
 * D-261222-166, D-261222-179). Yjs merges a secret action and an edit its
 * sender had not seen as two edits of text, so words another tab moved,
 * split or typed into a block made secret could stand in the body,
 * readable by every Player.
 *
 * A live edit is judged by documents alone. When a relay above its `seen`
 * changed a document the edit's secret action takes from, or was a secret
 * action taking from a document the edit names, or has lost its record,
 * the edit answers the waiting kind of `stale` and its tab sends the same
 * changes again as a copy's edit. Words move by deleting them where they
 * stood and writing them again elsewhere, whatever command moves them, so
 * no test by blocks can follow them (EDIT-OPUS-2). `checkCopy()` asks the
 * precise question, by items, against what the copy's `base` and `own`
 * say it had seen. Two moves of the same words that had not seen each
 * other leave them twice, which no deletion shows once both stand, so each
 * document keeps a mark (`DocMark`) an action must have seen.
 *
 * A room keeps a record of each relay: its number for each subscription,
 * its sending tab, the documents it changed and those it took from.
 * Records are packed in one array of 32-bit words a room, never objects,
 * and charged 64 bytes a record and 8 a subscription number or document it
 * names. They live 2 minutes and at most 128 KiB a room, the oldest going
 * first, and a room's load starts with none.
 */

/** What one record costs, beside what it names (D-261222-179). */
export const RECORD_BYTES = 64;
/** What a subscription number or a document a record names costs. */
export const NAME_BYTES = 8;
/** How long a record lives (D-261222-163). */
export const RECORD_MS = 2 * 60_000;
/** The most a room's records are charged, the oldest going first past it. */
export const RECORDS_MAX_BYTES = 128 * 1024;

/** A relay's record before the room packs it. */
export type RelayRecord = {
  /**
   * The sending tab's key, as the room numbers its tabs, or 0 for the
   * room's own relay and for one whose scratch the room wrote into, by a
   * correction, by the conversion's own write, or by the cleanup of a
   * text's marks deleting items the edit did not (EDIT-FABLE-28). Its
   * sender has not seen what the room wrote until the relay comes back, as
   * a correction that drops a mention writes the words after it anew, so
   * that relay is news to its sender too (EDIT-FABLE-18). A write that sets
   * a label to what it was writes nothing and keeps the sender's key.
   */
  from: number;
  /** Each writer subscription's key and the number this relay took for it. */
  numbers: ReadonlyArray<readonly [sub: number, n: number]>;
  /** The documents the relayed edit changed. */
  changed: readonly string[];
  /** The documents its secret action took blocks from, and the secrets it deleted, or none. */
  took: readonly string[];
};

/** What the guard reads of a live edit. */
export type LiveFacts = {
  /** The subscription's key, its `seen`, the number of the last relay it took, and the sending tab's key. */
  sub: number;
  seen: number;
  last: number;
  from: number;
  /** The documents the edit names: those it changes, and those whose changes the room already holds. */
  docs: readonly string[];
  /** The documents its secret action takes from, and the secrets it deletes, or none. */
  took: readonly string[];
};

/** The guard's answer: go on, the guard's `stale`, or `waiting`, the kind of `stale` after which the tab sends its changes again as a copy's edit. */
export type GuardAnswer = "pass" | "stale" | "waiting";

// A record's header, in words: its length, its charge, its time's high and low halves, its tab, and how many
// numbers, changed documents and documents taken from follow.
const HEAD = 8;
const [LEN, CHARGE, TIME_HI, TIME_LO, FROM, NUMBERS, CHANGED, TOOK] = [0, 1, 2, 3, 4, 5, 6, 7] as const;
const TWO_32 = 2 ** 32;
const WORD_MAX = TWO_32 - 1;
const MIN_WORDS = 256;

/** One room's records, packed. */
export class GuardRecords {
  // Small at first, since most rooms are quiet and each holds its array whatever it records.
  #words = new Uint32Array(MIN_WORDS);
  #start = 0;
  #end = 0;
  #bytes = 0;
  readonly #now: () => number;
  /**
   * Each document's index in the records, the reverse, and how often the
   * kept records name it. A name goes with the last record naming it and
   * its index is used again, so a long-lived room whose secrets come and
   * go keeps no name past its records (LIVE-ASTRA-07).
   */
  readonly #docs = new Map<string, number>();
  readonly #docNames: (string | undefined)[] = [];
  readonly #docRefs: number[] = [];
  readonly #freeDocs: number[] = [];
  /** Each subscription's highest number whose record is gone, or that came before the room met it. */
  readonly #lost = new Map<number, number>();

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** What the records are charged, which the room's estimate counts. */
  get bytes(): number {
    this.#age();
    return this.#bytes;
  }

  /** How many documents the kept records name. */
  get names(): number {
    this.#age();
    return this.#docs.size;
  }

  /** The index slots names have taken, free ones included, for the tests: never more than the most names held at once. */
  get slots(): number {
    return this.#docNames.length;
  }

  /**
   * The room starts keeping records for a subscription whose last number is
   * `last`, 0 for a new one: those it took before have none, as after a
   * load. A subscription the room never met has no record of any relay.
   */
  meet(sub: number, last: number): void {
    this.#lost.set(sub, Math.max(this.#lost.get(sub) ?? 0, last));
  }

  /** A subscription ended: nothing will be asked of it again. */
  leave(sub: number): void {
    this.#lost.delete(sub);
  }

  /**
   * Keeps a relay's record, the oldest going first past the bound. A record
   * past the bound alone is lost at once, and the others stay. So is one
   * holding a value past 32 bits, a tab or a number, which a packed word
   * would wrap into another (LIVE-ASTRA-02).
   */
  record(relay: RelayRecord): void {
    this.#age();
    const named: number[] = [];
    // Charged before it names anything, so a record past the bound never takes index slots.
    const charge = RECORD_BYTES + NAME_BYTES * (relay.numbers.length + new Set(relay.changed).size + new Set(relay.took).size);
    const words = charge > RECORDS_MAX_BYTES ? null : this.#pack(relay, named);
    // Its names are counted before an older record goes, so one that alone named a document this record names again
    // takes neither the name nor its index with it, and each is taken back once for each place a lost record named it
    // (LIVE-ASTRA-08).
    for (const doc of named) this.#docRefs[doc]!++;
    if (words === null) {
      for (const [sub, n] of relay.numbers) this.#lose(sub, n);
      for (const doc of named) if (--this.#docRefs[doc]! === 0) this.#freeDoc(doc);
      return;
    }
    while (this.#start < this.#end && this.#bytes + charge > RECORDS_MAX_BYTES) this.#drop();
    this.#fit(words.length);
    this.#words.set(words, this.#end);
    this.#end += words.length;
    this.#bytes += charge;
  }

  /**
   * The guard on a live edit: `waiting` when a relay above its `seen` from
   * another tab or the room has lost its record, changed a document the
   * edit's secret action takes from, or was a secret action taking from a
   * document the edit names. A tab's own relays are never news to it, but
   * for one the room wrote into, recorded as the room's. An
   * edit that changes nothing is asked too: a cut of words an unseen action
   * took changes nothing, and the paste after it alone would read as
   * typing.
   */
  checkLive(edit: LiveFacts): "pass" | "waiting" {
    if (edit.seen >= edit.last) return "pass";
    this.#age();
    if (!this.#kept(edit.sub, edit.seen)) return "waiting";
    const named = new Set(edit.docs);
    const took = new Set(edit.took);
    for (let at = this.#start; at < this.#end; at += this.#words[at + LEN]!) {
      if (this.#words[at + FROM] === edit.from) continue;
      const n = this.#numberAt(at, edit.sub);
      if (n === null || n <= edit.seen) continue;
      if (took.size > 0 && this.#names(at, CHANGED, took)) return "waiting";
      if (this.#names(at, TOOK, named)) return "waiting";
    }
    return "pass";
  }

  /**
   * Whether a subscription had seen everything up to relay `upTo` once it
   * took `seen`: every relay between is its own tab's, whose changes it
   * holds already, none of them one the room wrote into. A lost record
   * answers no. A tab's own relays reach it
   * after it sends its next edit, so without this a holder's every edit
   * would count as not having seen the mark its last one moved.
   */
  saw(sub: number, from: number, seen: number, upTo: number): boolean {
    if (seen >= upTo) return true;
    this.#age();
    if (!this.#kept(sub, seen)) return false;
    for (let at = this.#start; at < this.#end; at += this.#words[at + LEN]!) {
      const n = this.#numberAt(at, sub);
      if (n === null || n <= seen || n > upTo) continue;
      if (this.#words[at + FROM] !== from) return false;
    }
    return true;
  }

  /** Whether every relay above `seen` for the subscription still has its record. */
  #kept(sub: number, seen: number): boolean {
    const lost = this.#lost.get(sub);
    return lost !== undefined && seen >= lost;
  }

  #lose(sub: number, n: number): void {
    if (this.#lost.has(sub)) this.#lost.set(sub, Math.max(this.#lost.get(sub)!, n));
  }

  #age(): void {
    const oldest = this.#now() - RECORD_MS;
    while (this.#start < this.#end && this.#words[this.#start + TIME_HI]! * TWO_32 + this.#words[this.#start + TIME_LO]! < oldest) this.#drop();
  }

  #drop(): void {
    const at = this.#start;
    const w = this.#words;
    for (let i = 0; i < w[at + NUMBERS]!; i++) this.#lose(w[at + HEAD + 2 * i]!, w[at + HEAD + 2 * i + 1]!);
    for (const doc of this.#docsOf(at)) if (--this.#docRefs[doc]! === 0) this.#freeDoc(doc);
    this.#bytes -= w[at + CHARGE]!;
    this.#start += w[at + LEN]!;
    if (this.#start === this.#end) this.#start = this.#end = 0;
    // A room whose records fell to a quarter of the array gives half of it back.
    if (this.#words.length > MIN_WORDS && (this.#end - this.#start) * 4 < this.#words.length) this.#resize(this.#words.length / 2);
  }

  /** Room for `length` more words at the end, moving the records to the front first, then growing by doubling. */
  #fit(length: number): void {
    if (this.#end + length <= this.#words.length) return;
    const live = this.#end - this.#start;
    let size = this.#words.length;
    while (live + length > size) size *= 2;
    if (size === this.#words.length) {
      this.#words.copyWithin(0, this.#start, this.#end);
      this.#start = 0;
      this.#end = live;
    } else this.#resize(size);
  }

  #resize(size: number): void {
    const words = new Uint32Array(size);
    words.set(this.#words.subarray(this.#start, this.#end));
    this.#end -= this.#start;
    this.#start = 0;
    this.#words = words;
  }

  /** A document's index, a free one for a name no kept record holds, noted in `named` for each place the record names it. */
  #docIndex(doc: string, named: number[]): number {
    let i = this.#docs.get(doc);
    if (i === undefined) {
      i = this.#freeDocs.pop() ?? this.#docNames.length;
      this.#docNames[i] = doc;
      this.#docRefs[i] = 0;
      this.#docs.set(doc, i);
    }
    named.push(i);
    return i;
  }

  #freeDoc(doc: number): void {
    this.#docs.delete(this.#docNames[doc]!);
    this.#docNames[doc] = undefined;
    this.#freeDocs.push(doc);
  }

  /** The document indices a record names, changed ones then those taken from. */
  #docsOf(at: number): Uint32Array {
    const from = at + HEAD + 2 * this.#words[at + NUMBERS]!;
    return this.#words.subarray(from, from + this.#words[at + CHANGED]! + this.#words[at + TOOK]!);
  }

  /** Whether a record's changed documents, or those it took from, hold one of `docs`. */
  #names(at: number, which: typeof CHANGED | typeof TOOK, docs: ReadonlySet<string>): boolean {
    const w = this.#words;
    let i = at + HEAD + 2 * w[at + NUMBERS]! + (which === TOOK ? w[at + CHANGED]! : 0);
    for (const end = i + w[at + which]!; i < end; i++) if (docs.has(this.#docNames[w[i]!]!)) return true;
    return false;
  }

  #pack(relay: RelayRecord, named: number[]): Uint32Array | null {
    const out: number[] = new Array(HEAD).fill(0);
    const time = this.#now();
    out[TIME_HI] = Math.floor(time / TWO_32);
    out[TIME_LO] = time >>> 0;
    out[FROM] = relay.from;
    for (const [sub, n] of relay.numbers) out.push(sub, n);
    out[NUMBERS] = relay.numbers.length;
    const changed = [...new Set(relay.changed)];
    const took = [...new Set(relay.took)];
    for (const doc of changed) out.push(this.#docIndex(doc, named));
    for (const doc of took) out.push(this.#docIndex(doc, named));
    out[CHANGED] = changed.length;
    out[TOOK] = took.length;
    out[LEN] = out.length;
    out[CHARGE] = RECORD_BYTES + NAME_BYTES * (relay.numbers.length + changed.length + took.length);
    return out.every((v) => Number.isInteger(v) && v >= 0 && v <= WORD_MAX) ? Uint32Array.from(out) : null;
  }

  #numberAt(at: number, sub: number): number | null {
    const w = this.#words;
    for (let i = 0; i < w[at + NUMBERS]!; i++) if (w[at + HEAD + 2 * i] === sub) return w[at + HEAD + 2 * i + 1]!;
    return null;
  }
}

/** A secret action as the guard reads it: the documents it takes blocks from, and the secrets it deletes or draws from. */
export type ActionDocs = { takes: readonly string[]; secrets: readonly string[] };

export function actionDocs(action: SecretAction): ActionDocs {
  const takes = [...action.takes.keys()];
  return { takes, secrets: [...new Set([...action.deletes, ...takes.filter((doc) => doc !== "body")])] };
}

/** The documents a live edit's record and check name as taken from: those its action takes blocks from, and the secrets it deletes. */
export function tookDocs(action: SecretAction | null): string[] {
  return action === null ? [] : [...new Set([...action.takes.keys(), ...action.deletes])];
}

/**
 * Whether a whole-block move between secrets keeps its readers (D-261222-37):
 * every secret that loses blocks against every one that gains them, the
 * rare false `stale` section 5.5 names when an edit joins several. The
 * body is no secret here: **Make secret** and its reverse change who reads
 * a block by design. `readers` gives each secret's effective readers, read
 * under the policies, as one key.
 */
export function readersKept(action: SecretAction, gaining: readonly string[], readers: (secret: string) => string): boolean {
  const losing = [...action.takes.keys()].filter((doc) => doc !== "body");
  const gainers = gaining.filter((doc) => doc !== "body");
  return losing.every((from) => gainers.every((to) => from === to || readers(from) === readers(to)));
}

/** One document of a copy's edit, as the guard reads it. */
export type CopyPart = {
  doc: string;
  /** The room's live document, accepted edits no store has taken included. */
  room: Y.Doc;
  update: Uint8Array;
  /** The document's state vector and delete set just before the copy's oldest change the room does not hold. */
  base: Y.Snapshot;
  /**
   * Every ID the copy's changes since `base` deleted, the children of a deleted block among them (EDIT-OPUS-50). A
   * struct inside a block it names still counts as deleted with that block, for what the copy never saw there.
   */
  own: DeleteSet;
  /**
   * The clients the copy names as its own in `own`'s state vector, those
   * its waiting changes wrote. A struct of `update` counts as the copy's
   * own, and so never as unseen, only under one of them: a reloaded copy
   * can carry structs of others it took from relays, and the guard never
   * takes the sender's word for whose they are (EDIT-OPUS-32).
   */
  mine: ReadonlySet<number>;
  /** The `body_rev` of the store whose secret action last took blocks from this document. */
  secretRev: number;
  /** The document's mark, or null. */
  mark: DocMark | null;
  /** Whether the copy adds structs to the document. */
  gains: boolean;
  /** Whether the copy carries `typed`: its tab says every change in it came from typing or deleting. */
  typed: boolean;
};

/**
 * A document's mark (D-261225-33): the room's state vector just after the
 * last relay that may have finished a second copy of words two moves took
 * without seeing each other, and that relay's number on each subscription
 * it went to, since each counts its own (D-261225-36). A subscription the
 * relay did not reach opened after it, so its state holds it. The room
 * keeps it in memory alone, so a reload forgets it. It names no tab: the
 * words a cut took wait on a device's clipboard, which every tab of that
 * device pastes from, a reloaded one under a new key too (EDIT-OPUS-11).
 */
export type DocMark = { sv: ReadonlyMap<number, number>; relay: ReadonlyMap<number, number> };

/**
 * The guard on a copy's edit, by items (D-261225-33, D-261222-159,
 * D-261222-166), for each document its secret action takes from or draws
 * from, or whose `secret_rev` is above the copy's `rev`. Its own deletions
 * O, its new structs N, what the room deleted and `base` does not hold R,
 * and the room's structs beyond `base` it did not make under a client it
 * names as its own U answer `stale`:
 *
 * - when O and R share an ID: two moves of the same words, or a deletion
 *   of a block an action took, share their deletion, whatever block the
 *   words went to.
 * - when a struct of N names an ID of R as its origin, right origin or
 *   parent: typing into or beside what an action took.
 * - for an action, when a struct of U inside a block names an ID of O:
 *   another tab typed into a block it takes. A new top-level block that
 *   only stands beside one holds new words alone, and passes.
 * - for an action, when the document's mark is past `base`: two moves of
 *   the same words that had not seen each other duplicated them, and the
 *   copy had not seen the second, which no deletion shows any more.
 * - for a secret it deletes or draws from, when that secret holds anything
 *   of U or R.
 * - in a document a secret action took from since its `rev`, when it
 *   would move the mark: the second copy of words moved twice, landing
 *   after the action took the first.
 *
 * Words copied and not cut stay public by their writer's own choice.
 *
 * It runs on the edit's `clock`, which it looks at for each struct and
 * range it reads (ruling 77).
 */
export function checkCopy(parts: readonly CopyPart[], rev: number, action: ActionDocs | null, clock: ApplyClock | number | null): "pass" | "stale" {
  return clocked(clock, () => copyAnswer(parts, rev, action));
}

function copyAnswer(parts: readonly CopyPart[], rev: number, action: ActionDocs | null): "pass" | "stale" {
  for (const part of parts) {
    const takes = action?.takes.includes(part.doc) ?? false;
    const drawn = action?.secrets.includes(part.doc) ?? false;
    if (!takes && !drawn && part.secretRev <= rev) continue;
    if (takes && part.mark !== null && !holds(part.base.sv, part.mark.sv)) return "stale";
    if (part.secretRev > rev && movesMark({ gains: part.gains, sawMark: false, typed: part.typed, base: part.base, mark: part.mark })) return "stale";
    const view = new CopyView(part);
    if (view.ownMeetsUnseen() || view.newNamesUnseen()) return "stale";
    if (takes && view.unseenNamesOwn()) return "stale";
    if (drawn && view.anyUnseen()) return "stale";
  }
  return "pass";
}

/** An edit of one document, as `readMark()` reads it before the room takes it. */
export type MarkFacts = {
  /** The room's live document as it stands before the edit, never the edit's scratch. */
  room: Y.Doc;
  /**
   * A live edit's `own` for this document where it names one, else its
   * delete set, or a copy's own deletions, never the set the secret
   * action's test reads, which is a live edit's whole delete set (ruling
   * 164, from commit 4).
   */
  deletions: DeleteSet;
  /**
   * Whether a live edit's tab had seen the mark, by `GuardRecords.saw()`
   * up to the mark's relay. A copy's `base` says it instead.
   */
  sawMark: boolean;
  /** The edit's own update to the document, before any correction the room writes. */
  update: Uint8Array;
  /** A copy's base, or null for a live edit. */
  base: Y.Snapshot | null;
  mark: DocMark | null;
  /** Whether the edit carries `typed`: its tab says every change in it came from typing or deleting. */
  typed: boolean;
};

// Made only by `readMark()`, so no caller builds a reading from the room as it stands after the edit.
const READING = Symbol("mark reading");

/**
 * What `markAfter()` decides by, read from the room before it takes the
 * edit: whether the edit's deletions meet IDs the room holds deleted
 * already, and whether it adds structs the room lacks, counted from the
 * edit's own update, so a correction the room writes into the scratch adds
 * none (EDIT-FABLE-20).
 */
export class MarkReading {
  readonly meets: boolean;
  readonly gains: boolean;
  readonly sawMark: boolean;
  readonly typed: boolean;
  readonly base: Y.Snapshot | null;
  readonly mark: DocMark | null;

  constructor(token: typeof READING, meets: boolean, gains: boolean, edit: MarkFacts) {
    if (token !== READING) throw new Error("a mark reading comes from readMark()");
    this.meets = meets;
    this.gains = gains;
    this.sawMark = edit.sawMark;
    this.typed = edit.typed;
    this.base = edit.base;
    this.mark = edit.mark;
  }
}

/**
 * Reads an edit against the room before the room takes it. Read after, a
 * live edit's own deletions would all meet IDs the room holds deleted, so
 * every deleting edit would set the mark, and its structs would add
 * nothing. That order throws, told by what `takeEdit()` recorded, never by
 * the room's state: a live edit may come again with structs the room holds
 * already, as a changed client can send it, and it then adds nothing
 * (EDIT-FABLE-29). A copy may come again with structs the room holds, and
 * a deletion carries no struct to tell by, so the room reads both before
 * it applies anything (Appendix L step 6). It runs on the edit's `clock`,
 * which it looks at for each struct and range it reads (ruling 77).
 */
export function readMark(edit: MarkFacts, clock: ApplyClock | number | null): MarkReading {
  return clocked(clock, () => markReading(edit));
}

function markReading(edit: MarkFacts): MarkReading {
  if (tookEdit(edit.room, edit.update)) throw new Error("the mark is read after the room took the edit");
  const held = Y.decodeStateVector(Y.encodeStateVector(edit.room));
  const gains = [...Y.parseUpdateMeta(edit.update).to].some(([client, clock]) => clock > (held.get(client) ?? 0));
  return new MarkReading(READING, meetsDeleted(edit.room, edit.deletions, edit.base === null ? null : { update: edit.update, base: edit.base }), gains, edit);
}

/**
 * What an edit, applied or accepted as changing nothing, does to its
 * document's mark (D-261225-33), by what `readMark()` read of it. `set` when its own deletions meet
 * IDs the room holds deleted already, which a second move of the same
 * words does when it had not seen the first. A live edit's set is its
 * `own` for the document where it names one, from commit 4, and its
 * delete set otherwise, which names only what its tab saw standing. A
 * deletion left out of `own` writes nothing anew, and no undo or redo
 * brings back what a drawing deleted, so the shorter set hides no second
 * copy (LIVE-SONNET-1, EDIT-OPUS-59). For a copy, `own` names every ID
 * it deleted, a struct inside a deleted block counting as deleted with it,
 * and only deletions its `base` had not seen count.
 * `move` when it adds structs and might be the paste of such a move, or a
 * cut of one undone, which can come in an edit of its own after the cut:
 * any edit without `typed`, whoever sends it, and a `typed` one from a tab
 * that had not seen the mark. Either person's clipboard may hold the
 * words, and any tab of their device may paste them, so the mark follows
 * no tab (EDIT-OPUS-11, EDIT-OPUS-12). The flag says when an edit is safe,
 * never when it is dangerous, so a way of bringing words back that nobody
 * listed, or a tab that does not know the flag, moves the mark. Typing
 * alone never moves it, so two people who once deleted the same words at
 * once meet the conflict words only around a paste. The server believes
 * the flag: a changed client that lies leaks only words its writer can
 * read and type in public anyway.
 */
export function markAfter(edit: MarkReading): "set" | "move" | null {
  if (edit.meets) return "set";
  return movesMark(edit) ? "move" : null;
}

function movesMark(edit: { gains: boolean; sawMark: boolean; typed: boolean; base: Y.Snapshot | null; mark: DocMark | null }): boolean {
  if (!edit.gains || edit.mark === null) return false;
  if (!edit.typed) return true;
  return edit.base === null ? !edit.sawMark : !holds(edit.base.sv, edit.mark.sv);
}

function meetsDeleted(room: Y.Doc, deletions: DeleteSet, copy: { update: Uint8Array; base: Y.Snapshot } | null): boolean {
  if (copy !== null) return new CopyView({ doc: "", room, update: copy.update, base: copy.base, own: deletions, mine: new Set(), secretRev: 0, mark: null, gains: false, typed: false }).ownMeetsUnseen();
  for (const range of rangesOf(deletions)) {
    lookAtClock();
    let met = false;
    structsIn(room.store, range, (s) => {
      if (isGone(s)) met = true;
    });
    if (met) return true;
  }
  return false;
}

/** Whether a state vector holds every struct another names. */
function holds(sv: ReadonlyMap<number, number>, other: ReadonlyMap<number, number>): boolean {
  for (const [client, clock] of other) {
    lookAtClock();
    if ((sv.get(client) ?? 0) < clock) return false;
  }
  return true;
}

/** What a copy had seen of one document, against the room's. */
class CopyView {
  readonly #part: CopyPart;
  readonly #decoded: ReturnType<typeof Y.decodeUpdate>;
  readonly #made: RangeIndex;
  readonly #own: RangeIndex;
  /** What the room deleted, or collected, that `base` does not hold, as joined ranges and their index. */
  readonly #unseenDeleted: IdRange[];
  readonly #unseenIndex: RangeIndex;

  constructor(part: CopyPart) {
    this.#part = part;
    this.#decoded = Y.decodeUpdate(part.update);
    const made: IdRange[] = [];
    for (const s of this.#decoded.structs) {
      lookAtClock();
      if (!(s instanceof Y.Skip) && part.mine.has(s.id.client)) made.push({ client: s.id.client, clock: s.id.clock, len: s.length });
    }
    this.#made = new RangeIndex(made);
    this.#own = new RangeIndex(rangesOf(part.own));
    this.#unseenDeleted = subtract(mergeRanges(rangesOf(Y.createDeleteSetFromStructStore(part.room.store))), new RangeIndex(rangesOf(part.base.ds)));
    this.#unseenIndex = new RangeIndex(this.#unseenDeleted);
  }

  /** O and R share an ID: a struct the room deleted unseen that the copy deleted too, itself or through a block it went with. */
  ownMeetsUnseen(): boolean {
    for (const range of this.#unseenDeleted) {
      lookAtClock();
      let met = false;
      structsIn(this.#part.room.store, range, (s) => {
        if (met) return;
        const from = Math.max(range.clock, s.id.clock);
        const to = Math.min(range.clock + range.len, s.id.clock + s.length);
        met = this.#own.overlaps(s.id.client, from, to - from) || this.#ownAncestor(s);
      });
      if (met) return true;
    }
    return false;
  }

  /** A struct of N names an ID of R as its origin, right origin or parent. */
  newNamesUnseen(): boolean {
    const held = Y.decodeStateVector(Y.encodeStateVector(this.#part.room));
    for (const s of this.#decoded.structs) {
      lookAtClock();
      if (!(s instanceof Y.Item) || s.id.clock + s.length <= (held.get(s.id.client) ?? 0)) continue;
      for (const id of [s.origin, s.rightOrigin, s.parent instanceof Y.ID ? s.parent : null]) {
        if (id !== null && this.#unseenIndex.overlaps(id.client, id.clock, 1)) return true;
      }
    }
    return false;
  }

  /** A struct of U inside a block names an ID of O, itself or through a block it sits in. */
  unseenNamesOwn(): boolean {
    let found = false;
    const fragment = this.#part.room.share.get(BODY_FRAGMENT);
    this.#eachUnseen((s, from) => {
      if (found || !(s instanceof Y.Item) || s.parent === fragment) return;
      // The unseen part of a struct whose start the copy had seen sits right after its last seen ID.
      const left = from > s.id.clock ? Y.createID(s.id.client, from - 1) : s.origin;
      const parent = s.parent instanceof Y.AbstractType ? s.parent._item : null;
      for (const id of [left, s.rightOrigin, parent?.id ?? null]) {
        if (id === null) continue;
        const named = structAt(this.#part.room, id);
        if (named !== null && (this.#own.overlaps(id.client, id.clock, 1) || this.#ownAncestor(named))) found = true;
      }
    });
    return found;
  }

  /** The document holds anything of U or R. */
  anyUnseen(): boolean {
    if (this.#unseenDeleted.length > 0) return true;
    let found = false;
    this.#eachUnseen(() => (found = true));
    return found;
  }

  /** Each struct of the room past `base`'s state vector that the copy did not make under a client of its own, with the first clock of its unseen part. */
  #eachUnseen(visit: (s: Y.Item | Y.GC, from: number) => void): void {
    for (const [client, structs] of this.#part.room.store.clients) {
      const known = this.#part.base.sv.get(client) ?? 0;
      const last = structs.at(-1);
      if (last === undefined || last.id.clock + last.length <= known) continue;
      for (let i = known <= structs[0]!.id.clock ? 0 : Y.findIndexSS(structs, known); i < structs.length; i++) {
        lookAtClock();
        const s = structs[i] as Y.Item | Y.GC;
        const from = Math.max(known, s.id.clock);
        const end = s.id.clock + s.length;
        if (from < end && !this.#made.covers(client, from, end - from)) visit(s, from);
      }
    }
  }

  /** Whether a block a struct sits in, at any depth, is one the copy deleted. */
  #ownAncestor(s: Y.Item | Y.GC): boolean {
    for (let at = s instanceof Y.Item && s.parent instanceof Y.AbstractType ? s.parent._item : null; at !== null; at = at.parent instanceof Y.AbstractType ? at.parent._item : null) {
      lookAtClock();
      if (this.#own.overlaps(at.id.client, at.id.clock, at.length)) return true;
    }
    return false;
  }
}

/**
 * ID ranges by client, sorted and joined, so a question about one range is
 * a binary search, never a walk of them all (LIVE-ASTRA-04).
 */
class RangeIndex {
  readonly #by = new Map<number, { starts: number[]; ends: number[] }>();

  constructor(ranges: readonly IdRange[]) {
    for (const r of mergeRanges(ranges)) {
      let at = this.#by.get(r.client);
      if (at === undefined) this.#by.set(r.client, (at = { starts: [], ends: [] }));
      at.starts.push(r.clock);
      at.ends.push(r.clock + r.len);
    }
  }

  /** Whether the ranges hold every ID of `len` from `clock`. */
  covers(client: number, clock: number, len: number): boolean {
    const at = this.#by.get(client);
    if (at === undefined) return false;
    const i = lastAtOrBefore(at.starts, clock);
    return i >= 0 && clock + len <= at.ends[i]!;
  }

  /** Whether the ranges hold any ID of `len` from `clock`. */
  overlaps(client: number, clock: number, len: number): boolean {
    const at = this.#by.get(client);
    if (at === undefined || len <= 0) return false;
    const i = lastAtOrBefore(at.starts, clock + len - 1);
    return i >= 0 && at.ends[i]! > clock;
  }

  /** The parts of `range` the ranges do not hold. */
  outside(range: IdRange): IdRange[] {
    const at = this.#by.get(range.client);
    if (at === undefined) return [range];
    const out: IdRange[] = [];
    const end = range.clock + range.len;
    let clock = range.clock;
    for (let i = Math.max(0, lastAtOrBefore(at.starts, clock)); i < at.starts.length && at.starts[i]! < end && clock < end; i++) {
      lookAtClock();
      if (at.ends[i]! <= clock) continue;
      if (at.starts[i]! > clock) out.push({ client: range.client, clock, len: at.starts[i]! - clock });
      clock = Math.max(clock, at.ends[i]!);
    }
    if (clock < end) out.push({ client: range.client, clock, len: end - clock });
    return out;
  }
}

/** The parts of joined ranges an index does not hold. */
function subtract(ranges: readonly IdRange[], minus: RangeIndex): IdRange[] {
  return ranges.flatMap((r) => minus.outside(r));
}

/** The index of the last value at or below `value` in an ascending list, or -1. */
function lastAtOrBefore(values: readonly number[], value: number): number {
  let [low, high] = [0, values.length - 1];
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (values[mid]! <= value) {
      found = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  return found;
}

/** Ranges sorted by client and clock, overlapping and adjacent ones joined. */
export function mergeRanges(ranges: readonly IdRange[]): IdRange[] {
  const sorted = [...ranges].sort((a, b) => a.client - b.client || a.clock - b.clock);
  const out: IdRange[] = [];
  for (const r of sorted) {
    lookAtClock();
    const last = out.at(-1);
    if (last !== undefined && last.client === r.client && r.clock <= last.clock + last.len) last.len = Math.max(last.len, r.clock + r.len - last.clock);
    else out.push({ ...r });
  }
  return out;
}

/** Each struct of a store an ID range holds, a split struct once. */
function structsIn(store: Y.Doc["store"], range: IdRange, visit: (struct: Y.Item | Y.GC) => void): void {
  const structs = store.clients.get(range.client);
  if (structs === undefined || structs.length === 0) return;
  const last = structs.at(-1)!;
  if (range.clock >= last.id.clock + last.length) return;
  for (let i = Y.findIndexSS(structs, Math.max(range.clock, structs[0]!.id.clock)); i < structs.length && structs[i]!.id.clock < range.clock + range.len; i++) {
    lookAtClock();
    visit(structs[i] as Y.Item | Y.GC);
  }
}

/** A delete set's ranges as a list. */
function rangesOf(ds: DeleteSet): IdRange[] {
  const out: IdRange[] = [];
  for (const [client, items] of ds.clients) {
    for (const r of items) {
      lookAtClock();
      out.push({ client, clock: r.clock, len: r.len });
    }
  }
  return out;
}

function isGone(s: Y.Item | Y.GC): boolean {
  return s instanceof Y.GC || s.deleted;
}

function structAt(doc: Y.Doc, id: Y.ID): Y.Item | Y.GC | null {
  let found: Y.Item | Y.GC | null = null;
  structsIn(doc.store, { client: id.client, clock: id.clock, len: 1 }, (s) => (found = s));
  return found;
}
