import assert from "node:assert/strict";
import { test } from "node:test";
import { PropertiesBody, type FieldInputValue, type Page } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS, PAGE_TYPES } from "#shared/pageTypes.ts";
import { pagesTitles, Replay, replayProperties } from "./copyProps.ts";
import { initialPage, reducePage, unsentProperties } from "./pageState.ts";
import { KEPT_TEXT_MAX, keptValue, parseRecord, type CopyProps, type Edits, type KeptField } from "./deviceStore.ts";
import type { PageStore } from "./pageStore.ts";
import { ApiError } from "./api.ts";

/*
 * Every value the properties route takes fits the device's copy
 * (docs/design/m3-pages.md, section 5.6, B5-OPUS-16): a copy whose shape
 * refused one would read as no copy at all, so the editor would end and
 * its body's edits would be lost at the next reload. A pages field's list
 * dropped by a type change is kept apart as its titles.
 */

const CAMPAIGN = "11111111-1111-4111-8111-111111111111";
const A = "5b0f7e2c-1d3a-4c8e-9f21-7a6b5c4d3e2f";
const B = "0e6f1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";

function record(props: CopyProps, extra: Partial<Edits> = {}): string {
  const edits: Edits = { campaign: CAMPAIGN, title: "Mira Vell", at: 1, ackRev: 0, pending: null, body: null, newLinks: {}, props, kept: [], lines: [], stuck: null, ...extra };
  return JSON.stringify({ v: 1, holder: "tab", edits });
}

/** The most each field of every type may hold as the route takes it. */
function fullest(kind: string, choices: readonly { key: string }[] | undefined): FieldInputValue {
  switch (kind) {
    case "text":
      return "x".repeat(1_024);
    case "number":
      return -1_000_000;
    case "date":
      return "2026-12-02";
    case "choice":
      return choices?.[0]?.key ?? "x";
    case "pages":
      return [{ link: A }, { pageId: B }, { pageId: B.toUpperCase() }, { link: B }, { pageId: A }];
    default:
      throw new Error(`a field kind this test does not know: ${kind}`);
  }
}

test("every field of every type, at the most the route takes, and the title and Other names, fit the copy's shape", () => {
  for (const type of PAGE_TYPE_KEYS) {
    const fields: Record<string, FieldInputValue> = {};
    for (const field of PAGE_TYPES[type].fields) if (field.kind !== "names") fields[field.key] = fullest(field.kind, "choices" in field ? field.choices : undefined);
    const props: CopyProps = { title: "T".repeat(80), otherNames: Array.from({ length: 10 }, () => "n".repeat(1_024)), otherNamesBase: Array.from({ length: 10 }, () => "b".repeat(1_024)), fields };
    assert.ok(PropertiesBody.safeParse(props).success, `the route takes ${type}'s`);
    assert.notEqual(parseRecord(record(props, { titles: { factions: "Tide Wardens, Lamplighters" } })), null, `the copy keeps ${type}'s`);
    const deleted: CopyProps = { fields: Object.fromEntries(Object.keys(fields).map((k) => [k, null])) };
    assert.notEqual(parseRecord(record(deleted)), null, `and each deleted`);
  }
});

test("a pages field's list in a copy has 1 to 5 entries, each a page ID or a handle alone", () => {
  for (const bad of [[], [{ link: A }, { link: A }, { link: A }, { link: A }, { link: A }, { link: A }], [{ pageId: "not-a-page" }], [{ link: A, pageId: B }], [{ link: A, text: "Mira" }]]) {
    assert.equal(parseRecord(record({ fields: { factions: bad as FieldInputValue } })), null, JSON.stringify(bad));
  }
});

test("a pages field's list kept apart is the titles its entries showed, and anything else as written", () => {
  assert.equal(keptValue([{ link: A }, { pageId: B }], "Tide Wardens, Lamplighters"), "Tide Wardens, Lamplighters");
  assert.equal(keptValue([{ link: A }], undefined), null, "no titles, nothing to copy");
  assert.equal(keptValue("Harbormaster", undefined), "Harbormaster");
  assert.equal(keptValue(12, undefined), 12);
});

