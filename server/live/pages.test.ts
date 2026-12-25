import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import type pg from "pg";
import type { WebSocket } from "ws";
import { BUSY_CLOSE_MS, BUSY_RETRY_S, CLOSE, PAGES_A_SOCKET } from "#shared/live/limits.ts";
import { SendBuffers } from "./deliver.ts";
import { Executors } from "./executor.ts";
import { LivePages, type PageSocket } from "./pages.ts";
import type { Seat } from "./registry.ts";

/**
 * The access table's own counts and bounds (docs/design/m5-coediting.md,
 * sections 5.2 and 7), with no database: 4 pages a socket, an open or a
 * close past its account's waiting bounds, which answers `busy` or drops
 * the subscription at once (D-261224-2), and a socket that goes on past
 * them for 10 seconds, which closes `4011`. Reading a page's access is
 * server/live/access.itest.ts's.
 */

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  readonly sent: Array<Record<string, unknown>> = [];
  send(data: Buffer, _opts: unknown, cb: () => void): void {
    this.sent.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    cb();
  }
  terminate(): void {
    this.readyState = 3;
  }
}

const CAMPAIGN = "c1";

function socket(account = "a"): PageSocket & { ws: FakeWs; closedBy: number[] } {
  const seat = { session: `s-${account}`, account, campaign: CAMPAIGN, address: "x", ended: false, onEnded: null, role: "player" } as unknown as Seat;
  return {
    id: `o-${account}`,
    account,
    session: seat.session,
    address: "x",
    campaign: CAMPAIGN,
    seat,
    ws: new FakeWs() as unknown as WebSocket & FakeWs,
    queued: 0,
    settled: false,
    closing: false,
    closedWith: null,
    pages: new Map(),
    asked: new Set(),
    opening: new Map(),
    waiting: new Set(),
    modes: 0,
    busySince: null,
    mostPages: 0,
    closedBy: [],
  };
}

/**
 * An access table whose executor holds 2 tasks an account, with a stall
 * the test lets go, so tasks wait behind it. Its pool is never reached:
 * an open that runs would throw, so each open here stays queued.
 */
/** A subscription the socket holds, as one that joined. */
function held(s: PageSocket, page: string): void {
  s.pages.set(page, { page, o: 0, preview: null, mode: "read", secrets: [] });
  s.asked.add(page);
}

function table() {
  let clock = 0;
  const executors = new Executors({ limits: { tasks: 2, bytes: 1_000 } });
  const warns: string[] = [];
  const pages = new LivePages({
    pool: {} as pg.Pool,
    executors,
    buffers: new SendBuffers(),
    log: { warn: (_f, msg) => warns.push(msg), error: (_f, msg) => warns.push(msg) },
    close: (s, code) => {
      (s as ReturnType<typeof socket>).closedBy.push(code);
      s.closing = true;
    },
    now: () => clock,
  });
  // The stall starts in a microtask, so a letting go that comes first takes effect once it starts.
  let release: (() => void) | null = null;
  let goneAhead = false;
  executors.queue(CAMPAIGN, "system", 0, (r) => (goneAhead ? r() : (release = r)), false);
  const letGo = () => {
    goneAhead = true;
    release?.();
  };
  return { executors, pages, warns, tick: (ms: number) => (clock += ms), letGo };
}

describe("pages a socket holds", () => {
  test(`a page past ${PAGES_A_SOCKET} answers too_many_pages before anything queues, and one opening counts`, () => {
    const t = table();
    const s = socket();
    for (const page of ["p1", "p2", "p3"]) held(s, page);
    t.pages.open(s, "p4", null, 1, 10);
    assert.equal(s.opening.size, 1);
    t.pages.open(s, "p5", null, 2, 10);
    assert.deepEqual(s.ws.sent, [{ t: "closed", page: "p5", o: 2, why: "too_many_pages" }]);
    // Opening a page held again replaces it and counts once.
    t.pages.open(s, "p1", null, 3, 10);
    assert.equal(s.ws.sent.length, 1);
    assert.equal(s.opening.size, 2);
  });

  test("a close frees its place at once, though its task waits, so an open sent right after it is taken", () => {
    const t = table();
    const s = socket("b");
    for (const page of ["p1", "p2", "p3", "p4"]) held(s, page);
    t.pages.close(s, "p1", 10);
    t.pages.open(s, "p5", null, 4, 10);
    assert.deepEqual(s.ws.sent, []);
    assert.equal(s.opening.has("p5"), true);
    assert.equal(s.pages.has("p1"), true, "the subscription goes when its task runs");
  });

  test("an open of a page already opening takes the earlier one out of the queue", () => {
    const t = table();
    const s = socket();
    t.pages.open(s, "p1", null, 5, 10);
    const first = s.opening.get("p1");
    t.pages.open(s, "p1", "party", 6, 10);
    assert.notEqual(s.opening.get("p1"), first);
    assert.equal(first?.leave(), false, "the first open already left the queue");
    assert.equal(s.waiting.size, 1);
  });
});

