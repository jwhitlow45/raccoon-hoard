import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { EDIT_JOINED_MAX, EDIT_SLICE_MAX, EditPieceMessage, type EditMessage } from "#shared/live/messages.ts";
import { MAX_FRAME_BYTES } from "#shared/live/limits.ts";
import { EditJoin, JoinBytes } from "./editFrames.ts";

/**
 * An edit past one frame joined from its pieces within the joins' bounds (docs/design/m5-coediting.md, section 5.6).
 */

const PAGE = randomUUID();
const HISTORY = randomUUID();

/** A live edit of the body whose update is about `bytes` of base64, rounded down to whole groups of four. */
function edit(n: number, bytes: number, m = 1): EditMessage {
  return { t: "edit", page: PAGE, n, m, seen: 0, parts: [{ doc: "body", history: HISTORY, update: "A".repeat(bytes - (bytes % 4)) }] };
}

/** `json` in slices as a tab cuts them, parsed as the socket parses its pieces. */
function sliced(json: string, n: number, m: number, histories: Record<string, string>, slice = EDIT_SLICE_MAX): EditPieceMessage[] {
  const slices: string[] = [];
  for (let at = 0; at < json.length; at += slice) slices.push(json.slice(at, at + slice));
  return slices.map((text, i) => EditPieceMessage.parse({ t: "edit", page: PAGE, n, m, piece: { i, of: slices.length }, ...(i === 0 ? { histories } : {}), slice: text }));
}

/** The pieces a tab sends for `e`. */
function piecesOf(e: EditMessage): EditPieceMessage[] {
  return sliced(JSON.stringify(e), e.n, e.m, Object.fromEntries(e.parts.map((p) => [p.doc, p.history])));
}

/** Sends every piece, answering what the last one came to and asserting the others came to `first` and `kept`. */
function send(join: EditJoin, pieces: readonly EditPieceMessage[]): ReturnType<EditJoin["piece"]> {
  for (const [i, p] of pieces.entries()) {
    const read = join.piece(p);
    if (i === pieces.length - 1) return read;
    assert.ok(i === 0 ? "first" in read : "kept" in read, JSON.stringify(read));
  }
  throw new Error("no pieces");
}

