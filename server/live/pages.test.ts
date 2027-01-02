import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import fc from "fast-check";
import type { WebSocket } from "ws";
import * as Y from "yjs";
import { BUSY_CLOSE_MS, BUSY_GAP_MS, BUSY_RETRY_S, CLOSE, PAGES_A_SOCKET } from "#shared/live/limits.ts";
import type { LiveFacts } from "#shared/live/messages.ts";
import type { LiveAccess, StoredDocuments } from "../pages/project.ts";
import { CommitOutcomeUnknown } from "../auth/tx.ts";
import { PoolBusy } from "../db.ts";
import { grow } from "../fixtures/liveStates.ts";
import { SendBuffers } from "./deliver.ts";
import { Executors, SYSTEM, WaitingInput } from "./executor.ts";
import { LivePages, type AccessRead, type PageSocket } from "./pages.ts";
import type { Seat } from "./registry.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument, indexIn } from "../pages/secrets.ts";
import { countFor, Rooms, type Loaded, type Room, type StoreAsk, type StoreOutcome } from "./rooms.ts";
import { HISTORY_SLACK_STRUCTS } from "./compact.ts";
import { heldStructs } from "./scratch.ts";

/**
 * The access table's own counts, bounds and orders
 * (docs/design/m5-coediting.md, sections 5.2 and 7), with no database: 4
 * pages a socket, a `close` that ends the page and any open of it at once
 * (D-261224-2), an open past its account's waiting bounds, which answers
 * `busy`, and a socket that goes on past them for 10 seconds, which closes
 * `4011`. Random orders of opens, closes, rechecks, secrets, drops and
 * reads with no free connection run against a stand-in read the test lets
 * go. Reading a page's access from the
 * database is server/live/access.itest.ts's.
 */

/** A subscription's edit state as an open gives it, for the subscriptions a test sets up by hand. */
let keys = 0;
const editsOf = () => ({ key: ++keys, stream: null, m: 1, retry: 0, turnM: 1, turnRetry: 0, modeM: 1, no: 0, dropping: null });

/** The edit door's guard, which these tests never ask. */
const NO_DOOR = { meet: () => undefined, leave: () => undefined };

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

/** The histories of a page whose documents have none, as before any writer's open. */
const NO_HISTORIES: LiveAccess["histories"] = { body: null, secrets: new Map() };

/** Rooms no open here loads: every access these tables read is a reader's. */
function noRooms(): Rooms {
  return new Rooms({ load: () => Promise.reject(new Error("no load here")), executors: new Executors(), log: { warn: () => undefined, error: () => undefined } });
}

function socket(account = "a", tab: string | null = null): PageSocket & { ws: FakeWs; closedBy: number[] } {
  const seat = { session: `s-${account}`, account, campaign: CAMPAIGN, address: "x", ended: false, onEnded: null, role: "player" } as unknown as Seat;
  return {
    id: `o-${account}`,
    account,
    session: seat.session,
    address: "x",
    campaign: CAMPAIGN,
    seat,
    tab,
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
  s.pages.set(page, { page, o: 0, preview: null, mode: "read", why: "role", secrets: [], anchors: new Map(), bodyState: false, docs: new Map([["body", null]]), sent: new Map(), facts: "", edits: editsOf() });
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
    door: NO_DOOR,
    read: () => Promise.reject(new Error("no read here")),
    followed: () => false,
    executors,
    rooms: noRooms(),
    socketsOf: () => [],
    dms: async () => [],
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
  test("ends the page's subscriptions with no read: busy with its retry where no open waits, without a word where one does, which stays queued to read for itself (D-261225-2)", () => {
    const t = table();
    const [holds, opens, queued, other] = [socket("a"), socket("b"), socket("c"), socket("d")];
    held(holds, "p1");
    held(holds, "p2");
    held(opens, "p1");
    t.pages.open(opens, "p1", "party", 3, 10);
    t.pages.open(queued, "p1", null, 4, 10);
    held(other, "p2");
    assert.equal(t.pages.drop(CAMPAIGN, [holds, opens, queued, other], "p1"), 2);
    assert.deepEqual(holds.ws.sent, [{ t: "closed", page: "p1", o: 0, why: "busy", retry: BUSY_RETRY_S }]);
    assert.deepEqual([...holds.pages.keys()], ["p2"]);
    // The tab waits for its open's answer, which the open gives once it reads.
    assert.deepEqual(opens.ws.sent, []);
    assert.equal(opens.pages.size, 0);
    assert.equal(opens.opening.get("p1")?.o, 3);
    assert.deepEqual(queued.ws.sent, []);
    assert.equal(queued.opening.get("p1")?.o, 4);
    assert.deepEqual(other.ws.sent, []);
  });
});

