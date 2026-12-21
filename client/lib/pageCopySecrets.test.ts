import assert from "node:assert/strict";
import { test } from "node:test";
import { SECRETS_MAX, type BodyJson } from "#shared/editor/check.ts";
import { DELETED_MAX, SaveBodyRequest } from "#shared/editor/save.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import { SAVE_EVERY_MS, type SaveRequest } from "./autosave.ts";
import { DeviceStore, parseRecord, type Edits } from "./deviceStore.ts";
import { MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { PageCopy, takenAt, type PageRead } from "./pageCopy.ts";
import { SecretDeletes } from "./secretDeletes.ts";
import { answer, closePage, Device, docOf, secretId, Server, Tab, type Answer, type KeptText } from "./secretDeletesTesting.ts";

/*
 * A page's copy and its secrets (docs/design/m4-audiences.md, section 5.7):
 * a DM page's copy is marked as one, so an account that stops being a DM
 * loses it (D-261206-42), and the copy keeps the secrets **Delete secret**
 * deleted beside its body and its pending save, so a reload or the
 * background sender still deletes them (section 5.9). A save names at most
 * 200, the page's stored secrets and those of the one save out, and so
 * does the copy, however the DM adds and deletes secrets while a save is
 * out or offline, and the copy goes on keeping later edits (M4C2-ASTRA-03).
 * Each of the review's reproductions ends with every secret the DM deleted
 * gone from the server (M4C2-ASTRA-04, M4C2-ASTRA-05).
 */

const BREE = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
const PAGE = "55555555-5555-4555-8555-000000000001";
const SESSION = "44444444-4444-4444-8444-444444444444";
const S1 = "11111111-1111-4111-8111-111111111111";
const LOST = { kind: "temporary", why: "network", retryAfter: null } as const;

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
  deletes.start({ rev: 1, ids: [S1] }, asBody(S1));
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
  deletes.start({ rev: 1, ids: [S1] }, asBody(S1));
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


/** A save the route takes: at most 200 deletions, none of them a secret its own document holds. */
function valid(req: SaveRequest | null): SaveRequest {
  assert.ok(req !== null, "a save is due");
  assert.equal(SaveBodyRequest.safeParse(req).success, true, `a save of ${req.deleted?.length ?? 0} deletions is one the route takes`);
  const held = new Set(secretIds(req.doc));
  assert.ok((req.deleted ?? []).every((id) => !held.has(id)));
  return req;
}

/** A device signed in as Bree, the page's server holding `count` secrets, and a tab on the page, which `open()` opens again. */
async function page(count: number) {
  const device = new Device();
  await device.adopt();
  const server = new Server();
  let n = 0;
  const ids = () => secretId(++n);
  server.secrets = Array.from({ length: count }, ids);
  /** The page opens again: from the device's copy in a new browser tab, or from the text a tab kept, sharing its deletions. */
  const open = async (kept: KeptText | null = null, deletes?: SecretDeletes): Promise<Tab> => {
    const taken = await device.take();
    return new Tab({ read: server.read(), copy: kept === null ? taken.edits : null, kept, ids, store: device.store, guard: taken.guard, ...(deletes === undefined ? {} : { deletes }) });
  };
  return { device, server, ids, open, tab: await open() };
}

/** Writes the copy, which the device must keep and read back within 200 deletions, then an edit after it, which the copy must keep too. */
async function keepsLaterEdits(tab: Tab, device: Device, now: number): Promise<void> {
  assert.equal(await tab.copy.flush(), "ok", "the device keeps the copy");
  assert.ok(device.readsBack() && device.record() !== null, "and parseRecord() reads it back");
  assert.ok((device.record()?.deleted?.length ?? 0) <= DELETED_MAX);
  tab.edit({ ...tab.doc, text: `edited at ${now}` }, now);
  assert.equal(await tab.copy.flush(), "ok");
  assert.equal(docOf(device.record()?.body).text, `edited at ${now}`, "the copy keeps the edit made after");
}

/** Every secret the DM deleted is gone from the server, and the device's copy reads back. */
function allGone(server: Server, deleted: readonly string[], device: Device): void {
  for (const id of deleted) assert.ok(!server.secrets.includes(id), `${id} the DM deleted is still stored`);
  assert.ok(device.readsBack());
}

/**
 * The first reproduction of M4C2-ASTRA-03, which M4C2-ASTRA-04 builds on:
 * a page read with 51 stored secrets, each deleted, a save of 50 new ones
 * in their place, and those deleted while it is out.
 */
async function replacedWhileOut() {
  const made = await page(51);
  const { tab, server, ids, device } = made;
  const stored = [...server.secrets];
  let now = 0;
  for (const id of stored) tab.remove(id, ++now);
  const replacements = Array.from({ length: 50 }, ids);
  for (const id of replacements) assert.equal(tab.add(id, ++now), true);
  now += SAVE_EVERY_MS;
  const sent = valid(tab.take(now));
  assert.deepEqual(sent.deleted, stored, "the save names the stored secrets it deletes");
  for (const id of replacements) tab.remove(id, ++now);
  await keepsLaterEdits(tab, device, ++now);
  const kept = device.record();
  assert.equal(kept?.deleted?.length, 101, "the copy keeps the 51 stored and the 50 the save out carries");
  assert.deepEqual(kept?.pending?.deleted, stored, "beside its pending save, whose own names the 51");
  return { ...made, stored, replacements, all: [...stored, ...replacements], sent, now };
}

test("51 stored secrets deleted and 50 sent in their place, then deleted while that save is out: once it is stored, the next save names the 50", async () => {
  const { tab, server, device, replacements, all, sent, now } = await replacedWhileOut();
  tab.answer(sent, server.apply(sent), now);
  const next = valid(tab.take(now + SAVE_EVERY_MS));
  assert.deepEqual(next.deleted, replacements);
  tab.answer(next, server.apply(next), now + SAVE_EVERY_MS);
  allGone(server, all, device);
  assert.equal(tab.auto.settled(), true);
});

test("the same save refused past the revision check stored nothing: the next save names the 51 stored, and the 50 that never reached the server are dropped", async () => {
  const { tab, server, device, stored, all, sent, now } = await replacedWhileOut();
  tab.answer(sent, server.refuse(sent), now);
  assert.equal(tab.auto.halted()?.kind, "refused");
  // An edit clears a refusal it may fix, and the body goes again.
  tab.edit({ ...tab.doc, text: "smaller" }, now + 1);
  const next = valid(tab.take(now + 1 + SAVE_EVERY_MS));
  assert.deepEqual(next.deleted, stored);
  assert.deepEqual(tab.deletes.kept(), stored);
  tab.answer(next, server.apply(next), now + 1 + SAVE_EVERY_MS);
  allGone(server, all, device);
  assert.equal(tab.auto.settled(), true);
});

for (const firstTry of ["stored", "lost"] as const) {
  test(`the same save, its answer lost (first try ${firstTry}), then a conflict once another device saved: the conflict names what the server stores, Keep my version names all of it in one save, and closed before that save's answer nothing is owed (M4C2-ASTRA-04, first path)`, async () => {
    const { tab, server, device, all, sent, now } = await replacedWhileOut();
    if (firstTry === "stored") server.apply(sent);
    tab.answer(sent, { kind: "temporary", why: "network", retryAfter: null }, now);
    // Another DM's save of the page's text lands before this one goes again.
    server.rev += 1;
    server.lastSave = null;
    const again = tab.take(now + 60_000);
    assert.equal(again?.saveId, sent.saveId, "the save goes again unchanged");
    const conflict = server.apply(sent);
    assert.equal(conflict.kind, "conflict");
    tab.answer(sent, conflict, now + 60_000);
    assert.deepEqual(tab.deletes.stored().ids, [...server.secrets].sort(), "the stored set is the server's own");
    tab.keepMine(now + 60_001);
    const mine = valid(tab.take(now + 60_001));
    assert.deepEqual(mine.deleted, [...server.secrets].sort(), "every deletion the page stores, the 50 or the 51");
    // The page closes before that save is answered: its document is the editor's, so nothing goes behind it.
    assert.equal(closePage(tab, server, mine, "stored", "stored", now + 60_002), true, "the close says saved");
    allGone(server, all, device);
    await tab.copy.close();
    assert.equal(device.record(), null, "the copy goes: nothing is left");
  });
}

for (const [first, again] of [
  ["refused", "stored"],
  ["stored", "stored"],
  ["lostAfter", "stored"],
  ["lostAfter", "lostBefore"],
] as const) {
  const how = first === "lostAfter" ? `${first}, sent again and ${again === "stored" ? "answered by its save ID" : "lost again"},` : first;
  test(`the same page closed with the save out ${how} and the DM's last edits behind it: the save behind names all 101, and every deletion reaches the server (M4C2-ASTRA-04, second path, B2-FABLE-14, M4C2-ASTRA-08)`, async () => {
    const { tab, server, device, ids, open, all, sent, now } = await replacedWhileOut();
    const follower: SaveRequest[] = [];
    const saved = closePage(
      tab,
      server,
      sent,
      first,
      "stored",
      now + 1,
      (req, follows) => {
        valid(req);
        if (follows) follower.push(req);
      },
      again,
    );
    const held = again === "lostBefore";
    if (held) {
      // Held behind a save whose outcome stays unknown: the copy keeps the save out first, then the edits behind it.
      assert.equal(follower.length, 0);
      assert.equal(saved, false);
    } else {
      assert.deepEqual(follower[0]?.deleted, [...all].sort(), "whichever way the save out went");
      assert.equal(saved, true);
    }
    await tab.copy.close();
    if (held) {
      // The page's next opening takes the copy up: the save out goes again and is answered by its save ID, then the
      // edits behind it name the 50 it stored.
      const next = await open();
      const resent = valid(next.take(now + SAVE_EVERY_MS));
      assert.equal(resent.saveId, sent.saveId);
      next.answer(resent, server.apply(resent), now + SAVE_EVERY_MS);
      const last = valid(next.take(now + 2 * SAVE_EVERY_MS));
      next.answer(last, server.apply(last), now + 2 * SAVE_EVERY_MS);
      assert.equal(next.auto.settled(), true);
      void ids;
    }
    allGone(server, all, device);
  });
}

test("a copy left by a close whose save out had no answer, recovered in the background: the save goes again, then the edits behind it with their deletions, and the copy goes (M4C2-ASTRA-04, third path)", async () => {
  const { tab, server, device, ids, all, sent, now } = await replacedWhileOut();
  // The server stored the save out, and its answer and that of its try again were lost: the store holds the edits behind it.
  assert.equal(closePage(tab, server, sent, "lostAfter", "stored", now + 1, () => undefined, "lostBefore"), false);
  await tab.copy.close();
  const kept = device.record();
  assert.ok(kept?.pending !== null && kept?.body !== null && (kept?.deleted?.length ?? 0) <= DELETED_MAX);
  await device.send(server, ids, valid);
  allGone(server, all, device);
  assert.equal(device.record(), null, "nothing is left");
});

for (const firstTry of ["stored", "lost"] as const) {
  test(`deleting 51 stored, sending 50 in their place with the answer lost (first try ${firstTry}), a conflict, deleting what the server stores, sending 100 new and deleting them while that save is out keeps every deletion within 200, and each reaches the server, live and through the copy (M4C2-ASTRA-05)`, async () => {
    for (const recover of ["live", "copy", "background"] as const) {
      const { tab, server, device, ids, open, all, sent, now } = await replacedWhileOut();
      let at = now;
      if (firstTry === "stored") server.apply(sent);
      tab.answer(sent, { kind: "temporary", why: "network", retryAfter: null }, ++at);
      server.rev += 1;
      server.lastSave = null;
      tab.take((at += 60_000));
      tab.answer(sent, server.apply(sent), at);
      tab.keepMine(++at);
      // Whatever the server stores of the 101, the editor no longer shows, and 100 new go in a save from the newer revision.
      const fresh = Array.from({ length: 100 }, ids);
      for (const id of fresh) assert.equal(tab.add(id, ++at), true);
      const second = valid(tab.take((at += SAVE_EVERY_MS)));
      assert.deepEqual(second.deleted, [...server.secrets].sort());
      for (const id of fresh) tab.remove(id, ++at);
      await keepsLaterEdits(tab, device, ++at);
      assert.ok((device.record()?.deleted?.length ?? 0) <= DELETED_MAX, `${recover}: the copy's list keeps within 200`);
      assert.equal(tab.deletes.kept().length, server.secrets.length + 100, `${recover}: none is cut`);
      const deleted = [...all, ...fresh];
      if (recover === "live") {
        tab.answer(second, server.apply(second), ++at);
        const last = valid(tab.take((at += SAVE_EVERY_MS)));
        assert.deepEqual(last.deleted, fresh);
        tab.answer(last, server.apply(last), at);
        assert.equal(tab.auto.settled(), true);
      } else {
        // The tab goes with the second save stored and its answer lost, and the copy is recovered.
        server.apply(second);
        await tab.copy.close();
        if (recover === "background") await device.send(server, ids, valid);
        else {
          const next = await open();
          for (let i = 0; i < 3 && !next.auto.settled(); i++) {
            const req = valid(next.take((at += SAVE_EVERY_MS)));
            next.answer(req, server.apply(req), at);
          }
          assert.equal(next.auto.settled(), true);
        }
      }
      for (const id of deleted) assert.ok(!server.secrets.includes(id), `${recover}: ${id} the DM deleted is still stored`);
      assert.ok(device.readsBack());
    }
  });
}

test("on a device that keeps no copy, a close refused before the revision check leaves the text kept in the tab and its deletions with the tab, and the page's next editor names them from its own read (B2-FABLE-16, M4C2-SEC-07)", async () => {
  const { tab, server, device, open, all, sent, now } = await replacedWhileOut();
  // The server stored the save out and another DM's save followed, then the page went to the trash. The save out's
  // answer is lost, and its try again is refused, which proves nothing of the first try, so the edits behind it are held.
  server.apply(sent);
  server.lastSave = null;
  server.rev += 1;
  const saved = closePage(tab, server, sent, "lostBefore", "stored", now + 1, () => undefined, "trashed");
  assert.equal(saved, false);
  const kept = tab.kept();
  assert.equal(tab.deletes.kept().length, 101);
  // The page is restored. No copy is on the device, so the next editor opens on the kept text, its stored secrets from
  // the page's read, never from that text.
  device.storage.items.clear();
  await device.adopt();
  const next = await open(kept, tab.deletes);
  assert.deepEqual(next.deletes.stored(), { rev: server.rev, ids: [...server.secrets].sort() });
  let at = now + 1;
  for (let i = 0; i < 4 && !next.auto.settled(); i++) {
    const req = valid(next.take((at += SAVE_EVERY_MS)));
    const outcome = server.apply(req);
    next.answer(req, outcome, at);
    if (outcome.kind === "conflict") next.keepMine(at);
  }
  assert.equal(next.auto.settled(), true);
  allGone(server, all, device);
});

test("a secret only a save whose answer was lost carried, deleted once a resend of it was refused before the route, reaches the server when the page opens again, from the copy or after the background sender (B2-FABLE-13)", async () => {
  for (const recover of ["copy", "background"] as const) {
    const { tab, server, device, ids, open } = await page(1);
    const N = ids();
    assert.equal(tab.add(N, 1), true);
    const sent = valid(tab.take(SAVE_EVERY_MS));
    server.apply(sent);
    tab.answer(sent, { kind: "temporary", why: "network", retryAfter: null }, SAVE_EVERY_MS);
    const again = valid(tab.take(SAVE_EVERY_MS + 60_000));
    assert.equal(again.saveId, sent.saveId);
    tab.answer(again, { kind: "refused", code: "status_403", detail: {} }, SAVE_EVERY_MS + 60_000);
    // Autosave waits for a read, and the editor still takes typing: Delete secret goes on N, which the server stores.
    tab.remove(N, SAVE_EVERY_MS + 60_001);
    assert.equal(tab.take(SAVE_EVERY_MS + 120_000), null, `${recover}: no save goes before a read`);
    assert.equal(await tab.copy.flush(), "ok");
    assert.deepEqual(device.record()?.deleted, [N], `${recover}: the copy keeps the deletion`);
    await tab.copy.close();
    if (recover === "background") await device.send(server, ids, valid);
    const next = await open();
    let at = 200_000;
    for (let i = 0; i < 5; i++) {
      if (next.auto.halted()?.kind === "conflict") next.keepMine(++at);
      const req = next.take((at += 60_000));
      if (req === null) break;
      next.answer(valid(req), server.apply(req), at);
    }
    assert.deepEqual(server.secrets, [secretId(1)], `${recover}: N is deleted`);
  }
});

test("text kept after a stop, taken up by an editor whose read is older than the text's base, still names the deletion the tab kept, by the stored secrets the tab's answers gave, never by its own document, live and through the copy, whose body is the one stored (M4C2-SEC-07, B2-FABLE-16)", async () => {
  for (const recover of ["live", "background"] as const) {
    const { tab, server, device, ids } = await page(0);
    const staleRead = server.read();
    // The DM adds a secret, which a save stores, then deletes it, and that save is refused before the revision check.
    const Y = ids();
    tab.add(Y, 1);
    const first = valid(tab.take(SAVE_EVERY_MS));
    tab.answer(first, server.apply(first), SAVE_EVERY_MS);
    tab.remove(Y, SAVE_EVERY_MS + 1);
    const second = valid(tab.take(3 * SAVE_EVERY_MS));
    assert.deepEqual(second.deleted, [Y]);
    assert.equal(closePage(tab, server, second, "trashed", "stored", 3 * SAVE_EVERY_MS), false);
    const kept = tab.kept();
    assert.deepEqual([tab.deletes.kept(), tab.deletes.stored()], [[Y], { rev: 1, ids: [Y] }]);
    // The page reopens in the same browser tab from a read made before that first save was stored, whose body is the
    // kept text's: only the deletion is unsaved, and the copy keeps it with a body to send.
    device.storage.items.clear();
    await device.adopt();
    const taken = await device.take();
    const next = new Tab({ read: staleRead, copy: null, kept, ids, store: device.store, guard: taken.guard, deletes: tab.deletes });
    assert.deepEqual(next.deletes.stored(), { rev: 1, ids: [Y] });
    assert.equal(await next.copy.flush(), "ok");
    const copy = device.record();
    assert.deepEqual([copy?.ackRev, copy?.body === null ? null : secretIds(copy?.body), copy?.deleted], [1, [], [Y]], recover);
    if (recover === "background") {
      // The tab goes before any save: the background sender sends the copy's body with its deletion.
      await next.copy.close();
      await device.send(server, ids, valid);
    } else {
      const req = valid(next.take(5 * SAVE_EVERY_MS));
      assert.deepEqual(req.deleted, [Y]);
      next.answer(req, server.apply(req), 5 * SAVE_EVERY_MS);
    }
    assert.deepEqual(server.secrets, [], recover);
  }
});

for (const keeps of [true, false] as const) {
  test(`reopened three times at one revision with every answer lost, ${keeps ? "with the device's copy" : "on a device that keeps no copy"}, each editor replacing every secret it shows with 100 new ones: no save and no copy's list passes 200, and every deletion of a stored secret reaches the server (M4C2-ASTRA-06's confer, the bound)`, async () => {
    const { device, server, ids, tab: first } = await page(SECRETS_MAX);
    const stored = [...server.secrets];
    let tab = first;
    let now = 0;
    const deleted: string[] = [];
    for (let round = 0; round < 4; round++) {
      // The DM deletes every secret the editor shows and adds 100 in their place. The save out goes, the page closes
      // with those edits behind it, and every answer is lost before the server stores anything.
      for (const id of [...tab.doc.secrets]) {
        tab.remove(id, ++now);
        deleted.push(id);
      }
      for (let i = 0; i < SECRETS_MAX; i++) assert.equal(tab.add(ids(), ++now), true);
      const out = valid(tab.take((now += SAVE_EVERY_MS)));
      assert.equal(closePage(tab, server, out, "lostBefore", "lostBefore", ++now, (req) => void valid(req), "lostBefore"), false);
      assert.equal(tab.deletes.unknown().length, 1, "one save that went has an outcome not known");
      assert.ok(tab.deletes.kept().length <= DELETED_MAX, "the deletions kept stay within 200");
      assert.equal(server.rev, 0, "nothing was stored");
      if (keeps) await keepsLaterEdits(tab, device, ++now);
      // The page opens again in the same browser tab from a read at the same revision.
      await tab.copy.close();
      if (!keeps) {
        device.storage.items.clear();
        await device.adopt();
      }
      const taken = await device.take();
      tab = new Tab({ read: server.read(), copy: keeps ? taken.edits : null, kept: keeps ? null : tab.kept(), ids, store: device.store, guard: taken.guard, deletes: tab.deletes });
      assert.ok(tab.auto.pendingSave() !== null, "the save of unknown outcome goes first");
    }
    // Every answer comes now.
    for (let i = 0; i < 6 && !tab.auto.settled(); i++) {
      if (tab.auto.halted()?.kind === "conflict") tab.keepMine(++now);
      const req = tab.take((now += SAVE_EVERY_MS));
      if (req === null) break;
      tab.answer(valid(req), server.apply(req), now);
    }
    assert.equal(tab.auto.settled(), true);
    for (const id of stored) assert.ok(!server.secrets.includes(id), `${id}, stored and deleted, is still stored`);
    for (const id of deleted) assert.ok(!server.secrets.includes(id), `${id} the DM deleted is stored`);
    assert.equal(server.secrets.length, SECRETS_MAX, "the last editor's 100 are stored");
    assert.ok(device.readsBack());
  });
}

/**
 * Astra's sequences (M4C2-ASTRA-08): the page stores 100 secrets S. The DM
 * deletes them and a save sends 100 new ones, A, in their place. Before its
 * answer, the DM deletes A, adds 100 more, B, and closes the page. The save
 * out's answer is lost before the server sees it, and that of the edits
 * behind it too, when they go. Its try again, which goes first, meets
 * `again`.
 */
async function replacedTwiceAndClosed(again: Answer) {
  const made = await page(SECRETS_MAX);
  const { tab, server, ids } = made;
  const S = [...server.secrets];
  let now = 0;
  for (const id of S) tab.remove(id, ++now);
  const A = Array.from({ length: SECRETS_MAX }, ids);
  for (const id of A) assert.equal(tab.add(id, ++now), true);
  const out = valid(tab.take((now += SAVE_EVERY_MS)));
  for (const id of A) tab.remove(id, ++now);
  const B = Array.from({ length: SECRETS_MAX }, ids);
  for (const id of B) assert.equal(tab.add(id, ++now), true);
  const behind: SaveRequest[] = [];
  const saved = closePage(
    tab,
    server,
    out,
    "lostBefore",
    "lostBefore",
    ++now,
    (req, follows) => {
      valid(req);
      if (follows) behind.push(req);
    },
    again,
  );
  assert.equal(saved, false);
  // The edits behind go only once the save out's outcome is known, so one save that went has an outcome not known.
  assert.equal(behind.length, again === "stored" ? 1 : 0, `${again}: the edits behind went only on a known outcome`);
  assert.equal(tab.deletes.unknown().length, 1, again);
  assert.ok(tab.deletes.kept().length <= DELETED_MAX, again);
  return { ...made, S, A, B, now };
}

/** Every save answered and stored, as the page's next editor sends them: the deletions all reach the server. */
function settleAll(tab: Tab, server: Server, now: number, deleted: readonly string[], device: Device): void {
  for (let i = 0; i < 6 && !tab.auto.settled(); i++) {
    if (tab.auto.halted()?.kind === "conflict") tab.keepMine(++now);
    const req = tab.take((now += SAVE_EVERY_MS));
    if (req === null) break;
    tab.answer(valid(req), server.apply(req), now);
  }
  assert.equal(tab.auto.settled(), true);
  allGone(server, deleted, device);
}

for (const again of ["lostBefore", "lostAfter", "stored"] as const) {
  test(`Astra's first sequence, the try again ${again}: on a device that keeps no copy, the page opened again in the tab and B deleted keeps at most 200 deletions, a copy written once storage is back reads back, and every deletion of a stored secret reaches the server (M4C2-ASTRA-08)`, async () => {
    const { tab, server, device, ids, S, A, B, now: closed } = await replacedTwiceAndClosed(again);
    let now = closed;
    // The device kept no copy, so the page opens again on the text this browser tab kept, sharing its deletions.
    await tab.copy.close();
    device.storage.items.clear();
    await device.adopt();
    const taken = await device.take();
    const next = new Tab({ read: server.read(), copy: null, kept: tab.kept(), ids, store: device.store, guard: taken.guard, deletes: tab.deletes });
    // A save of unknown outcome the new read does not settle goes first.
    assert.equal(next.auto.pendingSave()?.saveId, next.deletes.waiting()?.saveId);
    assert.equal(next.deletes.waiting() === null, again === "lostAfter", "only the try again stored with its answer lost is settled by the read");
    for (const id of B) next.remove(id, ++now);
    assert.ok(next.deletes.kept().length <= DELETED_MAX, `${next.deletes.kept().length} deletions kept`);
    // Storage is back: the copy is written, read back, and keeps an edit made after.
    await keepsLaterEdits(next, device, ++now);
    settleAll(next, server, now, [...S, ...A, ...B], device);
    assert.deepEqual(server.secrets, [], "every secret was deleted");
  });
}

for (const again of ["lostBefore", "stored"] as const) {
  test(`Astra's second sequence, the try again ${again}: the page's next editor in the same mount starts only once the edits behind the save out left the store or were answered, so deleting B and closing names at most 200 (M4C2-ASTRA-08)`, async () => {
    const { tab, server, device, ids } = await page(SECRETS_MAX);
    const S = [...server.secrets];
    let now = 0;
    for (const id of S) tab.remove(id, ++now);
    const A = Array.from({ length: SECRETS_MAX }, ids);
    for (const id of A) assert.equal(tab.add(id, ++now), true);
    const out = valid(tab.take((now += SAVE_EVERY_MS)));
    for (const id of A) tab.remove(id, ++now);
    const B = Array.from({ length: SECRETS_MAX }, ids);
    for (const id of B) assert.equal(tab.add(id, ++now), true);
    // The editor closes with the save out on the wire: its last edits wait in the store behind it.
    const [handed] = tab.close(++now);
    assert.ok(handed !== undefined && handed.after?.saveId === out.saveId);
    let started = false;
    const starts = tab.deletes.allSent().then(() => {
      started = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(started, false, "the next editor waits while the edits behind the save out wait unsent");
    // The save out's answer is lost, and it goes again first.
    tab.sends(out);
    const outcome = answer(server, out, again);
    tab.heard(out, outcome);
    if (outcome.kind === "saved") {
      const behind = valid({ ...handed.req, baseRev: outcome.bodyRev });
      tab.sends(behind);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(started, true, "once the edits behind went, the next editor starts, before their answer");
      tab.heard(behind, LOST);
    } else tab.heard(handed.req, LOST);
    await starts;
    assert.equal(tab.deletes.unknown().length, 1, "one save that went has an outcome not known");
    // The next editor opens on the editor's text, from a read made now, sharing the tab's deletions, and sends that save
    // again first. The DM deletes B and closes the page before its answer.
    await tab.copy.close();
    const taken = await device.take();
    const next = new Tab({ read: server.read(), copy: null, kept: tab.kept(), ids, store: device.store, guard: taken.guard, deletes: tab.deletes });
    const replay = valid(next.take(++now));
    assert.equal(replay.saveId, tab.deletes.waiting()?.saveId);
    for (const id of B) next.remove(id, ++now);
    assert.ok(next.deletes.kept().length <= DELETED_MAX, `${next.deletes.kept().length} deletions kept`);
    assert.equal(closePage(next, server, replay, "stored", "stored", ++now, (req) => void valid(req)), true);
    allGone(server, [...S, ...A, ...B], device);
    assert.deepEqual(server.secrets, []);
  });
}

test("the tab's copy follows the deletions on a refusal that proves nothing: a save refused on its only try goes back to the body since and is never sent again, while one refused after a try with no answer stays the pending save (B2-FABLE-19)", async () => {
  for (const tries of ["one", "after a lost try"] as const) {
    const { tab, server, device, ids, open } = await page(0);
    const N = ids();
    assert.equal(tab.add(N, 1), true);
    const sent = valid(tab.take(SAVE_EVERY_MS));
    let now = SAVE_EVERY_MS;
    if (tries === "after a lost try") {
      tab.answer(sent, LOST, now);
      now += 60_000;
      assert.equal(tab.take(now)?.saveId, sent.saveId);
    }
    tab.edit({ ...tab.doc, text: "Mira" }, ++now);
    tab.remove(N, ++now);
    // The page is in the trash: the save meets the refusal, which proves nothing of a try whose answer was lost.
    tab.answer(sent, server.trashed(sent), now);
    await tab.copy.flush();
    const record = device.record();
    if (tries === "one") {
      assert.deepEqual([record?.pending ?? null, record?.stuck], [null, "trashed"], "the save goes back to the body since, marked");
      assert.deepEqual(docOf(record?.body), { secrets: [], text: "Mira" }, "the body since is the editor's, without N");
      assert.deepEqual(tab.deletes.kept(), [], "N was never stored");
    } else {
      assert.equal(record?.pending?.saveId, sent.saveId, "a try may have stored N, so the save stays pending");
      assert.deepEqual(tab.deletes.kept(), [N]);
    }
    // The page comes back from the trash and opens again: N is never stored, whatever the copy held.
    await tab.copy.close();
    const next = await open();
    for (let i = 0; i < 4 && !next.auto.settled(); i++) {
      const req = next.take((now += SAVE_EVERY_MS));
      if (req === null) break;
      next.answer(valid(req), server.apply(req), now);
    }
    assert.equal(next.auto.settled(), true, tries);
    assert.deepEqual([server.secrets, server.text], [[], "Mira"], tries);
  }
});

test("a save of unknown outcome stays the copy's pending save through a resend refused with nothing proved, with no deletion yet, so the page's next opening sends it first and names the deletion of the secret it carried, whichever request lands first (M4C2-ASTRA-06's confer)", async () => {
  for (const order of ["the old request first", "the resend first", "the old request never"] as const) {
    const { tab, server, device, ids, open } = await page(1);
    const N = ids();
    assert.equal(tab.add(N, 1), true);
    const sent = valid(tab.take(SAVE_EVERY_MS));
    // Its first try is still on its way to the server, and its answer is lost. The resend meets the trash, before the
    // route's revision check, which proves nothing of the first try.
    tab.answer(sent, { kind: "temporary", why: "network", retryAfter: null }, SAVE_EVERY_MS);
    const again = valid(tab.take(SAVE_EVERY_MS + 60_000));
    assert.equal(again.saveId, sent.saveId);
    tab.answer(again, { kind: "refused", code: "page_in_trash", detail: {} }, SAVE_EVERY_MS + 60_000);
    assert.equal(await tab.copy.flush(), "ok");
    assert.deepEqual([device.record()?.pending?.saveId, device.record()?.stuck, device.record()?.deleted], [sent.saveId, "trashed", undefined], `${order}: the copy keeps it, with no deletion`);
    await tab.copy.close();
    // The page is restored and opens again in a new browser tab, from a read made before the first try lands, and the
    // DM deletes N before any save goes.
    const next = await open();
    next.remove(N, 200_000);
    assert.deepEqual(next.deletes.kept(), [N], `${order}: the deletion is kept, as the pending save may store N`);
    if (order === "the old request first") server.apply(sent);
    const resend = valid(next.take(260_000));
    assert.equal(JSON.stringify(resend), JSON.stringify(sent), `${order}: it goes first and unchanged`);
    next.answer(resend, server.apply(resend), 260_000);
    if (order === "the resend first") assert.equal(server.apply(sent).kind, "saved", "the old request is answered by its save ID");
    const last = valid(next.take(320_000));
    assert.deepEqual(last.deleted, [N], `${order}: the next save names N`);
    next.answer(last, server.apply(last), 320_000);
    assert.deepEqual(server.secrets, [secretId(1)], `${order}: N is deleted`);
    assert.equal(next.auto.settled(), true);
  }
});

test("a copy whose pending save the background sender built only to delete, taken up after another DM saved, sends that save no more and opens on the page as read with the secret taken out, and so does a copy of deletions alone: each names the deletion over the other DM's text (M4C2-SEC-09)", async () => {
  for (const left of ["a pending save that only deletes", "deletions alone"] as const) {
    const { server, device, ids } = await page(2);
    const [X, Y] = server.secrets as [string, string];
    server.text = "stored";
    // The copy a closed tab left of a DM page: a deletion of X with nothing else to send.
    const taken = await device.take();
    const alone: Edits = { campaign: CAMPAIGN, title: "Saltmere", at: 0, ackRev: 0, pending: null, body: null, newLinks: {}, deleted: [X], dm: true, props: null, kept: [], lines: [], stuck: null };
    assert.equal(await device.store.write(taken.guard, () => alone), "ok");
    await device.store.release(taken.guard);
    if (left === "a pending save that only deletes") {
      // The background sender builds its save from its read, and the answer is lost before the server saw it.
      await device.send(server, ids, () => {
        throw new Error("the network went");
      });
      const record = device.record();
      assert.ok(record?.pending && record.deletesOnly === record.pending.saveId, left);
      assert.equal(docOf(record.pending.doc).text, "stored");
    } else assert.deepEqual(device.record()?.deleted, [X]);
    // Another DM's save lands, and the page opens in a new browser tab.
    server.rev += 1;
    server.text = "another DM's";
    server.lastSave = null;
    const opened = await device.take();
    const tab = new Tab({ read: server.read(), copy: opened.edits, ids, store: device.store, guard: opened.guard });
    assert.deepEqual(tab.doc, { secrets: [Y], text: "another DM's" }, `${left}: the editor shows the page as read, less X`);
    assert.deepEqual(tab.deletes.kept(), [X], left);
    assert.equal(tab.deletes.waiting(), null, `${left}: the read settled the save built only to delete`);
    const req = valid(tab.take(SAVE_EVERY_MS));
    assert.deepEqual([req.baseRev, req.deleted, docOf(req.doc)], [1, [X], { secrets: [Y], text: "another DM's" }], left);
    tab.answer(req, server.apply(req), SAVE_EVERY_MS);
    assert.deepEqual([server.secrets, server.text], [[Y], "another DM's"], left);
    assert.equal(tab.auto.settled(), true, left);
  }
});

test("an editor that reads the page again before it takes up the copy checks the pending save against that read, whose body it opens on: a save built only to delete from the first read's revision goes no more once the page moved on (M4C2-ASTRA-09)", () => {
  const [X, Y, Z] = [secretId(1), secretId(2), secretId(3)];
  const SAVE = "77777777-7777-4777-8777-777777777777";
  const pending: SaveRequest = { baseRev: 4, saveId: SAVE, doc: asBody(Y), newLinks: {}, deleted: [X] };
  const edits: Edits = { campaign: CAMPAIGN, title: "Saltmere", at: 0, ackRev: 4, pending, body: null, newLinks: {}, deletesOnly: SAVE, dm: true, props: null, kept: [], lines: [], stuck: null };
  // The editor drew the page at revision 4, the save's base: there the save goes first, as it may still land.
  const drawn: PageRead = { body: asBody(`${X},${Y}`), rev: 4 };
  assert.equal(takenAt(edits, drawn).edits.pending?.saveId, SAVE);
  assert.equal(takenAt(edits, drawn).body, null, "and the editor opens on the save's own document");
  // Its read again, just before the take-up, answers revision 5, another DM's save that added Z.
  const read: PageRead = { body: asBody(`${X},${Y},${Z}`), rev: 5 };
  const opened = takenAt(edits, read);
  assert.equal(opened.edits.pending, null, "the save goes no more");
  assert.deepEqual(opened.edits.deleted, [X], "its deletion stays with the copy");
  assert.deepEqual(secretIds(opened.body), [Y, Z], "the editor opens on that read's body, less X");
  // The tab the tests drive takes the copy up the same way.
  const read5 = { rev: 5, doc: { secrets: [X, Y, Z], text: "" } };
  const store = new DeviceStore({ storage: () => new MemoryStorage(), lock: new QueueLock().lock, mark: testMark });
  const tab = new Tab({ read: read5, copy: edits, ids: () => secretId(9), store, guard: { account: BREE, page: PAGE, epoch: "e", token: "t" } });
  assert.deepEqual([tab.doc.secrets, tab.auto.pendingSave(), tab.deletes.kept()], [[Y, Z], null, [X]]);
});

test("in the tab, a pending save the background sender built only to delete, taken up with no edit since, leaves the copy its deletions alone on a conflict or a refusal past the revision check, and keeps it pending, not stuck, on one that proves nothing; an edit since is the DM's own (M4C2-SEC-09)", () => {
  const SAVE = "77777777-7777-4777-8777-777777777777";
  const pending: SaveRequest = { baseRev: 1, saveId: SAVE, doc: asBody(""), newLinks: {}, deleted: [S1] };
  const taken = (edited: boolean) => {
    const deletes = new SecretDeletes();
    deletes.start({ rev: 1, ids: [S1] }, asBody(""), { deleted: [S1], pending });
    const store = new DeviceStore({ storage: () => new MemoryStorage(), lock: new QueueLock().lock, mark: testMark });
    const copy = new PageCopy<string>(
      { store, guard: { account: BREE, page: PAGE, epoch: "e", token: "t" }, campaign: CAMPAIGN, title: () => "Saltmere", same: (a, b) => a === b, json: asBody, deleted: () => deletes.kept(), dm: true, schedule: () => () => undefined, now: () => 0, stopped: () => undefined, changed: () => undefined },
      { ackRev: 1, ackDoc: null, pending, pendingDoc: "", latest: null, edits: { campaign: CAMPAIGN, title: "Saltmere", at: 0, ackRev: 1, pending: null, body: null, newLinks: {}, deletesOnly: SAVE, dm: true, props: null, kept: [], lines: [], stuck: null } },
    );
    assert.equal(copy.edits()?.deletesOnly, SAVE, "the mark stays while the save is pending");
    if (edited) copy.edited("typed");
    return copy;
  };
  for (const outcome of [{ kind: "conflict", bodyRev: 2, secrets: [S1] }, { kind: "refused", code: "page_space", detail: {} }] as const) {
    const copy = taken(false);
    copy.answered(SAVE, outcome);
    const edits = copy.edits();
    assert.deepEqual([edits?.body, edits?.pending, edits?.stuck, edits?.deleted, edits?.deletesOnly], [null, null, null, [S1], undefined], outcome.kind);
    const mine = taken(true);
    mine.answered(SAVE, outcome);
    assert.equal(mine.edits()?.body !== null && mine.edits()?.stuck !== null, true, `${outcome.kind}: an edit since is the DM's, kept and marked`);
  }
  const held = taken(false);
  held.answered(SAVE, { kind: "refused", code: "page_in_trash", detail: {} });
  assert.deepEqual([held.edits()?.pending?.saveId, held.edits()?.stuck, held.edits()?.deletesOnly], [SAVE, null, SAVE], "its outcome is not known: it goes again");
});
