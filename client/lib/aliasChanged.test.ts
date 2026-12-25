import assert from "node:assert/strict";
import { test } from "node:test";
import { pageWideFields, type LinkMap, type LinkTarget, type Page } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { untyped } from "./deviceTesting.ts";
import { DMS_ALONE } from "./moreSee.ts";
import { initialPage, labeled, labeledFields, nextToSend, pagesEntries, reducePage, requestOf, storedLabel, TITLE, unsentDrafts, unsentProperties, type PageState } from "./pageState.ts";
import { PAGE_WORDS, pageRefusal } from "./pageWords.ts";

/*
 * A title written while the screen showed an alias is the real name, and
 * one written while it showed none the page's own title, so each write
 * says which the screen saw and the server refuses one whose screen saw
 * otherwise than the page holds now, `409 alias_changed` (B3-FABLE-17).
 * The screen reads the page again and keeps the DM's title, with words,
 * for them to send again, and a device copy carries what its screen saw.
 */

const PAGE = { id: "22222222-2222-4222-8222-222222222222", type: "person", title: "Mira Vell", audience: { kind: "dms", readers: [] }, fields: {}, body: null, bodyRev: 0, links: {}, updatedAt: "", canEdit: true, trashed: false } as unknown as Page;

/** What a title typed while an alias stood says of its screen, in the request and in a device's copy: the real name was set for the DMs alone. */
const SENT = { sawAlias: true, saw: { title: DMS_ALONE } };

function read(alias: string | null): PageState {
  const page = { ...PAGE, values: { alias, fields: {}, parts: alias === null ? [] : [{ part: "title", audience: "dms", readers: [], valueAt: "1766620800.000001" }], linkedFrom: 0 } } as Page;
  const state = reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 });
  return reducePage(state, { type: "answer", id: 1, outcome: { page } });
}

function opened(alias: string | null): PageState {
  const state = reducePage(read(alias), { type: "type", key: TITLE, value: "Mira the Elder" });
  return reducePage(state, { type: "submit", key: TITLE });
}

test("a title write says whether the screen showed an alias, and a device copy of it keeps what it saw", () => {
  for (const alias of [null, "The Harbormaster"]) {
    const state = opened(alias);
    const op = nextToSend(state);
    assert.ok(op !== null);
    const request = requestOf(state, op);
    assert.deepEqual(request?.kind === "write" ? request.body : null, { title: "Mira the Elder", ...(alias === null ? {} : SENT) });
    assert.deepEqual(untyped(unsentProperties(state)), { title: "Mira the Elder", base: { title: ["Mira Vell"] }, ...(alias === null ? {} : SENT) });
  }
});

test("a device copy's title goes with what its own screen saw, never what this screen shows, so one that says nothing saw no alias", () => {
  for (const input of [{ title: "Mira the Elder" }, { title: "Mira the Elder", sawAlias: true }]) {
    let state = read("The Harbormaster");
    // As replayProperties() sends a copy's properties again.
    state = reducePage(state, { type: "sendProps", input, ask: 1 });
    const op = nextToSend(state);
    assert.ok(op?.kind === "props");
    const request = requestOf(state, op);
    assert.deepEqual(request?.kind === "write" ? request.body : null, input);
  }
});

test("a title refused as alias_changed keeps the DM's title with words, and the screen reads the page again", () => {
  let state = opened(null);
  const op = nextToSend(state)!;
  state = reducePage(state, { type: "sending", id: op.id });
  state = reducePage(state, { type: "answer", id: op.id, outcome: { error: new ApiError(409, "alias_changed", null) } });
  assert.equal(pageRefusal(new ApiError(409, "alias_changed", null), { change: true }), PAGE_WORDS.aliasChanged);
  assert.deepEqual([state.drafts[TITLE]?.state, state.drafts[TITLE]?.error], ["refused", PAGE_WORDS.aliasChanged]);
  assert.ok(state.queue.some((o) => o.kind === "read"), "the screen reads the page again");
  assert.ok(!state.queue.some((o) => o.kind === "set"), "and sends nothing again by itself");
});

