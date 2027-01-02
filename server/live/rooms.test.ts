import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { initProseMirrorDoc, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { StoredDocument } from "../pages/project.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument, indexIn } from "../pages/secrets.ts";
import { CommitOutcomeUnknown } from "../auth/tx.ts";
import { PoolBusy } from "../db.ts";
import { grow } from "../fixtures/liveStates.ts";
import { checkPart, convertPart } from "./bounds.ts";
import { countHistory, jsonBytesOf, pastBound, SHRINK_SLACK_STRUCTS, type Weighed } from "./compact.ts";
import { ApplyPastClock } from "./conflicts.ts";
import { Executors, SYSTEM } from "./executor.ts";
import { anchorStored, countFor, roomState, Rooms, storedState, type Loaded, type Room, type RoomSecret, type RoomTold, type StoreAsk, type StoreFirst, type StoreOutcome } from "./rooms.ts";
import { heldStructs, makeScratch } from "./scratch.ts";

/**
 * The rooms' timers and registry (docs/design/m5-coediting.md, sections
 * 5.3 and 5.8): a room loads once, unloads on the system's own turn after
 * its last subscription in edit mode closes and after its load, at once
 * when asked, and at shutdown, and an unload clears its room's timers, so
 * the next room of its page keeps its own.
 */

const CAMPAIGN = "c1";
const PAGE = "p1";
const BODY: BodyJson = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Harbor lights" }] }] };

function room(page = PAGE, secrets: readonly string[] = [], json: Readonly<Record<string, BodyJson>> = {}): Room {
  const ydoc = buildDocument(BODY, 42);
  const docs = secrets.map((id, place): [string, RoomSecret] => {
    const secret = buildDocument(json[id] ?? BODY, 43);
    return [id, { ydoc: secret, history: `h-${id}`, storedSv: Y.encodeStateVector(secret), anchor: anchorsIn(ydoc, [{ id, at: 1 }]).get(id)!, place }];
  });
  return { campaign: CAMPAIGN, page, loader: "a1", client: 2 ** 28, owner: null, body: { ydoc, history: "h1", storedSv: Y.encodeStateVector(ydoc) }, secrets: new Map(docs), handles: new Map(), deleted: new Set() };
}

function rooms(opts: { leftMs?: number; idleMs?: number } = {}) {
  let loads = 0;
  const made = new Rooms({
    load: async (_campaign, _account, page): Promise<Loaded> => {
      loads++;
      return { room: room(page), changed: new Set(["body"]), rev: 1 };
    },
    executors: new Executors(),
    log: { warn: () => undefined, error: () => undefined },
    ...opts,
  });
  return { rooms: made, loads: () => loads };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The documents of a room its counts find past their bounds, the body first, as a store finds them. */
function pastOf(r: Rooms, rm: Room): string[] {
  return ["body", ...rm.secrets.keys()].filter((doc) => {
    const count = r.counted(rm, doc);
    return count !== null && pastBound(doc === "body" ? rm.body.ydoc : rm.secrets.get(doc)!.ydoc, count);
  });
}

async function until(what: string, ok: () => boolean, ms = 1_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`no ${what} in ${ms} ms`);
    await wait(5);
  }
}

describe("rooms", () => {
  test("load a page once, and an open of a loaded room changes nothing", async () => {
    const t = rooms();
    const first = await t.rooms.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in first && first.changed.has("body"));
    const second = await t.rooms.open(CAMPAIGN, "a2", PAGE);
    assert.ok("room" in second);
    assert.equal(second.room, first.room);
    assert.equal(second.changed.size, 0);
    assert.equal(t.loads(), 1);
    t.rooms.stop();
  });

  test("unload after the last subscription in edit mode closes, unless one opens before the timer", async () => {
    const t = rooms({ leftMs: 30 });
    await t.rooms.open(CAMPAIGN, "a1", PAGE);
    t.rooms.editors(CAMPAIGN, PAGE, 0);
    await wait(10);
    t.rooms.editors(CAMPAIGN, PAGE, 1);
    await wait(50);
    assert.equal(t.rooms.size, 1, "an editor came back before the timer");
    t.rooms.editors(CAMPAIGN, PAGE, 0);
    await wait(60);
    assert.equal(t.rooms.size, 0);
    t.rooms.stop();
  });

  test("a left timer that comes due while an editor's open waits for the executor unloads nothing once that open holds the room (ROOMS-OPUS-8)", async () => {
    const executors = new Executors();
    const r = new Rooms({ load: async (_c, _a, page): Promise<Loaded> => ({ room: room(page), changed: new Set(), rev: 1 }), executors, log: { warn: () => undefined, error: () => undefined }, leftMs: 10 });
    await r.open(CAMPAIGN, "a1", PAGE);
    // The editor's open holds the executor, so the timer's unload queues behind it.
    let release = () => {};
    await new Promise<void>((resolve) => {
      executors.queue(CAMPAIGN, SYSTEM, 0, (done) => {
        release = done;
        resolve();
      });
    });
    r.editors(CAMPAIGN, PAGE, 0);
    await wait(40);
    await r.open(CAMPAIGN, "a1", PAGE);
    r.editors(CAMPAIGN, PAGE, 1);
    release();
    await wait(20);
    assert.equal(r.size, 1, "the editor holds it");
    r.stop();
  });

  test("unload a set time after the load, with an editor still open", async () => {
    const t = rooms({ idleMs: 30 });
    await t.rooms.open(CAMPAIGN, "a1", PAGE);
    t.rooms.editors(CAMPAIGN, PAGE, 1);
    await wait(60);
    assert.equal(t.rooms.size, 0);
    t.rooms.stop();
  });

  test("an unload clears its room's timers, and the page's next room keeps its own", async () => {
    const t = rooms({ leftMs: 30, idleMs: 30 });
    await t.rooms.open(CAMPAIGN, "a1", PAGE);
    t.rooms.editors(CAMPAIGN, PAGE, 0);
    t.rooms.unload(CAMPAIGN, PAGE, "rewritten");
    await t.rooms.open(CAMPAIGN, "a1", PAGE);
    t.rooms.editors(CAMPAIGN, PAGE, 1);
    await wait(15);
    assert.equal(t.rooms.size, 1);
    t.rooms.stop();
  });

  test("a load under way at shutdown leaves no room, its documents destroyed, and refuses busy (ROOMS-ASTRA-04, ROOMS-OPUS-9)", async () => {
    const made = room();
    let finish = () => {};
    const r = new Rooms({
      load: async (): Promise<Loaded> => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return { room: made, changed: new Set(["body"]), rev: 1 };
      },
      executors: new Executors(),
      log: { warn: () => undefined, error: () => undefined },
      idleMs: 10_000,
    });
    const opening = r.open(CAMPAIGN, "a1", PAGE);
    r.stop();
    finish();
    assert.deepEqual(await opening, { refused: "busy" });
    assert.equal(r.size, 0);
    assert.ok(made.body.ydoc.isDestroyed);
  });

  test("at shutdown every room goes and no load starts after", async () => {
    const t = rooms();
    await t.rooms.open(CAMPAIGN, "a1", PAGE);
    await t.rooms.open(CAMPAIGN, "a1", "p2");
    await t.rooms.stop();
    assert.equal(t.rooms.size, 0);
    assert.deepEqual(await t.rooms.open(CAMPAIGN, "a1", PAGE), { refused: "busy" });
    assert.equal(t.loads(), 2);
  });
});

describe("a document as a subscription takes it", () => {
  test("from a room: the whole state, or what a tab of the same history lacks, and the stored state vector for a writer alone", () => {
    const r = room();
    const whole = roomState(r.body, undefined, false);
    assert.equal(whole.storedSv, undefined);
    assert.equal(roomState(r.body, undefined, true).storedSv, whole.sv);
    const lacking = roomState(r.body, { history: "h1", sv: whole.sv }, false);
    assert.equal(lacking.diff, true);
    assert.ok(Buffer.from(lacking.state!, "base64").length < Buffer.from(whole.state!, "base64").length);
    assert.equal(roomState(r.body, { history: "h2", sv: whole.sv }, false).diff, undefined);
    r.body.ydoc.destroy();
  });

  test("from what is stored: no state for a document with no state, no history or an unreadable count, and its history all the same", () => {
    const ydoc = buildDocument(BODY, 42);
    const state = Buffer.from(Y.encodeStateAsUpdate(ydoc));
    ydoc.destroy();
    const stored: StoredDocument = { state, history: "h1", structs: 3, json: null, build: null };
    assert.ok(storedState(stored, undefined).state !== null);
    for (const unusable of [{ ...stored, state: null }, { ...stored, history: null }, { ...stored, structs: -1 }, { ...stored, structs: null }]) {
      const got = storedState(unusable, undefined);
      // The history names the JSON with no state as well, so a recheck that reads another tells the tab (ROOMS-ASTRA-01).
      assert.deepEqual([got.history, got.state], [unusable.history, null]);
    }
    const sv = storedState(stored, undefined).sv;
    assert.equal(storedState(stored, { history: "h1", sv }).diff, true);
  });
});

/**
 * The room's stores (section 5.8): each document on its own timer, 1
 * second after its own last accepted edit, at most 5 seconds after its own
 * first unstored one, at once for new links or images, each store writing
 * only the documents whose timer came, as the newest author first, a
 * refusal kept and tried again on the room's retry alone, and an unload
 * storing first. The tests shrink the seconds to milliseconds.
 */
