import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pageWideFields, type LinkMap, type Page, type PageProperties, type PropertiesInput } from "#shared/pages.ts";
import { OTHER_NAMES } from "#shared/pageTypes.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { bodyElements } from "../components/bodyElements.ts";
import { PageSession } from "../editor/session.ts";
import { ApiError } from "./api.ts";
import { pagesTitles } from "./copyProps.ts";
import type { Edits } from "./deviceStore.ts";
import { duplicate, forgetAdded, NOT_COPIED_YET } from "./duplicating.ts";
import type { ScreenSession } from "./pageSession.ts";
import { closedUnsaved, closeStore, PageStore, type PageStoreDeps, type PageTransport } from "./pageStore.ts";
import { pagesEntries, TITLE } from "./pageState.ts";
import { PAGE_WORDS } from "./pageWords.ts";
import { storeWrites, TrueValues } from "./trueValues.ts";

/**
 * **Duplicate** sends the page's last writes first and waits for them,
 * with the screen still open, so the copy holds what its writer last
 * typed (docs/design/m4-audiences.md, section 5.6, as D-261202-33 has it
 * for **Delete page**). `settle()` answers whether they were all stored,
 * and the copy is made only when they were (D-261207-11).
 */

const quiet = () => undefined;
// The editor's session listens to the connection and the tab's visibility, which these stand in for.
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
Object.assign(globalThis, { addEventListener: quiet, removeEventListener: quiet, document: { visibilityState: "visible", addEventListener: quiet, removeEventListener: quiet } });

const CAMPAIGN = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const PAGE = "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b";

const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const page = (title: string): Page => ({ id: PAGE, type: "place", title, audience: { kind: "dms", readers: [] }, fields: {}, body: doc("A"), bodyRev: 1, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] });
const properties = (body: PropertiesInput): { properties: PageProperties; links: LinkMap } => ({ properties: { id: PAGE, type: "place", title: String(body.title ?? "Saltmere"), fields: {}, updatedAt: "" }, links: {} });

type Write = { body: PropertiesInput; answer: () => void; fail: (error: unknown) => void };

function store(overrides: Partial<PageTransport> = {}, deps: Partial<PageStoreDeps> = {}): { store: PageStore; writes: Write[]; timers: Array<{ ms: number; run: () => void }> } {
  const writes: Write[] = [];
  const timers: Array<{ ms: number; run: () => void }> = [];
  const made = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => Promise.resolve(page("Saltmere")),
        write: (body) =>
          new Promise<{ properties: PageProperties; links: LinkMap }>((resolve, reject) => {
            writes.push({ body, answer: () => resolve(properties(body)), fail: reject });
          }),
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
        ...overrides,
      },
      generation: () => 0,
      schedule: (run, ms) => {
        const timer = { ms, run };
        timers.push(timer);
        return () => {
          const at = timers.indexOf(timer);
          if (at !== -1) timers.splice(at, 1);
        };
      },
      signedOut: () => undefined,
      retry: () => undefined,
      ...deps,
    },
  );
  return { store: made, writes, timers };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/** What `settle()` answered, or "waiting" while it has not. */
function watch(answer: Promise<boolean>): { now: () => boolean | "waiting" } {
  let got: boolean | "waiting" = "waiting";
  void answer.then((value) => (got = value));
  return { now: () => got };
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  forgetAdded();
});

test("settling sends the title typed just before without its pause, finishes the editor's edits, and answers true once both are stored, the store still open", async () => {
  const { store: s, writes } = store();
  await tick();
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
  let finished = (_stored: boolean) => {};
  const order: string[] = [];
  s.beforeCopy(() => {
    order.push("editor");
    return new Promise<boolean>((r) => (finished = r));
  });
  const settled = watch(s.settle());
  await tick();
  assert.deepEqual(
    writes.map((w) => w.body),
    [{ title: "Saltmere Ruins" }],
    "the title goes at once, as a blur would send it",
  );
  assert.deepEqual(order, ["editor"]);
  writes[0]?.answer();
  await tick();
  assert.equal(settled.now(), "waiting", "the editor's last save is still out");
  finished(true);
  await tick();
  assert.equal(settled.now(), true);
  assert.equal(s.snapshot().ended, false, "the page stays open");
  assert.equal(s.snapshot().closing, false);
});

test("a store with nothing to send answers true at once, and one whose write is still unsent after 10 seconds answers false", async () => {
  const { store: s, writes, timers } = store();
  await tick();
  assert.equal(await s.settle(), true);
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
  const settled = watch(s.settle());
  await tick();
  assert.equal(writes.length, 1);
  assert.equal(settled.now(), "waiting");
  const bound = timers.find((t) => t.ms === 10_000);
  assert.ok(bound, "a 10-second bound");
  bound.run();
  await tick();
  assert.equal(settled.now(), false, "the title was not stored by then");
  // The write still lands later, as any write does, and the next settle finds it stored.
  writes[0]?.answer();
  await tick();
  assert.equal(await s.settle(), true);
});

