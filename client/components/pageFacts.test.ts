import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "#shared/pages.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { html, loadTsx, tags } from "./componentTesting.ts";

/** The facts that a page's line of **Details** names while it is shut (docs/design/ux-pass.md, section 5). */

const { DetailsFold } = await loadTsx<typeof import("./PageFacts.tsx")>(new URL("./PageFacts.tsx", import.meta.url));

const calls = { campaignId: "c" } as LinkCalls;
const saltmere = { pageId: "s", title: "Saltmere", type: "place" as const, status: null, part: "location", cover: null };

/** A person with a Status, a Location and two Other names. `link` is where the Location goes for its reader, `stored` the name kept with it. */
function person(over: Partial<Page> = {}): Page {
  return { id: "p", type: "person", title: "Mira Vell", fields: { status: "dead", location: [{ link: "l", text: "The Drowned Port" }], other_names: ["Old Marrow", "The Tide"] }, links: { l: saltmere }, ...over } as unknown as Page;
}

const line = (page: Page, refused: string | null = null) => tags(html(DetailsFold, { page, calls, refused, open: false, setOpen: () => undefined, children: "the fields" }), "button")[0]!;

test("the line names the first facts, and no Status, which stands under the title", () => {
  const { words, attributes } = line(person());
  assert.equal(words, "Details Saltmere, Old Marrow ·\u00a0The Tide");
  assert.equal(attributes["aria-expanded"], "false");
});

test("a page that the reader can open goes by its title now, and another by the name kept with it", () => {
  assert.match(line(person()).words, /Saltmere/);
  assert.match(line(person({ links: {} })).words, /The Drowned Port/);
});

test("a value that not every reader of the page has stays out of the line", () => {
  const values = { alias: null, fields: { other_names: ["Old Marrow"] }, parts: [{ part: "location", audience: "dms", readers: [], everShared: false }, { part: "other_names", audience: "dms", readers: [], everShared: false }], linkedFrom: 0 };
  assert.equal(line(person({ values } as unknown as Partial<Page>)).words, "Details Old Marrow");
});

test("a change that was not saved takes the facts' place while its field is out of sight", () => {
  assert.equal(line(person(), "Your last change wasn't saved.").words, "Details Your last change wasn&#x27;t saved.");
});
