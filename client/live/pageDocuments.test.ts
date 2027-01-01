import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import * as Y from "yjs";
import { SECRETS_MAX } from "#shared/editor/check.ts";
import { MAX_FRAME_BYTES } from "#shared/live/limits.ts";
import type { ClientMessage } from "#shared/live/messages.ts";
import type { Page } from "#shared/pages.ts";
import { PageDocuments } from "./pageDocuments.ts";

/**
 * The tab's page store (docs/design/m5-coediting.md, sections 5.3 and 6,
 * Appendix A): what each page message leaves it holding, and the `open`s
 * it sends with `have` after a welcome or a `busy`.
 */

const PAGE = "3d4e5f6a-7b8c-4d9e-8f0a-1b2c3d4e5f6a";
const SECRET = "22222222-2222-4222-8222-222222222222";
const OTHER = "7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e";
const HISTORY = "9d0e1f2a-3b4c-4d5e-8f6a-7b8c9d0e1f2a";
const NEW_HISTORY = "1f2a3b4c-5d6e-4f7a-8b8c-9d0e1f2a3b4c";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** A document holding `words` in its map, as the server's would in its fragment. */
function docOf(words: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getText("t").insert(0, words);
  return doc;
}

const wordsOf = (doc: Y.Doc | undefined) => doc?.getText("t").toString();

function sent(state: Y.Doc, history = HISTORY) {
  return { history, sv: b64(Y.encodeStateVector(state)), state: b64(Y.encodeStateAsUpdate(state)) };
}

/** Each store a test made, whose pages close after it, so no read's wait or retry outlives the test. */
const made: Array<{ store: PageDocuments; out: ClientMessage[] }> = [];

afterEach(() => {
  for (const { store, out } of made.splice(0)) for (const m of out) if (m.t === "open") store.close(m.page);
});

function harness() {
  const out: ClientMessage[] = [];
  let open = true;
  const changed: string[] = [];
  /** Each read over HTTP the store began, answered when the test says. */
  const reads: Array<{ page: string; answer: (text: Page | null) => void; signal: AbortSignal }> = [];
  const read = (page: string, signal: AbortSignal) => new Promise<Page | null>((resolve) => reads.push({ page, answer: resolve, signal }));
  /** The text the page showed after each change. */
  const shown: string[] = [];
  const store: PageDocuments = new PageDocuments({
    send: (m) => (open ? (out.push(m), true) : false),
    read,
    onChange: (p) => {
      changed.push(p);
      shown.push(JSON.stringify(store.page(p)?.text ?? null));
    },
  });
  made.push({ store, out });
  return {
    store,
    out,
    changed,
    reads,
    shown,
    setOpen: (v: boolean) => (open = v),
    lastOpen: () => out.filter((m) => m.t === "open").at(-1) as Extract<ClientMessage, { t: "open" }>,
  };
}

const FACTS = { links: {}, images: [] };

test("an opened gives the page its documents, its order and each anchor, and a document with no history none", () => {
  const h = harness();
  h.store.open(PAGE);
  assert.deepEqual(h.out, [{ t: "open", page: PAGE, o: 0 }]);
  const body = docOf("The harbor");
  h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "read", body: sent(body), secrets: [{ id: SECRET, anchor: "AQ==", ...sent(docOf("The ferry")) }, { id: OTHER, history: null, sv: "", state: null }], facts: FACTS });
  const page = h.store.page(PAGE)!;
  assert.equal(wordsOf(page.body?.doc), "The harbor");
  assert.equal(page.body?.history, HISTORY);
  assert.deepEqual(page.order, [SECRET, OTHER]);
  assert.equal(wordsOf(page.secrets.get(SECRET)?.held?.doc), "The ferry");
  assert.equal(page.secrets.get(SECRET)?.anchor, "AQ==");
  assert.deepEqual(page.secrets.get(OTHER), { held: null, anchor: null });
  assert.deepEqual(h.changed, [PAGE]);
});

test("an answer to an open before the last changes nothing", () => {
  const h = harness();
  h.store.open(PAGE);
  h.store.open(PAGE);
  h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "read", body: sent(docOf("Old")), secrets: [], facts: FACTS });
  assert.equal(h.store.page(PAGE), null);
  h.store.receive({ t: "closed", page: PAGE, o: 0, why: "gone" });
  h.store.receive({ t: "opened", page: PAGE, o: 1, mode: "read", body: sent(docOf("New")), secrets: [], facts: FACTS });
  assert.equal(wordsOf(h.store.page(PAGE)?.body?.doc), "New");
});

