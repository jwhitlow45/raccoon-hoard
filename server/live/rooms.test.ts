import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import type { StoredDocument } from "../pages/project.ts";
import { buildDocument } from "../pages/secrets.ts";
import { Executors, SYSTEM } from "./executor.ts";
import { roomState, Rooms, storedState, type Loaded, type Room } from "./rooms.ts";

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

function room(page = PAGE): Room {
  const ydoc = buildDocument(BODY, 42);
  return { campaign: CAMPAIGN, page, loader: "a1", body: { ydoc, history: "h1", storedSv: Y.encodeStateVector(ydoc) }, secrets: new Map() };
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
    t.rooms.unload(CAMPAIGN, PAGE);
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
    t.rooms.stop();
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
    const stored: StoredDocument = { state, history: "h1", structs: 3, buildStructs: 3, json: null };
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
