import assert from "node:assert/strict";
import { test } from "node:test";
import { planBatch, REWRITE_BATCH, REWRITE_BATCH_BYTES, rewriteBatches, type StoredBatch } from "./rewrite.ts";

/*
 * A hide's rewrite takes its sources in rounds of at most 100 and at most
 * 16 MiB of their counted bytes, so a round of large documents holds a
 * bounded part of them in memory, and a source past the bytes alone still
 * makes a round of its own (B3-FABLE-3).
 */

const sources = (sizes: readonly number[]) => sizes.map((bytes, i) => ({ id: `s${i}`, bytes }));

test("rounds hold at most 100 sources and 16 MiB of their bytes, in order, and a source past the bytes goes alone", () => {
  assert.deepEqual(rewriteBatches([]), []);
  assert.deepEqual(rewriteBatches(sources(Array.from({ length: 201 }, () => 1))).map((b) => b.length), [REWRITE_BATCH, REWRITE_BATCH, 1]);
  const half = REWRITE_BATCH_BYTES / 2;
  assert.deepEqual(rewriteBatches(sources([half, half, 1, REWRITE_BATCH_BYTES * 2, 1])), [["s0", "s1"], ["s2"], ["s3"], ["s4"]]);
  // 100 documents of 512 KiB make rounds of 32.
  assert.deepEqual(rewriteBatches(sources(Array.from({ length: 100 }, () => 512 * 1_024))).map((b) => b.length), [32, 32, 32, 4]);
});

test("a source whose public body keeps its text writes no body, so its Yjs state stays, and one whose public body changes writes it, which drops the state (B3-FABLE-3, B3-FABLE-14)", () => {
  const H = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const S = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const mention = { type: "pageMention", attrs: { link: H, text: "Mira Vell" } };
  const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
  const stored = (publicMention: boolean): StoredBatch => ({
    pages: [{ id: "p", type: "lore", body: { type: "doc", content: [publicMention ? paragraph(mention) : paragraph({ type: "text", text: "Nothing here." })] } as never }],
    secrets: [{ page_id: "p", id: S, at: 1, place: 0, body: { type: "doc", content: [paragraph(mention)] } as never }],
    fields: [],
    truths: [],
    links: [{ source_page_id: "p", id: H, source_part: "body", label: "The Harbormaster", detached: false, source_secret: publicMention ? null : S, source_value: null }],
  });
  const quiet = planBatch(stored(false));
  assert.deepEqual(quiet.bodies, [], "the public body and its state stay");
  assert.deepEqual(quiet.secrets.map((s) => s.id), [S], "the secret's text changes");
  const loud = planBatch(stored(true));
  assert.deepEqual(loud.bodies.map((b) => b.id), ["p"]);
  assert.ok(loud.bodies[0]!.body.includes("The Harbormaster"));
});
