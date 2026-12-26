import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { ApiError } from "./api.ts";
import { onShown, passes, readsAgain, waitBefore } from "./readsAgain.ts";

/** When a screen that couldn't be read reads again by itself (client/components/TryAgain.tsx, WORDS-OPUS-4). */

const network = new ApiError(0, "network", null);

test("a lost connection passes, and so do a server that is away behind its proxy and one that is busy, and no other answer does", () => {
  for (const error of [network, new ApiError(502, undefined, null), new ApiError(503, "busy", 2), new ApiError(504, undefined, null)]) assert.equal(passes(error), true, error.message);
  for (const error of [new ApiError(404, "not_found", null), new ApiError(429, undefined, 60), new ApiError(500, undefined, null), new Error("other"), null]) assert.equal(passes(error), false, String(error));
});

test("the waits are 5, 15 and 45 seconds and then a minute each, and never shorter than the server asked for", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 50].map((tries) => waitBefore(tries, network)), [5_000, 15_000, 45_000, 60_000, 60_000, 60_000]);
  assert.deepEqual([0, 1].map((tries) => waitBefore(tries, new ApiError(503, "busy", 10))), [10_000, 15_000]);
});

/** A tab with its clock, which tells of being shown, hidden, connected and not as a browser does. */
function tab(t: TestContext) {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = new EventTarget();
  const nav = { onLine: true };
  for (const [name, value] of Object.entries({ document: doc, navigator: nav, addEventListener: win.addEventListener.bind(win), removeEventListener: win.removeEventListener.bind(win) })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => (before === undefined ? Reflect.deleteProperty(globalThis, name) : Object.defineProperty(globalThis, name, before)));
  }
  let now = 1_000;
  mock.timers.enable({ apis: ["setTimeout"] });
  mock.method(performance, "now", () => now);
  t.after(() => (mock.timers.reset(), mock.restoreAll()));
  return {
    passes(ms: number) {
      now += ms;
      mock.timers.tick(ms);
    },
    seen(shown: boolean) {
      doc.visibilityState = shown ? "visible" : "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    online(on: boolean) {
      nav.onLine = on;
      win.dispatchEvent(new Event(on ? "online" : "offline"));
    },
  };
}

test("a tab shown again or a connection that is back reads at once, and the timer goes on as it was", (t) => {
  const page = tab(t);
  const tries = { current: 0 };
  let reads = 0;
  const stop = readsAgain(network, tries, () => reads++);
  page.passes(1_000);
  page.seen(false);
  page.online(false);
  assert.equal(reads, 0);
  page.seen(true);
  assert.equal(reads, 0, "shown, and still offline");
  page.online(true);
  assert.equal(reads, 1);
  page.seen(true);
  assert.equal(reads, 2);
  page.passes(4_000);
  assert.deepEqual([reads, tries.current], [3, 1]);
  stop();
  page.seen(true);
  page.online(true);
  assert.equal(reads, 3);
});

test("where the server named a time, a tab shown again and a connection that is back wait until it is over, and read once then (WORDS-07)", (t) => {
  for (const back of ["shown", "online"] as const) {
    const page = tab(t);
    const comes = () => (back === "shown" ? page.seen(true) : page.online(true));
    const tries = { current: 1 };
    let reads = 0;
    const stop = readsAgain(new ApiError(503, "busy", 10), tries, () => reads++);
    page.passes(4_000);
    comes();
    page.passes(5_999);
    comes();
    assert.equal(reads, 0, `${back}: 10 seconds aren't over`);
    page.passes(1);
    assert.deepEqual([reads, tries.current], [1, 1], `${back}: at the time it named, before the 15 seconds of the second try`);
    page.passes(1_000);
    comes();
    assert.equal(reads, 2, `${back}: at once, now that it is over`);
    stop();
    mock.timers.reset();
    mock.restoreAll();
  }
});

test("the time a server names runs from its answer, also for a button that comes on the screen later (WORDS-07)", (t) => {
  const page = tab(t);
  const busy = new ApiError(503, "busy", 10);
  assert.equal(busy.waits, 10_000);
  page.passes(9_000);
  let reads = 0;
  const stop = readsAgain(busy, { current: 0 }, () => reads++);
  page.seen(true);
  assert.deepEqual([reads, busy.waits], [0, 1_000]);
  page.passes(1_000);
  assert.deepEqual([reads, busy.waits], [1, 0]);
  stop();
  assert.equal(network.waits, 0, "no time was named");
});

test("a tab hidden while the server's time runs out reads as it is shown again", (t) => {
  const page = tab(t);
  let reads = 0;
  const stop = readsAgain(new ApiError(503, "busy", 10), { current: 0 }, () => reads++);
  page.seen(true);
  page.seen(false);
  page.passes(60_000);
  assert.equal(reads, 0);
  page.seen(true);
  assert.equal(reads, 1);
  stop();
});

test("a screen reads itself again each time the tab is shown, and leaves it to Try again while it shows a failure that passes (WORDS-07)", (t) => {
  const page = tab(t);
  let reads = 0;
  let failure: unknown = null;
  const stop = onShown(() => reads++, () => failure);
  page.seen(false);
  assert.equal(reads, 0);
  page.seen(true);
  assert.equal(reads, 1);
  failure = new ApiError(503, "busy", 10);
  page.seen(true);
  assert.equal(reads, 1);
  // Nothing reads this one by itself, so a return to the tab does, as for a screen that shows what it read.
  failure = new ApiError(500, undefined, null);
  page.seen(true);
  assert.equal(reads, 2);
  stop();
  page.seen(true);
  assert.equal(reads, 2);
});