/** The answer to a read: the page, with an alias standing or none. */
function pageAs(alias: string | null): Page {
  return { ...PAGE, values: { alias, fields: {}, parts: alias === null ? [] : [{ part: "title", audience: "dms", readers: [], valueAt: "1766620800.000001" }], linkedFrom: 0 } } as Page;
}

/** Sends the next op and answers it with `outcome`. */
function answer(state: PageState, outcome: Parameters<typeof reducePage>[1] extends infer E ? (E extends { type: "answer"; outcome: infer O } ? O : never) : never): PageState {
  const op = nextToSend(state);
  assert.ok(op !== null);
  return reducePage(reducePage(state, { type: "sending", id: op.id }), { type: "answer", id: op.id, outcome });
}

function bodyOf(state: PageState): unknown {
  const op = nextToSend(state);
  assert.ok(op !== null);
  const request = requestOf(state, op);
  return request?.kind === "write" ? request.body : null;
}

test("a title queued behind a read goes with what its screen showed when the DM typed it, though the read says another DM changed the alias (M4C3-ASTRA-08)", () => {
  for (const [before, after] of [["The Harbormaster", null], [null, "The Harbormaster"]] as const) {
    let state = reducePage(read(before), { type: "read" });
    const out = nextToSend(state)!;
    state = reducePage(state, { type: "sending", id: out.id });
    state = reducePage(state, { type: "type", key: TITLE, value: "Mira the Elder" });
    state = reducePage(state, { type: "submit", key: TITLE });
    state = reducePage(state, { type: "answer", id: out.id, outcome: { page: pageAs(after) } });
    assert.deepEqual(bodyOf(state), { title: "Mira the Elder", ...(before === null ? {} : SENT) });
    assert.deepEqual(untyped(unsentProperties(state)), { title: "Mira the Elder", base: { title: ["Mira Vell"] }, ...(before === null ? {} : SENT) });
  }
});

test("a title typed on across a read that changed the alias keeps what the screen showed when its typing began, and one typed anew after a refusal takes what it shows then", () => {
  let state = reducePage(read("The Harbormaster"), { type: "type", key: TITLE, value: "Mira" });
  state = reducePage(state, { type: "read" });
  state = answer(state, { page: pageAs(null) });
  state = reducePage(state, { type: "type", key: TITLE, value: "Mira the Elder" });
  state = reducePage(state, { type: "submit", key: TITLE });
  assert.deepEqual(bodyOf(state), { title: "Mira the Elder", ...SENT });
  // The DM goes on typing while that write waits: still the same edit.
  state = reducePage(state, { type: "type", key: TITLE, value: "Mira the Eldest" });
  state = reducePage(state, { type: "submit", key: TITLE });
  assert.deepEqual(untyped(unsentProperties(state)), { title: "Mira the Eldest", base: { title: ["Mira Vell"] }, ...SENT });
  // The server refuses both, and the screen reads the page again.
  state = answer(state, { error: new ApiError(409, "alias_changed", null) });
  state = answer(state, { error: new ApiError(409, "alias_changed", null) });
  assert.deepEqual([state.drafts[TITLE]?.state, state.drafts[TITLE]?.error], ["refused", PAGE_WORDS.aliasChanged]);
  state = answer(state, { page: pageAs(null) });
  // Typed again after the words, the title is the page's own, as the screen now shows.
  state = reducePage(state, { type: "type", key: TITLE, value: "Mira the Eldest!" });
  state = reducePage(state, { type: "submit", key: TITLE });
  assert.deepEqual(bodyOf(state), { title: "Mira the Eldest!" });
});