describe("a room's stores", () => {
  type Told = Array<[string, ...unknown[]]>;

  function storing(opts: { outcome?: (ask: StoreAsk) => StoreOutcome; secrets?: string[]; json?: Record<string, BodyJson>; leftMs?: number; idleMs?: number; retryMs?: number; quietMs?: number; firstMs?: number; closed?: number; changed?: () => Promise<void>; tabs?: () => ReadonlySet<string> } = {}) {
    const asks: StoreAsk[] = [];
    const told: Told = [];
    const lines: Array<[string, Record<string, unknown>]> = [];
    const errors: Array<[string, Record<string, unknown>]> = [];
    let rev = 1;
    const outcome =
      opts.outcome ??
      ((ask: StoreAsk): StoreOutcome => ({
        stored: ++rev,
        svs: new Map([...ask.docs].map((doc) => [doc, Y.encodeStateVector(doc === "body" ? ask.room.body.ydoc : ask.room.secrets.get(doc)!.ydoc)])),
      }));
    const tells: RoomTold = {
      stored: (_room, at, docs, marks) => told.push(["stored", at, [...docs.keys()], Object.fromEntries(marks)]),
      unstored: (_room, doc, why) => told.push(["unstored", doc, why]),
      lost: (_room, docs) => {
        told.push(["lost", [...docs]]);
        return opts.closed ?? 0;
      },
      changed: async (_room, docs) => {
        told.push(["changed", [...docs]]);
        await opts.changed?.();
      },
      compacted: (_room, was) => told.push(["compacted", [...was.keys()]]),
      loaded: () => undefined,
      ...(opts.tabs ? { tabs: opts.tabs } : {}),
    };
    const executors = new Executors();
    const r = new Rooms({
      load: async (_c, _a, page): Promise<Loaded> => ({ room: room(page, opts.secrets ?? [], opts.json), changed: new Set(), rev: 1 }),
      executors,
      log: { warn: (fields, msg) => lines.push([msg, fields]), error: (fields, msg) => errors.push([msg, fields]) },
      store: async (ask) => {
        asks.push(ask);
        return outcome(ask);
      },
      told: tells,
      quietMs: opts.quietMs ?? 30,
      firstMs: opts.firstMs ?? 100,
      retryMs: opts.retryMs ?? 40,
      leftMs: opts.leftMs ?? 10_000,
      idleMs: opts.idleMs ?? 10_000,
    });
    return { r, asks, told, lines, errors, executors };
  }

  async function opened(r: Rooms, page = PAGE): Promise<Room> {
    const loaded = await r.open(CAMPAIGN, "a1", page);
    assert.ok("room" in loaded);
    return loaded.room;
  }

  const edit = (account: string, n: number, docs: Record<string, boolean>, tab = `t-${account}`) => ({ account, tab, n, at: `2026-12-25 10:00:0${n}+00`, docs: new Map(Object.entries(docs).map(([doc, urgent]) => [doc, { urgent }])) });

  test("store a document 1 second after its own last accepted edit, with the time of its last change and the revision it guards", async () => {
    const t = storing();
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    await wait(15);
    t.r.accepted(rm, edit("a1", 2, { body: false }));
    await wait(20);
    assert.equal(t.asks.length, 0, "the second edit moved the timer");
    await wait(40);
    assert.equal(t.asks.length, 1);
    assert.deepEqual([...t.asks[0]!.docs], ["body"]);
    assert.equal(t.asks[0]!.times.get("body"), "2026-12-25 10:00:02+00");
    assert.equal(t.asks[0]!.rev, 1);
    assert.deepEqual(t.told, [["stored", 2, ["body"], { "a1 t-a1": 2 }]]);
    assert.equal(t.r.unstoredOf(rm).size, 0);
    t.r.accepted(rm, edit("a1", 3, { body: false }));
    await wait(60);
    assert.equal(t.asks[1]!.rev, 2, "the next store guards the revision the last one wrote");
    await t.r.stop();
  });

  test("a tab's mark goes once nothing is unstored and no socket of it holds the page, and stays while an edit of the room waits for a store (FABLE-14)", async () => {
    const holding = new Set(["a1 t-a1", "a2 t-a2"]);
    const t = storing({ tabs: () => holding, secrets: ["s1"] });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    t.r.accepted(rm, edit("a2", 1, { body: false }));
    await wait(60);
    holding.delete("a2 t-a2");
    t.r.accepted(rm, edit("a1", 2, { body: false }));
    await wait(60);
    assert.deepEqual(t.told.map((x) => x[3]), [{ "a1 t-a1": 1, "a2 t-a2": 1 }, { "a1 t-a1": 2 }], "the departed tab's mark gone at the store that left nothing unstored");
    // A tab on no socket whose edit stored while the body still waits keeps its mark until nothing waits.
    const before = t.told.length;
    t.r.accepted(rm, edit("a3", 1, { s1: false }));
    await wait(25);
    t.r.accepted(rm, edit("a1", 3, { body: false }));
    while (t.told.length < before + 2) await wait(2);
    assert.deepEqual(
      t.told.slice(before).map((x) => x.slice(2)),
      [
        [["s1"], { "a1 t-a1": 3, "a3 t-a3": 1 }],
        [["body"], { "a1 t-a1": 3 }],
      ],
    );
    await t.r.stop();
  });

  test("an edit that changes nothing where nothing is unstored leaves no mark, and one while a document waits for a store does (SOCKET-ASTRA-05)", async () => {
    const t = storing({ tabs: () => new Set(["a1 t-a1", "a2 t-a2", "a3 t-a3"]) });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    await until("the first store", () => t.told.length === 1);
    t.r.accepted(rm, edit("a2", 4, {}));
    t.r.accepted(rm, edit("a1", 2, { body: false }));
    t.r.accepted(rm, edit("a3", 7, {}));
    await until("the second store", () => t.told.length === 2);
    assert.deepEqual(
      t.told.map((x) => x[3]),
      [{ "a1 t-a1": 1 }, { "a1 t-a1": 2, "a3 t-a3": 7 }],
    );
    await t.r.stop();
  });

  test("store at most 5 seconds after a document's first unstored edit, however often it changes", async () => {
    const t = storing();
    const rm = await opened(t.r);
    for (let n = 1; n <= 8; n++) {
      t.r.accepted(rm, edit("a1", n, { body: false }));
      await wait(18);
    }
    assert.ok(t.asks.length >= 1, "stored while the edits kept coming");
    await t.r.stop();
  });

  test("store at once an edit that adds links or images", async () => {
    const t = storing();
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: true }));
    await wait(10);
    assert.equal(t.asks.length, 1);
    await t.r.stop();
  });

  test("store each document on its own timer, so a secret's store writes no body change the body's timer has not reached", async () => {
    const t = storing({ secrets: ["s1"] });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    t.r.accepted(rm, edit("a1", 2, { s1: true }));
    await wait(10);
    assert.deepEqual(t.asks.map((a) => [...a.docs]), [["s1"]]);
    assert.deepEqual([...t.r.unstoredOf(rm)], ["body"]);
    await wait(50);
    assert.deepEqual(t.asks.map((a) => [...a.docs]), [["s1"], ["body"]]);
    await t.r.stop();
  });

  test("run as the newest author first, then the others by their last edit", async () => {
    const t = storing();
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    t.r.accepted(rm, edit("a2", 1, { body: false }));
    t.r.accepted(rm, edit("a3", 1, { body: false }));
    t.r.accepted(rm, edit("a1", 2, { body: false }));
    await wait(60);
    assert.deepEqual(t.asks[0]!.authors, ["a1", "a3", "a2"]);
    await t.r.stop();
  });

  test("keep a refused document's edits, tell each new reason once, and try again on the room's retry alone, never at every edit", async () => {
    let refusals = 2;
    const t = storing({ retryMs: 60, outcome: (ask) => (refusals-- > 0 ? { refused: "storage_full" } : { stored: 5, svs: new Map([...ask.docs].map((d) => [d, new Uint8Array([0])])) }) });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    assert.deepEqual(t.r.refused(CAMPAIGN, PAGE), new Map(), "an edit no store refused yet");
    await wait(45);
    assert.equal(t.asks.length, 1);
    assert.deepEqual(t.told, [["unstored", "body", "storage_full"]]);
    assert.deepEqual(t.r.refused(CAMPAIGN, PAGE), new Map([["body", "storage_full"]]), "what an open in edit mode is told");
    for (let n = 2; n <= 4; n++) t.r.accepted(rm, edit("a1", n, { body: true }));
    await wait(20);
    assert.equal(t.asks.length, 1, "no try at each edit, links or not");
    await wait(45);
    assert.equal(t.asks.length, 2, "the retry, 60 ms after the refusal");
    assert.deepEqual(t.told, [["unstored", "body", "storage_full"]], "the same reason is told once");
    await wait(60);
    assert.equal(t.asks.length, 2, "the next retry waits twice as long");
    await wait(70);
    assert.equal(t.asks.length, 3);
    assert.deepEqual(t.told.at(-1), ["stored", 5, ["body"], { "a1 t-a1": 4 }]);
    assert.equal(t.r.unstoredOf(rm).size, 0);
    assert.deepEqual(t.r.refused(CAMPAIGN, PAGE), new Map(), "nothing once a store wrote it");
    await t.r.stop();
  });

  test("try again every document whose store failed before the room's retry came, a throw or a refusal, in either order (LIVE-ASTRA-13)", async () => {
    const failures: Record<string, Array<"throw" | "refuse">> = { "two throws": ["throw", "throw"], "a refusal, then a throw": ["refuse", "throw"], "a throw, then a refusal": ["throw", "refuse"] };
    for (const [name, fails] of Object.entries(failures)) {
      const left = [...fails];
      const t = storing({
        secrets: ["s1"],
        retryMs: 100,
        outcome: (ask) => {
          const fail = left.shift();
          if (fail === "throw") throw new Error("the store's connection went");
          if (fail === "refuse") return { refused: "storage_full" };
          return { stored: 5, svs: new Map([...ask.docs].map((d) => [d, new Uint8Array([0])])) };
        },
      });
      const rm = await opened(t.r);
      t.r.accepted(rm, edit("a1", 1, { body: true }));
      await wait(15);
      t.r.accepted(rm, edit("a1", 2, { s1: true }));
      await wait(15);
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["body"], ["s1"]], `${name}: both failed before the first retry`);
      await wait(300);
      assert.deepEqual(new Set(t.asks.slice(2).flatMap((a) => [...a.docs])), new Set(["body", "s1"]), `${name}: the retry took both`);
      assert.equal(t.r.unstoredOf(rm).size, 0, name);
      await t.r.stop();
    }
  });

  test("wait for the room's retry after a store that threw, never storing at every edit, links or not (STORE-FABLE-2)", async () => {
    const t = storing({
      retryMs: 200,
      outcome: () => {
        throw new Error("the database is away");
      },
    });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: true }));
    await wait(15);
    assert.equal(t.asks.length, 1);
    for (let n = 2; n <= 11; n++) {
      t.r.accepted(rm, edit("a1", n, { body: n % 2 === 0 }));
      await wait(10);
    }
    assert.equal(t.asks.length, 1, "no store at an edit after the throw");
    await wait(150);
    assert.equal(t.asks.length, 2, "the room's retry");
    await t.r.stop();
  });

  /** A refusal for room of every store that names `refuse`, and a store of the rest, each ask's time beside it. */
  function timed(refuse: (ask: StoreAsk) => boolean, retryMs: number) {
    const t0 = Date.now();
    const at: Array<[number, string[]]> = [];
    const t = storing({
      secrets: ["s1"],
      retryMs,
      outcome: (ask) => {
        at.push([Date.now() - t0, [...ask.docs]]);
        return refuse(ask) ? { refused: "page_space" } : { stored: 2, svs: new Map([...ask.docs].map((d) => [d, Y.encodeStateVector(d === "body" ? ask.room.body.ydoc : ask.room.secrets.get(d)!.ydoc)])) };
      },
    });
    return { ...t, at, since: () => Date.now() - t0 };
  }

  test("keep a retry already set when edits stored first are refused one after another, so it still comes (STORE-FABLE-3, STORE-OPUS-7)", async () => {
    const t = timed(() => true, 60);
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { s1: true }));
    await wait(10);
    const first = (n: number): StoreFirst => ({ edit: edit("a1", n, { body: false }), scratches: new Map([["body", rm.body.ydoc]]), places: new Map([...rm.secrets].map(([id, x]) => [id, { anchor: x.anchor, place: x.place }])), histories: new Map(), took: new Set(), handles: new Map(), action: false });
    // A new block each 20 ms for 300 ms, each stored first and refused for room.
    for (let n = 2; n <= 16; n++) {
      const ran = await t.executors.run(CAMPAIGN, "a1", 0, () => t.r.storeFirst(rm, first(n), () => undefined));
      assert.deepEqual(ran, { value: { unstored: "page_space" } });
      await wait(20);
    }
    const retries = t.at.filter(([, docs]) => docs.includes("s1") && docs.includes("body"));
    assert.ok(retries.length >= 2, `the retry came at 60 ms and again 120 ms after, not pushed back by the edits: ${JSON.stringify(t.at)}`);
    await t.r.stop();
  });

  test("double the retry's wait only when its own store leaves a document unstored, never at another store's refusal (STORE-OPUS-7)", async () => {
    const t = timed(() => true, 100);
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: true }));
    await wait(40);
    t.r.accepted(rm, edit("a1", 2, { s1: true }));
    await until("the retry", () => t.at.length >= 3);
    assert.ok(t.at[2]![0] < 150, `the retry 100 ms after the first refusal, not pushed back by the second: ${JSON.stringify(t.at)}`);
    assert.deepEqual(new Set(t.at[2]![1]), new Set(["body", "s1"]));
    await until("the next retry", () => t.at.length >= 4);
    assert.ok(t.at[3]![0] - t.at[2]![0] >= 190, `the next waits twice as long once the retry's own store was refused: ${JSON.stringify(t.at)}`);
    await t.r.stop();
  });

  test("try what waits for the retry at the earlier of the retry's own time and the first wait after a store that stands (STORE-OPUS-7)", async () => {
    const t = timed((ask) => ask.docs.has("s1"), 200);
    const tries = () => t.at.filter(([, docs]) => docs.includes("s1")).map(([ms]) => ms);
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { s1: true }));
    await wait(120);
    t.r.accepted(rm, edit("a1", 2, { body: true }));
    await until("the retry", () => tries().length >= 2);
    assert.ok(tries()[1]! < 270, `the retry keeps its own time, before the first wait from the body's store: ${JSON.stringify(t.at)}`);
    // Refused by its own store, the retry waits 200 ms again, the body's store having started the wait over, then 400 ms.
    await until("the third try", () => tries().length >= 3);
    await wait(30);
    const before = t.since();
    t.r.accepted(rm, edit("a1", 3, { body: true }));
    await until("the fourth try", () => tries().length >= 4);
    assert.ok(tries()[3]! - before < 300, `the body's store brings the retry within 200 ms, not 400: ${JSON.stringify(t.at)}`);
    await t.r.stop();
  });

  test("leave the registry at a store that found another revision, telling its subscriptions to load it again", async () => {
    const t = storing({ outcome: () => ({ changed: true }) });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: true }));
    await wait(10);
    assert.equal(t.r.size, 0);
    assert.deepEqual(t.told, [["changed", ["body"]]]);
    assert.ok(rm.body.ydoc.isDestroyed);
    await t.r.stop();
  });

  test("unload at a store an archive or a trash ended, telling which documents held what no store took", async () => {
    const t = storing({ secrets: ["s1"], outcome: () => ({ ended: "page_in_trash" }) });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false, s1: false }));
    t.r.accepted(rm, edit("a1", 2, { s1: true }));
    await wait(10);
    assert.equal(t.r.size, 0);
    assert.deepEqual(t.told, [["lost", ["body", "s1"]]]);
    await t.r.stop();
  });

  test("store before an unload at the left timer, and tell what a refused store could not take as lost", async () => {
    const t = storing({ leftMs: 10, outcome: () => ({ refused: "page_space" }) });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    t.r.editors(CAMPAIGN, PAGE, 0);
    await wait(25);
    assert.equal(t.r.size, 0);
    assert.equal(t.asks.length, 1, "the unload stored first");
    assert.deepEqual(t.told, [["unstored", "body", "page_space"], ["lost", ["body"]]]);
    await t.r.stop();
  });

  test("store before the idle unload, which each accepted edit starts again", async () => {
    const t = storing({ idleMs: 60 });
    const rm = await opened(t.r);
    await wait(40);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    await wait(40);
    assert.equal(t.r.size, 1, "the edit started the idle timer again");
    await wait(60);
    assert.equal(t.r.size, 0);
    assert.deepEqual(t.told, [["stored", 2, ["body"], { "a1 t-a1": 1 }]]);
  });

  test("tell what an unload asked from outside takes with it as lost", async () => {
    const t = storing();
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    t.r.unload(CAMPAIGN, PAGE, "rewritten");
    assert.deepEqual(t.told, [["lost", ["body"]]]);
    await wait(50);
    assert.equal(t.asks.length, 0, "its timer went with it");
    await t.r.stop();
  });

  test("log each refused try of each document with its reason and its count, the body by name and a secret as one, until a store writes it", async () => {
    // Each document's first try is its own, and the retry takes both: two refusals each, then a store. The two first
    // refusals set the retry to 60 ms, and the third to 120.
    let refusals = 3;
    const t = storing({ secrets: ["s1"], retryMs: 30, outcome: (ask) => (refusals-- > 0 ? { refused: "page_space" } : { stored: 5, svs: new Map([...ask.docs].map((d) => [d, new Uint8Array([0])])) }) });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: true, s1: true }));
    await wait(260);
    const unstored = t.lines.filter(([msg]) => msg === "live store unstored").map(([, fields]) => fields);
    assert.deepEqual(unstored, [
      { campaignId: CAMPAIGN, pageId: PAGE, doc: "body", why: "page_space", tries: 1 },
      { campaignId: CAMPAIGN, pageId: PAGE, doc: "secret", why: "page_space", tries: 1 },
      { campaignId: CAMPAIGN, pageId: PAGE, doc: "body", why: "page_space", tries: 2 },
      { campaignId: CAMPAIGN, pageId: PAGE, doc: "secret", why: "page_space", tries: 2 },
    ]);
    assert.ok(!JSON.stringify(unstored).includes("s1"), "no secret's ID");
    assert.deepEqual(t.told, [["unstored", "body", "page_space"], ["unstored", "s1", "page_space"], ["stored", 5, ["body", "s1"], { "a1 t-a1": 1 }]], "each reason told once");
    assert.equal(t.r.unstoredOf(rm).size, 0);
    await t.r.stop();
  });

  test("log an unload that loses changes with why and the subscriptions it closed, for each way a room goes, and none for a room that held nothing", async () => {
    const unloaded = async (t: ReturnType<typeof storing>) => t.lines.filter(([msg]) => msg === "live store unloaded").map(([, fields]) => fields);
    const ways: Array<[string, Parameters<typeof storing>[0], (t: ReturnType<typeof storing>, rm: Room) => Promise<unknown>, string]> = [
      ["left", { leftMs: 10, outcome: () => ({ refused: "storage_full" }) }, async (t) => {
        t.r.editors(CAMPAIGN, PAGE, 0);
        await wait(30);
      }, "left"],
      ["idle", { idleMs: 20, outcome: () => ({ refused: "page_space" }) }, async () => wait(40), "idle"],
      ["a trash", { outcome: () => ({ ended: "page_in_trash" }) }, async () => wait(50), "trashed"],
      ["an archive", { outcome: () => ({ ended: "campaign_archived" }) }, async () => wait(50), "archived"],
      ["no writer, the last try refused", { outcome: () => ({ ended: "no_writer", why: "storage_full" }) }, async () => wait(50), "storage_full"],
      ["no writer", { outcome: () => ({ ended: "no_writer" }) }, async () => wait(50), "no_writer"],
      ["a write outside", {}, async (t) => t.r.unload(CAMPAIGN, PAGE, "rewritten"), "rewritten"],
      ["the shutdown", { outcome: () => ({ refused: "storage_full" }) }, async (t) => t.r.stop(), "shutdown"],
    ];
    for (const [name, opts, go, why] of ways) {
      const t = storing({ ...opts, closed: 3 });
      const rm = await opened(t.r);
      t.r.accepted(rm, edit("a1", 1, { body: false }));
      await go(t, rm);
      assert.equal(t.r.size, 0, name);
      assert.deepEqual(await unloaded(t), [{ campaignId: CAMPAIGN, pageId: PAGE, why, closed: 3 }], name);
      await t.r.stop();
    }
    const clean = storing({ leftMs: 10 });
    await opened(clean.r);
    clean.r.editors(CAMPAIGN, PAGE, 0);
    await wait(30);
    assert.equal(clean.r.size, 0);
    assert.deepEqual(await unloaded(clean), [], "a room that held nothing goes without a line");
  });

  test("pass a store that found another revision the documents it held unstored, and finish its page's load before the executor's next task", async () => {
    const order: string[] = [];
    let t: ReturnType<typeof storing>;
    t = storing({
      secrets: ["s1"],
      outcome: () => ({ changed: true }),
      changed: async () => {
        // A task queued while the page loads again waits for the load, as an edit or an open behind it does.
        void t.executors.run(CAMPAIGN, "a2", 0, async () => order.push("next task"));
        await wait(20);
        order.push("loaded again");
      },
    });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false, s1: true }));
    await wait(80);
    assert.deepEqual(t.told, [["changed", ["body", "s1"]]]);
    assert.deepEqual(order, ["loaded again", "next task"]);
    await t.r.stop();
  });

  test("at shutdown store each room holding unstored changes, then let every room go", async () => {
    const t = storing();
    const rm = await opened(t.r);
    await opened(t.r, "p2");
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    await t.r.stop();
    assert.equal(t.r.size, 0);
    assert.equal(t.asks.length, 1, "the room with nothing to store stored nothing");
    assert.deepEqual(t.told, [["stored", 2, ["body"], { "a1 t-a1": 1 }]]);
  });

  /** A task of `account` on the campaign's executor that holds it until `go()`, with `started` once it holds it. */
  function holding(executors: Executors, account: string, then: () => void = () => undefined) {
    let go = () => {};
    let began = () => {};
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const done = executors.run(CAMPAIGN, account, 0, async () => {
      began();
      await new Promise<void>((resolve) => {
        go = resolve;
      });
      then();
    });
    return { started, done, go: () => go() };
  }

  test("at shutdown a clean room waits for an edit in the middle of its task, holds it and stores it (LIVE-ASTRA-16)", async () => {
    const t = storing();
    const rm = await opened(t.r);
    let held: boolean | null = null;
    const editing = holding(t.executors, "a1", () => {
      held = t.r.accepted(rm, edit("a1", 1, { body: false }));
    });
    await editing.started;
    const stopping = t.r.stop();
    editing.go();
    await Promise.all([editing.done, stopping]);
    assert.equal(held, true, "the room still held the edit, which may be answered accepted");
    assert.equal(t.asks.length, 1, "the shutdown's store took it");
    assert.deepEqual(t.told, [["stored", 2, ["body"], { "a1 t-a1": 1 }]]);
    assert.equal(t.r.size, 0);
  });

  test("at shutdown an edit queued behind the shutdown's own turn finds its room gone, so it is never answered accepted (LIVE-ASTRA-16)", async () => {
    const t = storing();
    const rm = await opened(t.r);
    // Another account's task holds the executor, so the shutdown's turn comes before the edit's, queued after it.
    const other = holding(t.executors, "a2");
    await other.started;
    const stopping = t.r.stop();
    let held: boolean | null = null;
    const editing = t.executors.run(CAMPAIGN, "a1", 0, async () => {
      held = t.r.accepted(rm, edit("a1", 1, { body: false }));
    });
    other.go();
    await Promise.all([other.done, stopping, editing]);
    assert.equal(held, false, "the room went in the shutdown's turn, before the edit's task started");
    assert.equal(t.asks.length, 0);
    assert.deepEqual(t.told, []);
    assert.equal(t.r.size, 0);
  });

  test("at shutdown store an edit queued before it and applied after, with no timer of its own (EDIT-OPUS-26)", async () => {
    const t = storing({ secrets: ["s1"] });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    const applied = t.executors.run(CAMPAIGN, "a1", 0, async () => t.r.accepted(rm, edit("a1", 2, { s1: false })));
    await t.r.stop();
    await applied;
    assert.equal(t.asks.length, 1, "one store, the shutdown's");
    assert.deepEqual([...t.asks[0]!.docs].sort(), ["body", "s1"]);
    assert.deepEqual(t.told, [["stored", 2, ["body", "s1"], { "a1 t-a1": 2 }]]);
    await wait(150);
    assert.equal(t.asks.length, 1, "no timer stored again after the shutdown");
  });

  test("try again a timed store the campaign's cap refused, as after a throw, telling no one", async () => {
    let refusals = 1;
    const t = storing({ outcome: (ask) => (refusals-- > 0 ? { refused: "secret_limit", max: 50_000 } : { stored: 2, svs: new Map([...ask.docs].map((d) => [d, new Uint8Array([0])])) }) });
    const rm = await opened(t.r);
    t.r.accepted(rm, edit("a1", 1, { body: true }));
    await wait(15);
    assert.equal(t.asks.length, 1);
    assert.deepEqual(t.told, [], "no unstored names the cap");
    await wait(50);
    assert.equal(t.asks.length, 2, "the room's retry");
    assert.deepEqual(t.told, [["stored", 2, ["body"], { "a1 t-a1": 1 }]]);
    await t.r.stop();
  });

  test("a save's hold asks only a room with something to store whether to store, and the room stores nothing when told not to, as for a save already applied (STORE-OPUS-8, STORE-FABLE-7)", async () => {
    const t = storing();
    const rm = await opened(t.r);
    let asked = 0;
    const ask = (answer: boolean) => async () => {
      asked++;
      return answer;
    };
    await t.r.storeNow(CAMPAIGN, PAGE, ask(true));
    assert.equal(asked, 0, "a room with nothing unstored asks nothing");
    t.r.accepted(rm, edit("a1", 1, { body: false }));
    await t.r.storeNow(CAMPAIGN, PAGE, ask(true));
    assert.deepEqual([asked, t.asks.length], [1, 0], "told not to, it stores nothing");
    assert.deepEqual([...t.r.unstoredOf(rm).keys()], ["body"], "and the edit waits for its timer");
    await t.r.storeNow(CAMPAIGN, PAGE, ask(false));
    assert.deepEqual([asked, t.asks.map((a) => [...a.docs])], [2, [["body"]]]);
    await t.r.stop();
  });

  describe("a store of several documents that fails for what it holds (STORE-OPUS-5)", () => {
    const stores = (ask: StoreAsk): StoreOutcome => ({ stored: 2, svs: new Map([...ask.docs].map((d) => [d, Y.encodeStateVector(d === "body" ? ask.room.body.ydoc : ask.room.secrets.get(d)!.ydoc)])) });
    const unsure = (): never => {
      throw new Error("a room's document holds an image ID that is not a UUID");
    };

    test("is tried again one group at a time in the same task, the body first, so at a shutdown only what cannot store is lost, with a line for it", async () => {
      const t = storing({ secrets: ["s1"], outcome: (ask) => (ask.docs.has("s1") ? unsure() : stores(ask)) });
      const rm = await opened(t.r);
      t.r.accepted(rm, edit("a1", 1, { body: false, s1: false }));
      await t.r.stop();
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["body", "s1"], ["body"], ["s1"]]);
      assert.deepEqual(t.told, [["stored", 2, ["body"], { "a1 t-a1": 1 }], ["lost", ["s1"]]]);
      assert.deepEqual(t.errors.map(([msg, f]) => [msg, f.doc, f.count]), [["room store failed", undefined, undefined], ["live store failed alone", "secret", 1]]);
    });

    test("met at the campaign's cap on a retry stores the body apart from the secret the cap refuses", async () => {
      let room = false;
      const t = storing({ secrets: ["s1"], outcome: (ask) => (!room ? { refused: "page_space" } : ask.docs.has("s1") ? { refused: "secret_limit", max: 50_000 } : stores(ask)) });
      const rm = await opened(t.r);
      t.r.accepted(rm, edit("a1", 1, { body: true, s1: true }));
      await wait(15);
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["body"], ["s1"]], "each on its own timer, refused for room");
      room = true;
      await until("the tries apart", () => t.asks.length >= 5);
      assert.deepEqual(t.asks.slice(2).map((a) => [...a.docs]), [["body", "s1"], ["body"], ["s1"]], "the retry's one store, then each apart");
      assert.deepEqual(t.told.at(-1), ["stored", 2, ["body"], { "a1 t-a1": 1 }]);
      assert.deepEqual(t.errors.at(-1)?.[0], "live store failed alone");
      assert.deepEqual([...t.r.unstoredOf(rm)], ["s1"]);
      await t.r.stop();
    });

    test("never splits a refusal for room, or a throw of the connection, the pool, a clock, a lost COMMIT or the server's want of disk, memory or connections", async () => {
      // Postgres's class 53: no disk, no memory, too many connections, a configuration limit.
      const resources = ["53000", "53100", "53200", "53300", "53400"].map((code) => () => {
        throw Object.assign(new Error("insufficient resources"), { code });
      });
      const fails: Array<() => StoreOutcome> = [
        ...resources,
        () => ({ refused: "storage_full" }),
        () => {
          throw Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
        },
        () => {
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        },
        () => {
          throw new Error("Connection terminated unexpectedly");
        },
        () => {
          throw new PoolBusy("in_use", false, new Error("timeout exceeded when trying to connect"));
        },
        () => {
          throw new CommitOutcomeUnknown(new Error("Connection terminated"));
        },
        () => {
          throw new ApplyPastClock();
        },
      ];
      for (const fail of fails) {
        const t = storing({ secrets: ["s1"], outcome: fail });
        const rm = await opened(t.r);
        t.r.accepted(rm, edit("a1", 1, { body: false, s1: false }));
        await t.r.stop();
        assert.deepEqual(t.asks.map((a) => [...a.docs]), [["body", "s1"]], String(fail));
      }
    });

    test("splits a deadlock, which is over once one side ended, so the tries apart store at an unload", async () => {
      let first = true;
      const t = storing({
        secrets: ["s1"],
        outcome: (ask) => {
          if (!first) return stores(ask);
          first = false;
          throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
        },
      });
      const rm = await opened(t.r);
      t.r.accepted(rm, edit("a1", 1, { body: false, s1: false }));
      await t.r.stop();
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["body", "s1"], ["body"], ["s1"]]);
      assert.deepEqual(t.told.filter(([kind]) => kind === "lost"), [], "nothing lost");
    });

    test("leaves out a secret placed beside a block no store holds while the body's try failed, and tells a refusal for room after the last try", async () => {
      const t = storing({ secrets: ["s1", "s2"], outcome: (ask) => (ask.docs.size > 1 ? unsure() : ask.docs.has("body") ? { refused: "page_space" } : stores(ask)) });
      const rm = await opened(t.r);
      const block = new Y.XmlElement("paragraph");
      block.insert(0, [new Y.XmlText("New")]);
      rm.body.ydoc.getXmlFragment(BODY_FRAGMENT).insert(1, [block]);
      rm.secrets.get("s2")!.anchor = anchorsIn(rm.body.ydoc, [{ id: "s2", at: 2 }]).get("s2")!;
      t.r.accepted(rm, edit("a1", 1, { body: false, s1: false, s2: false }));
      // A save's hold stores the room's whole unstored state in one store, as the retry does.
      await t.r.storeNow(CAMPAIGN, PAGE);
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["body", "s1", "s2"], ["body"], ["s1"]]);
      assert.deepEqual(t.told, [["stored", 2, ["s1"], { "a1 t-a1": 1 }], ["unstored", "body", "page_space"]], "unstored after the stored of the same store");
      assert.deepEqual(new Set(t.r.unstoredOf(rm).keys()), new Set(["body", "s2"]));
      await t.r.stop();
    });
  });

  describe("a secret's move, known as a move until a store writes its place (STORE-FABLE-15, STORE-OPUS-17)", () => {
    /** A store that stands, or is refused where `refuse` says, naming each secret's place as the real one does, kept places too. */
    const placing = (refuse: (ask: StoreAsk) => boolean = () => false) => {
      let rev = 1;
      return (ask: StoreAsk): StoreOutcome => {
        if (refuse(ask)) return { refused: "page_space" };
        const svs = new Map([...ask.docs].map((d) => [d, Y.encodeStateVector(ask.first?.scratches.get(d) ?? (d === "body" ? ask.room.body.ydoc : ask.room.secrets.get(d)!.ydoc))]));
        return { stored: ++rev, svs, places: new Map([...ask.room.secrets].map(([id, x]) => [id, { anchor: x.anchor, at: 1, place: x.place }])) };
      };
    };
    const moving = (n: number, docs: Record<string, "moved" | "typed" | "urgent">) => ({ ...edit("a1", n, {}), docs: new Map(Object.entries(docs).map(([doc, how]) => [doc, { urgent: how === "urgent", moved: how === "moved" }])) });

    test("a secret's typing keeps its move's time, a store of another secret keeps the move though it names its place, a refused store keeps it, and the body's store clears it", async () => {
      let refuse = false;
      const t = storing({ secrets: ["s1", "s2"], quietMs: 10_000, firstMs: 10_000, retryMs: 30, outcome: placing(() => refuse) });
      const rm = await opened(t.r);
      t.r.accepted(rm, moving(1, { s1: "moved" }));
      t.r.accepted(rm, moving(2, { s2: "moved" }));
      t.r.accepted(rm, moving(3, { s2: "urgent" }));
      await until("the second secret's store", () => t.asks.length === 1);
      assert.deepEqual([...t.asks[0]!.docs], ["s2"]);
      assert.deepEqual(t.asks[0]!.moves, new Map([["s1", edit("a1", 1, {}).at], ["s2", edit("a1", 2, {}).at]]), "typing after a move moves no move's time");
      assert.equal(t.asks[0]!.times.get("s2"), edit("a1", 3, {}).at);
      t.r.accepted(rm, moving(4, { body: "urgent" }));
      await until("the body's store", () => t.asks.length === 2);
      assert.deepEqual(t.asks[1]!.moves, new Map([["s1", edit("a1", 1, {}).at]]), "the second secret's store kept the first's place and its move");
      t.r.accepted(rm, moving(5, { s1: "urgent" }));
      await until("the first secret's store", () => t.asks.length === 3);
      assert.deepEqual(t.asks[2]!.moves, new Map(), "the body's store wrote the first secret's place");
      refuse = true;
      t.r.accepted(rm, moving(6, { s2: "moved" }));
      t.r.accepted(rm, moving(7, { s2: "urgent" }));
      await until("the refused store", () => t.asks.length === 4);
      refuse = false;
      await until("the retry's store", () => t.asks.length === 5);
      assert.deepEqual(t.asks[4]!.moves, new Map([["s2", edit("a1", 6, {}).at]]), "a refused store writes no move");
      assert.equal(t.r.unstoredOf(rm).size, 0);
      await t.r.stop();
    });

    test("an edit stored first hands its own moves to its store, a secret it types in and moves among them, and once it writes the body, clears every move no store took", async () => {
      const t = storing({ secrets: ["s1", "s2", "s3"], quietMs: 10_000, firstMs: 10_000, outcome: placing() });
      const rm = await opened(t.r);
      t.r.accepted(rm, moving(1, { s3: "moved" }));
      const copy = (ydoc: Y.Doc) => {
        const scratch = new Y.Doc();
        Y.applyUpdate(scratch, Y.encodeStateAsUpdate(ydoc));
        return scratch;
      };
      const first: StoreFirst = {
        edit: moving(2, { body: "typed", s1: "moved", s2: "moved" }),
        scratches: new Map([
          ["body", copy(rm.body.ydoc)],
          ["s2", copy(rm.secrets.get("s2")!.ydoc)],
        ]),
        places: new Map([...rm.secrets].map(([id, x]) => [id, { anchor: x.anchor, place: x.place }])),
        histories: new Map(),
        took: new Set(),
        handles: new Map(),
        action: false,
      };
      assert.deepEqual(await t.r.storeFirst(rm, first, () => undefined), { stored: 2 });
      const at = edit("a1", 2, {}).at;
      assert.deepEqual(t.asks[0]!.moves, new Map([["s3", edit("a1", 1, {}).at], ["s1", at], ["s2", at]]));
      t.r.accepted(rm, moving(3, { s3: "urgent" }));
      await until("the third secret's store", () => t.asks.length === 2);
      assert.deepEqual(t.asks[1]!.moves, new Map(), "the edit's store wrote the body, and so each place");
      await t.r.stop();
    });
  });

  describe("a secret holding a handle another secret's stored JSON still holds (STORE-OPUS-3)", () => {
    const handle = "6f2b8a64-0d4e-4c55-9a4b-2a3f6b1c9d01";
    const other = "6f2b8a64-0d4e-4c55-9a4b-2a3f6b1c9d02";
    const withMention = (link: string): BodyJson => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "To " }, { type: "pageMention", attrs: { link, text: "Lantern" } }] }] }) as BodyJson;
    const stores = (ask: StoreAsk): StoreOutcome => ({ stored: 2, svs: new Map([...ask.docs].map((d) => [d, Y.encodeStateVector(ask.first?.scratches.get(d) ?? (d === "body" ? ask.room.body.ydoc : ask.room.secrets.get(d)!.ydoc))])) });

    /** The take of an edit that adds `s2`, as the edit door plays it, deleting each secret its places leave out. */
    const taken = (rm: Room) => () => {
      rm.secrets.set("s2", { ydoc: buildDocument(withMention(other), 44), history: "h-s2", storedSv: new Uint8Array([0]), anchor: anchorsIn(rm.body.ydoc, [{ id: "s2", at: 1 }]).get("s2")!, place: 2 });
    };

    /** Moves the mention of `link` out of `from`'s document in the room and into `to`'s, as a cut and a paste leave them. */
    function move(rm: Room, from: string, to: string, link: string): void {
      const cut = rm.secrets.get(from)!.ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement;
      cut.delete(cut.toArray().findIndex((x) => x instanceof Y.XmlElement && x.getAttribute("link") === link), 1);
      const mention = new Y.XmlElement("pageMention");
      mention.setAttribute("link", link);
      mention.setAttribute("text", "Lantern");
      (rm.secrets.get(to)!.ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).insert(1, [mention]);
    }

    test("waits for that secret's store while it holds unstored changes, and stores right after it", async () => {
      const t = storing({ secrets: ["s1", "s2"], json: { s1: withMention(handle) }, outcome: stores });
      const rm = await opened(t.r);
      move(rm, "s1", "s2", handle);
      t.r.accepted(rm, edit("a1", 1, { s1: false }));
      t.r.accepted(rm, edit("a1", 2, { s2: true }));
      await wait(10);
      assert.deepEqual(t.asks.length, 0, "the secret holding the mention waits");
      await until("both stores", () => t.asks.length >= 2);
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["s1"], ["s2"]]);
      assert.equal(t.r.unstoredOf(rm).size, 0);
      await t.r.stop();
    });

    test("stores at once when that secret's last store took the handle out of its JSON", async () => {
      const t = storing({ secrets: ["s1", "s2"], json: { s1: withMention(handle) }, outcome: stores });
      const rm = await opened(t.r);
      move(rm, "s1", "s2", handle);
      t.r.accepted(rm, edit("a1", 1, { s1: true }));
      await until("the first secret's store", () => t.asks.length >= 1);
      t.r.accepted(rm, edit("a1", 2, { s1: false }));
      t.r.accepted(rm, edit("a1", 3, { s2: true }));
      await until("the second secret's store", () => t.asks.length >= 2);
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["s1"], ["s2"]], "the handle went out of the first secret's stored JSON with its store");
      assert.deepEqual([...t.r.unstoredOf(rm).keys()], ["s1"]);
      await t.r.stop();
    });

    test("waiting on each other, two secrets store together on the room's retry", async () => {
      const t = storing({ secrets: ["s1", "s2"], json: { s1: withMention(handle), s2: withMention(other) }, retryMs: 40, outcome: stores });
      const rm = await opened(t.r);
      move(rm, "s1", "s2", handle);
      move(rm, "s2", "s1", other);
      t.r.accepted(rm, edit("a1", 1, { s2: false }));
      t.r.accepted(rm, edit("a1", 2, { s1: true }));
      await until("the retry's store", () => t.asks.length >= 1);
      assert.deepEqual(t.asks.map((a) => new Set(a.docs)), [new Set(["s1", "s2"])]);
      assert.equal(t.r.unstoredOf(rm).size, 0);
      await t.r.stop();
    });

    test("waiting on a secret that waits for a body refused for room, stores with both on the room's retry, a chain of three", async () => {
      let room = false;
      const t = storing({ secrets: ["s1", "s2"], json: { s1: withMention(handle) }, retryMs: 40, outcome: (ask) => (room ? stores(ask) : { refused: "page_space" }) });
      const rm = await opened(t.r);
      const block = new Y.XmlElement("paragraph");
      block.insert(0, [new Y.XmlText("New")]);
      rm.body.ydoc.getXmlFragment(BODY_FRAGMENT).insert(1, [block]);
      rm.secrets.get("s1")!.anchor = anchorsIn(rm.body.ydoc, [{ id: "s1", at: 2 }]).get("s1")!;
      move(rm, "s1", "s2", handle);
      t.r.accepted(rm, edit("a1", 1, { body: true }));
      await wait(10);
      t.r.accepted(rm, edit("a1", 2, { s1: true }));
      t.r.accepted(rm, edit("a1", 3, { s2: true }));
      await wait(10);
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["body"]], "each secret waits: the first for the body, the second for the first");
      room = true;
      await until("the retry's store", () => t.asks.length >= 2);
      assert.deepEqual(new Set(t.asks[1]!.docs), new Set(["body", "s1", "s2"]));
      assert.equal(t.r.unstoredOf(rm).size, 0);
      await t.r.stop();
    });

    test("stays with that secret when a store tried apart splits", async () => {
      const t = storing({
        secrets: ["s1", "s2", "s3"],
        json: { s1: withMention(handle) },
        outcome: (ask) => {
          if (ask.docs.has("body")) throw new Error("a room's document holds an image ID that is not a UUID");
          return stores(ask);
        },
      });
      const rm = await opened(t.r);
      move(rm, "s1", "s2", handle);
      t.r.accepted(rm, edit("a1", 1, { body: false, s1: false, s2: false, s3: false }));
      await t.r.stop();
      assert.deepEqual(t.asks.map((a) => [...a.docs].sort()), [["body", "s1", "s2", "s3"], ["body"], ["s1", "s2"], ["s3"]]);
    });

    test("leaves out of a store tried apart, while the body did not store, a secret waiting for the body and each of its group holding a handle its stored JSON holds, again until none is left, and tries the rest (STORE-OPUS-18)", async () => {
      for (const { waits, chain } of [
        { waits: "s1", chain: false },
        { waits: "s2", chain: false },
        { waits: "s2", chain: true },
      ]) {
        const label = `${waits} waits for the body${chain ? ", s3 holding a handle s1's stored JSON holds" : ""}`;
        // The real store throws for a secret tried without the one whose stored JSON holds its handle.
        const t = storing({
          secrets: chain ? ["s1", "s2", "s3"] : ["s1", "s2"],
          json: { s2: withMention(handle), ...(chain ? { s1: withMention(other) } : {}) },
          outcome: (ask) => {
            if (ask.docs.has("body")) throw new Error("a room's document holds an image ID that is not a UUID");
            if ((ask.docs.has("s1") && !ask.docs.has("s2")) || (chain && ask.docs.has("s3") && !ask.docs.has("s1"))) throw new Error("a handle the page's write renames");
            return stores(ask);
          },
        });
        const rm = await opened(t.r);
        const block = new Y.XmlElement("paragraph");
        block.insert(0, [new Y.XmlText("New")]);
        rm.body.ydoc.getXmlFragment(BODY_FRAGMENT).insert(1, [block]);
        rm.secrets.get(waits)!.anchor = anchorsIn(rm.body.ydoc, [{ id: waits, at: 2 }]).get(waits)!;
        // A mention cut from s2 and pasted into s1, and in the chain one cut from s1 and pasted into s3.
        move(rm, "s2", "s1", handle);
        if (chain) move(rm, "s1", "s3", other);
        t.r.accepted(rm, edit("a1", 1, { body: false, s1: false, s2: false, ...(chain ? { s3: false } : {}) }));
        await t.r.stop();
        assert.deepEqual(t.asks.map((a) => [...a.docs].sort()), waits === "s1" ? [["body", "s1", "s2"], ["body"], ["s2"]] : [[...rm.secrets.keys(), "body"].sort(), ["body"]], label);
        assert.deepEqual(
          t.errors.filter(([msg]) => msg === "live store failed alone").map(([, fields]) => fields.doc),
          ["body"],
          `${label}: no line for a secret that only waited`,
        );
      }
    });

    test("joins an edit stored first that writes a secret holding the handle, again until none joins, but for a secret the edit deletes", async () => {
      const t = storing({ secrets: ["s1", "s3"], json: { s1: withMention(handle), s3: withMention(other) }, outcome: stores });
      const rm = await opened(t.r);
      // s3's mention moved into s1 too, so s1 joining brings s3.
      move(rm, "s1", "s3", handle);
      move(rm, "s3", "s1", other);
      t.r.accepted(rm, edit("a1", 1, { s1: false, s3: false }));
      const places = new Map([...rm.secrets].map(([id, x]) => [id, { anchor: x.anchor, place: x.place }]));
      places.set("s2", { anchor: anchorsIn(rm.body.ydoc, [{ id: "s2", at: 1 }]).get("s2")!, place: 2 });
      const add = (keep: Map<string, { anchor: Uint8Array; place: number }>): StoreFirst => ({ edit: edit("a1", 2, { s2: false }), scratches: new Map([["s2", buildDocument(withMention(other), 44)]]), places: keep, histories: new Map([["s2", "h-s2"]]), took: new Set(), handles: new Map(), action: false });
      assert.deepEqual(await t.r.storeFirst(rm, add(places), taken(rm)), { stored: 2 });
      assert.deepEqual(new Set(t.asks[0]!.docs), new Set(["s2", "s1", "s3"]));
      assert.deepEqual(t.asks[0]!.times.get("s1"), edit("a1", 1, {}).at, "a secret that joins keeps its own change's time");
      assert.equal(t.r.unstoredOf(rm).size, 0, "every document the store wrote is stored");
      await t.r.stop();

      const u = storing({ secrets: ["s1", "s3"], json: { s1: withMention(handle), s3: withMention(other) }, outcome: stores });
      const again = await opened(u.r);
      move(again, "s3", "s1", other);
      u.r.accepted(again, edit("a1", 1, { s1: false, s3: false }));
      const keep = new Map([...again.secrets].filter(([id]) => id !== "s3").map(([id, x]) => [id, { anchor: x.anchor, place: x.place }]));
      keep.set("s2", { anchor: anchorsIn(again.body.ydoc, [{ id: "s2", at: 1 }]).get("s2")!, place: 1 });
      assert.deepEqual(await u.r.storeFirst(again, add(keep), taken(again)), { stored: 2 });
      assert.deepEqual([...u.asks[0]!.docs], ["s2"], "a secret the edit deletes never joins");
      await u.r.stop();
    });

    test("stores right after a Delete secret of that secret, with and without a refused store of its own before and typed in after (STORE-OPUS-15, STORE-FABLE-16)", async () => {
      for (const refusedBefore of [false, true]) {
        let refuse = refusedBefore;
        // The cut secret's own timer comes due long after the test, so only the deletion can free the other.
        const t = storing({ secrets: ["s1", "s3"], json: { s1: withMention(handle) }, quietMs: 10_000, firstMs: 10_000, retryMs: 20, outcome: (ask) => (refuse && ask.docs.has("s3") ? { refused: "page_space" } : stores(ask)) });
        const rm = await opened(t.r);
        if (refusedBefore) {
          t.r.accepted(rm, edit("a1", 1, { s3: true }));
          await until("the refused store", () => t.asks.length === 1);
          refuse = false;
        }
        move(rm, "s1", "s3", handle);
        t.r.accepted(rm, edit("a1", 2, { s1: false }));
        // A refused secret's edit sets it no timer, and the room's retry tries it.
        t.r.accepted(rm, edit("a1", 3, { s3: true }));
        await wait(80);
        const asked = t.asks.length;
        assert.equal(asked, refusedBefore ? 1 : 0, "the secret holding the mention waits");
        t.r.accepted(rm, edit("a1", 4, { s3: false }));
        const places = new Map([...rm.secrets].filter(([id]) => id !== "s1").map(([id, x]) => [id, { anchor: x.anchor, place: x.place }]));
        const deleting: StoreFirst = { edit: edit("a1", 5, {}), scratches: new Map(), places, histories: new Map(), took: new Set(), handles: new Map(), action: true };
        assert.deepEqual(await t.r.storeFirst(rm, deleting, () => rm.secrets.delete("s1")), { stored: 2 });
        await until("the waiting secret's store", () => t.asks.length >= asked + 2);
        assert.deepEqual(t.asks.slice(asked).map((a) => [...a.docs]), [[], ["s3"]], `refused before: ${refusedBefore}`);
        assert.equal(t.r.unstoredOf(rm).size, 0);
        await t.r.stop();
      }
    });

    test("met by an edit stored first while the secret that would join waits for a body refused for room gives the body's refusal with no store", async () => {
      const t = storing({ secrets: ["s1"], json: { s1: withMention(handle) }, retryMs: 10_000, outcome: () => ({ refused: "page_space" }) });
      const rm = await opened(t.r);
      const block = new Y.XmlElement("paragraph");
      block.insert(0, [new Y.XmlText("New")]);
      rm.body.ydoc.getXmlFragment(BODY_FRAGMENT).insert(1, [block]);
      rm.secrets.get("s1")!.anchor = anchorsIn(rm.body.ydoc, [{ id: "s1", at: 2 }]).get("s1")!;
      (rm.secrets.get("s1")!.ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).delete(1, 1);
      t.r.accepted(rm, edit("a1", 1, { body: true, s1: false }));
      await wait(10);
      const asked = t.asks.length;
      const places = new Map([...rm.secrets].map(([id, x]) => [id, { anchor: x.anchor, place: x.place }]));
      places.set("s2", { anchor: anchorsIn(rm.body.ydoc, [{ id: "s2", at: 1 }]).get("s2")!, place: 1 });
      const first: StoreFirst = { edit: edit("a1", 2, { s2: false }), scratches: new Map([["s2", buildDocument(withMention(handle), 44)]]), places, histories: new Map([["s2", "h-s2"]]), took: new Set(), handles: new Map(), action: true };
      assert.deepEqual(await t.r.storeFirst(rm, first, () => undefined), { refused: "page_space" });
      assert.equal(t.asks.length, asked, "no store");
      await t.r.stop();
    });
  });

  describe("a secret placed beside a block no store holds yet (M5-ANCHOR-UNSTORED)", () => {
    /** A new block after the body's first, which no store holds, and `s1` moved beside it. */
    function besideNewBlock(rm: Room): void {
      const block = new Y.XmlElement("paragraph");
      block.insert(0, [new Y.XmlText("New")]);
      rm.body.ydoc.getXmlFragment(BODY_FRAGMENT).insert(1, [block]);
      rm.secrets.get("s1")!.anchor = anchorsIn(rm.body.ydoc, [{ id: "s1", at: 2 }]).get("s1")!;
      assert.ok(!anchorStored(rm.body, rm.secrets.get("s1")!.anchor));
    }

    test("waits for the body's store, which its own store never writes, and stores right after it", async () => {
      const t = storing({ secrets: ["s1"] });
      const rm = await opened(t.r);
      besideNewBlock(rm);
      t.r.accepted(rm, edit("a1", 1, { body: false }));
      t.r.accepted(rm, edit("a1", 2, { s1: true }));
      await wait(10);
      assert.deepEqual(t.asks.length, 0, "the secret's store at once waits");
      await wait(50);
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["body"], ["s1"]]);
      assert.deepEqual(t.told.map((x) => x[2]), [["body"], ["s1"]]);
      assert.equal(t.r.unstoredOf(rm).size, 0);
      await t.r.stop();
    });

    test("is written with the body by a store that writes both, as the shutdown's", async () => {
      const t = storing({ secrets: ["s1"] });
      const rm = await opened(t.r);
      besideNewBlock(rm);
      t.r.accepted(rm, edit("a1", 1, { body: false, s1: false }));
      await t.r.stop();
      assert.deepEqual(t.asks.map((a) => [...a.docs].sort()), [["body", "s1"]]);
    });

    test("waits for an edit's own store of the body too, and stores right after it", async () => {
      let rev = 1;
      const t = storing({ secrets: ["s1"], outcome: (ask) => ({ stored: ++rev, svs: new Map([...ask.docs].map((d) => [d, Y.encodeStateVector(ask.first?.scratches.get(d) ?? (d === "body" ? ask.room.body.ydoc : ask.room.secrets.get(d)!.ydoc))])) }) });
      const rm = await opened(t.r);
      besideNewBlock(rm);
      t.r.accepted(rm, edit("a1", 1, { body: false, s1: true }));
      await wait(10);
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [], "the secret waits for the body's timer");
      const body = new Y.Doc();
      Y.applyUpdate(body, Y.encodeStateAsUpdate(rm.body.ydoc));
      const first: StoreFirst = { edit: edit("a1", 2, { body: false }), scratches: new Map([["body", body]]), places: new Map([["s1", { anchor: rm.secrets.get("s1")!.anchor, place: 0 }]]), histories: new Map(), took: new Set(), handles: new Map(), action: false };
      assert.deepEqual(await t.r.storeFirst(rm, first, () => undefined), { stored: 2 });
      await wait(10);
      assert.deepEqual(t.asks.map((a) => [...a.docs]), [["body"], ["s1"]], "the secret's store right after the edit's");
      await t.r.stop();
    });

    test("is refused with the body's refusal while the body's store is refused, and not while it only waits for its timer", async () => {
      const t = storing({ secrets: ["s1"], retryMs: 10_000, outcome: () => ({ refused: "page_space" }) });
      const rm = await opened(t.r);
      besideNewBlock(rm);
      const [unstoredAnchor, storedAnchor] = [rm.secrets.get("s1")!.anchor, anchorsIn(rm.body.ydoc, [{ id: "s2", at: 0 }]).get("s2")!];
      t.r.accepted(rm, edit("a1", 1, { body: false }));
      assert.equal(t.r.anchorRefused(rm, unstoredAnchor), null, "the body's store only waits");
      await wait(50);
      assert.deepEqual(t.told, [["unstored", "body", "page_space"]]);
      assert.equal(t.r.anchorRefused(rm, unstoredAnchor), "page_space");
      assert.equal(t.r.anchorRefused(rm, storedAnchor), null, "an anchor at the body's start resolves in what is stored");
      await t.r.stop();
    });

    test("an edit stored first that writes such a secret and leaves the body meets the body's refusal with no store: an action takes nothing, and another edit is taken unstored and stored with the body by the room's retry", async () => {
      for (const action of [true, false]) {
        let full = true;
        let rev = 1;
        const t = storing({
          secrets: ["s1"],
          outcome: (ask) => (full ? { refused: "page_space" } : { stored: ++rev, svs: new Map([...ask.docs].map((d) => [d, Y.encodeStateVector(d === "body" ? ask.room.body.ydoc : ask.room.secrets.get(d)!.ydoc)])) }),
        });
        const rm = await opened(t.r);
        besideNewBlock(rm);
        t.r.accepted(rm, edit("a1", 1, { body: true }));
        await wait(10);
        assert.deepEqual(t.r.refused(CAMPAIGN, PAGE), new Map([["body", "page_space"]]));
        const scratch = new Y.Doc();
        Y.applyUpdate(scratch, Y.encodeStateAsUpdate(rm.secrets.get("s1")!.ydoc));
        ((scratch.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "Old ");
        const first: StoreFirst = { edit: edit("a2", 1, { s1: false }), scratches: new Map([["s1", scratch]]), places: new Map([["s1", { anchor: rm.secrets.get("s1")!.anchor, place: 0 }]]), histories: new Map(), took: new Set(), handles: new Map(), action };
        const asked = t.asks.length;
        const taken: unknown[] = [];
        const outcome = await t.r.storeFirst(rm, first, (x) => taken.push(x));
        assert.equal(t.asks.length, asked, "no store, which would place the secret nowhere");
        if (action) {
          assert.deepEqual([outcome, taken], [{ refused: "page_space" }, []]);
          await t.r.stop();
          continue;
        }
        assert.deepEqual([outcome, taken], [{ unstored: "page_space" }, [{ unstored: "page_space" }]]);
        assert.deepEqual(t.r.refused(CAMPAIGN, PAGE), new Map([["body", "page_space"], ["s1", "page_space"]]));
        full = false;
        await wait(200);
        assert.deepEqual(t.asks.slice(asked).map((a) => [...a.docs].sort()), [["body", "s1"]], "the retry stores the secret with the body");
        assert.equal(t.r.unstoredOf(rm).size, 0);
        await t.r.stop();
      }
    });
  });

  describe("an edit stored first (Appendix L step 8)", () => {
    /** A scratch of a room document, as the edit's check starts it. */
    const scratchOf = (ydoc: Y.Doc): Y.Doc => {
      const scratch = new Y.Doc();
      Y.applyUpdate(scratch, Y.encodeStateAsUpdate(ydoc));
      return scratch;
    };

    /** A Make secret of the body's block into a new secret `s2`, deleting `s1`, keeping every other secret where it is. */
    function makeSecret(rm: Room, opts: { action?: boolean; n?: number } = {}): StoreFirst {
      const body = scratchOf(rm.body.ydoc);
      body.getXmlFragment(BODY_FRAGMENT).delete(0, 1);
      const places = new Map([...rm.secrets].filter(([id]) => id !== "s1").map(([id, s]) => [id, { anchor: s.anchor, place: s.place }]));
      places.set("s2", { anchor: anchorsIn(body, [{ id: "s2", at: 0 }]).get("s2")!, place: places.size });
      return {
        edit: edit("a1", opts.n ?? 4, { body: false, s2: false }),
        scratches: new Map([
          ["body", body],
          ["s2", buildDocument(BODY, 44)],
        ]),
        places,
        histories: new Map([["s2", "h-s2"]]),
        took: new Set(["body"]),
        handles: new Map([["k1", { label: "Lantern", secret: null, target: "p2", renewed: false, account: "a1" }]]),
        action: opts.action ?? true,
      };
    }

    /** The edit door's take as a test plays it: each scratch into the room, the new secrets added and the deleted ones gone. */
    function taking(rm: Room, first: StoreFirst, calls: unknown[], asks: StoreAsk[]) {
      return (taken: unknown) => {
        calls.push({ taken, asked: asks.length });
        for (const [doc, scratch] of first.scratches) {
          const target = doc === "body" ? rm.body.ydoc : rm.secrets.get(doc)?.ydoc;
          if (target !== undefined) Y.applyUpdate(target, Y.encodeStateAsUpdate(scratch, Y.encodeStateVector(target)));
          else rm.secrets.set(doc, { ydoc: scratch, history: first.histories.get(doc)!, storedSv: new Uint8Array([0]), ...first.places.get(doc)! });
        }
        for (const id of [...rm.secrets.keys()]) if (!first.places.has(id)) rm.secrets.delete(id);
      };
    }

    const svsOf = (ask: StoreAsk) => new Map([...ask.docs].map((d) => [d, Y.encodeStateVector(ask.first?.scratches.get(d) ?? (d === "body" ? ask.room.body.ydoc : ask.room.secrets.get(d)!.ydoc))]));

    /** An edit that is no secret action and adds a secret `s2` after the body's block, the body itself unchanged. */
    function addSecret(rm: Room): StoreFirst {
      const places = new Map([...rm.secrets].map(([id, s]) => [id, { anchor: s.anchor, place: s.place }]));
      places.set("s2", { anchor: anchorsIn(rm.body.ydoc, [{ id: "s2", at: 1 }]).get("s2")!, place: places.size });
      return {
        edit: edit("a1", 4, { s2: false }),
        scratches: new Map([["s2", buildDocument(BODY, 44)]]),
        places,
        histories: new Map([["s2", "h-s2"]]),
        took: new Set(),
        handles: new Map(),
        action: false,
      };
    }

    test("is stored as its account alone, then taken, ending the timers of the documents it wrote and of a secret it deleted, which another document's timer outlives", async () => {
      let rev = 1;
      const t = storing({ secrets: ["s1", "s3"], outcome: (ask) => ({ stored: ++rev, svs: svsOf(ask) }) });
      const rm = await opened(t.r);
      t.r.accepted(rm, edit("a2", 1, { body: false, s1: false, s3: false }));
      const first = makeSecret(rm);
      const calls: unknown[] = [];
      const outcome = await t.r.storeFirst(rm, first, taking(rm, first, calls, t.asks));
      assert.deepEqual(outcome, { stored: 2 });
      assert.deepEqual(calls, [{ taken: { stored: 2 }, asked: 1 }], "taken once, after its store");
      const ask = t.asks[0]!;
      assert.deepEqual([[...ask.docs], ask.authors, [...ask.times.values()], ask.rev, ask.first], [["body", "s2"], ["a1"], [first.edit.at, first.edit.at], 1, first]);
      assert.deepEqual(t.told, [["stored", 2, ["body", "s2"], { "a2 t-a2": 1, "a1 t-a1": 4 }]]);
      assert.deepEqual([...t.r.unstoredOf(rm)], ["s3"]);
      assert.deepEqual([...rm.secrets.keys()], ["s3", "s2"]);
      assert.deepEqual([...rm.deleted], ["s1"], "a deleted secret's ID, which a replayed add then meets");
      assert.deepEqual(rm.body.storedSv, Y.encodeStateVector(first.scratches.get("body")!));
      assert.deepEqual(rm.secrets.get("s2")!.storedSv, Y.encodeStateVector(first.scratches.get("s2")!));
      assert.deepEqual([...rm.handles.keys()], [], "a handle the store wrote never joins the room's unstored ones");
      await wait(50);
      assert.deepEqual(t.asks.slice(1).map((a) => [[...a.docs], a.rev]), [[["s3"], 2]], "the kept secret's own timer, at the revision the edit's store wrote");
      await t.r.stop();
    });

    test("refused as a secret action, with its store's reason, takes nothing, and the room's own edits wait on their timers", async () => {
      const refusals: StoreOutcome[] = [{ refused: "page_space" }, { refused: "storage_full" }, { refused: "secret_limit", max: 50_000 }, { refused: "read_only" }];
      for (const refusal of refusals) {
        const t = storing({ secrets: ["s1"], outcome: (ask) => (ask.first !== undefined ? refusal : { stored: 2, svs: svsOf(ask) }) });
        const rm = await opened(t.r);
        t.r.accepted(rm, edit("a2", 1, { body: false }));
        const first = makeSecret(rm);
        const calls: unknown[] = [];
        assert.deepEqual(await t.r.storeFirst(rm, first, taking(rm, first, calls, t.asks)), refusal);
        assert.deepEqual(calls, [], JSON.stringify(refusal));
        assert.deepEqual([...rm.secrets.keys()], ["s1"]);
        assert.deepEqual([...rm.deleted], []);
        assert.deepEqual([...rm.handles.keys()], []);
        assert.deepEqual(t.told, []);
        assert.deepEqual(t.r.refused(CAMPAIGN, PAGE), new Map(), "no document of the room was refused");
        await wait(50);
        assert.deepEqual(t.told, [["stored", 2, ["body"], { "a2 t-a2": 1 }]], "the body's timer, with no mark of the refused edit");
        await t.r.stop();
      }
    });

    test("refused for room as an edit that is no secret action, is taken unstored as any edit is, its new secret too, told, and stored on the room's retry (D-261222-24)", async () => {
      const t = storing({ secrets: ["s1"], outcome: (ask) => (ask.first !== undefined ? { refused: "page_space" } : { stored: 2, svs: svsOf(ask) }) });
      const rm = await opened(t.r);
      const first = makeSecret(rm, { action: false });
      const calls: unknown[] = [];
      assert.deepEqual(await t.r.storeFirst(rm, first, taking(rm, first, calls, t.asks)), { unstored: "page_space" });
      assert.deepEqual(calls, [{ taken: { unstored: "page_space" }, asked: 1 }]);
      assert.deepEqual([...rm.handles.keys()], ["k1"], "its handles wait with it");
      assert.deepEqual(t.told, [
        ["unstored", "body", "page_space"],
        ["unstored", "s2", "page_space"],
      ]);
      assert.deepEqual(t.r.refused(CAMPAIGN, PAGE), new Map([["body", "page_space"], ["s2", "page_space"]]));
      await wait(20);
      assert.equal(t.asks.length, 1, "no timer of its own");
      await wait(40);
      assert.deepEqual(t.asks.slice(1).map((a) => [[...a.docs], a.authors]), [[["body", "s2"], ["a1"]]], "the room's retry");
      assert.deepEqual(t.told.at(-1), ["stored", 2, ["body", "s2"], { "a1 t-a1": 4 }]);
      await t.r.stop();
    });

    test("loads the page again in its own task at a store that found another revision, unloads at one a trash ended, and finds a room gone before it, taking nothing", async () => {
      const changed = storing({ outcome: () => ({ changed: true }) });
      let rm = await opened(changed.r);
      changed.r.accepted(rm, edit("a2", 1, { body: false }));
      const calls: unknown[] = [];
      let first = makeSecret(rm);
      assert.deepEqual(await changed.r.storeFirst(rm, first, taking(rm, first, calls, changed.asks)), { changed: true });
      assert.deepEqual(changed.told, [["changed", ["body"]]], "told before the edit is answered");
      assert.equal(changed.r.size, 0);
      await changed.r.stop();
      const trashed = storing({ outcome: () => ({ ended: "page_in_trash" }) });
      rm = await opened(trashed.r);
      trashed.r.accepted(rm, edit("a2", 1, { body: false }));
      first = makeSecret(rm);
      assert.deepEqual(await trashed.r.storeFirst(rm, first, taking(rm, first, calls, trashed.asks)), { refused: "page_in_trash" });
      assert.deepEqual(trashed.told, [["lost", ["body"]]]);
      assert.equal(trashed.r.size, 0);
      assert.deepEqual(await trashed.r.storeFirst(rm, first, taking(rm, first, calls, trashed.asks)), { unloaded: true });
      assert.equal(trashed.asks.length, 1, "no store for a room that went");
      assert.deepEqual(calls, []);
      await trashed.r.stop();
    });

    test("an add outside a secret action is stored before the room takes it, and at the campaign's cap is refused with nothing taken", async () => {
      const t = storing({ secrets: ["s1"], outcome: (ask) => ({ stored: 2, svs: svsOf(ask) }) });
      const rm = await opened(t.r);
      const first = addSecret(rm);
      const calls: unknown[] = [];
      assert.deepEqual(await t.r.storeFirst(rm, first, taking(rm, first, calls, t.asks)), { stored: 2 });
      assert.deepEqual(calls, [{ taken: { stored: 2 }, asked: 1 }], "taken once, after its store");
      assert.deepEqual([...t.asks[0]!.docs], ["s2"]);
      assert.deepEqual([...rm.secrets.keys()], ["s1", "s2"]);
      assert.deepEqual(t.told, [["stored", 2, ["s2"], { "a1 t-a1": 4 }]]);
      await t.r.stop();

      const capped = storing({ secrets: ["s1"], outcome: (ask) => (ask.first !== undefined ? { refused: "secret_limit", max: 50_000 } : { stored: 2, svs: svsOf(ask) }) });
      const other = await opened(capped.r);
      const refused = addSecret(other);
      const none: unknown[] = [];
      assert.deepEqual(await capped.r.storeFirst(other, refused, taking(other, refused, none, capped.asks)), { refused: "secret_limit", max: 50_000 });
      assert.deepEqual(none, [], "nothing taken");
      assert.deepEqual([...other.secrets.keys()], ["s1"]);
      assert.deepEqual([capped.told, [...capped.r.unstoredOf(other)]], [[], []]);
      await wait(80);
      assert.equal(capped.asks.length, 1, "no retry of what was never taken");
      await capped.r.stop();
    });

    test("a take that throws drops the room and loads the page again, telling lost its unstored documents and the edit's, and the throw goes on", async () => {
      const t = storing({ secrets: ["s1", "s3"], outcome: (ask) => ({ stored: 2, svs: svsOf(ask) }) });
      const rm = await opened(t.r);
      t.r.accepted(rm, edit("a2", 1, { body: false, s1: false, s3: false }));
      const first = makeSecret(rm);
      await assert.rejects(
        t.r.storeFirst(rm, first, () => {
          throw new Error("the relay failed");
        }),
        /the relay failed/,
      );
      assert.deepEqual(t.told, [["changed", ["body", "s3", "s2"]]], "the relay may have reached some holders of the body and s2, and s1 is deleted on disk");
      assert.equal(t.r.size, 0);
      await wait(80);
      assert.equal(t.asks.length, 1, "no store of the dropped room");
      await t.r.stop();

      const full = storing({ secrets: ["s1"], outcome: (ask) => (ask.first !== undefined ? { refused: "page_space" } : { stored: 2, svs: svsOf(ask) }) });
      const other = await opened(full.r);
      full.r.accepted(other, edit("a2", 1, { s1: false }));
      await assert.rejects(
        full.r.storeFirst(other, addSecret(other), () => {
          throw new Error("the relay failed");
        }),
        /the relay failed/,
      );
      assert.deepEqual(full.told, [["changed", ["s1", "s2"]]], "a refusal for room stored nothing, so the edit is lost with the rest");
      assert.equal(full.r.size, 0);
      await wait(80);
      assert.equal(full.asks.length, 1, "no retry of the dropped room");
      await full.r.stop();
    });

    test("a store whose COMMIT lost its answer drops the room, tells every unstored document and the edit's lost and loads the page again before the edit is answered, and any other throw takes nothing and leaves the room", async () => {
      const unknown = storing({
        secrets: ["s1"],
        outcome: (ask) => {
          if (ask.first !== undefined) throw new CommitOutcomeUnknown(new Error("the connection closed"));
          return { stored: 2, svs: svsOf(ask) };
        },
      });
      let rm = await opened(unknown.r);
      unknown.r.accepted(rm, edit("a2", 1, { body: false, s1: false }));
      let first = addSecret(rm);
      const calls: unknown[] = [];
      assert.deepEqual(await unknown.r.storeFirst(rm, first, taking(rm, first, calls, unknown.asks)), { changed: true });
      assert.deepEqual(unknown.told, [["changed", ["body", "s1", "s2"]]], "everything unstored, and the edit's documents, whose holders a load at the same histories would never reset");
      assert.deepEqual(calls, []);
      assert.equal(unknown.r.size, 0);
      await wait(80);
      assert.equal(unknown.asks.length, 1, "no store of the dropped room");
      await unknown.r.stop();

      const failed = storing({
        secrets: ["s1"],
        outcome: (ask) => {
          if (ask.first !== undefined) throw new Error("the pool is full");
          return { stored: 2, svs: svsOf(ask) };
        },
      });
      rm = await opened(failed.r);
      failed.r.accepted(rm, edit("a2", 1, { body: false }));
      first = addSecret(rm);
      await assert.rejects(failed.r.storeFirst(rm, first, taking(rm, first, calls, failed.asks)), /the pool is full/);
      assert.deepEqual([calls, failed.told, [...rm.secrets.keys()]], [[], [], ["s1"]]);
      assert.equal(failed.r.size, 1);
      await wait(50);
      assert.deepEqual(failed.told, [["stored", 2, ["body"], { "a2 t-a2": 1 }]], "the body's own timer");
      await failed.r.stop();
    });
  });
});

