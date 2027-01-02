import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { EDIT_JOINED_MAX, EDIT_SLICE_MAX, EditPieceMessage, type EditMessage } from "#shared/live/messages.ts";
import { MAX_FRAME_BYTES } from "#shared/live/limits.ts";
import { EditJoin, JOIN_IDLE_MS, JoinBytes, type GaveWay } from "./editFrames.ts";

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

  test("a first piece past the bytes answers busy at once, and one its subscription refuses takes nothing, past the bytes or not, and drops its later pieces (FABLE-16)", () => {
    const e = edit(2, 2 * EDIT_SLICE_MAX);
    const pieces = piecesOf(e);
    const none = new EditJoin("a", new JoinBytes({ account: 10 }));
    assert.deepEqual(
      pieces.map((p) => Object.keys(none.piece(p))[0]),
      ["busy", "dropped", "dropped"],
    );
    // Bytes too few for the first piece: it is refused before they are asked.
    const bytes = new JoinBytes({ account: 10 });
    const join = new EditJoin("a", bytes, { admits: () => false });
    assert.deepEqual(
      pieces.map((p) => Object.keys(join.piece(p))[0]),
      ["refused", "dropped", "dropped"],
    );
    assert.equal(bytes.total, 0, "nothing taken");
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

describe("joins in the way (OPUS-4, FABLE-6, OPUS-14)", () => {
  const kinds = (reads: ReturnType<EditJoin["piece"]>[]) => reads.map((r) => Object.keys(r)[0]);

  test("at the server's bound the open join of the account holding the most gives way, where it holds more than the asker then would, its edit answered once and its later pieces dropped", () => {
    const bytes = new JoinBytes({ server: 4 * EDIT_SLICE_MAX });
    const gone: GaveWay[] = [];
    const a = new EditJoin("a", bytes, { gaveWay: (g) => gone.push(g) });
    const b = new EditJoin("b", bytes);
    const pa = piecesOf(edit(1, 4 * EDIT_SLICE_MAX));
    const pb = piecesOf(edit(2, EDIT_SLICE_MAX));
    assert.deepEqual([pa.length, pb.length], [5, 2]);
    assert.deepEqual(kinds(pa.slice(0, 3).map((p) => a.piece(p))), ["first", "kept", "kept"]);
    assert.deepEqual(kinds(pb.map((p) => b.piece(p))), ["first", "joined"], "the asker's edit joins");
    assert.deepEqual(gone, [{ page: PAGE, n: 1, m: 1 }]);
    assert.deepEqual(kinds(pa.slice(3).map((p) => a.piece(p))), ["dropped", "dropped"]);
    assert.ok(bytes.held("a") === 0 && bytes.total === bytes.held("b"), "only the joined edit holds bytes");
    // A holder with no more than the asker would then hold keeps its join, and the asker waits.
    const even = new JoinBytes({ server: 4 * EDIT_SLICE_MAX });
    const kept: GaveWay[] = [];
    const c = new EditJoin("c", even, { gaveWay: (g) => kept.push(g) });
    const d = new EditJoin("d", even);
    const pd = piecesOf(edit(4, 4 * EDIT_SLICE_MAX));
    assert.deepEqual(kinds(pa.slice(0, 2).map((p) => c.piece(p))), ["first", "kept"]);
    assert.deepEqual(kinds(pd.slice(0, 3).map((p) => d.piece(p))), ["first", "kept", "busy"]);
    assert.deepEqual(kept, []);
  });

  test("at an account's own bound its joins with no piece for 30 seconds give way, and a younger one does not", () => {
    let now = 0;
    const bytes = new JoinBytes({ account: 3 * EDIT_SLICE_MAX });
    const gone: GaveWay[] = [];
    const one = new EditJoin("a", bytes, { now: () => now, gaveWay: (g) => gone.push(g) });
    const two = new EditJoin("a", bytes, { now: () => now });
    const p1 = piecesOf(edit(1, 4 * EDIT_SLICE_MAX));
    assert.deepEqual(kinds(p1.slice(0, 2).map((p) => one.piece(p))), ["first", "kept"]);
    now = JOIN_IDLE_MS - 1;
    const p2 = piecesOf(edit(2, 4 * EDIT_SLICE_MAX));
    assert.deepEqual(kinds(p2.slice(0, 2).map((p) => two.piece(p))), ["first", "busy"]);
    assert.deepEqual(gone, []);
    now = JOIN_IDLE_MS;
    const p3 = piecesOf(edit(3, 4 * EDIT_SLICE_MAX));
    assert.deepEqual(kinds(p3.slice(0, 2).map((p) => two.piece(p))), ["first", "kept"]);
    assert.deepEqual(gone, [{ page: PAGE, n: 1, m: 1 }]);
    assert.equal(bytes.held("a"), 2 * EDIT_SLICE_MAX);
  });

  test("a slice but the last short of its bound closes the socket, while a short last slice ends every edit", () => {
    const e = edit(1, 2 * EDIT_SLICE_MAX);
    const bytes = new JoinBytes();
    const short = sliced(JSON.stringify(e), e.n, e.m, { body: HISTORY }, EDIT_SLICE_MAX - 1);
    assert.ok("violation" in new EditJoin("a", bytes).piece(short[0]!));
    assert.equal(bytes.total, 0);
    assert.ok("joined" in send(new EditJoin("a", bytes), piecesOf(e)));
  });
});

describe("a join's structure (FABLE-1, OPUS-5)", () => {
  test("a joined text past the bound of braces, brackets and commas ends at the piece that passes it, with nothing parsed", (t) => {
    const parse = t.mock.method(JSON, "parse");
    for (const [name, slice, at] of [
      ["nested arrays in one slice", "[".repeat(EDIT_SLICE_MAX), 0],
      ["a little structure in each slice", ",".repeat(2_000).padEnd(EDIT_SLICE_MAX, " "), 2],
    ] as const) {
      const bytes = new JoinBytes();
      const join = new EditJoin("a", bytes);
      const pieces = Array.from({ length: 5 }, (_, i) => EditPieceMessage.parse({ t: "edit", page: PAGE, n: 1, m: 1, piece: { i, of: 5 }, ...(i === 0 ? { histories: { body: HISTORY } } : {}), slice }));
      const reads = pieces.map((p) => join.piece(p));
      assert.equal(reads.findIndex((r) => "violation" in r), at, name);
      assert.equal(bytes.total, 0, `${name}: nothing held`);
    }
    assert.equal(parse.mock.callCount(), 0);
  });
});

describe("a joined edit's memory (FABLE-4)", () => {
  test("a joined edit waiting for its task holds its bytes once, as its edit, and lets go of its slices", () => {
    // In a process of its own with the collector at hand, so the heap after the join is read with nothing else in it.
    const script = `
      import { EditJoin, JoinBytes } from "./server/live/editFrames.ts";
      import { EDIT_SLICE_MAX, EditPieceMessage } from "./shared/live/messages.ts";
      const mib = 1024 * 1024;
      const heap = () => (globalThis.gc(), globalThis.gc(), process.memoryUsage().heapUsed);
      const join = new EditJoin("a", new JoinBytes());
      const before = heap();
      let text = JSON.stringify({ t: "edit", page: "${PAGE}", n: 1, m: 1, seen: 0, parts: [{ doc: "body", history: "${HISTORY}", update: "A".repeat(7 * mib) }] });
      let pieces = [];
      // Each slice copied, as a socket's frames are, so none holds the whole text.
      for (let at = 0; at < text.length; at += EDIT_SLICE_MAX) pieces.push(Buffer.from(text.slice(at, at + EDIT_SLICE_MAX)).toString());
      text = null;
      const of = pieces.length;
      let read = null;
      for (const [i, slice] of pieces.entries()) read = join.piece(EditPieceMessage.parse({ t: "edit", page: "${PAGE}", n: 1, m: 1, piece: { i, of }, ...(i === 0 ? { histories: { body: "${HISTORY}" } } : {}), slice }));
      pieces = null;
      const kept = read.joined;
      read = null;
      console.log(JSON.stringify({ held: (heap() - before) / mib, counted: kept.bytes / mib, edit: kept.edit.parts.length }));
    `;
    const out = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], { cwd: new URL("../..", import.meta.url), encoding: "utf8" });
    const { held, counted } = JSON.parse(out) as { held: number; counted: number };
    assert.ok(held < 1.4 * counted, `${held.toFixed(2)} MiB held for ${counted.toFixed(2)} MiB counted`);
  });
});
