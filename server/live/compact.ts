import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument, indexIn } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { convertPart } from "./bounds.ts";

/*
 * Compaction's bound and build (docs/design/m5-coediting.md, section 7,
 * Appendix J, D-261222-149, D-261222-128, D-261222-175, D-261222-40). A
 * document's history may hold 2 times its build count plus 128 structs and
 * 4 times its JSON plus 16 KiB of state. The build count is the struct
 * count its history began with, kept beside the history, so a store, an
 * unload or a reload never raises the bound. Past either, the document is
 * built again from its own JSON under a new history, which keeps what
 * every holder was sent and drops the history's deleted items and split
 * runs.
 *
 * The room counts each document itself: the structs exactly, read from
 * the document's own struct store, which holds as many as its encoded
 * state, and the state's bytes by adding what each change emitted to the
 * last exact count. Only a document the count finds past its bound is
 * converted and encoded, and only one past its bound by that exact read is
 * compacted. A share's or a budget's pressure never reaches here
 * (M5D-OPUS-31).
 */

/** The structs a history may hold past twice its build count. */
export const HISTORY_SLACK_STRUCTS = 128;
/** The bytes a history's state may hold past 4 times its JSON. */
export const HISTORY_SLACK_BYTES = 16 * 1024;

/** A document's history as read: the struct count it began with, its JSON's bytes and its state's bytes. */
export type HistoryRead = { build: number; json: number; bytes: number };

/**
 * What a room counts of one document's history, kept with the document: the
 * read it last took, exact at a load or a store, its state's bytes raised
 * since by what each change emitted, the changes it took since the count
 * began, and how many it had taken when its JSON's bytes were last read
 * exactly, which a change since makes stale.
 */
export type HistoryCount = HistoryRead & { changes: number; exactAt: number };

/**
 * A count of `ydoc`'s history from the exact read `at`, raised by every
 * transaction that changes the document, whatever wrote it: an edit's take,
 * a store's corrections, a test. Its bytes take what each change emitted,
 * which can overstate what the state grew by until the next exact read.
 */
export function countHistory(ydoc: Y.Doc, at: HistoryRead): HistoryCount {
  const count: HistoryCount = { ...at, changes: 0, exactAt: 0 };
  ydoc.on("update", (update: Uint8Array) => {
    count.changes++;
    count.bytes += update.length;
  });
  return count;
}

/**
 * A document's struct count, read from its struct store: as many as
 * `structCount()` reads from its encoded state, since the encoding writes
 * each struct the store holds once, with no encode. A room's document never
 * holds pending structs, which the encoding would add.
 */
export function structsOf(ydoc: Y.Doc): number {
  let n = 0;
  for (const structs of ydoc.store.clients.values()) n += structs.length;
  return n;
}

/** The most structs a history begun with `build` may hold. */
export function structBound(build: number): number {
  return 2 * build + HISTORY_SLACK_STRUCTS;
}

/** The most bytes a history's state may take beside JSON of `json` bytes. */
export function byteBound(json: number): number {
  return 4 * json + HISTORY_SLACK_BYTES;
}

/**
 * Whether the count finds the document past its bound, or past `times` its bound, its structs read exactly and its
 * bytes as counted.
 */
export function pastBound(ydoc: Y.Doc, count: HistoryRead, times = 1): boolean {
  return structsOf(ydoc) > times * structBound(count.build) || count.bytes > times * byteBound(count.json);
}

/** A JSON's bytes as stored, which the byte bound is 4 times of. */
export function jsonBytesOf(json: BodyJson): number {
  return Buffer.byteLength(JSON.stringify(json));
}

/**
 * A document built again from its own JSON: its document, new history, state, the build count its history begins
 * with, its JSON, and the bytes of the state it was built from.
 */
export type Compacted = { ydoc: Y.Doc; history: string; state: Uint8Array; build: number; json: BodyJson; from: number };

/**
 * A document past its bound by the count, read exactly: built again when
 * that read finds it past too, and its exact count otherwise, as when the
 * bytes its changes emitted overstate what the state grew by. Null for
 * a document that does not convert, which a room never holds: its store
 * would refuse it too. The build's client comes from `draw`, so a reader
 * learns nothing from its number (D-261222-152). The document itself is
 * left as it is.
 */
export function compaction(ydoc: Y.Doc, count: HistoryRead, draw: () => number): { compacted: Compacted } | { count: HistoryRead } | null {
  const converted = convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null);
  if (converted === null) return null;
  const exact: HistoryRead = { build: count.build, json: jsonBytesOf(converted.json), bytes: Y.encodeStateAsUpdate(ydoc).length };
  if (!pastBound(ydoc, exact)) return { count: exact };
  return { compacted: built(converted.json, draw, exact.bytes) };
}

/** A document built from `json` under a new history, its build count read from its state, in place of one of `from` bytes. */
function built(json: BodyJson, draw: () => number, from: number): Compacted {
  const ydoc = buildDocument(json, draw());
  const state = Y.encodeStateAsUpdate(ydoc);
  return { ydoc, history: randomUUID(), state, build: structCount(state), json, from };
}

/** A document's exact count with its history begun at `build`, or null for one that does not convert. */
export function exactCount(ydoc: Y.Doc, build: number): HistoryRead | null {
  const converted = convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null);
  return converted === null ? null : historyCount(ydoc, build, converted.json);
}

/** A document's exact count with its history begun at `build`, read once the document converts, as at a room's load. */
export function historyCount(ydoc: Y.Doc, build: number, json: BodyJson): HistoryRead {
  return { build, json: jsonBytesOf(json), bytes: Y.encodeStateAsUpdate(ydoc).length };
}

/**
 * Each secret's anchor into a body built again, at the index its anchor
 * resolves to in the body it was built from, as a load's build places
 * them (Appendix J). An anchor on a deleted block resolves to that block's
 * index and lands on the live block before it, where it reads the same.
 * One that resolves nowhere in the old body, which only damaged stored
 * data leaves, takes its index in `stored`, as a load's build takes a
 * secret's stored index. Throws for one with none there either, which a
 * room never holds, since every anchor it placed resolves in its body.
 */
export function compactedAnchors(from: Y.Doc, to: Y.Doc, anchors: ReadonlyMap<string, Uint8Array>, stored: ReadonlyMap<string, number> = new Map()): Map<string, Uint8Array> {
  const placed: Array<{ id: string; at: number }> = [];
  for (const [id, anchor] of anchors) {
    const at = indexIn(from, anchor) ?? stored.get(id);
    if (at === undefined) throw new Error("a secret's anchor resolves nowhere in the body it compacts from");
    placed.push({ id, at });
  }
  return anchorsIn(to, placed);
}
