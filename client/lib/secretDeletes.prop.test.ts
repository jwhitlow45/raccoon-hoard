import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { SECRETS_MAX, type BodyJson } from "#shared/editor/check.ts";
import { DELETED_MAX, SaveBodyRequest } from "#shared/editor/save.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import { SAVE_EVERY_MS, type SaveOutcome, type SaveRequest } from "./autosave.ts";
import { holdsAsync } from "./deviceTesting.ts";
import { provesNothing } from "./saveOutcome.ts";
import { SecretDeletes } from "./secretDeletes.ts";
import { asBody, closePage, Device, docOf, sameDoc, secretId, Server, Tab, type KeptText } from "./secretDeletesTesting.ts";

/*
 * **Delete secret** across saves (docs/design/m4-audiences.md, section 5.9,
 * D-261206-20, section 12's Secrets and Device copies rows): a DM adds,
 * deletes, brings back with **Undo**, adds and deletes in bulk, and writes
 * secrets while saves are stored, refused past the route's revision check
 * or before it, the editor still taking typing after a refusal before the
 * route that proves nothing, met by another device's save as conflicts that name the
 * stored secrets, lost before or after the server stored them, or failed
 * for now, and while the tab reloads or closes, its last edits behind the
 * save out, and the next opening, the background sender or, on a device
 * that keeps no copy, the text kept in the tab takes them up. The server
 * is the save route's model, and the device stores copies as a browser
 * does (secretDeletesTesting.ts). Invariants:
 *
 * - every save is one the route takes: at most 200 deletions, none of them
 *   a secret its own document holds, and each one a secret the DM deleted.
 * - nothing is cut: each new save of autosave names only secrets the
 *   stored set holds, and every secret the DM deleted that the server
 *   stores and its document does not hold, and a closing page's last
 *   edits name every one, whatever became of the save out.
 * - no save goes while a refusal left open what the page stores.
 * - the device's copy reads back after every step, its deletions within
 *   200, so it keeps later edits.
 * - the server loses no secret but one a DM deleted.
 * - once every save is answered and stored, the server holds the editor's
 *   secrets, but one another device deleted since, and none the DM
 *   deleted: every deletion reached it.
 */

type How = "stored" | "lostAfter" | "lostBefore";
type Via = "tab" | "background" | "kept";

type Step =
  | { kind: "delete"; pick: number }
  | { kind: "deleteAll" }
  | { kind: "add"; count: number }
  | { kind: "undo" }
  | { kind: "type"; text: string }
  | { kind: "send" }
  | { kind: "answer"; how: How | "later" | "refused" | "trashed" | "halted" }
  | { kind: "otherDevice"; drop: number | null }
  | { kind: "keepMine" }
  | { kind: "reload"; stored: boolean; via: Via }
  | { kind: "close"; out: How | "refused" | "trashed"; last: How; via: Via };

const how = fc.constantFrom<How>("stored", "lostAfter", "lostBefore");
const via = fc.constantFrom<Via>("tab", "background", "kept");