test("a device copy knows the title its own was typed over and each sent since one was last stored but those refused for good, and no other (D-261223-47, TWS-05)", () => {
  const typed = (state: PageState, value: string) => reducePage(state, { type: "type", key: TITLE, value });
  const submitted = (state: PageState) => reducePage(state, { type: "submit", key: TITLE });
  const renamed = (title: string) => ({ properties: { id: PAGE.id, type: PAGE.type, title, fields: {}, updatedAt: "" }, links: {} });
  let state = reducePage(read(null), { type: "keep", on: true });
  state = typed(state, "Mira A");
  assert.deepEqual(unsentDrafts(state)?.base, { title: ["Mira Vell"] });
  // Another DM's name read while the DM types is hidden by what they type, so the copy does not know it.
  state = answer(reducePage(state, { type: "read" }), { page: { ...pageAs(null), title: "Mira Unseen" } });
  state = typed(state, "Mira A");
  assert.deepEqual(unsentDrafts(state)?.base, { title: ["Mira Vell"] });
  // Sent, its answer lost, and typed on: the page may hold either.
  state = answer(submitted(state), { error: new ApiError(0, "network", null) });
  state = submitted(typed(state, "Mira B"));
  assert.deepEqual(unsentProperties(state)?.base, { title: ["Mira Vell", "Mira A"] });
  // Refused, read again and typed anew over another DM's name: the title lost before may still be the page's, and the
  // one refused is not, unless another DM gives the page that name.
  state = answer(state, { error: new ApiError(409, "alias_changed", null) });
  state = answer(state, { page: { ...pageAs(null), title: "Mira Theirs" } });
  state = typed(state, "Mira C");
  assert.deepEqual(unsentDrafts(state)?.base, { title: ["Mira Theirs", "Mira A"] });
  // Stored, the page holds that title alone, though the typing goes on as its answer comes.
  state = submitted(state);
  const out = nextToSend(state)!;
  state = typed(reducePage(state, { type: "sending", id: out.id }), "Mira D");
  state = reducePage(state, { type: "answer", id: out.id, outcome: renamed("Mira C") });
  assert.deepEqual(unsentDrafts(state)?.base, { title: ["Mira C"] });
});

test("a title held for the connection goes again with what its screen showed, and a device copy keeps that, never what the screen shows now (M4C3-ASTRA-08)", () => {
  let state = reducePage(read("The Harbormaster"), { type: "keep", on: true });
  state = reducePage(state, { type: "type", key: TITLE, value: "Mira the Elder" });
  state = reducePage(state, { type: "submit", key: TITLE });
  state = answer(state, { error: new ApiError(0, "network", null) });
  assert.equal(state.held.length, 1);
  state = reducePage(state, { type: "read" });
  state = answer(state, { page: pageAs(null) });
  assert.deepEqual(untyped(unsentProperties(state)), { title: "Mira the Elder", base: { title: ["Mira Vell", "Mira the Elder"] }, ...SENT });
  state = reducePage(state, { type: "resend" });
  // It waited, so it says what it goes over as well (D-261225-21).
  assert.deepEqual(bodyOf(state), { title: "Mira the Elder", base: { title: ["Mira Vell", "Mira the Elder"] }, ...SENT });
});

test("an old device copy's title with no flag is kept as one that saw no alias, while the screen shows one (M4C3-ASTRA-08)", () => {
  const state = reducePage(read("The Harbormaster"), { type: "sendProps", input: { title: "Mira the Elder" }, ask: 1 });
  assert.deepEqual(untyped(unsentProperties(state)), { title: "Mira the Elder" });
});

test("a title's draft kept on the device says what its screen showed, and taken up on a screen that shows otherwise it goes with that (M4C3-ASTRA-08)", () => {
  const typed = reducePage(read("The Harbormaster"), { type: "type", key: TITLE, value: "Mira the Elder" });
  assert.deepEqual(untyped(unsentDrafts(typed)), { fields: { [TITLE]: "Mira the Elder" }, base: { title: ["Mira Vell"] }, ...SENT });
  assert.deepEqual(untyped(unsentDrafts(reducePage(read(null), { type: "type", key: TITLE, value: "Mira the Elder" }))), { fields: { [TITLE]: "Mira the Elder" }, base: { title: ["Mira Vell"] } });
  // As `restoreDrafts()` puts a copy's drafts back: one with no flag on a screen that shows an alias, and one with it on a screen that shows none.
  for (const [alias, saw] of [["The Harbormaster", false], [null, true]] as const) {
    let state = reducePage(read(alias), { type: "type", key: TITLE, value: "Mira the Elder", seen: { sawAlias: saw } });
    state = reducePage(state, { type: "submit", key: TITLE });
    assert.deepEqual(bodyOf(state), { title: "Mira the Elder", ...(saw ? { sawAlias: true } : {}) });
  }
});

