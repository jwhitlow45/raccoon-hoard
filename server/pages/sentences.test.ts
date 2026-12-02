import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import { checkBody } from "#shared/editor/check.ts";
import { SENTENCE_MAX, SENTENCES_MAX_BYTES } from "#shared/pages.ts";
import { bodySentences, chargeSentences, cutAround, fieldSentences, segmentSentences, utf8Bytes, type Segment } from "./sentences.ts";

/**
 * Each link's sentence for Linked from (docs/design/m3-pages.md, section
 * 5.7, and section 12's Sentences row): one segmentation per block, the
 * joins under 80 code points, the cut to 300 around the link, the 128 KiB
 * budget charged with every fallback and every field link, the bodies
 * astra and sol built past it, and a 256 KiB body with 500 links in one
 * paragraph inside a time bound.
 */

const { seed, runs } = runSettings(process.env);

const text = (t: string, marks?: unknown[]) => (marks ? { type: "text", text: t, marks } : { type: "text", text: t });
const mention = (link: string, t: string) => ({ type: "pageMention", attrs: { link, text: t } });
const pageLink = (link: string) => [{ type: "pageLink", attrs: { link } }];
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]) => ({ type: "doc", content });

/** The link's words as its stored sentence marks them. */
const marked = (s: { sentence: string; at: number; len: number }) => s.sentence.slice(s.at, s.at + s.len);