test("a refused title write makes settle answer false, and so does its words kept until the title is typed again", async () => {
  const { store: s, writes } = store();
  await tick();
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
  const settled = watch(s.settle());
  await tick();
  writes[0]?.fail(new ApiError(400, "invalid_body", null, { field: "title" }));
  await tick();
  assert.equal(settled.now(), false);
  assert.equal(s.snapshot().drafts[TITLE]?.state, "refused", "the screen still shows the title as typed");
  assert.equal(await s.settle(), false, "the refusal it keeps still says the title is not stored");
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere" });
  const again = watch(s.settle());
  await tick();
  writes[1]?.answer();
  await tick();
  assert.equal(again.now(), true);
});

test("an editor whose last save is refused, in conflict or failed answers false, and settle answers so without waiting for the store", async () => {
  for (const finish of [() => Promise.resolve(false), () => Promise.reject(new Error("the editor failed"))]) {
    const { store: s, writes, timers } = store();
    await tick();
    s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
    s.beforeCopy(() => Promise.resolve(true));
    s.beforeCopy(finish);
    const settled = watch(s.settle());
    await tick();
    assert.equal(writes.length, 1, "the title is out");
    assert.equal(settled.now(), false);
    assert.equal(timers.filter((t) => t.ms === 10_000).length, 0, "the bound is cancelled");
  }
});

test("a write held for the connection goes again at once, and counts as stored only once it is", async () => {
  for (const lands of [true, false]) {
    const { store: s, writes, timers } = store();
    await tick();
    s.keepCopies({ sending: () => Promise.resolve(true), current: () => Promise.resolve(true) });
    s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
    s.dispatch({ type: "submit", key: TITLE });
    await tick();
    writes[0]?.fail(new ApiError(0, "network", null));
    await tick();
    assert.equal(s.snapshot().held.length, 1, "the title waits for the connection");
    const settled = watch(s.settle());
    await tick();
    assert.equal(writes.length, 2, "it goes again with the settle, before its own retry");
    if (lands) {
      writes[1]?.answer();
      await tick();
      assert.equal(settled.now(), true);
      continue;
    }
    writes[1]?.fail(new ApiError(0, "network", null));
    await tick();
    assert.equal(s.snapshot().held.length, 1);
    assert.equal(settled.now(), "waiting", "a held write may still go within the bound");
    timers.find((t) => t.ms === 10_000)?.run();
    await tick();
    assert.equal(settled.now(), false);
  }
});

test("an editor whose last save is still unanswered after 10 seconds counts as not stored", async () => {
  const { store: s, timers } = store();
  await tick();
  s.beforeCopy(() => new Promise<boolean>(() => undefined));
  const settled = watch(s.settle());
  await tick();
  assert.equal(settled.now(), "waiting");
  timers.find((t) => t.ms === 10_000)?.run();
  await tick();
  assert.equal(settled.now(), false);
});

test("a copy's properties still held for the connection as the page closes count as not stored", async () => {
  const { store: s, writes } = store();
  await tick();
  s.keepCopies({ sending: () => Promise.resolve(true), current: () => Promise.resolve(true) });
  void s.sendProperties({ title: "Saltmere Ruins" }).catch(() => undefined);
  await tick();
  writes[0]?.fail(new ApiError(0, "network", null));
  await tick();
  assert.equal(s.snapshot().held.length, 1, "the copy's write waits for the connection");
  const settled = watch(s.settle());
  await tick();
  writes[1]?.fail(new ApiError(0, "network", null));
  await tick();
  assert.equal(settled.now(), "waiting");
  // The reader leaves: the store ends with nothing left it can send, the copy's write still held.
  s.close();
  await tick();
  assert.equal(s.snapshot().ended, true);
  assert.equal(s.snapshot().held.length, 1);
  assert.equal(settled.now(), false);
});