test("a title typed back to a write still queued goes again when it says another name, as a copy's draft taken up over the DM's own may (M4C3-ASTRA-08)", () => {
  let state = reducePage(read("The Harbormaster"), { type: "type", key: TITLE, value: "Mira the Elder" });
  state = reducePage(state, { type: "submit", key: TITLE });
  state = reducePage(state, { type: "type", key: TITLE, value: "Mira the Elder", seen: { sawAlias: false } });
  state = reducePage(state, { type: "submit", key: TITLE });
  const titles = state.queue.flatMap((op) => (op.kind === "set" ? [requestOf(state, op)] : []));
  assert.deepEqual(
    titles.map((r) => (r?.kind === "write" ? r.body : null)),
    [{ title: "Mira the Elder", ...SENT }, { title: "Mira the Elder" }],
  );
});

test("a properties answer's link map goes in only with the labels it came with, in one step (M4C3-OPUS-13)", () => {
  const live = { ...pageAs("The Harbormaster"), links: { h: { pageId: "33333333-3333-4333-8333-333333333333", title: "Mira Vell", type: "person", status: null, part: "body", cover: null } }, labels: { h: "Mira Vell" } } as unknown as Page;
  let state = reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 });
  state = reducePage(state, { type: "answer", id: 1, outcome: { page: live } });
  state = reducePage(state, { type: "type", key: TITLE, value: "Docks" });
  state = reducePage(state, { type: "submit", key: TITLE });
  // Another DM hid her name and moved her page to the trash: the answer's map leaves her out, with the labels set since.
  const properties = { id: PAGE.id, type: PAGE.type, title: "Docks", fields: {}, updatedAt: "" };
  const after = answer(state, { properties, links: {}, labels: { h: "The Harbormaster" } });
  assert.deepEqual([after.server?.links, after.server?.labels], [{}, { h: "The Harbormaster" }]);
  // An answer with no labels leaves the map the labels go with.
  const without = answer(state, { properties, links: {} });
  assert.deepEqual([without.server?.links, without.server?.labels], [live.links, { h: "Mira Vell" }]);
});

test("a body save's answer puts its link map in only with its labels, and the body sent with each mention's text its label, in one step (M4C3-OPUS-14)", () => {
  const mira = { pageId: "33333333-3333-4333-8333-333333333333", title: "Mira Vell", type: "person", status: null, part: "body", cover: null };
  const sent = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "pageMention", attrs: { link: "h", text: "Mira Vell" } }] }, { type: "secret", attrs: { id: "s" }, content: [{ type: "paragraph", content: [{ type: "pageMention", attrs: { link: "k", text: "Bree" } }] }] }] };
  const live = { ...pageAs(null), links: { h: mira }, labels: { h: "Mira Vell", k: "Bree" } } as unknown as Page;
  let state = reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 });
  state = reducePage(state, { type: "answer", id: 1, outcome: { page: live } });
  state = reducePage(state, { type: "saveBody", req: { baseRev: 0, saveId: "a", doc: sent as never, newLinks: {} }, ask: 1 });
  // Another DM hid her name and moved her page to the trash since this DM's read, so the map leaves her out.
  const labels = { h: "The Harbormaster", k: "The Quiet One" };
  const after = answer(state, { bodySaved: { body: sent, bodyRev: 1 }, links: {}, labels });
  assert.deepEqual([after.server?.links, after.server?.labels, after.server?.bodyRev], [{}, labels, 1]);
  const body = JSON.stringify(after.server?.body);
  assert.ok(body.includes('"text":"The Harbormaster"') && body.includes('"text":"The Quiet One"') && !body.includes("Mira Vell") && !body.includes("Bree"), body);
  assert.equal(JSON.stringify(sent).includes("Mira Vell"), true, "the request's own document is left as it went");
  // An answer with no labels leaves the map and the labels it had, with the body as sent.
  const without = answer(state, { bodySaved: { body: sent, bodyRev: 1 }, links: {} });
  assert.deepEqual([without.server?.links, without.server?.labels, without.server?.body], [live.links, live.labels, sent]);
  // A body whose mentions hold their labels already is the body sent, the secret's included.
  assert.equal(labeled(sent, { h: "Mira Vell", k: "Bree" }), sent);
});

