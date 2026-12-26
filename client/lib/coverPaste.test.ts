import assert from "node:assert/strict";
import { test } from "node:test";
import { coverPaste, firstImageTag } from "./coverPaste.ts";
import { IMAGE_WORDS } from "./imageWords.ts";

/*
 * A paste into **Add a cover** (docs/design/m4b-covers.md, sections 5.1 and
 * 8): Hoard's own copy of an image of this page's campaign and budget is
 * that image again, a copy from another budget or campaign and a `data:`
 * picture are uploaded again, an image file is uploaded, an outside
 * address is fetched while the server fetches images by address and adds
 * nothing otherwise, with the editor's words, as anything else does, and a
 * decoration is no picture (docs/design/m4b-images.md, section 5.5). The
 * sheet reads the first `img` tag's attributes as text, since only
 * ProseMirror may parse pasted HTML under the page's Trusted Types.
 */

const CAMPAIGN = "6f1b8f0e-8d1c-4b7a-9a52-3c1f4e2d7a10";
const OTHER = "7a1b8f0e-8d1c-4b7a-9a52-3c1f4e2d7a10";
const IMAGE = "0b6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a11";
const ME = "2c6d2f0e-1d1c-4b7a-8a52-3c1f4e2d7a13";
const here = { campaign: CAMPAIGN, budget: "dms", fetches: false };
const copied = (campaign: string, owner: string, alt = "The gate &amp; its &quot;keys&quot;") => `<meta charset="utf-8"><p>Before</p><img data-hoard-image="${IMAGE.toUpperCase()}" data-hoard-campaign="${campaign}" data-hoard-owner="${owner}" alt="${alt}"><img data-hoard-image="ignored">`;
const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "gate.png", { type: "image/png" });

test("Hoard's own copy of an image of this campaign and budget is that image again, by its ID, with its description", () => {
  assert.deepEqual(coverPaste({ files: [], html: copied(CAMPAIGN, "dms") }, here), { kind: "image", id: IMAGE, alt: 'The gate & its "keys"' });
});

