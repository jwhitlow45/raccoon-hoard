import { editorSchema } from "#shared/editor/schema.ts";

/*
 * The preflight of an incoming Yjs update (docs/design/m5-coediting.md,
 * Appendix L step 2, and section 7's Workspaces row). The workspace a
 * scratch apply takes follows the update's structs and its delete set's
 * ranges, so the server needs both before it asks for a place. This
 * counts them straight from the v1 bytes, reading each struct as
 * `Y.decodeUpdate` does, but keeps the counts alone, so its memory is a
 * few KiB however large the update. It stops once the count passes the
 * caller's limit, and counts a copy's `base` and `own` ranges the same way.
 *
 * Its reader accepts only the struct kinds the structure walk allows: GC,
 * and items holding deleted content, strings, formats, XML elements, XML
 * texts or plain values. Any other kind, a Skip among them, and any byte
 * that does not parse answer `invalid`, as do bytes left at the end. A
 * varuint past 53 bits and a length past the bytes left answer `invalid`
 * too, and no loop turns more often than the bytes it reads allow, so
 * hostile bytes can neither hang the reader nor make it allocate. A
 * client, a clock or a range's end past 32 bits answers `invalid`, since
 * Yjs draws 32-bit clients and the guard packs IDs in 32-bit words
 * (LIVE-ASTRA-02). A state vector's entries, and a client's group of no
 * structs, count as ranges do, since Yjs makes an entry for each
 * (LIVE-ASTRA-03). A struct of length 0 answers `invalid` (EDIT-OPUS-5).
 *
 * A delete set's ranges must stand in order within each client, each
 * starting past the end of the one before, and none of length 0, or the
 * bytes answer `invalid` (EDIT-FABLE-21). Yjs splits an item for each
 * range that cuts it and splices the client's struct array there, so
 * ranges written last first move every piece made so far at each cut:
 * 73,000 one-letter ranges took 13 to 15 seconds where the same in order
 * took 0.2. Every writer in Yjs 13.6 writes them so: a transaction's
 * update and `mergeUpdates()` sort and merge them (`sortAndMergeDeleteSet`),
 * a document's state and a snapshot read them from the struct store in
 * clock order, adjacent deleted structs merged, and `diffUpdate()` passes
 * on what it read. The property test holds every one of them to it.
 *
 * Each client's group, of structs or of a delete set's ranges, must come
 * after a higher client's, so no client is named twice (EDIT-FABLE-26).
 * Yjs applies every group it reads, and a range over items already deleted
 * walks them without integrating or deleting one, which neither the
 * conflict bound nor the clock sees: 23,000 groups of one client over the
 * same 100,000 deleted structs, 138 KB, cost 6.4 seconds of CPU. Every
 * writer in Yjs 13.6 writes the higher client first (`writeClientsStructs`,
 * `writeDeleteSet`, `mergeUpdates()`), so the order costs an honest tab
 * nothing and the check keeps no set of clients. With each client named
 * once and its ranges in order and apart, no delete set walks a struct
 * twice, so its walk is bounded by the document's structs, and the clock
 * need not look there.
 *
 * Two more rules keep costs out of the apply that only the walk after it
 * would catch (D-261225-38). Each plain value of a struct counts as a
 * struct of its own: one struct of 48,000 values of an attribute cost the
 * scratch 4.9 seconds and the room 9.6 (EDIT-OPUS-14). Several values in
 * one struct still pass, as honest tabs send them. And a format's key must
 * be a mark of the editor's schema, compared as bytes and never decoded:
 * marks of 24,000 names cost the apply 6.9 seconds (EDIT-OPUS-17).
 *
 * An update's struct groups name at most 1,000 clients, or it answers
 * `invalid` (EDIT-OPUS-28, ruling 79). Yjs filters its list of clients
 * once for each client whose structs wait on something missing, by the
 * square in clients, inside its reading of the update, where no struct is
 * integrated, deleted or joined and so neither the conflict bound nor the
 * clock looks: 40,000 such clients in 400 KB cost 3.4 seconds, and 48,000
 * cost 7.5 under a clock of 200 ms. An honest edit names few: its own
 * tab's client, one more for each time the tab or another tab of the same
 * device loaded the page since the copy's oldest change, and those of the
 * few writers whose relayed edits a server that went down never stored,
 * which the copy sends again. A delete set names any number, since its
 * clients cost Yjs nothing of the kind: 48,000 deletions of unknown
 * clients cost 14 ms. A room's state and `opened` never pass here.
 *
 * Its caller holds one document's updates in one scratch to 30,000 structs
 * and 25,000 ranges (`SCRATCH_STRUCTS_MAX`, `SCRATCH_RANGES_MAX`), so the
 * room's own apply, which nothing may break off, stays near a second at
 * most, and a copy's `base` of one document to 60,000 ranges
 * (`BASE_RANGES_MAX`). The price: if the struct limit refuses an honest
 * offline copy one day, its tab keeps the words as text.
 */