test("after a welcome the page opens again with each document's history and state vector, and a difference lands on the same document", () => {
  const h = harness();
  h.store.open(PAGE);
  const server = docOf("The harbor");
  h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "read", body: sent(server), secrets: [{ id: SECRET, anchor: "AQ==", ...sent(docOf("The ferry")) }], facts: FACTS });
  const held = h.store.page(PAGE)!.body!.doc;
  h.setOpen(false);
  // The socket went away, and the server's document moved on.
  const before = Y.encodeStateVector(server);
  server.getText("t").insert(10, " at dusk");
  h.setOpen(true);
  h.store.connected();
  const again = h.lastOpen();
  assert.equal(again.o, 1);
  assert.deepEqual(again.have?.body, { history: HISTORY, sv: b64(Y.encodeStateVector(held)) });
  assert.equal(again.have?.[SECRET]?.history, HISTORY);
  h.store.receive({ t: "opened", page: PAGE, o: 1, mode: "read", body: { history: HISTORY, sv: b64(Y.encodeStateVector(server)), state: b64(Y.encodeStateAsUpdate(server, before)), diff: true }, secrets: [{ id: SECRET, anchor: "Ag==", history: HISTORY, sv: "", state: b64(Y.encodeStateAsUpdate(new Y.Doc())), diff: true }], facts: FACTS });
  const page = h.store.page(PAGE)!;
  assert.equal(page.body!.doc, held, "the same document");
  assert.equal(wordsOf(page.body!.doc), "The harbor at dusk");
  assert.equal(wordsOf(page.secrets.get(SECRET)?.held?.doc), "The ferry");
  assert.equal(page.secrets.get(SECRET)?.anchor, "Ag==");
});

test("a document sent whole under a new history replaces the one held, and a secret the page no longer lists goes", () => {
  const h = harness();
  h.store.open(PAGE);
  h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "read", body: sent(docOf("Old")), secrets: [{ id: SECRET, anchor: "AQ==", ...sent(docOf("Hidden later")) }], facts: FACTS });
  const old = h.store.page(PAGE)!.body!.doc;
  h.store.connected();
  h.store.receive({ t: "opened", page: PAGE, o: 1, mode: "read", body: sent(docOf("Built again"), NEW_HISTORY), secrets: [], facts: FACTS });
  const page = h.store.page(PAGE)!;
  assert.notEqual(page.body!.doc, old);
  assert.equal(page.body!.history, NEW_HISTORY);
  assert.equal(wordsOf(page.body!.doc), "Built again");
  assert.equal(page.secrets.size, 0);
  assert.equal((h.out[0] as { have?: unknown }).have, undefined, "the first open sent nothing");
  h.store.connected();
  assert.deepEqual(Object.keys(h.lastOpen().have ?? {}), ["body"]);
});

test("an open again names in have what fits one frame, the body and then the secrets in the page's order, so a page at the cap of secrets opens (ROOMS-OPUS-13)", () => {
  const h = harness();
  h.store.open(PAGE);
  // Each document written by many clients, so the state vectors of all of them pass one frame.
  const many = (words: string) => {
    const doc = new Y.Doc();
    for (let i = 0; i < 80; i++) {
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
      other.getText("t").insert(0, `${words} ${i} `);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    }
    return doc;
  };
  const ids = Array.from({ length: SECRETS_MAX }, (_, i) => `${String(i).padStart(8, "0")}-1f2a-4b3c-8d4e-5f6a7b8c9d0e`);
  h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "read", body: sent(many("The harbor")), secrets: ids.map((id, i) => ({ id, anchor: "AQ==", ...sent(many(`Secret ${i}`)) })), facts: FACTS });
  // The viewer's order changes, so the page's order is no longer the one the documents came in.
  const order = [...ids].reverse();
  h.store.receive({ t: "update", page: PAGE, secrets: { order } });
  h.store.connected();
  const again = h.lastOpen();
  assert.ok(Buffer.byteLength(JSON.stringify(again)) <= MAX_FRAME_BYTES, "the open fits one frame");
  const named = Object.keys(again.have ?? {});
  assert.equal(named[0], "body");
  assert.ok(named.length > 1 && named.length < SECRETS_MAX + 1, `some secrets and not all: ${named.length}`);
  assert.deepEqual(named.slice(1), order.slice(0, named.length - 1), "the secrets in the page's order");
});