test("an Other name left typed in its field counts as not stored, whether its own check or the server refused it, and a names refusal with nothing left typed does not", async () => {
  const { store: s, writes } = store();
  await tick();
  // Past 80 characters its own check refuses it on blur, which sends nothing and leaves it typed (M4F-SOL-02).
  s.dispatch({ type: "openName" });
  s.dispatch({ type: "typeName", value: "N".repeat(81) });
  s.dispatch({ type: "submitName" });
  assert.notEqual(s.snapshot().namesError, null);
  assert.equal(s.snapshot().nameDraft?.submitted, false);
  assert.equal(await s.settle(), false);
  assert.equal(writes.length, 0, "no names write was ever asked for");
  // Emptied, the field adds nothing, and the words from before the tap no longer refuse the copy.
  s.dispatch({ type: "typeName", value: "" });
  s.dispatch({ type: "submitName" });
  assert.equal(s.snapshot().nameDraft, null);
  assert.notEqual(s.snapshot().namesError, null);
  assert.equal(await s.settle(), true);
  // A name the server refused before the tap stays typed in its field, so it still refuses the copy.
  s.dispatch({ type: "openName" });
  s.dispatch({ type: "typeName", value: "Harbormaster" });
  s.dispatch({ type: "submitName" });
  await tick();
  assert.deepEqual(writes[0]?.body, { otherNames: ["Harbormaster"], otherNamesBase: [] });
  writes[0]?.fail(new ApiError(400, "invalid_body", null, { field: "otherNames" }));
  await tick();
  assert.equal(s.snapshot().nameDraft?.value, "Harbormaster");
  assert.equal(await s.settle(), false);
  s.dispatch({ type: "typeName", value: "" });
  s.dispatch({ type: "submitName" });
  assert.equal(await s.settle(), true);
});

test("a Change type on its way counts for Reload's question with no field typed, and stops counting once refused, since the screen shows the server's type again (H-M5A1-04)", async () => {
  const retypes: Array<(error: unknown) => void> = [];
  const { store: s } = store({ retype: () => new Promise((_resolve, reject) => retypes.push(reject)) });
  await tick();
  assert.equal(s.unsaved(), false);
  const retyped = s.changeType("lore");
  await tick();
  assert.equal(retypes.length, 1, "the write is out");
  assert.equal(s.unsaved(), true, "out, though every field is stored");
  retypes[0]?.(new ApiError(409, "page_limit", null, { max: 100, cap: "campaign" }));
  assert.equal(await retyped, false);
  assert.equal(s.unsaved(), false);
});

test("a Change type the free-disk floor stops says the type isn't changed, as the floor's other refusals word it", async () => {
  const { store: s } = store({ retype: () => Promise.reject(new ApiError(507, "storage_full", null)) });
  await tick();
  assert.equal(await s.changeType("lore"), false);
  assert.equal(s.snapshot().typeError, PAGE_WORDS.typeShortOfSpace);
});

test("a Change type refused before the copy was asked for does not refuse it, and one it waited on does", async () => {
  const retypes: Array<(error: unknown) => void> = [];
  const { store: s } = store({ retype: () => new Promise((_resolve, reject) => retypes.push(reject)) });
  await tick();
  const first = s.changeType("lore");
  await tick();
  retypes[0]?.(new ApiError(409, "page_limit", null, { max: 100, cap: "campaign" }));
  assert.equal(await first, false);
  assert.notEqual(s.snapshot().typeError, null, "the screen says why, on the page's own type");
  assert.equal(await s.settle(), true);
  void s.changeType("lore");
  const settled = watch(s.settle());
  await tick();
  retypes[1]?.(new ApiError(409, "page_limit", null, { max: 100, cap: "campaign" }));
  await tick();
  assert.equal(settled.now(), false);
});

test("a store whose sign-in ended, that ended with a write out, or that another sign-in took over answers false", async () => {
  const { store: s } = store();
  await tick();
  s.end();
  assert.equal(await s.settle(), false);
  // A Change type out as the store ends is dropped unanswered, which leaves no draft or words to tell it by.
  const { store: dropping } = store({ retype: () => new Promise(() => undefined) });
  await tick();
  const changing = dropping.changeType("lore");
  const dropped = watch(dropping.settle());
  await tick();
  dropping.end();
  await tick();
  assert.equal(await changing, false);
  assert.equal(dropped.now(), false);
  const { store: taken, writes } = store();
  await tick();
  taken.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
  const settled = watch(taken.settle());
  await tick();
  writes[0]?.fail(new ApiError(409, "session_changed", null));
  await tick();
  assert.equal(settled.now(), false);
  // Taken over while only a read is out, so no write is dropped, and the screen's drafts go with the sign-in.
  let reads = 0;
  let refuseRead = (_error: unknown) => {};
  const { store: reading } = store({ read: () => (++reads === 1 ? Promise.resolve(page("Saltmere")) : new Promise<Page>((_resolve, reject) => (refuseRead = reject))) });
  await tick();
  let finished = (_stored: boolean) => {};
  reading.beforeCopy(() => new Promise<boolean>((resolve) => (finished = resolve)));
  reading.dispatch({ type: "read" });
  const read = watch(reading.settle());
  await tick();
  refuseRead(new ApiError(409, "session_changed", null));
  await tick();
  assert.equal(reading.snapshot().sessionChanged, true);
  finished(true);
  await tick();
  assert.equal(read.now(), false);
});

