import assert from "node:assert/strict";
import { test } from "node:test";
import type { BodyJson } from "#shared/editor/check.ts";
import { SaveBodyRequest } from "#shared/editor/save.ts";
import { secretIds } from "#shared/editor/secrets.ts";
import { DeviceStore, parseRecord } from "./deviceStore.ts";
import { MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { PageCopy } from "./pageCopy.ts";
import { SecretDeletes } from "./secretDeletes.ts";

/*
 * A page's copy and its secrets (docs/design/m4-audiences.md, section 5.7):
 * a DM page's copy is marked as one, so an account that stops being a DM
 * loses it (D-261206-42), and the body since keeps the secrets **Delete
 * secret** deleted beside it, so a reload or the background sender still
 * deletes them (section 5.9).
 */

const BREE = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
const PAGE = "55555555-5555-4555-8555-000000000001";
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
      deleted: (body) => deletes.deleted(body),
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
  deletes.mayHold(asBody(S1));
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

test("past 100 secrets added and deleted offline, a save and the device's copy stay valid, and a deleted secret a save carried and lost the answer to is still named", () => {
  const deletes = new SecretDeletes();
  // The page was read holding S1.
  deletes.mayHold(asBody(S1));
  const copy = copyOf(true, deletes);
  for (let i = 0; i < 101; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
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
  // A save carries a new secret and its answer is lost, so the server may hold it: deleting it is named.
  const sent = "88888888-8888-4888-8888-888888888888";
  deletes.sending(asBody(sent));
  deletes.add(sent);
  assert.deepEqual(deletes.deleted(asBody("")), [S1, sent]);
});
