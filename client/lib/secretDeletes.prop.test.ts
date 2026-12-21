import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { SECRETS_MAX, type BodyJson } from "#shared/editor/check.ts";
import { SaveBodyRequest } from "#shared/editor/save.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import { SAVE_EVERY_MS, type SaveOutcome, type SaveRequest } from "./autosave.ts";
import { DeviceStore, parseRecord, type Guard } from "./deviceStore.ts";
import { MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { SecretDeletes } from "./secretDeletes.ts";
import { asBody, docOf, sameDoc, secretId, Server, Tab } from "./secretDeletesTesting.ts";

/*
 * **Delete secret** across saves (docs/design/m4-audiences.md, section 5.9,
 * D-261206-20, section 12's Secrets and Device copies rows): a DM adds,
 * deletes, brings back with **Undo**, adds and deletes in bulk, and writes
 * secrets while saves are stored, refused, met by another device's save
 * as conflicts, lost before or after the server stored them, or failed for
 * now, and while the tab reloads or closes and the next opening takes up
 * the device's copy. The server is the save rule's model (Server in
 * secretDeletesTesting.ts). Invariants:
 *
 * - every save is one the route takes: at most 100 deletions, none of them
 *   a secret its own document holds, and each one a secret the DM deleted.
 * - each new save of autosave names only secrets the stored set holds, and
 *   every secret the DM deleted that the server stores and the document
 *   does not hold, unless it names 100 already.
 * - the device's copy reads back after every step, so it keeps later edits.
 * - the server loses no secret but one a DM deleted.
 * - once every save is answered and stored, the server holds the editor's
 *   secrets, but one another device deleted since, and none the DM
 *   deleted: every deletion reached it.
 */

type How = "stored" | "lostAfter" | "lostBefore";

type Step =
  | { kind: "delete"; pick: number }
  | { kind: "deleteAll" }
  | { kind: "add"; count: number }
  | { kind: "undo" }
  | { kind: "type"; text: string }
  | { kind: "send" }
  | { kind: "answer"; how: How | "later" | "refused" }
  | { kind: "otherDevice"; drop: number | null }
  | { kind: "keepMine" }
  | { kind: "reload"; stored: boolean }
  | { kind: "close"; out: How; last: How };

const how = fc.constantFrom<How>("stored", "lostAfter", "lostBefore");

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("delete" as const), pick: fc.nat(99) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "deleteAll" as const }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("add" as const), count: fc.oneof({ weight: 4, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.integer({ min: 2, max: SECRETS_MAX }) }) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "undo" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom("", "a", "ab", "Mira") }) },
  { weight: 4, arbitrary: fc.constant({ kind: "send" as const }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("answer" as const), how: fc.constantFrom("stored" as const, "lostAfter" as const, "lostBefore" as const, "later" as const, "refused" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("otherDevice" as const), drop: fc.option(fc.nat(99), { nil: null }) }) },
  { weight: 2, arbitrary: fc.constant({ kind: "keepMine" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reload" as const), stored: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("close" as const), out: how, last: how }) },
);

const LOST: SaveOutcome = { kind: "temporary", why: "network", retryAfter: null };

test("every deletion reaches the server within the route's 100 through conflicts, refusals, lost answers, reloads and closes, the copy stays readable, and no secret goes that the DM did not delete", () => {
  holds(
    fc.property(fc.nat(SECRETS_MAX), fc.array(step, { minLength: 1, maxLength: 60 }), (start, steps) => {
      let n = 0;
      const ids = () => secretId(++n);
      const store = new DeviceStore({ storage: () => new MemoryStorage(), lock: new QueueLock().lock, mark: testMark });
      const guard: Guard = { account: "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01", page: "55555555-5555-4555-8555-000000000001", epoch: "e", token: "t" };
      const server = new Server();
      server.secrets = Array.from({ length: start }, ids);
      let tab = new Tab({ read: server.read(), copy: null, ids, store, guard });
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

      /** A save as it goes: one the route takes, naming only secrets the DM deleted, and for autosave's own new save, every one it owes. */
      const check = (req: SaveRequest, own: boolean) => {
        if (checked.has(req.saveId)) return;
        checked.add(req.saveId);
        assert.ok(SaveBodyRequest.safeParse(req).success, `a save the route takes, ${req.deleted?.length ?? 0} deletions`);
        const held = new Set(secretIds(req.doc));
        const named = req.deleted ?? [];
        for (const id of named) {
          assert.ok(!held.has(id), "a save names a secret its own document holds");
          assert.ok(deletedHere.has(id), "a save names a secret the DM did not delete");
        }
        if (!own) return;
        const stored = new Set(tab.deletes.stored());
        for (const id of named) assert.ok(stored.has(id), "a save names a secret the stored set does not hold");
        if (named.length < SECRETS_MAX) for (const id of deletedHere) if (server.secrets.includes(id) && !held.has(id)) assert.ok(named.includes(id), "a save leaves out a deleted secret the server stores");
      };
      const send = () => {
        now += SAVE_EVERY_MS;
        const req = tab.take(now);
        if (req === null) return;
        check(req, true);
        inFlight = req;
      };
      const remember = () => {
        for (const id of server.secrets) everStored.add(id);
      };
      /** The copy as the device would keep it, which a new tab takes up with the page's fresh read. */
      const reopen = () => {
        const edits = tab.copy.edits();
        const record = parseRecord(tab.record());
        assert.ok(edits === null || record !== null, "the device's copy reads back");
        tab = new Tab({ read: server.read(), copy: record?.edits ?? null, ids, store, guard });
        undo = null;
      };

      for (const s of steps) {
        now += 1;
        switch (s.kind) {
          case "delete": {
            const id = tab.doc.secrets[s.pick % Math.max(1, tab.doc.secrets.length)];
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
            else if (s.how === "lostAfter") {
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
            tab.auto.keepMine(now);
            break;
          case "reload":
            // The tab goes with its save unanswered, whether or not the server stored it, and the next opening takes up
            // the device's copy: its pending save first and unchanged, then its body since (client/lib/pageCopy.ts).
            if (inFlight !== null && s.stored) server.apply(inFlight);
            inFlight = null;
            reopen();
            break;
          case "close": {
            // The page closes: its store answers the save out first, then sends each save the page handed it, the one
            // behind a save stored built on that save's revision, and one behind a save with no answer held unsent
            // (client/lib/pageStore.ts). The copy keeps what they leave, and the next opening takes it up.
            const out: SaveRequest | null = inFlight;
            inFlight = null;
            const queue = [...(out === null ? [] : [{ req: out, after: null, went: true }]), ...tab.close(now).map((c) => ({ ...c, went: false }))];
            const answers = new Map<string, SaveOutcome>();
            for (const item of queue) {
              let req = item.req;
              const before = item.after === null ? undefined : answers.get(item.after.saveId);
              if (before?.kind === "temporary") {
                tab.deletes.answered(req.saveId, LOST);
                answers.set(req.saveId, LOST);
                continue;
              }
              if (before?.kind === "saved") req = { ...req, baseRev: before.bodyRev };
              if (!item.went) {
                check(req, false);
                tab.sends(req);
              }
              const lost = item.went ? s.out : s.last;
              let outcome = lost === "lostBefore" ? LOST : server.apply(req);
              if (lost === "lostAfter") outcome = LOST;
              tab.deletes.answered(req.saveId, outcome);
              tab.copy.answered(req.saveId, outcome);
              answers.set(req.saveId, outcome);
              remember();
            }
            reopen();
            break;
          }
        }
        remember();
        for (const id of everStored) if (!server.secrets.includes(id)) assert.ok(deletedEver.has(id), "the server lost a secret no DM deleted");
        const edits = tab.copy.edits();
        if (edits !== null) {
          assert.notEqual(parseRecord(tab.record()), null, "the device's copy reads back");
          if (edits.body !== null) assert.ok(sameDoc(docOf(edits.body), tab.doc), "the copy keeps the editor's document");
        }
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
        if (halt?.kind === "conflict") tab.auto.keepMine(now);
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
    }),
    1_000,
  );
});

const body = (...ids: string[]): BodyJson => asBody({ secrets: ids, text: "" });
const save = (saveId: string, doc: BodyJson, deleted: string[] = []): SaveRequest => ({ baseRev: 0, saveId, doc, newLinks: {}, ...(deleted.length > 0 ? { deleted } : {}) });
const [L, M, N, A, B] = [1, 2, 3, 4, 5].map(secretId) as [string, string, string, string, string];
const [SAVE_1, SAVE_2] = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] as const;

test("a save names a deletion only while the stored secrets hold it and its document does not, until a stored save named it", () => {
  const deletes = new SecretDeletes();
  deletes.start(body(L, M), body(L, M));
  deletes.add(L);
  deletes.add(M);
  assert.deepEqual(deletes.deleted(body(L)), [M], "a secret the document holds again, as Use the newer page shows it, is no longer deleted");
  assert.deepEqual(deletes.pending(), [M]);
  deletes.sent(save(SAVE_1, body(L), [M]));
  assert.equal(deletes.owes(), true);
  deletes.answered(SAVE_1, { kind: "saved", bodyRev: 1 });
  assert.deepEqual(deletes.stored(), [L]);
  assert.deepEqual(deletes.deleted(body(L)), []);
  assert.equal(deletes.owes(), false);
});

test("deleting a secret only a save out carries waits for its answer: named once it is stored, dropped once it is refused or meets a conflict on its first try", () => {
  const out = () => {
    const deletes = new SecretDeletes();
    deletes.start(body(L), body(L));
    deletes.add(B);
    assert.deepEqual(deletes.pending(), [], "a secret no save carried is nothing to the server");
    deletes.sent(save(SAVE_1, body(L, N)));
    deletes.add(N);
    deletes.add(L);
    assert.deepEqual(deletes.kept(), [L, N], "the copy keeps the stored one first, then the one the save out carries");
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
  conflict.answered(SAVE_1, { kind: "conflict", bodyRev: 2 });
  assert.deepEqual(conflict.deleted(body()), [L]);
});

test("a save whose answer was lost and that then meets a conflict may be stored or not, so both its secrets and those it deleted are named", () => {
  const deletes = new SecretDeletes();
  deletes.start(body(L, M), body(L, M));
  deletes.add(M);
  deletes.sent(save(SAVE_1, body(L, N), [M]));
  deletes.answered(SAVE_1, LOST);
  deletes.add(N);
  deletes.answered(SAVE_1, { kind: "conflict", bodyRev: 3 });
  assert.deepEqual(deletes.stored(), [L, M, N]);
  assert.deepEqual(deletes.deleted(body(L)), [M, N]);
});

test("a closing page's last save behind the save out names first what that save leaves to name if it is stored, then what it named itself", () => {
  const deletes = new SecretDeletes();
  deletes.start(body(L, M), body(L, M));
  deletes.add(M);
  deletes.sent(save(SAVE_1, body(L, N), [M]));
  deletes.add(N);
  deletes.add(L);
  assert.deepEqual(deletes.deleted(body()), [L, N, M]);
});

test("a copy taken up starts from the page's read, not its draft: its deletions stay for the read's secrets and its pending save's, and its pending save is out", () => {
  const deletes = new SecretDeletes();
  // The read holds L and M. The copy's draft holds N, a secret no save carried, and its pending save carries A.
  deletes.start(body(L, M), body(N), { deleted: [L, A, B], pending: save(SAVE_2, body(M, A), [L]) });
  assert.deepEqual(deletes.stored(), [L, M]);
  assert.deepEqual(deletes.pending(), [L, A], "B was never stored nor carried, so it is dropped");
  deletes.add(N);
  assert.deepEqual(deletes.pending(), [L, A], "N is the draft's alone");
  deletes.answered(SAVE_2, { kind: "conflict", bodyRev: 4 });
  assert.deepEqual(deletes.stored(), [L, M, A], "the copy's pending save may have been stored before this tab read the page");
});

test("past what one save and the stored secrets can hold, as after a conflict that could not tell whether a save was stored, the copy keeps 200, the stored secrets' first", () => {
  const deletes = new SecretDeletes();
  const stored = Array.from({ length: SECRETS_MAX }, (_, i) => secretId(i));
  const first = Array.from({ length: SECRETS_MAX }, (_, i) => secretId(100 + i));
  const second = Array.from({ length: SECRETS_MAX }, (_, i) => secretId(200 + i));
  deletes.start(body(...stored), body(...stored));
  for (const id of stored) deletes.add(id);
  deletes.sent(save(SAVE_1, body(...first), stored));
  deletes.answered(SAVE_1, LOST);
  deletes.answered(SAVE_1, { kind: "conflict", bodyRev: 2 });
  for (const id of first) deletes.add(id);
  deletes.sent(save(SAVE_2, body(...second), deletes.deleted(body(...second))));
  for (const id of second) deletes.add(id);
  assert.equal(deletes.pending().length, 300);
  assert.deepEqual(deletes.kept(), [...stored, ...first]);
  assert.equal(deletes.deleted(body()).length, SECRETS_MAX);
});