test("a final body save in conflict sends no copy: the page stays open with the editor's text and says it isn't copied yet", async () => {
  // The real store and editor session, as the page's screen wires them, with the body route answering 409 page_changed.
  let conflicts = 0;
  const { store: s } = store({
    saveBody: () => {
      conflicts += 1;
      return Promise.reject(new ApiError(409, "page_changed", null, { bodyRev: 2, secrets: [] }));
    },
  });
  await tick();
  const editor = new PageSession({ rev: 1, doc: editorSchema.nodeFromJSON(doc("A")), signedIn: () => true, signedOut: quiet, send: (req, signal, after) => s.saveBody(req, signal, after) });
  s.beforeCopy(() => editor.finish());
  editor.edited(editorSchema.nodeFromJSON(doc("Typed just before the copy")));
  const asked: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    asked.push(String(input));
    return Promise.reject(new Error("no request should go"));
  }) as typeof fetch;
  const session: ScreenSession = { since: 0, startedBound: true, bind: () => Promise.resolve("s1"), run: (call) => call("s1") };
  let made = 0;
  const done = await duplicate({ session, campaignId: CAMPAIGN, pageId: PAGE, settle: () => s.settle(), made: () => made++ });
  assert.deepEqual(done, { refused: NOT_COPIED_YET, again: false });
  assert.equal(NOT_COPIED_YET, "Your last changes to this page aren't saved, so it isn't copied yet.");
  assert.equal(conflicts, 1, "the editor's last save went at once and met the conflict");
  assert.deepEqual(asked, [], "no copy was asked for");
  assert.equal(made, 0);
  assert.equal(editor.view().halt?.kind, "conflict", "the editor still shows the conflict");
  assert.equal(s.snapshot().ended, false, "the page stays open");
  editor.end();
});

test("Change type's answer gives the page its link map with the labels it came with (M4C3-OPUS-13)", async () => {
  const links = { h: { pageId: CAMPAIGN, title: "Mira Vell", type: "person", status: null, part: "body", cover: null } } as unknown as LinkMap;
  const { store: made } = store({ retype: () => Promise.resolve({ properties: { id: PAGE, type: "person", title: "Saltmere", fields: {}, updatedAt: "" }, links, labels: { h: "The Harbormaster" } }) });
  await tick();
  await made.changeType("person");
  await tick();
  assert.deepEqual([made.snapshot().server?.links, made.snapshot().server?.labels], [links, { h: "The Harbormaster" }]);
});

test("a body save's answer gives the page its link map with the labels it came with, and the body it sent those labels, so the body drawn without the editor copies the stored text (M4C3-OPUS-14)", async () => {
  const H = "4b1c2d3e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
  const MIRA = "5c2d3e4f-6071-4b8c-9daf-1e2f3a4b5c6d";
  const mentioned = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "pageMention", attrs: { link: H, text } }, { type: "text", text: " at dawn." }] }] });
  const links = { [H]: { pageId: MIRA, title: "Mira Vell", type: "person", status: null, part: "body", cover: null } } as unknown as LinkMap;
  const { store: s } = store({
    read: () => Promise.resolve({ ...page("Saltmere"), body: mentioned("Mira Vell"), links, labels: { [H]: "Mira Vell" } }),
    // Another DM hid her name and moved her page to the trash since this read, so the map leaves her out.
    saveBody: () => Promise.resolve({ bodyRev: 2, links: {}, images: [], labels: { [H]: "The Harbormaster" } }),
  });
  await tick();
  // The DM's editor still holds the name it opened with as the mention's text, and saves it.
  await s.saveBody({ baseRev: 1, saveId: randomUUID(), doc: mentioned("Mira Vell") as never, newLinks: {} });
  await tick();
  const server = s.snapshot().server!;
  assert.deepEqual([server.links, server.labels], [{}, { [H]: "The Harbormaster" }]);
  // The body drawn without the editor from the page as it stands, as the editor's failure line shows it: its mention,
  // whose target left the map, holds the stored text, which a copy of it takes.
  const drawn = renderToStaticMarkup(createElement("div", null, bodyElements(server.body, { links: server.links, campaignId: CAMPAIGN })));
  assert.ok(drawn.includes('data-text="The Harbormaster"') && !drawn.includes("Mira Vell"), drawn);
});

/** A page of a person that mentions itself as `text`, whose link row's label is `label`, and the map it reads. */
function selfMention(text: string, label: string): { page: Page; links: LinkMap; handle: string } {
  const handle = "6d3e4f50-7182-4c9d-8eb0-2f3a4b5c6d7e";
  const links = { [handle]: { pageId: PAGE, title: "Mira Vell", type: "person", status: null, part: "body", cover: null } } as unknown as LinkMap;
  const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "pageMention", attrs: { link: handle, text } }, { type: "text", text: " at dawn." }] }] };
  return { page: { ...page("Mira Vell"), type: "person", body, links, labels: { [handle]: label } }, links, handle };
}