test("a properties answer gives the body kept the labels it came with, an alias's in the page's queue and Change type's, the secrets' mentions included (M4C3-ASTRA-14)", () => {
  // The page mentions itself, in its public body and in a secret.
  const self = { pageId: PAGE.id, title: "Mira Vell", type: "person" as const, status: null, part: "body", cover: null };
  const mention = { type: "pageMention", attrs: { link: "h", text: "Mira Vell" } };
  const kept = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, mention] }, { type: "secret", attrs: { id: "s" }, content: [{ type: "paragraph", content: [mention] }] }] };
  const live = { ...pageAs(null), body: kept, links: { h: self }, labels: { h: "Mira Vell" } } as unknown as Page;
  const opened = () => reducePage(reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 }), { type: "answer", id: 1, outcome: { page: live } });
  const properties = { id: PAGE.id, type: PAGE.type, title: "Mira Vell", fields: {}, updatedAt: "" };
  const labels = { h: "The Harbormaster" };
  // The alias rewrites the label of every link to the page, its own mention's included.
  const values = { alias: "The Harbormaster", fields: {}, parts: [{ part: "title", audience: "dms", readers: [], valueAt: "1766620800.000001" }], linkedFrom: 0 };
  const alias = answer(reducePage(opened(), { type: "sendValues", body: { alias: "The Harbormaster" }, ask: 1 }), { properties: { ...properties, values } as never, links: { h: self }, labels });
  // Another DM's alias since this screen's read, which Change type's answer carries the labels of.
  const retyped = answer(reducePage(opened(), { type: "changeType", to: "place" }), { properties: { ...properties, type: "place" }, links: { h: self }, labels });
  for (const [what, state] of [["an alias", alias], ["Change type", retyped]] as const) {
    assert.deepEqual([state.server?.links, state.server?.labels], [{ h: self }, labels], what);
    const body = JSON.stringify(state.server?.body);
    assert.equal(body.split('"text":"The Harbormaster"').length - 1, 2, `${what}: ${body}`);
    assert.ok(!body.includes("Mira Vell"), `${what}: ${body}`);
  }
  assert.equal(JSON.stringify(kept).includes('"text":"Mira Vell"'), true, "the body read is left as it came");
  // An answer with no labels leaves the body with the labels it holds.
  const without = answer(reducePage(opened(), { type: "sendValues", body: { alias: "The Harbormaster" }, ask: 1 }), { properties, links: {} });
  assert.deepEqual([without.server?.body, without.server?.labels], [kept, live.labels]);
});

