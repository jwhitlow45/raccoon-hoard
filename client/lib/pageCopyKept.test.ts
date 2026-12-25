import assert from "node:assert/strict";
import { test } from "node:test";
import type { BodyJson } from "#shared/editor/check.ts";
import { copyKey, DeviceStore, MAX_COPIES, type Edits, type Guard } from "./deviceStore.ts";
import { MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { PageCopy } from "./pageCopy.ts";
import { recordKnown, stillKnown } from "../editor/deviceCopy.ts";

/*
 * Whether the device holds what a page's copy keeps as the page closes
 * (H-M5A1-11): only a last write that landed, with a release that found the
 * copy still this tab's. **Reload** asks for the text a stop kept and for
 * the tab's deletions unless the copy holds them, and the words over that
 * text say whether it is kept on this device, so a closing whose last write
 * another tab, a gone record or a full device stopped must say not kept.
 * Whether the record holds an older text of this tab's is a second answer
 * (M5A1-FABLE-33): only after a write the device refused or had no room
 * for, never after another tab took the copy, whose text it may hold.
 * Which body the record holds is told with each write the device took, so
 * the editor can see another tab's write since (M5A1-ASTRA-20). So are the
 * edits of the title and the fields it holds from then on, which the tab
 * keeps in its own memory until they are named here (SOL-04).
 */

const BREE = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
const PAGE = "55555555-5555-4555-8555-000000000001";
const SESSION = "44444444-4444-4444-8444-444444444444";
const S1 = "11111111-1111-4111-8111-111111111111";

const asBody = (text: string): BodyJson => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

/** A page taken with its lock, its copy claimed, and the copy's changes written only by a flush or the closing. */
async function opened(deleted: string[] = [], landed?: (edits: Edits | null) => void): Promise<{ storage: MemoryStorage; store: DeviceStore; guard: Guard; copy: PageCopy<string> }> {
  const storage = new MemoryStorage();
  const store = new DeviceStore({ storage: () => storage, lock: new QueueLock().lock, mark: testMark });
  const adopted = await store.adopt({ stored: store.epochRaw(), count: 0 }, BREE, SESSION, () => true);
  assert.equal(adopted.kind, "adopted");
  const guard: Guard = { account: BREE, page: PAGE, epoch: adopted.kind === "adopted" ? adopted.epoch : "", token: "this-tab" };
  return { storage, store, guard, copy: await copyOn(store, guard, deleted, landed) };
}

/** The page's copy claimed under `guard`, as a page screen of that tab takes it. */
async function copyOn(store: DeviceStore, guard: Guard, deleted: string[] = [], landed?: (edits: Edits | null) => void): Promise<PageCopy<string>> {
  assert.equal((await store.claim(guard)).kind, "ok");
  return new PageCopy<string>(
    {
      store,
      guard,
      campaign: CAMPAIGN,
      title: () => "Saltmere",
      same: (a, b) => a === b,
      json: asBody,
      deleted: () => deleted,
      schedule: () => () => undefined,
      now: () => 0,
      stopped: () => undefined,
      changed: () => undefined,
      ...(landed === undefined ? {} : { landed }),
    },
    { ackRev: 1, ackDoc: "Stored.", pending: null, pendingDoc: null, latest: null, edits: null },
  );
}

test("a closing whose last write landed holds the words and the deletions, and one with nothing to keep holds nothing to ask for", async () => {
  const words = await opened();
  words.copy.edited("Typed last.");
  assert.equal(await words.copy.close(), "ok");
  assert.equal(words.copy.state(), "kept");
  assert.equal(words.copy.older(), false);
  assert.ok(JSON.stringify(words.store.record(BREE, PAGE)?.edits?.body).includes("Typed last."));

  const deletion = await opened([S1]);
  assert.equal(await deletion.copy.close(), "ok");
  assert.equal(deletion.copy.state(), "kept");
  assert.deepEqual(deletion.store.record(BREE, PAGE)?.edits?.deleted, [S1]);

  const nothing = await opened();
  assert.equal(await nothing.copy.close(), "ok");
  assert.equal(nothing.copy.state(), "none");
});

test("a copy another tab took before the closing's last write holds nothing of this tab's, its words or its deletions, though its earlier write landed", async () => {
  for (const deleted of [[], [S1]]) {
    const { store, guard, copy } = await opened(deleted);
    copy.edited("Typed first.");
    assert.equal(await copy.flush(), "ok");
    assert.equal(copy.state(), "kept");
    // Another tab takes the page and its copy, as Edit here does, before this tab's closing writes.
    assert.equal((await store.claim({ ...guard, token: "other-tab" })).kind, "ok");
    copy.edited("Typed last.");
    assert.equal(await copy.close(), "taken");
    assert.equal(copy.state(), "unkept", deleted.length > 0 ? "the deletions" : "the words");
    assert.equal(copy.older(), false, "the record is the other tab's");
  }
});

test("a copy another tab took after the closing's last write landed, before its release, counts as not kept, erring toward asking", async () => {
  const { store, guard, copy } = await opened([S1]);
  const release = store.release.bind(store);
  store.release = async (g) => {
    assert.equal((await store.claim({ ...guard, token: "other-tab" })).kind, "ok");
    return release(g);
  };
  copy.edited("Typed last.");
  assert.equal(await copy.close(), "taken");
  assert.equal(copy.state(), "unkept");
  assert.equal(copy.older(), false, "the record is the other tab's");
});

test("a copy whose record went, or whose sign-in ended, before the closing's last write holds nothing", async () => {
  const gone = await opened([S1]);
  assert.equal(await gone.copy.flush(), "ok");
  gone.storage.removeItem(copyKey(BREE, PAGE));
  assert.equal(await gone.copy.close(), "gone");
  assert.equal(gone.copy.state(), "unkept");
  assert.equal(gone.copy.older(), false);

  const ended = await opened([S1]);
  assert.equal(await ended.copy.flush(), "ok");
  await ended.store.adopt({ stored: ended.store.epochRaw(), count: 0 }, BREE, "55555555-5555-4555-8555-555555555555", () => true);
  assert.equal(await ended.copy.close(), "ended");
  assert.equal(ended.copy.state(), "unkept");
  assert.equal(ended.copy.older(), false);
});

test("a closing whose last write the device refused holds only older edits, though the release then answers ok", async () => {
  for (const deleted of [[], [S1]]) {
    const { storage, store, guard, copy } = await opened(deleted);
    copy.edited("Typed first.");
    assert.equal(await copy.flush(), "ok");
    storage.full = true;
    copy.edited("Typed last.");
    assert.equal(await copy.close(), "refused");
    // The release found the older edits in the record and left them, so its own answer was ok.
    assert.equal(await store.release(guard), "ok");
    assert.ok(JSON.stringify(store.record(BREE, PAGE)?.edits?.body).includes("Typed first."));
    assert.equal(copy.state(), "unkept", deleted.length > 0 ? "the deletions" : "the words");
    assert.equal(copy.older(), true, "the record holds this tab's older text");
  }
});

test("each write the device took tells the body the record holds from then on, a refused one tells nothing, and another tab's write leaves the record on another body (M5A1-ASTRA-20)", async () => {
  const heard: Array<Edits | null> = [];
  const { storage, store, guard, copy } = await opened([], (edits) => heard.push(edits));
  copy.edited("Typed first.");
  assert.equal(await copy.flush(), "ok");
  assert.equal(heard.length, 1);
  assert.deepEqual(heard[0]?.body, store.record(BREE, PAGE)?.edits?.body);
  storage.full = true;
  copy.edited("Typed last.");
  assert.equal(await copy.close(), "refused");
  assert.equal(heard.length, 1, "a refused write tells nothing");
  assert.deepEqual(store.record(BREE, PAGE)?.edits?.body, heard[0]?.body, "the record still holds the body told");
  // Room again: another tab takes the page and writes its own text, which this tab's copy never hears.
  storage.full = false;
  const other = await copyOn(store, { ...guard, token: "other-tab" });
  other.edited("Written in the other tab.");
  assert.equal(await other.flush(), "ok");
  assert.equal(heard.length, 1);
  assert.notDeepEqual(store.record(BREE, PAGE)?.edits?.body, heard[0]?.body);
  assert.equal(copy.older(), true, "this tab's own answer is unchanged, so the take-up must compare the record");
  assert.equal(stillKnown(recordKnown(heard[0] ?? null), store.record(BREE, PAGE)?.edits ?? null), false, "which another tab's text left neither by its stamp nor by its body");
});

test("a closing the device had no room for holds this tab's older text at most, as a refused one does", async () => {
  const { store, guard, copy } = await opened();
  copy.edited("Typed last.");
  const some = copy.edits();
  assert.ok(some !== null);
  // Twenty other pages keep copies, so this page's first edits would be a 21st.
  for (let n = 0; n < MAX_COPIES; n++) {
    const other: Guard = { ...guard, page: `55555555-5555-4555-8555-1${String(n).padStart(11, "0")}` };
    assert.equal((await store.claim(other)).kind, "ok");
    assert.equal(await store.write(other, some), "ok");
  }
  assert.equal(await copy.close(), "full");
  assert.equal(copy.state(), "unkept");
  assert.equal(copy.older(), true);
});

test("a copy names the edits the device holds only once a write of its landed, a last one it hears of after it ended included (SOL-04)", async () => {
  const { store, storage, copy } = await opened();
  const heard: string[][] = [];
  copy.onWritten((written) => void heard.push(written.map(([, { id }]) => id)));
  const typed = (value: string, id: string) => copy.drafts({ fields: { status: value }, typed: { status: { id, at: 1 } } });
  typed("alive", "a.1");
  assert.deepEqual(heard, [], "nothing is written yet");
  assert.equal(await copy.flush(), "ok");
  typed("missing", "a.2");
  storage.full = true;
  assert.equal(await copy.flush(), "refused");
  assert.deepEqual(heard, [["a.1"]], "the device has the older one alone");
  storage.full = false;
  const last = copy.flush();
  copy.end();
  await last;
  assert.deepEqual(heard, [["a.1"], ["a.2"]]);
  assert.deepEqual(store.record(BREE, PAGE)?.edits?.drafts?.fields, { status: "missing" });
});

test("a copy that ended before it closed counts nothing typed after its last write as kept, and a second close changes no answer (M5A1-ASTRA-19)", async () => {
  const { store, copy } = await opened();
  copy.edited("Typed first.");
  assert.equal(await copy.flush(), "ok");
  copy.edited("Typed after the last write.");
  copy.end();
  assert.equal(await copy.close(), "ended");
  assert.equal(copy.state(), "unkept");
  assert.equal(copy.older(), false);
  assert.ok(!JSON.stringify(store.record(BREE, PAGE)?.edits?.body).includes("after the last write"), "nothing was written");

  const closed = await opened();
  closed.copy.edited("Typed last.");
  assert.equal(await closed.copy.close(), "ok");
  assert.equal(await closed.copy.close(), "ended");
  assert.equal(closed.copy.state(), "kept", "the first close's answer stands");
});