describe("a room's count toward compaction (D-261222-149, D-261222-40)", () => {
  test("starts from the load's counts, reads a document the load gave none from the document itself, adds the bytes each change emitted, reads the structs from the document, and finds a document past its bound by its own count alone", async () => {
    const r = new Rooms({
      load: async (): Promise<Loaded> => {
        const loaded = room(PAGE, ["s1", "s2"]);
        loaded.body.count = countHistory(loaded.body.ydoc, { build: 4, json: 50, bytes: 100 });
        return { room: loaded, changed: new Set(), rev: 1 };
      },
      executors: new Executors(),
      log: { warn: () => undefined, error: () => undefined },
    });
    const loaded = await r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    const s1 = rm.secrets.get("s1")!.ydoc;
    assert.deepEqual(r.counted(rm, "body"), { build: 4, json: 50, bytes: 100 });
    assert.deepEqual(r.counted(rm, "s1"), { build: heldStructs(s1), json: jsonBytesOf(BODY), bytes: Y.encodeStateAsUpdate(s1).length });
    assert.equal(r.counted(rm, "gone"), null);
    assert.deepEqual(pastOf(r, rm), []);

    // Each change of the body emits an update, whose bytes the count adds, as an edit's take writes into the room.
    const emitted: number[] = [];
    rm.body.ydoc.on("update", (update: Uint8Array) => emitted.push(update.length));
    const words = (rm.body.ydoc.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    const edit = (n: number) => ({ account: "a1", tab: "t1", n, at: "2026-12-26 10:00:00+00", docs: new Map([["body", { urgent: false }]]) });
    words.insert(0, "x".repeat(16_000 - 40));
    assert.ok(r.accepted(rm, edit(1)));
    assert.equal(r.counted(rm, "body")!.bytes, 100 + emitted.reduce((a, b) => a + b, 0));
    assert.ok(r.counted(rm, "body")!.bytes <= 16_584);
    assert.deepEqual(pastOf(r, rm), [], "at 4 times its JSON plus 16 KiB, 16,584 bytes, it is not past");
    words.insert(0, "x".repeat(1_000));
    r.accepted(rm, edit(2));
    assert.deepEqual(pastOf(r, rm), ["body"]);

    // Structs another client wrote into a secret's document, which no edit's bytes counted, are read from the document.
    const build = r.counted(rm, "s1")!.build;
    const other = new Y.Doc();
    other.clientID = 99;
    Y.applyUpdate(other, Y.encodeStateAsUpdate(s1));
    const text = (other.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    for (let i = 0; heldStructs(s1) <= 2 * build + 128; i++) {
      other.clientID = 100 + (i % 2);
      text.insert(i % 3, "a");
      Y.applyUpdate(s1, Y.encodeStateAsUpdate(other, Y.encodeStateVector(s1)));
    }
    assert.deepEqual(pastOf(r, rm).sort(), ["body", "s1"]);
    assert.equal(r.counted(rm, "s1")!.build, build, "a history's build count never moves with its edits");
    other.destroy();
    await r.stop();
  });
});

describe("a room's store of a document past its own bound (D-261222-149, D-261225-53)", () => {
  const TWO: BodyJson = { type: "doc", content: [0, 1].map((i) => ({ type: "paragraph", content: [{ type: "text", text: `Line ${i} of the harbor log` }] })) };

  const jsonOf = (ydoc: Y.Doc) => ydoc.getXmlFragment(BODY_FRAGMENT).toJSON();

  /** Rooms over a store that answers each ask with the next of `outcomes`, a null one or none left storing. */
  function compacting(outcomes: Array<((ask: StoreAsk) => StoreOutcome) | null>, opts: { retryMs?: number; idleMs?: number; quietMs?: number } = {}) {
    const asks: StoreAsk[] = [];
    const told: unknown[] = [];
    const during: Array<{ history: string; ydoc: Y.Doc }> = [];
    const infos: Array<[string, Record<string, unknown>]> = [];
    const errors: Array<[string, Record<string, unknown>]> = [];
    let rev = 1;
    const stored = (ask: StoreAsk): StoreOutcome => {
      const docOf = (doc: string) => ask.compacted?.docs.get(doc)?.ydoc ?? (doc === "body" ? ask.room.body.ydoc : ask.room.secrets.get(doc)!.ydoc);
      return { stored: ++rev, svs: new Map([...ask.docs].map((doc) => [doc, Y.encodeStateVector(docOf(doc))])), counts: new Map([...ask.docs].map((doc) => [doc, { json: 100, bytes: Y.encodeStateAsUpdate(docOf(doc)).length }])) };
    };
    const r = new Rooms({
      load: async (_c, _a, page): Promise<Loaded> => {
        const rm = room(page, ["s1"], { s1: TWO });
        const body = buildDocument(TWO, 42);
        return { room: { ...rm, body: { ydoc: body, history: "h1", storedSv: Y.encodeStateVector(body) }, secrets: new Map([["s1", { ...rm.secrets.get("s1")!, anchor: anchorsIn(body, [{ id: "s1", at: 1 }]).get("s1")! }]]) }, changed: new Set(), rev: 1 };
      },
      executors: new Executors(),
      log: { info: (fields, msg) => infos.push([msg, fields]), warn: () => undefined, error: (fields, msg) => errors.push([msg, fields]) },
      store: async (ask) => {
        asks.push(ask);
        during.push({ history: ask.room.body.history, ydoc: ask.room.body.ydoc });
        return (outcomes.shift() ?? stored)(ask);
      },
      told: {
        stored: (_room, at, docs) => told.push(["stored", at, [...docs.keys()]]),
        unstored: (_room, doc, why) => told.push(["unstored", doc, why]),
        lost: (_room, docs) => (told.push(["lost", [...docs]]), 0),
        changed: async (_room, docs) => void told.push(["changed", [...docs]]),
        compacted: (_room, was) => told.push(["compacted", [...was].map(([doc, w]) => [doc, w.history])]),
        loaded: () => undefined,
      },
      quietMs: opts.quietMs ?? 10,
      firstMs: 5 * (opts.quietMs ?? 10),
      retryMs: opts.retryMs ?? 40,
      ...(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs }),
      draw: () => 2 ** 28 + 7,
    });
    return { r, asks, told, during, stored, infos, errors };
  }

  const at = (n: number) => `2026-12-31 10:00:0${n}+00`;
  const edit = (n: number, docs: string[]) => ({ account: "a1", tab: "t1", n, at: at(n), docs: new Map(docs.map((doc) => [doc, { urgent: false }])) });

  test("writes it built again from its own JSON under a new history, the body with every secret's anchor built into it at its index, and the room takes it, its count from the build, only once the store stood", async () => {
    const t = compacting([]);
    const loaded = await t.r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    const old = rm.body.ydoc;
    const oldAnchor = rm.secrets.get("s1")!.anchor;
    const build = t.r.counted(rm, "body")!.build;
    grow(old, 2 * build + 128);
    const json = jsonOf(old);
    const grown = Y.encodeStateAsUpdate(old).length;
    t.r.accepted(rm, edit(1, ["body"]));
    await until("the store", () => t.told.length >= 2);
    const ask = t.asks[0]!;
    const c = ask.compacted?.docs.get("body");
    assert.ok(c !== undefined, "the body went built again");
    assert.notEqual(c.history, "h1");
    assert.equal(jsonOf(c.ydoc), json, "the same text");
    assert.equal(heldStructs(c.ydoc), build, "the history begins as small as the page's first build");
    const anchor = ask.compacted!.anchors!.get("s1")!;
    assert.equal(indexIn(c.ydoc, anchor), indexIn(old, oldAnchor), "the secret stands at its index in the body built again");
    assert.deepEqual(t.during[0], { history: "h1", ydoc: old }, "the room held its own document while the store ran");
    assert.equal(rm.body.ydoc, c.ydoc);
    assert.equal(rm.body.history, c.history);
    assert.deepEqual(rm.secrets.get("s1")!.anchor, anchor);
    assert.ok(old.isDestroyed, "the old document is gone");
    assert.deepEqual(t.told, [["compacted", [["body", "h1"]]], ["stored", 2, ["body"]]], "the holders hear the new history before the store");
    assert.deepEqual(t.r.counted(rm, "body"), { build: heldStructs(c.ydoc), json: 100, bytes: Y.encodeStateAsUpdate(c.ydoc).length });
    assert.deepEqual(pastOf(t.r, rm), []);
    assert.deepEqual(t.infos, [["document compacted", { campaignId: CAMPAIGN, pageId: PAGE, doc: "body", from: grown, to: Y.encodeStateAsUpdate(c.ydoc).length }]]);
    assert.ok(grown > Y.encodeStateAsUpdate(c.ydoc).length, "from the grown state's bytes");
    await t.r.stop();
  });

  test("changes nothing in the room when the store is refused or throws, and the room's retry builds it again", async () => {
    const t = compacting([
      () => ({ refused: "page_space" }),
      () => {
        throw new Error("the database went away");
      },
    ]);
    const loaded = await t.r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    const old = rm.body.ydoc;
    grow(old, 2 * t.r.counted(rm, "body")!.build + 128);
    t.r.accepted(rm, edit(1, ["body"]));
    await until("the third try", () => t.asks.length >= 3, 2_000);
    await until("the store", () => t.told.some((x) => (x as unknown[])[0] === "stored"));
    const [first, second, third] = t.asks.map((a) => a.compacted?.docs.get("body"));
    assert.ok(first && second && third);
    assert.ok(first.ydoc.isDestroyed && second.ydoc.isDestroyed, "a build no store committed is dropped");
    assert.equal(new Set([first.history, second.history, third.history]).size, 3, "each try builds again");
    assert.deepEqual(t.during.slice(0, 3), [{ history: "h1", ydoc: old }, { history: "h1", ydoc: old }, { history: "h1", ydoc: old }], "the room kept its own document after each failure");
    assert.equal(rm.body.history, third.history);
    assert.deepEqual(t.told, [["unstored", "body", "page_space"], ["compacted", [["body", "h1"]]], ["stored", 2, ["body"]]]);
    assert.equal(t.infos.length, 1, "a line for the compaction that stood alone");
    await t.r.stop();
  });

  test("logs a build that throws once and stores its document as it stands, a build that stood beside it taken, and tries that document no more until its room loads again (LHS-OPUS-5, LHS-OPUS-9, HIST-FABLE-3)", async () => {
    const t = compacting([]);
    const loaded = await t.r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    grow(rm.body.ydoc, 2 * t.r.counted(rm, "body")!.build + 128);
    const s1 = rm.secrets.get("s1")!;
    grow(s1.ydoc, 2 * t.r.counted(rm, "s1")!.build + 128);
    // A secret no store holds whose anchor names a block of another document: only damaged data leaves one, and the
    // body's build cannot place it.
    const stray = buildDocument(TWO, 45);
    rm.secrets.set("s2", { ydoc: buildDocument(TWO, 44), history: "h-s2", storedSv: new Uint8Array([0]), anchor: anchorsIn(stray, [{ id: "s2", at: 1 }]).get("s2")!, place: 0 });
    const body = rm.body.ydoc;
    t.r.accepted(rm, edit(1, ["body", "s1"]));
    await assert.doesNotReject(t.r.storeNow(CAMPAIGN, PAGE), "the save's store goes on");
    assert.equal(t.asks.length, 1);
    assert.deepEqual([...t.asks[0]!.docs].sort(), ["body", "s1"]);
    assert.deepEqual([...t.asks[0]!.compacted!.docs.keys()], ["s1"], "the secret's build goes, the body as it stands");
    assert.equal(rm.body.ydoc, body);
    assert.equal(s1.history, t.asks[0]!.compacted!.docs.get("s1")!.history, "the room takes the build that stood");
    assert.deepEqual(t.r.unstoredOf(rm), new Set(), "nothing waits for the retry");
    assert.deepEqual(t.errors.map(([msg, fields]) => [msg, fields.doc]), [["document build failed", "body"]]);
    // Each later edit's store and compaction leaves the body unbuilt, and writes no line.
    for (let n = 2; n <= 5; n++) {
      t.r.accepted(rm, edit(n, ["body"]));
      assert.equal(await t.r.compact(rm, edit(n, ["body"])), true);
      await until("the edit's store", () => t.r.unstoredOf(rm).size === 0);
    }
    assert.equal(t.asks.length, 5, "one store for each edit, none for its compaction");
    assert.ok(t.asks.slice(1).every((ask) => ask.compacted === undefined));
    assert.equal(t.errors.length, 1, "logged once");
    t.r.unload(CAMPAIGN, PAGE, "idle");
    const again = await t.r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in again);
    assert.equal(countFor(again.room.body)!.buildThrew, undefined, "a load's count carries no mark");
    stray.destroy();
    await t.r.stop();
  });

  test("tries a store of several builds that failed for what it held one group at a time, each try building again, and the room takes each build that stood and none that did not (HIST-FABLE-5)", async () => {
    const asks: StoreAsk[] = [];
    const errors: string[] = [];
    let rev = 1;
    const outcomes: Array<((ask: StoreAsk) => StoreOutcome) | null> = [
      () => {
        throw new Error("a fault of what it holds");
      },
      null,
      () => {
        throw new Error("s1 cannot store");
      },
      null,
    ];
    const r = new Rooms({
      load: async (_c, _a, page): Promise<Loaded> => {
        const rm = room(page, ["s1", "s2"], { s1: TWO, s2: TWO });
        const body = buildDocument(TWO, 42);
        const secrets = new Map([...rm.secrets].map(([id, x]) => [id, { ...x, anchor: anchorsIn(body, [{ id, at: 1 }]).get(id)! }] as const));
        return { room: { ...rm, body: { ydoc: body, history: "h1", storedSv: Y.encodeStateVector(body) }, secrets }, changed: new Set(), rev: 1 };
      },
      executors: new Executors(),
      log: { warn: () => undefined, error: (_fields, msg) => errors.push(msg) },
      store: async (ask) => {
        asks.push(ask);
        const outcome = outcomes.shift();
        if (outcome) return outcome(ask);
        const ydocOf = (doc: string) => ask.compacted?.docs.get(doc)?.ydoc ?? (doc === "body" ? ask.room.body.ydoc : ask.room.secrets.get(doc)!.ydoc);
        return { stored: ++rev, svs: new Map([...ask.docs].map((doc) => [doc, Y.encodeStateVector(ydocOf(doc))])) };
      },
      quietMs: 60_000,
      firstMs: 60_000,
      retryMs: 60_000,
      draw: () => 2 ** 28 + 7,
    });
    const loaded = await r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    for (const doc of ["body", "s1", "s2"]) grow(doc === "body" ? rm.body.ydoc : rm.secrets.get(doc)!.ydoc, 2 * r.counted(rm, doc)!.build + 128);
    const old = { body: rm.body.ydoc, s1: rm.secrets.get("s1")!.ydoc, s2: rm.secrets.get("s2")!.ydoc };
    const at = indexIn(old.body, rm.secrets.get("s1")!.anchor);
    r.accepted(rm, edit(1, ["body", "s1", "s2"]));
    await r.storeNow(CAMPAIGN, PAGE);
    assert.deepEqual(
      asks.map((ask) => [[...ask.docs].sort(), [...(ask.compacted?.docs.keys() ?? [])].sort()]),
      [
        [["body", "s1", "s2"], ["body", "s1", "s2"]],
        [["body"], ["body"]],
        [["s1"], ["s1"]],
        [["s2"], ["s2"]],
      ],
      "the whole store, then the body, s1 and s2 apart, each building again",
    );
    assert.ok([...asks[0]!.compacted!.docs.values()].every((c) => c.ydoc.isDestroyed), "the first try's builds are dropped");
    assert.ok(asks[2]!.compacted!.docs.get("s1")!.ydoc.isDestroyed, "and s1's that did not stand");
    assert.equal(rm.body.ydoc, asks[1]!.compacted!.docs.get("body")!.ydoc);
    assert.equal(rm.secrets.get("s1")!.ydoc, old.s1, "s1 kept as it was");
    assert.equal(rm.secrets.get("s2")!.ydoc, asks[3]!.compacted!.docs.get("s2")!.ydoc);
    assert.ok(old.body.isDestroyed && old.s2.isDestroyed && !old.s1.isDestroyed);
    assert.deepEqual(r.unstoredOf(rm), new Set(["s1"]));
    assert.equal(indexIn(rm.body.ydoc, rm.secrets.get("s1")!.anchor), at, "s1's anchor stands at its index in the body built again");
    assert.deepEqual(errors, ["room store failed", "live store failed alone"]);
    await r.stop();
  });

  test("asks no store for an edit's compaction of a document with nothing unstored that its exact read finds under its bound (HIST-FABLE-7)", async () => {
    const t = compacting([]);
    const loaded = await t.r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    // The count as the bytes its changes emitted leave it, past the byte bound, where the state is not.
    countFor(rm.body)!.bytes = 1_000_000;
    assert.equal(await t.r.compact(rm, edit(1, ["body"])), true);
    assert.deepEqual(t.asks, [], "no store, so no revision and no correction");
    assert.deepEqual(t.told, []);
    assert.ok(t.r.counted(rm, "body")!.bytes < 1_000_000, "the count takes the exact read");
    await t.r.stop();
  });

  test("compacts in the task that asks, a document with changes no store took and one stored as it is, with the edit's time, and leaves one whose store waits for the retry to the retry", async () => {
    const t = compacting([null, null, () => ({ refused: "page_space" })]);
    const loaded = await t.r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    t.r.accepted(rm, edit(1, ["body"]));
    await until("the body's store", () => t.asks.length === 1);
    assert.equal(t.asks[0]!.compacted, undefined, "under its bound, nothing is built");
    // Structs no edit counted, as a store's own corrections leave, put the stored body past its bound.
    grow(rm.body.ydoc, 2 * t.r.counted(rm, "body")!.build + 128);
    await t.r.compact(rm, edit(1, ["body"]));
    assert.equal(t.asks.length, 2);
    assert.deepEqual([...t.asks[1]!.docs], ["body"]);
    assert.equal(t.asks[1]!.times.get("body"), at(1), "a store that only compacts takes the edit's time");
    assert.ok(t.asks[1]!.compacted?.docs.has("body"));
    assert.equal(rm.body.history, t.asks[1]!.compacted!.docs.get("body")!.history);

    const s1 = rm.secrets.get("s1")!;
    grow(s1.ydoc, 2 * t.r.counted(rm, "s1")!.build + 128);
    const typed = { ...edit(2, ["s1"]), docs: new Map([["s1", { urgent: true }]]) };
    t.r.accepted(rm, typed);
    await until("the secret's refused store", () => t.told.some((x) => (x as unknown[])[0] === "unstored"));
    assert.ok(t.asks[2]!.compacted?.docs.has("s1"), "its own store built it again");
    await t.r.compact(rm, typed);
    assert.equal(t.asks.length, 3, "an edit's compaction leaves a store that waits for the retry to the retry");
    await until("the retry", () => t.asks.length === 4, 2_000);
    assert.ok(t.asks[3]!.compacted?.docs.has("s1"), "the retry builds it again before it stores");
    assert.equal(s1.history, t.asks[3]!.compacted!.docs.get("s1")!.history);
    await t.r.stop();
  });

  /** A store whose COMMIT lost its answer: it may have stood or not, and nobody can tell which. */
  const lostAnswer = (): StoreOutcome => {
    throw new CommitOutcomeUnknown(new Error("the connection closed"));
  };

  test("drops the room when a try that built loses its COMMIT's answer, telling the holders of every unstored document and of every one built, so no edit is taken on a history that may be gone (LHS-OPUS-2, HIST-FABLE-2)", async () => {
    const t = compacting([lostAnswer, lostAnswer]);
    const rm = (await t.r.open(CAMPAIGN, "a1", PAGE)) as { room: Room };
    grow(rm.room.body.ydoc, 2 * t.r.counted(rm.room, "body")!.build + 128);
    t.r.accepted(rm.room, edit(1, ["body"]));
    await until("the room's drop", () => t.r.get(CAMPAIGN, PAGE) === null);
    assert.deepEqual(t.told, [["changed", ["body"]]], "its holders are told, and the page loads again in that task");
    assert.ok(t.asks[0]!.compacted?.docs.get("body")?.ydoc.isDestroyed, "the build goes");
    assert.equal(t.r.accepted(rm.room, edit(2, ["body"])), false, "the room takes no edit after");

    // The body has nothing unstored and is past its bound, s1 holds a change no store took: the compaction's lost
    // answer tells the holders of both.
    t.told.length = 0;
    const again = (await t.r.open(CAMPAIGN, "a1", PAGE)) as { room: Room };
    grow(again.room.body.ydoc, 2 * t.r.counted(again.room, "body")!.build + 128);
    t.r.accepted(again.room, edit(3, ["s1"]));
    assert.equal(await t.r.compact(again.room, edit(3, ["body"])), false, "the compaction answers that the room went");
    assert.deepEqual(t.asks[1]!.compacted && [...t.asks[1]!.compacted.docs.keys()], ["body"]);
    assert.deepEqual(t.told, [["changed", ["s1", "body"]]]);
    assert.equal(t.r.get(CAMPAIGN, PAGE), null);
    await t.r.stop();
  });

  test("fails as any throw when a try without builds loses its COMMIT's answer, the room kept and the retry storing it", async () => {
    const t = compacting([lostAnswer]);
    const rm = (await t.r.open(CAMPAIGN, "a1", PAGE)) as { room: Room };
    t.r.accepted(rm.room, edit(1, ["body"]));
    await until("the retry's store", () => t.told.some((x) => (x as unknown[])[0] === "stored"), 2_000);
    assert.equal(t.asks[0]!.compacted, undefined);
    assert.equal(t.r.get(CAMPAIGN, PAGE), rm.room, "the room stays");
    assert.deepEqual(t.told, [["stored", 2, ["body"]]]);
    assert.equal(await t.r.compact(rm.room, edit(1, ["body"])), true, "a room that stands says so");
    await t.r.stop();
  });

  for (const why of ["idle", "shutdown"] as const) {
    test(`keeps an unload's path when its store built and lost its COMMIT's answer: at a${why === "idle" ? "n idle" : " shutdown"} unload the room goes, each holder of what it held unstored is told lost, and nothing loads again`, async () => {
      const t = compacting([lostAnswer], { quietMs: 10_000, ...(why === "idle" ? { idleMs: 30 } : {}) });
      const rm = (await t.r.open(CAMPAIGN, "a1", PAGE)) as { room: Room };
      grow(rm.room.body.ydoc, 2 * t.r.counted(rm.room, "body")!.build + 128);
      t.r.accepted(rm.room, edit(1, ["body"]));
      if (why === "shutdown") await t.r.stop();
      await until("the unload", () => t.r.get(CAMPAIGN, PAGE) === null);
      assert.ok(t.asks[0]!.compacted?.docs.has("body"), "the unload's store built the body");
      assert.deepEqual(t.told, [["lost", ["body"]]], "told lost, never changed");
      await t.r.stop();
    });
  }
});

