import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import { checkBody } from "#shared/editor/check.ts";
import { SENTENCE_MAX, SENTENCE_MAX_BYTES } from "#shared/pages.ts";
import { viewerSentence } from "./labels.ts";
import { bodySentences, cutAround, fieldSentences, segmentSentences, utf8Bytes, type Segment } from "./sentences.ts";

/**
 * Each link's sentence for Linked from (docs/design/m3-pages.md, section
 * 5.7, and section 12's Sentences row): one segmentation per block, the
 * joins under 80 code points, the cut around the link to 300 code points
 * and 256 bytes, a cut sentence keeping the marks of the mentions it
 * holds whole and none of one it splits (M4C4-SOL-05), every sentence its own
 * block's alone, a link's words whole as its viewer reads them over the
 * names in it, the bodies astra and sol built past the old 128 KiB
 * allowance kept within it by the bound on each row, and a 256 KiB body
 * with 500 links in one paragraph inside a time bound.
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

  test("a sentence past 256 bytes is cut around its link with an ellipsis of 3 bytes at each cut end, counting bytes and code points, never halving a pair", () => {
    const astral = "\u{1D400}";
    const long = astral.repeat(400) + "LINK" + "y".repeat(400);
    const cut = cutAround(long, 0, long.length, astral.length * 400, astral.length * 400 + 4);
    assert.equal(utf8Bytes(cut.sentence), SENTENCE_MAX_BYTES, "four-byte characters before, one-byte ones after, by turns, to the byte");
    assert.ok(cut.sentence.startsWith("…") && cut.sentence.endsWith("…"));
    assert.equal(marked(cut), "LINK");
    assert.ok(cut.sentence.isWellFormed());
    const atStart = cutAround(long, 0, long.length, 0, astral.length);
    assert.ok(!atStart.sentence.startsWith("…") && atStart.sentence.endsWith("…"));
    assert.ok(utf8Bytes(atStart.sentence) <= SENTENCE_MAX_BYTES && utf8Bytes(atStart.sentence) > SENTENCE_MAX_BYTES - 4);
    assert.ok(atStart.sentence.isWellFormed());
    // Plain text past 256 bytes but within 300 code points is cut too, the bytes deciding.
    const plain = `${"a".repeat(140)}LINK${"b".repeat(140)}`;
    const bytesCut = cutAround(plain, 0, plain.length, 140, 144);
    assert.equal(utf8Bytes(bytesCut.sentence), SENTENCE_MAX_BYTES);
    assert.equal([...bytesCut.sentence].length, SENTENCE_MAX_BYTES - 4, "each ellipsis is one code point and three bytes");
    assert.equal(marked(bytesCut), "LINK");
    // Text of three-byte characters keeps about 85 of them.
    const cjk = "東".repeat(200) + "京";
    const cjkCut = cutAround(cjk, 0, cjk.length, 200, 201);
    assert.ok(utf8Bytes(cjkCut.sentence) <= SENTENCE_MAX_BYTES && [...cjkCut.sentence].length === 85, cjkCut.sentence);
    assert.equal(marked(cjkCut), "京");
    // A link longer than a sentence keeps its start.
    const words = "w".repeat(500);
    const longLink = cutAround(`a ${words} b`, 0, words.length + 4, 2, 2 + words.length);
    assert.equal(utf8Bytes(longLink.sentence), SENTENCE_MAX_BYTES);
    assert.equal(longLink.at, 1);
    assert.equal(marked(longLink), "w".repeat(SENTENCE_MAX_BYTES - 6));
    // A whole sentence of 256 bytes stays whole, with no ellipsis.
    const exact = `${"a".repeat(126)}LINK${"b".repeat(126)}`;
    assert.deepEqual(cutAround(exact, 0, exact.length, 126, 130), { sentence: exact, at: 126, len: 4 });
  });

  test("a sentence keeps the marks of the other mentions it holds whole, cut or not, and none of one the cut splits (M4C4-SOL-05)", () => {
    const [own, other, split] = [randomUUID(), randomUUID(), randomUUID()];
    const short = bodySentences(doc(paragraph(text("Mira met "), mention(own, "Corin"), text(" and "), mention(other, "Bree"), text(" at the docks."))));
    assert.deepEqual(short[0]!.marks, [[other, 19, 4]]);
    // Cut at its end only: Bree's name stands whole where it stood.
    const long = bodySentences(doc(paragraph(text("Mira met "), mention(own, "Corin"), text(" and "), mention(other, "Bree"), text(` at the docks${", by the water".repeat(20)}.`))));
    assert.ok(utf8Bytes(long[0]!.full.sentence) <= SENTENCE_MAX_BYTES && long[0]!.full.sentence.endsWith("…"));
    assert.deepEqual(long[0]!.marks, [[other, 19, 4]], "a cut sentence keeps Bree's mark, since her name stands whole in it");
    // Cut at both ends, the head's "…" moving each mark one on, while a mention the cut splits at the tail has none.
    const both = bodySentences(doc(paragraph(text(`${"Far away, ".repeat(20)}Mira met `), mention(own, "Corin"), text(" and "), mention(other, "Bree"), text(` ${"by the water ".repeat(7)}`), mention(split, "Saltmere of the long harbor road"), text(` and ${"on and on ".repeat(20)}.`))));
    const cut = both[0]!.full.sentence;
    assert.ok(cut.startsWith("…") && cut.endsWith("…") && utf8Bytes(cut) <= SENTENCE_MAX_BYTES, cut);
    assert.ok(!cut.includes("Saltmere of the long harbor road") && cut.includes("Saltmere"), "the cut splits the third mention");
    assert.deepEqual(both[0]!.marks, [[other, cut.indexOf("Bree"), 4]], "Bree's mark, and none for the mention the cut splits, which keeps its stored label");
    const [whole, cutField, cutKeeps] = [
      fieldSentences("Factions", ["The Gilded Hand", "The Tide"], [own, other]),
      fieldSentences("Factions", ["The Gilded Hand", "x".repeat(250)], [own, other]),
      fieldSentences("Factions", ["The Gilded Hand", "The Tide", "x".repeat(250)], [own, other, split]),
    ];
    assert.deepEqual(whole[0]!.marks, [[other, 27, 8]]);
    assert.deepEqual(cutField[0]!.marks, [], "the cut splits the other entry");
    assert.ok(cutKeeps[0]!.full.sentence.endsWith("…"));
    assert.deepEqual(cutKeeps[0]!.marks, [[other, 27, 8]], "a cut field sentence keeps the entry it holds whole");
  });

  test("a pages field's sentence is its label and titles, each row marking its own title", () => {
    const [a, b] = fieldSentences("Factions", ["The Gilded Hand", "The Tide"]);
    assert.deepEqual(a?.full, { sentence: "Factions: The Gilded Hand, The Tide", at: 10, len: 15 });
    assert.equal(marked(b!.full), "The Tide");
    const many = fieldSentences("Leaders", Array.from({ length: 5 }, (_, i) => `${"x".repeat(79)}${i}`));
    for (const [i, s] of many.entries()) {
      assert.ok([...s.full.sentence].length <= SENTENCE_MAX && utf8Bytes(s.full.sentence) <= SENTENCE_MAX_BYTES);
      assert.equal(marked(s.full), `${"x".repeat(79)}${i}`);
    }
  });

  test("astra's 500 mentions of 80 four-byte characters and sol's 500 page links of 300 characters stay within 128 KiB, each row within its own 256 bytes", () => {
    const astra = doc(...Array.from({ length: 500 }, (_, i) => paragraph(text(`${i} `), mention(randomUUID(), "\u{1D400}".repeat(80)))));
    const sol = doc(paragraph(...Array.from({ length: 500 }, (_, i) => text(`${String(i).padStart(3, "0")}${"l".repeat(297)}`, pageLink(randomUUID())))));
    for (const [name, body] of [
      ["astra", astra],
      ["sol", sol],
    ] as const) {
      assert.ok(checkBody(body).ok, `${name}'s body is one the check takes`);
      const links = bodySentences(body);
      assert.equal(links.length, 500);
      for (const l of links) assert.ok(utf8Bytes(l.full.sentence) <= SENTENCE_MAX_BYTES, `${name}: ${utf8Bytes(l.full.sentence)} bytes`);
      const bytes = links.reduce((n, l) => n + utf8Bytes(l.full.sentence), 0);
      assert.ok(bytes <= 128 * 1024, `${name}: ${bytes} bytes`);
      assert.ok(links.every((l) => marked(l.full).length > 0), `${name}: every link keeps its own words, the last ones too`);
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
    const took = performance.now() - started;
    assert.equal(links.length, 500);
    assert.ok(took < 1_000, `took ${took.toFixed(1)} ms`);
  });

  test("every sentence is well formed, at most 300 code points and 256 bytes, marks a link's words or their start, keeps marks only whole, and is its own block's alone", () => {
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
      fc.property(fc.array(inline, { minLength: 1, maxLength: 4 }), (blocks) => {
        const body = doc(...blocks.map((b) => paragraph(...b)));
        const links = bodySentences(body);
        const texts = new Map<string, Set<string>>();
        for (const node of blocks.flat() as Array<{ type: string; attrs?: { link: string; text: string } }>) {
          if (node.type === "pageMention") texts.set(node.attrs!.link, (texts.get(node.attrs!.link) ?? new Set()).add(node.attrs!.text));
        }
        const handles = links.map((l) => l.handle);
        for (const link of links) {
          const s = link.full;
          assert.ok(s.sentence.isWellFormed());
          assert.ok([...s.sentence].length <= SENTENCE_MAX);
          assert.ok(utf8Bytes(s.sentence) <= SENTENCE_MAX_BYTES);
          assert.ok(s.at >= 0 && s.len >= 0 && s.at + s.len <= s.sentence.length);
          assert.ok(link.words.startsWith(marked(s)), "the marked words are the link's, or their start");
          // Each mark, cut sentence or not, places another mention's whole stored text, clear of the link's own words,
          // since each link here is one text of its own.
          for (const [handle, at, length] of link.marks) {
            assert.ok(handle !== link.handle && at >= 0 && at + length <= s.sentence.length, "a mark inside the sentence");
            assert.ok(at + length <= s.at || at >= s.at + s.len, "clear of the link's words");
            assert.ok(texts.get(handle)?.has(s.sentence.slice(at, at + length)), "a mention's whole text");
          }
        }
        // A link's sentence and marks are its own block's alone: the same with every other block gone.
        blocks.forEach((b, i) => {
          for (const alone of bodySentences(doc(paragraph(...b)))) {
            if (handles.indexOf(alone.handle) !== handles.lastIndexOf(alone.handle)) continue;
            const inBody = links.find((l) => l.handle === alone.handle);
            if (inBody === undefined) continue;
            const firstBlock = blocks.findIndex((other) => bodySentences(doc(paragraph(...other))).some((l) => l.handle === alone.handle));
            if (firstBlock !== i) continue;
            assert.deepEqual([inBody.full, inBody.marks], [alone.full, alone.marks]);
          }
        });
      }),
      { seed, numRuns: runs ?? 300 },
    );
  });

  test("a page link's marked words are the whole link's as its viewer reads them, each name in it by the title they read, over names and line breaks to its last words (D-261225-27, D-261206-35)", () => {
    type Piece = { words: string; name: string | null; link: string | null };
    const [a, b] = [randomUUID(), randomUUID()];
    const names = Array.from({ length: 4 }, () => randomUUID());
    const words = fc.constantFrom("the old ", " gate", "docks", " ", "Dr. ", "ends. ", "東京。", "\u{1D400} ");
    const piece: fc.Arbitrary<Piece> = fc.oneof(
      { weight: 2, arbitrary: words.map((w) => ({ words: w, name: null, link: null })) },
      { weight: 5, arbitrary: fc.tuple(words, fc.constantFrom(a, a, a, b)).map(([w, link]) => ({ words: w, name: null, link })) },
      // A body saved before names and line breaks lost their marks can hold one with the link's.
      { weight: 4, arbitrary: fc.tuple(fc.constantFrom("Bree", "Mira Vell", "東"), fc.constantFrom(...names), fc.constantFrom(null, null, null, a)).map(([w, name, link]) => ({ words: w, name, link })) },
      { weight: 2, arbitrary: fc.constantFrom(null, null, null, a).map((link) => ({ words: "\n", name: null, link })) },
    );
    const node = ({ words: w, name, link }: Piece) => ({ ...(name !== null ? mention(name, w) : w === "\n" ? { type: "hardBreak" } : text(w)), ...(link === null ? {} : { marks: pageLink(link) }) });
    const titled = fc.dictionary(fc.constantFrom(...names), fc.constantFrom("The Harbormaster", "V", "\u{1D400}ria"));
    let over = 0;
    fc.assert(
      fc.property(fc.array(piece, { minLength: 1, maxLength: 12 }), titled, (line, titles) => {
        const read = (p: Piece) => (p.name !== null && Object.hasOwn(titles, p.name) ? titles[p.name]! : p.words === "\n" ? " " : p.words);
        const links = bodySentences(doc(paragraph(...line.map(node))));
        fc.pre(utf8Bytes(line.map((p) => p.words).join("")) <= SENTENCE_MAX_BYTES);
        for (const handle of [a, b]) {
          const first = line.findIndex((p) => p.link === handle);
          const link = links.find((l) => l.handle === handle);
          assert.equal(link !== undefined, first >= 0);
          if (link === undefined) continue;
          // The first thing after the link's start that is no name, no line break and no part of the link ends it.
          const stop = line.findIndex((p, i) => i > first && p.link !== handle && (p.link !== null || (p.name === null && p.words !== "\n")));
          const run = line.slice(first, stop < 0 ? line.length : stop);
          const whole = run.slice(0, run.findLastIndex((p) => p.link === handle) + 1);
          if (whole.some((p) => p.name !== null && p.link === null)) over++;
          const seen = viewerSentence({ text: link.full.sentence, at: link.full.at, length: link.full.len }, null, link.marks, new Map(Object.entries(titles)));
          assert.equal(seen.text.slice(seen.at, seen.at + seen.length), whole.map(read).join(""));
          assert.ok(line.map(read).join("").includes(seen.text), "and the sentence is the line's, as they read it");
        }
      }),
      { seed, numRuns: runs ?? 1_000 },
    );
    assert.ok(over > 0, "some links went on over a name");
  });

  test("a mention's words become its viewer's title whole, and a mark that reaches past a link's words, or into words replaced whole, is left alone", () => {
    const h = randomUUID();
    const titles = new Map([[h, "The Harbormaster"]]);
    const read = (at: number, length: number, own: string | null) => {
      const seen = viewerSentence({ text: "Ask the old Bree gate.", at, length }, own, [[h, 12, 4]], titles);
      return [seen.text, seen.text.slice(seen.at, seen.at + seen.length)];
    };
    assert.deepEqual(read(4, 17, null), ["Ask the old The Harbormaster gate.", "the old The Harbormaster gate"]);
    assert.deepEqual(read(4, 10, null), ["Ask the old Bree gate.", "the old Br"]);
    assert.deepEqual(read(14, 7, null), ["Ask the old Bree gate.", "ee gate"]);
    assert.deepEqual(read(17, 4, null), ["Ask the old The Harbormaster gate.", "gate"]);
    assert.deepEqual(read(4, 8, null), ["Ask the old The Harbormaster gate.", "the old "]);
    assert.deepEqual(read(4, 17, "Corvin"), ["Ask Corvin.", "Corvin"]);
  });
});
