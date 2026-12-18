import assert from "node:assert/strict";
import { test } from "node:test";
import type { LinkMap, Page, PageProperties, PropertiesInput } from "#shared/pages.ts";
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
