import assert from "node:assert/strict";
import { test } from "node:test";
import type { LinkMap, Page, PageProperties, PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { closeNow, drainingStore, PageStore, storeKey } from "./pageStore.ts";
import { TITLE } from "./pageState.ts";

/**
 * **Delete page** closes the page's store first and waits for it, so a
 * title typed just before lands before the page moves to the trash
 * (docs/design/m3-pages.md, section 5.10, D-261202-33).
 */

const CAMPAIGN = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
const PAGE = "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b";

const page = (title: string): Page => ({ id: PAGE, type: "place", title, audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 0, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null, images: [], cover: null, secrets: [] });

function store(): { store: PageStore; writes: Array<{ body: PropertiesInput; answer: () => void }> } {
  const writes: Array<{ body: PropertiesInput; answer: () => void }> = [];
  const made = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => Promise.resolve(page("Saltmere")),
        write: (body) =>
          new Promise<{ properties: PageProperties; links: LinkMap }>((resolve) => {
            writes.push({ body, answer: () => resolve({ properties: { id: PAGE, type: "place", title: String(body.title), fields: {}, updatedAt: "" }, links: {} }) });
          }),
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
  return { store: made, writes };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("closing for a delete sends the title typed just before, and answers only once it is answered", async () => {
  const { store: s, writes } = store();
  await tick();
  assert.equal(s.snapshot().view, "ready");
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
  let drained = false;
  const done = closeNow(CAMPAIGN, PAGE, s).then(() => {
    drained = true;
  });
  await tick();
  assert.deepEqual(
    writes.map((w) => w.body),
    [{ title: "Saltmere Ruins" }],
    "the draft goes as a blur would send it",
  );
  assert.equal(drained, false, "the delete waits for the write's answer");
  assert.equal(drainingStore(storeKey(CAMPAIGN, PAGE)), s, "the page's next screen waits for it too");
  writes[0]?.answer();
  await done;
  assert.equal(drained, true);
  assert.equal(s.snapshot().ended, true);
});

test("a store with nothing to send answers at once", async () => {
  const { store: s } = store();
  await tick();
  await closeNow(CAMPAIGN, PAGE, s);
  assert.equal(s.snapshot().ended, true);
});

test("a save sent again ahead of the edits handed over behind it, given up while a preview holds it, holds them too, so none goes from that base while its outcome is not known (M4C2-ASTRA-08)", async () => {
  const bodies: Array<{ req: SaveRequest; fail: (err: unknown) => void }> = [];
  let previewing = false;
  const released = new Set<() => void>();
  const s = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => Promise.resolve(page("Saltmere")),
        write: () => Promise.reject(new Error("not asked")),
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: (req) => new Promise((_resolve, fail) => bodies.push({ req, fail })),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
      held: () => previewing,
      onReleased: (run) => {
        released.add(run);
        return () => released.delete(run);
      },
    },
  );
  await tick();
  const first: SaveRequest = { baseRev: 0, saveId: "save-a", doc: { type: "doc", content: [{ type: "paragraph" }] }, newLinks: {} };
  const giveUp = new AbortController();
  const out = s.saveBody(first, giveUp.signal).catch((e: unknown) => e);
  await tick();
  const behind = s.saveBody({ ...first, saveId: "save-b" }, undefined, first).catch((e: unknown) => e);
  s.close();
  // A preview starts, and the save out meets no answer: its try again waits for the preview, ahead of the edits behind.
  previewing = true;
  bodies[0]?.fail(new ApiError(0, "network", null));
  await tick();
  assert.deepEqual(
    s.snapshot().queue.map((op) => (op.kind === "body" ? [op.req.saveId, op.again === true] : op.kind)),
    [
      ["save-a", true],
      ["save-b", false],
    ],
  );
  // The editor's 30 seconds pass, and it gives that save up.
  giveUp.abort();
  await tick();
  assert.equal(((await out) as ApiError).code, "network");
  assert.equal(((await behind) as ApiError).code, "network");
  previewing = false;
  for (const run of [...released]) run();
  await tick();
  assert.deepEqual(
    bodies.map((b) => b.req.saveId),
    ["save-a"],
    "neither the try again nor the edits behind went",
  );
  assert.equal(s.snapshot().ended, true);
});

test("a save out that meets no answer with nothing handed over behind it is not sent again by the store: its editor hears no answer at once, and autosave decides when it goes again (M4C2-ASTRA-08)", async () => {
  const bodies: Array<{ req: SaveRequest; fail: (err: unknown) => void }> = [];
  const s = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => Promise.resolve(page("Saltmere")),
        write: () => Promise.reject(new Error("not asked")),
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: (req) => new Promise((_resolve, fail) => bodies.push({ req, fail })),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
  await tick();
  const out = s.saveBody({ baseRev: 0, saveId: "save-a", doc: { type: "doc", content: [{ type: "paragraph" }] }, newLinks: {} }).catch((e: unknown) => e);
  await tick();
  bodies[0]?.fail(new ApiError(0, "network", null));
  assert.equal(((await out) as ApiError).code, "network");
  await tick();
  assert.equal(bodies.length, 1, "the store sent it once");
});