describe("an open of a page a write still follows", () => {
  /**
   * An access table whose read finds the pages in `readable`, and whose follow covers the pages in `followed`. With
   * `endsDuringRead`, each read ends every follow before it answers, as a write whose outcome reads final meanwhile.
   */
  function following(readable: readonly string[], followed: string[], endsDuringRead = false) {
    const access: LiveAccess = { edit: false, why: "role", rev: null, secrets: [], histories: NO_HISTORIES };
    const pages = new LivePages({
      door: NO_DOOR,
      read: async (_campaign, _viewer, ids, factsFor) => {
        if (endsDuringRead) followed.length = 0;
        const found = new Map(ids.filter((id) => readable.includes(id)).map((id) => [id, access] as const));
        return { access: found, facts: new Map(factsFor(found).map((id) => [id, { links: {}, images: [] }] as const)), docs: new Map() };
      },
      followed: (_campaign, page) => followed.includes(page),
      executors: new Executors(),
      rooms: noRooms(),
      socketsOf: () => [],
      dms: async () => [],
      buffers: new SendBuffers(),
      log: { warn: () => undefined, error: () => undefined },
      close: () => undefined,
      now: () => 0,
    });
    return pages;
  }

  test("answers busy with its retry for a viewer with access, and nothing joins, the page it replaced going too", async () => {
    const pages = following(["p1"], ["p1"]);
    const s = socket();
    held(s, "p1");
    pages.open(s, "p1", null, 1, 10);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(s.ws.sent, [{ t: "closed", page: "p1", o: 1, why: "busy", retry: BUSY_RETRY_S }]);
    assert.equal(s.pages.size + s.opening.size, 0);
  });

  test("answers gone without access, as a missing page does, so the follow names no hidden page", async () => {
    const pages = following([], ["hidden"]);
    const s = socket();
    pages.open(s, "hidden", null, 1, 10);
    pages.open(s, "missing", null, 2, 10);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(s.ws.sent, [
      { t: "closed", page: "hidden", o: 1, why: "gone" },
      { t: "closed", page: "missing", o: 2, why: "gone" },
    ]);
  });

  test("asks whether a write is followed before its read, so a follow that ends during the read leaves busy, never a join on what the read saw (LIVE-ANSWERS-OPUS-16)", async () => {
    const pages = following(["p1"], ["p1"], true);
    const s = socket();
    pages.open(s, "p1", null, 1, 10);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(s.ws.sent, [{ t: "closed", page: "p1", o: 1, why: "busy", retry: BUSY_RETRY_S }]);
    assert.equal(s.pages.has("p1"), false);
  });

  test("opens a page no followed write covers", async () => {
    const pages = following(["p1", "p2"], ["p2"]);
    const s = socket();
    pages.open(s, "p1", null, 1, 10);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(s.ws.sent[0]?.t, "opened");
    assert.equal(s.pages.has("p1"), true);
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
      door: NO_DOOR,
      read: () => Promise.reject(err),
      followed: () => false,
      executors: new Executors(),
      rooms: noRooms(),
      socketsOf: () => [],
      dms: async () => [],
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
    let access: LiveAccess = { edit: false, why: "trashed", rev: 3, secrets: [], histories: NO_HISTORIES };
    let facts: LiveFacts = { links: {}, images: [], labels: {} };
    const pages = new LivePages({
      door: NO_DOOR,
      read: async (_campaign, _viewer, ids, factsFor) => {
        const found = new Map(ids.map((id) => [id, access] as const));
        return { access: found, facts: new Map(factsFor(found).map((id) => [id, facts] as const)), docs: new Map() };
      },
      followed: () => false,
      executors: new Executors(),
      rooms: noRooms(),
      socketsOf: () => [],
      dms: async () => [],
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
    // An archived campaign's page has no revision and no labels for anyone, as the projection gives it.
    access = { edit: false, why: "archived", rev: null, secrets: [], histories: NO_HISTORIES };
    facts = { links: {}, images: [] };
    await pages.recheck(CAMPAIGN, [s], null);
    assert.deepEqual(s.ws.sent.at(-1), { t: "mode", page: "p1", mode: "read", m: 2, why: "archived", facts });
    access = { edit: true, why: null, rev: 4, secrets: [], histories: NO_HISTORIES };
    facts = { links: {}, images: [], labels: { h: "Label" } };
    await pages.recheck(CAMPAIGN, [s], null);
    assert.deepEqual(s.ws.sent.at(-1), { t: "mode", page: "p1", mode: "edit", m: 3, rev: 4, facts });
  });
});

describe("a recheck of a room", () => {
  test("tries each editor's account, so one editor's demotion leaves the room to another who still writes the page (ROOMS-OPUS-11)", async () => {
    const histories: LiveAccess["histories"] = { body: "h1", secrets: new Map() };
    const writes = new Map([
      ["a1", true],
      ["a2", true],
    ]);
    const accessOf = (account: string): LiveAccess => (writes.get(account) ? { edit: true, why: null, rev: 1, secrets: [], histories } : { edit: false, why: "role", rev: null, secrets: [], histories });
    const facts: LiveFacts = { links: {}, images: [] };
    const rooms = new Rooms({
      load: async (campaign, account, page): Promise<Loaded> => {
        const ydoc = new Y.Doc();
        return { room: { campaign, page, loader: account, client: 2 ** 28, owner: null, body: { ydoc, history: "h1", storedSv: Y.encodeStateVector(ydoc) }, secrets: new Map(), handles: new Map(), deleted: new Set() }, changed: new Set(), rev: 1 };
      },
      executors: new Executors(),
      log: { warn: () => undefined, error: () => undefined },
    });
    const sockets = [socket("a1"), socket("a2")];
    const pages = new LivePages({
      door: NO_DOOR,
      read: async (_campaign, viewer, ids, factsFor) => {
        const found = new Map(ids.map((id) => [id, accessOf(viewer.account)] as const));
        return { access: found, facts: new Map(factsFor(found).map((id) => [id, facts] as const)), docs: new Map() };
      },
      followed: () => false,
      executors: new Executors(),
      rooms,
      socketsOf: () => sockets,
      dms: async () => [],
      buffers: new SendBuffers(),
      log: { warn: () => undefined, error: () => undefined },
      close: () => undefined,
      now: () => 0,
    });
    for (const s of sockets) {
      pages.open(s, "p1", null, 1, 10);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(s.pages.get("p1")?.mode, "edit");
    }
    writes.set("a1", false);
    await pages.recheck(CAMPAIGN, sockets, null);
    assert.equal(sockets[0]!.pages.get("p1")?.mode, "read");
    assert.equal(sockets[1]!.pages.get("p1")?.mode, "edit");
    assert.notEqual(rooms.get(CAMPAIGN, "p1"), null, "the room stays for the editor who still writes the page");
    rooms.stop();
  });
});

/**
 * A room that unloads or reloads holding changes no store took (section 5.8): who of its page's subscriptions ends,
 * what a recheck keeps, and the lines it writes.
 */
describe("a room's unload and its page's subscriptions", () => {
  type Lines = Array<[string, Record<string, unknown>]>;

  /**
   * A page with a secret whose room each load builds anew, under the history `h<loads>`, and the access `access()`
   * gives each viewer, with what the rooms and the pages log. `store` answers the rooms' stores, none by default.
   */
  function unloading(opts: { access: (account: string) => LiveAccess | undefined; store?: (ask: StoreAsk) => StoreOutcome; dms?: () => readonly string[]; retryMs?: number }) {
    const lines: Lines = [];
    const log = { warn: (fields: Record<string, unknown>, msg: string) => lines.push([msg, fields]), error: () => undefined };
    let loads = 0;
    const executors = new Executors();
    let pages: LivePages | null = null;
    const rooms = new Rooms({
      load: async (campaign, account, page): Promise<Loaded> => {
        loads++;
        const ydoc = buildDocument({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `load ${loads}` }] }] }, 42);
        const secret = new Y.Doc();
        const room: Room = { campaign, page, loader: account, client: 2 ** 28, owner: null, body: { ydoc, history: `h${loads}`, storedSv: Y.encodeStateVector(ydoc) }, secrets: new Map([["s1", { ydoc: secret, history: "h-s1", storedSv: Y.encodeStateVector(secret), anchor: anchorsIn(ydoc, [{ id: "s1", at: 0 }]).get("s1")!, place: 0 }]]), handles: new Map(), deleted: new Set() };
        return { room, changed: new Set(loads > 1 ? ["body"] : []), rev: loads };
      },
      executors,
      log,
      ...(opts.store ? { store: async (ask: StoreAsk) => opts.store!(ask) } : {}),
      told: {
        stored: (room, rev, docs, marks) => pages!.stored(room, rev, docs, marks),
        unstored: (room, doc, why) => pages!.unstored(room, doc, why),
        lost: (room, docs) => pages!.lost(room, docs),
        changed: (room, docs) => pages!.changed(room, docs),
        compacted: (room, was) => pages!.compacted(room, was),
        loaded: (room) => pages!.loaded(room),
      },
      quietMs: 1,
      firstMs: 1,
      ...(opts.retryMs === undefined ? {} : { retryMs: opts.retryMs }),
    });
    const sockets: Array<ReturnType<typeof socket>> = [];
    pages = new LivePages({
      door: NO_DOOR,
      read: async (_campaign, viewer, ids, factsFor) => {
        const found = new Map<string, LiveAccess>();
        for (const id of ids) {
          const a = opts.access(viewer.account);
          if (a) found.set(id, a);
        }
        return { access: found, facts: new Map(factsFor(found).map((id) => [id, { links: {}, images: [] }] as const)), docs: new Map() };
      },
      followed: () => false,
      executors,
      rooms,
      socketsOf: () => sockets,
      dms: async () => opts.dms?.() ?? [],
      buffers: new SendBuffers(),
      log,
      close: () => undefined,
      now: () => 0,
    });
    /** A socket of `account`, in `tab`, holding the page with `docs`, in edit mode or read. */
    const holder = (account: string, docs: Record<string, string | null>, mode: "edit" | "read" = "read", tab: string | null = null) => {
      const s = socket(account, tab);
      s.pages.set("p1", { page: "p1", o: 7, preview: null, mode, why: mode === "edit" ? null : "role", secrets: "s1" in docs ? ["s1"] : [], anchors: new Map(), bodyState: true, docs: new Map(Object.entries(docs)), sent: new Map(), facts: "", edits: editsOf() });
      sockets.push(s);
      return s;
    };
    const loaded = async () => {
      const got = await rooms.open(CAMPAIGN, "dm", "p1");
      assert.ok("room" in got);
      return got.room;
    };
    const edit = (room: Room, docs: string[], urgent = false, tab = "t1", n = 1, account = "dm") =>
      assert.ok(rooms.accepted(room, { account, tab, n, at: "2026-12-26 10:00:00+00", docs: new Map(docs.map((doc) => [doc, { urgent }])) }));
    const busy = (s: ReturnType<typeof socket>) => s.ws.sent.some((m) => m.t === "closed" && m.why === "busy" && m.retry === BUSY_RETRY_S);
    const line = (msg: string) => lines.filter(([m]) => m === msg).map(([, fields]) => fields);
    return { rooms, pages, lines, line, holder, loaded, edit, busy, loads: () => loads, sockets };
  }

  /** The anchor each load of the harness gives s1, at the body's start, so a writer's read places it where the room does. */
  const S1_ANCHOR = Buffer.from(anchorsIn(buildDocument({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "load 1" }] }] }, 42), [{ id: "s1", at: 0 }]).get("s1")!).toString("base64");
  const writes = (histories: LiveAccess["histories"]): LiveAccess => ({ edit: true, why: null, rev: 1, secrets: [{ id: "s1", anchor: S1_ANCHOR }], histories });
  const H1: LiveAccess["histories"] = { body: "h1", secrets: new Map([["s1", "h-s1"]]) };

  test("ends only the subscriptions holding a document whose changes went, one with an open queued without a word, and logs how many (M5D-ASTRA-33, M5D-OPUS-56)", async () => {
    const t = unloading({ access: () => writes(H1) });
    const dm = t.holder("dm", { body: "h1", s1: "h-s1" }, "edit");
    const player = t.holder("p", { body: "h1" });
    const queued = t.holder("dm2", { body: "h1", s1: "h-s1" });
    queued.opening.set("p1", { o: 8, leave: () => true });
    const room = await t.loaded();
    t.edit(room, ["s1"]);
    t.rooms.unload(CAMPAIGN, "p1", "rewritten");
    assert.ok(t.busy(dm), "the DM holding the secret ends busy");
    assert.ok(!dm.pages.has("p1"));
    assert.deepEqual(player.ws.sent, [], "the Player, who holds only the stored body, notices nothing");
    assert.ok(player.pages.has("p1"));
    assert.ok(!queued.pages.has("p1") && queued.ws.sent.length === 0, "one with an open queued goes without a word");
    assert.deepEqual(t.line("live store unloaded"), [{ campaignId: CAMPAIGN, pageId: "p1", why: "rewritten", closed: 2 }]);

    const again = await t.loaded();
    t.edit(again, ["body"]);
    t.rooms.unload(CAMPAIGN, "p1", "rewritten");
    assert.ok(t.busy(player), "a body's changes end every holder of the page");
    t.rooms.stop();
  });

  test("a dropped page counts every holder it ends, before the unload's own ends take any", async () => {
    const t = unloading({ access: () => writes(H1) });
    const holders = [t.holder("dm", { body: "h1" }, "edit"), t.holder("p", { body: "h1" })];
    const room = await t.loaded();
    t.edit(room, ["body"]);
    assert.equal(t.pages.drop(CAMPAIGN, holders, "p1"), 2);
    assert.equal(t.rooms.get(CAMPAIGN, "p1"), null);
    assert.deepEqual(t.line("live store unloaded"), [{ campaignId: CAMPAIGN, pageId: "p1", why: "unknown", closed: 0 }]);
    t.rooms.stop();
  });

  test("a recheck keeps a room whose writers were demoted or no longer read the page, unloads one in the trash or an archived campaign, and reloads one a write outside rewrote (D-261222-13, D-261222-30)", async () => {
    let access: LiveAccess | undefined = { edit: false, why: "role", rev: null, secrets: [], histories: H1 };
    const t = unloading({ access: () => access });
    const reader = t.holder("p", { body: "h1" });
    const room = await t.loaded();
    t.edit(room, ["body"]);
    await t.pages.recheck(CAMPAIGN, [reader], "p1");
    assert.equal(t.rooms.get(CAMPAIGN, "p1"), room, "a demotion keeps the room, whose timers store its changes");
    assert.equal(t.rooms.unstoredOf(room).size, 1);
    access = undefined;
    await t.pages.recheck(CAMPAIGN, [], "p1");
    assert.equal(t.rooms.get(CAMPAIGN, "p1"), room, "so does a page its loader no longer reads");
    for (const why of ["trashed", "archived"] as const) {
      access = { edit: false, why, rev: null, secrets: [], histories: H1 };
      const rm = t.rooms.get(CAMPAIGN, "p1") ?? (await t.loaded());
      t.edit(rm, ["body"]);
      await t.pages.recheck(CAMPAIGN, [], "p1");
      assert.equal(t.rooms.get(CAMPAIGN, "p1"), null, why);
      assert.equal(t.line("live store unloaded").at(-1)?.why, why);
    }
    const rewritten = await t.loaded();
    const n = t.loads();
    access = writes({ body: `h${n + 1}`, secrets: new Map([["s1", "h-s1"]]) });
    const writer = t.holder("dm", { body: `h${n}`, s1: "h-s1" }, "edit");
    await t.pages.recheck(CAMPAIGN, [writer], "p1");
    assert.notEqual(t.rooms.get(CAMPAIGN, "p1"), rewritten);
    assert.equal(t.rooms.get(CAMPAIGN, "p1")?.body.history, `h${n + 1}`, "loaded again under the writer");
    assert.ok(writer.ws.sent.some((m) => m.t === "reset" && m.doc === "body" && m.history === `h${n + 1}`));
    const reset = t.line("room reset");
    assert.equal(reset.length, 1);
    assert.deepEqual({ ...reset[0], bytes: 0 }, { campaignId: CAMPAIGN, pageId: "p1", why: "save", bytes: 0 });
    assert.ok((reset[0]!.bytes as number) > 0, "the bytes of the state its reset sent");
    t.rooms.stop();
  });

  test("a recheck reads the page as a current DM once no editor and not its loader writes it, so a demotion that hides a secret keeps the room and a rewrite of that secret still unloads it (D-261222-13, D-261222-19)", async () => {
    const asPlayer: LiveAccess = { edit: false, why: "role", rev: null, secrets: [], histories: { body: "h1", secrets: new Map() } };
    let asDm = writes(H1);
    let dms = ["dm2"];
    const t = unloading({ access: (account) => (account === "dm2" ? asDm : asPlayer), dms: () => dms });
    const reader = t.holder("dm", { body: "h1" });
    const room = await t.loaded();
    t.edit(room, ["s1"]);
    await t.pages.recheck(CAMPAIGN, [reader], "p1");
    assert.equal(t.rooms.get(CAMPAIGN, "p1"), room, "the DM's read lists the hidden secret under the room's history");
    dms = [];
    await t.pages.recheck(CAMPAIGN, [reader], "p1");
    assert.equal(t.rooms.get(CAMPAIGN, "p1"), room, "with no writer left no store can write the room, and the documents its loader reads match");
    dms = ["dm2"];
    asDm = writes({ body: "h1", secrets: new Map([["s1", "h-s1b"]]) });
    await t.pages.recheck(CAMPAIGN, [reader], "p1");
    assert.notEqual(t.rooms.get(CAMPAIGN, "p1"), room, "the DM's read shows the write outside that gave the hidden secret another history");
    assert.deepEqual(
      t.line("live store unloaded").map((l) => l.why),
      ["rewritten"],
    );
    assert.equal(t.rooms.get(CAMPAIGN, "p1")?.loader, "dm2", "loaded again under the DM");
    t.rooms.stop();
  });

  /** Waits a few milliseconds at a time until `done()`, at most a second. */
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(done(), "in time");
  };
  /** s1's anchor after the body's one block, where an edit of the body can move it. */
  const MOVED = Buffer.from(anchorsIn(buildDocument({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "load 1" }] }] }, 42), [{ id: "s1", at: 1 }]).get("s1")!).toString("base64");
  const svsOf = (ask: StoreAsk) => new Map([...ask.docs].map((doc) => [doc, new Uint8Array([0])]));
  /** Each secret's place as a store that writes the body writes it, from the room. */
  const placesOf = (ask: StoreAsk) => new Map([...ask.room.secrets].map(([id, x]) => [id, { anchor: x.anchor, at: indexIn(ask.room.body.ydoc, x.anchor)!, place: x.place }]));

  test("a recheck compares what is stored with what the room last loaded or stored, never with what it holds: a save that moved nothing keeps a room holding a move no store wrote, which its next store writes at the save's revision (STORE-FABLE-6)", async () => {
    let access = writes(H1);
    const asks: StoreAsk[] = [];
    let room = false;
    const t = unloading({ access: () => access, store: (ask) => (asks.push(ask), room ? { stored: ask.rev + 1, svs: svsOf(ask), places: placesOf(ask) } : { refused: "page_space" }), retryMs: 20 });
    const dm = t.holder("dm", { body: "h1", s1: "h-s1" }, "edit");
    const loaded = await t.loaded();
    loaded.secrets.get("s1")!.anchor = Buffer.from(MOVED, "base64");
    t.edit(loaded, ["body"]);
    await until(() => asks.length === 1);
    // A save of the same text with s1 where it is stored raises the revision.
    access = { ...writes(H1), rev: 2 };
    await t.pages.recheck(CAMPAIGN, [dm], "p1");
    assert.equal(t.rooms.get(CAMPAIGN, "p1"), loaded, "the room stays");
    assert.equal(t.busy(dm), false);
    room = true;
    await until(() => dm.ws.sent.some((m) => m.t === "stored"));
    assert.equal(asks.at(-1)!.rev, 2, "the store guards on the save's revision");
    // The store wrote the move, which the room keeps as stored, so a recheck that reads it keeps the room.
    access = { ...writes(H1), rev: 3, secrets: [{ id: "s1", anchor: MOVED }] };
    await t.pages.recheck(CAMPAIGN, [dm], "p1");
    assert.equal(t.rooms.get(CAMPAIGN, "p1"), loaded, "the room stays after its store");
    assert.deepEqual(t.line("live store unloaded"), []);
    t.rooms.stop();
  });

  test("a recheck between a timed store whose COMMIT stood with its answer lost and that store's retry gives the room the new revision where the store moved no secret, so the retry stores and resets no one", async () => {
    let access = writes(H1);
    const asks: StoreAsk[] = [];
    const t = unloading({
      access: () => access,
      store: (ask) => {
        asks.push(ask);
        if (asks.length > 1) return { stored: ask.rev + 1, svs: svsOf(ask) };
        access = { ...writes(H1), rev: 2 };
        throw new CommitOutcomeUnknown(new Error("the connection closed"));
      },
      retryMs: 50,
    });
    const dm = t.holder("dm", { body: "h1", s1: "h-s1" }, "edit");
    const loaded = await t.loaded();
    t.edit(loaded, ["body"]);
    await until(() => asks.length === 1);
    await t.pages.recheck(CAMPAIGN, [dm], "p1");
    assert.equal(t.rooms.get(CAMPAIGN, "p1"), loaded, "the room stays");
    await until(() => dm.ws.sent.some((m) => m.t === "stored"));
    assert.equal(asks[1]!.rev, 2, "the retry guards on the revision the lost COMMIT left");
    assert.equal(t.busy(dm), false);
    assert.equal(dm.ws.sent.filter((m) => m.t === "reset").length, 0);
    t.rooms.stop();
  });

  test("a recheck between a timed store whose COMMIT stood with its answer lost and that store's retry reads a secret the store moved as another's write, so the room loads again and the holders of what it held unstored end busy (Appendix J)", async () => {
    let access = writes(H1);
    let asks = 0;
    const t = unloading({
      access: () => access,
      store: () => {
        asks++;
        access = { ...writes(H1), rev: 2, secrets: [{ id: "s1", anchor: MOVED }] };
        throw new CommitOutcomeUnknown(new Error("the connection closed"));
      },
      retryMs: 60_000,
    });
    const dm = t.holder("dm", { body: "h1", s1: "h-s1" }, "edit");
    const loaded = await t.loaded();
    loaded.secrets.get("s1")!.anchor = Buffer.from(MOVED, "base64");
    t.edit(loaded, ["body"]);
    await until(() => asks === 1);
    await t.pages.recheck(CAMPAIGN, [dm], "p1");
    assert.notEqual(t.rooms.get(CAMPAIGN, "p1"), loaded, "loaded again");
    assert.ok(t.busy(dm), "the holder of the body's unstored changes ends busy");
    assert.deepEqual(
      t.line("live store unloaded").map((l) => l.why),
      ["rewritten"],
    );
    t.rooms.stop();
  });

  test("a store that found another revision ends the holders of what it lost, loads the page again, and resets the others (section 5.8)", async () => {
    let access = writes(H1);
    const t = unloading({ access: () => access, store: () => ({ changed: true }) });
    const dm = t.holder("dm", { body: "h1", s1: "h-s1" }, "edit");
    const player = t.holder("p", { body: "h1" });
    const room = await t.loaded();
    access = writes({ body: "h2", secrets: new Map([["s1", "h-s1"]]) });
    t.edit(room, ["s1"], true);
    for (let i = 0; i < 20 && t.line("room reset").length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(t.busy(dm), "the DM, holding the secret whose changes went, ends busy");
    assert.ok(player.ws.sent.some((m) => m.t === "reset" && m.doc === "body" && m.history === "h2"), "the Player takes the body loaded again");
    assert.equal(player.pages.get("p1")?.docs.get("body"), "h2");
    assert.equal(t.rooms.get(CAMPAIGN, "p1")?.body.history, "h2");
    assert.deepEqual(t.line("room reset").map((f) => f.why), ["guard"]);
    assert.deepEqual(t.line("live store unloaded"), [], "no unload line: the page loaded again");
    t.rooms.stop();
  });

  describe("a store's word to the page's writers", () => {
    const sv = (doc: string) => new Uint8Array([doc.length, 7]);
    const b64 = (doc: string) => Buffer.from(sv(doc)).toString("base64");
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 40 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const ofType = (s: ReturnType<typeof socket>, type: string) => s.ws.sent.filter((m) => m.t === type);
    const kinds = (s: ReturnType<typeof socket>) => s.ws.sent.map((m) => m.t);

    test("stored goes to each edit-mode subscription holding a document the store wrote under the room's history, with only those documents and its tab's highest accepted edit number (section 5.8, D-261222-160)", async () => {
      let rev = 4;
      const t = unloading({ access: () => writes(H1), store: (ask) => ({ stored: ++rev, svs: new Map([...ask.docs].map((doc) => [doc, sv(doc)])) }) });
      const dm = t.holder("dm", { body: "h1", s1: "h-s1" }, "edit", "t1");
      const dm2 = t.holder("dm2", { body: "h1" }, "edit", "t2");
      const idle = t.holder("dm3", { body: "h1", s1: "h-s1" }, "edit", "t3");
      const older = t.holder("dm4", { body: "h0" }, "edit", "t4");
      const player = t.holder("p", { body: "h1", s1: "h-s1" }, "read", "t5");
      const previewing = t.holder("dm5", { body: "h1" }, "edit", "t6");
      previewing.pages.set("p1", { ...previewing.pages.get("p1")!, preview: "party" });
      const room = await t.loaded();

      t.edit(room, ["s1"], true, "t1", 3);
      await until(() => ofType(dm, "stored").length > 0);
      assert.deepEqual(ofType(dm, "stored"), [{ t: "stored", page: "p1", rev: 5, docs: { s1: { sv: b64("s1"), n: 3 } } }]);
      assert.deepEqual(ofType(idle, "stored"), [{ t: "stored", page: "p1", rev: 5, docs: { s1: { sv: b64("s1") } } }], "a tab with no edit accepted gets no number");
      assert.deepEqual(ofType(dm2, "stored"), [], "nothing for a writer holding no document the store wrote");

      t.edit(room, ["body"], false, "t2", 2, "dm2");
      t.edit(room, ["body"], false, "t1", 4);
      await t.rooms.stop();
      assert.deepEqual(ofType(dm, "stored").at(-1), { t: "stored", page: "p1", rev: 6, docs: { body: { sv: b64("body"), n: 4 } } });
      assert.deepEqual(ofType(dm2, "stored"), [{ t: "stored", page: "p1", rev: 6, docs: { body: { sv: b64("body"), n: 2 } } }]);
      assert.deepEqual(ofType(idle, "stored").at(-1), { t: "stored", page: "p1", rev: 6, docs: { body: { sv: b64("body") } } });
      for (const [s, who] of [
        [older, "a writer holding the body under another history"],
        [player, "a reader"],
        [previewing, "a preview"],
      ] as const) {
        assert.deepEqual(s.ws.sent, [], `nothing for ${who}`);
      }
    });

    test("a tab's watermark is its account's, so another account's tab of the same ID hears none of its edit numbers (STORE-FABLE-10)", async () => {
      let rev = 4;
      const t = unloading({ access: () => writes(H1), store: (ask) => ({ stored: ++rev, svs: new Map([...ask.docs].map((doc) => [doc, sv(doc)])) }) });
      const dm = t.holder("dm", { body: "h1" }, "edit", "t1");
      const other = t.holder("dm2", { body: "h1" }, "edit", "t1");
      const room = await t.loaded();
      t.edit(room, ["body"], true, "t1", 3);
      await until(() => ofType(dm, "stored").length > 0 && ofType(other, "stored").length > 0);
      assert.deepEqual(ofType(dm, "stored"), [{ t: "stored", page: "p1", rev: 5, docs: { body: { sv: b64("body"), n: 3 } } }]);
      assert.deepEqual(ofType(other, "stored"), [{ t: "stored", page: "p1", rev: 5, docs: { body: { sv: b64("body") } } }], "no number for the other account's tab");
      t.edit(room, ["body"], true, "t1", 1, "dm2");
      await until(() => ofType(other, "stored").length > 1);
      assert.deepEqual(ofType(other, "stored").at(-1), { t: "stored", page: "p1", rev: 6, docs: { body: { sv: b64("body"), n: 1 } } });
      assert.deepEqual(ofType(dm, "stored").at(-1), { t: "stored", page: "p1", rev: 6, docs: { body: { sv: b64("body"), n: 3 } } });
      await t.rooms.stop();
    });

    test("unstored goes to each edit-mode subscription holding the document, and to one that opens in edit mode, turns to it or gains the secret before a store writes it (section 5.8, D-261222-140)", async () => {
      const t = unloading({ access: () => writes(H1), store: () => ({ refused: "page_space" }) });
      const dm = t.holder("dm", { body: "h1", s1: "h-s1" }, "edit", "t1");
      const dm2 = t.holder("dm2", { body: "h1" }, "edit", "t2");
      const player = t.holder("p", { body: "h1", s1: "h-s1" }, "read", "t3");
      // The anchors their access gives, so a recheck sends none.
      for (const s of [dm, player]) s.pages.get("p1")!.anchors.set("s1", S1_ANCHOR);
      const room = await t.loaded();
      const word = { t: "unstored", page: "p1", doc: "s1", why: "page_space" };

      t.edit(room, ["s1"], true);
      await until(() => dm.ws.sent.length > 0);
      assert.deepEqual(dm.ws.sent, [word]);
      assert.deepEqual(dm2.ws.sent, [], "nothing for a writer not holding the secret");
      assert.deepEqual(player.ws.sent, [], "nothing for a reader");

      await t.pages.recheck(CAMPAIGN, [dm, dm2, player], "p1");
      assert.deepEqual(kinds(player), ["mode", "unstored"], "a reader made a writer hears it after its mode");
      assert.deepEqual(player.ws.sent.at(-1), word);
      assert.deepEqual(kinds(dm2), ["update", "unstored"], "a writer that gains the secret hears it after the update that adds it");
      assert.deepEqual(dm2.ws.sent.at(-1), word);
      assert.deepEqual(dm.ws.sent, [word], "nothing again for a writer told already");

      const opener = socket("dm3", "t4");
      t.pages.open(opener, "p1", null, 9, 10);
      await until(() => opener.ws.sent.length > 1);
      assert.deepEqual(kinds(opener), ["opened", "unstored"]);
      assert.deepEqual(opener.ws.sent.at(-1), word);
      await t.rooms.stop();
    });
  });

  test("sends each holder of a document built again its reset after the store, with rebase only where it was sent every change the document held, the body's new anchors to each reader of a secret, and the writers' stored after it (D-261222-149, D-261222-162)", async () => {
    const t = unloading({
      access: () => writes(H1),
      store: (ask) => ({ stored: 2, svs: new Map([...ask.docs].map((doc) => [doc, Y.encodeStateVector(ask.compacted?.docs.get(doc)?.ydoc ?? ask.room.body.ydoc)])) }),
    });
    const room = await t.loaded();
    // The tab that types, the tab refused read-only with a letter on its way, a Player on the body, and a tab holding
    // the body under a history a write outside the room gave it, whose recheck has not run yet.
    const typing = t.holder("dm", { body: "h1", s1: "h-s1" }, "edit", "t1");
    const refused = t.holder("dm2", { body: "h1", s1: "h-s1" }, "read", "t0");
    const player = t.holder("p", { body: "h1" });
    const other = t.holder("x", { body: "h0" });
    for (const s of [typing, refused, player]) {
      for (const doc of s.pages.get("p1")!.docs.keys()) {
        const count = countFor(doc === "body" ? room.body : room.secrets.get(doc)!)!;
        s.pages.get("p1")!.sent.set(doc, { of: count, changes: count.changes });
      }
    }
    const build = t.rooms.counted(room, "body")!.build;
    // The typing tab's edits, past the body's bound: each relayed to it, as the edit's wiring sends, and to no one else.
    const old = room.body.ydoc;
    grow(old, 2 * build + 128);
    typing.pages.get("p1")!.sent.get("body")!.changes = countFor(room.body)!.changes;
    // After the body's only block, so its anchor names a block of the old history: one at the start names none.
    room.secrets.get("s1")!.anchor = anchorsIn(old, [{ id: "s1", at: 1 }]).get("s1")!;
    const oldAnchor = Buffer.from(room.secrets.get("s1")!.anchor).toString("base64");
    for (const s of [typing, refused]) s.pages.get("p1")!.anchors.set("s1", oldAnchor);
    const until = async (done: () => boolean) => {
      const end = Date.now() + 1_000;
      while (!done()) {
        if (Date.now() > end) throw new Error("not in a second");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    // A tab that opens now takes the room's state whole, every change so far in it.
    const opener = socket("dm3", "t3");
    t.sockets.push(opener);
    t.pages.open(opener, "p1", null, 9, 10);
    await until(() => opener.ws.sent.some((m) => m.t === "opened"));
    opener.ws.sent.length = 0;
    t.edit(room, ["body"]);
    await until(() => typing.ws.sent.some((m) => m.t === "stored"));
    assert.notEqual(room.body.history, "h1");
    const reset = (rebase: boolean) => ({ t: "reset", page: "p1", doc: "body", history: room.body.history, state: Buffer.from(Y.encodeStateAsUpdate(room.body.ydoc)).toString("base64"), rebase });
    const anchor = Buffer.from(room.secrets.get("s1")!.anchor).toString("base64");
    assert.notEqual(anchor, oldAnchor);
    const anchors = { t: "update", page: "p1", secrets: { order: ["s1"], anchors: { s1: anchor } } };
    assert.deepEqual(typing.ws.sent.slice(0, 2), [reset(true), anchors], "the tab sent every change rebases over the reset, then takes the anchors");
    assert.deepEqual(typing.ws.sent[2]?.t, "stored", "and hears the store after it");
    assert.deepEqual(refused.ws.sent, [reset(false), anchors], "a tab that missed a change takes the state whole");
    assert.deepEqual(player.ws.sent, [reset(false)], "a reader of no secret takes no anchors");
    assert.deepEqual(other.ws.sent, [], "a subscription of another history takes nothing");
    assert.deepEqual(opener.ws.sent.slice(0, 2), [reset(true), anchors], "a tab that opened after the changes rebases");
    for (const s of [typing, refused, player, opener]) {
      const sub = s.pages.get("p1")!;
      assert.equal(sub.docs.get("body"), room.body.history);
      assert.deepEqual(sub.sent.get("body"), { of: countFor(room.body), changes: countFor(room.body)!.changes });
    }
    await t.rooms.stop();
  });

  test("sends a compacted secret's reset to the subscriptions reading it alone, so a Player holding the body alone hears nothing of it (LHS-OPUS-4)", async () => {
    const t = unloading({
      access: () => writes(H1),
      store: (ask) => ({ stored: 2, svs: new Map([...ask.docs].map((doc) => [doc, Y.encodeStateVector(ask.compacted?.docs.get(doc)?.ydoc ?? (doc === "body" ? ask.room.body.ydoc : ask.room.secrets.get(doc)!.ydoc))])) }),
    });
    const room = await t.loaded();
    const s1 = room.secrets.get("s1")!;
    s1.ydoc.destroy();
    s1.ydoc = buildDocument({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "The vault's key" }] }] }, 43);
    const dm = t.holder("dm", { body: "h1", s1: "h-s1" }, "edit", "t1");
    const player = t.holder("p", { body: "h1" });
    grow(s1.ydoc, 2 * t.rooms.counted(room, "s1")!.build + 128);
    t.edit(room, ["s1"]);
    for (let i = 0; i < 200 && !dm.ws.sent.some((m) => m.t === "stored"); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.notEqual(s1.history, "h-s1", "built again");
    assert.deepEqual(
      dm.ws.sent.map((m) => [m.t, m.doc ?? null]),
      [
        ["reset", "s1"],
        ["stored", null],
      ],
    );
    assert.deepEqual(player.ws.sent, [], "the Player hears nothing of the secret");
    assert.equal(player.pages.get("p1")!.docs.has("s1"), false);
    await t.rooms.stop();
  });
});

