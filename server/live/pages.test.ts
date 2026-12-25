import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import fc from "fast-check";
import type { WebSocket } from "ws";
import { BUSY_CLOSE_MS, BUSY_GAP_MS, BUSY_RETRY_S, CLOSE, PAGES_A_SOCKET } from "#shared/live/limits.ts";
import type { LiveFacts } from "#shared/live/messages.ts";
import type { LiveAccess } from "../pages/project.ts";
import { PoolBusy } from "../db.ts";
import { SendBuffers } from "./deliver.ts";
import { Executors, SYSTEM, WaitingInput } from "./executor.ts";
import { LivePages, type AccessRead, type PageSocket } from "./pages.ts";
import type { Seat } from "./registry.ts";

/**
 * The access table's own counts, bounds and orders
 * (docs/design/m5-coediting.md, sections 5.2 and 7), with no database: 4
 * pages a socket, a `close` that ends the page and any open of it at once
 * (D-261224-2), an open past its account's waiting bounds, which answers
 * `busy`, and a socket that goes on past them for 10 seconds, which closes
 * `4011`. Random orders of opens, closes, rechecks and drops run against a
 * stand-in read the test lets go. Reading a page's access from the
 * database is server/live/access.itest.ts's.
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
    opening: new Map(),
    waiting: new Set(),
    modes: 0,
    busySince: null,
    busyLast: null,
    mostPages: 0,
    closedBy: [],
  };
}

/** A subscription the socket holds, as one that joined. */
function held(s: PageSocket, page: string): void {
  s.pages.set(page, { page, o: 0, preview: null, mode: "read", why: "role", secrets: [] });
}

/**
 * An access table whose executor holds 2 tasks an account, with a stall
 * the test lets go, so tasks wait behind it. Its read is never reached:
 * an open that runs would throw, so each open here stays queued.
 */
