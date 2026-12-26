import assert from "node:assert/strict";
import { test } from "node:test";
import { DeviceStore, endedBetween, type Guard } from "./deviceStore.ts";
import { MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { EpochKeeper, type Lost } from "./epoch.ts";

/*
 * Each tab's side of the sign-in epoch (docs/design/m3-pages.md, section
 * 5.6): tickets, the count of invalidations, the signal another tab's
 * change sends, and the order on it: this tab's editors hear first, and
 * only then does storage change.
 */

const BREE = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
const CORIN = "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02";
const ESK = "7d2e4f60-1a3b-4c5d-8e9f-0a1b2c3d4e5f";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const PAGE = "55555555-5555-4555-8555-000000000001";

/** Two tabs over one device, each told of the other's changes on the channel. */
function twoTabs(): { storage: MemoryStorage; store: DeviceStore; a: EpochKeeper; b: EpochKeeper; lost: { a: Lost[]; b: Lost[] } } {
  const storage = new MemoryStorage();
  const store = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const tabs: EpochKeeper[] = [];
  const a = new EpochKeeper({ store, post: (first) => tabs[1]?.heard(first) });
  const b = new EpochKeeper({ store, post: (first) => tabs[0]?.heard(first) });
  tabs.push(a, b);
  const lost = { a: [] as Lost[], b: [] as Lost[] };
  a.onLost((l) => lost.a.push(l));
  b.onLost((l) => lost.b.push(l));
  return { storage, store, a, b, lost };
}

test("a tab that starts and finds its session's epoch adopts it as stored, and no other tab hears", async () => {
  const { a, b, lost } = twoTabs();
  assert.equal(await a.adopt(a.ticket(), BREE, S1), "adopted");
  assert.equal(await b.adopt(b.ticket(), BREE, S1), "adopted");
  assert.equal(a.mine(), b.mine());
  assert.deepEqual(lost, { a: [], b: [] });
});

test("another tab's sign-in as another account ends this tab's epoch as moved, and its sign-out as gone", async () => {
  const { a, b, lost } = twoTabs();
  await a.adopt(a.ticket(), BREE, S1);
  await b.adopt(b.ticket(), CORIN, S2);
  assert.deepEqual(lost.a, [{ why: "moved", local: false }]);
  assert.equal(a.mine(), null);
  await a.adopt(a.ticket(), CORIN, S2);
  await b.retire();
  assert.deepEqual(lost.b, [{ why: "gone", local: true }]);
  assert.deepEqual(lost.a.at(-1), { why: "gone", local: false });
});

test("a sign-out tells this tab's editors before storage changes, so their pending writes find the epoch already gone", async () => {
  const { store, a, storage } = twoTabs();
  await a.adopt(a.ticket(), BREE, S1);
  const epoch = a.mine() ?? "";
  const guard: Guard = { account: BREE, page: PAGE, epoch, token: "t" };
  const order: string[] = [];
  assert.equal((await store.claim(guard)).kind, "ok");
  a.onLost(() => order.push(`told, epoch ${storage.items.has("hoard.epoch") ? "stored" : "gone"}`));
  const writing = store.write(guard, null);
  await a.retire();
  order.push(`write ${await writing}`);
  assert.deepEqual(order, ["told, epoch stored", "write ok"]);
  assert.equal(await store.write(guard, null), "ended");
});

test("a ticket taken before a local or cross-tab signal is stale, and the answer it fenced adopts nothing", async () => {
  const { a, b } = twoTabs();
  await a.adopt(a.ticket(), BREE, S1);
  const before = a.ticket();
  a.invalidate();
  assert.equal(a.fresh(before), false);
  assert.equal(await a.adopt(before, BREE, S1), "stale");
  const ticket = a.ticket();
  // Another tab's signal raises the count even when the stored epoch is back where it was.
  b.invalidate();
  await b.retire();
  await b.adopt(b.ticket(), BREE, S1);
  assert.equal(a.fresh(ticket), false);
  assert.equal(await a.adopt(ticket, BREE, S1), "stale");
});

test("a sign-out that failed on the server publishes the same session again under a new mark, which ends every older tab's epoch", async () => {
  const { a, b, lost } = twoTabs();
  await a.adopt(a.ticket(), BREE, S1);
  await b.adopt(b.ticket(), BREE, S1);
  const older = a.mine();
  await b.retire();
  assert.equal(await b.adopt(b.ticket(), BREE, S1), "adopted");
  assert.notEqual(b.mine(), older);
  assert.equal(a.mine(), null);
  assert.deepEqual(lost.a, [{ why: "gone", local: false }]);
});

test("with no storage, a tab adopts nothing and keeps no epoch", async () => {
  const store = new DeviceStore({ storage: () => null, lock: new QueueLock().lock, mark: testMark });
  const keeper = new EpochKeeper({ store, post: () => undefined });
  assert.equal(await keeper.adopt(keeper.ticket(), BREE, S1), "unavailable");
  assert.equal(keeper.mine(), null);
});

test("a sign-in here after a 401 stops the old epoch's editors at once, and one whose epoch could not be adopted leaves nothing of the account before (M3D-SEC-01)", async () => {
  const { store, a, b, lost, storage } = twoTabs();
  await a.adopt(a.ticket(), BREE, S1);
  await b.adopt(b.ticket(), BREE, S1);
  const epoch = a.mine() ?? "";
  const guard: Guard = { account: BREE, page: PAGE, epoch, token: "t" };
  assert.equal((await store.claim(guard)).kind, "ok");
  assert.equal(await store.write(guard, { campaign: "33333333-3333-4333-8333-333333333333", title: "Saltmere", at: 1, ackRev: 0, pending: null, body: { type: "doc", content: [] }, newLinks: {}, props: null, kept: [], lines: [], stuck: null }), "ok");
  // Bree's session ended elsewhere (401), so the epoch stays. Then Corin signs in in tab A.
  a.forsake();
  assert.equal(a.mine(), null);
  assert.deepEqual(lost.a.at(-1), { why: "moved", local: true });
  // Corin's binding request fails, so no epoch of Corin's is adopted: Bree's epoch and copy go, and tab B hears.
  assert.equal(await a.leave(a.ticket(), CORIN), "left");
  assert.equal(store.epochRaw(), null);
  assert.equal(store.copies(BREE).length, 0);
  assert.equal(b.mine(), null);
  assert.deepEqual(lost.b.at(-1), { why: "gone", local: false });
  assert.equal(await store.write(guard, null), "ended");
  // The same account's sign-in keeps its copies: only another account's go.
  await a.adopt(a.ticket(), BREE, S2);
  const again: Guard = { ...guard, epoch: a.mine() ?? "" };
  assert.equal((await store.claim(again)).kind, "ok");
  assert.equal(await store.write(again, { campaign: "33333333-3333-4333-8333-333333333333", title: "Saltmere", at: 1, ackRev: 0, pending: null, body: { type: "doc", content: [] }, newLinks: {}, props: null, kept: [], lines: [], stuck: null }), "ok");
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  assert.equal(store.copies(BREE).length, 1);
  assert.ok(storage.items.has("hoard.epoch"));
});

const EDITS = { campaign: "33333333-3333-4333-8333-333333333333", title: "Saltmere", at: 1, ackRev: 0, pending: null, body: { type: "doc" as const, content: [] }, newLinks: {}, props: null, kept: [], lines: [], stuck: null };

test("a failed binding's cleanup deletes nothing once another tab's sign-in was adopted while it waited (M3D-SEC-07)", async () => {
  const { store, a, b } = twoTabs();
  // Tab A signs in as Corin and takes its ticket. While Corin's binding waits, tab B signs in as Esk and keeps a copy.
  a.forsake();
  const ticket = a.ticket();
  await b.adopt(b.ticket(), ESK, S2);
  const guard: Guard = { account: ESK, page: PAGE, epoch: b.mine() ?? "", token: "esk" };
  assert.equal((await store.claim(guard)).kind, "ok");
  assert.equal(await store.write(guard, EDITS), "ok");
  // Corin's binding fails: Esk's epoch and copy stay, and the tab reads the account again.
  assert.equal(await a.leave(ticket, CORIN), "stale");
  assert.equal(store.epochRaw(), b.mine());
  assert.equal(store.copies(ESK).length, 1);
});

test("a failed binding's cleanup deletes nothing once this tab began another sign-in, though the stored epoch is as it was (M3D-SEC-07)", async () => {
  const { store, a, b } = twoTabs();
  await b.adopt(b.ticket(), BREE, S1);
  const guard: Guard = { account: BREE, page: PAGE, epoch: b.mine() ?? "", token: "bree" };
  assert.equal((await store.claim(guard)).kind, "ok");
  assert.equal(await store.write(guard, EDITS), "ok");
  // Tab A signs in as Esk, then, while Esk's binding waits, begins another sign-in, which raises its count.
  a.forsake();
  const ticket = a.ticket();
  a.invalidate();
  assert.equal(await a.leave(ticket, ESK), "stale");
  assert.equal(store.epochRaw(), b.mine());
  assert.equal(store.copies(BREE).length, 1);
});

test("a failed binding's cleanup waiting for hoard.storage behind another tab's adoption deletes nothing (M3D-SEC-07)", async () => {
  const storage = new MemoryStorage();
  const store = new DeviceStore({ storage: () => storage, lock: new QueueLock({ later: true }).lock, mark: testMark });
  // No signal between the tabs yet: only the final check under the lock sees the adoption.
  const a = new EpochKeeper({ store, post: () => undefined });
  const b = new EpochKeeper({ store, post: () => undefined });
  a.forsake();
  const ticket = a.ticket();
  const adopting = b.adopt(b.ticket(), ESK, S2);
  const leaving = a.leave(ticket, CORIN);
  assert.equal(await adopting, "adopted");
  assert.equal(await leaving, "stale");
  assert.equal(store.epochRaw(), b.mine());
});

/*
 * A tab that holds no epoch, as before it adopts its own, hears another
 * tab's change take away the stored epoch it last read, so what it holds
 * for the device's sign-in goes with it, a name held before the adoption
 * included (M4-HELD-CROSS-TAB, D-261206-29).
 */

test("a tab that holds no epoch hears another tab's sign-out take the stored epoch away, once, though the server refused it and a new mark is stored at once (M4-HELD-CROSS-TAB)", async () => {
  const { a, b, lost } = twoTabs();
  await b.adopt(b.ticket(), BREE, S1);
  assert.deepEqual(lost.a, [], "an epoch stored where there was none takes nothing away");
  await b.retire();
  assert.deepEqual(lost.a, [{ why: "gone", local: false }]);
  // The refused sign-out publishes the same session again under a new mark, which takes nothing more away.
  assert.equal(await b.adopt(b.ticket(), BREE, S1), "adopted");
  assert.deepEqual(lost.a, [{ why: "gone", local: false }]);
  assert.equal(a.mine(), null);
});

test("a tab that starts with an epoch stored that it never adopts hears that epoch go (M4-HELD-CROSS-TAB)", async () => {
  const { store, b } = twoTabs();
  await b.adopt(b.ticket(), BREE, S1);
  const c = new EpochKeeper({ store, post: () => undefined });
  const lost: Lost[] = [];
  c.onLost((l) => lost.push(l));
  await b.retire();
  c.heard();
  assert.deepEqual(lost, [{ why: "gone", local: false }]);
});

test("a tab's own sign-in, while it waits for its epoch, hears nothing of another tab's adoption over the epoch it left, and hears that one's sign-out (M4-HELD-CROSS-TAB)", async () => {
  const { a, b, lost } = twoTabs();
  await b.adopt(b.ticket(), BREE, S1);
  a.forsake();
  // Another tab adopts the new sign-in's session first, as a tab that loads meanwhile does.
  await b.adopt(b.ticket(), CORIN, S2);
  assert.deepEqual(lost.a, [], "the epoch it left was not its own");
  await b.retire();
  assert.deepEqual(lost.a, [{ why: "gone", local: false }]);
});

test("a sign-in whose epoch could not be adopted hears another tab's sign-out of the same account's epoch it kept (M4-HELD-CROSS-TAB)", async () => {
  const { a, b, lost } = twoTabs();
  await b.adopt(b.ticket(), BREE, S1);
  a.forsake();
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  assert.equal(a.mine(), null);
  await b.retire();
  assert.deepEqual(lost.a, [{ why: "gone", local: false }]);
});

test("a tab that signed out, or whose adoption the device refused, hears nothing of a later sign-in in another tab (M4-HELD-CROSS-TAB)", async () => {
  const { storage, a, b, lost } = twoTabs();
  await a.adopt(a.ticket(), BREE, S1);
  await a.retire();
  await b.adopt(b.ticket(), CORIN, S2);
  assert.deepEqual(lost.a, [{ why: "gone", local: true }]);
  // A full device removes the stored epoch and refuses the new one: the tab knows none is stored.
  storage.full = true;
  assert.equal(await a.adopt(a.ticket(), ESK, S1), "unavailable");
  storage.full = false;
  await b.adopt(b.ticket(), CORIN, S2);
  assert.deepEqual(lost.a, [{ why: "gone", local: true }]);
});

test("a sign-in whose binding failed, keeping the same account's older epoch, hears nothing when another tab adopts its own new session, and a sign-out after (OPUS-1)", async () => {
  const { a, b, lost } = twoTabs();
  await b.adopt(b.ticket(), BREE, S1);
  // Tab A signs in as Bree again, under S2, and its binding fails: Bree's epoch for S1 stays.
  a.forsake();
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  // Tab B reads the account again and adopts the cookie's session, which is A's own.
  assert.equal(await b.adopt(b.ticket(), BREE, S2), "adopted");
  assert.deepEqual(lost.a, [], "no other sign-in took the device");
  await b.retire();
  assert.deepEqual(lost.a, [{ why: "gone", local: false }]);
});

test("a sign-in whose binding failed hears another account's sign-in replace the epoch it kept as moved (OPUS-3)", async () => {
  const { a, b, lost } = twoTabs();
  await b.adopt(b.ticket(), BREE, S1);
  a.forsake();
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  assert.equal(await b.adopt(b.ticket(), CORIN, S2), "adopted");
  assert.deepEqual(lost.a, [{ why: "moved", local: false }]);
});

test("a late signal after this tab's own sign-in never makes the epoch it left known again, so another tab's adoption of the new sign-in is no takeover (SOL-01)", async () => {
  const { a, b, lost } = twoTabs();
  await b.adopt(b.ticket(), BREE, S1);
  // Tab A signs in as Corin. A signal sent before it, as a storage event behind the channel's message, arrives after.
  a.forsake();
  a.heard();
  assert.equal(await b.adopt(b.ticket(), CORIN, S2), "adopted");
  assert.deepEqual(lost.a, [], "the new session is A's own sign-in's");
});

test("a refused sign-out in another tab heard only after its new mark is a loss, gone, not another sign-in, to a tab that holds the epoch and to one that holds none (M4-HELD-CROSS-TAB)", async () => {
  const storage = new MemoryStorage();
  const store = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  // Signals are delivered by hand here, so both reach the tabs only after the new mark.
  const a = new EpochKeeper({ store, post: () => undefined });
  const b = new EpochKeeper({ store, post: () => undefined });
  await a.adopt(a.ticket(), BREE, S1);
  await b.adopt(b.ticket(), BREE, S1);
  const c = new EpochKeeper({ store, post: () => undefined });
  const lost = { a: [] as Lost[], c: [] as Lost[] };
  a.onLost((l) => lost.a.push(l));
  c.onLost((l) => lost.c.push(l));
  await b.retire();
  assert.equal(await b.adopt(b.ticket(), BREE, S1), "adopted");
  a.heard();
  c.heard();
  a.heard();
  c.heard();
  assert.deepEqual(lost, { a: [{ why: "gone", local: false }], c: [{ why: "gone", local: false }] });
});

test("a tab that holds its epoch hears another tab's sign-in as the same account under a new session as moved, as milestone 3 had it", async () => {
  const { a, b, lost } = twoTabs();
  await a.adopt(a.ticket(), BREE, S1);
  await b.adopt(b.ticket(), BREE, S2);
  assert.deepEqual(lost.a, [{ why: "moved", local: false }]);
});

/** Two tabs whose signals are delivered by hand, as for a tab asleep across several changes. */
function sleepingTabs(): { storage: MemoryStorage; a: EpochKeeper; b: EpochKeeper; lost: Lost[] } {
  const storage = new MemoryStorage();
  const store = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const a = new EpochKeeper({ store, post: () => undefined });
  const b = new EpochKeeper({ store, post: () => undefined });
  const lost: Lost[] = [];
  a.onLost((l) => lost.push(l));
  return { storage, a, b, lost };
}

test("a tab with no epoch, asleep across another tab's sign-out and the same person's sign-in again, hears the sign-out when it wakes (SOL-02)", async () => {
  const { a, b, lost } = sleepingTabs();
  await b.adopt(b.ticket(), BREE, S1);
  // Tab A signs in as Bree, and its binding fails: it keeps Bree's epoch as the one it read.
  a.forsake();
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  await b.retire();
  assert.equal(await b.adopt(b.ticket(), BREE, S2), "adopted");
  a.heard();
  a.heard();
  assert.deepEqual(lost, [{ why: "gone", local: false }]);
});

test("a tab with no epoch hears a refused sign-out late, after its new mark took this tab's own session, as gone (OPUS-4)", async () => {
  const { a, b, lost } = sleepingTabs();
  await b.adopt(b.ticket(), BREE, S1);
  a.forsake();
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  // B's sign-out is refused, and its new mark adopts the cookie's session, which A's sign-in put there.
  await b.retire();
  assert.equal(await b.adopt(b.ticket(), BREE, S2), "adopted");
  a.heard();
  assert.deepEqual(lost, [{ why: "gone", local: false }]);
});

test("a tab that holds its epoch, asleep across a sign-out and the same account's sign-in again, hears gone, not another sign-in (SOL-02)", async () => {
  const { a, b, lost } = sleepingTabs();
  await a.adopt(a.ticket(), BREE, S1);
  await b.adopt(b.ticket(), BREE, S1);
  await b.retire();
  await b.adopt(b.ticket(), BREE, S2);
  a.heard();
  assert.deepEqual(lost, [{ why: "gone", local: false }]);
});

test("an empty slot no sign-out made, as a full device's refusal, takes nothing from a tab with no epoch, and a sign-out after still does (SOL-02)", async () => {
  const { storage, a, b, lost } = sleepingTabs();
  await b.adopt(b.ticket(), BREE, S1);
  a.forsake();
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  storage.full = true;
  assert.equal(await b.adopt(b.ticket(), BREE, S2), "unavailable");
  a.heard();
  assert.deepEqual(lost, [], "the same account's own sign-in could not store its epoch");
  storage.full = false;
  await b.retire();
  a.heard();
  assert.deepEqual(lost, [{ why: "gone", local: false }]);
});

test("a tab that starts after an earlier sign-out reads the end mark as it starts, and an unended change takes nothing from it (SOL-02)", async () => {
  const storage = new MemoryStorage();
  const store = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const b = new EpochKeeper({ store, post: () => undefined });
  await b.adopt(b.ticket(), BREE, S1);
  await b.retire();
  await b.adopt(b.ticket(), BREE, S1);
  const c = new EpochKeeper({ store, post: () => undefined });
  const lost: Lost[] = [];
  c.onLost((l) => lost.push(l));
  await b.adopt(b.ticket(), BREE, S2);
  c.heard();
  assert.deepEqual(lost, []);
});

test("a sign-out in another tab between this tab's two reads of storage is still heard, once, at the next signal (SOL-03)", async () => {
  const { storage, a, b, lost } = sleepingTabs();
  await b.adopt(b.ticket(), BREE, S1);
  a.forsake();
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  // B retires the epoch between A's first and second read, as another process may at any moment.
  let reads = 0;
  storage.between = () => {
    if (++reads !== 2) return;
    storage.between = null;
    void b.retire();
  };
  a.heard();
  a.heard();
  a.heard();
  assert.deepEqual(lost, [{ why: "gone", local: false }]);
});

test("a sign-out whose mark the device refused, with no mark before, is heard as gone by a tab with no epoch, at once or after storage recovers and another sign-in (SOL-04)", async () => {
  for (const after of ["at once", "after a sign-in"] as const) {
    const { storage, a, b, lost } = sleepingTabs();
    // An epoch an older build stored, with no end mark on the device yet.
    storage.items.set("hoard.epoch", JSON.stringify({ account: BREE, session: S1, mark: "older build" }));
    a.forsake();
    assert.equal(await a.leave(a.ticket(), BREE), "left");
    storage.full = true;
    await b.retire();
    storage.full = false;
    if (after === "after a sign-in") assert.equal(await b.adopt(b.ticket(), BREE, S2), "adopted");
    a.heard();
    a.heard();
    assert.deepEqual(lost, [{ why: "gone", local: false }], after);
  }
});

/** Runs `write` once, just before the `read`th read of storage from here on. */
function before(storage: MemoryStorage, read: number, write: () => void): void {
  let reads = 0;
  storage.between = () => {
    if (++reads !== read) return;
    storage.between = null;
    write();
  };
}

test("a sign-out and the same account's sign-in again, both between this tab's two reads, are still heard as gone (SOL-03)", async () => {
  const { storage, a, b, lost } = sleepingTabs();
  await b.adopt(b.ticket(), BREE, S1);
  a.forsake();
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  before(storage, 2, () => {
    // Both land at once: the lock runs each write as it is asked for, before the reader goes on.
    void b.retire();
    void b.adopt(b.ticket(), BREE, S2);
  });
  a.heard();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  a.heard();
  a.heard();
  assert.deepEqual(lost, [{ why: "gone", local: false }]);
});

test("another account's sign-in between this tab's two reads is heard as moved (OPUS-8)", async () => {
  const { storage, a, b, lost } = sleepingTabs();
  await b.adopt(b.ticket(), BREE, S1);
  a.forsake();
  assert.equal(await a.leave(a.ticket(), BREE), "left");
  before(storage, 2, () => {
    void b.adopt(b.ticket(), CORIN, S2);
  });
  a.heard();
  await new Promise((resolve) => setImmediate(resolve));
  a.heard();
  a.heard();
  assert.deepEqual(lost, [{ why: "moved", local: false }]);
});

test("a tab that starts while another signs out and in again between its two reads hears the sign-out (SOL-03)", async () => {
  const storage = new MemoryStorage();
  const store = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const b = new EpochKeeper({ store, post: () => undefined });
  await b.adopt(b.ticket(), BREE, S1);
  before(storage, 2, () => {
    // Both land at once: the lock runs each write as it is asked for, before the reader goes on.
    void b.retire();
    void b.adopt(b.ticket(), BREE, S2);
  });
  const c = new EpochKeeper({ store, post: () => undefined });
  await new Promise((resolve) => setImmediate(resolve));
  const lost: Lost[] = [];
  c.onLost((l) => lost.push(l));
  c.heard();
  c.heard();
  assert.deepEqual(lost, [{ why: "gone", local: false }]);
});

test("a sign-out in another tab just after this tab's own cleanup kept the epoch is heard, though this tab never read storage between (SOL-03)", async () => {
  const { a, b, lost } = sleepingTabs();
  await b.adopt(b.ticket(), BREE, S1);
  a.forsake();
  const leaving = a.leave(a.ticket(), BREE);
  // B's sign-out lands after A's cleanup under the lock and before A goes on.
  const retiring = b.retire();
  assert.equal(await leaving, "left");
  await retiring;
  a.heard();
  a.heard();
  assert.deepEqual(lost, [{ why: "gone", local: false }]);
});

/** A tab that counts the ends it hears of, and one that makes them, whose signals reach the first only while it is `awake`. */
function watcher(): { store: DeviceStore; tab: EpochKeeper; other: EpochKeeper; state: { awake: boolean; ends: number } } {
  const store = new DeviceStore({ storage: ((storage) => () => storage)(new MemoryStorage()), lock: new QueueLock().lock, mark: testMark });
  const state = { awake: true, ends: 0 };
  const tab = new EpochKeeper({ store, post: () => undefined });
  tab.onEnded(() => state.ends++);
  const other = new EpochKeeper({
    store,
    post: (first) => {
      if (state.awake) tab.heard(first);
    },
  });
  return { store, tab, other, state };
}

test("a tab hears once of each sign-in another tab ends, whether or not it read one, and never of one that begins (SSO-08)", async () => {
  const { store, tab, other, state } = watcher();
  const steps: Array<[string, () => Promise<unknown>, number]> = [
    ["the first sign-in of all, which writes the first mark", () => other.adopt(other.ticket(), BREE, S1), 0],
    ["the same account's new session", () => other.adopt(other.ticket(), BREE, S2), 0],
    ["a sign-out", () => other.retire(), 1],
    ["the next sign-in", () => other.adopt(other.ticket(), CORIN, S1), 0],
    ["another account's over it", () => other.adopt(other.ticket(), ESK, S2), 1],
    ["a failed binding that ends that one", () => other.leave(other.ticket(), BREE), 1],
    ["this tab's own sign-out", () => tab.retire(), 0],
  ];
  for (const [what, run, ends] of steps) {
    state.ends = 0;
    await run();
    // By the channel, and again by storage.
    tab.heard();
    assert.equal(state.ends, ends, what);
  }
  assert.notEqual(store.endedRaw(), null);
});

test("a message that comes before storage shows its change ends nothing at the device's first sign-in, and a sign-out is heard however late storage shows it", async () => {
  for (const refused of [false, true]) {
    const [stored, shown] = [new MemoryStorage(), new MemoryStorage()];
    const lock = new QueueLock().lock;
    const tab = new EpochKeeper({ store: new DeviceStore({ storage: () => shown, lock, mark: testMark }), post: () => undefined });
    const other = new EpochKeeper({ store: new DeviceStore({ storage: () => stored, lock, mark: testMark }), post: (first) => tab.heard(first) });
    /** The other tab's writes reach this one, one at a time as they were made, each with its `storage` event. */
    const lands = (keys: string[]) => {
      for (const key of keys) {
        const value = stored.items.get(key);
        if (value === undefined) shown.items.delete(key);
        else shown.items.set(key, value);
        tab.heard();
      }
    };
    let ends = 0;
    tab.onEnded(() => ends++);
    await other.adopt(other.ticket(), BREE, S1);
    lands(["hoard.ended", "hoard.epoch"]);
    assert.equal(ends, 0, "a sign-in ends nothing");
    stored.full = refused;
    await other.retire();
    assert.equal(ends, 0, "storage shows the sign-in still");
    lands(["hoard.epoch", "hoard.ended"]);
    assert.equal(ends, 1, refused ? "a sign-out whose mark the device refused" : "a sign-out");
  }
});

test("only a tab that has read neither a mark nor an epoch waits for a first sign-in's mark, and to any other an empty storage is a sign-out", async () => {
  for (const [had, ends] of [["nothing", 0], ["a mark", 1], ["an epoch without a mark", 1], ["the epoch it holds, without a mark", 1]] as const) {
    const storage = new MemoryStorage();
    const store = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
    const other = new EpochKeeper({ store, post: () => undefined });
    if (had !== "nothing") await other.adopt(other.ticket(), BREE, S1);
    if (had === "a mark") await other.retire();
    else storage.items.delete("hoard.ended");
    const tab = new EpochKeeper({ store, post: () => undefined });
    if (had === "the epoch it holds, without a mark") assert.equal(await tab.adopt(tab.ticket(), BREE, S1), "adopted");
    assert.equal(store.endedRaw() === null, had !== "a mark", had);
    let heard = 0;
    tab.onEnded(() => heard++);
    storage.items.clear();
    tab.heard(true);
    assert.equal(heard, ends, had);
  }
});

test("a sign-out whose message is handled only after `Clear-Site-Data` emptied storage is still heard, whatever the tab had read", async () => {
  for (const had of ["the epoch it adopted", "the epoch it met", "the sign-in alone", "nothing"]) {
    const storage = new MemoryStorage();
    const store = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
    const waiting: boolean[] = [];
    const tab = new EpochKeeper({ store, post: () => undefined });
    const other = new EpochKeeper({ store, post: (first) => waiting.push(first) });
    const lost: Lost[] = [];
    let ends = 0;
    tab.onLost((l) => lost.push(l));
    tab.onEnded(() => ends++);
    await other.adopt(other.ticket(), BREE, S1);
    if (had !== "nothing") tab.heard(waiting.shift());
    if (had === "the epoch it adopted") assert.equal(await tab.adopt(tab.ticket(), BREE, S1), "adopted");
    if (had === "the epoch it met") assert.equal(await tab.leave(tab.ticket(), BREE), "left");
    await other.retire();
    // The server's answer clears storage, which no tab hears of, and the tab that signed out closes before it writes its mark again.
    storage.items.clear();
    while (waiting.length > 0) tab.heard(waiting.shift());
    assert.equal(ends, 1, had);
    assert.deepEqual(lost, had === "nothing" ? [] : [{ why: "gone", local: false }], had);
    assert.equal(tab.mine(), null);
  }
});

test("a tab that slept through a sign-in and its end hears of it as it shows again, and a look at another tab costs its requests nothing (SSO-08)", async () => {
  for (const then of ["nobody", "the same person again", "somebody else"]) {
    const { tab, other, state } = watcher();
    state.awake = false;
    const ticket = tab.ticket();
    tab.woken();
    assert.deepEqual([tab.fresh(ticket), state.ends], [true, 0]);
    await other.adopt(other.ticket(), BREE, S1);
    if (then === "nobody") {
      tab.woken();
      assert.equal(state.ends, 0, "the first sign-in on the device ends nothing");
    }
    await other.retire();
    if (then !== "nobody") await other.adopt(other.ticket(), then === "somebody else" ? CORIN : BREE, S2);
    tab.woken();
    tab.woken();
    assert.equal(state.ends, 1, then);
  }
});

test("an end that left no moved mark is heard too: on a device that refuses every mark, and of an epoch that is gone from storage (SSO-08)", async () => {
  const { storage, a, b } = twoTabs();
  let ends = 0;
  a.onEnded(() => ends++);
  storage.full = true;
  await b.retire();
  assert.equal(ends, 1);
  storage.full = false;
  await b.retire();
  ends = 0;
  await a.adopt(a.ticket(), BREE, S1);
  storage.removeItem("hoard.epoch");
  a.heard();
  assert.equal(ends, 1);
});

test("a mark says that a sign-in ended unless it is the first one's own", async () => {
  const { store, other } = watcher();
  await other.adopt(other.ticket(), BREE, S1);
  const first = store.endedRaw();
  await other.retire();
  const second = store.endedRaw();
  const read = [null, first, second];
  assert.equal(new Set(read).size, 3);
  assert.deepEqual(
    read.map((before) => read.map((now) => endedBetween(before, now))),
    [
      [false, false, true],
      [true, false, true],
      [true, true, false],
    ],
  );
});
