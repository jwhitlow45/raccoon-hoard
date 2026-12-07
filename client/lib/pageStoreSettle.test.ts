import assert from "node:assert/strict";
import { test } from "node:test";
import type { LinkMap, Page, PageProperties, PropertiesInput } from "#shared/pages.ts";
import { PageStore } from "./pageStore.ts";
import { TITLE } from "./pageState.ts";

/**
 * **Duplicate** sends the page's last writes first and waits for them,
 * with the screen still open, so the copy holds what its writer last
 * typed (docs/design/m4-audiences.md, section 5.6, as D-261202-33 has it
 * for **Delete page**).
 */

const PAGE = "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b";

const page = (title: string): Page => ({ id: PAGE, type: "place", title, audience: { kind: "dms", readers: [] }, fields: {}, body: { type: "doc", content: [{ type: "paragraph" }] }, bodyRev: 0, links: {}, updatedAt: "", canEdit: true, trashed: false, trash: null });

function store(): { store: PageStore; writes: Array<{ body: PropertiesInput; answer: () => void }>; timers: Array<{ ms: number; run: () => void }> } {
  const writes: Array<{ body: PropertiesInput; answer: () => void }> = [];
  const timers: Array<{ ms: number; run: () => void }> = [];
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
      schedule: (run, ms) => {
        const timer = { ms, run };
        timers.push(timer);
        return () => {
          timers.splice(timers.indexOf(timer), 1);
        };
      },
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
  return { store: made, writes, timers };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("settling sends the title typed just before without its pause, finishes the editor's edits, and answers once both are answered, the store still open", async () => {
  const { store: s, writes } = store();
  await tick();
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
  let finished = () => {};
  const order: string[] = [];
  s.beforeCopy(() => {
    order.push("editor");
    return new Promise<void>((r) => (finished = r));
  });
  let settled = false;
  const done = s.settle().then(() => {
    settled = true;
  });
  await tick();
  assert.deepEqual(
    writes.map((w) => w.body),
    [{ title: "Saltmere Ruins" }],
    "the title goes at once, as a blur would send it",
  );
  assert.deepEqual(order, ["editor"]);
  writes[0]?.answer();
  await tick();
  assert.equal(settled, false, "the editor's last save is still out");
  finished();
  await done;
  assert.equal(settled, true);
  assert.equal(s.snapshot().ended, false, "the page stays open");
  assert.equal(s.snapshot().closing, false);
});

test("a store with nothing to send answers at once, and one whose write never answers gives up after 10 seconds", async () => {
  const { store: s, writes, timers } = store();
  await tick();
  await s.settle();
  s.dispatch({ type: "type", key: TITLE, value: "Saltmere Ruins" });
  let settled = false;
  const done = s.settle().then(() => {
    settled = true;
  });
  await tick();
  assert.equal(writes.length, 1);
  assert.equal(settled, false);
  const bound = timers.find((t) => t.ms === 10_000);
  assert.ok(bound, "a 10-second bound");
  bound.run();
  await done;
  assert.equal(settled, true);
});