function table(opts: { input?: WaitingInput } = {}) {
  let clock = 0;
  const executors = new Executors({ limits: { tasks: 2, bytes: 1_000 }, ...(opts.input ? { input: opts.input } : {}) });
  const warns: string[] = [];
  const pages = new LivePages({
    read: () => Promise.reject(new Error("no read here")),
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

  test("a close ends its subscription and its place at once, though its task waits, so an open sent right after it is taken", () => {
    const t = table();
    const s = socket("b");
    for (const page of ["p1", "p2", "p3", "p4"]) held(s, page);
    t.pages.close(s, "p1", 10);
    assert.equal(s.pages.has("p1"), false);
    assert.equal(s.waiting.size, 1, "the close's task still waits, for its place in the bounds");
    t.pages.open(s, "p5", null, 4, 10);
    assert.deepEqual(s.ws.sent, []);
    assert.equal(s.opening.has("p5"), true);
  });

  test("a close takes a queued open of its page out of the queue, within the bounds too", () => {
    const t = table();
    const s = socket();
    t.pages.open(s, "p1", null, 1, 10);
    const queued = s.opening.get("p1");
    t.pages.close(s, "p1", 10);
    assert.equal(s.opening.has("p1"), false);
    assert.equal(queued?.leave(), false, "the open left the queue");
    assert.deepEqual(s.ws.sent, []);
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

describe("a page hold whose outcome stays unknown", () => {
  test("closes the page busy with its retry on each socket that holds or opens it, with no read, the number of the open the tab waits on, and nothing else (D-261225-2)", () => {
    const t = table();
    const [holds, opens, other] = [socket("a"), socket("b"), socket("c")];
    held(holds, "p1");
    held(holds, "p2");
    held(opens, "p1");
    t.pages.open(opens, "p1", "party", 3, 10);
    held(other, "p2");
    assert.equal(t.pages.drop([holds, opens, other], "p1"), 2);
    assert.deepEqual(holds.ws.sent, [{ t: "closed", page: "p1", o: 0, why: "busy", retry: BUSY_RETRY_S }]);
    assert.deepEqual(opens.ws.sent, [{ t: "closed", page: "p1", o: 3, why: "busy", retry: BUSY_RETRY_S }]);
    assert.deepEqual(other.ws.sent, []);
    assert.deepEqual([...holds.pages.keys()], ["p2"]);
    assert.equal(opens.pages.size + opens.opening.size, 0);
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
    // A page held and opened again past the bounds is closed for the tab, so its subscription goes too.
    held(s, "p0");
    t.pages.open(s, "p0", null, 10, 10);
    assert.deepEqual(s.ws.sent.at(-1), { t: "closed", page: "p0", o: 10, why: "busy", retry: BUSY_RETRY_S });
    assert.equal(s.pages.has("p0") || s.opening.has("p0"), false);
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

  test(`a socket that goes on past them for ${BUSY_CLOSE_MS / 1000} seconds closes 4011, and an admitted task or a gap of ${BUSY_GAP_MS / 1000} seconds starts the time again`, () => {
    const t = table();
    const s = socket();
    t.pages.open(s, "p1", null, 14, 10);
    t.pages.open(s, "p2", null, 15, 10);
    t.pages.open(s, "p3", null, 16, 10);
    t.tick(BUSY_GAP_MS - 1);
    t.pages.close(s, "p9", 10);
    t.tick(BUSY_GAP_MS - 1);
    t.pages.close(s, "p9", 10);
    assert.deepEqual(s.closedBy, []);
    // One task leaves the queue, so the next is admitted and the time starts again.
    s.opening.get("p1")?.leave();
    t.pages.open(s, "p4", null, 17, 10);
    assert.equal(s.busySince, null);
    t.pages.open(s, "p5", null, 18, 10);
    // A refusal a gap after the last starts the time again, so two refusals far apart never close the socket.
    t.tick(BUSY_GAP_MS);
    t.pages.open(s, "p5", null, 19, 10);
    t.tick(BUSY_GAP_MS - 1);
    t.pages.close(s, "p9", 10);
    t.tick(BUSY_GAP_MS - 1);
    t.pages.close(s, "p9", 10);
    assert.deepEqual(s.closedBy, []);
    t.tick(2);
    t.pages.close(s, "p9", 10);
    assert.deepEqual(s.closedBy, [CLOSE.waiting]);
    assert.ok(t.warns.includes("socket abuse"));
  });

  test("the server's cap answers busy and never counts toward 4011", () => {
    // 100 bytes above the floors, all held by another account's task, so this account's first open passes the server's cap.
    const t = table({ input: new WaitingInput({ server: 300, floor: 100, floorAccounts: 2 }) });
    const other = socket("b");
    t.pages.open(other, "p1", null, 1, 200);
    assert.equal(other.opening.size, 1);
    const s = socket();
    t.pages.open(s, "p2", null, 2, 150);
    t.tick(BUSY_CLOSE_MS);
    t.pages.open(s, "p2", null, 3, 150);
    assert.deepEqual(s.ws.sent, [
      { t: "closed", page: "p2", o: 2, why: "busy", retry: BUSY_RETRY_S },
      { t: "closed", page: "p2", o: 3, why: "busy", retry: BUSY_RETRY_S },
    ]);
    assert.equal(s.busySince, null);
    assert.deepEqual(s.closedBy, []);
    assert.ok(t.warns.includes("server overload"));
  });
});

describe("an open's read", () => {
  function reading(err: Error) {
    const closedBy: number[] = [];
    const pages = new LivePages({
      read: () => Promise.reject(err),
      executors: new Executors(),
      buffers: new SendBuffers(),
      log: { warn: () => undefined, error: () => undefined },
      close: (_s, code) => {
        closedBy.push(code);
      },
      now: () => 0,
    });
    return { pages, closedBy };
  }

  test(`with no free connection answers busy with ${BUSY_RETRY_S} seconds, and the socket's other pages stay`, async () => {
    const t = reading(new PoolBusy("in_use", false, new Error("timeout exceeded when trying to connect")));
    const s = socket();
    held(s, "p1");
    t.pages.open(s, "p2", null, 1, 10);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(s.ws.sent, [{ t: "closed", page: "p2", o: 1, why: "busy", retry: BUSY_RETRY_S }]);
    assert.deepEqual([...s.pages.keys()], ["p1"]);
    assert.equal(s.opening.size, 0);
    assert.deepEqual(t.closedBy, []);
  });

  test("that fails otherwise ends the socket 1011", async () => {
    const t = reading(new Error("the database went away"));
    const s = socket();
    t.pages.open(s, "p2", null, 1, 10);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(t.closedBy, [CLOSE.internal]);
    assert.deepEqual(s.ws.sent, []);
  });
});

describe("a recheck", () => {
  test("sends a mode, with the page's facts, when only the reason the viewer reads changed", async () => {
    let access: LiveAccess = { edit: false, why: "trashed", rev: 3, secrets: [] };
    let facts: LiveFacts = { links: {}, images: [], labels: {} };
    const pages = new LivePages({
      read: async (_campaign, _viewer, ids, factsFor) => {
        const found = new Map(ids.map((id) => [id, access] as const));
        return { access: found, facts: new Map(factsFor(found).map((id) => [id, facts] as const)) };
      },
      executors: new Executors(),
      buffers: new SendBuffers(),
      log: { warn: () => undefined, error: () => undefined },
      close: () => undefined,
      now: () => 0,
    });
    const s = socket();
    pages.open(s, "p1", null, 1, 10);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(s.ws.sent.at(-1)?.t, "opened");
    await pages.recheck(CAMPAIGN, [s], null);
    assert.equal(s.ws.sent.length, 1, "nothing changed, nothing sent");
    access = { edit: false, why: "archived", rev: 3, secrets: [] };
    facts = { links: {}, images: [], labels: { h: "Label" } };
    await pages.recheck(CAMPAIGN, [s], null);
    assert.deepEqual(s.ws.sent.at(-1), { t: "mode", page: "p1", mode: "read", m: 2, why: "archived", rev: 3, facts });
    access = { edit: true, why: null, rev: 4, secrets: [] };
    await pages.recheck(CAMPAIGN, [s], null);
    assert.deepEqual(s.ws.sent.at(-1), { t: "mode", page: "p1", mode: "edit", m: 3, rev: 4, facts });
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

/**
 * The orders a socket can meet, at random with a fixed seed: opens, as
 * itself and as a preview, closes, hides and shows of a page each with its
 * recheck, rechecks of every page, drops of a page whose write's outcome
 * stayed unknown, reads let go one at a time, a stall that fills the
 * account's bounds, and the socket's close. The tab keeps what each page
 * is to it from its own words and the answers it read, and holds the
 * table to these rules:
 *
 * - The socket never holds or opens more than 4 pages.
 * - An `opened` answers the tab's latest open of the page, and after a
 *   `close` nothing about the page goes out before its next `open`.
 *   Every other `closed` carries the number of an open of the page sent
 *   since its last `close`.
 * - Once nothing waits, every open the tab still waits on was answered,
 *   the pages the tab reads as open are the ones the socket holds, each
 *   from the open it answered, and the socket holds no page its viewer
 *   may not read.
 * - Once the socket closed, nothing of it is queued or counted.
 */
describe("random orders", () => {
  const PAGES = ["p1", "p2", "p3", "p4", "p5", "p6"];
  type Step =
    | { kind: "open"; page: number; preview: boolean }
    | { kind: "close"; page: number }
    | { kind: "hide" | "show" | "drop"; page: number }
    | { kind: "recheck" }
    | { kind: "letRead" }
    | { kind: "stall" | "unstall" };
  const stepShape: fc.Arbitrary<Step> = fc.oneof(
    { weight: 6, arbitrary: fc.record({ kind: fc.constant("open" as const), page: fc.nat(PAGES.length - 1), preview: fc.boolean() }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("close" as const), page: fc.nat(PAGES.length - 1) }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("hide" as const, "show" as const, "drop" as const), page: fc.nat(PAGES.length - 1) }) },
    { weight: 1, arbitrary: fc.constant({ kind: "recheck" as const }) },
    { weight: 6, arbitrary: fc.constant({ kind: "letRead" as const }) },
    { weight: 1, arbitrary: fc.constantFrom({ kind: "stall" as const }, { kind: "unstall" as const }) },
  );

  /** What a page is to the tab: its latest open and whether it waits on it, reads it open, or reads it closed, and the opens sent since its last close. */
  type TabPage = { o: number; state: "waiting" | "open" | "closed"; since: Set<number> };

  async function run(steps: Step[], previewsAllowed: boolean): Promise<void> {
    const hidden = new Set<string>();
    const reads: Array<() => void> = [];
    const read: AccessRead = async (_campaign, viewer, pages) => {
      await new Promise<void>((resolve) => reads.push(resolve));
      if (viewer.preview !== null && !previewsAllowed) return null;
      const access = new Map<string, LiveAccess>(pages.filter((page) => !hidden.has(page)).map((page) => [page, { edit: false, why: null, rev: null, secrets: [] }]));
      return { access, facts: new Map<string, LiveFacts>([...access.keys()].map((page) => [page, { links: {}, images: [] }])) };
    };
    const executors = new Executors({ limits: { tasks: 3, bytes: 1_000 } });
    const pages = new LivePages({
      read,
      executors,
      buffers: new SendBuffers(),
      log: { warn: () => undefined, error: () => undefined },
      close: (sock) => {
        sock.closing = true;
      },
      now: () => 0,
    });
    const s = socket();
    const tab = new Map<string, TabPage>();
    let opens = 0;
    let seen = 0;
    const stalls: Array<() => void> = [];
    let systemRunning = 0;
    const onSystem = (fn: () => Promise<unknown> | void) => {
      systemRunning++;
      void executors.run(CAMPAIGN, SYSTEM, 0, async () => fn()).finally(() => systemRunning--);
    };
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    /** Reads the messages sent since the last look, as the tab would, and holds each to the rules. */
    const look = (at: string) => {
      for (const msg of s.ws.sent.slice(seen)) {
        const page = String(msg.page);
        const p = tab.get(page);
        const where = `${JSON.stringify(msg)} at ${at}`;
        assert.ok(p && p.since.size > 0, `nothing about a page goes out before an open of it, nor after its close: ${where}`);
        if (msg.t === "opened") {
          assert.ok(msg.o === p.o && p.state === "waiting", `an opened answers the latest open: ${where}`);
          p.state = "open";
        } else if (msg.t === "closed") {
          assert.ok(p.since.has(msg.o as number), `a closed carries an open sent since the last close: ${where}`);
          if (msg.o === p.o) p.state = "closed";
        }
      }
      seen = s.ws.sent.length;
      assert.ok(s.pages.size <= PAGES_A_SOCKET, `at most 4 pages held: ${at}`);
      assert.ok(new Set([...s.pages.keys(), ...s.opening.keys()]).size <= PAGES_A_SOCKET, `at most 4 pages held or opening: ${at}`);
    };

    for (const [n, step] of steps.entries()) {
      const at = `step ${n} ${JSON.stringify(step)}`;
      switch (step.kind) {
        case "open": {
          const page = PAGES[step.page]!;
          const o = ++opens;
          const p = tab.get(page) ?? { o, state: "closed" as const, since: new Set<number>() };
          tab.set(page, { o, state: "waiting", since: p.since.add(o) });
          pages.open(s, page, step.preview ? "party" : null, o, 10);
          break;
        }
        case "close": {
          const page = PAGES[step.page]!;
          tab.set(page, { o: 0, state: "closed", since: new Set() });
          pages.close(s, page, 10);
          break;
        }
        case "hide":
        case "show": {
          const page = PAGES[step.page]!;
          onSystem(() => {
            if (step.kind === "hide") hidden.add(page);
            else hidden.delete(page);
            return pages.recheck(CAMPAIGN, [s], page);
          });
          break;
        }
        case "drop": {
          const page = PAGES[step.page]!;
          onSystem(() => {
            pages.drop([s], page);
          });
          break;
        }
        case "recheck":
          onSystem(() => pages.recheck(CAMPAIGN, [s], null));
          break;
        case "letRead":
          reads.shift()?.();
          break;
        case "stall":
          onSystem(() => new Promise<void>((resolve) => stalls.push(resolve)));
          break;
        case "unstall":
          stalls.shift()?.();
          break;
      }
      await flush();
      look(at);
    }

    // Everything waiting is let go, so every open still waited on answers.
    for (let i = 0; i < 1_000 && (reads.length > 0 || stalls.length > 0 || systemRunning > 0 || s.opening.size > 0 || s.waiting.size > 0); i++) {
      stalls.shift()?.();
      reads.shift()?.();
      await flush();
      look("the end");
    }
    assert.equal(s.opening.size + s.waiting.size + systemRunning, 0, "nothing still queued or opening");
    for (const page of PAGES) {
      const p = tab.get(page);
      assert.notEqual(p?.state, "waiting", `every open the tab waits on was answered: ${page}`);
      const sub = s.pages.get(page);
      assert.equal(sub?.o, p?.state === "open" ? p.o : undefined, `the tab reads ${page} as the socket holds it`);
      if (sub) assert.ok(!hidden.has(page) && (sub.preview === null || previewsAllowed), `the socket holds only pages its viewer reads: ${page}`);
    }
    pages.detach(s);
    assert.deepEqual(executors.of(CAMPAIGN).waiting(s.account), { tasks: 0, bytes: 0 }, "nothing of the socket counted");
  }

  test("keep the 4, every answer and the tab's last word equal to what the socket holds", { timeout: 60_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepShape, { minLength: 1, maxLength: 60 }), fc.boolean(), (steps, previews) => run(steps, previews)),
      { seed: 20261225, numRuns: 2_000 },
    );
  });
});
