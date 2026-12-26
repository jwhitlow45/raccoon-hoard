import * as Y from "yjs";
import { blockStructs, type DeleteSet, type IdRange, type SecretAction } from "#shared/live/secretAction.ts";

/*
 * The merge-loss guard (docs/design/m5-coediting.md, section 5.5 and
 * Appendix L step 6, D-261222-139, D-261222-159, D-261222-163,
 * D-261222-166, D-261222-179). Yjs merges a secret action and an edit its
 * sender had not seen as two edits of text, so typing into a block another
 * tab made secret would land in the body, readable by every Player. The
 * guard refuses as `stale`, in either order of arrival, whichever of the
 * two comes second, by the relays each live edit names as `seen`, and
 * checks a copy's edit, made under a subscription that is gone, against
 * what its `base` and `own` say it had seen.
 *
 * A room keeps a record of each relay: its number for each subscription,
 * its sending tab, and for each document the top-level blocks the relayed
 * edit inserted into, named as an origin, a right origin or a parent, or
 * deleted. A secret action's record also holds every struct of the blocks
 * it took, as ID ranges, and the secrets it deleted or drew from. Records
 * are packed in one array of 32-bit words a room, never objects, since an
 * object a record measured about 658 bytes and a packed one 41 to 49, and
 * are charged 64 bytes a record, 8 a subscription number, document, block
 * or secret it names and 16 an ID range. They live 2 minutes and at most
 * 128 KiB a room, the oldest going first, and a room's load starts with
 * none. An edit for which a relay above its `seen` has no record answers
 * the waiting kind of `stale`, and its tab sends the same changes again
 * as a copy's edit, so a quiet page refuses nothing.
 */

/** What one record costs, beside what it names (D-261222-179). */
export const RECORD_BYTES = 64;
/** What a subscription number, a document, a block or a secret a record names costs. */
export const NAME_BYTES = 8;
/** What an ID range of a secret action's record costs. */
export const RANGE_BYTES = 16;
/** How long a record lives (D-261222-163). */
export const RECORD_MS = 2 * 60_000;
/** The most a room's records are charged, the oldest going first past it. */
export const RECORDS_MAX_BYTES = 128 * 1024;

/** A top-level block, named by its item's first ID. */
export type BlockId = { client: number; clock: number };

/** A relay's record before the room packs it. */
export type RelayRecord = {
  /** The sending tab's key, as the room numbers its tabs, or 0 for the room's own relay. */
  from: number;
  /** Each writer subscription's key and the number this relay took for it. */
  numbers: ReadonlyArray<readonly [sub: number, n: number]>;
  /** By document, the top-level blocks the relayed edit touched (`touchedBlocks()`). */
  blocks: ReadonlyMap<string, readonly BlockId[]>;
  /** A secret action's structs taken, by document, and the secrets it deleted or drew from. */
  action?: { took: ReadonlyMap<string, readonly IdRange[]>; secrets: readonly string[] };
};

/** The guard's answer: go on, `stale`, or `waiting`, the waiting kind of `stale` a lost record gives. */
export type GuardAnswer = "pass" | "stale" | "waiting";

/** What the guard reads of a live edit (`liveFacts()`). */
export type LiveFacts = {
  /** The subscription's key, its `seen`, the number of the last relay it took, and the sending tab's key. */
  sub: number;
  seen: number;
  last: number;
  from: number;
  /** By document, the IDs the edit's update names as an origin, a right origin or a parent, or deletes. */
  names: ReadonlyMap<string, readonly IdRange[]>;
  /** When the edit is a secret action: its blocks and their nearest live neighbors by document, and the secrets it deletes or draws from. */
  action: ActionBlocks | null;
};

/**
 * A secret action as the guard reads it (`actionBlocks()`): by document, the
 * blocks it takes, and those with their nearest live neighbors, and the
 * secrets it deletes or draws from.
 */
export type ActionBlocks = { taken: ReadonlyMap<string, readonly BlockId[]>; blocks: ReadonlyMap<string, readonly BlockId[]>; secrets: readonly string[] };