test("a copy from another budget or another campaign is read from its address there and uploaded again", () => {
  assert.deepEqual(coverPaste({ files: [], html: copied(CAMPAIGN, ME) }, here), { kind: "upload", source: { kind: "copy", campaign: CAMPAIGN, id: IMAGE }, alt: 'The gate & its "keys"' });
  assert.deepEqual(coverPaste({ files: [], html: copied(OTHER, "dms") }, here), { kind: "upload", source: { kind: "copy", campaign: OTHER, id: IMAGE }, alt: 'The gate & its "keys"' });
  assert.equal(coverPaste({ files: [], html: copied(CAMPAIGN, ME) }, { campaign: CAMPAIGN, budget: ME, fetches: false })?.kind, "image", "a Player's own copy on their own page");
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

test("an outside address is fetched while the server fetches images by address, with its own description, and an emoji or a small icon is no picture", () => {
  const on = { ...here, fetches: true };
  assert.deepEqual(coverPaste({ files: [], html: '<p>See</p><img src="https://pictures.example.com/gate.png" alt="The &amp; gate">' }, on), { kind: "upload", source: { kind: "address", address: "https://pictures.example.com/gate.png" }, alt: "The & gate" });
  assert.deepEqual(coverPaste({ files: [], html: "<img src='https://example.com/gate.png' alt=x>" }, here), { kind: "refused", words: IMAGE_WORDS.someDropped }, "dropped while off");
  assert.deepEqual(coverPaste({ files: [], html: '<img src="http://example.com/gate.png">' }, on), { kind: "refused", words: IMAGE_WORDS.someDropped }, "only an https: address");
  assert.equal(coverPaste({ files: [], html: '<img class="emoji" alt=":wave:" src="https://cdn.example.com/w.png">' }, on), null);
  assert.equal(coverPaste({ files: [], html: '<img width="16" alt="Info" src="https://w.example.org/i.png">' }, on), null);
  // An image file beside an emoji is still the file.
  assert.equal(coverPaste({ files: [png], html: '<img class="emoji" alt=":wave:" src="https://cdn.example.com/w.png">' }, on)?.kind, "upload");
});

test("a picture after an emoji or a small avatar is the cover, as the editor skips them (D-261212-6, M4B4-FABLE-3)", () => {
  const on = { ...here, fetches: true };
  const picture = '<img src="https://pictures.example.com/mira.png" alt="Mira at the helm">';
  const fetched = { kind: "upload", source: { kind: "address", address: "https://pictures.example.com/mira.png" }, alt: "Mira at the helm" };
  assert.deepEqual(coverPaste({ files: [], html: `<p>Hi <img class="emoji" alt=":wave:" src="https://cdn.example.com/w.png"></p>${picture}` }, on), fetched, "after an emoji");
  assert.deepEqual(coverPaste({ files: [], html: `<img width="40" height="40" alt="Bree" src="https://chat.example.com/bree.png"><p>Bree</p>${picture}` }, on), fetched, "after a 40 px avatar");
  assert.equal(coverPaste({ files: [], html: '<img width="40" alt="Bree" src="https://chat.example.com/bree.png"><img class="emoji" alt=":wave:">' }, on), null, "decorations alone are no picture");
  assert.equal(firstImageTag('<img width="40" alt="Bree"><img alt="Mira">')?.getAttribute("alt"), "Bree", "the first tag is still the first tag");
  // The next tag is read where the last one ended, so an `<img` inside a quoted value is no tag, as a parser reads it.
  assert.equal(coverPaste({ files: [], html: `<img width="16" alt="<img src='https://pictures.example.com/x.png'>">` }, on), null);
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

test("&nbsp; reads as the no-break space a browser wrote it for, and a tag is an img only when whitespace, / or > follows img", () => {
  assert.equal(firstImageTag('<img alt="Mira&nbsp;Vell">')?.getAttribute("alt"), "Mira Vell");
  assert.equal(firstImageTag("<img-x alt=x>"), null);
  assert.equal(firstImageTag("<img-x alt=x><img alt=y>")?.getAttribute("alt"), "y", "the first real img tag counts");
  assert.equal(firstImageTag('<IMG/alt="slash">')?.getAttribute("alt"), "slash");
  assert.equal(firstImageTag("<img\nalt=line>")?.getAttribute("alt"), "line");
  assert.equal(firstImageTag("<img>")?.getAttribute("alt"), null);
});

test("a tag the paste never closes, or a quoted value it never ends, reads as no picture", () => {
  assert.equal(firstImageTag('<img alt="open'), null);
  assert.equal(firstImageTag("<img alt='open"), null);
  assert.equal(firstImageTag("<img src=a"), null);
  assert.equal(firstImageTag('<img alt="a > b" src=x'), null, "a > inside quotes ends nothing");
});

test("a paste full of unclosed img tags, or of decorations, is read in one pass, in linear time (COV2-OPUS-5)", () => {
  for (const unit of ['<img "', "<img x='", "<img ", "<img x=", "<img a b ", '<img width="1">', '<img class="emoji" alt=":x:">']) {
    const hostile = unit.repeat(Math.ceil(262_144 / unit.length));
    const start = process.cpuUsage();
    firstImageTag(hostile);
    coverPaste({ files: [], html: hostile }, here);
    const spent = process.cpuUsage(start);
    const took = (spent.user + spent.system) / 1_000;
    // The old pattern took seconds on 256 KB of these. One pass takes a few milliseconds, so the bound is generous. The
    // processor's time and not the clock's, which goes on while a busy machine runs something else.
    assert.ok(took < 250, `${JSON.stringify(unit)} × ${hostile.length / unit.length}: ${took.toFixed(1)} ms`);
  }
});