/** The format keys the editor's schema has, as the UTF-8 bytes an update holds them in. */
const MARK_KEYS: readonly Uint8Array[] = Object.keys(editorSchema.marks).map((name) => new TextEncoder().encode(name));

/** The largest client or clock an ID may hold, and one past it the furthest a range or a client's structs may end. */
const ID_MAX = 2 ** 32 - 1;

/** The most clients an update's struct groups may name (EDIT-OPUS-28). */
export const STRUCT_CLIENTS_MAX = 1_000;

/** What a preflight found: the counts, or why it stopped. */
export type Counted = { ok: true; structs: number; ranges: number } | { ok: false; why: "invalid" | "past" };

/**
 * The most structs the updates of one document may bring into one scratch, summed over every update that goes into it,
 * and the most deletion ranges they may name. Past either, the edit answers `too_big` with `history` before any
 * scratch is made. Each struct put between two items and each range cuts a run, and each cut
 * splices the client's struct array in the room's own apply, which no clock may break off. Measured in the production
 * container on one CPU, in the thread's CPU time, worst of 30: 30,000 single letters, each put between two letters of
 * one built run, cost the room's apply 1.01 seconds (0.73 at the median), and 25,000 ranges over 140,000 letters 0.29.
 *
 * The struct limit is half more than the longest offline session the note counts, 90,000 letters typed in runs of 40
 * with one in ten deleted, which brings about 20,000 structs, names about 8,100 ranges and costs the room's apply 26 ms.
 * The range limit stands above the densest honest deletion, every other struct taken out of the densest document that
 * may stand, 40,002 structs, which names 20,001 ranges. A deletion of everything names few, one range for each
 * client's run. If the struct limit refuses an honest offline copy one day, its tab keeps the words as text, and the
 * writer pastes them back. An `add`'s first state is a document of its own, counted by itself.
 */
export const SCRATCH_STRUCTS_MAX = 30_000;
export const SCRATCH_RANGES_MAX = 25_000;

/**
 * The most ranges a copy's `base` of one document may name, the clients of its state vector among them. What a person
 * deleted, a live edit's `own` or a copy's, is held to `SCRATCH_RANGES_MAX` as the deletions of an update are. A
 * `base` names what stood deleted in the document before, whoever deleted it, so it follows the document's history and
 * not the edit: 20,001 ranges for the densest document at its bound with every other letter deleted, 40,002 at twice
 * the bound, which stands only while its store is refused for room, and about 55,000 once the edit that crossed twice
 * the bound brought its 30,000 structs. One number for every document, never each one's own count: the longest offline
 * session, landed in a short page, leaves 8,079 ranges there until it compacts, and the next copy's `base` holds them.
 *
 * Without the two bounds one edit of 8 MiB could name 1.47 million ranges, which took more than 250 MB of heap to read.
 */
export const BASE_RANGES_MAX = 60_000;

