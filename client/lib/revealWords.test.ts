import assert from "node:assert/strict";
import { test } from "node:test";
import type { HistoryChange, Page, PageSecret, TrueValuePart } from "#shared/pages.ts";
import { everShared, itemAudience, itemChips, itemName, notYetRoom, notYetWords, partLead, partWords, revealHeading } from "./revealWords.ts";

/**
 * The words of revealing a page's items (docs/design/m4-audiences.md,
 * section 5.12, Appendix C): the chips that count them by audience, the
 * picker's heading, the line for a Player who cannot read the page yet,
 * and a value's row.
 */

const bree = { id: "b", displayName: "Bree" };
const corin = { id: "c", displayName: "Corin" };
const secret = (id: string, audience: PageSecret["audience"], readers: PageSecret["readers"] = []): PageSecret => ({ id, at: 0, body: {}, updatedAt: "", ...(audience === undefined ? {} : { audience, readers }) });
const part = (name: string, audience: TrueValuePart["audience"], readers: TrueValuePart["readers"] = []): TrueValuePart => ({ part: name, audience, readers });

function page(secrets: PageSecret[], parts: TrueValuePart[] | null): Pick<Page, "secrets" | "values" | "type"> {
  return { type: "person", secrets, ...(parts === null ? {} : { values: { alias: "The Harbormaster", fields: {}, parts, linkedFrom: 0 } }) };
}

test("the chips count each kind by audience, only you first, as Appendix C writes them", () => {
  assert.deepEqual(
    itemChips(page([secret("a", "dms"), secret("b", "dms"), secret("c", "chosen", [bree]), secret("d", "party")], [part("title", "dms"), part("status", "dms")])).map((c) => [c.look, c.words]),
    [
      ["only", "2 secrets only you see"],
      ["only", "Real name only you see"],
      ["only", "1 value only you see"],
      ["chosen", "1 shared with Bree"],
      ["party", "1 secret the party sees"],
    ],
  );
  assert.deepEqual(
    itemChips(page([secret("a", "chosen", [bree, corin]), secret("b", "chosen", [corin, bree])], [part("title", "chosen", [bree]), part("status", "party"), part("location", "party")])).map((c) => c.words),
    ["Real name shared with Bree", "2 shared with Bree and Corin", "2 values the party sees"],
  );
  // A reader's answer names no item's audience, so a reader's page shows no chip.
  assert.deepEqual(itemChips(page([secret("a", undefined)], null)), []);
});

test("the picker names each item, and says who cannot read the page yet", () => {
  assert.equal(revealHeading({ kind: "secret", id: "a" }, { type: "person" }), "Reveal this secret");
  assert.equal(revealHeading({ kind: "title" }, { type: "person" }), "Reveal the real name");
  assert.equal(revealHeading({ kind: "field", key: "status" }, { type: "person" }), "Reveal Status");
  assert.equal(itemName({ kind: "field", key: "location" }, { type: "person" }), "Location");
  const names = new Map([
    ["b", "Bree"],
    ["c", "Corin"],
  ]);
  assert.equal(notYetWords({ kind: "dms", readers: [] }, { kind: "chosen", readers: ["b"] }, names), "Bree can't read this page yet, so Bree sees this once you share the page.");
  assert.equal(notYetWords({ kind: "chosen", readers: [corin] }, { kind: "chosen", readers: ["b", "c"] }, names), "Bree can't read this page yet, so Bree sees this once you share the page.");
  assert.equal(notYetWords({ kind: "dms", readers: [] }, { kind: "chosen", readers: ["b", "c"] }, names), "Bree and Corin can't read this page yet, so they see this once you share the page.");
  assert.equal(notYetWords({ kind: "party", readers: [] }, { kind: "chosen", readers: ["b"] }, names), null);
  assert.equal(notYetWords({ kind: "chosen", readers: [bree] }, { kind: "chosen", readers: ["b"] }, names), null);
  assert.match(notYetWords({ kind: "chosen", readers: [bree] }, { kind: "party", readers: [] }, names) ?? "", /^Not every player can read this page yet/);
  assert.equal(notYetWords({ kind: "party", readers: [] }, { kind: "party", readers: [] }, names), null);
});

