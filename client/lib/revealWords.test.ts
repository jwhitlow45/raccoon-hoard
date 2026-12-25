import assert from "node:assert/strict";
import { test } from "node:test";
import type { HistoryChange, Page, PageSecret, TrueValuePart } from "#shared/pages.ts";
import { everShared, goesAlongCounts, itemAudience, itemCounts, itemName, notYetRoom, notYetWords, pageNewsWords, partLead, partWords, staysWords } from "./revealWords.ts";

/**
 * The words of revealing a page's items (docs/design/m4-audiences.md,
 * section 5.12, Appendix C): the words that count them by audience, the
 * picker's heading, the line for a Player who cannot read the page yet,
 * and a value's row.
 */

const bree = { id: "b", displayName: "Bree" };
const corin = { id: "c", displayName: "Corin" };
const secret = (id: string, audience: PageSecret["audience"], readers: PageSecret["readers"] = []): PageSecret => ({ id, at: 0, body: {}, updatedAt: "", ...(audience === undefined ? {} : { audience, readers }) });
const part = (name: string, audience: TrueValuePart["audience"], readers: TrueValuePart["readers"] = []): TrueValuePart => ({ part: name, audience, readers, valueAt: "1766620800.000001" });

function page(secrets: PageSecret[], parts: TrueValuePart[] | null, audience: Page["audience"] = { kind: "party", readers: [] }): Pick<Page, "audience" | "secrets" | "values" | "type"> {
  return { type: "person", audience, secrets, ...(parts === null ? {} : { values: { alias: "The Harbormaster", fields: {}, parts, linkedFrom: 0 } }) };
}

test("the counts say who reads what, one group for each audience, only you first, as Appendix C writes them", () => {
  const words = (of: Parameters<typeof itemCounts>[0], dmCount = 1) => itemCounts(of, dmCount).map((c) => c.words);
  const some = page([secret("a", "dms"), secret("b", "dms"), secret("c", "chosen", [bree]), secret("d", "party")], [part("title", "dms"), part("status", "dms")]);
  assert.deepEqual(
    itemCounts(some, 1).map((c) => [c.look, c.words]),
    [
      ["only", "Only you: 2 secrets, 1 value"],
      ["chosen", "Bree: 1 secret"],
      ["party", "The party: 1 secret"],
    ],
  );
  assert.equal(words(some, 2)[0], "Only the DMs: 2 secrets, 1 value");
  assert.deepEqual(words(page([secret("a", "chosen", [bree, corin]), secret("b", "chosen", [corin, bree]), secret("c", "chosen", [bree])], [part("title", "chosen", [bree]), part("status", "party"), part("location", "party")])), [
    "Bree: 1 secret, real name",
    "Bree and Corin: 2 secrets",
    "The party: 2 values",
  ]);
  // The alias's own words say who sees the real name when that is the DMs or the party.
  for (const audience of ["dms", "party"] as const) assert.deepEqual(words(page([], [part("title", audience)])), []);
  assert.deepEqual(words(page([], [part("title", "chosen", [bree])])), ["Bree: real name"]);
  // A reader's answer names no item's audience, so a reader's page counts none.
  assert.deepEqual(words(page([secret("a", undefined)], null)), []);
});

test("a count ends in once they see the page where none of its readers can read the page yet, and says no more than that some of them can (D-261225-9)", () => {
  const items = [[secret("a", "dms"), secret("b", "party"), secret("c", "chosen", [bree]), secret("d", "chosen", [corin])], [part("title", "chosen", [bree]), part("status", "party")]] as const;
  const words = (audience: Page["audience"]) => itemCounts(page([...items[0]], [...items[1]], audience), 1).map((c) => c.words);
  // The clause breaks nowhere inside (MEMBERS-FIRST-FABLE-21).
  const once = "once\u00a0they\u00a0see\u00a0the\u00a0page";
  const waits = ["Only you: 1 secret", `Bree: 1 secret, real name, ${once}`, `Corin: 1 secret, ${once}`, `The party: 1 secret, 1 value, ${once}`];
  assert.deepEqual(words({ kind: "dms", readers: [] }), waits);
  assert.deepEqual(words({ kind: "author", readers: [] }), waits);
  // Bree reads the page, and is of the party.
  assert.deepEqual(words({ kind: "chosen", readers: [bree] }), ["Only you: 1 secret", "Bree: 1 secret, real name", waits[2], "The party: 1 secret, 1 value"]);
  assert.deepEqual(words({ kind: "party", readers: [] }), ["Only you: 1 secret", "Bree: 1 secret, real name", "Corin: 1 secret", "The party: 1 secret, 1 value"]);
});