// A record's header, in words: its length, its charge, its time's high and low halves, its tab, whether it is an
// action, and how many numbers, documents, ranges and secrets follow.
const HEAD = 10;
const [LEN, CHARGE, TIME_HI, TIME_LO, FROM, ACTION, NUMBERS, DOCS, RANGES, SECRETS] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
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
   * holding a value past 32 bits, a tab, a number or an ID, which a packed
   * word would wrap into another (LIVE-ASTRA-02).
   */
  record(relay: RelayRecord): void {
    this.#age();
    const named: number[] = [];
    const words = this.#pack(relay, named);
    const charge = words?.[CHARGE] ?? Number.POSITIVE_INFINITY;
    if (words === null || charge > RECORDS_MAX_BYTES) {
      for (const [sub, n] of relay.numbers) this.#lose(sub, n);
      for (const doc of named) if (this.#docRefs[doc] === 0) this.#freeDoc(doc);
      return;
    }
    while (this.#start < this.#end && this.#bytes + charge > RECORDS_MAX_BYTES) this.#drop();
    this.#fit(words.length);
    this.#words.set(words, this.#end);
    this.#end += words.length;
    this.#bytes += charge;
    for (const doc of named) this.#docRefs[doc]!++;
  }

  /** The guard on a live edit, in Appendix L's order: a lost record, then a secret action first, then the edit first. */
  checkLive(edit: LiveFacts): GuardAnswer {
    if (edit.seen >= edit.last) return "pass";
    this.#age();
    if (!this.#kept(edit.sub, edit.seen)) return "waiting";
    for (let at = this.#start; at < this.#end; at += this.#words[at + LEN]!) {
      const w = this.#words;
      if (w[at + FROM] === edit.from || w[at + FROM] === 0) continue;
      const n = this.#numberAt(at, edit.sub);
      if (n === null || n <= edit.seen) continue;
      if (w[at + ACTION] === 1 && this.#namesTaken(at, edit.names)) return "stale";
      if (edit.action !== null && this.#touches(at, edit.action)) return "stale";
    }
    return "pass";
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
    this.#eachDoc(at, (doc) => {
      if (--this.#docRefs[doc]! === 0) this.#freeDoc(doc);
    });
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

  /** Each place a record names a document: its document runs, its ranges and its secrets. */
  #eachDoc(at: number, visit: (doc: number) => void): void {
    const w = this.#words;
    let i = this.#docsAt(at);
    for (let d = 0; d < w[at + DOCS]!; d++) {
      visit(w[i]!);
      i += 2 + 2 * w[i + 1]!;
    }
    for (let r = 0; r < w[at + RANGES]!; r++, i += 4) visit(w[i]!);
    for (let n = 0; n < w[at + SECRETS]!; n++, i++) visit(w[i]!);
  }

  #pack(relay: RelayRecord, named: number[]): Uint32Array | null {
    const out: number[] = new Array(HEAD).fill(0);
    let charge = RECORD_BYTES;
    const time = this.#now();
    out[TIME_HI] = Math.floor(time / TWO_32);
    out[TIME_LO] = time >>> 0;
    out[FROM] = relay.from;
    for (const [sub, n] of relay.numbers) out.push(sub, n);
    out[NUMBERS] = relay.numbers.length;
    charge += NAME_BYTES * relay.numbers.length;
    for (const [doc, blocks] of relay.blocks) {
      if (blocks.length === 0) continue;
      out.push(this.#docIndex(doc, named), blocks.length);
      for (const b of blocks) out.push(b.client, b.clock);
      out[DOCS]!++;
      charge += NAME_BYTES * (1 + blocks.length);
    }
    if (relay.action !== undefined) {
      out[ACTION] = 1;
      for (const [doc, ranges] of relay.action.took) {
        for (const r of mergeRanges(ranges)) {
          out.push(this.#docIndex(doc, named), r.client, r.clock, r.len);
          out[RANGES]!++;
        }
      }
      for (const doc of relay.action.secrets) out.push(this.#docIndex(doc, named));
      out[SECRETS] = relay.action.secrets.length;
      charge += RANGE_BYTES * out[RANGES]! + NAME_BYTES * out[SECRETS]!;
    }
    out[LEN] = out.length;
    out[CHARGE] = charge;
    return out.every((v) => Number.isInteger(v) && v >= 0 && v <= WORD_MAX) ? Uint32Array.from(out) : null;
  }

  #numberAt(at: number, sub: number): number | null {
    const w = this.#words;
    for (let i = 0; i < w[at + NUMBERS]!; i++) if (w[at + HEAD + 2 * i] === sub) return w[at + HEAD + 2 * i + 1]!;
    return null;
  }

  /** The offset of a record's first document run. */
  #docsAt(at: number): number {
    return at + HEAD + 2 * this.#words[at + NUMBERS]!;
  }

  /** The offset of a record's first range, past its document runs. */
  #rangesAt(at: number): number {
    let i = this.#docsAt(at);
    for (let d = 0; d < this.#words[at + DOCS]!; d++) i += 2 + 2 * this.#words[i + 1]!;
    return i;
  }

  /** Whether an action's record took an ID the edit names. */
  #namesTaken(at: number, names: ReadonlyMap<string, readonly IdRange[]>): boolean {
    const w = this.#words;
    let i = this.#rangesAt(at);
    for (let r = 0; r < w[at + RANGES]!; r++, i += 4) {
      const named = names.get(this.#docName(w[i]!));
      if (named === undefined) continue;
      const [client, clock, len] = [w[i + 1]!, w[i + 2]!, w[i + 3]!];
      if (named.some((n) => n.client === client && n.clock < clock + len && clock < n.clock + n.len)) return true;
    }
    return false;
  }

  /** Whether a record touched a block an action takes or neighbors, or any block of a secret it deletes or draws from. */
  #touches(at: number, action: ActionBlocks): boolean {
    const w = this.#words;
    let i = this.#docsAt(at);
    for (let d = 0; d < w[at + DOCS]!; d++) {
      const doc = this.#docName(w[i]!);
      const count = w[i + 1]!;
      if (action.secrets.includes(doc)) return true;
      const blocks = action.blocks.get(doc);
      if (blocks !== undefined) for (let b = 0; b < count; b++) if (blocks.some((x) => x.client === w[i + 2 + 2 * b] && x.clock === w[i + 3 + 2 * b])) return true;
      i += 2 + 2 * count;
    }
    return false;
  }

  #docName(index: number): string {
    return this.#docNames[index]!;
  }
}

/** Ranges sorted by client and clock, overlapping and adjacent ones joined. */
export function mergeRanges(ranges: readonly IdRange[]): IdRange[] {
  const sorted = [...ranges].sort((a, b) => a.client - b.client || a.clock - b.clock);
  const out: IdRange[] = [];
  for (const r of sorted) {
    const last = out.at(-1);
    if (last !== undefined && last.client === r.client && r.clock <= last.clock + last.len) last.len = Math.max(last.len, r.clock + r.len - last.clock);
    else out.push({ ...r });
  }
  return out;
}

/** The top-level item a struct sits in, or null for one outside the fragment, as a collected struct is. */
function topOf(struct: Y.Item | Y.GC | Y.Skip, fragment: Y.XmlFragment): Y.Item | null {
  if (!(struct instanceof Y.Item)) return null;
  let at: Y.Item = struct;
  while (at.parent !== fragment) {
    const parent = at.parent;
    if (!(parent instanceof Y.AbstractType) || parent._item === null) return null;
    at = parent._item;
  }
  return at;
}

/** Each struct of a store an ID range holds, a split struct once. */
function structsIn(store: Y.Doc["store"], range: IdRange, visit: (struct: Y.Item | Y.GC) => void): void {
  const structs = store.clients.get(range.client);
  if (structs === undefined || structs.length === 0) return;
  const last = structs.at(-1)!;
  if (range.clock >= last.id.clock + last.length) return;
  for (let i = Y.findIndexSS(structs, Math.max(range.clock, structs[0]!.id.clock)); i < structs.length && structs[i]!.id.clock < range.clock + range.len; i++) visit(structs[i] as Y.Item | Y.GC);
}

/** A delete set's ranges as a list. */
function rangesOf(ds: DeleteSet): IdRange[] {
  const out: IdRange[] = [];
  for (const [client, items] of ds.clients) for (const r of items) out.push({ client, clock: r.clock, len: r.len });
  return out;
}

/** What an update names, by its structs' origins, right origins and parents, and its deletions. */
function namedBy(update: Uint8Array): { structs: IdRange[]; named: IdRange[] } {
  const decoded = Y.decodeUpdate(update);
  const structs: IdRange[] = [];
  const named = rangesOf(decoded.ds);
  for (const s of decoded.structs) {
    if (s instanceof Y.Skip) continue;
    structs.push({ client: s.id.client, clock: s.id.clock, len: s.length });
    if (!(s instanceof Y.Item)) continue;
    for (const id of [s.origin, s.rightOrigin, s.parent instanceof Y.ID ? s.parent : null]) if (id !== null) named.push({ client: id.client, clock: id.clock, len: 1 });
  }
  return { structs: mergeRanges(structs), named: mergeRanges(named) };
}

/** The IDs a live edit's update names, by document, which a secret action's record is checked against. */
export function namesOf(parts: ReadonlyArray<{ doc: string; update: Uint8Array }>): Map<string, IdRange[]> {
  return new Map(parts.map((p) => [p.doc, namedBy(p.update).named]));
}

/**
 * The top-level blocks of a scratch an edit's update touched: those it
 * inserted into or inserted, those it names as an origin, a right origin
 * or a parent, and those it deletes, read on the scratch before it is
 * collected.
 */
export function touchedBlocks(scratch: { ydoc: Y.Doc; fragment: Y.XmlFragment }, update: Uint8Array): BlockId[] {
  const { structs, named } = namedBy(update);
  const seen = new Set<Y.Item>();
  const visit = (struct: Y.Item | Y.GC) => {
    const top = topOf(struct, scratch.fragment);
    if (top !== null) seen.add(top);
  };
  for (const range of [...structs, ...named]) structsIn(scratch.ydoc.store, range, visit);
  return [...seen].map((item) => ({ client: item.id.client, clock: item.id.clock }));
}

/** The nearest live top-level item to the left of an item, then to its right. */
function neighbors(item: Y.Item): Y.Item[] {
  const out: Y.Item[] = [];
  let left = item.left;
  while (left !== null && left.deleted) left = left.left;
  if (left !== null) out.push(left);
  let right = item.right;
  while (right !== null && right.deleted) right = right.right;
  if (right !== null) out.push(right);
  return out;
}

/**
 * A secret action as the guard reads it, from its scratches before they
 * are collected: each block it takes with the nearest live block on either
 * side, and the secrets it deletes or draws from. The body is drawn from
 * as any part is, but only a secret is named whole.
 */
export function actionBlocks(action: SecretAction): ActionBlocks {
  const blocks = new Map<string, BlockId[]>();
  const takenIds = new Map<string, BlockId[]>();
  for (const [doc, taken] of action.takes) {
    takenIds.set(
      doc,
      taken.map((item) => ({ client: item.id.client, clock: item.id.clock })),
    );
    const all = new Set<Y.Item>();
    for (const item of taken) {
      all.add(item);
      for (const n of neighbors(item)) all.add(n);
    }
    blocks.set(
      doc,
      [...all].map((item) => ({ client: item.id.client, clock: item.id.clock })),
    );
  }
  const secrets = [...new Set([...action.deletes, ...[...action.takes.keys()].filter((doc) => doc !== "body")])];
  return { taken: takenIds, blocks, secrets };
}

/** A secret action's record of what it took: every struct of each block, by document, read before the scratch is collected. */
export function actionRecord(action: SecretAction): NonNullable<RelayRecord["action"]> {
  const took = new Map<string, IdRange[]>();
  for (const [doc, taken] of action.takes) took.set(doc, mergeRanges(taken.flatMap(blockStructs)));
  return { took, secrets: actionBlocks(action).secrets };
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

/** One document of a copy's edit as the guard reads it. */
export type CopyPart = {
  doc: string;
  /** The room's live document, accepted edits no store has taken included. */
  room: Y.Doc;
  update: Uint8Array;
  /** The document's state vector and delete set just before the copy's oldest change the room does not hold. */
  base: Y.Snapshot;
  /** The IDs the copy's changes since `base` deleted. */
  own: DeleteSet;
  /** The `body_rev` of the store whose secret action last took blocks from this document. */
  secretRev: number;
};

/**
 * The guard on a copy's edit (D-261222-159, D-261222-166), against the
 * room's live documents with nothing stored first. `parts` holds every
 * document the edit changes, and every secret its action deletes or draws
 * from, with an empty update where the edit sends none. An item is unseen when
 * it is a struct beyond `base`'s state vector the edit did not make, or
 * deleted or collected in the room while neither `base`'s delete set nor
 * `own` holds it, itself or through a deleted block it went with. A copy
 * holding a secret action is `stale` when the blocks it takes, their
 * nearest live neighbors or a secret it deletes or draws from hold one. In
 * each document whose `secret_rev` is above `rev`, it is `stale` when a
 * struct it adds names an unseen deleted item as its origin, right origin
 * or parent, or when `own` names an item the room holds deleted and `base`
 * does not.
 */
export function checkCopy(parts: readonly CopyPart[], rev: number, action: ActionBlocks | null): GuardAnswer {
  for (const part of parts) {
    const view = copyView(part);
    // A block the action takes that somebody else deleted since `base` was moved or deleted meanwhile, and its new
    // copy, if any, is a block the guard cannot trace: `own` covers the deletion, and a collected block keeps no
    // children to read. Sending again an edit the room already took, after losing its answer, meets this too.
    for (const block of action?.taken.get(part.doc) ?? []) {
      const item = structAt(part.room, Y.createID(block.client, block.clock));
      if (item !== null && isGone(item) && !view.baseGone(item)) return "stale";
    }
    const blocks = action?.blocks.get(part.doc);
    if (action?.secrets.includes(part.doc)) {
      for (const structs of part.room.store.clients.values()) for (const s of structs) if (view.unseen(s as Y.Item | Y.GC)) return "stale";
    } else if (blocks !== undefined) {
      for (const block of blocks) {
        const item = itemAt(part.room, block);
        if (item !== null && blockStructs(item).some((r) => anyUnseen(part.room, r, view))) return "stale";
      }
    }
    if (part.secretRev <= rev) continue;
    const held = Y.decodeStateVector(Y.encodeStateVector(part.room));
    const decoded = Y.decodeUpdate(part.update);
    for (const s of decoded.structs) {
      if (!(s instanceof Y.Item) || s.id.clock + s.length <= (held.get(s.id.client) ?? 0)) continue;
      for (const id of [s.origin, s.rightOrigin, s.parent instanceof Y.ID ? s.parent : null]) {
        if (id === null) continue;
        const named = structAt(part.room, id);
        if (named !== null && isGone(named) && !view.seenGone(named)) return "stale";
      }
    }
    const roomDeleted = new RangeIndex(rangesOf(Y.createDeleteSetFromStructStore(part.room.store)));
    for (const r of rangesOf(part.own)) if (roomDeleted.someOutside(r, view.base)) return "stale";
  }
  return "pass";
}

/**
 * ID ranges by client, sorted and joined, so a question about one range is
 * a binary search, never a walk of them all (LIVE-ASTRA-04). Joined ranges
 * hold a range wholly only when one of them does.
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

  /** Whether these ranges hold an ID of `range` that `minus` does not. */
  someOutside(range: IdRange, minus: RangeIndex): boolean {
    const at = this.#by.get(range.client);
    if (at === undefined) return false;
    const end = range.clock + range.len;
    for (let i = Math.max(0, lastAtOrBefore(at.starts, range.clock)); i < at.starts.length && at.starts[i]! < end; i++) {
      const from = Math.max(at.starts[i]!, range.clock);
      const to = Math.min(at.ends[i]!, end);
      if (from < to && !minus.covers(range.client, from, to - from)) return true;
    }
    return false;
  }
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

/** What a copy had seen of one document. */
function copyView(part: CopyPart): { unseen: (s: Y.Item | Y.GC) => boolean; seenGone: (s: Y.Item | Y.GC) => boolean; baseGone: (s: Y.Item | Y.GC) => boolean; base: RangeIndex } {
  const made = new RangeIndex(namedBy(part.update).structs);
  const base = new RangeIndex(rangesOf(part.base.ds));
  const seenDeleted = new RangeIndex([...rangesOf(part.base.ds), ...rangesOf(part.own)]);
  // A struct, or a deleted block it went with, that `ranges` holds.
  const heldBy = (ranges: RangeIndex, s: Y.Item | Y.GC): boolean => {
    for (let at: Y.Item | Y.GC | null = s; at !== null; at = at instanceof Y.Item && at.parent instanceof Y.AbstractType ? at.parent._item : null) {
      if (ranges.covers(at.id.client, at.id.clock, at.length)) return true;
    }
    return false;
  };
  const seenGone = (s: Y.Item | Y.GC) => heldBy(seenDeleted, s);
  const baseGone = (s: Y.Item | Y.GC) => heldBy(base, s);
  const unseen = (s: Y.Item | Y.GC): boolean => {
    const known = part.base.sv.get(s.id.client) ?? 0;
    const end = s.id.clock + s.length;
    if (end > known) {
      const from = Math.max(known, s.id.clock);
      if (!made.covers(s.id.client, from, end - from)) return true;
    }
    return isGone(s) && !seenGone(s);
  };
  return { unseen, seenGone, baseGone, base };
}

function isGone(s: Y.Item | Y.GC): boolean {
  return s instanceof Y.GC || s.deleted;
}

/** Whether a range of the room holds an unseen struct. */
function anyUnseen(room: Y.Doc, range: IdRange, view: ReturnType<typeof copyView>): boolean {
  let found = false;
  structsIn(room.store, range, (s) => {
    if (!found && view.unseen(s)) found = true;
  });
  return found;
}

function structAt(doc: Y.Doc, id: Y.ID): Y.Item | Y.GC | null {
  let found: Y.Item | Y.GC | null = null;
  structsIn(doc.store, { client: id.client, clock: id.clock, len: 1 }, (s) => (found = s));
  return found;
}

function itemAt(doc: Y.Doc, block: BlockId): Y.Item | null {
  const s = structAt(doc, Y.createID(block.client, block.clock));
  return s instanceof Y.Item ? s : null;
}