test("the picker's room holds every line on who can't read the page yet, and none while the party reads it", () => {
  const names = new Map([
    ["b", "Bree"],
    ["c", "Corin"],
  ]);
  const only = { kind: "dms" as const, readers: [] };
  const lines = [{ kind: "party" as const, readers: [] }, ...[["b"], ["c"], ["b", "c"]].map((readers) => ({ kind: "chosen" as const, readers }))].map((to) => notYetWords(only, to, names));
  assert.deepEqual(notYetRoom(only, ["b", "c"], names), lines);
  assert.deepEqual(notYetRoom({ kind: "party", readers: [] }, ["b", "c"], names), []);
});

test("the picker's room holds the line of each Player who can't read the page yet, though the eight widest names can", () => {
  const readers = [..."abcdefgh"].map((id) => ({ id, displayName: `Reader ${id}` }));
  const names = new Map([...readers.map((r) => [r.id, r.displayName] as const), ["y", "Bram"], ["z", "Bo"]]);
  const page = { kind: "chosen" as const, readers };
  const held = notYetRoom(page, [...readers.map((r) => r.id), "y", "z"], names);
  for (const readers of [["a", "y"], ["z"], ["b", "y", "z"]]) {
    const line = notYetWords(page, { kind: "chosen", readers }, names);
    assert.ok(line !== null && held.includes(line), `${line}`);
  }
});

test("a value's row names who reads it, and an item's audience comes from the DM's answer", () => {
  assert.equal(partWords(part("status", "dms")), "only you");
  assert.equal(partWords(part("status", "chosen", [bree])), "shared with Bree");
  assert.equal(partWords(part("status", "party")), "the party sees it");
  // A DM who cannot write the page reads the value on a line of its own, which starts with a capital (B4-FABLE-12).
  assert.deepEqual([part("status", "dms"), part("status", "chosen", [bree]), part("status", "party")].map(partLead), ["Only you", "Shared with Bree", "The party sees it"]);
  const p = page([secret("a", "chosen", [bree])], [part("title", "party")]);
  assert.deepEqual(itemAudience(p, { kind: "secret", id: "a" }), { kind: "chosen", readers: [bree] });
  assert.deepEqual(itemAudience(p, { kind: "title" }), { kind: "party", readers: [] });
  assert.equal(itemAudience(p, { kind: "field", key: "status" }), null, "a value removed since has no audience");
  assert.equal(itemAudience(p, { kind: "secret", id: "gone" }), null);
});

test("a value's reveal history goes with it when it was ever shared: shared now, or with a change in the history read, and while the history cannot tell, as it loads or after its read failed (B4-FABLE-4, M4C4-ASTRA-13)", () => {
  const change = (over: Partial<HistoryChange>): HistoryChange => ({ id: "h", item: "field", key: "status", at: "", by: null, from: { kind: "dms", readers: [] }, to: { kind: "party", readers: [] }, ...over });
  assert.equal(everShared(part("status", "party"), []), true, "shared now, its rows trimmed or not");
  assert.equal(everShared(part("status", "chosen", [bree]), null), true);
  assert.equal(everShared(part("status", "dms"), []), false);
  assert.equal(everShared(part("status", "dms"), null), true, "a history that cannot tell counts as shared, so the step is never left out");
  assert.equal(everShared(part("status", "dms"), [change({})]), true, "shown and hidden again");
  assert.equal(everShared(part("status", "dms"), [change({ key: "location" }), change({ item: "title", key: undefined }), change({ item: "secret", key: undefined, secretId: "status" })]), false, "another item's changes");
});

test("chips that read alike, two lists of three players or two Players of one name, keep keys of their own (B4-FABLE-9)", () => {
  const other = { id: "b2", displayName: "Bree" };
  const [dana, eve] = [{ id: "d", displayName: "Dana" }, { id: "e", displayName: "Eve" }];
  const chips = itemChips(page([secret("a", "chosen", [bree]), secret("b", "chosen", [other]), secret("c", "chosen", [bree, corin, dana]), secret("d", "chosen", [corin, dana, eve])], [part("status", "chosen", [bree]), part("location", "chosen", [other])]));
  assert.deepEqual(
    chips.map((c) => c.words),
    ["1 shared with Bree", "1 value shared with Bree", "1 shared with Bree", "1 value shared with Bree", "1 shared with 3 players", "1 shared with 3 players"],
  );
  assert.equal(new Set(chips.map((c) => c.key)).size, chips.length, "each chip's key is its own");
  // A group's key is its audience and Players' IDs, whatever order the answer lists them in, so a chip keeps its key.
  const again = itemChips(page([secret("x", "chosen", [dana, corin, bree])], null));
  assert.equal(again[0]?.key, chips[4]?.key);
});