test("a difference for a document the tab does not hold, the server's mistake, drops the page's documents and opens it again with no have, once", () => {
  const h = harness();
  h.store.open(PAGE);
  h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "read", body: sent(docOf("The harbor")), secrets: [{ id: SECRET, anchor: "AQ==", ...sent(docOf("The ferry")) }], facts: FACTS });
  const held = h.store.page(PAGE)!;
  h.store.connected();
  assert.deepEqual(Object.keys(h.lastOpen().have ?? {}), ["body", SECRET]);
  // A difference under a history the tab never named.
  h.store.receive({ t: "opened", page: PAGE, o: 1, mode: "read", body: { ...sent(docOf("x"), NEW_HISTORY), diff: true }, secrets: [{ id: SECRET, anchor: "AQ==", ...sent(docOf("The ferry")) }], facts: FACTS });
  assert.equal(h.store.page(PAGE), null, "nothing half applied stays");
  assert.deepEqual(h.lastOpen(), { t: "open", page: PAGE, o: 2 }, "opened again with no have");
  assert.equal(held.body!.doc.isDestroyed, true, "the documents it held went");
  h.store.receive({ t: "opened", page: PAGE, o: 2, mode: "read", body: sent(docOf("The harbor at dusk")), secrets: [], facts: FACTS });
  assert.equal(wordsOf(h.store.page(PAGE)?.body?.doc), "The harbor at dusk");

  // An update that adds a secret as a difference does the same, and a second such answer in a row ends the page.
  h.store.receive({ t: "update", page: PAGE, secrets: { add: [{ id: SECRET, anchor: "AQ==", ...sent(docOf("x")), diff: true }], order: [SECRET] }, facts: FACTS });
  assert.equal(h.store.page(PAGE), null);
  assert.deepEqual(h.lastOpen(), { t: "open", page: PAGE, o: 3 });
  h.store.receive({ t: "opened", page: PAGE, o: 3, mode: "read", body: { ...sent(docOf("x")), diff: true }, secrets: [], facts: FACTS });
  assert.deepEqual(h.out.at(-1), { t: "close", page: PAGE }, "ended, not asked a third time");
  h.store.connected();
  assert.deepEqual(h.out.at(-1), { t: "close", page: PAGE });
});

test("an update adds, removes, moves and re-anchors secrets, and takes new facts", () => {
  const h = harness();
  h.store.open(PAGE);
  h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "read", body: sent(docOf("Body")), secrets: [{ id: SECRET, anchor: "AQ==", ...sent(docOf("One")) }], facts: FACTS });
  h.store.receive({ t: "update", page: PAGE, secrets: { add: [{ id: OTHER, anchor: "Aw==", ...sent(docOf("Two")) }], order: [OTHER, SECRET], anchors: { [SECRET]: "Ag==" } }, facts: { links: { a: 1 }, images: [] } });
  let page = h.store.page(PAGE)!;
  assert.deepEqual(page.order, [OTHER, SECRET]);
  assert.equal(page.secrets.get(SECRET)?.anchor, "Ag==");
  assert.equal(wordsOf(page.secrets.get(OTHER)?.held?.doc), "Two");
  assert.deepEqual(page.facts, { links: { a: 1 }, images: [] });
  h.store.receive({ t: "update", page: PAGE, secrets: { remove: [SECRET], order: [OTHER] } });
  page = h.store.page(PAGE)!;
  assert.deepEqual([...page.secrets.keys()], [OTHER]);
  assert.deepEqual(page.facts, { links: { a: 1 }, images: [] }, "no facts, the same facts");
});

test("a reset replaces one document, and one for a secret the page does not list changes nothing", () => {
  const h = harness();
  h.store.open(PAGE);
  h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "edit", body: { history: null, sv: "", state: null }, secrets: [{ id: SECRET, history: null, sv: "", state: null }], facts: FACTS });
  assert.equal(h.store.page(PAGE)!.body, null);
  const built = docOf("Built");
  h.store.receive({ t: "reset", page: PAGE, doc: "body", history: NEW_HISTORY, state: b64(Y.encodeStateAsUpdate(built)), rebase: false });
  h.store.receive({ t: "reset", page: PAGE, doc: SECRET, history: NEW_HISTORY, state: b64(Y.encodeStateAsUpdate(docOf("Secret"))), rebase: false });
  h.store.receive({ t: "reset", page: PAGE, doc: OTHER, history: NEW_HISTORY, state: b64(Y.encodeStateAsUpdate(docOf("Not here"))), rebase: false });
  const page = h.store.page(PAGE)!;
  assert.equal(wordsOf(page.body?.doc), "Built");
  assert.equal(page.body?.history, NEW_HISTORY);
  assert.equal(wordsOf(page.secrets.get(SECRET)?.held?.doc), "Secret");
  assert.equal(page.secrets.has(OTHER), false);
  h.store.receive({ t: "mode", page: PAGE, mode: "read" });
  assert.equal(h.store.page(PAGE)!.mode, "read");
});