// Thrown by the reader and caught at the top, so each read below follows
// yjs's own order with no check after it.
const INVALID: Counted = Object.freeze({ ok: false, why: "invalid" });
const PAST: Counted = Object.freeze({ ok: false, why: "past" });

// Content refs (the low 5 bits of a struct's info byte) and type refs, as
// yjs 13.6's structs/Item.js and structs/ContentType.js number them.
const GC_REF = 0;
const DELETED_REF = 1;
const STRING_REF = 4;
const FORMAT_REF = 6;
const TYPE_REF = 7;
const ANY_REF = 8;
const XML_ELEMENT_TYPE = 3;
const XML_TEXT_TYPE = 6;

// lib0's readAny tags.
const UNDEFINED_TAG = 127;
const NULL_TAG = 126;
const INT_TAG = 125;
const FLOAT32_TAG = 124;
const FLOAT64_TAG = 123;
const BIGINT_TAG = 122;
const FALSE_TAG = 121;
const TRUE_TAG = 120;
const STRING_TAG = 119;
const OBJECT_TAG = 118;
const ARRAY_TAG = 117;
const BYTES_TAG = 116;

/**
 * The most levels a plain value's arrays and objects may nest. The
 * editor's attribute values nest one level at most (a column's widths),
 * and a fixed bound keeps the stack of open containers small however
 * hostile the bytes. lib0 recurses, so its own bound is wherever the call
 * stack ends.
 */
const ANY_DEPTH = 64;

/** Counts an update's structs, each plain value as one, and its delete set's ranges, "past" once structs + ranges passes `limit`. */
export function countUpdate(update: Uint8Array, limit: number): Counted {
  return count(update, limit, (r, tally) => {
    readStructs(r, tally);
    readDeleteSet(r, tally);
  });
}

/** Counts the ranges of an encoded Yjs snapshot (Y.encodeSnapshot: delete set, then state vector), as a copy's `base` and `own` are sent. Structs is 0. */
export function countSnapshot(snapshot: Uint8Array, limit: number): Counted {
  return count(snapshot, limit, (r, tally) => {
    readDeleteSet(r, tally);
    readStateVector(r, tally);
  });
}

/**
 * The delete set of an update that passed `countUpdate()`, as the bytes of
 * an encoded snapshot whose state vector names no client, which
 * `Y.decodeSnapshot()` reads: a live edit's own deletions, which the
 * secret-action test reads, with no struct of the update decoded.
 */
export function deleteSetOf(update: Uint8Array): Uint8Array {
  const r = new Reader(update);
  try {
    readStructs(r, new Tally(Number.POSITIVE_INFINITY));
  } catch (e) {
    throw e === INVALID ? new Error("an update the preflight never passed") : e;
  }
  const snapshot = new Uint8Array(r.left + 1);
  snapshot.set(update.subarray(update.length - r.left));
  return snapshot;
}

function count(bytes: Uint8Array, limit: number, read: (r: Reader, tally: Tally) => void): Counted {
  const r = new Reader(bytes);
  const tally = new Tally(limit);
  try {
    read(r, tally);
  } catch (e) {
    if (e === INVALID || e === PAST) return e as Counted;
    throw e;
  }
  return r.left === 0 ? { ok: true, structs: tally.structs, ranges: tally.ranges } : INVALID;
}

class Tally {
  structs = 0;
  ranges = 0;
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  struct(): void {
    this.structs++;
    this.#check();
  }

  /** A struct's values past its first, each counted as a struct. */
  values(more: number): void {
    this.structs += more;
    this.#check();
  }

  range(): void {
    this.ranges++;
    this.#check();
  }

  #check(): void {
    if (this.structs + this.ranges > this.#limit) throw PAST;
  }
}