/** The body drawn without the editor from the page as the store holds it, as the editor's failure line shows it. */
function drawnBody(s: PageStore): string {
  const server = s.snapshot().server!;
  return renderToStaticMarkup(createElement("div", null, bodyElements(server.body, { links: server.links, campaignId: CAMPAIGN })));
}

test("an alias's answer gives the body kept the labels it came with, so with the read after it failed, the body drawn without the editor copies the alias (M4C3-ASTRA-14)", async () => {
  const { page: read, links, handle } = selfMention("Mira Vell", "Mira Vell");
  let reads = 0;
  const { store: s } = store({
    // The read after the alias meets no answer.
    read: () => (++reads === 1 ? Promise.resolve(read) : Promise.reject(new ApiError(0, "network", null))),
    // An alias rewrites the label of every link to the page, its own mention's included.
    write: (body) =>
      Promise.resolve({
        properties: { id: PAGE, type: "person", title: "Mira Vell", fields: {}, updatedAt: "", values: { alias: String(body.alias), fields: {}, parts: [{ part: "title", audience: "dms", readers: [] }], linkedFrom: 0 } } as unknown as PageProperties,
        links,
        labels: { [handle]: String(body.alias) },
      }),
  });
  await tick();
  const values = new TrueValues({ ...storeWrites(s), title: () => "Mira Vell", page: () => null, moved: quiet, stands: () => true, signedOut: quiet });
  assert.equal(await values.setAlias("The Harbormaster"), true);
  await tick();
  assert.deepEqual([reads, s.snapshot().view, s.snapshot().server?.values?.alias, s.snapshot().server?.labels], [2, "ready", "The Harbormaster", { [handle]: "The Harbormaster" }]);
  // The live name is the DM's to read, and a copy takes the mention's stored text, which every reader of the page may read.
  const drawn = drawnBody(s);
  assert.ok(drawn.includes('data-text="The Harbormaster"') && !drawn.includes('data-text="Mira Vell"'), drawn);
  values.end();
});

test("Other names moved to a list only the DMs read give the body kept the label the write left, so with the read after it failed, the body drawn without the editor copies that label (M4C3-ASTRA-14)", async () => {
  // The mention was picked as "Ash", a page-wide Other name, which a list only the DMs read holds as well.
  const { page: mentioned, links, handle } = selfMention("Ash", "Ash");
  const values = (wide: string[]) => ({ alias: null, fields: wide.length === 0 ? {} : { [OTHER_NAMES]: wide }, parts: [{ part: OTHER_NAMES, audience: "dms", readers: [] }], linkedFrom: 0 });
  const read = { ...mentioned, fields: { [OTHER_NAMES]: ["Ash", "The Widow"] }, values: values(["Ash"]) } as unknown as Page;
  let reads = 0;
  const sent: PropertiesInput[] = [];
  const { store: s } = store({
    read: () => (++reads === 1 ? Promise.resolve(read) : Promise.reject(new ApiError(0, "network", null))),
    // Taking "Ash" off the page-wide list hides it, so each label that held it becomes the page's page-wide title.
    write: (body) => {
      sent.push(body);
      return Promise.resolve({
        properties: { id: PAGE, type: "person", title: "Mira Vell", fields: { [OTHER_NAMES]: ["Ash", "The Widow"] }, updatedAt: "", values: values([]) } as unknown as PageProperties,
        links,
        labels: { [handle]: "Mira Vell" },
      });
    },
  });
  await tick();
  s.dispatch({ type: "removeName", name: "Ash" });
  await tick();
  assert.deepEqual(sent, [{ otherNames: [], otherNamesBase: ["Ash"] }]);
  s.dispatch({ type: "read" });
  await tick();
  assert.deepEqual([reads, s.snapshot().view, s.snapshot().server?.labels], [2, "ready", { [handle]: "Mira Vell" }]);
  const drawn = drawnBody(s);
  assert.ok(drawn.includes('data-text="Mira Vell"') && !drawn.includes("Ash"), drawn);
});