test("a busy closed opens the page again after its wait with what it held, and any other closed ends it", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const h = harness();
    h.store.open(PAGE);
    h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "read", body: sent(docOf("Body")), secrets: [], facts: FACTS });
    h.store.receive({ t: "closed", page: PAGE, o: 0, why: "busy", retry: 2 });
    assert.equal(h.store.page(PAGE), null);
    mock.timers.tick(1999);
    assert.equal(h.out.length, 1);
    mock.timers.tick(1);
    assert.equal(h.lastOpen().o, 1);
    assert.deepEqual(Object.keys(h.lastOpen().have ?? {}), ["body"], "the documents it held");
    h.store.receive({ t: "closed", page: PAGE, o: 1, why: "gone" });
    h.store.connected();
    assert.equal(h.out.length, 2, "a page closed for good does not open again");
    h.store.open(PAGE);
    assert.equal(h.lastOpen().have, undefined, "and its documents went");
  } finally {
    mock.timers.reset();
  }
});

test("a wait after a busy closed that a welcome overtook opens nothing once the page is held again", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const h = harness();
    h.store.open(PAGE);
    h.store.receive({ t: "opened", page: PAGE, o: 0, mode: "read", body: sent(docOf("Body")), secrets: [], facts: FACTS });
    h.store.receive({ t: "closed", page: PAGE, o: 0, why: "busy", retry: 2 });
    // The socket drops and comes back before the wait ends: the welcome opens the page at once.
    h.store.connected();
    assert.equal(h.lastOpen().o, 1);
    h.store.receive({ t: "opened", page: PAGE, o: 1, mode: "read", body: sent(docOf("Body")), secrets: [], facts: FACTS });
    const opens = h.out.length;
    mock.timers.tick(60_000);
    assert.equal(h.out.length, opens, "the wait's open never goes");
    assert.equal(wordsOf(h.store.page(PAGE)?.body?.doc), "Body", "and the page stays held");
  } finally {
    mock.timers.reset();
  }
});

test("close sends close and gives up the page's documents, and an open while the socket is away waits for the welcome", () => {
  const h = harness();
  h.setOpen(false);
  h.store.open(PAGE);
  assert.equal(h.out.length, 0);
  h.setOpen(true);
  h.store.connected();
  assert.deepEqual(h.out, [{ t: "open", page: PAGE, o: 1 }]);
  h.store.receive({ t: "opened", page: PAGE, o: 1, mode: "read", body: sent(docOf("Body")), secrets: [], facts: FACTS });
  h.store.close(PAGE);
  assert.deepEqual(h.out.at(-1), { t: "close", page: PAGE });
  assert.equal(h.store.page(PAGE), null);
  h.store.receive({ t: "update", page: PAGE, secrets: { order: [] } });
  h.store.open(PAGE);
  assert.equal(h.lastOpen().have, undefined);
});

/** A page as `GET` answers it, holding `words` in its body, with only what this test reads. */
const textOf = (words: string) => ({ body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: words }] }] }, secrets: [], links: {}, images: [] }) as unknown as Page;
const settled = () => new Promise((resolve) => setImmediate(resolve));
const EMPTY_SV = b64(Y.encodeStateVector(new Y.Doc()));
/** An `opened` whose body comes with no state, as before any writer's open built it. */
const unbuilt = (o: number, secrets: unknown[] = []) => ({ t: "opened", page: PAGE, o, mode: "read", body: { history: HISTORY, sv: EMPTY_SV, state: null }, secrets, facts: FACTS });
const NAME = "Vex Marlow";

test("the page read over HTTP keeps its body, secrets, links and images alone, never its title, fields or cover, which a hide since the read would not change (TAB-OPUS-6)", async () => {
  const h = harness();
  h.store.open(PAGE);
  h.store.receive(unbuilt(0));
  const read = { ...textOf("The ferry runs late tonight"), id: PAGE, title: `The traitor ${NAME}`, fields: { other_names: [NAME] }, cover: { asset: OTHER } };
  h.reads[0]!.answer(read as unknown as Page);
  await settled();
  assert.deepEqual(Object.keys(h.store.page(PAGE)?.text ?? {}).sort(), ["body", "images", "links", "secrets"]);
  assert.ok(h.shown.every((t) => !t.includes(NAME)));
});

