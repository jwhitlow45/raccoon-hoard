import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "#shared/pages.ts";
import { asDocument } from "./api.ts";
import { dmAnswer } from "./fence.ts";

/*
 * A page answer as the screens hold it (docs/design/m4-audiences.md,
 * section 5.9): its readable secrets spliced into its public body at their
 * indexes, in the answer's order at one index, so the editor, the body and
 * the device's copies read one document, and whether the answer was made
 * for a DM, which a former DM's copies go by (D-261206-42).
 */

const p = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const page = (over: Partial<Page>): Page => ({ id: "p", type: "place", title: "Saltmere", audience: { kind: "party" }, fields: {}, body: { type: "doc", content: [p("a"), p("b")] }, bodyRev: null, links: {}, updatedAt: "", canEdit: false, trashed: false, trash: null, images: [], cover: null, secrets: [], ...over });

test("each secret the answer carries goes in at its index, those at one index in the answer's order, and a body with none stays as it was", () => {
  const read = asDocument(page({ secrets: [{ id: S2, at: 1, body: { type: "doc", content: [p("second")] }, updatedAt: "" }, { id: S1, at: 1, body: { type: "doc", content: [p("first")] }, updatedAt: "" }] }));
  assert.deepEqual(read.body, {
    type: "doc",
    content: [p("a"), { type: "secret", attrs: { id: S2 }, content: [p("second")] }, { type: "secret", attrs: { id: S1 }, content: [p("first")] }, p("b")],
  });
  assert.deepEqual(asDocument(page({})).body, page({}).body);
});

test("only a DM's answer carries the audience's Players, so a page read as a Player or a Viewer is no DM's", () => {
  assert.equal(dmAnswer(page({ audience: { kind: "party", readers: [] } })), true);
  assert.equal(dmAnswer(page({ audience: { kind: "author", readers: [] } })), true);
  assert.equal(dmAnswer(page({ audience: { kind: "party" } })), false);
  assert.equal(dmAnswer(page({ audience: { kind: "chosen", you: true } })), false);
});
