import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "#shared/pages.ts";
import { OTHER_NAMES } from "#shared/pageTypes.ts";
import { namesKept } from "./copyProps.ts";
import { initialPage, type PageState } from "./pageState.ts";

/** Names kept apart after a refusal say what the stored list lacks, one line per name, as `editsChanging()` counts it. */

const WHY = "The server refused it.";

function stateWith(stored: string[], base: string[], intended: string[]): PageState {
  const server = { id: "p", type: "person", title: "Mira Vell", audience: { kind: "dms", readers: [] }, fields: { [OTHER_NAMES]: stored }, body: { type: "doc", content: [] }, bodyRev: 0, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] } as Page;
  return { ...initialPage({ role: "dm", archived: false }), server, namesBase: base, names: intended };
}

test("a respelling refused for good is one change, Changing Ash to ASH, not an add and a remove", () => {
  const kept = namesKept(stateWith(["Ash"], ["Ash"], ["ASH"]), WHY);
  assert.equal(kept.length, 1);
  assert.equal(kept[0]?.value, "ASH");
  assert.equal(kept[0]?.respelled, "Ash");
});

test("a plain add and a plain remove stay as they were", () => {
  const kept = namesKept(stateWith(["Ash", "Vell"], ["Ash", "Vell"], ["Vell", "Corin"]), WHY);
  assert.deepEqual(
    kept.map((k) => [k.value, k.removed ?? null]),
    [
      ["Corin", null],
      [null, "Ash"],
    ],
  );
});
