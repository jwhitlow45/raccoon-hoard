import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { alongInput, alongItems, AUDIENCE_REQUEST_MAX_BYTES, AudienceBody, BASE_MAX, cleanDescription, cleanTitle, CoverBody, FIELDS_MAX, fieldValue, IMAGE_ALT_MAX, isRealDate, keptFields, matchKey, nameKeys, narrows, NewPageBody, pageTitle, pageTitleProblem, PROPERTIES_REQUEST_MAX_BYTES, PropertiesBody, READERS_MAX, TEXT_FIELD_MAX, textFieldProblem, widens, type AlongItem, type AudienceIds } from "./pages.ts";
import { fieldOf, OTHER_NAMES } from "./pageTypes.ts";

/** Titles, names, keys and field values (docs/design/m3-pages.md, section 1, Appendix A and Appendix B, and section 12's Titles and keys and Types and fields rows). */

describe("titles", () => {
  test("take the campaign name's rule, naming which part failed", () => {
    assert.equal(pageTitle("  Cafe\u0301 Noir  "), "Caf\u00e9 Noir");
    assert.equal(pageTitleProblem(""), "empty");
    assert.equal(pageTitleProblem("   "), "empty");
    assert.equal(pageTitleProblem("x".repeat(81)), "long");
    assert.equal(pageTitleProblem("\u{1F409}".repeat(80)), null, "80 code points, 160 UTF-16 units");
    assert.equal(pageTitleProblem("\u3164\u2800"), "blank");
    assert.equal(pageTitleProblem("Vel\u200bNoir"), "characters");
    assert.equal(pageTitleProblem("Vel\ud800"), "characters");
    assert.equal(pageTitleProblem("Vel\u0000"), "characters");
    assert.equal(pageTitle("Mira\nVell"), null);
  });

  test("cleanTitle() turns a pasted line break or tab into a space and drops text direction marks", () => {
    assert.equal(cleanTitle("  Mira\r\nVell\t of\u2028Saltmere "), "Mira Vell of Saltmere");
    assert.equal(cleanTitle("\u202eMira\u200f \u2066Vell\u2069"), "Mira Vell");
    assert.equal(pageTitle(cleanTitle("Mira\nVell")), "Mira Vell");
  });

  test("a new page's body names the title and the type when either fails", () => {
    assert.equal(NewPageBody.safeParse({ type: "person", title: "  Mira  " }).data?.title, "Mira");
    assert.deepEqual(NewPageBody.safeParse({ type: "person", title: "" }).error?.issues[0]?.path, ["title"]);
    assert.deepEqual(NewPageBody.safeParse({ type: "note", title: "Mira" }).error?.issues[0]?.path, ["type"]);
    assert.deepEqual(NewPageBody.safeParse({ type: "person", title: "x".repeat(1_025) }).error?.issues[0]?.path, ["title"]);
  });
});