describe("past the account's waiting bounds", () => {
  test(`an open answers busy with ${BUSY_RETRY_S} seconds, and another account still queues`, () => {
    const t = table();
    const s = socket();
    t.pages.open(s, "p1", null, 7, 10);
    t.pages.open(s, "p2", null, 8, 10);
    t.pages.open(s, "p3", null, 9, 10);
    assert.deepEqual(s.ws.sent, [{ t: "closed", page: "p3", o: 9, why: "busy", retry: BUSY_RETRY_S }]);
    assert.equal(s.opening.has("p3"), false);
    assert.equal(s.asked.has("p3"), false);
    // A page held and opened again past the bounds is closed for the tab, so its subscription goes too.
    held(s, "p0");
    t.pages.open(s, "p0", null, 10, 10);
    assert.deepEqual(s.ws.sent.at(-1), { t: "closed", page: "p0", o: 10, why: "busy", retry: BUSY_RETRY_S });
    assert.equal(s.pages.has("p0") || s.asked.has("p0"), false);
    const other = socket("b");
    t.pages.open(other, "p1", null, 11, 10);
    assert.equal(other.ws.sent.length, 0);
    assert.equal(other.opening.size, 1);
  });

  test("a close drops its subscription and its queued open at once, with nothing sent (D-261224-2)", () => {
    const t = table();
    const s = socket();
    held(s, "p1");
    t.pages.open(s, "p2", null, 12, 10);
    t.pages.open(s, "p3", null, 13, 10);
    const queued = s.opening.get("p2");
    t.pages.close(s, "p1", 10);
    t.pages.close(s, "p2", 10);
    assert.equal(s.pages.has("p1"), false);
    assert.equal(s.opening.has("p2"), false);
    assert.equal(queued?.leave(), false, "the open left the queue");
    assert.deepEqual(s.ws.sent, []);
    assert.deepEqual(s.closedBy, []);
  });

  test(`a socket that goes on past them for ${BUSY_CLOSE_MS / 1000} seconds closes 4011, and an admitted task starts the time again`, () => {
    const t = table();
    const s = socket();
    t.pages.open(s, "p1", null, 14, 10);
    t.pages.open(s, "p2", null, 15, 10);
    t.pages.open(s, "p3", null, 16, 10);
    t.tick(BUSY_CLOSE_MS - 1);
    t.pages.close(s, "p9", 10);
    assert.deepEqual(s.closedBy, []);
    // One task leaves the queue, so the next is admitted and the time starts again.
    s.opening.get("p1")?.leave();
    t.pages.open(s, "p4", null, 17, 10);
    assert.equal(s.busySince, null);
    t.pages.open(s, "p5", null, 18, 10);
    t.tick(BUSY_CLOSE_MS - 1);
    t.pages.open(s, "p5", null, 19, 10);
    assert.deepEqual(s.closedBy, []);
    t.tick(1);
    t.pages.close(s, "p9", 10);
    assert.deepEqual(s.closedBy, [CLOSE.waiting]);
    assert.ok(t.warns.includes("socket abuse"));
  });
});

describe("a socket's close", () => {
  test("takes its queued tasks out of the executor's queue and leaves no subscription", () => {
    const t = table();
    const s = socket();
    held(s, "p1");
    t.pages.open(s, "p2", null, 20, 10);
    t.pages.close(s, "p1", 10);
    const tasks = [...s.waiting];
    assert.equal(tasks.length, 2);
    t.pages.detach(s);
    assert.equal(s.pages.size + s.opening.size + s.waiting.size, 0);
    for (const leave of tasks) assert.equal(leave(), false);
    // The account's room came back: two more tasks queue.
    const again = socket();
    t.pages.open(again, "p1", null, 21, 10);
    t.pages.open(again, "p2", null, 22, 10);
    assert.equal(again.ws.sent.length, 0);
  });

  test("a task that reaches its turn once its socket is closing runs nothing and gives back its turn", async () => {
    const t = table();
    const s = socket();
    t.pages.open(s, "p1", null, 23, 10);
    s.closing = true;
    t.letGo();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(s.ws.sent, []);
    let ran = false;
    t.executors.queue(CAMPAIGN, "b", 0, (release) => {
      ran = true;
      release();
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ran, true);
  });
});
