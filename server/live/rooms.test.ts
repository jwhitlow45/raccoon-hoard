import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import type { StoredDocument } from "../pages/project.ts";
import { anchorsIn, buildDocument } from "../pages/secrets.ts";
import { Executors, SYSTEM } from "./executor.ts";
import { roomState, Rooms, storedState, type Loaded, type Room, type RoomSecret, type RoomTold, type StoreAsk, type StoreOutcome } from "./rooms.ts";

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

function room(page = PAGE, secrets: readonly string[] = []): Room {
  const ydoc = buildDocument(BODY, 42);
  const docs = secrets.map((id, place): [string, RoomSecret] => {
    const secret = buildDocument(BODY, 43);
    return [id, { ydoc: secret, history: `h-${id}`, storedSv: Y.encodeStateVector(secret), anchor: anchorsIn(ydoc, [{ id, at: 1 }]).get(id)!, place }];
  });
  return { campaign: CAMPAIGN, page, loader: "a1", client: 2 ** 28, owner: null, body: { ydoc, history: "h1", storedSv: Y.encodeStateVector(ydoc) }, secrets: new Map(docs), handles: new Map() };
}

function rooms(opts: { leftMs?: number; idleMs?: number } = {}) {
  let loads = 0;
  const made = new Rooms({
    load: async (_campaign, _account, page): Promise<Loaded> => {
      loads++;
      return { room: room(page), changed: new Set(["body"]), anchors: new Map(), rev: 1 };
    },
    executors: new Executors(),
    log: { warn: () => undefined, error: () => undefined },
    ...opts,
  });
  return { rooms: made, loads: () => loads };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("rooms", () => {
  test("load a page once, and an open of a loaded room changes nothing", async () => {
    const t = rooms();
    const first = await t.rooms.open(CAMPAIGN, "a1", PAGE);
    assert.ok("room" in first && first.changed.has("body"));
    const second = await t.rooms.open(CAMPAIGN, "a2", PAGE);
    assert.ok("room" in second);
    assert.equal(second.room, first.room);
    assert.deepEqual([second.changed.size, second.anchors.size], [0, 0]);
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
    const r = new Rooms({ load: async (_c, _a, page): Promise<Loaded> => ({ room: room(page), changed: new Set(), anchors: new Map(), rev: 1 }), executors, log: { warn: () => undefined, error: () => undefined }, leftMs: 10 });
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
        return { room: made, changed: new Set(["body"]), anchors: new Map(), rev: 1 };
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
    const stored: StoredDocument = { state, history: "h1", structs: 3, json: null };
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

  function storing(opts: { outcome?: (ask: StoreAsk) => StoreOutcome; secrets?: string[]; leftMs?: number; idleMs?: number; retryMs?: number; closed?: number; changed?: () => Promise<void> } = {}) {
    const asks: StoreAsk[] = [];
    const told: Told = [];
    const lines: Array<[string, Record<string, unknown>]> = [];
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
    };
    const executors = new Executors();
    const r = new Rooms({
      load: async (_c, _a, page): Promise<Loaded> => ({ room: room(page, opts.secrets ?? []), changed: new Set(), anchors: new Map(), rev: 1 }),
      executors,
      log: { warn: (fields, msg) => lines.push([msg, fields]), error: () => undefined },
      store: async (ask) => {
        asks.push(ask);
        return outcome(ask);
      },
      told: tells,
      quietMs: 30,
      firstMs: 100,
      retryMs: opts.retryMs ?? 40,
      leftMs: opts.leftMs ?? 10_000,
      idleMs: opts.idleMs ?? 10_000,
    });
    return { r, asks, told, lines, executors };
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
    assert.deepEqual(t.told, [["stored", 2, ["body"], { "t-a1": 2 }]]);
    assert.equal(t.r.unstoredOf(rm).size, 0);
    t.r.accepted(rm, edit("a1", 3, { body: false }));
    await wait(60);
    assert.equal(t.asks[1]!.rev, 2, "the next store guards the revision the last one wrote");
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
    assert.deepEqual(t.told.at(-1), ["stored", 5, ["body"], { "t-a1": 4 }]);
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
    assert.deepEqual(t.told, [["stored", 2, ["body"], { "t-a1": 1 }]]);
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
    assert.deepEqual(t.told, [["unstored", "body", "page_space"], ["unstored", "s1", "page_space"], ["stored", 5, ["body", "s1"], { "t-a1": 1 }]], "each reason told once");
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
    assert.deepEqual(t.told, [["stored", 2, ["body"], { "t-a1": 1 }]]);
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
    assert.deepEqual(t.told, [["stored", 2, ["body"], { "t-a1": 1 }]]);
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
    assert.deepEqual(t.told, [["stored", 2, ["body", "s1"], { "t-a1": 2 }]]);
    await wait(150);
    assert.equal(t.asks.length, 1, "no timer stored again after the shutdown");
  });
});