test("a page's picker says what goes out with it and for whom, and what stays with the DMs (D-261225-17)", () => {
  const says = (secrets: PageSecret[], parts: TrueValuePart[] | null, dmCount = 2) => [goesAlongCounts(page(secrets, parts), dmCount).map((c) => c.words), staysWords(page(secrets, parts), dmCount)];
  assert.deepEqual(says([secret("a", "dms"), secret("b", "dms")], null), [[], "2 secrets stay with the DMs."]);
  assert.deepEqual(says([secret("a", "dms")], null), [[], "1 secret stays with the DMs."]);
  assert.deepEqual(says([secret("a", "dms")], null, 1), [[], "1 secret stays with you."]);
  assert.deepEqual(says([], [part("title", "dms")]), [[], "The real name stays with the DMs."]);
  assert.deepEqual(says([secret("a", "dms"), secret("b", "party")], [part("title", "dms"), part("status", "dms"), part("location", "chosen", [bree])]), [["Bree: 1 value", "The party: 1 secret"], "1 secret, the real name and 1 value stay with the DMs."]);
  assert.deepEqual(says([], [part("status", "dms"), part("location", "dms")]), [[], "2 values stay with the DMs."]);
  // Nothing stays, so nothing is said, as on a page with no such item at all.
  assert.deepEqual(says([secret("a", "party")], [part("title", "party")]), [["The party: 1 secret, real name"], null]);
  assert.deepEqual(says([], null), [[], null]);
});

test("a refused share of the page names up to two things that changed, and counts more", () => {
  const secret = (id: string) => ({ kind: "secret" as const, id });
  const field = (key: string) => ({ kind: "field" as const, key });
  const says = (...items: Parameters<typeof pageNewsWords>[0]["items"]) => pageNewsWords({ audience: false, items }, true, { type: "character" });
  assert.equal(says(field("class")), "Class and level changed while this was open. Check it, then share again.");
  assert.equal(says({ kind: "alias" }), "The alias changed while this was open. Check it, then share again.");
  assert.equal(says({ kind: "title" }, field("status")), "The real name and Status changed while this was open. Check them, then share again.");
  assert.equal(says(secret("a"), field("class")), "A secret, and Class and level changed while this was open. Check them, then share again.");
  assert.equal(says(secret("a"), secret("b")), "2 secrets changed while this was open. Check them, then share again.");
  assert.equal(says(secret("a"), secret("b"), field("class")), "3 things on this page changed while this was open. Check them, then share again.");
  // Only who sees it, so nobody looks for a new value.
  const sees = <T extends object>(item: T) => ({ ...item, sees: true as const });
  assert.equal(says(sees(field("status"))), "Who sees Status changed while this was open. Check it, then share again.");
  assert.equal(says(sees(secret("a"))), "Who sees a secret changed while this was open. Check it, then share again.");
  assert.equal(says(sees(field("status")), sees({ kind: "title" as const })), "Who sees Status and the real name changed while this was open. Check them, then share again.");
  assert.equal(says(sees(field("status")), { kind: "title" }), "The real name, and who sees Status, changed while this was open. Check them, then share again.");
  assert.equal(says(sees(secret("a")), secret("b")), "2 secrets changed while this was open. Check them, then share again.");
});

test("the picker's lines name each item, and say who cannot read the page yet", () => {
  assert.equal(itemName({ kind: "secret", id: "a" }, { type: "person" }), "this secret");
  assert.equal(itemName({ kind: "title" }, { type: "person" }), "the real name");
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
  assert.equal(partWords(part("status", "dms"), 1), "only you");
  assert.equal(partWords(part("status", "dms"), 2), "only the DMs");
  assert.deepEqual([partWords(undefined, 1), partWords(undefined, 2)], ["only you", "only the DMs"], "a value not saved yet");
  assert.equal(partWords(part("status", "chosen", [bree]), 2), "shared with Bree");
  assert.equal(partWords(part("status", "party"), 2), "shared with the party");
  // A DM who cannot write the page reads the value on a line of its own, which starts with a capital (B4-FABLE-12).
  assert.deepEqual([part("status", "dms"), part("status", "chosen", [bree]), part("status", "party")].map((p) => partLead(p, 2)), ["Only the DMs", "Shared with Bree", "Shared with the party"]);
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

test("counts that read alike, two lists of three players or two Players of one name, keep keys of their own (B4-FABLE-9)", () => {
  const other = { id: "b2", displayName: "Bree" };
  const [dana, eve] = [{ id: "d", displayName: "Dana" }, { id: "e", displayName: "Eve" }];
  const counts = itemCounts(page([secret("a", "chosen", [bree]), secret("b", "chosen", [other]), secret("c", "chosen", [bree, corin, dana]), secret("d", "chosen", [corin, dana, eve])], [part("status", "chosen", [bree]), part("location", "chosen", [other])]), 1);
  assert.deepEqual(
    counts.map((c) => c.words),
    ["Bree: 1 secret, 1 value", "Bree: 1 secret, 1 value", "3 players: 1 secret", "3 players: 1 secret"],
  );
  assert.equal(new Set(counts.map((c) => c.key)).size, counts.length, "each has a key of its own");
  // A group's key is its audience and Players' IDs, whatever order the answer lists them in, so a count keeps its key.
  const again = itemCounts(page([secret("x", "chosen", [dana, corin, bree])], null), 1);
  assert.equal(again[0]?.key, counts[2]?.key);
});