test("a body save's answer gives the pages fields kept the labels it came with, the page-wide value's and the one only the DMs read, so each entry draws and copies the stored text, live or dead (M4C3-SOL-07)", () => {
  const [mira, salt, docks] = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555"];
  const target = (pageId: string, title: string, part: string): LinkTarget => ({ pageId, title, type: part === "giver" ? "person" : "place", status: null, part, cover: null });
  // A quest whose page-wide Quest giver is Mira Vell and whose Location is the Docks for the party and Saltmere for
  // the DMs. A DM's `fields` hold the value only the DMs read, and `values.fields` the page-wide one beside it.
  const links = { w: target(mira, "Mira Vell", "giver"), n: target(salt, "Saltmere", "location"), p: target(docks, "The Docks", "location") };
  const read = {
    ...PAGE,
    type: "quest",
    fields: { giver: [{ link: "w", text: "Mira Vell" }], location: [{ link: "n", text: "Saltmere" }], other_names: ["The Lamp"] },
    values: { alias: null, fields: { location: [{ link: "p", text: "The Docks" }] }, parts: [{ part: "location", audience: "dms", readers: [] }], linkedFrom: 0 },
    links,
    labels: { w: "Mira Vell", n: "Saltmere", p: "The Docks" },
  } as unknown as Page;
  let state = reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 });
  state = reducePage(state, { type: "answer", id: 1, outcome: { page: read } });
  assert.equal(state.server?.fields, read.fields, "a read's entries hold their labels already, so the fields stay as they came");
  assert.equal(state.server?.values, read.values);
  state = reducePage(state, { type: "saveBody", req: { baseRev: 0, saveId: "a", doc: { type: "doc", content: [] } as never, newLinks: {} }, ask: 1 });
  // Another DM hid each page's name since this screen's read, which rewrote the fields and moved no revision.
  const labels = { w: "The Harbormaster", n: "The Salt Cellar", p: "The Wharf" };
  const drawn = (s: PageState) => {
    const page = s.server!;
    const wide = pageWideFields(page);
    return [pagesEntries(wide.giver, "giver", page.links, page.labels), pagesEntries(wide.location, "location", page.links, page.labels), pagesEntries(page.fields.location, "location", page.links, page.labels)].map((entries) => entries.map((e) => [e.target?.pageId ?? null, e.text]));
  };
  const after = answer(state, { bodySaved: { body: { type: "doc", content: [] }, bodyRev: 1 }, links, labels });
  assert.deepEqual(after.server?.fields, { giver: [{ link: "w", text: "The Harbormaster" }], location: [{ link: "n", text: "The Salt Cellar" }], other_names: ["The Lamp"] });
  assert.deepEqual(after.server?.values?.fields, { location: [{ link: "p", text: "The Wharf" }] });
  assert.deepEqual(after.server?.values?.parts, read.values?.parts);
  assert.deepEqual(drawn(after), [[[mira, "The Harbormaster"]], [[docks, "The Wharf"]], [[salt, "The Salt Cellar"]]]);
  // Moved to the trash too, so the map leaves each out and the panel draws each entry's stored text.
  const dead = answer(state, { bodySaved: { body: { type: "doc", content: [] }, bodyRev: 1 }, links: {}, labels });
  assert.deepEqual(drawn(dead), [[[null, "The Harbormaster"]], [[null, "The Wharf"]], [[null, "The Salt Cellar"]]]);
  for (const s of [after, dead]) {
    const held = JSON.stringify([s.server?.fields, s.server?.values]);
    assert.ok(!held.includes("Mira Vell") && !held.includes("Saltmere") && !held.includes("The Docks"), held);
  }
  assert.ok(JSON.stringify(read.fields).includes("Mira Vell"), "the read's own fields are left as they came");
  // An answer with no labels leaves the map, the labels and the fields as they were.
  const without = answer(state, { bodySaved: { body: { type: "doc", content: [] }, bodyRev: 1 }, links: {} });
  assert.deepEqual([without.server?.links, without.server?.labels, without.server?.fields, without.server?.values], [links, read.labels, read.fields, read.values]);
});

