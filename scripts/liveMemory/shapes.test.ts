import assert from "node:assert/strict";
import { test } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import * as Y from "yjs";
import { BODY_MAX_BYTES, checkBody } from "#shared/editor/check.ts";
import { body, build, decode, denseAtBound, denseBody, type ShapeName } from "./shapes.ts";

/**
 * The memory run's shapes are valid bodies, the server's own check
 * passing each, and the dense one grows by edits to its bound, so the run
 * in CI measures documents a member could really hold.
 */

test("every shape passes the server's body check at the body's bound, its JSON at most the bytes asked and near them", () => {
  const shapes: Array<Exclude<ShapeName, "dense">> = ["ordinary", "longAscii", "oneWide", "cjk", "fewLong"];
  for (const shape of shapes) {
    const json = body(shape, BODY_MAX_BYTES);
    assert.ok(checkBody(json).ok, shape);
    const bytes = Buffer.byteLength(JSON.stringify(json));
    assert.ok(bytes <= BODY_MAX_BYTES && bytes > 0.9 * BODY_MAX_BYTES, `${shape}: ${bytes}`);
  }
  const dense = denseBody(BODY_MAX_BYTES);
  assert.ok(checkBody(dense).ok, "dense");
  const bytes = Buffer.byteLength(JSON.stringify(dense));
  assert.ok(bytes <= BODY_MAX_BYTES && bytes > 0.99 * BODY_MAX_BYTES, `dense: ${bytes}`);
});

test("a build's estimate is its structs times 704 plus twice its state plus 3 KiB, and a decoded copy holds the same document", () => {
  const built = build("ordinary", body("ordinary", 10_000));
  assert.equal(built.estimate, built.structs * 704 + 2 * built.state.length + 3 * 1024);
  assert.equal(Y.decodeUpdate(built.state).structs.length, built.structs);
  const copy = decode(built.state);
  assert.deepEqual(Y.encodeStateVector(copy), Y.encodeStateVector(decode(built.state)));
});

test("the dense shape grows by edits from four tabs to 2 times its build count plus 128 structs", () => {
  const start = build("dense", denseBody(4_000), 1);
  const grown = denseAtBound(4_000, 7);
  assert.ok(grown.structs >= 2 * start.structs + 128, `${grown.structs} against ${start.structs}`);
  assert.ok(grown.structs < 2 * start.structs + 128 + 1_000, "and stops near it");
});

test("a full body of long runs, each with one wide character, holds no more heap decoded than its estimate", () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  const built = build("oneWide", body("oneWide", BODY_MAX_BYTES));
  // Decodes once first, so the code a first decode compiles counts in no copy, and empties the copies between rounds, so none frees in the next.
  // The first round still frees what the build left, and a round can catch the runner's own work, so the median of the rest is the measure.
  decode(built.state);
  const held: Y.Doc[] = [];
  const rounds: number[] = [];
  for (let round = 0; round < 7; round++) {
    held.length = 0;
    gc();
    gc();
    const before = v8.getHeapStatistics().used_heap_size;
    for (let i = 0; i < 16; i++) held.push(decode(built.state));
    gc();
    gc();
    rounds.push(Math.round((v8.getHeapStatistics().used_heap_size - before) / held.length));
  }
  const rest = rounds.slice(1).sort((x, y) => x - y);
  const median = (rest[2]! + rest[3]!) / 2;
  assert.ok(median <= built.estimate, `measured ${rounds.join(", ")} bytes a copy, a median of ${median}, against the estimate's ${built.estimate}`);
});