test("a document with no state is shown from the page read over HTTP after the opened that sent it, never before, and an opened with every state reads nothing (ROOMS-OPUS-18)", async () => {
  const h = harness();
  h.store.open(PAGE);
  assert.equal(h.reads.length, 0, "nothing read before the opened");
  h.store.receive(unbuilt(0));
  assert.deepEqual(h.reads.map((r) => r.page), [PAGE], "read once, after the opened");
  assert.equal(h.store.page(PAGE)?.text, null, "nothing to show before the read answers");
  h.reads[0]!.answer(textOf("The ferry runs late tonight"));
  await settled();
  assert.deepEqual(h.store.page(PAGE)?.text, textOf("The ferry runs late tonight"));
  assert.deepEqual(h.changed, [PAGE, PAGE], "the read that answered changed the page");

  h.store.connected();
  h.store.receive({ t: "opened", page: PAGE, o: 1, mode: "read", body: sent(docOf("Built")), secrets: [], facts: FACTS });
  assert.equal(h.reads.length, 1, "no read for an opened with every state");
  assert.equal(h.store.page(PAGE)?.text, null);
});

test("an update that adds a secret with no state reads the page again, and a read a later one overtook shows nothing (ROOMS-OPUS-18)", async () => {
  const h = harness();
  h.store.open(PAGE);
  h.store.receive(unbuilt(0));
  // A secret shown while the first read is on its way: the page is read again once it answers, and its answer is dropped.
  h.store.receive({ t: "update", page: PAGE, secrets: { add: [{ id: SECRET, history: HISTORY, sv: EMPTY_SV, state: null }], order: [SECRET] } });
  assert.equal(h.reads.length, 1, "one read at a time");
  h.reads[0]!.answer(textOf("Before the secret"));
  await settled();
  assert.equal(h.reads.length, 2, "read again");
  assert.equal(h.store.page(PAGE)?.text, null, "the overtaken read shows nothing");
  h.reads[1]!.answer(textOf("With the secret"));
  await settled();
  assert.deepEqual(h.store.page(PAGE)?.text, textOf("With the secret"));
  // Once a text shows, a secret added with no state reads again and the text stays until the read answers.
  h.store.receive({ t: "update", page: PAGE, secrets: { add: [{ id: OTHER, history: HISTORY, sv: EMPTY_SV, state: null }], order: [SECRET, OTHER] } });
  assert.equal(h.reads.length, 3);
  assert.deepEqual(h.store.page(PAGE)?.text, textOf("With the secret"));
  h.reads[2]!.answer(textOf("With both secrets"));
  await settled();
  assert.deepEqual(h.store.page(PAGE)?.text, textOf("With both secrets"));
});

test("a read that fails leaves the page as it was and is read again after the waits a save's retry takes (ROOMS-OPUS-18)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const h = harness();
    h.store.open(PAGE);
    h.store.receive(unbuilt(0));
    h.reads[0]!.answer(null);
    await settled();
    assert.equal(h.store.page(PAGE)?.text, null, "as it was");
    mock.timers.tick(1_999);
    assert.equal(h.reads.length, 1);
    mock.timers.tick(1);
    assert.equal(h.reads.length, 2, "read again after 2 seconds");
    h.reads[1]!.answer(null);
    await settled();
    mock.timers.tick(4_000);
    assert.equal(h.reads.length, 3, "and again after 4");
    h.reads[2]!.answer(textOf("The ferry runs late tonight"));
    await settled();
    assert.deepEqual(h.store.page(PAGE)?.text, textOf("The ferry runs late tonight"));
    // A failure once a text shows keeps that text.
    h.store.receive({ t: "update", page: PAGE, secrets: { add: [{ id: SECRET, history: HISTORY, sv: EMPTY_SV, state: null }], order: [SECRET] } });
    h.reads[3]!.answer(null);
    await settled();
    assert.deepEqual(h.store.page(PAGE)?.text, textOf("The ferry runs late tonight"), "the text it showed stays");
    mock.timers.tick(2_000);
    assert.equal(h.reads.length, 5, "read again, the count of failures starting over after the read that answered");
    // A page closed meanwhile is never read again.
    h.reads[4]!.answer(null);
    await settled();
    h.store.close(PAGE);
    mock.timers.tick(60_000);
    assert.equal(h.reads.length, 5);
    // Nor one whose every document a reset gave a state while the retry waited.
    h.store.open(PAGE);
    h.store.receive(unbuilt(1));
    h.reads[5]!.answer(null);
    await settled();
    h.store.receive({ t: "reset", page: PAGE, doc: "body", history: NEW_HISTORY, state: sent(docOf("Built after the hide")).state, rebase: false });
    mock.timers.tick(60_000);
    assert.equal(h.reads.length, 6, "no read once nothing lacks a state");
  } finally {
    mock.timers.reset();
  }
});