test("a body save's answer whose labels and map both lack a pages field entry's handle drops the entry another DM took away, page-wide or only the DMs', so the panel neither draws nor copies its name, and reads the page again (M4C3-ASTRA-15)", () => {
  const [mira, salt, docks] = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555"];
  const target = (pageId: string, title: string, part: string): LinkTarget => ({ pageId, title, type: part === "giver" ? "person" : "place", status: null, part, cover: null });
  const links = { w: target(mira, "Mira Vell", "giver"), n: target(salt, "Saltmere", "location"), p: target(docks, "The Docks", "location") };
  // A quest whose page-wide Quest giver is Mira Vell and whose Location is the Docks for the party and Saltmere for
  // the DMs, as round 5's test has it.
  const read = {
    ...PAGE,
    type: "quest",
    fields: { giver: [{ link: "w", text: "Mira Vell" }], location: [{ link: "n", text: "Saltmere" }], other_names: ["The Lamp"] },
    values: { alias: null, fields: { location: [{ link: "p", text: "The Docks" }] }, parts: [{ part: "location", audience: "dms", readers: [] }], linkedFrom: 0 },
    links,
    labels: { w: "Mira Vell", n: "Saltmere", p: "The Docks" },
  } as unknown as Page;
  let state = reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 });
  state = reducePage(state, { type: "answer", id: 1, outcome: { page: read } });
  state = reducePage(state, { type: "saveBody", req: { baseRev: 0, saveId: "a", doc: { type: "doc", content: [] } as never, newLinks: {} }, ask: 1 });
  const drawn = (s: PageState) => {
    const page = s.server!;
    const wide = pageWideFields(page);
    return [pagesEntries(wide.giver, "giver", page.links, page.labels), pagesEntries(wide.location, "location", page.links, page.labels), pagesEntries(page.fields.location, "location", page.links, page.labels)].map((entries) => entries.map((e) => [e.target?.pageId ?? null, e.text]));
  };
  const saved = { body: { type: "doc", content: [] }, bodyRev: 1 };
  // Another DM hid each page's name, then took Mira out of the Quest giver and Saltmere out of the Location only the
  // DMs read, which deleted their rows. Neither moved the quest's revision, so this screen's save of its body went
  // through, and its answer names the Docks alone.
  const after = answer(state, { bodySaved: saved, links: { p: links.p }, labels: { p: "The Wharf" } });
  assert.deepEqual(after.server?.fields, { other_names: ["The Lamp"] }, "a field whose every entry went goes, as the server stores none");
  assert.deepEqual(after.server?.values?.fields, { location: [{ link: "p", text: "The Wharf" }] });
  assert.deepEqual(drawn(after), [[], [[docks, "The Wharf"]], []]);
  const held = JSON.stringify([after.server?.fields, after.server?.values]);
  assert.ok(!held.includes("Mira Vell") && !held.includes("Saltmere"), held);
  assert.deepEqual(after.queue.map((o) => o.kind), ["read"], "the page is read again");
  // That read shows the fields as stored, the Docks now the Location the DMs read too, and asks for no other.
  const stored = { ...read, fields: { location: [{ link: "p", text: "The Wharf" }], other_names: ["The Lamp"] }, values: { alias: null, fields: {}, parts: [], linkedFrom: 0 }, links: { p: links.p }, labels: { p: "The Wharf" } } as unknown as Page;
  const shown = answer(after, { page: stored });
  assert.deepEqual([shown.queue, shown.server?.fields], [[], stored.fields]);
  // The page-wide value's entry, in `values.fields`, goes the same way, while each the answer names stays, relabeled.
  const wide = answer(state, { bodySaved: saved, links: { w: links.w, n: links.n }, labels: { w: "The Harbormaster", n: "The Salt Cellar" } });
  assert.deepEqual(wide.server?.fields, { giver: [{ link: "w", text: "The Harbormaster" }], location: [{ link: "n", text: "The Salt Cellar" }], other_names: ["The Lamp"] });
  assert.deepEqual(wide.server?.values?.fields, {});
  assert.deepEqual(wide.server?.values?.parts, read.values?.parts);
  assert.deepEqual(drawn(wide), [[[mira, "The Harbormaster"]], [], [[salt, "The Salt Cellar"]]]);
  assert.ok(!JSON.stringify(wide.server?.values).includes("The Docks"));
  assert.deepEqual(wide.queue.map((o) => o.kind), ["read"]);
  // An answer that names every entry asks for nothing, and keeps the fields' objects where no label differs.
  const all = answer(state, { bodySaved: saved, links, labels: read.labels! });
  assert.deepEqual([all.queue, all.server?.fields, all.server?.values], [[], read.fields, read.values]);
  // Nor does an answer with no labels, which says nothing of the rows.
  const bare = answer(state, { bodySaved: saved, links: {} });
  assert.deepEqual([bare.queue, bare.server?.fields, bare.server?.values], [[], read.fields, read.values]);
});