describe("the joins", () => {
  test("an edit past one slice arrives whole, parsed, with its bytes held until its task takes them", () => {
    const bytes = new JoinBytes();
    const join = new EditJoin("a", bytes);
    const e = edit(3, 3 * EDIT_SLICE_MAX);
    const pieces = piecesOf(e);
    assert.equal(pieces.length, 4);
    for (const p of pieces) assert.ok(Buffer.byteLength(JSON.stringify(p)) <= MAX_FRAME_BYTES, "each piece fits a frame");
    const read = send(join, pieces);
    assert.ok("joined" in read);
    assert.deepEqual(read.joined.edit, e);
    assert.equal(bytes.held("a"), JSON.stringify(e).length);
    read.joined.release();
    read.joined.release();
    assert.equal(bytes.total, 0, "given back once");
    assert.equal(join.open, false);
  });

  test("two sockets' pieces interleave, each joined apart", () => {
    const bytes = new JoinBytes();
    const [a, b] = [new EditJoin("a", bytes), new EditJoin("b", bytes)];
    const [ea, eb] = [edit(1, 2 * EDIT_SLICE_MAX), edit(1, 2 * EDIT_SLICE_MAX + 7)];
    const [pa, pb] = [piecesOf(ea), piecesOf(eb)];
    const reads = pa.flatMap((p, i) => [a.piece(p), b.piece(pb[i]!)]);
    const joined = reads.filter((r) => "joined" in r).map((r) => ("joined" in r ? r.joined.edit : null));
    assert.deepEqual(joined, [ea, eb]);
  });

  test("past the account's bytes, the server's, or an edit's own 8 MiB, the piece answers busy and the edit's later pieces are dropped without a word", () => {
    const e = edit(5, 4 * EDIT_SLICE_MAX);
    const pieces = piecesOf(e);
    for (const limits of [{ account: 2 * EDIT_SLICE_MAX }, { server: 2 * EDIT_SLICE_MAX }]) {
      const bytes = new JoinBytes(limits);
      const join = new EditJoin("a", bytes);
      const reads = pieces.map((p) => join.piece(p));
      assert.deepEqual(
        reads.map((r) => Object.keys(r)[0]),
        ["first", "kept", "busy", "dropped", "dropped"],
        JSON.stringify(limits),
      );
      assert.equal(bytes.total, 0, "the refused join gave its bytes back");
      // The tab's next edit joins as usual.
      assert.ok("joined" in send(join, piecesOf(edit(6, EDIT_SLICE_MAX))));
    }
    const big = new EditJoin("a", new JoinBytes({ account: 2 * EDIT_JOINED_MAX, server: 2 * EDIT_JOINED_MAX }));
    const reads = piecesOf(edit(7, EDIT_JOINED_MAX)).map((p) => big.piece(p));
    assert.ok(reads.some((r) => "busy" in r), "an edit past 8 MiB joined answers busy");
    assert.ok(!reads.some((r) => "joined" in r));
  });

  test("a first piece past the bytes answers busy at once, and a join its subscription refused drops its later pieces", () => {
    const e = edit(2, 2 * EDIT_SLICE_MAX);
    const pieces = piecesOf(e);
    const none = new EditJoin("a", new JoinBytes({ account: 10 }));
    assert.deepEqual(
      pieces.map((p) => Object.keys(none.piece(p))[0]),
      ["busy", "dropped", "dropped"],
    );
    const bytes = new JoinBytes();
    const join = new EditJoin("a", bytes);
    assert.ok("first" in join.piece(pieces[0]!));
    join.refuse();
    assert.equal(bytes.total, 0);
    assert.deepEqual(
      pieces.slice(1).map((p) => Object.keys(join.piece(p))[0]),
      ["dropped", "dropped"],
    );
  });

  test("pieces out of order, interleaved on one socket, or joined to something unlike their first piece close the socket", () => {
    const e = edit(4, 2 * EDIT_SLICE_MAX);
    const pieces = piecesOf(e);
    const violation = (reads: ReturnType<EditJoin["piece"]>[]) => reads.some((r) => "violation" in r);
    const fresh = () => new EditJoin("a", new JoinBytes());
    assert.ok(violation([fresh().piece(pieces[1]!)]), "a later piece with no join");
    const skipped = fresh();
    assert.ok(violation([skipped.piece(pieces[0]!), skipped.piece(pieces[2]!)]), "a piece skipped");
    const twice = fresh();
    assert.ok(violation([twice.piece(pieces[0]!), twice.piece(piecesOf(edit(9, 2 * EDIT_SLICE_MAX))[0]!)]), "a second join on one socket");
    const otherN = fresh();
    assert.ok(violation([otherN.piece(pieces[0]!), otherN.piece({ ...pieces[1]!, n: 5 })]), "a piece of another edit");
    for (const [name, json] of [
      ["another number", JSON.stringify({ ...e, n: 8 })],
      ["another mode number", JSON.stringify({ ...e, m: 2 })],
      ["another history", JSON.stringify({ ...e, parts: [{ ...e.parts[0]!, history: randomUUID() }] })],
      ["not json", '{"t":"edit"' + " ".repeat(EDIT_SLICE_MAX)],
      ["not an edit", JSON.stringify({ t: "edit", page: PAGE, n: 4, m: 1 }) + " ".repeat(EDIT_SLICE_MAX)],
      ["past a list", JSON.stringify({ ...e, links: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`k${i}`, "v"])) })],
    ] as const) {
      const bytes = new JoinBytes();
      const join = new EditJoin("a", bytes);
      assert.ok(violation(sliced(json, e.n, e.m, { body: HISTORY }).map((p) => join.piece(p))), name);
      assert.equal(bytes.total, 0, `${name}: nothing held`);
    }
  });

  test("a socket that closes mid-join gives its bytes back", () => {
    const bytes = new JoinBytes();
    const join = new EditJoin("a", bytes);
    join.piece(piecesOf(edit(1, 2 * EDIT_SLICE_MAX))[0]!);
    assert.ok(bytes.total > 0);
    join.abandon();
    assert.equal(bytes.total, 0);
  });
});