test("a hide that lands between the opened and the read's answer never shows the text read before it: a busy close reads again after the open again, and an update or a mode reads again once the read answers (ROOMS-OPUS-18)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const h = harness();
    h.store.open(PAGE);
    h.store.receive(unbuilt(0));
    // The hide's recheck closes the subscription busy before the read's answer, which comes from before the hide.
    h.store.receive({ t: "closed", page: PAGE, o: 0, why: "busy", retry: 2 });
    h.reads[0]!.answer(textOf(`The traitor is ${NAME}`));
    await settled();
    assert.equal(h.reads.length, 1, "nothing read until the page opens again");
    mock.timers.tick(2_000);
    assert.equal(h.lastOpen().o, 1);
    h.store.receive(unbuilt(1));
    assert.equal(h.reads.length, 2);
    h.reads[1]!.answer(textOf("The traitor is hidden"));
    await settled();
    assert.deepEqual(h.store.page(PAGE)?.text, textOf("The traitor is hidden"));

    // A hide that comes as a message the subscription takes, an update or a mode, has the read on its way read again.
    for (const change of [
      { t: "update", page: PAGE, secrets: { order: [] }, facts: FACTS },
      { t: "mode", page: PAGE, mode: "read", facts: FACTS },
    ]) {
      h.store.connected();
      const o = h.lastOpen().o;
      h.store.receive(unbuilt(o));
      const before: number = h.reads.length;
      h.store.receive(change);
      h.reads[before - 1]!.answer(textOf(`The traitor is ${NAME}`));
      await settled();
      assert.equal(h.reads.length, before + 1, `${change.t}: read again`);
      h.reads[before]!.answer(textOf("The traitor is hidden"));
      await settled();
      assert.deepEqual(h.store.page(PAGE)?.text, textOf("The traitor is hidden"), change.t);
    }
    assert.ok(h.shown.every((t) => !t.includes(NAME)), "the text from before the hide never showed");
  } finally {
    mock.timers.reset();
  }
});

test("a reset that comes while the read over HTTP is on its way wins: its answer shows nothing, a page that still lacks a state reads again, and a text shown goes once every document has a state (ROOMS-OPUS-18)", async () => {
  const h = harness();
  const reset = (words: string) => ({ t: "reset", page: PAGE, doc: "body", history: NEW_HISTORY, state: sent(docOf(words)).state, rebase: false });
  h.store.open(PAGE);
  h.store.receive(unbuilt(0));
  h.store.receive(reset("Built after the hide"));
  h.reads[0]!.answer(textOf(`The traitor is ${NAME}`));
  await settled();
  assert.equal(wordsOf(h.store.page(PAGE)?.body?.doc), "Built after the hide", "the reset's state");
  assert.equal(h.store.page(PAGE)?.text, null, "the answer from before it shows nothing");
  assert.equal(h.reads.length, 1, "nothing read again: every document has a state");

  // A secret that still has no state: the page is read again, and the body shows from the reset's state all the same.
  h.store.connected();
  h.store.receive(unbuilt(1, [{ id: SECRET, history: HISTORY, sv: EMPTY_SV, state: null }]));
  h.store.receive(reset("Built again"));
  h.reads[1]!.answer(textOf(`The traitor is ${NAME}`));
  await settled();
  assert.equal(h.reads.length, 3, "read again for the secret");
  assert.equal(h.store.page(PAGE)?.text, null);
  h.reads[2]!.answer(textOf("The traitor is hidden"));
  await settled();
  assert.deepEqual(h.store.page(PAGE)?.text, textOf("The traitor is hidden"));
  assert.equal(wordsOf(h.store.page(PAGE)?.body?.doc), "Built again");

  // A text that shows goes once a reset gives the last document without one its state.
  h.store.receive({ t: "reset", page: PAGE, doc: SECRET, history: NEW_HISTORY, state: sent(docOf("The keeper drinks")).state, rebase: false });
  assert.equal(h.store.page(PAGE)?.text, null);
  assert.equal(h.reads.length, 3);
  assert.ok(h.shown.every((t) => !t.includes(NAME)), "the text from before the reset never showed");
});