test("a body save after another DM hid a name gives the pages fields the page keeps its labels, so each entry of the panel, the page-wide one's, the one only the DMs read and one whose page went to the trash, and the copy's kept text, hold the stored text (M4C3-SOL-07)", async () => {
  const [W, N] = ["7e4f5061-8293-4dae-9fc1-3a4b5c6d7e8f", "8f506172-93a4-4ebf-8ad2-4b5c6d7e8f90"];
  const [MIRA, SALT] = ["5c2d3e4f-6071-4b8c-9daf-1e2f3a4b5c6d", "6d3e4f50-7182-4c9d-8eb0-2f3a4b5c6d7f"];
  const live = { [W]: { pageId: MIRA, title: "Mira Vell", type: "person", status: null, part: "giver", cover: null }, [N]: { pageId: SALT, title: "Saltmere", type: "place", status: null, part: "location", cover: null } } as unknown as LinkMap;
  // A quest whose Quest giver is Mira Vell, and whose Location only the DMs read is Saltmere.
  const read = {
    ...page("The Lamp"),
    type: "quest",
    fields: { giver: [{ link: W, text: "Mira Vell" }], location: [{ link: N, text: "Saltmere" }] },
    values: { alias: null, fields: {}, parts: [{ part: "location", audience: "dms", readers: [] }], linkedFrom: 0 },
    links: live,
    labels: { [W]: "Mira Vell", [N]: "Saltmere" },
  } as unknown as Page;
  // Another DM gave each an alias since this read, which rewrote the quest's fields and moved no revision, then moved
  // them to the trash before the second save.
  const labels = { [W]: "The Harbormaster", [N]: "The Salt Cellar" };
  const answers = [{ bodyRev: 2, links: live, images: [], labels }, { bodyRev: 3, links: {}, images: [], labels }];
  const { store: s } = store({ read: () => Promise.resolve(read), saveBody: () => Promise.resolve(answers.shift()) });
  await tick();
  const panel = () => {
    const server = s.snapshot().server!;
    const entries = [...pagesEntries(pageWideFields(server).giver, "giver", server.links, server.labels), ...pagesEntries(server.fields.location, "location", server.links, server.labels)];
    return entries.map((e) => [e.target?.pageId ?? null, e.text]);
  };
  assert.deepEqual(panel(), [
    [MIRA, "Mira Vell"],
    [SALT, "Saltmere"],
  ]);
  // An edit of the body that names neither.
  await s.saveBody({ baseRev: 1, saveId: randomUUID(), doc: doc("Bring rope.") as never, newLinks: {} });
  await tick();
  assert.deepEqual(panel(), [
    [MIRA, "The Harbormaster"],
    [SALT, "The Salt Cellar"],
  ]);
  // Should Change type drop the Quest giver, the copy keeps the stored text, never the name from before the hide.
  assert.deepEqual(pagesTitles(s, { fields: { giver: [{ link: W }] } }, null), { giver: "The Harbormaster" });
  await s.saveBody({ baseRev: 2, saveId: randomUUID(), doc: doc("Bring more rope.") as never, newLinks: {} });
  await tick();
  assert.deepEqual(panel(), [
    [null, "The Harbormaster"],
    [null, "The Salt Cellar"],
  ]);
  const held = JSON.stringify(s.snapshot().server?.fields);
  assert.ok(!held.includes("Mira Vell") && !held.includes("Saltmere"), held);
});

test("a body save after another DM hid a name and took its entry away drops the entry, the page-wide Quest giver's and the Location only the DMs read, so neither the panel nor the copy's kept text holds the name before the read it asks for shows the fields as stored (M4C3-ASTRA-15)", async () => {
  const [W, N, P] = ["7e4f5061-8293-4dae-9fc1-3a4b5c6d7e8f", "8f506172-93a4-4ebf-8ad2-4b5c6d7e8f90", "90617283-a4b5-4fc0-9be3-5c6d7e8f9a01"];
  const [MIRA, SALT, DOCKS] = ["5c2d3e4f-6071-4b8c-9daf-1e2f3a4b5c6d", "6d3e4f50-7182-4c9d-8eb0-2f3a4b5c6d7f", "7e4f5061-8293-4dae-8fc1-3a4b5c6d7e80"];
  const target = (pageId: string, title: string, part: string) => ({ pageId, title, type: part === "giver" ? "person" : "place", status: null, part, cover: null });
  const live = { [W]: target(MIRA, "Mira Vell", "giver"), [N]: target(SALT, "Saltmere", "location"), [P]: target(DOCKS, "The Docks", "location") } as unknown as LinkMap;
  // A quest whose Quest giver is Mira Vell, and whose Location is Saltmere for the DMs and the Docks for the party.
  const read = {
    ...page("The Lamp"),
    type: "quest",
    fields: { giver: [{ link: W, text: "Mira Vell" }], location: [{ link: N, text: "Saltmere" }] },
    values: { alias: null, fields: { location: [{ link: P, text: "The Docks" }] }, parts: [{ part: "location", audience: "dms", readers: [] }], linkedFrom: 0 },
    links: live,
    labels: { [W]: "Mira Vell", [N]: "Saltmere", [P]: "The Docks" },
  } as unknown as Page;
  // Another DM hid Mira and Saltmere, then took both out of the quest, which deleted their rows and moved no
  // revision, so the Docks stand as the Location every DM reads.
  const stored = { ...read, fields: { location: [{ link: P, text: "The Docks" }] }, values: { alias: null, fields: {}, parts: [], linkedFrom: 0 }, links: { [P]: live[P] }, labels: { [P]: "The Docks" } } as unknown as Page;
  let reads = 0;
  let answerRead = (_page: Page) => {};
  const { store: s } = store({
    read: () => (++reads === 1 ? Promise.resolve(read) : new Promise<Page>((r) => (answerRead = r))),
    saveBody: () => Promise.resolve({ bodyRev: 2, links: { [P]: live[P] }, images: [], labels: { [P]: "The Docks" } }),
  });
  await tick();
  const panel = () => {
    const server = s.snapshot().server!;
    const only = server.values?.parts.some((p) => p.part === "location") === true ? server.fields.location : undefined;
    const wide = pageWideFields(server);
    return [pagesEntries(wide.giver, "giver", server.links, server.labels), pagesEntries(wide.location, "location", server.links, server.labels), pagesEntries(only, "location", server.links, server.labels)].map((entries) => entries.map((e) => [e.target?.pageId ?? null, e.text]));
  };
  assert.deepEqual(panel(), [[[MIRA, "Mira Vell"]], [[DOCKS, "The Docks"]], [[SALT, "Saltmere"]]]);
  // An edit of the body that names none of them.
  await s.saveBody({ baseRev: 1, saveId: randomUUID(), doc: doc("Bring rope.") as never, newLinks: {} });
  await tick();
  assert.equal(reads, 2, "the page is read again");
  assert.deepEqual(panel(), [[], [[DOCKS, "The Docks"]], []], "while that read is out, the panel draws neither entry");
  assert.equal(pagesTitles(s, { fields: { giver: [{ link: W }], location: [{ link: N }] } }, null), null, "and the copy keeps neither name");
  const held = JSON.stringify([s.snapshot().server?.fields, s.snapshot().server?.values]);
  assert.ok(!held.includes("Mira Vell") && !held.includes("Saltmere"), held);
  answerRead(stored);
  await tick();
  assert.deepEqual(panel(), [[], [[DOCKS, "The Docks"]], []]);
  assert.deepEqual(s.snapshot().server?.fields, stored.fields);
  await tick();
  assert.equal(reads, 2, "and that read asks for no other");
});