class Reader {
  readonly #bytes: Uint8Array;
  #pos = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get left(): number {
    return this.#bytes.length - this.#pos;
  }

  byte(): number {
    if (this.#pos >= this.#bytes.length) throw INVALID;
    return this.#bytes[this.#pos++]!;
  }

  /**
   * A varuint as lib0 writes it: 7 bits a byte, low bits first. lib0's
   * reader takes any number of bytes and leaves the last byte's bits
   * unchecked, but no encoder writes more than 8 bytes or 53 bits.
   */
  uint(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.byte();
      value += (b & 0x7f) * scale;
      if (b < 0x80) {
        if (value > Number.MAX_SAFE_INTEGER) throw INVALID;
        return value;
      }
      scale *= 0x80;
    }
    throw INVALID;
  }

  /** lib0's signed varint, a sign and 6 bits in its first byte and then 7 a byte, held to 8 bytes and 53 bits as `uint` is. */
  skipInt(): void {
    let b = this.byte();
    let value = b & 0x3f;
    let scale = 0x40;
    for (let i = 1; b >= 0x80; i++) {
      if (i === 8) throw INVALID;
      b = this.byte();
      value += (b & 0x7f) * scale;
      scale *= 0x80;
    }
    if (value > Number.MAX_SAFE_INTEGER) throw INVALID;
  }

  skip(length: number): void {
    if (length > this.left) throw INVALID;
    this.#pos += length;
  }

  /** A string or a byte array, its varuint length and then its bytes, passed over and never decoded. */
  skipBytes(): void {
    this.skip(this.uint());
  }

  /** Whether the next string's bytes are one of `keys`, the string passed over and never decoded. */
  skipKeyIn(keys: readonly Uint8Array[]): boolean {
    const length = this.uint();
    if (length > this.left) throw INVALID;
    const at = this.#pos;
    this.#pos += length;
    return keys.some((key) => key.length === length && key.every((b, i) => this.#bytes[at + i] === b));
  }
}

/**
 * For each client: its struct count, the client, its first clock, then
 * each struct (lazyStructReaderGenerator in yjs's utils/updates.js). A
 * string's length is counted by its bytes, which no UTF-16 length passes.
 */
function readStructs(r: Reader, tally: Tally): void {
  const clients = r.uint();
  if (clients > STRUCT_CLIENTS_MAX) throw INVALID;
  let last = ID_MAX + 1;
  for (let c = 0; c < clients; c++) {
    const structs = r.uint();
    if (structs === 0) tally.range();
    last = belowLast(readId(r), last);
    let end = readId(r);
    for (let s = 0; s < structs; s++) {
      tally.struct();
      end += readStruct(r, tally);
      if (end > ID_MAX + 1) throw INVALID;
    }
  }
}

/** One struct, read as yjs's readClientsStructRefs and readItemContent read it with UpdateDecoderV1, and its length, at most. */
function readStruct(r: Reader, tally: Tally): number {
  const info = r.byte();
  const ref = info & 0x1f;
  if (ref === GC_REF) return length(r.uint());
  if (ref !== DELETED_REF && ref !== STRING_REF && ref !== FORMAT_REF && ref !== TYPE_REF && ref !== ANY_REF) throw INVALID;
  // The origin's ID, then the right origin's, each a client and a clock.
  if ((info & 0x80) !== 0) skipId(r);
  if ((info & 0x40) !== 0) skipId(r);
  if ((info & 0xc0) === 0) {
    // With neither origin the item names its parent. yjs reads 1 as a root's key and any other value as an item's ID.
    if (r.uint() === 1) r.skipBytes();
    else skipId(r);
    if ((info & 0x20) !== 0) r.skipBytes();
  }
  switch (ref) {
    case DELETED_REF:
      return length(r.uint());
    case STRING_REF: {
      const bytes = r.uint();
      r.skip(bytes);
      return length(bytes);
    }
    case FORMAT_REF:
      // A key, a mark of the schema, then a value yjs parses as JSON. Bytes that are not JSON pass here and fail at the apply.
      if (!r.skipKeyIn(MARK_KEYS)) throw INVALID;
      r.skipBytes();
      return 1;
    case TYPE_REF: {
      const type = r.uint();
      if (type === XML_ELEMENT_TYPE) r.skipBytes();
      else if (type !== XML_TEXT_TYPE) throw INVALID;
      return 1;
    }
    default: {
      const count = r.uint();
      skipAnys(r, count);
      tally.values(length(count) - 1);
      return count;
    }
  }
}

/**
 * A struct's length, at least 1. Yjs reads a GC, deleted content, a string
 * or plain values of length 0 and then throws at a later step: out of a
 * scratch's collection, or out of the room's own apply after it relayed the
 * edit (EDIT-OPUS-5).
 */
function length(n: number): number {
  if (n === 0) throw INVALID;
  return n;
}

/** A client or a clock, at most 32 bits. */
function readId(r: Reader): number {
  const value = r.uint();
  if (value > ID_MAX) throw INVALID;
  return value;
}

function skipId(r: Reader): void {
  readId(r);
  readId(r);
}

/**
 * Passes over `count` plain values in lib0's readAny format without
 * building them. lib0 recurses into arrays and objects. Here a stack of
 * open containers, each with the values left to read in it, does the
 * same in a loop. An object's entries count twice, a key and then a
 * value, so an even count left in an object means its next key.
 */
function skipAnys(r: Reader, count: number): void {
  // Every value takes a byte at least, so a count past the bytes left cannot be met.
  if (count > r.left) throw INVALID;
  const left = [count];
  const keyed = [false];
  while (left.length > 0) {
    const top = left.length - 1;
    const remaining = left[top]!;
    if (remaining === 0) {
      left.pop();
      keyed.pop();
      continue;
    }
    left[top] = remaining - 1;
    if (keyed[top] === true && remaining % 2 === 0) {
      r.skipBytes();
      continue;
    }
    const tag = r.byte();
    switch (tag) {
      case UNDEFINED_TAG:
      case NULL_TAG:
      case FALSE_TAG:
      case TRUE_TAG:
        break;
      case INT_TAG:
        r.skipInt();
        break;
      case FLOAT32_TAG:
        r.skip(4);
        break;
      case FLOAT64_TAG:
      case BIGINT_TAG:
        r.skip(8);
        break;
      case STRING_TAG:
      case BYTES_TAG:
        r.skipBytes();
        break;
      case ARRAY_TAG:
      case OBJECT_TAG: {
        const n = r.uint();
        if (n > r.left) throw INVALID;
        if (n === 0) break;
        if (left.length > ANY_DEPTH) throw INVALID;
        left.push(tag === OBJECT_TAG ? 2 * n : n);
        keyed.push(tag === OBJECT_TAG);
        break;
      }
      default:
        throw INVALID;
    }
  }
}

/** A delete set: its client count, then for each client the client, its range count and each range's clock and length (readDeleteSet in yjs's utils/DeleteSet.js). */
function readDeleteSet(r: Reader, tally: Tally): void {
  const clients = r.uint();
  let last = ID_MAX + 1;
  for (let c = 0; c < clients; c++) {
    last = belowLast(readId(r), last);
    const ranges = r.uint();
    if (ranges === 0) tally.range();
    let end = -1;
    for (let i = 0; i < ranges; i++) {
      tally.range();
      const clock = readId(r);
      const len = r.uint();
      if (len === 0 || clock <= end || clock + len > ID_MAX + 1) throw INVALID;
      end = clock + len;
    }
  }
}

/** A group's client, which must stand below the group's before it, the higher client first, as every writer in Yjs writes them. */
function belowLast(client: number, last: number): number {
  if (client >= last) throw INVALID;
  return client;
}

/** A state vector: its client count, then each client and its clock (readStateVector in yjs's utils/encoding.js), each entry counted as a range. */
function readStateVector(r: Reader, tally: Tally): void {
  const clients = r.uint();
  for (let c = 0; c < clients; c++) {
    tally.range();
    readId(r);
    if (r.uint() > ID_MAX + 1) throw INVALID;
  }
}
