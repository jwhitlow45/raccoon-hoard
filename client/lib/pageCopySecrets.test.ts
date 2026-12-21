import assert from "node:assert/strict";
import { test } from "node:test";
import type { BodyJson } from "#shared/editor/check.ts";
import { SaveBodyRequest } from "#shared/editor/save.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import { SAVE_EVERY_MS, type SaveRequest } from "./autosave.ts";
import { copyKey, DeviceStore, parseRecord, type CopyRecord, type Edits, type Guard } from "./deviceStore.ts";
import { MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { EpochKeeper } from "./epoch.ts";
import { PageCopy } from "./pageCopy.ts";
import { SecretDeletes } from "./secretDeletes.ts";
import { docOf, secretId, Server, Tab } from "./secretDeletesTesting.ts";

/*
 * A page's copy and its secrets (docs/design/m4-audiences.md, section 5.7):
 * a DM page's copy is marked as one, so an account that stops being a DM
 * loses it (D-261206-42), and the copy keeps the secrets **Delete secret**
 * deleted beside its body and its pending save, so a reload or the
 * background sender still deletes them (section 5.9). A save names at most
 * the page's 100 and the copy keeps at most 200, however the DM adds and
 * deletes secrets while a save is out or offline, and the copy goes on
 * keeping later edits (M4C2-ASTRA-03).
 */

const BREE = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
const PAGE = "55555555-5555-4555-8555-000000000001";
const SESSION = "44444444-4444-4444-8444-444444444444";
const S1 = "11111111-1111-4111-8111-111111111111";

const asBody = (ids: string): BodyJson => ({ type: "doc", content: [...(ids === "" ? [] : ids.split(",")).map((id) => ({ type: "secret", attrs: { id }, content: [{ type: "paragraph" }] })), { type: "paragraph" }] });

function copyOf(dm: boolean, deletes: SecretDeletes): PageCopy<string> {
  const store = new DeviceStore({ storage: () => new MemoryStorage(), lock: new QueueLock().lock, mark: testMark });
  return new PageCopy<string>(
    {
      store,
      guard: { account: BREE, page: PAGE, epoch: "e", token: "t" },
      campaign: CAMPAIGN,
      title: () => "Saltmere",
      same: (a, b) => a === b,
      json: asBody,
      deleted: () => deletes.kept(),
      dm,
      schedule: () => () => undefined,
      now: () => 0,
      stopped: () => undefined,
      changed: () => undefined,
    },
    { ackRev: 1, ackDoc: S1, pending: null, pendingDoc: null, latest: null, edits: null },
  );
}

test("a DM page's copy is marked, and its body since keeps the secrets it deleted", () => {
  const deletes = new SecretDeletes();
  deletes.start(asBody(S1), asBody(S1));
  const copy = copyOf(true, deletes);
  deletes.add(S1);
  copy.edited("");
  const edits = copy.edits();
  assert.equal(edits?.dm, true);
  assert.deepEqual(edits?.deleted, [S1]);
  assert.deepEqual(secretIds(edits?.body), []);
});

test("an only-me page's copy has no mark, and a body that deletes nothing names nothing", () => {
  const copy = copyOf(false, new SecretDeletes());
  copy.edited("");
  const edits = copy.edits();
  assert.equal(edits?.dm, undefined);
  assert.equal(edits?.deleted, undefined);
  assert.equal(copyOf(true, new SecretDeletes()).edits(), null, "a copy with nothing unacknowledged holds nothing, its mark alone included");
});

test("past 100 secrets added and deleted offline, a save and the device's copy stay valid, and only the stored secret is named", () => {
  const deletes = new SecretDeletes();
  // The page was read holding S1.
  deletes.start(asBody(S1), asBody(S1));
  const copy = copyOf(true, deletes);
  for (let i = 0; i < 101; i++) {
    const id = secretId(i);
    copy.edited(`${S1},${id}`);
    deletes.add(id);
    copy.edited(S1);
  }
  copy.edited("");
  deletes.add(S1);
  const save = { baseRev: 1, saveId: "77777777-7777-4777-8777-777777777777", doc: asBody(""), newLinks: {}, deleted: deletes.deleted(asBody("")) };
  assert.deepEqual(save.deleted, [S1], "only the secret the server holds is named");
  assert.equal(SaveBodyRequest.safeParse(save).success, true, "the save is one the server takes");
  assert.notEqual(parseRecord(JSON.stringify({ v: 1, holder: "t", edits: copy.edits() })), null, "the device's copy reads back");
});

/** A device signed in as Bree, whose tabs each take the page's copy with a token of their own. */
async function device(): Promise<{ store: DeviceStore; record: () => CopyRecord | null; take: (token: string) => Promise<{ guard: Guard; edits: Edits | null }> }> {
  const storage = new MemoryStorage();
  const store = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const epochs = new EpochKeeper({ store, post: () => undefined });
  assert.equal(await epochs.adopt(epochs.ticket(), BREE, SESSION), "adopted");
  return {
    store,
    record: () => parseRecord(storage.items.get(copyKey(BREE, PAGE)) ?? null),
    take: async (token) => {
      const guard: Guard = { account: BREE, page: PAGE, epoch: epochs.mine() ?? "", token };
      const claimed = await store.claim(guard);
      assert.equal(claimed.kind, "ok");
      return { guard, edits: claimed.kind === "ok" ? claimed.edits : null };
    },
  };
}

/** A save the route takes: at most 100 deletions, none of them a secret its own document holds. */
function valid(req: SaveRequest | null): SaveRequest {
  assert.ok(req !== null, "a save is due");
  assert.equal(SaveBodyRequest.safeParse(req).success, true, `a save of ${req.deleted?.length ?? 0} deletions is one the route takes`);
  const held = new Set(secretIds(req.doc));
  assert.ok((req.deleted ?? []).every((id) => !held.has(id)));
  return req;
}

/** Writes the copy, which the device must keep, then an edit after it, which the copy must keep too. */
async function keepsLaterEdits(tab: Tab, record: () => CopyRecord | null, now: number): Promise<void> {
  assert.equal(await tab.copy.flush(), "ok", "the device keeps the copy");
  assert.notEqual(record(), null, "and parseRecord() reads it back");
  tab.edit({ ...tab.doc, text: `edited at ${now}` }, now);
  assert.equal(await tab.copy.flush(), "ok");
  assert.equal(docOf(record()?.edits?.body).text, `edited at ${now}`, "the copy keeps the edit made after");
}

/**
 * The first reproduction of M4C2-ASTRA-03: a page read with 51 stored
 * secrets, each deleted, a save of 50 new ones in their place, and those
 * deleted while it is out. The tests then store the save, refuse it, or
 * store it with its answer lost before another device's save, so its next
 * try meets a conflict that cannot tell whether it was stored.
 */
async function replacedWhileOut(): Promise<{ tab: Tab; server: Server; stored: string[]; replacements: string[]; sent: SaveRequest; now: number }> {
  const { store, record, take } = await device();
  const server = new Server();
  let n = 0;
  const ids = () => secretId(++n);
  server.secrets = Array.from({ length: 51 }, ids);
  const stored = [...server.secrets];
  const tab = new Tab({ read: server.read(), copy: null, ids, store, guard: (await take("t1")).guard });
  let now = 0;
  for (const id of stored) tab.remove(id, ++now);
  const replacements = Array.from({ length: 50 }, ids);
  for (const id of replacements) assert.equal(tab.add(id, ++now), true);
  now += SAVE_EVERY_MS;
  const sent = valid(tab.take(now));
  assert.deepEqual(sent.deleted, stored, "the save names the stored secrets it deletes");
  for (const id of replacements) tab.remove(id, ++now);
  await keepsLaterEdits(tab, record, ++now);
  const kept = record()?.edits;
  assert.equal(kept?.deleted?.length, 101, "the copy keeps the 51 stored and the 50 the save out carries");
  assert.deepEqual(kept?.pending?.deleted, stored, "beside its pending save, whose own names the 51");
  return { tab, server, stored, replacements, sent, now };
}

test("51 stored secrets deleted and 50 sent in their place, then deleted while that save is out: once it is stored, the next save names the 50", async () => {
  const { tab, server, replacements, sent, now } = await replacedWhileOut();
  tab.answer(sent, server.apply(sent), now);
  const next = valid(tab.take(now + SAVE_EVERY_MS));
  assert.deepEqual(next.deleted, replacements);
  tab.answer(next, server.apply(next), now + SAVE_EVERY_MS);
  assert.deepEqual(server.secrets, []);
  assert.equal(tab.auto.settled(), true);
});

test("the same save refused stored nothing: the next save names the 51 stored, and the 50 that never reached the server are dropped", async () => {
  const { tab, server, stored, sent, now } = await replacedWhileOut();
  tab.answer(sent, server.refuse(sent), now);
  assert.equal(tab.auto.halted()?.kind, "refused");
  // An edit clears a refusal it may fix, and the body goes again.
  tab.edit({ ...tab.doc, text: "smaller" }, now + 1);
  const next = valid(tab.take(now + 1 + SAVE_EVERY_MS));
  assert.deepEqual(next.deleted, stored);
  assert.deepEqual(tab.deletes.pending(), stored);
  tab.answer(next, server.apply(next), now + 1 + SAVE_EVERY_MS);
  assert.deepEqual(server.secrets, []);
  assert.equal(tab.auto.settled(), true);
});

test("the same save stored with its answer lost, then a conflict once another device saved: either may be stored, so Keep my version names 100 of the 101, then the last", async () => {
  const { tab, server, stored, replacements, sent, now } = await replacedWhileOut();
  server.apply(sent);
  tab.answer(sent, { kind: "temporary", why: "network", retryAfter: null }, now);
  // Another DM's save of the page's text lands before this one goes again.
  server.rev += 1;
  server.lastSave = null;
  const again = tab.take(now + 60_000);
  assert.equal(again?.saveId, sent.saveId, "the save goes again unchanged");
  tab.answer(sent, server.apply(sent), now + 60_000);
  assert.equal(tab.auto.halted()?.kind, "conflict");
  tab.auto.keepMine(now + 60_001);
  const first = valid(tab.take(now + 60_001));
  assert.equal(first.deleted?.length, 100);
  const left = [...stored, ...replacements].sort().slice(100);
  assert.deepEqual(tab.copy.edits()?.body, null, "the save out carries the editor's document");
  assert.ok(left.every((id) => tab.copy.edits()?.deleted?.includes(id)), "and the copy keeps beside it the deletion it could not name");
  tab.answer(first, server.apply(first), now + 60_001);
  const last = valid(tab.take(now + 60_002));
  assert.deepEqual(last.deleted, left, "the one left goes in the save after, though the body is the one stored");
  tab.answer(last, server.apply(last), now + 60_002);
  assert.deepEqual(server.secrets, []);
  assert.equal(tab.auto.settled(), true);
});

test("an unsent copy of 51 stored secrets taken up, each deleted and 50 added in their place, then taken up again and the 50 deleted: only the 51 are named", async () => {
  const { store, record, take } = await device();
  const server = new Server();
  let n = 0;
  const ids = () => secretId(++n);
  server.secrets = Array.from({ length: 51 }, ids);
  const stored = [...server.secrets];
  let now = 0;
  // A tab writes text it could not send: its copy holds the page's 51 secrets.
  const first = new Tab({ read: server.read(), copy: null, ids, store, guard: (await take("t1")).guard });
  first.edit({ ...first.doc, text: "offline" }, ++now);
  assert.equal(await first.copy.flush(), "ok");
  assert.equal(secretIds(record()?.edits?.body).length, 51);
  // The next opening takes it up, deletes the 51 and adds 50 in their place, and sends nothing.
  const taken = await take("t2");
  const second = new Tab({ read: server.read(), copy: taken.edits, ids, store, guard: taken.guard });
  for (const id of stored) second.remove(id, ++now);
  const replacements = Array.from({ length: 50 }, ids);
  for (const id of replacements) assert.equal(second.add(id, ++now), true);
  assert.equal(await second.copy.flush(), "ok");
  assert.deepEqual(record()?.edits?.deleted, stored);
  // The opening after takes that copy up and deletes the 50, which no save carried.
  const again = await take("t3");
  const third = new Tab({ read: server.read(), copy: again.edits, ids, store, guard: again.guard });
  for (const id of replacements) third.remove(id, ++now);
  await keepsLaterEdits(third, record, ++now);
  assert.deepEqual(record()?.edits?.deleted, stored, "the copy keeps the 51 stored alone");
  const req = valid(third.take(now + SAVE_EVERY_MS));
  assert.deepEqual(req.deleted, stored);
  third.answer(req, server.apply(req), now + SAVE_EVERY_MS);
  assert.deepEqual(server.secrets, []);
  assert.equal(third.auto.settled(), true);
});
