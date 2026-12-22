import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { runSettings } from "#core/testing/property.ts";
import { checkBody } from "#shared/editor/check.ts";
import { pageTitleProblem } from "#shared/pages.ts";
import { buildCopy, copyTitle, renewHandles } from "./duplicate.ts";
import { linkKey } from "./project.ts";

/*
 * The copy's title, its handles and its rows (docs/design/m4-audiences.md,
 * section 5.6). server/http/duplicate.itest.ts and
 * server/pages/duplicate.prop.itest.ts check them through the database.
 */

const { seed, runs } = runSettings(process.env);

test("the copy's title is the page's with ' (copy)', the page's cut to fit 80 code points, never splitting a character, then trimmed", () => {
  assert.equal(copyTitle("Mira Vell"), "Mira Vell (copy)");
  assert.equal(copyTitle("A".repeat(73)), `${"A".repeat(73)} (copy)`);
  assert.equal(copyTitle("A".repeat(80)), `${"A".repeat(73)} (copy)`);
  assert.equal(copyTitle(`${"B".repeat(72)} tail`), `${"B".repeat(72)} (copy)`);
  assert.equal(copyTitle("🦝".repeat(80)), `${"🦝".repeat(73)} (copy)`);
  assert.equal(copyTitle("Mira Vell (copy)"), "Mira Vell (copy) (copy)");
});

test("every copy's title of a title the rule takes passes the rule, keeps the page's start, and ends with ' (copy)'", () => {
  const titles = fc
    .array(fc.oneof(fc.constantFrom("a", "Z", " ", "é", "é", "🦝", "ß", "Ω", "ㅤ", "-"), fc.string({ unit: "grapheme", maxLength: 2 })), { minLength: 1, maxLength: 90 })
    .map((parts) => parts.join("").normalize("NFC").trim())
    .filter((t) => pageTitleProblem(t) === null);
  fc.assert(
    fc.property(titles, (title) => {
      const copy = copyTitle(title);
      assert.equal(pageTitleProblem(copy), null);
      assert.ok([...copy].length <= 80);
      assert.ok(copy.endsWith(" (copy)"));
      assert.ok(title.startsWith(copy.slice(0, -" (copy)".length).trimEnd()));
      if ([...title].length <= 73) assert.equal(copy, `${title} (copy)`);
    }),
    { seed, numRuns: runs ?? 300 },
  );
});

const mark = (link: string) => ({ type: "pageLink", attrs: { link } });
const H = ["3f1a3c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b", "4e2b4d5f-6c7e-4f80-9bac-1d2e3f4a5b6c", "5d3c5e60-7d8f-4091-8cbd-2e3f4a5b6c7d"] as const;

test("each handle takes one new handle, wherever it shows, and nothing else of the body changes", () => {
  const body = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "pageMention", attrs: { link: H[0], text: "Mira" } }, { type: "text", text: "the ", marks: [mark(H[1])] }, { type: "text", text: "keeper", marks: [{ type: "bold" }, mark(H[1])] }] },
      { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "See ", marks: [{ type: "link", attrs: { href: "https://example.com/" } }] }, { type: "pageMention", attrs: { link: H[0], text: "Mira" } }] }] }] },
    ],
  };
  let n = 0;
  const renewed = new Map<string, string>();
  const copy = renewHandles(body, renewed, () => `new-${n++}`);
  assert.deepEqual([...renewed], [
    [H[0], "new-0"],
    [H[1], "new-1"],
  ]);
  const back = JSON.parse(JSON.stringify(copy).replaceAll("new-0", H[0]).replaceAll("new-1", H[1])) as unknown;
  assert.deepEqual(back, body);
  assert.ok(!JSON.stringify(copy).includes(H[0]) && !JSON.stringify(copy).includes(H[1]));
  // An outside link's address is no handle.
  assert.ok(JSON.stringify(copy).includes("https://example.com/"));
});

test("a body that passed the check passes it again with its handles renewed, at the same size", () => {
  const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "pageMention", attrs: { link: H[0], text: "Mira" } }, { type: "text", text: " and ", marks: [mark(H[2])] }] }] };
  const checked = checkBody(body);
  assert.ok(checked.ok);
  const copy = renewHandles(checked.doc, new Map());
  const again = checkBody(copy);
  assert.ok(again.ok);
  assert.equal(JSON.stringify(copy).length, JSON.stringify(checked.doc).length);
});