test("the store counts for Reload's question while a title is typed, out, refused or held, and a closed one while its last write is out (H-M5A1-04)", async () => {
  const { store: s, writes } = store();
  await tick();
  s.keepCopies({ sending: () => Promise.resolve(true), current: () => Promise.resolve(true) });
  assert.equal(s.unsaved(), false);
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
  assert.equal(s.unsaved(), true, "typed");
  s.dispatch({ type: "submit", key: TITLE });
  await tick();
  assert.equal(writes.length, 1);
  assert.equal(s.unsaved(), true, "out");
  writes[0]?.fail(new ApiError(400, "invalid_body", null, { field: "title" }));
  await tick();
  assert.equal(s.unsaved(), true, "refused, its words on screen");
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere" });
  s.dispatch({ type: "submit", key: TITLE });
  await tick();
  writes[1]?.fail(new ApiError(0, "network", null));
  await tick();
  assert.equal(s.snapshot().held.length, 1);
  assert.equal(s.unsaved(), true, "held for the connection");
  s.resend();
  await tick();
  writes[2]?.answer();
  await tick();
  assert.equal(s.unsaved(), false, "stored");

  assert.equal(closedUnsaved(), false);
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere Deeps" });
  closeStore("reload-test", s);
  await tick();
  assert.equal(writes.length, 4, "closing sends the title");
  assert.equal(closedUnsaved(), true, "the closed screen's write is out");
  writes[3]?.answer();
  await tick();
  assert.equal(closedUnsaved(), false);
});

test("a real name typed here is the screen's own only with the cover it showed: one that comes with another DM's cover shows it, and is nobody's surprise once shared (MEMBERS-FIRST-OPUS-12)", async () => {
  const face = { id: "9f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6c", width: 640, height: 480, phone: false, x: 0.5, y: 0.5, description: "A face" };
  const values = (valueAt: string) => ({ alias: "The Harbormaster", fields: {}, parts: [{ part: "title", audience: "dms" as const, readers: [], valueAt }], linkedFrom: 0 });
  let answer = { valueAt: "2.000000", cover: null as Page["cover"] };
  const { store: s } = store({
    read: () => Promise.resolve({ ...page("Mira Vell"), values: values("1.000000") }),
    write: (body) => Promise.resolve({ properties: { ...properties(body).properties, values: values(answer.valueAt), cover: answer.cover }, links: {} }),
  });
  await tick();
  const rename = async (title: string) => {
    s.dispatch({ type: "type", key: TITLE, value: title });
    s.dispatch({ type: "submit", key: TITLE });
    await tick();
  };
  await rename("Mira Vane");
  assert.equal(s.wrote(TITLE, "2.000000"), true);
  // Another DM gave the name a face just before the next one.
  answer = { valueAt: "4.000000", cover: face };
  await rename("Mira Vayne");
  assert.deepEqual(s.snapshot().server?.cover, face, "the screen shows it at once, with the time that is the name's now");
  assert.equal(s.snapshot().server?.values?.parts[0]?.valueAt, "4.000000");
  assert.equal(s.wrote(TITLE, "4.000000"), false);
  answer = { valueAt: "5.000000", cover: face };
  await rename("Mira Vale");
  assert.equal(s.wrote(TITLE, "5.000000"), true, "the face it shows is no surprise");
});