describe("an edit to a document past twice its bound while its store is refused for room (D-261225-53)", () => {
  /** Documents an edit writes into that it leaves no smaller. */
  const uncut = (...docs: string[]) => docs.map((doc) => ({ doc, reach: 100, edit: { reach: 100, structs: 10 } }));

  test("is refused with the store's reason, and no edit is while the document is past its bound only once, while its store was refused for something else or not at all, or once a store stood", async () => {
    const outcomes: Array<(ask: StoreAsk) => StoreOutcome> = [
      () => ({ refused: "storage_full" }),
      () => {
        throw new Error("the database went away");
      },
    ];
    let rev = 1;
    const r = new Rooms({
      load: async (_c, _a, page): Promise<Loaded> => ({ room: room(page, ["s1"]), changed: new Set(), rev: 1 }),
      executors: new Executors(),
      log: { warn: () => undefined, error: () => undefined },
      store: async (ask) => outcomes.shift()?.(ask) ?? { stored: ++rev, svs: new Map([...ask.docs].map((doc) => [doc, Y.encodeStateVector(ask.compacted?.docs.get(doc)?.ydoc ?? (doc === "body" ? ask.room.body.ydoc : ask.room.secrets.get(doc)!.ydoc))])) },
      told: { stored: () => undefined, unstored: () => undefined, lost: () => 0, changed: async () => undefined, compacted: () => undefined, loaded: () => undefined },
      quietMs: 5,
      firstMs: 20,
      retryMs: 60_000,
    });
    const loaded = await r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    const build = r.counted(rm, "body")!.build;
    const edit = (n: number, doc: string) => ({ account: "a1", tab: "t1", n, at: `2026-12-31 10:00:0${n}+00`, docs: new Map([[doc, { urgent: false }]]) });
    grow(rm.body.ydoc, 2 * build + 128);
    assert.equal(r.grownRefused(rm, uncut("body")), null, "past its bound with no store refused");
    r.accepted(rm, edit(1, "body"));
    await until("the refused store", () => r.refused(CAMPAIGN, PAGE).get("body") === "storage_full");
    assert.equal(r.grownRefused(rm, uncut("body")), null, "past its bound once");
    grow(rm.body.ydoc, 2 * (2 * build + 128));
    assert.equal(r.grownRefused(rm, uncut("s1", "body")), "storage_full", "past twice, with the store's own reason");
    assert.equal(r.grownRefused(rm, uncut("s1")), null, "a document whose store was not refused");
    const s1 = rm.secrets.get("s1")!;
    grow(s1.ydoc, 2 * (2 * r.counted(rm, "s1")!.build + 128));
    r.accepted(rm, edit(2, "s1"));
    await until("the secret's failed store", () => outcomes.length === 0);
    await wait(20);
    assert.equal(r.grownRefused(rm, uncut("s1")), null, "a store that threw refuses no edit");
    await r.storeNow(CAMPAIGN, PAGE);
    assert.equal(r.grownRefused(rm, uncut("body")), null, "a store stood, which wrote it built again");
    assert.ok(heldStructs(rm.body.ydoc) <= build, "its history small again");
    await r.stop();
  });

  test("reads the document exactly before it refuses, so a paste that grew the JSON refuses nothing, and once for each state of it", async () => {
    let rev = 1;
    const outcomes: Array<(ask: StoreAsk) => StoreOutcome> = [() => ({ refused: "page_space" })];
    const r = new Rooms({
      load: async (_c, _a, page): Promise<Loaded> => ({ room: room(page), changed: new Set(), rev: 1 }),
      executors: new Executors(),
      log: { warn: () => undefined, error: () => undefined },
      store: async (ask) => outcomes.shift()?.(ask) ?? { stored: ++rev, svs: new Map([...ask.docs].map((doc) => [doc, Y.encodeStateVector(ask.room.body.ydoc)])) },
      told: { stored: () => undefined, unstored: () => undefined, lost: () => 0, changed: async () => undefined, compacted: () => undefined, loaded: () => undefined },
      quietMs: 5,
      firstMs: 20,
      retryMs: 60_000,
    });
    const loaded = await r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    const ydoc = rm.body.ydoc;
    // Each conversion of the body reads its fragment, which counts the reads.
    let reads = 0;
    const fragment = ydoc.getXmlFragment.bind(ydoc);
    ydoc.getXmlFragment = (name?: string) => {
      reads++;
      return fragment(name);
    };
    const build = r.counted(rm, "body")!.build;
    r.accepted(rm, { account: "a1", tab: "t1", n: 1, at: "2026-12-31 10:00:01+00", docs: new Map([["body", { urgent: false }]]) });
    await until("the refused store", () => r.refused(CAMPAIGN, PAGE).get("body") === "page_space");
    // A paste while the store waits for the retry, which no store reads.
    ((fragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x".repeat(60_000));
    r.accepted(rm, { account: "a1", tab: "t1", n: 2, at: "2026-12-31 10:00:02+00", docs: new Map([["body", { urgent: false }]]) });
    reads = 0;
    assert.equal(r.grownRefused(rm, uncut("body")), null, "a long text under its bound by an exact read");
    assert.equal(reads, 1);
    assert.equal(r.counted(rm, "body")!.json, jsonBytesOf(JSON.parse(JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `${"x".repeat(60_000)}Harbor lights` }] }] }))), "the count now exact");
    grow(ydoc, 2 * (2 * build + 128));
    reads = 0;
    assert.equal(r.grownRefused(rm, uncut("body")), "page_space", "past twice by an exact read");
    assert.equal(r.grownRefused(rm, uncut("body")), "page_space");
    assert.equal(reads, 1, "one read for one state");
    await r.stop();
  });

  type J = Record<string, unknown>;
  const text = (words: string, marks: string[] = []): J => ({ type: "text", text: words, ...(marks.length > 0 ? { marks: marks.map((type) => ({ type })) } : {}) });
  const line = (...content: J[]): J => ({ type: "paragraph", content });
  const page = (...content: J[]): BodyJson => ({ type: "doc", content }) as BodyJson;
  const UNBOUNDED = { bytes: Number.MAX_SAFE_INTEGER, reach: Number.MAX_SAFE_INTEGER };

  /** A document's reach as the edit's check measures it, and its structs. */
  const weigh = (ydoc: Y.Doc): Weighed => {
    const checked = checkPart(convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null)!.json, true, UNBOUNDED, null);
    assert.ok(checked.ok);
    return { reach: checked.facts.reach, structs: heldStructs(ydoc) };
  };

  /** What the tab's writer sends to turn the room's body into `next` (y-prosemirror's `updateYFragment()`). */
  const writerOf = (room: Y.Doc, next: BodyJson, client: number): Uint8Array => {
    const tab = new Y.Doc();
    tab.clientID = client;
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(room));
    const fragment = tab.getXmlFragment(BODY_FRAGMENT);
    const { meta } = initProseMirrorDoc(fragment, editorSchema);
    const sv = Y.encodeStateVector(tab);
    updateYFragment(tab, fragment, editorSchema.nodeFromJSON(next), meta);
    const update = Y.encodeStateAsUpdate(tab, sv);
    tab.destroy();
    return update;
  };

  /**
   * The body as an edit of `update` writes into it, as the door asks: the room's reach and the edit's result weighed,
   * with the room's own weight beside them for the tests.
   */
  const written = (room: Y.Doc, update: Uint8Array) => {
    const made = makeScratch(Y.encodeStateAsUpdate(room), update, 2 ** 30);
    assert.ok(made.ok);
    const before = weigh(room);
    const asked = { doc: "body", reach: before.reach, room: before, edit: weigh(made.scratch.ydoc) };
    made.scratch.ydoc.destroy();
    return asked;
  };

  /** A room whose body holds `json`, its store refused for room, and the body past twice its bound. */
  async function refusedRoom(json: BodyJson, secrets: readonly string[] = []) {
    const r = new Rooms({
      load: async (_c, _a, p): Promise<Loaded> => {
        const rm = room(p, secrets);
        const body = buildDocument(json, 42);
        return { room: { ...rm, body: { ydoc: body, history: "h1", storedSv: Y.encodeStateVector(body) } }, changed: new Set(), rev: 1 };
      },
      executors: new Executors(),
      log: { warn: () => undefined, error: () => undefined },
      store: async () => ({ refused: "page_space" }),
      told: { stored: () => undefined, unstored: () => undefined, lost: () => 0, changed: async () => undefined, compacted: () => undefined, loaded: () => undefined },
      quietMs: 5,
      firstMs: 20,
      retryMs: 60_000,
    });
    const loaded = await r.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in loaded);
    const rm = loaded.room;
    for (const doc of ["body", ...secrets]) {
      r.accepted(rm, { account: "a1", tab: "t1", n: 1, at: "2026-12-31 10:00:01+00", docs: new Map([[doc, { urgent: false }]]) });
      await until("the refused store", () => r.refused(CAMPAIGN, PAGE).get(doc) === "page_space");
    }
    grow(rm.body.ydoc, 2 * (2 * r.counted(rm, "body")!.build + 128));
    return { r, rm };
  }

  const HARBOR = [line(text("The harbor lights went dark at nine")), line(text("A second "), text("line", ["bold"]), text(" of the log"))];
  const PASTE = Array.from({ length: 40 }, (_, i) => `Pasted line ${i} of a long text that fills the page`);

  test("passes an edit that makes the text smaller, each through the tab's writer: a letter, a word and a range deleted, a line joined to the one above, formatting cleared, and a long paste deleted at once or letter by letter (D-261225-58)", async () => {
    const { r, rm } = await refusedRoom(page(...HARBOR));
    const body = rm.body.ydoc;
    // The long paste that left the short page with no room, taken as the room takes an edit.
    Y.applyUpdate(body, writerOf(body, page(...HARBOR, ...PASTE.map((words) => line(text(words)))), 70));
    const refused = (next: BodyJson, client = 71) => r.grownRefused(rm, [written(body, writerOf(body, next, client))]);
    const pasted = PASTE.map((words) => line(text(words)));
    assert.equal(refused(page(line(text("The harbor lights went dark at nine!")), HARBOR[1]!, ...pasted)), "page_space", "a letter typed is refused");
    assert.equal(refused(page(line(text("The harbr lights went dark at nine")), HARBOR[1]!, ...pasted)), null, "a letter deleted inside a word");
    assert.equal(refused(page(line(text("The lights went dark at nine")), HARBOR[1]!, ...pasted)), null, "a word");
    assert.equal(refused(page(line(text("The harbor "), text("line", ["bold"]), text(" of the log")), ...pasted)), null, "a range across two lines");
    assert.equal(refused(page(line(text("The harbor lights went dark at nineA second "), text("line", ["bold"]), text(" of the log")), ...pasted)), null, "a line joined to the one above");
    assert.equal(refused(page(HARBOR[0]!, line(text("A second line of the log")), ...pasted)), null, "formatting cleared");
    assert.equal(refused(page(...HARBOR)), null, "the paste deleted in one edit");
    // Letter by letter from the end of the paste, each taken before the next.
    let lines = [...PASTE];
    for (let k = 0; k < 60; k++) {
      const last = lines.at(-1)!;
      lines = last.length > 1 ? [...lines.slice(0, -1), last.slice(0, -1)] : lines.slice(0, -1);
      const update = writerOf(body, page(...HARBOR, ...lines.map((words) => line(text(words)))), 100 + k);
      assert.equal(r.grownRefused(rm, [written(body, update)]), null, `letter ${k}`);
      Y.applyUpdate(body, update);
    }
    await r.stop();
  });

  test("refuses an edit that adds more structs than twice the reach it cuts and the marks' allowance: one byte cut beside 8,000 structs, a join of a line whose formatting changes 30 times, whose words deleted pass, and an edit of two documents where one does not shrink, while a letter deleted beside a build's gap between marks passes", async () => {
    const runs = Array.from({ length: 30 }, (_, i) => text(`w${i} `, [i % 2 === 0 ? "bold" : "italic"]));
    // A build writes bold's end and start again between these runs, a gap Yjs cleans at the next deletion beside it.
    const gap = line(text(" ", ["bold"]), text(" a ", ["bold", "italic"]));
    const { r, rm } = await refusedRoom(page(line(text("Head")), line(...runs), gap), ["s1"]);
    const body = rm.body.ydoc;
    const letter = written(body, writerOf(body, page(line(text("Head")), line(...runs), line(text(" ", ["bold"]), text("  ", ["bold", "italic"]))), 70));
    assert.equal(letter.room.reach - letter.edit.reach, 1);
    assert.ok(letter.edit.structs - letter.room.structs > 2, "the letter adds more than its splits");
    assert.equal(r.grownRefused(rm, [letter]), null, "and passes");
    // A changed client's edit: thousands of structs written and deleted again, and one letter cut.
    const tab = new Y.Doc();
    Y.applyUpdate(tab, Y.encodeStateAsUpdate(body));
    grow(tab, heldStructs(tab) + 8_000);
    ((tab.getXmlFragment(BODY_FRAGMENT).get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(3, 1);
    const cheap = written(body, Y.encodeStateAsUpdate(tab, Y.encodeStateVector(body)));
    tab.destroy();
    assert.equal(cheap.room.reach - cheap.edit.reach, 1);
    assert.ok(cheap.edit.structs - cheap.room.structs >= 8_000);
    assert.equal(r.grownRefused(rm, [cheap]), "page_space");
    // Backspace at the start of the second line: the tab's writer writes the moved line anew, a mark's start and end at
    // each change, about 3 structs for each of the 30 runs against the 33 bytes of the line's wrapping.
    const join = written(body, writerOf(body, page(line(text("Head"), ...runs), gap), 71));
    assert.ok(join.edit.structs - join.room.structs > 2 * (join.room.reach - join.edit.reach) + SHRINK_SLACK_STRUCTS);
    assert.equal(r.grownRefused(rm, [join]), "page_space", "such a join is refused, a limit named in section 5.8");
    const words = written(body, writerOf(body, page(line(text("Head")), gap), 72));
    assert.equal(r.grownRefused(rm, [words]), null, "the same words deleted pass");
    grow(rm.secrets.get("s1")!.ydoc, 2 * (2 * r.counted(rm, "s1")!.build + 128));
    assert.equal(r.grownRefused(rm, [words, ...uncut("s1")]), "page_space", "an edit passes only where each document it writes into past twice its bound shrinks");
    await r.stop();
  });

  test("refuses a letter deleted in a line whose links change at each run, since y-prosemirror's writer writes the line's marks anew, the limit section 5.8 names, and passes its word deleted", async () => {
    const link = (href: string) => ({ type: "link", attrs: { href } });
    const runsWith = (last: string): J[] => [
      { type: "text", text: "a", marks: [{ type: "italic" }] },
      { type: "text", text: "ee", marks: [{ type: "bold" }, { type: "italic" }, link("https://example.org/a")] },
      { type: "text", text: "iii", marks: [link("https://example.com/")] },
      { type: "text", text: "m", marks: [{ type: "bold" }, { type: "italic" }, link("https://example.com/")] },
      ...(last === "" ? [] : [{ type: "text", text: last, marks: [{ type: "bold" }, { type: "pageLink", attrs: { link: "00000000-0000-4000-8000-000000000001" } }] }]),
    ];
    const { r, rm } = await refusedRoom(page(line(text("Head")), line(...runsWith("qqqr"))));
    const body = rm.body.ydoc;
    const asked = (last: string, client: number) => written(body, writerOf(body, page(line(text("Head")), line(...runsWith(last))), client));
    const letter = asked("qqr", 70);
    assert.equal(letter.room.reach - letter.edit.reach, 1);
    assert.ok(letter.edit.structs - letter.room.structs > 2 + SHRINK_SLACK_STRUCTS, "the line's marks written anew");
    assert.equal(r.grownRefused(rm, [letter]), "page_space");
    assert.equal(r.grownRefused(rm, [asked("", 71)]), null, "the word deleted passes");
    await r.stop();
  });

  test("refuses a letter deleted where two runs of other marks meet with the same letter, the limit section 5.8 names, and passes the next press and the word", async () => {
    const link1 = { type: "pageLink", attrs: { link: "00000000-0000-4000-8000-000000000001" } };
    const link2 = { type: "pageLink", attrs: { link: "00000000-0000-4000-8000-000000000002" } };
    const marked = (words: string, marks: unknown[]): J => ({ type: "text", text: words, marks });
    const runsWith = (last: string): J[] => [
      marked("aa", [{ type: "italic" }]),
      marked(" aa a ", [{ type: "italic" }, link1]),
      marked("  a aa ", [link1]),
      marked("  ", [link2]),
      ...(last === "" ? [] : [marked(last, [{ type: "bold" }, { type: "italic" }, link1])]),
      marked(" ", [{ type: "link", attrs: { href: "https://example.com/" } }]),
    ];
    const { r, rm } = await refusedRoom(page(line(text("Head")), line(...runsWith(" a  a "))));
    const body = rm.body.ydoc;
    const asked = (last: string, client: number) => written(body, writerOf(body, page(line(text("Head")), line(...runsWith(last))), client));
    // The last space of the bold run: the writer's diff of plain strings deletes the link's space, which looks the same,
    // so the space left takes the link, and the line's marks are written again.
    const space = asked(" a  a", 70);
    assert.equal(space.room.reach - space.edit.reach, 1);
    assert.ok(space.edit.structs - space.room.structs > 2 + SHRINK_SLACK_STRUCTS);
    assert.equal(r.grownRefused(rm, [space]), "page_space");
    assert.equal(r.grownRefused(rm, [asked(" a  ", 71)]), null, "the next press, the letter before it with it");
    assert.equal(r.grownRefused(rm, [asked("", 72)]), null, "the word");
    await r.stop();
  });
});
