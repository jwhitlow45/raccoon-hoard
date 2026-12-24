import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "#shared/pages.ts";
import { itemNamed } from "./itemNamed.ts";

/** What the audience picker says it is of (docs/design/m4-audiences.md, section 8). */

const page: Pick<Page, "type" | "title" | "fields" | "links" | "labels"> = {
  type: "person",
  title: "Sabine Korr",
  fields: { status: "dead", location: [{ link: "a", text: "The Docks" }], factions: [{ link: "b", text: "The Tide" }, { link: "c", text: "The Reeds" }], other_names: ["Old Marrow", "The Quiet One"] },
  links: { a: { part: "location", pageId: "p", title: "The Docks of Saltmere", type: "place", status: null, cover: null } },
};

test("a value is named with what it is, a page by its name now and by its stored text where its reader can't read it", () => {
  assert.equal(itemNamed({ kind: "field", key: "status" }, page, null), "Status: Dead");
  assert.equal(itemNamed({ kind: "field", key: "location" }, page, null), "Location: The Docks of Saltmere");
  assert.equal(itemNamed({ kind: "field", key: "factions" }, page, null), "Factions: The Tide, The Reeds");
  assert.equal(itemNamed({ kind: "field", key: "other_names" }, page, null), "Other names: Old Marrow, The Quiet One");
  assert.equal(itemNamed({ kind: "field", key: "played_by" }, page, null), "played_by", "a field its type lost has its key alone");
  assert.equal(itemNamed({ kind: "title" }, page, null), "Sabine Korr");
});

test("a secret is named by its first words, on one line, and one without words by none", () => {
  const secret = { kind: "secret" as const, id: "s" };
  assert.equal(itemNamed(secret, page, "She drowned\n on the  night the river turned."), "She drowned on the night the river turned.");
  assert.equal(itemNamed(secret, page, `${"She drowned. ".repeat(20)}`), `${"She drowned. ".repeat(6)}Sh…`);
  assert.equal(itemNamed(secret, page, "  "), null);
  assert.equal(itemNamed(secret, page, null), null);
});