describe("image descriptions", () => {
  test("are cleaned as a title is and cut to 300 code points, so a pasted description never refuses a save (docs/design/m4b-images.md, section 5.6)", async () => {
    const { checkBody } = await import("./editor/check.ts");
    assert.equal(cleanDescription("  A rusted\nkey\ton a\u2028velvet\u2029cushion\u0000 "), "A rusted key on a velvet cushion");
    assert.equal(cleanDescription("\u200Eright\u202Eto left\u2066"), "rightto left");
    assert.equal(cleanDescription("zero\u200Bwidth \u{1F468}\u200D\u{1F469} half\u200Cjoined"), "zero\u200Bwidth \u{1F468}\u200D\u{1F469} half\u200Cjoined", "a stray U+200B, a ZWJ and a ZWNJ stay");
    assert.equal(cleanDescription("half \uD83D character"), "half \uFFFD character");
    assert.equal([...cleanDescription("\u{1F600}".repeat(400))].length, IMAGE_ALT_MAX);
    assert.equal(cleanDescription(`${"x".repeat(299)} y`), "x".repeat(299), "a cut that ends on a space leaves none");
    for (const raw of ["a\u0085b", "\u{1F600}".repeat(301), "\uDC00", "line\r\nbreak", "\t\t", "x".repeat(1_000)]) {
      const body = { type: "doc", content: [{ type: "image", attrs: { asset: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", alt: cleanDescription(raw) } }] };
      assert.ok(checkBody(body).ok, JSON.stringify(raw));
    }
  });
});

describe("match keys", () => {
  test("are Appendix A's", () => {
    for (const [names, key] of [
      [["Ser Aldr\u00edc", "ser aldric", "SER  ALDRIC", "Ser Aldri\u0301c"], "seraldric"],
      [["Mira's Rest", "Mira\u2019s rest"], "mirasrest"],
      [["Straße", "STRASSE"], "strasse"],
      [["İstanbul"], "istanbul"],
      [["ﬁnn"], "finn"],
      [["Café-Noir"], "cafenoir"],
      [["Ⅻ Legion"], "xiilegion"],
      [["東京"], "東京"],
    ] as const) {
      for (const name of names) assert.equal(matchKey(name), key, name);
    }
  });

  test("a final sigma reads as a sigma, so spacing never changes a Greek name's key", () => {
    assert.equal(matchKey("\u039f\u0394\u039f\u03a3 \u03a4\u0395\u03a3\u03a4"), matchKey("\u039f\u0394\u039f\u03a3\u03a4\u0395\u03a3\u03a4"));
    assert.equal(matchKey("\u03bf\u03b4\u03bf\u03c2"), "\u03bf\u03b4\u03bf\u03c3");
  });

  test("a letter with no case that decomposes to a capital still gives a key in lower case, so a key is its own key", () => {
    assert.equal(matchKey("\u{1D434}ria \u24B7ell"), "ariabell");
    assert.equal(matchKey(matchKey("\u{1D434}ria")), matchKey("\u{1D434}ria"));
  });

  test("a name keeps the key of the whole and of each later word start, apostrophes inside words, at most 16 and none repeated or empty", () => {
    assert.deepEqual(nameKeys("Ser Aldr\u00edc of Vel"), ["seraldricofvel", "aldricofvel", "ofvel", "vel"]);
    assert.deepEqual(nameKeys("Mira\u2019s Rest"), ["mirasrest", "rest"]);
    assert.deepEqual(nameKeys("\u201cThe\u201d Vel"), ["thevel", "vel"]);
    assert.deepEqual(nameKeys("Vel Vel"), ["velvel", "vel"]);
    assert.deepEqual(nameKeys("★ ☆"), []);
    const long = Array.from({ length: 20 }, (_, i) => `w${i}`).join(" ");
    const keys = nameKeys(long);
    assert.equal(keys.length, 16);
    assert.equal(keys[0], matchKey(long));
    assert.equal(keys[15], matchKey(long.slice(long.indexOf("w15"))));
  });
});

describe("field values", () => {
  const status = fieldOf("person", "status")!;
  const number = fieldOf("session", "number")!;
  const date = fieldOf("session", "date")!;
  const text = fieldOf("character", "class")!;
  const names = fieldOf("lore", "other_names")!;
  const pages = fieldOf("faction", "leaders")!;

  test("a text field takes 1 to 200 code points on one line, trimmed and composed", () => {
    assert.equal(fieldValue(text, "  Fighter 5  "), "Fighter 5");
    assert.equal(fieldValue(text, "\u{1F409}".repeat(200)), "\u{1F409}".repeat(200));
    for (const bad of ["", "  ", "x".repeat(201), "a\nb", "a\u2028b", "a\u0000", "a\ud800", 5, null]) assert.equal(fieldValue(text, bad), undefined, JSON.stringify(bad));
    assert.deepEqual([textFieldProblem(""), textFieldProblem("x".repeat(201)), textFieldProblem("a\tb")], ["empty", "long", "characters"]);
  });

  test("a number is whole and within its bounds, a choice one of its keys, a date real", () => {
    assert.deepEqual([fieldValue(number, 0), fieldValue(number, 10_000)], [0, 10_000]);
    for (const bad of [-1, 10_001, 1.5, "1", Number.NaN]) assert.equal(fieldValue(number, bad), undefined, String(bad));
    assert.equal(fieldValue(status, "missing"), "missing");
    for (const bad of ["Dead", "destroyed", "", 1]) assert.equal(fieldValue(status, bad), undefined, String(bad));
    for (const good of ["0001-01-01", "9999-12-31", "2024-02-29", "2000-02-29"]) assert.equal(fieldValue(date, good), good);
    for (const bad of ["0000-01-01", "1900-02-29", "2023-02-29", "2024-04-31", "2024-13-01", "2024-00-10", "24-01-01", "2024-1-01", "2024-01-01T00:00", 20240101]) {
      assert.equal(fieldValue(date, bad), undefined, String(bad));
    }
    assert.equal(isRealDate("2100-02-29"), false);
  });

  test("Other names are 1 to 10 names by the title's rule, and a pages field 1 to its most handles with their text", () => {
    assert.deepEqual(fieldValue(names, ["  Mira ", "Harbormaster"]), ["Mira", "Harbormaster"]);
    for (const bad of [[], ["Mira", ""], Array.from({ length: 11 }, () => "Mira"), "Mira", [5]]) assert.equal(fieldValue(names, bad), undefined, JSON.stringify(bad));
    const handle = { link: "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b", text: "Mira" };
    assert.deepEqual(fieldValue(pages, [handle]), [handle]);
    for (const bad of [[], Array.from({ length: 6 }, () => handle), [{ link: "nope", text: "Mira" }], [{ ...handle, text: "" }], [{ ...handle, link: "8f8a3c1e-2b4d-1e6f-9a0b-1c2d3e4f5a6b" }]]) {
      assert.equal(fieldValue(pages, bad), undefined, JSON.stringify(bad));
    }
  });

  test("a type change keeps each field the new type has with the same kind, targets and a fitting value, and drops the rest", () => {
    const handle = [{ link: "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b", text: "Saltmere" }];
    assert.deepEqual(keptFields("person", "character", { status: "dead", location: handle, factions: handle, other_names: ["Mira"] }), { kept: ["factions", "location", "other_names", "status"], dropped: [] });
    assert.deepEqual(keptFields("person", "place", { status: "dead", location: handle, other_names: ["Mira"] }), { kept: ["other_names"], dropped: ["location", "status"] });
    assert.deepEqual(keptFields("item", "person", { status: "missing", rarity: "rare" }), { kept: ["status"], dropped: ["rarity"] });
    assert.deepEqual(keptFields("item", "place", { status: "destroyed" }), { kept: ["status"], dropped: [] });
    assert.deepEqual(keptFields("session", "lore", { number: 3, date: "2024-01-01" }), { kept: [], dropped: ["date", "number"] });
    assert.deepEqual(keptFields("faction", "handout", { leaders: handle }), { kept: [], dropped: ["leaders"] });
  });

  test("a properties body bounds its fields and keeps Other names to their own key", () => {
    assert.equal(PropertiesBody.safeParse({ fields: { status: "dead", number: 3, date: null } }).success, true);
    assert.deepEqual(PropertiesBody.safeParse({ fields: { other_names: "Mira" } }).error?.issues[0]?.path, ["fields"]);
    assert.deepEqual(PropertiesBody.safeParse({ fields: { Status: "dead" } }).error?.issues[0]?.path, ["fields", "Status"]);
    assert.equal(PropertiesBody.safeParse({ fields: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${"a".repeat(i)}`, null])) }).success, false);
    assert.equal(PropertiesBody.safeParse({ otherNames: Array.from({ length: 11 }, () => "Mira"), otherNamesBase: [] }).success, false);
    // Other names come with the list they were built on, and a base never without them (M4-NAMES-BASE).
    assert.equal(PropertiesBody.safeParse({ otherNames: ["Mira"], otherNamesBase: [] }).success, true);
    assert.deepEqual(PropertiesBody.safeParse({ otherNames: ["Mira"] }).error?.issues[0]?.path, ["otherNamesBase"]);
    assert.deepEqual(PropertiesBody.safeParse({ title: "Mira", otherNamesBase: [] }).error?.issues[0]?.path, ["otherNamesBase"]);
    assert.equal(PropertiesBody.safeParse({ otherNames: [], otherNamesBase: Array.from({ length: 11 }, () => "Mira") }).success, false);
    assert.equal(PropertiesBody.safeParse({ fields: { leaders: [{ pageId: "x" }] } }).success, false);
  });
});

describe("audiences (docs/design/m4-audiences.md, section 5.2)", () => {
  const dms: AudienceIds = { kind: "dms", readers: [] };
  const party: AudienceIds = { kind: "party", readers: [] };
  const chosen = (...readers: string[]): AudienceIds => ({ kind: "chosen", readers: readers.sort() });

  test("a change widens when anyone reads the page who did not, a change of both directions included, and narrows when anyone loses it", () => {
    const cases: Array<[AudienceIds, AudienceIds, boolean, boolean]> = [
      [dms, party, true, false],
      [dms, chosen("b"), true, false],
      [party, dms, false, true],
      [chosen("b"), dms, false, true],
      [chosen("b"), party, true, false],
      // Chosen Players read the party's pages already, so the party to chosen Players widens for no one.
      [party, chosen("b"), false, true],
      [chosen("b"), chosen("b", "c"), true, false],
      [chosen("b", "c"), chosen("b"), false, true],
      // Bree to Corin does both, which counts as a widening.
      [chosen("b"), chosen("c"), true, true],
      [dms, dms, false, false],
      [party, party, false, false],
      [chosen("b", "c"), chosen("b", "c"), false, false],
    ];
    for (const [from, to, wider, narrower] of cases) {
      assert.equal(widens(from, to), wider, `${JSON.stringify(from)} to ${JSON.stringify(to)} widens`);
      assert.equal(narrows(from, to), narrower, `${JSON.stringify(from)} to ${JSON.stringify(to)} narrows`);
    }
  });

  test("the route's body names chosen Players with chosen alone, at least one and at most 500, as IDs in any case", () => {
    const id = "0F8FAD5B-D9CB-469F-A165-70867728950E";
    assert.deepEqual(AudienceBody.parse({ audience: "chosen", readers: [id] }), { audience: "chosen", readers: [id.toLowerCase()] });
    assert.deepEqual(AudienceBody.parse({ audience: "party" }), { audience: "party" });
    assert.deepEqual(AudienceBody.parse({ audience: "dms", readers: [] }), { audience: "dms", readers: [] });
    for (const body of [{}, { audience: "author" }, { audience: "chosen" }, { audience: "chosen", readers: [] }, { audience: "party", readers: [id] }, { audience: "chosen", readers: ["no"] }, { audience: "chosen", readers: Array(501).fill(id) }]) {
      assert.equal(AudienceBody.safeParse(body).success, false, JSON.stringify(body).slice(0, 80));
    }
    assert.equal(AudienceBody.safeParse({ audience: "chosen", readers: Array(500).fill(id) }).success, true);
  });

  test("what goes along names each player once and each item's readers by their places, and reads back as it was", () => {
    const [bree, corin, secret] = ["0f8fad5b-d9cb-469f-a165-70867728950e", "7c9e6679-7425-40de-944b-e07fc1f90ae7", "3f2c1b0a-9d8e-4c7b-a6f5-e4d3c2b1a098"];
    const items: AlongItem[] = [
      { item: { kind: "secret", id: secret }, from: { kind: "chosen", readers: [corin] } },
      { item: { kind: "title" }, from: { kind: "party", readers: [] }, valueAt: "1.000000" },
      { item: { kind: "field", key: "status" }, from: { kind: "chosen", readers: [bree, corin] }, valueAt: "2.000000" },
    ];
    const along = alongInput(items);
    assert.deepEqual([along.players, along.items.map((it) => it.from.readers)], [[bree, corin], [[1], [], [0, 1]]]);
    assert.deepEqual(alongItems(AudienceBody.parse({ audience: "party", along }).along!), items);
    for (const reader of [2, -1, 0.5, "0"]) {
      const body = { audience: "party", along: { players: [bree, corin], items: [{ item: { kind: "title" }, from: { kind: "chosen", readers: [reader] } }] } };
      assert.equal(AudienceBody.safeParse(body).success, false, `a reader at ${reader}`);
    }
  });

  test("a share of a page at every cap, each item set by name for every Player of the largest campaign, fits its request", () => {
    const uuid = (n: number) => `0f8fad5b-d9cb-469f-a165-${String(n).padStart(12, "0")}`;
    const everyone = Array.from({ length: READERS_MAX }, (_, i) => uuid(i));
    const [from, valueAt] = [{ kind: "chosen" as const, readers: everyone }, `${"9".repeat(12)}.000000`];
    const along = alongInput([
      ...Array.from({ length: 100 }, (_, i) => ({ item: { kind: "secret" as const, id: uuid(1_000 + i) }, from })),
      { item: { kind: "title" }, from, valueAt },
      ...Array.from({ length: FIELDS_MAX }, () => ({ item: { kind: "field" as const, key: "k".repeat(32) }, from, valueAt })),
    ]);
    const body = { audience: "chosen", readers: everyone, from, along };
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= AUDIENCE_REQUEST_MAX_BYTES, `${Buffer.byteLength(JSON.stringify(body))} bytes`);
    assert.equal(AudienceBody.safeParse(body).success, true);
  });
});

test("a write of every field and the real name at every cap, each typed for every Player of the largest campaign and over the most texts, fits its request", () => {
  const everyone = Array.from({ length: READERS_MAX }, (_, i) => `0f8fad5b-d9cb-469f-a165-${String(i).padStart(12, "0")}`);
  // Four bytes each, the most a letter takes.
  const text = "🗝".repeat(TEXT_FIELD_MAX);
  const names = Array.from({ length: 10 }, (_, i) => `${i}${"🗝".repeat(79)}`);
  const keys = Array.from({ length: FIELDS_MAX }, (_, i) => `${"k".repeat(31)}${String.fromCharCode(97 + i)}`);
  const by = <T>(of: readonly string[], value: T) => Object.fromEntries(of.map((key) => [key, value]));
  const [parts, fields] = [["title", OTHER_NAMES, ...keys.slice(1)], [OTHER_NAMES, ...keys.slice(1)]];
  const body = {
    title: "🗝".repeat(80),
    sawAlias: true,
    otherNames: names,
    otherNamesBase: names,
    fields: by(keys, text),
    trueValues: { ...by(fields, text), [OTHER_NAMES]: names },
    trueNamesBase: names,
    saw: by(parts, { kind: "chosen", readers: everyone }),
    base: by(parts, Array.from({ length: BASE_MAX }, () => text)),
  };
  const bytes = Buffer.byteLength(JSON.stringify(body));
  assert.ok(bytes <= PROPERTIES_REQUEST_MAX_BYTES, `${bytes} bytes`);
  const parsed = PropertiesBody.safeParse(body);
  assert.equal(parsed.success, true, parsed.error?.message);
});

describe("the cover route's body (docs/design/m4b-covers.md, sections 1 and 5.1)", () => {
  const image = "3f2c1b0a-9d8e-4c7b-a6f5-e4d3c2b1a098";
  const parsed = (cover: unknown) => CoverBody.safeParse({ cover });

  test("takes an image by its lower-case version 4 ID, a point from 0 to 1 rounded to 4 places, and a description, or null", () => {
    assert.deepEqual(CoverBody.parse({ cover: { image, x: 0.123456, y: 0.99996, description: "Mira at the docks" } }), { cover: { image, x: 0.1235, y: 1, description: "Mira at the docks" } });
    assert.deepEqual(CoverBody.parse({ cover: { image, x: 0, y: 1, description: "" } }), { cover: { image, x: 0, y: 1, description: "" } }, "the edges, and a decorative cover");
    assert.deepEqual(CoverBody.parse({ cover: null }), { cover: null });
  });

  test("refuses a point outside 0 to 1, an ID that is no lower-case version 4 UUID, and no cover at all", () => {
    for (const cover of [
      { image, x: -0.0001, y: 0.5, description: "" },
      { image, x: 0.5, y: 1.0001, description: "" },
      { image, x: "0.5", y: 0.5, description: "" },
      { image, x: Number.NaN, y: 0.5, description: "" },
      { image: image.toUpperCase(), x: 0.5, y: 0.5, description: "" },
      { image: "3f2c1b0a-9d8e-1c7b-a6f5-e4d3c2b1a098", x: 0.5, y: 0.5, description: "" },
      { image: "not-an-id", x: 0.5, y: 0.5, description: "" },
      { x: 0.5, y: 0.5, description: "" },
      { image, x: 0.5, y: 0.5 },
      undefined,
    ]) {
      assert.equal(parsed(cover).success, false, JSON.stringify(cover));
    }
  });

  test("refuses a description an image node's alt would refuse, and keeps one it would keep as sent", () => {
    for (const description of ["x".repeat(IMAGE_ALT_MAX + 1), "🗝".repeat(IMAGE_ALT_MAX + 1), "a\u0007b", "line\nbreak", "a\u2028b", "a\u2029b", "nul\u0000", "half \ud83d"]) {
      assert.equal(parsed({ image, x: 0.5, y: 0.5, description }).success, false, JSON.stringify(description));
    }
    for (const description of ["👩‍👩‍👧 a family", "a\u200cb", "a\u200bb", "\u200eLTR", "x".repeat(IMAGE_ALT_MAX), "🗝".repeat(IMAGE_ALT_MAX)]) {
      const out = parsed({ image, x: 0.5, y: 0.5, description });
      assert.ok(out.success, JSON.stringify(description));
      assert.equal(out.data.cover?.description, description);
    }
  });
});