test("a read or a properties answer whose labels lack an entry's handle keeps the entry and asks for no other read, and a body save's keeps one the map names, so a row with no label never reads the page without end (M4C3-ASTRA-15)", () => {
  const wardens = "66666666-6666-4666-8666-666666666666";
  // A person's Factions: the Tide Wardens through a row with no label, which the schema allows, its page readable, the
  // Gray Hand through another, its page in the trash, so the map leaves it out, and the Salt Guild through a labeled row.
  const live = { u: { pageId: wardens, title: "The Tide Wardens", type: "faction", status: null, part: "factions", cover: null } } as LinkMap;
  const factions = [
    { link: "u", text: "The Tide Wardens" },
    { link: "v", text: "The Gray Hand" },
    { link: "s", text: "The Salt Guild" },
  ];
  const read = { ...PAGE, fields: { factions }, links: live, labels: { s: "The Salt Guild" } } as unknown as Page;
  let state = reducePage(initialPage({ role: "dm", archived: false }), { type: "sending", id: 1 });
  state = reducePage(state, { type: "answer", id: 1, outcome: { page: read } });
  const again = answer(reducePage(state, { type: "read" }), { page: { ...read, labels: {} } });
  assert.deepEqual([again.queue, again.server?.fields], [[], read.fields], "a read keeps every entry it brings and asks for no other");
  const properties = { id: PAGE.id, type: PAGE.type, title: PAGE.title, fields: { factions }, updatedAt: "" };
  const written = answer(reducePage(state, { type: "sendProps", input: { title: "Mira Vell" }, ask: 1 }), { properties, links: live, labels: {} });
  assert.deepEqual([written.queue, written.server?.fields], [[], read.fields], "so does a properties answer");
  // One with no labels keeps the labels the page holds, which never named the entry its write just added, and drops
  // nothing by them.
  const ash = { link: "x", text: "The Ash Court" };
  const added = answer(reducePage(state, { type: "sendProps", input: { title: "Mira Vell" }, ask: 1 }), { properties: { ...properties, fields: { factions: [...factions, ash] } }, links: live });
  assert.deepEqual([added.queue, added.server?.fields.factions], [[], [...factions, ash]]);
  state = reducePage(state, { type: "saveBody", req: { baseRev: 0, saveId: "a", doc: { type: "doc", content: [] } as never, newLinks: {} }, ask: 1 });
  const bare = answer(state, { bodySaved: { body: { type: "doc", content: [] }, bodyRev: 1 }, links: {} });
  assert.deepEqual([bare.queue, bare.server?.fields], [[], read.fields], "nor does a body save's answer with none");
  // Another DM took the Salt Guild away. A body save's answer drops it and the Gray Hand, whose row its labels and map
  // both lack, and keeps the Tide Wardens, which the map names, so the list shrinks.
  const saved = answer(state, { bodySaved: { body: { type: "doc", content: [] }, bodyRev: 1 }, links: live, labels: {} });
  assert.deepEqual(saved.server?.fields, { factions: [{ link: "u", text: "The Tide Wardens" }] });
  assert.deepEqual(saved.queue.map((o) => o.kind), ["read"]);
  // The read brings the Gray Hand back, and asks for no other.
  const stored = { ...read, fields: { factions: factions.slice(0, 2) }, labels: {} } as unknown as Page;
  const shown = answer(saved, { page: stored });
  assert.deepEqual([shown.queue, shown.server?.fields], [[], stored.fields]);
});

test("an entry's stored text is its handle's label before the text it holds, and its target only the map's entry of its own field", () => {
  const links = { w: { pageId: "33333333-3333-4333-8333-333333333333", title: "Mira Vell", type: "person", status: null, part: "giver", cover: null } } as never;
  const value = [{ link: "w", text: "Mira Vell" }, { link: "x", text: "Bree" }];
  assert.deepEqual(
    pagesEntries(value, "giver", links, { w: "The Harbormaster" }).map((e) => [e.link, e.target?.title ?? null, e.text]),
    [
      ["w", "Mira Vell", "The Harbormaster"],
      ["x", null, "Bree"],
    ],
  );
  assert.deepEqual(
    pagesEntries(value, "location", links, undefined).map((e) => [e.target, e.text]),
    [
      [null, "Mira Vell"],
      [null, "Bree"],
    ],
    "a map entry of another field is no target, and without labels each keeps its text",
  );
  assert.deepEqual(pagesEntries("Saltmere", "giver", links, undefined), []);
  const fields = { giver: value, status: "alive", other_names: ["Ash"] };
  assert.equal(labeledFields(fields, { w: "Mira Vell", Ash: "Bree" }), fields, "the same object when every entry holds its label");
  assert.equal(storedLabel({ w: "The Harbormaster" }, "w", "Mira Vell"), "The Harbormaster");
  assert.equal(storedLabel({ w: "The Harbormaster" }, "x", "Bree"), "Bree");
  assert.equal(storedLabel(undefined, "w", undefined), "");
});