test("whom this screen gave an item to stays its own until a read says another audience, and so does a real name whose alias it took away (D-261225-17)", async () => {
  const S = "5b1f0c9e-2b4d-4e6f-9a0b-1c2d3e4f5a6c";
  const secret = { kind: "secret" as const, id: S };
  const party = { kind: "party" as const, readers: [] };
  const holding = (audience: "dms" | "party") => ({ ...page("Mira Vell"), audience: { kind: "dms" as const, readers: [] }, secrets: [{ id: S, audience, readers: [] }] as unknown as Page["secrets"] });
  let stored = holding("dms");
  const { store: s } = store({ read: () => Promise.resolve(stored), write: (body) => Promise.resolve(properties(body)) });
  await tick();
  assert.equal(s.own.gave(secret, party), false);
  stored = holding("party");
  s.dispatch({ type: "audience", item: secret, audience: party });
  await tick();
  assert.equal(s.own.gave(secret, party), true, "with the read behind the change");
  stored = holding("dms");
  s.dispatch({ type: "read" });
  await tick();
  // Another DM hid it, and shares it again after.
  stored = holding("party");
  s.dispatch({ type: "read" });
  await tick();
  assert.equal(s.own.gave(secret, party), false);
  void s.sendValues({ alias: null, valueAt: "7.000000" });
  await tick();
  assert.equal(s.own.unaliased("7.000000"), true);
  assert.equal(s.own.unaliased("6.000000"), false);
});

test("a press on Try again lets go of a read that hangs and sends its own at once, and a read by itself waits for it (WORDS-OPUS-10)", async () => {
  const reads: Array<{ answer(title: string): void; fail(): void }> = [];
  // What the device keeps of the page goes as another tab sends it, so only a read that began since shows it.
  let kept: Edits | null = { campaign: CAMPAIGN, title: "Saltmere", at: 0, ackRev: 1, pending: null, body: doc("B") as Edits["body"], newLinks: {}, props: null, kept: [], lines: [], stuck: null };
  const { store: s } = store({ read: () => new Promise<Page>((resolve, reject) => reads.push({ answer: (title) => resolve(page(title)), fail: () => reject(new ApiError(0, "network", null)) })) }, { kept: () => kept });
  const shows = () => [s.snapshot().view, s.snapshot().server?.title];
  kept = null;
  assert.equal(s.behind(), true);
  reads[0]!.fail();
  await tick();
  assert.deepEqual(shows(), ["failed", undefined]);
  s.readAgain(true);
  s.readAgain(true);
  assert.equal(reads.length, 2, "one is out");
  s.readAgain(false);
  assert.equal(reads.length, 3);
  assert.deepEqual(shows(), ["failed", undefined], "the words stand until the answer");
  reads[1]!.answer("Late");
  await tick();
  assert.deepEqual([...shows(), s.behind()], ["failed", undefined, true], "what was let go says nothing");
  reads[2]!.answer("Saltmere");
  await tick();
  assert.deepEqual([...shows(), s.behind()], ["ready", "Saltmere", false]);
  assert.equal(reads.length, 3, "none was left waiting");
});

test("reads that meet no answer count for nothing beside what waits to be stored, writes do, and any answer ends the row (D-261225-25, WORDS-OPUS-11)", async () => {
  let away = false;
  const { store: s, writes } = store({ read: () => (away ? Promise.reject(new ApiError(0, "network", null)) : Promise.resolve(page("Saltmere"))) });
  await tick();
  const row = async (lost: "read" | "write") => {
    if (lost === "read") s.dispatch({ type: "read" });
    else {
      s.dispatch({ type: "type", key: TITLE, value: `Try ${writes.length}` });
      s.dispatch({ type: "submit", key: TITLE });
      await tick();
      writes.at(-1)!.fail(new ApiError(0, "network", null));
    }
    await tick();
    return s.snapshot().unanswered;
  };
  assert.equal(s.snapshot().view, "ready");
  away = true;
  assert.deepEqual([await row("read"), await row("read"), await row("write"), await row("read"), await row("write")], [0, 0, 1, 1, 2]);
  away = false;
  assert.equal(await row("read"), 0);
});