const step: fc.Arbitrary<Step> = fc.oneof(
  // Half the deletions take the newest secret, which only a save out or a refused one may carry.
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("delete" as const), pick: fc.oneof(fc.nat(99), fc.constant(-1)) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "deleteAll" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("add" as const), count: fc.oneof({ weight: 4, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.integer({ min: 2, max: SECRETS_MAX }) }) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "undo" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom("", "a", "ab", "Mira") }) },
  { weight: 4, arbitrary: fc.constant({ kind: "send" as const }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("answer" as const), how: fc.constantFrom("stored" as const, "lostAfter" as const, "lostBefore" as const, "later" as const, "refused" as const, "trashed" as const, "halted" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("otherDevice" as const), drop: fc.option(fc.nat(99), { nil: null }) }) },
  { weight: 2, arbitrary: fc.constant({ kind: "keepMine" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reload" as const), stored: fc.boolean(), via }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("close" as const), out: fc.constantFrom<How | "refused" | "trashed">("stored", "lostAfter", "lostBefore", "refused", "trashed"), last: how, via }) },
);

const LOST: SaveOutcome = { kind: "temporary", why: "network", retryAfter: null };

/** A refusal before the save route, as of a request the app's checks turned away, which proves nothing. */
const HALTED: SaveOutcome = { kind: "refused", code: "status_403", detail: {} };

/** One run of the model: the steps, then every save answered and stored until nothing is left. */
async function run(start: number, steps: readonly Step[]): Promise<void> {
  let n = 0;
  const ids = () => secretId(++n);
  const device = new Device();
  await device.adopt();
  const server = new Server();
  server.secrets = Array.from({ length: start }, ids);
  const open = async (kept: KeptText | null = null): Promise<Tab> => {
    const taken = await device.take();
    return new Tab({ read: server.read(), copy: kept === null ? taken.edits : null, kept, ids, store: device.store, guard: taken.guard });
  };
  let tab = await open();
  /** Every secret a DM deleted, here or on another device, those this DM deleted, and those another device did. */
  const deletedEver = new Set<string>();
  const deletedHere = new Set<string>();
  const deletedThere = new Set<string>();
  /** Every secret the server ever held. */
  const everStored = new Set(server.secrets);
  /** The save out on the wire, autosave's own, and the saves already checked. */
  let inFlight: SaveRequest | null = null;
  const checked = new Set<string>();
  let undo: string | null = null;
  let now = 0;

  /** A save as it goes: one the route takes, naming only secrets the DM deleted, and, for autosave's own and a closing page's last edits, every one it owes. */
  const check = (req: SaveRequest, whose: "own" | "follower" | "other", doc: unknown = req.doc) => {
    if (checked.has(req.saveId)) return;
    checked.add(req.saveId);
    assert.ok(SaveBodyRequest.safeParse(req).success, `a save the route takes, ${req.deleted?.length ?? 0} deletions`);
    assert.ok((req.deleted?.length ?? 0) <= DELETED_MAX);
    const held = new Set(secretIds(doc));
    const named = req.deleted ?? [];
    for (const id of named) {
      assert.ok(!held.has(id), "a save names a secret its own document holds");
      assert.ok(deletedHere.has(id), "a save names a secret the DM did not delete");
    }
    if (whose === "other") return;
    if (whose === "own") {
      assert.ok(!tab.deletes.unsettled(), "a save went while a refusal left open what the page stores");
      const stored = new Set(tab.deletes.stored().ids);
      for (const id of named) assert.ok(stored.has(id), "a save names a secret the stored set does not hold");
    }
    for (const id of deletedHere) if (server.secrets.includes(id) && !held.has(id)) assert.ok(named.includes(id), "a save leaves out a deleted secret the server stores");
  };
  const send = () => {
    now += SAVE_EVERY_MS;
    const resend = tab.auto.pendingSave();
    const req = tab.take(now);
    if (req === null) return;
    check(req, resend === null ? "own" : "other");
    inFlight = req;
  };
  const remember = () => {
    for (const id of server.secrets) everStored.add(id);
  };
  /** The tab goes, its copy as the device keeps it, and the page opens again: from the copy, after the background sender, or from the text kept in this browser tab on a device that keeps no copy. */
  const reopen = async (how: Via, kept: KeptText | null) => {
    await tab.copy.flush();
    assert.ok(device.readsBack(), "the device's copy reads back");
    if (how === "kept") {
      // The device kept no copy: the next editor takes up the text this browser tab kept, or the page as read.
      device.storage.items.clear();
      await device.adopt();
      tab = await open(kept);
    } else {
      await tab.copy.close();
      if (how === "background") await device.send(server, ids, (req) => check(req, "other"));
      remember();
      tab = await open();
    }
    undo = null;
  };

  for (const s of steps) {
    now += 1;
    switch (s.kind) {
      case "delete": {
        const id = s.pick < 0 ? tab.doc.secrets.at(-1) : tab.doc.secrets[s.pick % Math.max(1, tab.doc.secrets.length)];
        if (id === undefined) break;
        deletedEver.add(id);
        deletedHere.add(id);
        tab.remove(id, now);
        undo = id;
        break;
      }
      case "deleteAll":
        for (const id of tab.doc.secrets) {
          deletedEver.add(id);
          deletedHere.add(id);
          tab.remove(id, now);
        }
        break;
      case "add":
        for (let i = 0; i < s.count; i++) if (!tab.add(ids(), now)) break;
        break;
      case "undo":
        // **Undo** brings a deleted secret back as a new one.
        if (undo !== null) tab.add(ids(), now);
        undo = null;
        break;
      case "type":
        tab.edit({ ...tab.doc, text: s.text }, now);
        break;
      case "send":
        if (inFlight === null) send();
        break;
      case "answer": {
        if (inFlight === null) break;
        const req: SaveRequest = inFlight;
        inFlight = null;
        if (s.how === "stored") tab.answer(req, server.apply(req), now);
        else if (s.how === "refused") tab.answer(req, server.refuse(req), now);
        else if (s.how === "trashed") {
          // The page went to the trash and came back: the refusal stops the editor, and the page opens again.
          const outcome = server.trashed(req);
          tab.answer(req, outcome, now);
          if (provesNothing(outcome)) await reopen("tab", null);
        } else if (s.how === "halted") {
          // Refused before the route, whatever the server stored: autosave waits for a read, and the editor still
          // takes typing, as it does for any refusal but the page moving on.
          tab.answer(req, HALTED, now);
        } else if (s.how === "lostAfter") {
          server.apply(req);
          tab.answer(req, LOST, now);
        } else if (s.how === "lostBefore") tab.answer(req, LOST, now);
        else tab.answer(req, { kind: "temporary", why: "server", retryAfter: 0 }, now);
        break;
      }
      case "otherDevice": {
        // Another DM's save of the page's text, which keeps every secret, or deletes one of them.
        const dropped = s.drop === null ? undefined : server.secrets[s.drop % Math.max(1, server.secrets.length)];
        if (dropped !== undefined) {
          server.secrets = server.secrets.filter((id) => id !== dropped);
          deletedEver.add(dropped);
          deletedThere.add(dropped);
        }
        server.rev += 1;
        server.lastSave = null;
        break;
      }
      case "keepMine":
        tab.keepMine(now);
        break;
      case "reload":
        // The tab goes with its save unanswered, whether or not the server stored it, and the next opening takes up
        // the device's copy: its pending save first and unchanged, then its body since (client/lib/pageCopy.ts).
        if (inFlight !== null && s.stored) server.apply(inFlight);
        inFlight = null;
        await reopen(s.via === "kept" ? "tab" : s.via, null);
        break;
      case "close": {
        // The page closes with its last edits behind the save out (closePage() in secretDeletesTesting.ts). The copy
        // keeps what they leave, and so does the text kept in this browser tab when the close does not say saved.
        const out: SaveRequest | null = inFlight;
        inFlight = null;
        const saved = closePage(tab, server, out, s.out, s.last, now, (req, follows) => check(req, follows ? "follower" : "own"));
        remember();
        await reopen(s.via, saved ? null : tab.kept());
        break;
      }
    }
    remember();
    for (const id of everStored) if (!server.secrets.includes(id)) assert.ok(deletedEver.has(id), "the server lost a secret no DM deleted");
    const edits = tab.copy.edits();
    if (edits !== null) {
      assert.ok((edits.deleted?.length ?? 0) <= DELETED_MAX, "the copy keeps at most 200 deletions");
      if (edits.body !== null) assert.ok(sameDoc(docOf(edits.body), tab.doc), "the copy keeps the editor's document");
    }
    await tab.copy.flush();
    assert.ok(device.readsBack(), "the device's copy reads back");
  }
  // Settle: every save goes and is stored, a conflict kept as mine and a refusal edited past, until nothing is left.
  for (let i = 0; i < 40; i++) {
    if (inFlight !== null) {
      const req: SaveRequest = inFlight;
      inFlight = null;
      tab.answer(req, server.apply(req), now);
      remember();
    }
    const halt = tab.auto.halted();
    if (halt?.kind === "conflict") tab.keepMine(now);
    else if (halt?.kind === "refused" && provesNothing({ kind: "refused", code: halt.code, detail: halt.detail })) await reopen("tab", null);
    else if (halt !== null) tab.edit({ ...tab.doc }, now);
    send();
    if (inFlight === null && tab.auto.settled()) break;
  }
  assert.equal(server.refusedForHeld, 0);
  assert.ok(tab.auto.settled(), "every save settled");
  // A secret another device deleted stays on the editor's screen, and comes back only with a save of this editor's.
  for (const id of server.secrets) assert.ok(tab.doc.secrets.includes(id), "the server holds a secret the editor does not");
  for (const id of tab.doc.secrets) assert.ok(server.secrets.includes(id) || deletedThere.has(id), "the server lacks one of the editor's secrets");
  for (const id of deletedHere) assert.ok(!server.secrets.includes(id), "a secret the DM deleted is still stored");
}

test("every deletion reaches the server within the route's 200 through conflicts, refusals, lost answers, reloads, closes, the background sender and text kept in the tab, the copy stays readable, and no secret goes that the DM did not delete", async () => {
  await holdsAsync(
    fc.asyncProperty(fc.nat(SECRETS_MAX), fc.array(step, { minLength: 1, maxLength: 60 }), async (start, steps) => {
      await run(start, steps);
    }),
    400,
  );
});

const body = (...ids: string[]): BodyJson => asBody({ secrets: ids, text: "" });
const save = (saveId: string, doc: BodyJson, deleted: string[] = [], baseRev = 0): SaveRequest => ({ baseRev, saveId, doc, newLinks: {}, ...(deleted.length > 0 ? { deleted } : {}) });
const [L, M, N, A, B] = [1, 2, 3, 4, 5].map(secretId) as [string, string, string, string, string];
const [SAVE_1, SAVE_2] = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] as const;
const read = (rev: number, ...ids: string[]) => ({ rev, ids });

test("a save names a deletion only while the stored secrets hold it and its document does not, until a stored save named it", () => {
  const deletes = new SecretDeletes();
  deletes.start(read(0, L, M), body(L, M));
  deletes.add(L);
  deletes.add(M);
  assert.deepEqual(deletes.deleted(body(L)), [M], "a secret the document holds again, as Use the newer page shows it, is no longer deleted");
  assert.deepEqual(deletes.kept(), [M]);
  deletes.sent(save(SAVE_1, body(L), [M]));
  assert.equal(deletes.owes(), true);
  deletes.answered(SAVE_1, { kind: "saved", bodyRev: 1 });
  assert.deepEqual(deletes.stored(), read(1, L));
  assert.deepEqual(deletes.deleted(body(L)), []);
  assert.equal(deletes.owes(), false);
});

test("deleting a secret only a save out carries waits for its answer: named once it is stored, dropped once it is refused past the revision check or meets a conflict that does not hold it", () => {
  const out = () => {
    const deletes = new SecretDeletes();
    deletes.start(read(0, L), body(L));
    deletes.add(B);
    assert.deepEqual(deletes.kept(), [], "a secret no save carried is nothing to the server");
    deletes.sent(save(SAVE_1, body(L, N)));
    deletes.add(N);
    deletes.add(L);
    assert.deepEqual(deletes.kept(), [L, N]);
    return deletes;
  };
  const stored = out();
  stored.answered(SAVE_1, { kind: "saved", bodyRev: 1 });
  assert.deepEqual(stored.deleted(body()), [L, N]);
  const refused = out();
  refused.answered(SAVE_1, { kind: "refused", code: "page_space", detail: {} });
  assert.deepEqual(refused.deleted(body()), [L]);
  assert.deepEqual(refused.kept(), [L]);
  const conflict = out();
  conflict.answered(SAVE_1, { kind: "conflict", bodyRev: 2, secrets: [L, M] });
  assert.deepEqual(conflict.deleted(body()), [L]);
  assert.deepEqual(conflict.stored(), read(2, L, M));
});

test("a save whose answer was lost and that then meets a conflict takes the server's IDs, whichever way its first try went, so its deletions are exact and never pass what the page stores", () => {
  for (const firstTry of ["stored", "not stored"] as const) {
    const deletes = new SecretDeletes();
    deletes.start(read(0, L, M), body(L, M));
    deletes.add(M);
    deletes.sent(save(SAVE_1, body(L, N), [M]));
    deletes.answered(SAVE_1, { kind: "temporary", why: "network", retryAfter: null });
    deletes.add(N);
    // Another device saved after the first try, which the server stored or did not.
    const page = firstTry === "stored" ? [L, N] : [L, M];
    deletes.answered(SAVE_1, { kind: "conflict", bodyRev: 2, secrets: page });
    assert.deepEqual(deletes.stored(), { rev: 2, ids: page });
    assert.deepEqual(deletes.deleted(body(L)), firstTry === "stored" ? [N] : [M], firstTry);
  }
});

test("a closing page's last save behind the save out names the deletions both of its outcomes leave", () => {
  const deletes = new SecretDeletes();
  deletes.start(read(0, L, M), body(L, M));
  deletes.add(M);
  deletes.sent(save(SAVE_1, body(L, N), [M]));
  deletes.add(N);
  deletes.add(L);
  assert.deepEqual(deletes.deleted(body()), [L, M, N]);
});

test("a refusal past the route's revision check proves the save was not stored, and one before it, as the trash, proves nothing until a read, a conflict or a save stored from the set's revision (B2-FABLE-13)", () => {
  for (const code of ["page_too_big", "page_space", "invalid_body", "bad_request", "link_refused", "image_refused"]) {
    const deletes = new SecretDeletes();
    deletes.start(read(0, L), body(L));
    deletes.sent(save(SAVE_1, body(L, N)));
    deletes.add(N);
    deletes.answered(SAVE_1, { kind: "refused", code, detail: {} });
    assert.equal(deletes.unsettled(), false, code);
    assert.deepEqual(deletes.kept(), [], `${code}: a secret only that save carried was never stored`);
  }
  for (const code of ["page_in_trash", "campaign_archived", "read_only", "not_found", "session_changed", "previewing", "page_changed"]) {
    const settle = (how: (d: SecretDeletes) => void) => {
      const deletes = new SecretDeletes();
      deletes.start(read(0, L), body(L));
      deletes.sent(save(SAVE_1, body(L, N)));
      deletes.add(N);
      deletes.answered(SAVE_1, { kind: "refused", code, detail: {} });
      assert.equal(deletes.unsettled(), true, code);
      assert.deepEqual(deletes.kept(), [N], `${code}: the first try may have stored N`);
      assert.deepEqual(deletes.deleted(body()), [], "and no save names it until the set says the page stores it");
      how(deletes);
      assert.equal(deletes.unsettled(), false, code);
      return deletes;
    };
    assert.deepEqual(settle((d) => d.read(read(1, L, N))).deleted(body()), [N], `${code}: a read that holds it`);
    assert.deepEqual(settle((d) => d.read(read(0, L))).kept(), [], `${code}: a read at the set's revision, which never moved`);
    const stored = settle((d) => {
      d.sent(save(SAVE_2, body(L), [], 0));
      d.answered(SAVE_2, { kind: "saved", bodyRev: 1 });
    });
    assert.deepEqual(stored.kept(), [], `${code}: a save stored from the set's revision, which the first one's storing would have made a conflict`);
  }
  // Signed out, or no answer, the save stays out.
  const out = new SecretDeletes();
  out.start(read(0, L), body(L));
  out.sent(save(SAVE_1, body(L, N)));
  out.answered(SAVE_1, { kind: "signed_out" });
  out.add(N);
  assert.deepEqual(out.kept(), [N]);
});

test("a secret only a save refused with nothing proved carried, deleted while autosave waits for a read, is kept, and named once a read says the page stores it", () => {
  const deletes = new SecretDeletes();
  deletes.start(read(0, L), body(L));
  deletes.sent(save(SAVE_1, body(L, N)));
  deletes.answered(SAVE_1, { kind: "refused", code: "status_403", detail: {} });
  // The editor still takes typing after a refusal outside the page's moving on, and Delete secret goes on N.
  deletes.add(N);
  assert.deepEqual(deletes.kept(), [N], "the first try may have stored N");
  assert.deepEqual(deletes.deleted(body(L)), [], "no save names it before a read");
  deletes.read(read(1, L, N));
  assert.deepEqual(deletes.deleted(body(L)), [N]);
  assert.equal(deletes.owes(), true);
});

test("the stored set takes only answers not older than it: a late stored answer, a late conflict and an older read change nothing (M4C2-SEC-07, B2-FABLE-15)", () => {
  const deletes = new SecretDeletes();
  deletes.start(read(0, L, M), body(L, M));
  deletes.sent(save(SAVE_1, body(L, M, N), [], 0));
  // A read after that save was stored, as the page store's own read, comes before its answer.
  deletes.read(read(2, L, M, N, A));
  deletes.answered(SAVE_1, { kind: "saved", bodyRev: 1 });
  assert.deepEqual(deletes.stored(), read(2, L, M, N, A), "the answer of revision 1 never undoes the read of 2");
  deletes.sent(save(SAVE_2, body(L), [], 2));
  deletes.answered(SAVE_2, { kind: "conflict", bodyRev: 1, secrets: [L] });
  assert.deepEqual(deletes.stored(), read(2, L, M, N, A), "nor does an older conflict");
  deletes.read(read(1, L));
  assert.deepEqual(deletes.stored(), read(2, L, M, N, A), "nor an older read");
  deletes.read(read(3, M));
  assert.deepEqual(deletes.stored(), read(3, M));
});

test("an editor started again keeps the deletions the page may still store and drops those its document holds, from the read it is given, never from its document", () => {
  const deletes = new SecretDeletes();
  // The read holds L and M. The copy's draft holds N, a secret no save carried, and its pending save carries A.
  deletes.start(read(4, L, M), body(N), { deleted: [L, A, B], pending: save(SAVE_2, body(M, A), [L], 4) });
  assert.deepEqual(deletes.stored(), read(4, L, M));
  assert.deepEqual(deletes.kept(), [L, A], "B was never stored nor carried, so it is dropped");
  deletes.add(N);
  assert.deepEqual(deletes.kept(), [L, A], "N is the draft's alone");
  deletes.answered(SAVE_2, { kind: "saved", bodyRev: 5 });
  assert.deepEqual(deletes.stored(), read(5, M, A));
  assert.deepEqual(deletes.deleted(body(N)), [A]);
});

test("the deletions stay within 200 when every secret the page stores and every one the save out holds is deleted, and none is cut (M4C2-ASTRA-05)", () => {
  const deletes = new SecretDeletes();
  const stored = Array.from({ length: SECRETS_MAX }, (_, i) => secretId(i));
  const sent = Array.from({ length: SECRETS_MAX }, (_, i) => secretId(100 + i));
  deletes.start(read(0, ...stored), body(...stored));
  for (const id of stored) deletes.add(id);
  deletes.sent(save(SAVE_1, body(...sent), deletes.deleted(body(...sent))));
  for (const id of sent) deletes.add(id);
  assert.equal(deletes.kept().length, 2 * SECRETS_MAX);
  assert.deepEqual(deletes.deleted(body()), [...stored, ...sent].sort(), "a closing page's last edits name all 200");
});
