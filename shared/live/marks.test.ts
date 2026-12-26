import assert from "node:assert/strict";
import { test } from "node:test";
import { Mark } from "@tiptap/pm/model";
import { editorSchema } from "../editor/schema.ts";
import { foldMarks } from "./marks.ts";

/** How two writers' merged marks fold (docs/design/m5-coediting.md, section 5.7). */

const LINK = { type: "link", attrs: { href: "https://example.com/" } };
const PAGE_LINK = { type: "pageLink", attrs: { link: "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f" } };
const BOLD = { type: "bold" };
const ITALIC = { type: "italic" };

test("keeps the page link of a text holding a link too, whatever the order, and every other mark", () => {
  assert.deepEqual(foldMarks([LINK, PAGE_LINK]), [PAGE_LINK]);
  assert.deepEqual(foldMarks([PAGE_LINK, LINK]), [PAGE_LINK]);
  assert.deepEqual(foldMarks([BOLD, LINK, ITALIC, PAGE_LINK]), [BOLD, ITALIC, PAGE_LINK]);
});

test("answers the same array when nothing goes, and leaves a mark the schema lacks to the checks", () => {
  const marks = [BOLD, ITALIC, LINK];
  assert.equal(foldMarks(marks), marks);
  const unknown = [{ type: "strike" }, { type: "constructor" }, PAGE_LINK];
  assert.equal(foldMarks(unknown), unknown);
});

test("folds as ProseMirror's Mark.addToSet() does, for every order of every set of the schema's marks", () => {
  const all = [BOLD, ITALIC, LINK, PAGE_LINK];
  const orders = (items: typeof all): (typeof all)[] => (items.length <= 1 ? [items] : items.flatMap((m, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [m, ...rest])));
  for (let subset = 1; subset < 1 << all.length; subset++) {
    for (const order of orders(all.filter((_, i) => subset & (1 << i)))) {
      const want = order.reduce<readonly Mark[]>((set, m) => editorSchema.markFromJSON(m).addToSet(set), Mark.none);
      const got = foldMarks(order).map((m) => editorSchema.markFromJSON(m));
      assert.ok(Mark.sameSet(Mark.setFrom(got), want), order.map((m) => m.type).join(" "));
    }
  }
});
