import assert from "node:assert/strict";
import { test } from "node:test";
import type { FieldValue, PageAudience, TrueValuePart } from "#shared/pages.ts";
import { pageStatus, statusSeen } from "./pageStatus.ts";

/** The Status under a page's title, for a DM whose players may read another one (docs/design/m4-audiences.md, section 8). */

const bree = { id: "b", displayName: "Bree" };
const corin = { id: "c", displayName: "Corin" };
const dana = { id: "d", displayName: "Dana" };

const party: PageAudience = { kind: "party", readers: [] };
const chosen = (...readers: Array<typeof bree>): PageAudience => ({ kind: "chosen", readers });

/** A person whose Status is `wide` for everyone who reads the page, and Dead for whom `part` names. */
function person(audience: PageAudience, wide: string | null, part?: Pick<TrueValuePart, "audience" | "readers">) {
  const pageWide: Record<string, FieldValue> = wide === null ? {} : { status: wide };
  if (part === undefined) return { type: "person" as const, audience, secrets: [], fields: pageWide };
  return { type: "person" as const, audience, secrets: [], fields: { status: "dead" }, values: { alias: null, fields: pageWide, parts: [{ part: "status", everShared: false, ...part } as TrueValuePart], linkedFrom: 0 } };
}

const only = { audience: "dms" as const, readers: [] };

test("a Status everybody reads is its word and its mark alone", () => {
  assert.deepEqual(pageStatus(person(party, "dead"), 1), { words: "Dead", mark: "dead", look: null, heard: "", others: null });
  assert.equal(pageStatus(person(party, null), 1), null);
  assert.deepEqual(pageStatus(person(party, "alive", { audience: "party", readers: [] }), 1), { words: "Dead", mark: "dead", look: null, heard: "", others: null }, "one the party reads is everybody's");
});

test("a Status only the DMs read says so, and what the page's readers see instead", () => {
  assert.deepEqual(pageStatus(person(party, "alive", only), 1), { words: "Dead", mark: "dead", look: "only", heard: ", only you see it", others: "the party sees Alive" });
  assert.equal(pageStatus(person(party, "alive", only), 2)?.heard, ", only you and the other DMs see it");
  assert.equal(pageStatus(person(chosen(bree), "alive", only), 1)?.others, "Bree sees Alive");
  assert.equal(pageStatus(person(chosen(bree, corin), "alive", only), 1)?.others, "Bree and Corin see Alive");
  assert.equal(pageStatus(person(chosen(bree, corin, dana), "alive", only), 1)?.others, "3 players see Alive");
  assert.equal(pageStatus(person({ kind: "dms", readers: [] }, "alive", only), 1)?.others, null, "nobody else reads the page");
  assert.equal(pageStatus(person(party, null, only), 1)?.others, null, "the others read none");
});

test("a Status some Players read names them, and only the others for the rest", () => {
  const shared = { audience: "chosen" as const, readers: [bree] };
  assert.deepEqual(pageStatus(person(party, "alive", shared), 1), { words: "Dead", mark: "dead", look: "chosen", heard: ", shared with Bree", others: "everyone else sees Alive" });
  assert.equal(pageStatus(person(chosen(bree, corin), "alive", shared), 1)?.others, "Corin sees Alive");
  assert.equal(pageStatus(person(chosen(bree), "alive", shared), 1)?.others, null);
});

test("a Status is said to be seen only by who can read its page too, under the title and in a list (MFL-SOL-03)", () => {
  const dms: PageAudience = { kind: "dms", readers: [] };
  const only = { look: "only", heard: ", only you see it" };
  const everybody = { look: null, heard: "" };
  for (const [page, seenBy, says, what] of [
    [dms, chosen(bree), only, "a page only the DMs read"],
    [chosen(corin), chosen(bree), only, "a page shared with somebody else"],
    [chosen(corin, dana), chosen(bree, corin), { look: "chosen", heard: ", shared with Corin" }, "a page shared with some of them"],
    [chosen(corin, bree), chosen(bree, corin), everybody, "a page shared with the same players"],
    [chosen(bree), chosen(bree, corin), everybody, "a page shared with one of them alone"],
    [party, chosen(bree, corin), { look: "chosen", heard: ", shared with Bree and Corin" }, "the party's page"],
    [chosen(bree), dms, only, "a Status nobody else reads"],
    [dms, party, everybody, "a Status everybody who reads the page does"],
  ] as const) {
    assert.deepEqual(statusSeen(page, seenBy, 1), says, what);
    if (seenBy.kind === "party") continue;
    const { look, heard } = pageStatus(person(page, "alive", { audience: seenBy.kind === "dms" ? "dms" : "chosen", readers: seenBy.readers ?? [] }), 1)!;
    assert.deepEqual({ look, heard }, says, `${what}, under its title`);
  }
  assert.equal(pageStatus(person(chosen(corin), "alive", { audience: "chosen", readers: [bree] }), 1)?.others, "Corin sees Alive");
});