/**
 * A subscription's count of a document across its room's loads (LHS-OPUS-1, LHS-OPUS-8, HIST-FABLE-1): a clean unload
 * leaves every subscription in place, and the next load takes the same history under a count of its own, so the count
 * a subscription holds names the room it was counted in.
 */
describe("a subscription's count across its room's loads", () => {
  /**
   * A page whose every load takes the body as stored, under the history stored, with a store that writes the body or
   * its build. Each account of `readers` reads the page, and each of `stateless` reads it with no state stored. With
   * `lose`, the first store loses its COMMIT's answer, after the commit stood or before.
   */
  function reloading(opts: { readers?: Set<string>; stateless?: Set<string>; lose?: "stood" | "not" } = {}) {
    const first = buildDocument({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Harbor" }] }] }, 2 ** 28 + 7);
    const disk = { state: Y.encodeStateAsUpdate(first), history: "h1", rev: 1, build: heldStructs(first) };
    let lose = opts.lose;
    first.destroy();
    const executors = new Executors();
    const sockets: Array<ReturnType<typeof socket>> = [];
    let pages: LivePages | null = null;
    const rooms = new Rooms({
      load: async (campaign, account, page): Promise<Loaded> => {
        const ydoc = new Y.Doc();
        Y.applyUpdate(ydoc, disk.state);
        return { room: { campaign, page, loader: account, client: 2 ** 28, owner: null, body: { ydoc, history: disk.history, storedSv: Y.encodeStateVector(ydoc) }, secrets: new Map(), handles: new Map(), deleted: new Set() }, changed: new Set(), rev: disk.rev };
      },
      executors,
      log: { warn: () => undefined, error: () => undefined },
      store: async (ask) => {
        const built = ask.compacted?.docs.get("body");
        const ydoc = built?.ydoc ?? ask.room.body.ydoc;
        const lost = lose;
        lose = undefined;
        if (lost === "not") throw new CommitOutcomeUnknown(new Error("the connection closed"));
        disk.state = Y.encodeStateAsUpdate(ydoc);
        if (built) disk.history = built.history;
        disk.build = heldStructs(ydoc);
        disk.rev++;
        if (lost === "stood") throw new CommitOutcomeUnknown(new Error("the connection closed"));
        return { stored: disk.rev, svs: new Map([["body", Y.encodeStateVector(ydoc)]]) };
      },
      told: {
        stored: (room, rev, docs, marks) => pages!.stored(room, rev, docs, marks),
        unstored: (room, doc, why) => pages!.unstored(room, doc, why),
        lost: (room, docs) => pages!.lost(room, docs),
        changed: (room, docs) => pages!.changed(room, docs),
        compacted: (room, was) => pages!.compacted(room, was),
        loaded: (room) => pages!.loaded(room),
      },
      quietMs: 1,
      firstMs: 1,
    });
    pages = new LivePages({
      door: NO_DOOR,
      read: async (_campaign, viewer, ids, factsFor) => {
        const histories = { body: disk.history, secrets: new Map() };
        const access: LiveAccess = opts.readers?.has(viewer.account) || opts.stateless?.has(viewer.account) ? { edit: false, why: "role", rev: null, secrets: [], histories } : { edit: true, why: null, rev: disk.rev, secrets: [], histories };
        const found = new Map(ids.map((id) => [id, access] as const));
        const none = opts.stateless?.has(viewer.account) === true;
        const body = { state: none ? null : Buffer.from(disk.state), history: disk.history, structs: none ? null : disk.build, json: null, build: disk.build };
        return { access: found, facts: new Map(factsFor(found).map((id) => [id, { links: {}, images: [] }] as const)), docs: new Map(ids.map((id) => [id, { rev: disk.rev, ownerId: null, body, secrets: new Map() }] as const)) };
      },
      followed: () => false,
      executors,
      rooms,
      socketsOf: () => sockets,
      dms: async () => [],
      buffers: new SendBuffers(),
      log: { warn: () => undefined, error: () => undefined },
      close: () => undefined,
      now: () => 0,
    });
    const until = async (done: () => boolean) => {
      const end = Date.now() + 1_000;
      while (!done()) {
        if (Date.now() > end) throw new Error("not in a second");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const open = async (account: string) => {
      const s = socket(account, `t-${account}`);
      sockets.push(s);
      pages!.open(s, "p1", null, 1, 10);
      await until(() => s.ws.sent.some((m) => m.t === "opened"));
      return s;
    };
    const entry = (s: ReturnType<typeof socket>) => s.pages.get("p1")!.sent.get("body");
    /** Brings each of `to` from the count right before a change to the room's count after it, as the edit's wiring raises it with each relay. */
    const relayed = (to: ReadonlyArray<ReturnType<typeof socket>>, count: NonNullable<ReturnType<typeof countFor>>, before: number) => {
      for (const s of to) {
        const at = entry(s);
        if (at?.of === count && at.changes === before) at.changes = count.changes;
      }
    };
    let n = 0;
    /** A letter typed into the room's body, an accepted edit relayed to `to` alone. */
    const edit = (to: ReadonlyArray<ReturnType<typeof socket>>) => {
      const room = rooms.get(CAMPAIGN, "p1")!;
      const count = countFor(room.body)!;
      const before = count.changes;
      ((room.body.ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x");
      relayed(to, count, before);
      assert.ok(rooms.accepted(room, { account: "a1", tab: "t-a1", n: ++n, at: "2026-12-31 10:00:00+00", docs: new Map([["body", { urgent: false }]]) }));
    };
    /** The room stores what it holds and unloads with nothing unstored, which tells no subscription anything. */
    const unload = async () => {
      const room = rooms.get(CAMPAIGN, "p1")!;
      await until(() => rooms.unstoredOf(room).size === 0);
      rooms.unload(CAMPAIGN, "p1", "idle");
      assert.equal(rooms.get(CAMPAIGN, "p1"), null);
    };
    /** Changes relayed to `to` take the body past its bound, and the edit's compaction stores its build. */
    const compact = async (to: ReadonlyArray<ReturnType<typeof socket>>) => {
      const room = rooms.get(CAMPAIGN, "p1")!;
      const count = countFor(room.body)!;
      const before = count.changes;
      grow(room.body.ydoc, 2 * count.build + 128);
      relayed(to, count, before);
      return rooms.compact(room, { account: "a1", tab: "t-a1", n: ++n, at: "2026-12-31 10:00:00+00", docs: new Map([["body", { urgent: false }]]) });
    };
    const rebases = (s: ReturnType<typeof socket>) => s.ws.sent.filter((m) => m.t === "reset").map((m) => m.rebase);
    return { rooms, pages, sockets, disk, until, open, entry, edit, unload, compact, rebases };
  }

  test("a load under the same history moves each subscription that was current to its new count and leaves one that was behind, so after one reload a tab sent every change rebases and one sent none does not", async () => {
    const t = reloading();
    const a = await t.open("a1");
    for (let i = 0; i < 3; i++) t.edit([a]);
    // B opens after the changes, so it takes them all, and the room goes clean.
    const b = await t.open("b1");
    await t.unload();
    assert.ok(a.pages.has("p1") && b.pages.has("p1"), "a clean unload leaves every subscription");
    const c = await t.open("c1");
    const count = countFor(t.rooms.get(CAMPAIGN, "p1")!.body)!;
    for (const s of [a, b, c]) assert.deepEqual(t.entry(s), { of: count, changes: 0 }, "each was current, so each takes the new count at its start");
    // Room 2's changes go to A and C alone: B is sent none of them.
    for (let i = 0; i < 3; i++) t.edit([a, c]);
    await t.compact([a, c]);
    assert.deepEqual(t.rebases(a), [true], "a tab sent every change across the reload rebases");
    assert.deepEqual(t.rebases(b), [false], "a tab sent none of room 2's changes takes the state whole");
    assert.deepEqual(t.rebases(c), [true]);
    await t.rooms.stop();
  });

  test("a subscription a room left behind stays behind through every later load, never counted as current again (LHS-OPUS-8)", async () => {
    const t = reloading();
    const a = await t.open("a1");
    const b = await t.open("b1");
    for (let i = 0; i < 3; i++) t.edit([a]);
    const room1 = countFor(t.rooms.get(CAMPAIGN, "p1")!.body)!;
    await t.unload();
    const c = await t.open("c1");
    assert.deepEqual(t.entry(b), { of: room1, changes: 0 }, "B missed three changes, and its entry stays as it was");
    await t.unload();
    const d = await t.open("d1");
    assert.deepEqual(t.entry(b), { of: room1, changes: 0 }, "and stays so at the next load, since a dropped room's count never moves again");
    // Room 3 took no change, the number B's entry holds, so only the count's identity tells them apart: the count's build
    // set low puts the body past its bound with no change.
    const room3 = t.rooms.get(CAMPAIGN, "p1")!;
    countFor(room3.body)!.build = -HISTORY_SLACK_STRUCTS;
    await t.rooms.compact(room3, { account: "a1", tab: "t-a1", n: 99, at: "2026-12-31 10:00:00+00", docs: new Map([["body", { urgent: false }]]) });
    assert.notEqual(room3.body.history, "h1", "built again");
    assert.deepEqual(t.rebases(b), [false]);
    for (const s of [a, c, d]) assert.deepEqual(t.rebases(s), [true], "tabs up to date rebase after one reload and after two");
    await t.rooms.stop();
  });

  test("a reader that took the stored state with no room loaded is current at the room's load, and once turned to edit mode rebases at a compaction", async () => {
    const readers = new Set(["r1"]);
    const t = reloading({ readers });
    const r = await t.open("r1");
    assert.equal(t.rooms.get(CAMPAIGN, "p1"), null, "no room yet");
    assert.deepEqual(t.entry(r), { of: null, changes: 0 }, "taken from what is stored");
    const w = await t.open("w1");
    const count = countFor(t.rooms.get(CAMPAIGN, "p1")!.body)!;
    assert.deepEqual(t.entry(r), { of: count, changes: 0 });
    for (let i = 0; i < 2; i++) t.edit([w, r]);
    readers.delete("r1");
    await t.pages.recheck(CAMPAIGN, t.sockets, "p1");
    assert.equal(r.pages.get("p1")!.mode, "edit");
    await t.compact([w, r]);
    assert.deepEqual(t.rebases(r), [true]);
    assert.deepEqual(t.rebases(w), [true]);
    await t.rooms.stop();
  });

  for (const stood of [true, false]) {
    test(`a compaction whose COMMIT ${stood ? "stood" : "did not stand"} and lost its answer ends each holder of the body busy, and the page loads again from what is stored (LHS-OPUS-2, HIST-FABLE-2)`, async () => {
      const t = reloading({ readers: new Set(["r1"]), lose: stood ? "stood" : "not" });
      const w = await t.open("w1");
      const r = await t.open("r1");
      const room = t.rooms.get(CAMPAIGN, "p1")!;
      assert.equal(await t.compact([w, r]), false, "the room went");
      for (const s of [w, r]) assert.deepEqual(s.ws.sent.at(-1), { t: "closed", page: "p1", o: 1, why: "busy", retry: BUSY_RETRY_S });
      await t.until(() => t.rooms.get(CAMPAIGN, "p1") !== null);
      const again = t.rooms.get(CAMPAIGN, "p1")!;
      assert.notEqual(again, room);
      assert.equal(t.disk.history === "h1", !stood, stood ? "the commit stood with the build's history" : "nothing was written");
      assert.equal(again.body.history, t.disk.history, "the room holds what is stored");
      await t.rooms.stop();
    });
  }

  test("a subscription handed a document with no state holds no count, and a load gives it none", async () => {
    const t = reloading({ stateless: new Set(["r1"]) });
    const r = await t.open("r1");
    assert.equal(t.entry(r), undefined);
    const w = await t.open("w1");
    assert.equal(t.entry(r), undefined, "no entry stays none");
    await t.compact([w]);
    assert.deepEqual(t.rebases(r), [false]);
    assert.deepEqual(t.rebases(w), [true]);
    await t.rooms.stop();
  });
});

describe("a load's resets", () => {
  /** The reads of the body's store while a writer's open loads a room `readers` other subscriptions hold the page of. */
  async function storeReads(readers: number): Promise<number> {
    const ydoc = buildDocument({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Harbor lights" }] }] }, 42);
    const store = ydoc.store;
    let reads = 0;
    Object.defineProperty(ydoc, "store", {
      get: () => {
        reads++;
        return store;
      },
    });
    // What is stored once the load committed: the body under the history it built.
    const histories: LiveAccess["histories"] = { body: "h1", secrets: new Map() };
    const rooms = new Rooms({
      load: async (campaign, account, page): Promise<Loaded> => ({ room: { campaign, page, loader: account, client: 2 ** 28, owner: null, body: { ydoc, history: "h1", storedSv: Y.encodeStateVector(ydoc) }, secrets: new Map(), handles: new Map(), deleted: new Set() }, changed: new Set(["body"]), rev: 1 }),
      executors: new Executors(),
      log: { warn: () => undefined, error: () => undefined },
    });
    const others = Array.from({ length: readers }, (_, i) => socket(`r${i}`));
    for (const s of others) held(s, "p1");
    const writer = socket("w");
    const pages = new LivePages({
      door: NO_DOOR,
      read: async (_campaign, _viewer, ids, factsFor) => {
        const found = new Map(ids.map((id) => [id, { edit: true, why: null, rev: 1, secrets: [], histories } satisfies LiveAccess] as const));
        return { access: found, facts: new Map(factsFor(found).map((id) => [id, { links: {}, images: [] }] as const)), docs: new Map() };
      },
      followed: () => false,
      executors: new Executors(),
      rooms,
      socketsOf: () => [...others, writer],
      dms: async () => [],
      buffers: new SendBuffers(),
      log: { warn: () => undefined, error: () => undefined },
      close: () => undefined,
      now: () => 0,
    });
    const before = reads;
    pages.open(writer, "p1", null, 1, 10);
    await new Promise((resolve) => setImmediate(resolve));
    for (const s of others) assert.ok(s.ws.sent.some((m) => (m as { t?: string }).t === "reset"), "each other subscription took the reset");
    rooms.stop();
    return reads - before;
  }

  test("encode each document once, whatever the number of subscriptions they go to (ROOMS-OPUS-15)", async () => {
    assert.equal(await storeReads(5), await storeReads(1));
  });
});

describe("a recheck of anchors", () => {
  test("sends a secret's new anchor only to a viewer that reads it at that moment and holds the body's state, alone and without facts where nothing else changed, and nothing for an anchor that stayed (DOCSTORE-SOL-04, STORED-DOCS-OPUS-11)", async () => {
    const histories: LiveAccess["histories"] = { body: "h1", secrets: new Map() };
    let access: LiveAccess = { edit: false, why: "role", rev: null, secrets: [{ id: "s1", anchor: "AAE=" }, { id: "s2", anchor: "AAI=" }], histories };
    // The body's stored state, an empty update, or none.
    let stored: StoredDocuments | null = { rev: 1, ownerId: null, body: { state: Buffer.from([0, 0]), history: "h1", structs: 0, json: null, build: null }, secrets: new Map() };
    const facts: LiveFacts = { links: {}, images: [] };
    const pages = new LivePages({
      door: NO_DOOR,
      read: async (_campaign, _viewer, ids, factsFor) => {
        const found = new Map(ids.map((id) => [id, access] as const));
        return { access: found, facts: new Map(factsFor(found).map((id) => [id, facts] as const)), docs: new Map(stored === null ? [] : ids.map((id) => [id, stored!] as const)) };
      },
      followed: () => false,
      executors: new Executors(),
      rooms: noRooms(),
      socketsOf: () => [],
      dms: async () => [],
      buffers: new SendBuffers(),
      log: { warn: () => undefined, error: () => undefined },
      close: () => undefined,
      now: () => 0,
    });
    const s = socket();
    pages.open(s, "p1", null, 1, 10);
    await new Promise((resolve) => setImmediate(resolve));
    const opened = s.ws.sent.at(-1) as unknown as { t: string; secrets: Array<{ id: string; anchor?: string }> };
    assert.deepEqual([opened.t, opened.secrets.map((x) => [x.id, x.anchor])], ["opened", [["s1", "AAE="], ["s2", "AAI="]]]);
    await pages.recheck(CAMPAIGN, [s], null);
    assert.equal(s.ws.sent.length, 1, "anchors that stayed send nothing");

    // Another socket opens while the body has no state: its secrets come with no anchor.
    stored = null;
    access = { ...access, histories: { body: null, secrets: new Map() } };
    const bare = socket();
    pages.open(bare, "p1", null, 1, 10);
    await new Promise((resolve) => setImmediate(resolve));
    const unanchored = bare.ws.sent.at(-1) as unknown as { secrets: Array<Record<string, unknown>> };
    assert.deepEqual(unanchored.secrets.map((x) => [x.id, "anchor" in x]), [["s1", false], ["s2", false]]);
    stored = { rev: 1, ownerId: null, body: { state: Buffer.from([0, 0]), history: "h1", structs: 0, json: null, build: null }, secrets: new Map() };
    access = { ...access, histories };

    // A save moved the first secret within the same order: its new anchor goes alone, and not to the socket whose body
    // has no state, which a recheck of a new history closes anyway.
    access = { ...access, secrets: [{ id: "s1", anchor: "AAM=" }, { id: "s2", anchor: "AAI=" }] };
    await pages.recheck(CAMPAIGN, [s], null);
    assert.deepEqual(s.ws.sent.at(-1), { t: "update", page: "p1", secrets: { order: ["s1", "s2"], anchors: { s1: "AAM=" } } });
    access = { ...access, histories: { body: null, secrets: new Map() } };
    const bareSent = bare.ws.sent.length;
    await pages.recheck(CAMPAIGN, [bare], null);
    assert.equal(bare.ws.sent.length, bareSent, "no anchor without the body's state");
    access = { ...access, histories };
    const sent = s.ws.sent.length;
    await pages.recheck(CAMPAIGN, [s], null);
    assert.equal(s.ws.sent.length, sent, "and once only");

    // In one recheck the viewer loses the second secret, whose anchor moved too, and the first moves again: the lost
    // one's anchor goes nowhere.
    access = { ...access, secrets: [{ id: "s1", anchor: "AAQ=" }] };
    await pages.recheck(CAMPAIGN, [s], null);
    assert.deepEqual(s.ws.sent.at(-1), { t: "update", page: "p1", secrets: { remove: ["s2"], order: ["s1"], anchors: { s1: "AAQ=" } }, facts });
    // A secret gained comes with its anchor in `add`, and a recheck after it sends nothing more.
    access = { ...access, secrets: [{ id: "s1", anchor: "AAQ=" }, { id: "s3", anchor: "AAU=" }] };
    await pages.recheck(CAMPAIGN, [s], null);
    const gained = s.ws.sent.at(-1) as unknown as { secrets: { add?: Array<{ id: string; anchor: string }>; anchors?: unknown } };
    assert.deepEqual([gained.secrets.add?.map((x) => [x.id, x.anchor]), gained.secrets.anchors], [[["s3", "AAU="]], undefined]);
    const after = s.ws.sent.length;
    await pages.recheck(CAMPAIGN, [s], null);
    assert.equal(s.ws.sent.length, after);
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
 * recheck, secrets of a page shown and hidden with its recheck, rechecks
 * of every page, drops of a page whose write's outcome stayed unknown,
 * which the follow covers until a later step finds every outcome final,
 * reads let go one at a time, an open's read sometimes with no free
 * connection, a stall that fills the account's bounds, and the socket's
 * close. The tab keeps what each page is to it from its own words and the
 * answers it read, and holds the table to these rules:
 *
 * - The socket never holds or opens more than 4 pages, and an open
 *   answers `too_many_pages` only while the tab has 4 other pages waiting
 *   or open.
 * - An `opened` answers the tab's latest open of the page, and after a
 *   `close` nothing about the page goes out before its next `open`.
 * - Every other `closed` carries the number of the open the tab waits on,
 *   or of the `opened` it last read as live, and neither twice. An
 *   `update` or a `mode` is about a page the tab read as opened. No
 *   `opened` goes out for a page a followed write covers.
 * - Once nothing waits, every open the tab still waits on was answered,
 *   the pages the tab reads as open are the ones the socket holds, each
 *   from the open it answered and with the secrets the tab read, and the
 *   socket holds no page its viewer may not read.
 * - Once the socket closed, nothing of it is queued or counted, and
 *   nothing more goes out.
 */
describe("random orders", () => {
  const PAGES = ["p1", "p2", "p3", "p4", "p5", "p6"];
  const SECRETS = ["s1", "s2"];
  type Step =
    | { kind: "open"; page: number; preview: boolean }
    | { kind: "close"; page: number }
    | { kind: "hide" | "show" | "drop"; page: number }
    | { kind: "secret"; page: number; secret: number }
    | { kind: "recheck" | "final" }
    | { kind: "letRead"; busy: boolean }
    | { kind: "stall" | "unstall" };
  const stepShape: fc.Arbitrary<Step> = fc.oneof(
    { weight: 6, arbitrary: fc.record({ kind: fc.constant("open" as const), page: fc.nat(PAGES.length - 1), preview: fc.boolean() }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("close" as const), page: fc.nat(PAGES.length - 1) }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("hide" as const, "show" as const, "drop" as const), page: fc.nat(PAGES.length - 1) }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("secret" as const), page: fc.nat(PAGES.length - 1), secret: fc.nat(SECRETS.length - 1) }) },
    { weight: 1, arbitrary: fc.constantFrom({ kind: "recheck" as const }, { kind: "final" as const }) },
    // One read in four finds no free connection, which only an open's read meets here.
    { weight: 6, arbitrary: fc.record({ kind: fc.constant("letRead" as const), busy: fc.nat(3).map((n) => n === 0) }) },
    { weight: 1, arbitrary: fc.constantFrom({ kind: "stall" as const }, { kind: "unstall" as const }) },
  );

  /**
   * What a page is to the tab: its latest open, 0 after a close, whether
   * it waits on that open's answer, the number of the `opened` it reads as
   * live, and that page's secrets as the tab read them.
   */
  type TabPage = { o: number; waiting: boolean; live: number | null; secrets: string[] };

  /** Runs `steps`, with the socket closing before step `closeAt` when it is a number. */
  async function run(steps: Step[], previewsAllowed: boolean, closeAt: number | null): Promise<void> {
    const hidden = new Set<string>();
    /** Each page's secrets the viewer reads, in order. */
    const shown = new Map<string, Set<string>>();
    const reads: Array<{ open: boolean; go: (busy: boolean) => void }> = [];
    let inSystem = false;
    const read: AccessRead = async (_campaign, viewer, pages, factsFor) => {
      const busy = await new Promise<boolean>((resolve) => reads.push({ open: !inSystem, go: resolve }));
      if (busy) throw new PoolBusy("in_use", false, new Error("timeout exceeded when trying to connect"));
      if (viewer.preview !== null && !previewsAllowed) return null;
      const access = new Map<string, LiveAccess>(
        pages
          .filter((page) => !hidden.has(page))
          .map((page) => [page, { edit: false, why: "role", rev: null, secrets: SECRETS.filter((id) => shown.get(page)?.has(id)).map((id) => ({ id, anchor: `a-${id}` })), histories: NO_HISTORIES }]),
      );
      return { access, facts: new Map<string, LiveFacts>(factsFor(access).map((page) => [page, { links: {}, images: [] }])), docs: new Map() };
    };
    const executors = new Executors({ limits: { tasks: 3, bytes: 1_000 } });
    const s = socket();
    /** The pages a write whose outcome stayed unknown covers, each change marked in the socket's stream where it falls. */
    const followed = new Set<string>();
    const follow = (page: string, on: boolean) => {
      if (on) followed.add(page);
      else followed.delete(page);
      s.ws.sent.push({ t: "#followed", page, on });
    };
    const pages = new LivePages({
      door: NO_DOOR,
      read,
      followed: (_campaign, page) => followed.has(page),
      executors,
      rooms: noRooms(),
      socketsOf: () => [],
      dms: async () => [],
      buffers: new SendBuffers(),
      log: { warn: () => undefined, error: () => undefined },
      close: (sock) => {
        sock.closing = true;
      },
      now: () => 0,
    });
    const tab = new Map<string, TabPage>(PAGES.map((page) => [page, { o: 0, waiting: false, live: null, secrets: [] }]));
    let opens = 0;
    let seen = 0;
    let ended = false;
    const stalls: Array<() => void> = [];
    let systemRunning = 0;
    // The executor runs one task at a time, so a read that starts while a system task runs is that task's.
    const onSystem = (fn: () => Promise<unknown> | void) => {
      systemRunning++;
      void executors
        .run(CAMPAIGN, SYSTEM, 0, async () => {
          inSystem = true;
          try {
            await fn();
          } finally {
            inSystem = false;
          }
        })
        .finally(() => systemRunning--);
    };
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    /** Lets the next read go, with no free connection when `busy`, for an open's read alone. */
    const letRead = (busy: boolean) => {
      const next = reads.shift();
      next?.go(busy && next.open);
    };

    /** Reads the messages sent since the last look, as the tab would, and holds each to the rules. */
    /** The pages a followed write covers, as the stream's marks have them when each message went out. */
    const covered = new Set<string>();
    const look = (at: string) => {
      for (const msg of s.ws.sent.slice(seen)) {
        const where = `${JSON.stringify(msg)} at ${at}`;
        if (msg.t === "#followed") {
          if (msg.on) covered.add(String(msg.page));
          else covered.delete(String(msg.page));
          continue;
        }
        assert.ok(!ended, `nothing goes out once the socket closed: ${where}`);
        const page = String(msg.page);
        const p = tab.get(page)!;
        if (msg.t === "opened") {
          assert.ok(!covered.has(page), `no opened for a page a followed write covers: ${where}`);
          assert.ok(p.waiting && msg.o === p.o, `an opened answers the latest open: ${where}`);
          Object.assign(p, { waiting: false, live: p.o, secrets: (msg.secrets as Array<{ id: string }>).map((x) => x.id) });
        } else if (msg.t === "closed") {
          if (msg.why === "too_many_pages") {
            const others = PAGES.filter((q) => q !== page && (tab.get(q)!.waiting || tab.get(q)!.live !== null)).length;
            assert.ok(others >= PAGES_A_SOCKET, `too_many_pages only with 4 other pages waiting or open (${others}): ${where}`);
          }
          // Answering the open the tab waits on ends any page it held there, which a closed with the number it read as live ends alone.
          if (p.waiting && msg.o === p.o) Object.assign(p, { waiting: false, live: null, secrets: [] });
          else if (p.live !== null && msg.o === p.live) Object.assign(p, { live: null, secrets: [] });
          else assert.fail(`a closed carries the open the tab waits on or the one it reads as live, once: ${where}`);
        } else {
          assert.ok(p.live !== null, `an ${String(msg.t)} is about a page the tab reads as opened: ${where}`);
          if (msg.t === "update") p.secrets = (msg.secrets as { order: string[] }).order;
        }
      }
      seen = s.ws.sent.length;
      assert.ok(s.pages.size <= PAGES_A_SOCKET, `at most 4 pages held: ${at}`);
      assert.ok(new Set([...s.pages.keys(), ...s.opening.keys()]).size <= PAGES_A_SOCKET, `at most 4 pages held or opening: ${at}`);
    };

    for (const [n, step] of steps.entries()) {
      const at = `step ${n} ${JSON.stringify(step)}`;
      if (n === closeAt) {
        // The socket closes while tasks wait and reads hang: nothing of it may stay queued or counted, nor go out after.
        s.closing = true;
        pages.detach(s);
        assert.deepEqual(executors.of(CAMPAIGN).waiting(s.account), { tasks: 0, bytes: 0 }, `nothing of the socket counted once it closed: ${at}`);
        assert.equal(s.opening.size + s.waiting.size + s.pages.size, 0, `nothing of the socket queued once it closed: ${at}`);
        ended = true;
        break;
      }
      switch (step.kind) {
        case "open": {
          const page = PAGES[step.page]!;
          const o = ++opens;
          Object.assign(tab.get(page)!, { o, waiting: true });
          pages.open(s, page, step.preview ? "party" : null, o, 10);
          break;
        }
        case "close": {
          const page = PAGES[step.page]!;
          tab.set(page, { o: 0, waiting: false, live: null, secrets: [] });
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
        case "secret": {
          const page = PAGES[step.page]!;
          const id = SECRETS[step.secret]!;
          onSystem(() => {
            const ids = shown.get(page) ?? new Set<string>();
            if (!ids.delete(id)) ids.add(id);
            shown.set(page, ids);
            return pages.recheck(CAMPAIGN, [s], page);
          });
          break;
        }
        case "drop": {
          const page = PAGES[step.page]!;
          // As the hold's settle does: the follow starts before the drop, in the same turn.
          onSystem(() => {
            follow(page, true);
            pages.drop(CAMPAIGN, [s], page);
          });
          break;
        }
        case "final":
          // Every followed outcome reads final, and the follow's recheck reads what the writes left.
          onSystem(() => {
            for (const page of [...followed]) follow(page, false);
            return pages.recheck(CAMPAIGN, [s], null);
          });
          break;
        case "recheck":
          onSystem(() => pages.recheck(CAMPAIGN, [s], null));
          break;
        case "letRead":
          letRead(step.busy);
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
      letRead(false);
      await flush();
      look("the end");
    }
    assert.equal(s.opening.size + s.waiting.size + systemRunning, 0, "nothing still queued or opening");
    if (ended) return;
    for (const page of PAGES) {
      const p = tab.get(page)!;
      assert.equal(p.waiting, false, `every open the tab waits on was answered: ${page}`);
      const sub = s.pages.get(page);
      assert.equal(sub?.o, p.live ?? undefined, `the tab reads ${page} as the socket holds it`);
      if (sub) {
        assert.ok(!hidden.has(page) && (sub.preview === null || previewsAllowed), `the socket holds only pages its viewer reads: ${page}`);
        assert.deepEqual(p.secrets, sub.secrets, `the tab reads ${page}'s secrets as the socket holds them`);
      }
    }
    pages.detach(s);
    assert.deepEqual(executors.of(CAMPAIGN).waiting(s.account), { tasks: 0, bytes: 0 }, "nothing of the socket counted");
  }

  test("keep the 4, every answer and the tab's last word equal to what the socket holds", { timeout: 60_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(
        // Full length: fast-check's default size keeps a list near 10 steps, too few to reach 4 pages with an open queued behind another.
        fc.array(stepShape, { minLength: 1, maxLength: 60, size: "max" }),
        fc.boolean(),
        // One run in four closes the socket partway.
        fc.oneof({ weight: 3, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.nat(59) }),
        (steps, previews, closeAt) => run(steps, previews, closeAt),
      ),
      { seed: 20261225, numRuns: 2_000 },
    );
  });
});
