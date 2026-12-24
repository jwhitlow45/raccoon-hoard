import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { OTHER_NAMES, PAGE_TYPE_KEYS, PAGE_TYPES } from "#shared/pageTypes.ts";
import { copyKey, DeviceStore, EPOCH_KEY, MAX_COPIES, MAX_KEPT, parseEpoch, parseRecord, type Edits, type Guard, type StorageLock } from "./deviceStore.ts";
import { holdsAsync, MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { withoutEdits, type Typed } from "./typedEdits.ts";

/*
 * The device's store of the sign-in epoch and the copies of unsaved edits
 * (docs/design/m3-pages.md, section 5.6, section 12's Device copies row):
 * the ticket that fences adopting a session, the holder token, the
 * 20-page bound, a refused `setItem()`, and every final check run with its
 * write under `hoard.storage` (M3-ASTRA-16).
 */

const BREE = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
const CORIN = "0b5c2a91-3f6e-4d1a-8c7b-2f4e6a9d1b02";
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const S3 = "66666666-6666-4666-8666-666666666666";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
const OTHER_CAMPAIGN = "44444444-4444-4444-8444-444444444444";

function page(n: number): string {
  return `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`;
}

function device(lock: StorageLock = new QueueLock().lock): { storage: MemoryStorage; store: DeviceStore } {
  const storage = new MemoryStorage();
  return { storage, store: new DeviceStore({ storage: () => storage, lock, mark: testMark }) };
}

function edits(text: string, campaign = CAMPAIGN): Edits {
  return {
    campaign,
    title: "Saltmere",
    at: 1,
    ackRev: 0,
    pending: null,
    body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
    newLinks: {},
    props: null,
    kept: [],
    lines: [],
    stuck: null,
  };
}

/** Takes the page as a tab does with its lock, then writes `e`: only a claim makes a record (M3D-ASTRA-01). */
async function held(store: DeviceStore, guard: Guard, e: Edits | null): Promise<string> {
  assert.equal((await store.claim(guard)).kind, "ok");
  return store.write(guard, e);
}

async function signIn(store: DeviceStore, account: string, session: string): Promise<string> {
  const adopted = await store.adopt({ stored: store.epochRaw(), count: 0 }, account, session, () => true);
  assert.equal(adopted.kind, "adopted");
  return adopted.kind === "adopted" ? adopted.epoch : "";
}

test("a session is adopted into an empty slot with a mark, and adopted as stored by a tab of the same session", async () => {
  const { store } = device();
  const ticket = { stored: null, count: 0 };
  const first = await store.adopt(ticket, BREE, S1, () => true);
  assert.equal(first.kind, "adopted");
  const stored = store.epochRaw();
  assert.deepEqual(parseEpoch(stored), { account: BREE, session: S1, mark: parseEpoch(stored)?.mark });
  const again = await store.adopt({ stored, count: 0 }, BREE, S1, () => true);
  assert.deepEqual(again, { kind: "adopted", epoch: stored, changed: false });
});

test("an answer whose ticket no longer matches is stale, by the stored epoch or by the tab's count, and writes nothing (SEC-08)", async () => {
  const { store } = device();
  const ticket = { stored: store.epochRaw(), count: 0 };
  await signIn(store, CORIN, S2);
  const after = store.epochRaw();
  assert.deepEqual(await store.adopt(ticket, BREE, S1, () => true), { kind: "stale" });
  assert.equal(store.epochRaw(), after);
  assert.deepEqual(await store.adopt({ stored: after, count: 0 }, BREE, S1, () => false), { kind: "stale" });
  assert.equal(store.epochRaw(), after);
});

test("a delayed account read across a sign-out and a sign-in, or a sign-out that failed on the server, never publishes the old epoch again (SEC-08, SEC-12)", async () => {
  for (const later of ["same account", "other account", "failed sign-out"] as const) {
    const { store } = device();
    await signIn(store, BREE, S1);
    const old = store.epochRaw();
    // A tab starts and asks who it is, and its answer, naming S1, is late.
    const ticket = { stored: old, count: 0 };
    await store.retire();
    if (later === "same account") await signIn(store, BREE, S2);
    if (later === "other account") await signIn(store, CORIN, S2);
    // A sign-out the server refused leaves S1 live, and the tab that asked publishes it again under a new mark.
    if (later === "failed sign-out") await signIn(store, BREE, S1);
    const now = store.epochRaw();
    assert.notEqual(now, old, later);
    assert.deepEqual(await store.adopt(ticket, BREE, S1, () => true), { kind: "stale" }, later);
    assert.equal(store.epochRaw(), now, later);
  }
});

test("a new epoch for another account deletes every other account's copies, and one for the same account keeps them", async () => {
  const { store, storage } = device();
  const bree = await signIn(store, BREE, S1);
  assert.equal(await held(store, { account: BREE, page: page(1), epoch: bree, token: "t" }, edits("kept")), "ok");
  await signIn(store, BREE, S2);
  assert.ok(storage.items.has(copyKey(BREE, page(1))));
  await signIn(store, CORIN, S2);
  assert.equal(storage.items.has(copyKey(BREE, page(1))), false);
});

test("a sign-in as another account on a device that refuses its epoch still ends the old one and deletes its copies", async () => {
  const { store, storage } = device();
  const bree = await signIn(store, BREE, S1);
  assert.equal(await held(store, { account: BREE, page: page(1), epoch: bree, token: "t" }, edits("Bree's")), "ok");
  storage.full = true;
  assert.deepEqual(await store.adopt({ stored: bree, count: 0 }, CORIN, S2, () => true), { kind: "unavailable", changed: true });
  // No epoch stands, so Bree's tabs write nothing more, and nothing of Bree's waits for Corin's tabs to send.
  assert.equal(store.epochRaw(), null);
  assert.equal(storage.items.has(copyKey(BREE, page(1))), false);
  assert.equal(await store.write({ account: BREE, page: page(1), epoch: bree, token: "t" }, edits("late")), "ended");
});

test("sign-out removes the epoch, then every copy of every account", async () => {
  const { store, storage } = device();
  const epoch = await signIn(store, BREE, S1);
  await held(store, { account: BREE, page: page(1), epoch, token: "t" }, edits("a"));
  storage.items.set(copyKey(CORIN, page(2)), storage.items.get(copyKey(BREE, page(1))) ?? "");
  storage.items.set("hoard.lastCampaign", CAMPAIGN);
  await store.retire();
  // Only the end mark is written back, a random value that names no one (M4-HELD-CROSS-TAB).
  assert.deepEqual([...storage.items.keys()].sort(), ["hoard.ended", "hoard.lastCampaign"]);
  assert.equal(JSON.stringify(storage.items.get("hoard.ended")).includes(BREE), false);
});

test("the end mark moves at every sign-out, refused or not, at a sign-in that ends another account's epoch or finds no mark, and at no other write (M4-HELD-CROSS-TAB, SOL-02, SOL-04)", async () => {
  const { store } = device();
  const marks = [store.endedRaw()];
  const moved = () => {
    const now = store.endedRaw();
    const changed = now !== marks.at(-1);
    marks.push(now);
    return changed;
  };
  await signIn(store, BREE, S1);
  assert.equal(moved(), true, "a first sign-in finds no mark, which a refused one may have left, and writes one");
  await signIn(store, BREE, S2);
  assert.equal(moved(), false, "the same account's other session may be this sign-in's own");
  await store.retire();
  assert.equal(moved(), true, "a sign-out");
  await store.retire();
  assert.equal(moved(), true, "a sign-out with nothing stored, as after Clear-Site-Data");
  await signIn(store, BREE, S1);
  assert.equal(moved(), false);
  await signIn(store, CORIN, S2);
  assert.equal(moved(), true, "another account's sign-in");
  assert.equal(await store.leave({ stored: store.epochRaw(), count: 0 }, CORIN, () => true), false);
  assert.equal(moved(), false, "a failed binding that keeps its own account's epoch");
  assert.equal(await store.leave({ stored: store.epochRaw(), count: 0 }, BREE, () => true), true);
  assert.equal(moved(), true, "a failed binding that removes another account's epoch");
});

test("a sign-out on a device that refuses every write still moves the end mark, by removing it", async () => {
  const { store, storage } = device();
  await signIn(store, BREE, S1);
  await store.retire();
  const before = store.endedRaw();
  assert.notEqual(before, null);
  storage.full = true;
  await store.retire();
  assert.equal(store.endedRaw(), null);
});

test("a sign-out whose mark a device refused before any mark existed leaves an empty slot with no mark, and the next sign-in into that slot writes one (SOL-04)", async () => {
  const { store, storage } = device();
  storage.items.set(EPOCH_KEY, JSON.stringify({ account: BREE, session: S1, mark: "older build" }));
  storage.full = true;
  await store.retire();
  assert.equal(store.epochRaw(), null);
  assert.equal(store.endedRaw(), null);
  storage.full = false;
  await signIn(store, BREE, S2);
  assert.notEqual(store.endedRaw(), null);
});

test("a write checks the epoch it started under and the holder token, under the lock", async () => {
  const { store } = device();
  const epoch = await signIn(store, BREE, S1);
  const a: Guard = { account: BREE, page: page(1), epoch, token: "tab-a" };
  const b: Guard = { ...a, token: "tab-b" };
  assert.equal(await held(store, a, edits("a")), "ok");
  // Tab B takes the page's lock and writes its token: tab A, frozen with a write queued, writes nothing when it resumes (OPUS-29).
  assert.equal((await store.claim(b)).kind, "ok");
  assert.equal(await store.write(a, edits("late")), "taken");
  assert.equal(await store.discard(a), "taken");
  assert.equal(await store.release(a), "taken");
  assert.equal(store.record(BREE, page(1))?.edits?.body?.content?.length, 1);
  assert.equal(JSON.stringify(store.record(BREE, page(1))?.edits?.body).includes("late"), false);
  // A later sign-in of the same account ends every writer of the older epoch.
  await signIn(store, BREE, S2);
  assert.equal(await store.write(b, edits("b")), "ended");
  assert.equal((await store.claim(b)).kind, "ended");
});

test("a write the device refuses leaves the copy as it was", async () => {
  const { store, storage } = device();
  const epoch = await signIn(store, BREE, S1);
  const guard: Guard = { account: BREE, page: page(1), epoch, token: "t" };
  await held(store, guard, edits("older"));
  const before = storage.items.get(copyKey(BREE, page(1)));
  storage.full = true;
  assert.equal(await store.write(guard, edits("newer")), "refused");
  assert.equal(storage.items.get(copyKey(BREE, page(1))), before);
});

test("at most 20 pages keep copies: a 21st is refused, while a page already kept and a copy with nothing in it still write", async () => {
  const { store } = device();
  const epoch = await signIn(store, BREE, S1);
  for (let n = 1; n <= MAX_COPIES; n++) assert.equal(await held(store, { account: BREE, page: page(n), epoch, token: "t" }, edits(`p${n}`)), "ok");
  const next: Guard = { account: BREE, page: page(MAX_COPIES + 1), epoch, token: "t" };
  assert.equal(await held(store, next, edits("21st")), "full");
  assert.equal(await store.write(next, null), "ok");
  assert.equal(await store.write({ account: BREE, page: page(1), epoch, token: "t" }, edits("again")), "ok");
  assert.equal(store.copies(BREE).length, MAX_COPIES);
});

test("a write whose record would not read back as one, as eleven Other names, is refused and leaves the older copy as it was (M3D-SEC-14)", async () => {
  const { store } = device();
  const epoch = await signIn(store, BREE, S1);
  const guard: Guard = { account: BREE, page: page(1), epoch, token: "t" };
  assert.equal(await held(store, guard, edits("older")), "ok");
  const eleven = Array.from({ length: 11 }, (_, i) => `Name ${i + 1}`);
  assert.equal(await store.write(guard, { ...edits("newer"), props: { otherNames: eleven } }), "refused");
  assert.equal(JSON.stringify(store.record(BREE, page(1))?.edits?.body).includes("older"), true, "the older copy stays, readable");
});

test("an edit made in a page screen that keeps no copy takes the older ones of its key out of the copy another hold keeps, submitted or as typed, under the epoch it began under (M3D-R4-OPUS-2, TYP-OPUS-8)", async () => {
  const { store } = device();
  const epoch = await signIn(store, BREE, S1);
  const guard: Guard = { account: BREE, page: page(1), epoch, token: "sender" };
  const at = (n: number) => ({ id: `edit ${n}`, at: n });
  const props = { title: "Older", sawAlias: true, base: { title: ["Saltmere"] }, fields: { class: "F1", status: "alive" }, typed: { title: at(1), class: at(5), status: at(1) } };
  const drafts = { fields: { title: "Older still", played_by: "Ash" }, sawAlias: true, base: { title: ["Saltmere"] }, name: "Mira", typed: { title: at(2), played_by: at(3) } };
  assert.equal(await held(store, guard, { ...edits("a"), props, drafts }), "ok");
  await store.strip(BREE, "another epoch", page(1), { title: at(4) });
  assert.deepEqual(store.record(BREE, page(1))?.edits?.props, props, "nothing goes under another epoch");
  await store.strip(BREE, epoch, page(1), { title: at(4), class: at(4), played_by: at(4) });
  assert.deepEqual(store.record(BREE, page(1))?.edits?.props, { fields: { class: "F1", status: "alive" }, typed: { class: at(5), status: at(1) } }, "a later one stays");
  assert.deepEqual(store.record(BREE, page(1))?.edits?.drafts, { name: "Mira" });
  assert.equal(store.record(BREE, page(1))?.holder, "sender", "the copy stays the holder's");
});

test("an edit stored without the copy goes from it, submitted or as typed, and another edit of the same key stays though it says the same, under the epoch it began under (TWS-04)", async () => {
  const { store } = device();
  const epoch = await signIn(store, BREE, S1);
  const guard: Guard = { account: BREE, page: page(1), epoch, token: "t" };
  const at = (n: number) => ({ id: `edit ${n}`, at: n });
  const props = { title: "Birch", fields: { class: "F1" }, typed: { title: at(1), class: at(2) } };
  const drafts = { fields: { title: " Birch ", class: "007", played_by: "Ash" }, sawAlias: true, typed: { title: at(3), class: at(4), played_by: at(5) } };
  assert.equal(await held(store, guard, { ...edits("a"), props, drafts }), "ok");
  const stored = (typed: Typed, under = epoch) => store.amend(BREE, under, page(1), (kept) => withoutEdits(kept, typed));
  const now = () => store.record(BREE, page(1))?.edits;
  await stored({ title: at(1) }, "another epoch");
  await stored({ class: at(6) });
  assert.deepEqual([now()?.props, now()?.drafts], [props, drafts]);
  await stored({ title: at(1) });
  assert.deepEqual([now()?.props, now()?.drafts], [{ fields: { class: "F1" }, typed: { class: at(2) } }, drafts]);
  await stored({ class: at(4) });
  assert.deepEqual(now()?.drafts, { fields: { title: " Birch ", played_by: "Ash" }, sawAlias: true, typed: { title: at(3), played_by: at(5) } });
  // One written before copies kept edits is no edit's own.
  assert.equal(await store.write(guard, { ...edits("a"), props: { title: "Birch" } }), "ok");
  await stored({ title: at(1) });
  assert.deepEqual(now()?.props, { title: "Birch" });
});

test("the holder's read under the lock answers its edits, and why not once another tab holds the page or the sign-in ended (M3D-SEC-16)", async () => {
  const { store } = device();
  const epoch = await signIn(store, BREE, S1);
  const guard: Guard = { account: BREE, page: page(1), epoch, token: "sender" };
  assert.deepEqual(await store.read(guard), { kind: "gone" });
  assert.equal(await held(store, guard, { ...edits("a"), props: { title: "Older" } }), "ok");
  const read = await store.read(guard);
  assert.equal(read.kind === "ok" && read.edits?.props?.title, "Older");
  assert.deepEqual(await store.read({ ...guard, token: "another tab" }), { kind: "taken" });
  assert.deepEqual(await store.read({ ...guard, epoch: "another epoch" }), { kind: "ended" });
});

test("a holder that lets go removes a record with no edits and keeps one with edits", async () => {
  const { store, storage } = device();
  const epoch = await signIn(store, BREE, S1);
  const guard: Guard = { account: BREE, page: page(1), epoch, token: "t" };
  await store.claim(guard);
  assert.equal(parseRecord(storage.items.get(copyKey(BREE, page(1))) ?? null)?.holder, "t");
  assert.equal(await store.release(guard), "ok");
  assert.equal(storage.items.has(copyKey(BREE, page(1))), false);
  // Gone, the record is made again only by a claim, as the page's lock taken again does.
  assert.equal(await store.write(guard, edits("a")), "gone");
  assert.equal(await held(store, guard, edits("a")), "ok");
  await store.release(guard);
  assert.equal(store.copies(BREE).length, 1);
});

test("a holder whose record went, by another tab's release, a discard or a 404, makes nothing again: its writes answer gone, so its page reads itself (M3D-ASTRA-01, M3D-R4-OPUS-3)", async () => {
  for (const gone of ["release", "discard", "page 404", "campaign 404"] as const) {
    const { store, storage } = device();
    const epoch = await signIn(store, BREE, S1);
    const a: Guard = { account: BREE, page: page(1), epoch, token: "tab-a" };
    const b: Guard = { ...a, token: "tab-b" };
    assert.equal(await held(store, a, edits("a")), "ok", gone);
    if (gone === "release" || gone === "discard") {
      // Tab B takes the page from frozen tab A, saves what it held and lets go, or discards it.
      assert.equal(await held(store, b, null), "ok", gone);
      assert.equal(gone === "release" ? await store.release(b) : await store.discard(b), "ok", gone);
    } else {
      await store.forget(BREE, epoch, gone === "page 404" ? { page: page(1) } : { campaign: CAMPAIGN });
    }
    assert.equal(storage.items.has(copyKey(BREE, page(1))), false, gone);
    // Tab A resumes with a write queued: it answers gone, which ends its editor, and nothing comes back.
    assert.equal(await store.write(a, edits("stale")), "gone", gone);
    assert.equal(await store.discard(a), "taken", gone);
    assert.equal(storage.items.has(copyKey(BREE, page(1))), false, gone);
  }
});

test("a guard of one account writes nothing under another account's epoch (M3D-SEC-01)", async () => {
  const { store } = device();
  const corin = await signIn(store, CORIN, S2);
  const guard: Guard = { account: BREE, page: page(1), epoch: corin, token: "t" };
  assert.equal((await store.claim(guard)).kind, "ended");
  assert.equal(await store.write(guard, edits("Bree's")), "ended");
  assert.equal(store.copies(BREE).length, 0);
});

test("a page or campaign answered 404 takes its copies, whoever holds them", async () => {
  const { store } = device();
  const epoch = await signIn(store, BREE, S1);
  await held(store, { account: BREE, page: page(1), epoch, token: "a" }, edits("a"));
  await held(store, { account: BREE, page: page(2), epoch, token: "b" }, edits("b"));
  await held(store, { account: BREE, page: page(3), epoch, token: "c" }, edits("c", OTHER_CAMPAIGN));
  await store.forget(BREE, epoch, { page: page(1) });
  assert.deepEqual(
    store.copies(BREE).map((c) => c.page),
    [page(2), page(3)],
  );
  await store.forget(BREE, epoch, { campaign: CAMPAIGN });
  assert.deepEqual(
    store.copies(BREE).map((c) => c.page),
    [page(3)],
  );
});

test("a 404 answered under an epoch that a failed sign-out published again under a new mark deletes nothing kept since (M3D-ASTRA-18)", async () => {
  const { store } = device();
  const before = await signIn(store, BREE, S1);
  // The sign-out's request fails: the same account and session come back under a new mark, and a copy is kept.
  await store.retire();
  const after = await signIn(store, BREE, S1);
  assert.notEqual(after, before);
  await held(store, { account: BREE, page: page(1), epoch: after, token: "a" }, edits("kept since"));
  assert.equal(await store.forget(BREE, before, { page: page(1) }), false);
  assert.equal(await store.forget(BREE, before, { campaign: CAMPAIGN }), false);
  assert.deepEqual(
    store.copies(BREE).map((c) => c.page),
    [page(1)],
  );
  assert.equal(await store.forget(BREE, after, { page: page(1) }), true, "the epoch that kept it deletes it");
});

test("a take-up whose hold of the page went while it waited for hoard.storage writes nothing over the tab that took it (M3D-ASTRA-17)", async () => {
  const { store } = device(new QueueLock({ later: true }).lock);
  const epoch = await signIn(store, BREE, S1);
  let holds = true;
  // Tab A asks to take the copy up. Before hoard.storage is granted, tab B takes the page and its copy.
  const taking = store.claim({ account: BREE, page: page(1), epoch, token: "a" }, () => holds);
  holds = false;
  const b: Guard = { account: BREE, page: page(1), epoch, token: "b" };
  const taken = store.claim(b);
  assert.deepEqual(await taking, { kind: "lost" });
  assert.equal((await taken).kind, "ok");
  assert.equal(await store.write(b, edits("B's")), "ok");
  assert.equal(store.record(BREE, page(1))?.holder, "b");
});

test("a copy's bound of kept values holds the title, ten Other names to add and ten to remove, and every field of every page type (M3D-ASTRA-19, M3D-R4-OPUS-4)", () => {
  const fields = new Set(PAGE_TYPE_KEYS.flatMap((type) => PAGE_TYPES[type].fields.map((f) => f.key)).filter((key) => key !== OTHER_NAMES));
  assert.ok(MAX_KEPT >= 1 + 20 + fields.size, `MAX_KEPT is ${MAX_KEPT}, and a page can keep ${1 + 20 + fields.size} values apart`);
});

test("anything else written where a copy or the epoch belongs counts as none", () => {
  for (const raw of ["", "{", "null", "[]", '{"v":2,"holder":"t","edits":null}', '{"v":1,"holder":"","edits":null}', '{"v":1,"holder":"t","edits":{"campaign":"x"}}']) assert.equal(parseRecord(raw), null, raw);
  for (const raw of ["", "{}", '{"account":"x","session":"y","mark":"z"}']) assert.equal(parseEpoch(raw), null, raw);
  const { storage, store } = device();
  storage.items.set(EPOCH_KEY, "not json");
  assert.equal(parseEpoch(store.epochRaw()), null);
});

/*
 * Every final check of a token or a ticket runs with its write under
 * `hoard.storage` (M3-ASTRA-16). Another tab acts at a random point where
 * this tab touches the storage, as a tab in another process can, but it
 * too takes the lock, so none of its acts lands between this tab's check
 * and its write. Each of this tab's writes is checked as it lands: a copy
 * written only while this tab holds the page under the epoch it started
 * under, and an epoch only over the one its ticket saw, which the same
 * locked run removes first. With the lock taken away, the property fails.
 */
type Other = { kind: "claim" } | { kind: "sign_in"; account: string } | { kind: "sign_out" } | { kind: "write" };
type Mine = "write" | "adopt";

async function interleaved(others: Array<{ act: Other; at: number }>, mine: Mine[], locked: boolean): Promise<string | null> {
  const storage = new MemoryStorage();
  // Without the lock, a run goes at once, in the middle of whatever touched the storage.
  const shared: StorageLock = locked ? new QueueLock().lock : (run) => Promise.resolve(run());
  // The two tabs share the storage and its lock, and this tab's runs are marked, so a check knows whose act it reads.
  let mineRunning = false;
  const mineLock: StorageLock = (run) =>
    shared(() => {
      mineRunning = true;
      try {
        return run();
      } finally {
        mineRunning = false;
      }
    });
  const store = new DeviceStore({ storage: () => storage, lock: mineLock, mark: testMark });
  const theirs = new DeviceStore({ storage: () => storage, lock: shared, mark: testMark });
  const epoch = await signIn(store, BREE, S1);
  const tab: Guard = { account: BREE, page: page(1), epoch, token: "mine" };
  await store.claim(tab);
  let other: Guard = { ...tab, token: "other" };
  let violation: string | null = null;
  let ticketSaw: string | null = null;
  let adopting = false;
  // Whether this tab's own adopt removed the epoch its ticket saw, as it does before it writes its own.
  let removedByMine = false;
  storage.removeItem = (key) => {
    storage.between?.();
    if (key === EPOCH_KEY && adopting && mineRunning && !acting && storage.items.has(EPOCH_KEY)) {
      if (storage.items.get(EPOCH_KEY) !== ticketSaw) violation ??= "an epoch went that its ticket never saw";
      removedByMine = true;
    }
    storage.items.delete(key);
  };
  storage.setItem = (key, value) => {
    // Another tab may act right here, before the write lands, and each check reads what the write lands on.
    storage.between?.();
    if (key === copyKey(BREE, page(1)) && parseRecord(value)?.holder === "mine" && parseRecord(value)?.edits !== null) {
      if (storage.items.get(EPOCH_KEY) !== epoch) violation ??= "a copy landed after the epoch moved";
      if (parseRecord(storage.items.get(key) ?? null)?.holder !== "mine") violation ??= "a copy landed after another tab took the page";
    }
    if (key === EPOCH_KEY && parseEpoch(value)?.session === S3 && (storage.items.get(EPOCH_KEY) ?? null) !== (removedByMine ? null : ticketSaw)) violation ??= "an epoch landed over one its ticket never saw";
    storage.items.set(key, value);
  };
  const pending = [...others].sort((a, b) => a.at - b.at);
  const acted: Promise<unknown>[] = [];
  let touches = 0;
  let acting = false;
  storage.between = () => {
    touches++;
    if (acting || pending[0] === undefined || pending[0].at > touches) return;
    const { act } = pending.shift() ?? { act: null };
    acting = true;
    try {
      if (act?.kind === "claim") acted.push(theirs.claim(other));
      else if (act?.kind === "write") acted.push(theirs.write(other, edits("other's")));
      else if (act?.kind === "sign_out") acted.push(theirs.retire());
      else if (act?.kind === "sign_in") {
        acted.push(
          theirs.adopt({ stored: storage.items.get(EPOCH_KEY) ?? null, count: 0 }, act.account, S2, () => true).then((signed) => {
            if (signed.kind === "adopted") other = { ...other, account: act.account, epoch: signed.epoch };
          }),
        );
      }
    } finally {
      acting = false;
    }
  };
  for (const op of mine) {
    if (op === "write") await store.write(tab, edits("mine"));
    else {
      // A sign-in of this tab's own, a new session whose epoch it writes over the one its ticket saw.
      ticketSaw = store.epochRaw();
      removedByMine = false;
      adopting = true;
      await store.adopt({ stored: ticketSaw, count: 0 }, BREE, S3, () => true);
      adopting = false;
    }
  }
  storage.between = null;
  await Promise.all(acted);
  return violation;
}

const OTHER: fc.Arbitrary<Other> = fc.oneof(fc.constant<Other>({ kind: "claim" }), fc.constant<Other>({ kind: "write" }), fc.constant<Other>({ kind: "sign_out" }), fc.constantFrom(BREE, CORIN).map((account): Other => ({ kind: "sign_in", account })));
const OTHERS = fc.array(fc.record({ act: OTHER, at: fc.integer({ min: 1, max: 12 }) }), { minLength: 1, maxLength: 4 });
const MINE = fc.array(fc.constantFrom<Mine>("write", "write", "adopt"), { minLength: 1, maxLength: 5 });

test("every final check of a token or a ticket runs with its write under hoard.storage, wherever another tab acts (M3-ASTRA-16)", async () => {
  await holdsAsync(
    fc.asyncProperty(OTHERS, MINE, async (others, mine) => assert.equal(await interleaved(others, mine, true), null)),
    500,
  );
});

test("without the lock, another tab's act lands between a check and its write, which the property above catches", async () => {
  const caught = async (act: Other, mine: Mine) => {
    for (let at = 1; at <= 12; at++) if ((await interleaved([{ act, at }], [mine], false)) !== null) return true;
    return false;
  };
  assert.ok(await caught({ kind: "claim" }, "write"), "claim");
  assert.ok(await caught({ kind: "sign_in", account: CORIN }, "write"), "sign in as Corin");
  assert.ok(await caught({ kind: "sign_in", account: BREE }, "adopt"), "sign in as Bree");
});

test("an account that is no DM of a campaign loses its copies of the campaign's DM pages, whatever they hold, and keeps its own only-me pages' (D-261206-42)", async () => {
  const { store, storage } = device();
  const epoch = await signIn(store, BREE, S1);
  await held(store, { account: BREE, page: page(1), epoch, token: "a" }, { ...edits("a DM page"), dm: true, deleted: [S3] });
  await held(store, { account: BREE, page: page(2), epoch, token: "b" }, edits("my own page"));
  await held(store, { account: BREE, page: page(3), epoch, token: "c" }, { ...edits("another campaign's DM page", OTHER_CAMPAIGN), dm: true });
  // The mark and the deletions are kept as written, and read back.
  assert.deepEqual(parseRecord(storage.getItem(copyKey(BREE, page(1))))?.edits?.deleted, [S3]);
  assert.equal(await store.forget(BREE, epoch, { campaign: CAMPAIGN, dm: true }), true);
  assert.deepEqual(
    store.copies(BREE).map((c) => c.page),
    [page(2), page(3)],
  );
});
