import assert from "node:assert/strict";
import { test } from "node:test";
import type { LinkedFromAnswer, LinkedFromRow } from "#shared/pages.ts";
import { LinkedFromReads, sentenceParts, sourcesOf } from "./linkedFrom.ts";

/* Linked from as the panel lists it (docs/design/m3-pages.md, section 5.8). */

const row = (pageId: string, sentence: string, at = 0, length = 0): LinkedFromRow => ({ pageId, title: `Page ${pageId}`, type: "place", status: null, sentence, at, length, cover: null });

test("links group by the page they come from, in the server's order, and an empty sentence lists its page alone", () => {
  const sources = sourcesOf({ links: [row("b", "One."), row("b", "Two."), row("a", ""), row("b", "")], more: 40 });
  assert.deepEqual(sources.map((s) => [s.pageId, s.sentences.map((r) => r.sentence)]), [
    ["b", ["One.", "Two."]],
    ["a", []],
  ]);
});

test("a sentence's own words come apart for bold, by UTF-16 offsets, and offsets past its end stay inside it", () => {
  assert.deepEqual(sentenceParts({ sentence: "Ask 😀 Mira Vell at the docks.", at: 7, length: 9 }), { before: "Ask 😀 ", words: "Mira Vell", after: " at the docks." });
  assert.deepEqual(sentenceParts({ sentence: "Mira", at: 2, length: 99 }), { before: "Mi", words: "ra", after: "" });
  assert.deepEqual(sentenceParts({ sentence: "Mira", at: -3, length: 1 }), { before: "", words: "", after: "Mira" });
});

test("only the newest read's answer shows, whichever order the answers land in, around a source trashed between the reads (M3E-ASTRA-07)", async () => {
  const before: LinkedFromAnswer = { links: [row("a", "One.")], more: 0 };
  const after: LinkedFromAnswer = { links: [], more: 0 };
  for (const order of ["newest last", "newest first"] as const) {
    const answers: Array<(a: LinkedFromAnswer) => void> = [];
    const shown: LinkedFromAnswer[] = [];
    const reads = new LinkedFromReads(
      () => new Promise((resolve) => answers.push(resolve)),
      (a) => shown.push(a),
      () => shown.push({ links: [], more: -1 }),
    );
    reads.ask();
    reads.ask();
    if (order === "newest last") {
      answers[0]!(before);
      answers[1]!(after);
    } else {
      answers[1]!(after);
      answers[0]!(before);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(shown, [after], order);
  }
  // An ended reader shows nothing.
  const late: Array<(a: LinkedFromAnswer) => void> = [];
  const shown: LinkedFromAnswer[] = [];
  const reads = new LinkedFromReads(() => new Promise((resolve) => late.push(resolve)), (a) => shown.push(a), () => undefined);
  reads.ask();
  reads.end();
  late[0]!(before);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(shown, []);
});