test("a secret an update removes leaves the text in the same step, and any change while a document has no state reads the page again, the cut text standing meanwhile (TABS-ASTRA-01)", async () => {
  const h = harness();
  const withSecret = (words: string) => ({ ...textOf(words), secrets: [{ id: SECRET, at: 1, body: { type: "doc", content: [] }, updatedAt: "2026-12-25T00:00:00.000Z" }] }) as unknown as Page;
  h.store.open(PAGE);
  h.store.receive(unbuilt(0, [{ id: SECRET, anchor: "AQ==", ...sent(docOf("The keeper drinks")) }]));
  h.reads[0]!.answer(withSecret("The harbor"));
  await settled();
  assert.deepEqual(h.store.page(PAGE)?.text?.secrets.map((s) => s.id), [SECRET], "settled, with the secret");
  const seen: Array<string[] | undefined> = [];
  const store = h.store;
  const at = h.changed.length;
  h.store.receive({ t: "update", page: PAGE, secrets: { remove: [SECRET], order: [] }, facts: FACTS });
  seen.push(store.page(PAGE)?.text?.secrets.map((s) => s.id));
  assert.equal(h.changed.length, at + 1);
  assert.deepEqual(JSON.parse(h.shown.at(-1)!).secrets, [], "at the very onChange the text holds no removed secret");
  assert.deepEqual(seen, [[]]);
  assert.equal(h.reads.length, 2, "read again, since the body still has no state");
  assert.equal(h.store.page(PAGE)?.text?.body !== undefined, true, "the cut text stands meanwhile");
  h.reads[1]!.answer(textOf("The harbor at dusk"));
  await settled();
  // A mode with the read settled and the body still without a state reads again too.
  h.store.receive({ t: "mode", page: PAGE, mode: "read", m: 2 });
  assert.equal(h.reads.length, 3);
});

test("a read gets a signal that aborts once the read is of no use, and one that has not answered in 30 seconds counts as failed (TABS-ASTRA-02)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const h = harness();
    h.store.open(PAGE);
    h.store.receive(unbuilt(0));
    const first = h.reads[0]!;
    assert.equal(first.signal.aborted, false);
    // Opened again with every state: the read for the old subscription ends, and nothing is read.
    h.store.connected();
    h.store.receive({ t: "opened", page: PAGE, o: 1, mode: "read", body: sent(docOf("Built")), secrets: [], facts: FACTS });
    assert.equal(first.signal.aborted, true, "the page opened again");
    assert.equal(h.reads.length, 1);
    // Opened again with a document still without a state: the old read ends and a new one goes.
    h.store.connected();
    h.store.receive(unbuilt(2));
    const second = h.reads[1]!;
    h.store.connected();
    h.store.receive(unbuilt(3));
    assert.equal(second.signal.aborted, true, "opened again while it was on its way");
    const third = h.reads[2]!;
    // Every document gets a state: nothing more to read.
    h.store.receive({ t: "reset", page: PAGE, doc: "body", history: NEW_HISTORY, state: sent(docOf("Built")).state, rebase: false });
    assert.equal(third.signal.aborted, true, "every document has a state");
    // Closed: its read ends.
    h.store.connected();
    h.store.receive(unbuilt(4));
    const fourth = h.reads[3]!;
    h.store.close(PAGE);
    assert.equal(fourth.signal.aborted, true, "the page closed");

    // A read that never answers ends after 30 seconds as a failure, and is asked again 2 seconds later.
    h.store.open(PAGE);
    h.store.receive(unbuilt(5));
    const slow = h.reads[4]!;
    mock.timers.tick(29_999);
    assert.equal(slow.signal.aborted, false);
    mock.timers.tick(1);
    assert.equal(slow.signal.aborted, true, "ended at 30 seconds");
    await settled();
    assert.equal(h.store.page(PAGE)?.text, null, "the page as it was");
    mock.timers.tick(2_000);
    assert.equal(h.reads.length, 6, "asked again after a failed read's first wait");
    // A late answer to the read that timed out shows nothing.
    slow.answer(textOf(`The traitor is ${NAME}`));
    await settled();
    assert.equal(h.store.page(PAGE)?.text, null);
  } finally {
    mock.timers.reset();
  }
});