test("the copy's rows: one for each handle and part, the body's apart from the fields', a target kept only where the source row's is readable, and the fields' sentences charged first", () => {
  let n = 0;
  const fresh = () => `00000000-0000-4000-8000-${String(n++).padStart(12, "0")}`;
  const targets = new Map<string, string | null>([
    [linkKey("body", H[0]), "page-a"],
    [linkKey("body", H[1]), null],
    [linkKey("location", H[2]), "page-c"],
  ]);
  const copy = buildCopy(
    {
      type: "person",
      body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Met " }, { type: "pageMention", attrs: { link: H[0], text: "Mira" } }, { type: "text", text: " at " }, { type: "pageMention", attrs: { link: H[2], text: "the docks" } }, { type: "text", text: ", then " }, { type: "pageMention", attrs: { link: H[1], text: "Corin" } }] }] },
      fields: [
        { key: "status", value: "dead", matchKeys: null },
        { key: "location", value: [{ link: H[2], text: "The Docks" }], matchKeys: null },
        { key: "other_names", value: ["Harbormaster"], matchKeys: ["harbormaster"] },
      ],
      targets,
      secrets: [],
    },
    fresh,
  );
  const location = copy.fields.find((f) => f.key === "location")!.value as Array<{ link: string; text: string }>;
  assert.deepEqual(location, [{ link: "00000000-0000-4000-8000-000000000000", text: "The Docks" }]);
  assert.deepEqual(copy.fields.find((f) => f.key === "other_names"), { key: "other_names", value: ["Harbormaster"], matchKeys: ["harbormaster"] });
  assert.deepEqual(
    copy.links.map((l) => [l.part, l.handle, l.target, l.sentence.sentence]),
    [
      ["location", "00000000-0000-4000-8000-000000000000", "page-c", "Location: The Docks"],
      ["body", "00000000-0000-4000-8000-000000000001", "page-a", "Met Mira at the docks, then Corin"],
      // The body's mention of the Location's handle is a body link of its own, with no row of the body behind it in the source.
      ["body", "00000000-0000-4000-8000-000000000002", null, "Met Mira at the docks, then Corin"],
      ["body", "00000000-0000-4000-8000-000000000003", null, "Met Mira at the docks, then Corin"],
    ],
  );
});

test("each copied sentence is its own source's, cut to its own 256 bytes, so a body past the old 128 KiB leaves the Location's whole and keeps every link's words", () => {
  let n = 0;
  const fresh = () => `00000000-0000-4000-8000-${String(n++).padStart(12, "0")}`;
  const long = "word ".repeat(70);
  const handles = Array.from({ length: 460 }, (_, i) => `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  const body = { type: "doc", content: handles.map((h) => ({ type: "paragraph", content: [{ type: "text", text: long }, { type: "pageMention", attrs: { link: h, text: "Mira" } }, { type: "text", text: ` ${long}` }] })) };
  const copy = buildCopy({ type: "person", body, fields: [{ key: "location", value: [{ link: H[2], text: "The Docks" }], matchKeys: null }], targets: new Map(), secrets: [] }, fresh);
  assert.equal(copy.links[0]?.part, "location");
  assert.equal(copy.links[0]?.sentence.sentence, "Location: The Docks");
  const bytes = copy.links.reduce((sum, l) => sum + Buffer.byteLength(l.sentence.sentence), 0);
  assert.ok(bytes <= 128 * 1024, "within the page's sentences");
  for (const l of copy.links) assert.ok(Buffer.byteLength(l.sentence.sentence) <= 256);
  assert.ok(copy.links.filter((l) => l.part === "body").every((l) => l.sentence.sentence.includes("word Mira word")), "every body link keeps words around its own");
});

test("a copy's handle the public body and a secret both hold is the public body's, with the public body's sentence, and a secret past the old 128 KiB keeps each link's own words", () => {
  let n = 0;
  const fresh = () => `00000000-0000-4000-8000-${String(n++).padStart(12, "0")}`;
  const long = "word ".repeat(70);
  const said = (h: string) => ({ type: "paragraph", content: [{ type: "text", text: long }, { type: "pageMention", attrs: { link: h, text: "Mira" } }, { type: "text", text: ` ${long}` }] });
  const handles = Array.from({ length: 460 }, (_, i) => `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  const shared = H[0]!;
  const secret = { id: "20000000-0000-4000-8000-000000000000", at: 0, place: 0, body: { type: "doc", content: [said(shared), ...handles.map(said)] }, images: [] as string[] };
  const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Met " }, { type: "pageMention", attrs: { link: shared, text: "Mira" } }, { type: "text", text: " at the docks." }] }] };
  const copy = buildCopy({ type: "person", body, fields: [], targets: new Map(), secrets: [secret] }, fresh);
  const sharedRow = copy.links.find((l) => l.handle === "00000000-0000-4000-8000-000000000000");
  assert.equal(sharedRow?.secret, null, "the public body's row");
  assert.equal(sharedRow?.sentence.sentence, "Met Mira at the docks.");
  const bytes = copy.links.reduce((sum, l) => sum + Buffer.byteLength(l.sentence.sentence), 0);
  assert.ok(bytes <= 128 * 1024, "within the page's sentences");
  assert.ok(copy.links.filter((l) => l.secret !== null).every((l) => l.sentence.sentence.includes("word Mira word")), "every secret link keeps words around its own");
});