describe("sentences", () => {
  test("each block that holds a link is segmented once, however many links it holds, and a block with none not at all", () => {
    const handles = Array.from({ length: 6 }, () => randomUUID());
    const body = doc(
      paragraph(text("No links here. None at all.")),
      paragraph(...handles.slice(0, 5).flatMap((h, i) => [text(`Sentence ${i} with `), mention(h, `Name ${i}`), text(". ")])),
      { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("In a list, "), text("linked words", pageLink(handles[5]!)), text("."))] }] },
    );
    const seen: string[] = [];
    const counting: Segment = (t) => {
      seen.push(t);
      return segmentSentences(t);
    };
    const links = bodySentences(body, counting);
    assert.equal(seen.length, 2, "one pass for each block with links");
    assert.deepEqual(
      links.map((l) => l.handle),
      handles,
      "every link, in document order",
    );
    assert.deepEqual(
      links.map((l) => marked(l.full)),
      [...handles.slice(0, 5).map((_, i) => `Name ${i}`), "linked words"],
    );
  });

  test("a short sentence joins its neighbors, the previous first, while under 80 code points, and a long one stands alone", () => {
    const h = randomUUID();
    // The segmenter breaks after "Dr.", so the link's own sentence is "Vell arrived." alone (Appendix A).
    const all = bodySentences(doc(paragraph(text("Mira met Corin at the docks. She paid him 5 gp! Then Dr. "), mention(h, "Vell"), text(" arrived."))))[0]!.full;
    assert.equal(all.sentence, "Mira met Corin at the docks. She paid him 5 gp! Then Dr. Vell arrived.", "70 code points in all, so every one joins");
    assert.equal(marked(all), "Vell");
    const first = "Mira met Corin at the docks before the storm came in from the western sea. ";
    const joined = bodySentences(doc(paragraph(text(`${first}Then Dr. `), mention(h, "Vell"), text(" arrived. He left soon after, without a word to anyone at the docks. More."))))[0]!.full;
    assert.equal(joined.sentence, "Then Dr. Vell arrived. He left soon after, without a word to anyone at the docks.", "the previous, then the next, until 80");
    assert.equal(marked(joined), "Vell");
    const long = "A sentence long enough to stand on its own without any help from the ones around it, surely.";
    const alone = bodySentences(doc(paragraph(text(`Before. ${long.slice(0, 2)}`), mention(h, "Mira"), text(`${long.slice(2)} After.`))))[0]!.full;
    assert.equal(alone.sentence, `${long.slice(0, 2)}Mira${long.slice(2)}`);
  });

  test("a link across a sentence's end takes both sentences, and spaces at the ends are trimmed but never the link's", () => {
    const h = randomUUID();
    const across = bodySentences(doc(paragraph(text("   It ended with Dr. "), text("Vell. Then", pageLink(h)), text(" more words follow it here, well past the joining length, so they end it.   "))))[0]!.full;
    assert.ok(across.sentence.startsWith("Vell. Then more words") && across.sentence.endsWith("end it."), across.sentence);
    assert.equal(marked(across), "Vell. Then");
    const spaced = bodySentences(doc(paragraph(text("  Mira  ", pageLink(h)))))[0]!.full;
    assert.equal(marked(spaced), "  Mira  ");
  });

  test("a sentence past 300 code points is cut around its link with an ellipsis at each cut end, counting code points, never halving a pair", () => {
    const astral = "\u{1D400}";
    const long = astral.repeat(400) + "LINK" + "y".repeat(400);
    const cut = cutAround(long, 0, long.length, astral.length * 400, astral.length * 400 + 4);
    assert.equal([...cut.sentence].length, SENTENCE_MAX);
    assert.ok(cut.sentence.startsWith("…") && cut.sentence.endsWith("…"));
    assert.equal(marked(cut), "LINK");
    assert.ok(cut.sentence.isWellFormed());
    const atStart = cutAround(long, 0, long.length, 0, astral.length);
    assert.ok(!atStart.sentence.startsWith("…") && atStart.sentence.endsWith("…"));
    assert.equal([...atStart.sentence].length, SENTENCE_MAX);
    // A link longer than a sentence keeps its start.
    const words = "w".repeat(500);
    const longLink = cutAround(`a ${words} b`, 0, words.length + 4, 2, 2 + words.length);
    assert.equal([...longLink.sentence].length, SENTENCE_MAX);
    assert.equal(longLink.at, 1);
    assert.equal(marked(longLink), "w".repeat(SENTENCE_MAX - 2));
  });

  test("a pages field's sentence is its label and titles, each row marking its own title", () => {
    const [a, b] = fieldSentences("Factions", ["The Gilded Hand", "The Tide"]);
    assert.deepEqual(a?.full, { sentence: "Factions: The Gilded Hand, The Tide", at: 10, len: 15 });
    assert.equal(marked(b!.full), "The Tide");
    const many = fieldSentences("Leaders", Array.from({ length: 5 }, (_, i) => `${"x".repeat(79)}${i}`));
    for (const [i, s] of many.entries()) {
      assert.ok([...s.full.sentence].length <= SENTENCE_MAX);
      assert.equal(marked(s.full), `${"x".repeat(79)}${i}`);
    }
  });

  test("the budget keeps whole sentences while they fit, then a link's own words as far as they fit, then empty sentences, charging each", () => {
    const links = [
      { words: "Mira", full: { sentence: "Mira met Corin.", at: 0, len: 4 } },
      { words: "Corin Vell", full: { sentence: "Then Corin Vell left the docks.", at: 5, len: 10 } },
      { words: "  Saltmere  ", full: { sentence: "At Saltmere.", at: 3, len: 8 } },
      { words: "Tide", full: { sentence: "The Tide.", at: 4, len: 4 } },
    ];
    const room = utf8Bytes("Mira met Corin.") + utf8Bytes("Corin Vell") + 5;
    const { sentences, left } = chargeSentences(links, room);
    assert.deepEqual(sentences, [links[0]!.full, { sentence: "Corin Vell", at: 0, len: 10 }, { sentence: "Saltm", at: 0, len: 5 }, { sentence: "", at: 0, len: 0 }]);
    assert.equal(left, 0);
    const bytes = sentences.reduce((n, s) => n + utf8Bytes(s.sentence), 0);
    assert.equal(bytes, room, "every stored sentence, the fallbacks included, is charged");
    // A four-byte character never splits.
    assert.deepEqual(chargeSentences([{ words: "\u{1D400}\u{1D400}", full: { sentence: "x".repeat(100), at: 0, len: 1 } }], 7).sentences, [{ sentence: "\u{1D400}", at: 0, len: 2 }]);
    assert.deepEqual(chargeSentences(links, -5).sentences.map((s) => s.sentence), ["", "", "", ""], "nothing left, nothing stored");
  });

  test("astra's 500 mentions of 80 four-byte characters and sol's 500 page links of 300 characters stay within 128 KiB", () => {
    const astra = doc(...Array.from({ length: 500 }, (_, i) => paragraph(text(`${i} `), mention(randomUUID(), "\u{1D400}".repeat(80)))));
    const sol = doc(paragraph(...Array.from({ length: 500 }, (_, i) => text(`${String(i).padStart(3, "0")}${"l".repeat(297)}`, pageLink(randomUUID())))));
    for (const [name, body] of [
      ["astra", astra],
      ["sol", sol],
    ] as const) {
      assert.ok(checkBody(body).ok, `${name}'s body is one the check takes`);
      const links = bodySentences(body);
      assert.equal(links.length, 500);
      const { sentences } = chargeSentences(links, SENTENCES_MAX_BYTES);
      const bytes = sentences.reduce((n, s) => n + utf8Bytes(s.sentence), 0);
      assert.ok(bytes <= SENTENCES_MAX_BYTES, `${name}: ${bytes} bytes`);
      assert.ok(bytes > SENTENCES_MAX_BYTES - 2_000, `${name} uses the budget it has`);
      assert.equal(sentences.at(-1)?.sentence, "", `${name}'s last links get empty sentences`);
    }
  });

  test("a 256 KiB body with 500 links in one paragraph takes its sentences in well under a second", () => {
    const filler = "word ".repeat(80);
    const content = Array.from({ length: 500 }, (_, i) => [text(filler), mention(randomUUID(), `Name ${i}`)]).flat();
    const body = doc(paragraph(...content));
    const checked = checkBody(body);
    assert.ok(checked.ok && checked.bytes > 250_000 && checked.bytes <= 262_144, `about 256 KiB: ${checked.ok ? checked.bytes : JSON.stringify(checked)}`);
    const started = performance.now();
    const links = bodySentences(checked.doc);
    chargeSentences(links, SENTENCES_MAX_BYTES);
    const took = performance.now() - started;
    assert.equal(links.length, 500);
    assert.ok(took < 1_000, `took ${took.toFixed(1)} ms`);
  });

  test("every sentence is well formed, at most 300 code points, and marks a link's words or their start", () => {
    const piece = fc.oneof(fc.constantFrom("Mira. ", "Dr. ", "a ", "\u{1D400}", "!", "   ", "Vel? ", "東京。"), fc.string({ maxLength: 40, unit: "grapheme" }));
    const inline = fc.array(
      fc.oneof(
        piece.filter((t) => t.length > 0).map((t) => text(t.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/gu, " "))),
        fc.tuple(fc.uuid({ version: 4 }), fc.string({ minLength: 1, maxLength: 20 })).map(([h, t]) => mention(h, t.replace(/\p{Cc}/gu, "x") || "x")),
        fc.tuple(fc.uuid({ version: 4 }), fc.array(piece, { minLength: 1, maxLength: 30 })).map(([h, ts]) => text(ts.join("").replace(/\p{Cc}/gu, " ") || "x", pageLink(h))),
      ),
      { maxLength: 30 },
    );
    fc.assert(
      fc.property(fc.array(inline, { minLength: 1, maxLength: 4 }), fc.nat({ max: 3_000 }), (blocks, room) => {
        const body = doc(...blocks.map((b) => paragraph(...b)));
        const links = bodySentences(body);
        for (const link of links) {
          const s = link.full;
          assert.ok(s.sentence.isWellFormed());
          assert.ok([...s.sentence].length <= SENTENCE_MAX);
          assert.ok(s.at >= 0 && s.len >= 0 && s.at + s.len <= s.sentence.length);
          assert.ok(link.words.startsWith(marked(s)), "the marked words are the link's, or their start");
        }
        const charged = chargeSentences(links, room);
        assert.ok(charged.sentences.reduce((n, s) => n + utf8Bytes(s.sentence), 0) <= room);
        for (const s of charged.sentences) assert.ok(s.sentence.isWellFormed() && s.at + s.len <= s.sentence.length);
      }),
      { seed, numRuns: runs ?? 300 },
    );
  });
});
