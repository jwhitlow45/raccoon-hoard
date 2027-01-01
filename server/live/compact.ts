import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument, indexIn } from "../pages/secrets.ts";
import { convertPart } from "./bounds.ts";
import { heldStructs } from "./scratch.ts";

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
 * exactly, which a change since makes stale. `buildThrew` marks a document
 * whose build threw, which no compaction tries again until its room loads
 * again, so none builds, logs or stores at each edit (LHS-OPUS-9).
 */
export type HistoryCount = HistoryRead & { changes: number; exactAt: number; buildThrew?: true };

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
  return heldStructs(ydoc) > times * structBound(count.build) || count.bytes > times * byteBound(count.json);
}

/** A document's reach (`PartFacts.reach`, D-261225-28) and its struct count, as an edit's result is weighed against the room's. */
export type Weighed = { reach: number; structs: number };

/**
 * The structs an edit that makes a document's text smaller may add beyond two for each byte of reach it cuts: two for
 * each kind of mark the editor's schema has. A build writes a mark's end and start again between runs that share it,
 * and Yjs cleans that gap at the next deletion beside it, where the tab's writer writes a mark's start again, so a
 * letter deleted there adds up to a mark's start and end for each kind beyond its splits.
 */
export const SHRINK_SLACK_STRUCTS = 2 * Object.keys(editorSchema.marks).length;

/**
 * Whether an edit's result makes a document's text smaller enough to pass while the document is past twice its bound
 * and its store is refused for room (D-261225-58): its reach falls, and it adds no more structs than twice the reach it
 * cuts and `SHRINK_SLACK_STRUCTS`. Reach, never the raw JSON's bytes, since a correction that lengthens a label raises
 * the bytes of a cut that takes a letter, and a label never moves the reach. Every edit that passes cuts at least one
 * byte, so all such edits together add at most `2 + SHRINK_SLACK_STRUCTS` times the text's reach. An edit of a line
 * whose formatting or links change often can add more than it cuts, since y-prosemirror's `updateYFragment()` writes
 * the line's marks anew with each change: a join of a line of 25 runs, bold and italic in turn, a letter deleted in a
 * line of about 20 links, and a letter deleted where two runs of other marks meet with the same letter are refused,
 * and deleting their words passes. The writer by offset (`writeBlocks()`, D-261225-50) writes only what changed. The
 * result is weighed after the room's corrections and before `collect()`, so a small cut in an edit whose corrections
 * write many stale labels anew, a struct each, is refused too, and a word or a line cut beside them passes. Weighed
 * before the corrections, a rename would buy a struct for each mention with one byte cut (LHS-OPUS-11, HIST-FABLE-8).
 */
export function shrinks(room: Weighed, edit: Weighed): boolean {
  const cut = room.reach - edit.reach;
  return cut > 0 && edit.structs - room.structs <= 2 * cut + SHRINK_SLACK_STRUCTS;
}

/** A JSON's bytes as stored, which the byte bound is 4 times of. */
export function jsonBytesOf(json: BodyJson): number {
  return Buffer.byteLength(JSON.stringify(json));
}

/**
 * A document's exact read: its count with its history begun at `build`, and its JSON. Null for a document that does
 * not convert, which a room never holds: its store would refuse it too.
 */
export function exactCount(ydoc: Y.Doc, build: number): { count: HistoryRead; json: BodyJson } | null {
  const converted = convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null);
  if (converted === null) return null;
  return { count: { build, json: jsonBytesOf(converted.json), bytes: Y.encodeStateAsUpdate(ydoc).length }, json: converted.json };
}

/** A document built from its JSON under a new history. */
export type Compacted = { ydoc: Y.Doc; history: string };

/**
 * A document built from `json` under a new history and a client from `draw`, so a reader learns nothing from its
 * number (D-261222-152): a compaction's build, and a load's of a document it cannot take as stored.
 */
export function buildAgain(json: BodyJson, draw: () => number): Compacted {
  return { ydoc: buildDocument(json, draw()), history: randomUUID() };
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