test("a pages field's titles stay within a kept value's bound, however long the titles its entries carry", () => {
  const long = "W".repeat(400);
  const handles = [A, B, "6c1f8e3d-2e4b-4d9f-8a32-8b7c6d5e4f3a"];
  const store = { snapshot: () => ({ server: { links: Object.fromEntries(handles.map((h) => [h, { title: "Mira Vell" }])), fields: { factions: handles.map((link) => ({ link, text: long })) } } }), targetTitle: () => null } as unknown as PageStore;
  const props: CopyProps = { fields: { factions: handles.map((link) => ({ link })) } };
  const titles = pagesTitles(store, props, null);
  assert.equal(titles?.factions?.length, KEPT_TEXT_MAX);
  // The text kept is each entry's stored text, a name every reader may read, never the map's, which can be a real
  // name only this reader reads (docs/design/m4-audiences.md, section 5.11).
  assert.ok(!titles?.factions?.includes("Mira Vell"));
  assert.notEqual(parseRecord(record(props, { titles: titles ?? {} })), null, "the copy keeps them");
});

test("a pages field's titles take each kept entry's label from the page's labels before the text stored with it, and a field whose entries the page no longer holds keeps the text recorded (M4C3-SOL-07)", () => {
  // A page whose stored texts are older than its labels, as no answer leaves it, so this guard stands on its own.
  const store = { snapshot: () => ({ server: { links: {}, fields: { factions: [{ link: A, text: "Mira Vell" }] }, labels: { [A]: "The Harbormaster" } } }), targetTitle: () => "Tide Wardens" } as unknown as PageStore;
  assert.deepEqual(pagesTitles(store, { fields: { factions: [{ link: A }, { pageId: B }] } }, null), { factions: "The Harbormaster, Tide Wardens" });
  assert.deepEqual(pagesTitles(store, { fields: { factions: [{ link: B }] } }, { factions: "Bree" }), { factions: "Bree" }, "the text recorded when the copy kept it, whose rows are gone");
});

test("the next opening's replay keeps a pages field the page's type dropped as its titles, and sends the rest (B5-OPUS-16)", async () => {
  const sent: CopyProps[] = [];
  const store = {
    // A page open to its writer, where a refusal's words show.
    snapshot: () => ({ view: "ready", ended: false, closing: false, membership: { role: "dm", archived: false }, server: { canEdit: true, trashed: false } }),
    sendProperties: async (input: CopyProps) => {
      sent.push(input);
      if (input.fields?.factions !== undefined) throw new ApiError(400, "invalid_body", null, { field: "fields.factions" });
      return { properties: {}, links: {} };
    },
  } as unknown as PageStore;
  const kept: KeptField[] = [];
  const replay = new Replay({ title: "Mira", base: { title: ["Mira Vell"] }, fields: { factions: [{ link: A }, { pageId: B }] } });
  replay.attach({ props: () => undefined, drafts: () => undefined, keep: (fields) => kept.push(...fields), ended: () => false });
  assert.deepEqual(await replayProperties(store, replay, { factions: "Tide Wardens, Lamplighters" }), { stored: true });
  assert.deepEqual(kept, [{ key: "factions", label: "Factions", value: "Tide Wardens, Lamplighters" }]);
  assert.deepEqual(sent.at(-1), { title: "Mira", base: { title: ["Mira Vell"] } });
});

test("a pages field change not yet answered is among the properties the copy keeps, as the route takes it (B5-OPUS-16)", () => {
  const page: Page = { id: "22222222-2222-4222-8222-222222222222", type: "person", title: "Mira Vell", audience: "dms", fields: { factions: [{ link: A, text: "Tide Wardens" }] }, body: null, bodyRev: 0, links: {}, updatedAt: "", canEdit: true, trashed: false } as unknown as Page;
  let state = reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 });
  state = reducePage(state, { type: "answer", id: 1, outcome: { page } });
  state = reducePage(state, { type: "sendProps", input: { fields: { factions: [{ link: A }, { pageId: B }] } }, ask: 1 });
  assert.deepEqual(unsentProperties(state), { fields: { factions: [{ link: A }, { pageId: B }] } });
});