test("a secret hidden, saved and shown again never shows its words from the text read before: an update's add leaves the text as its remove does (TAB-OPUS-1)", async () => {
  const h = harness();
  const secretText = (words: string) => ({ id: SECRET, at: 1, body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: words }] }] }, updatedAt: "2026-12-25T00:00:00.000Z" });
  h.store.open(PAGE);
  // 1. The body and the secret both come with no state, and the read answers.
  h.store.receive(unbuilt(0, [{ id: SECRET, history: HISTORY, sv: EMPTY_SV, state: null }]));
  h.reads[0]!.answer({ ...textOf("The harbor"), secrets: [secretText(`The traitor is ${NAME}`)] } as unknown as Page);
  await settled();
  const shownBefore = h.shown.length;
  // 2. The secret is hidden.
  h.store.receive({ t: "update", page: PAGE, secrets: { remove: [SECRET], order: [] } });
  // 3. A DM saves it with the name taken out, which sends this tab nothing. 4. It is shown again, with no state.
  h.store.receive({ t: "update", page: PAGE, secrets: { add: [{ id: SECRET, history: NEW_HISTORY, sv: EMPTY_SV, state: null }], order: [SECRET] } });
  assert.deepEqual(h.store.page(PAGE)?.text?.secrets, [], "nothing of the secret from before its hide");
  assert.ok(h.shown.slice(shownBefore).every((t) => !t.includes(NAME)), "its old words never showed after the hide");
  // The read the hide began answers after the add, so it reads again, and only that read shows the secret.
  h.reads[1]!.answer({ ...textOf("The harbor"), secrets: [] } as unknown as Page);
  await settled();
  assert.equal(h.reads.length, 3);
  h.reads[2]!.answer({ ...textOf("The harbor"), secrets: [secretText("The traitor is hidden")] } as unknown as Page);
  await settled();
  assert.deepEqual(h.store.page(PAGE)?.text?.secrets.map((x) => x.id), [SECRET], "shown from the read after the add");
  assert.ok(h.shown.slice(shownBefore).every((t) => !t.includes(NAME)));
  // Whatever came before: an add of a secret the text holds, under a new history, cuts it at once too.
  h.store.receive({ t: "update", page: PAGE, secrets: { add: [{ id: SECRET, history: HISTORY, sv: EMPTY_SV, state: null }], order: [SECRET] } });
  assert.deepEqual(JSON.parse(h.shown.at(-1)!).secrets, [], "at the very onChange");
});

test("facts a message brings give the read text its links and images, so a page hidden since is no link in it (TAB-OPUS-2)", async () => {
  const h = harness();
  const P = "8c9d0e1f-2a3b-4c4d-8e5f-6a7b8c9d0e1f";
  h.store.open(PAGE);
  h.store.receive(unbuilt(0));
  h.reads[0]!.answer({ ...textOf("Ask the keeper"), links: { [P]: { page: P, title: "Hidden Heron" } } } as unknown as Page);
  await settled();
  assert.deepEqual(Object.keys(h.store.page(PAGE)!.text!.links), [P]);
  h.store.receive({ t: "update", page: PAGE, secrets: { order: [] }, facts: FACTS });
  assert.deepEqual(h.store.page(PAGE)!.text!.links, {}, "an update's facts");
  assert.ok(!h.shown.at(-1)!.includes("Hidden Heron"), "at the very onChange");
  h.reads.at(-1)!.answer({ ...textOf("Ask the keeper"), links: { [P]: { page: P, title: "Hidden Heron" } } } as unknown as Page);
  await settled();
  h.store.receive({ t: "mode", page: PAGE, mode: "read", m: 3, facts: { links: {}, images: [] } });
  assert.deepEqual(h.store.page(PAGE)!.text!.links, {}, "a mode's facts");
});

test("a new open ends the old read, its retry and its count of failures, so its first failure waits 2 seconds (TAB-OPUS-4)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const h = harness();
    h.store.open(PAGE);
    h.store.receive(unbuilt(0));
    for (const wait of [2_000, 4_000, 8_000]) {
      h.reads.at(-1)!.answer(null);
      await settled();
      mock.timers.tick(wait);
    }
    const before = h.reads.at(-1)!;
    h.store.connected();
    assert.equal(before.signal.aborted, true, "the old read ends");
    h.store.receive(unbuilt(1));
    const reads = h.reads.length;
    h.reads.at(-1)!.answer(null);
    await settled();
    mock.timers.tick(2_000);
    assert.equal(h.reads.length, reads + 1, "the first failure of the new open waits the first step");
  } finally {
    mock.timers.reset();
  }
});

test("dispose ends every page with nothing sent: reads, retries and waits after busy end, and the documents go (TAB-OPUS-5)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const h = harness();
    h.store.open(PAGE);
    h.store.open(OTHER);
    h.store.receive(unbuilt(0));
    h.store.receive({ t: "opened", page: OTHER, o: 1, mode: "read", body: sent(docOf("Other")), secrets: [], facts: FACTS });
    const held = h.store.page(OTHER)!;
    h.store.receive({ t: "closed", page: OTHER, o: 1, why: "busy", retry: 2 });
    const sentBefore = h.out.length;
    const read = h.reads[0]!;
    h.store.dispose();
    assert.equal(h.out.length, sentBefore, "nothing sent");
    assert.equal(read.signal.aborted, true, "the read ends");
    assert.equal(held.body!.doc.isDestroyed, true, "the documents go");
    assert.equal(h.store.page(PAGE), null);
    mock.timers.tick(120_000);
    assert.equal(h.out.length, sentBefore, "no wait after busy opens anything");
    assert.equal(h.reads.length, 1, "no retry reads");
    h.store.connected();
    assert.equal(h.out.length, sentBefore, "and a welcome opens nothing");
  } finally {
    mock.timers.reset();
  }
});
