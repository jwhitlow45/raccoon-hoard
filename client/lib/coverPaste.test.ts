import assert from "node:assert/strict";
import { test } from "node:test";
import { coverPaste, firstImageTag } from "./coverPaste.ts";
import { IMAGE_WORDS } from "./imageWords.ts";

/*
 * A paste into **Add a cover** (docs/design/m4b-covers.md, sections 5.1 and
 * 8): Hoard's own copy of an image of this page's campaign and budget is
 * that image again, a copy from another budget or campaign and a `data:`
 * picture are uploaded again, an image file is uploaded, and an outside
 * address or anything else adds nothing, with the editor's words. The
 * sheet reads the first `img` tag's attributes as text, since only
 * ProseMirror may parse pasted HTML under the page's Trusted Types.
 */

const CAMPAIGN = "6f1b8f0e-8d1c-4b7a-9a52-3c1f4e2d7a10";
const OTHER = "7a1b8f0e-8d1c-4b7a-9a52-3c1f4e2d7a10";
const IMAGE = "0b6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a11";
const ME = "2c6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a13";
const here = { campaign: CAMPAIGN, budget: "dms" };
const copied = (campaign: string, owner: string, alt = "The gate &amp; its &quot;keys&quot;") => `<meta charset="utf-8"><p>Before</p><img data-hoard-image="${IMAGE.toUpperCase()}" data-hoard-campaign="${campaign}" data-hoard-owner="${owner}" alt="${alt}"><img data-hoard-image="ignored">`;
const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "gate.png", { type: "image/png" });

test("Hoard's own copy of an image of this campaign and budget is that image again, by its ID, with its description", () => {
  assert.deepEqual(coverPaste({ files: [], html: copied(CAMPAIGN, "dms") }, here), { kind: "image", id: IMAGE, alt: 'The gate & its "keys"' });
});

test("a copy from another budget or another campaign is read from its address there and uploaded again", () => {
  assert.deepEqual(coverPaste({ files: [], html: copied(CAMPAIGN, ME) }, here), { kind: "upload", source: { kind: "copy", campaign: CAMPAIGN, id: IMAGE }, alt: 'The gate & its "keys"' });
  assert.deepEqual(coverPaste({ files: [], html: copied(OTHER, "dms") }, here), { kind: "upload", source: { kind: "copy", campaign: OTHER, id: IMAGE }, alt: 'The gate & its "keys"' });
  assert.equal(coverPaste({ files: [], html: copied(CAMPAIGN, ME) }, { campaign: CAMPAIGN, budget: ME })?.kind, "image", "a Player's own copy on their own page");
});

test("Hoard's copy wins over a file beside it, and an image file is uploaded, while a file that is no image says so", () => {
  assert.equal(coverPaste({ files: [png], html: copied(CAMPAIGN, "dms") }, here)?.kind, "image");
  assert.deepEqual(coverPaste({ files: [png], html: '<img src="https://example.com/gate.png">' }, here), { kind: "upload", source: { kind: "file", file: png }, alt: "" });
  const text = new File(["hello"], "notes.txt", { type: "text/plain" });
  assert.deepEqual(coverPaste({ files: [text], html: "" }, here), { kind: "refused", words: IMAGE_WORDS.notImage });
  const svg = new File(["<svg/>"], "x.svg", { type: "image/svg+xml" });
  assert.deepEqual(coverPaste({ files: [svg], html: "" }, here), { kind: "refused", words: IMAGE_WORDS.svg });
});

test("a data: picture is uploaded from its bytes, and an outside address or any other src adds nothing, with words", () => {
  const data = coverPaste({ files: [], html: '<img alt="Dot" src="data:image/png;base64,iVBORw0KGgo=">' }, here);
  assert.equal(data?.kind, "upload");
  assert.equal(data?.kind === "upload" && data.source.kind, "data");
  assert.deepEqual(coverPaste({ files: [], html: "<img src='https://example.com/gate.png' alt=x>" }, here), { kind: "refused", words: IMAGE_WORDS.someDropped });
  assert.deepEqual(coverPaste({ files: [], html: '<img src="javascript:alert(1)">' }, here), { kind: "refused", words: IMAGE_WORDS.someDropped });
  assert.equal(coverPaste({ files: [], html: "<p>Only words</p>" }, here), null);
  assert.equal(coverPaste({ files: [], html: "" }, here), null);
});

test("the img tag's attributes read as a parser reads them: quoted either way or bare, references decoded, the first of a repeat kept, a > inside quotes kept", () => {
  const tag = firstImageTag(`<IMG ALT='a > b' data-x=bare data-x="second" src="s&#x41;&#66;" data-hoard-owner="dms">`);
  assert.ok(tag !== null);
  assert.equal(tag.getAttribute("alt"), "a > b");
  assert.equal(tag.getAttribute("data-x"), "bare");
  assert.equal(tag.getAttribute("src"), "sAB");
  assert.equal(tag.getAttribute("missing"), null);
  assert.equal(firstImageTag("<imgx src=a>"), null, "only an img tag");
});
