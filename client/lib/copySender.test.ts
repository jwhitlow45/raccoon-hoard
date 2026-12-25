import assert from "node:assert/strict";
import { test } from "node:test";
import type { BodyJson } from "#shared/editor/check.ts";
import { secretIds, spliceDocument } from "#shared/editor/secrets.ts";
import type { Page, PropertiesInput } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { CopySender, unsent } from "./copySender.ts";
import { DeviceStore, MAX_KEPT, waitsOnPerson, type Edits, type Guard, type KeptField, type StorageLock } from "./deviceStore.ts";
import { EDITOR_WORDS } from "./editorWords.ts";
import { MemoryStorage, QueueLock, testMark } from "./deviceTesting.ts";
import { EpochKeeper } from "./epoch.ts";
import { PAGE_WORDS } from "./pageWords.ts";
import { PageCopy } from "./pageCopy.ts";
import { onlyKey } from "./typedEdits.ts";
import { recordKnown, stillKnown } from "../editor/deviceCopy.ts";

/*
 * Sending the copies kept on a device (docs/design/m3-pages.md, section
 * 5.6, section 12's Device copies row): at start, the pending save first,
 * exactly as it was sent, then the edits since, then the properties, in
 * the order the copies were written, under each page's lock. A conflict
 * stays for the header, a page gone takes its copy, a role that no longer
 * writes keeps it, a field value the type lost is kept apart, and nothing
 * goes once the epoch the run began under moved.
 */

const BREE = "6f1c1d8e-8a43-4a8e-9a55-0e8e8a7d6c01";
const S1 = "11111111-1111-4111-8111-111111111111";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
const P1 = "55555555-5555-4555-8555-000000000001";
const P2 = "55555555-5555-4555-8555-000000000002";

function body(text: string): BodyJson {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
}

function textOf(doc: unknown): string {
  return ((doc as BodyJson).content?.[0] as { content?: Array<{ text: string }> } | undefined)?.content?.[0]?.text ?? "";
}

/**
 * A server of one campaign's pages, as the routes answer: saves by revision
 * and save ID, and properties last write wins, except Other names, which go
 * only over the list they were built on (M4-NAMES-BASE), and a title that
 * says which it knows of, which goes over no other (D-261223-47).
 */
/** What a copy's title was typed over in these tests: the title every page starts with. */
const OVER_SALTMERE = { title: ["Saltmere"] };

class Server {
  readonly pages = new Map<string, { rev: number; body: string; lastSave: string | null; type: string; fields: Record<string, unknown>; title: string; names: string[]; canEdit: boolean; secrets: string[] }>();
  readonly sent: string[] = [];
  offline = false;
  /** New links whose targets the server refuses, as for a page gone, and the last body each page stored. */
  readonly refused = new Set<string>();
  readonly stored = new Map<string, unknown>();
  /** A handle every save is refused for, as from a server that refuses without end. */
  refuseAlways: string | null = null;
  /** Fields the page's type no longer has. */
  readonly gone = new Set(["status"]);
  /** Every title refused, as one written before another DM set or removed the page's alias. */
  aliasChanged = false;
  /** Every title and value only some read refused, as one typed before another DM shared the real name or the value with the party. */
  moreSee = false;
  /** Every save refused as past its audience's bytes. */
  spaceFull = false;
  /** Each save's `newLinks`, in the order they came. */
  readonly newLinks: Array<Record<string, string>> = [];
  /** Runs before each properties write, as another device's change landing first. */
  beforeProps: (() => void) | null = null;
  /** Whether the account is a DM of the campaign, whose answers carry the audience's Players (docs/design/m4-audiences.md, section 5.3). */
  dm = true;
  /** Each save's `deleted`, in the order they came. */
  readonly deleted: Array<string[] | undefined> = [];

  add(id: string, rev = 0): void {
    this.pages.set(id, { rev, body: "", lastSave: null, type: "place", fields: {}, title: "Saltmere", names: [], canEdit: true, secrets: [] });
  }

  page(id: string): Page {
    this.sent.push(`read ${id}`);
    if (this.offline) throw new ApiError(0, "network", null);
    const p = this.pages.get(id);
    if (!p) throw new ApiError(404, "not_found", null);
    // Spliced as the client's read gives it (client/lib/api.ts), each secret after the page's one block.
    const secrets = p.secrets.map((s) => ({ id: s, at: 1, body: { type: "doc" as const, content: [{ type: "paragraph" }] }, updatedAt: "" }));
    return { id, type: "place", title: p.title, audience: this.dm ? { kind: "party", readers: [] } : { kind: "party" }, fields: p.names.length === 0 ? {} : { other_names: [...p.names] }, body: spliceDocument(body(p.body), secrets), bodyRev: p.canEdit ? p.rev : null, links: {}, updatedAt: "", canEdit: p.canEdit, trashed: false, trash: null, images: [], cover: null, secrets };
  }

  save(id: string, req: SaveRequest): { bodyRev: number } {
    this.sent.push(`save ${id} ${req.baseRev} ${textOf(req.doc)} ${req.saveId}`);
    this.newLinks.push(req.newLinks);
    this.deleted.push(req.deleted);
    if (this.offline) throw new ApiError(0, "network", null);
    const p = this.pages.get(id);
    if (!p) throw new ApiError(404, "not_found", null);
    if (!p.canEdit) throw new ApiError(403, "read_only", null);
    if (p.lastSave === req.saveId && p.rev === req.baseRev + 1) return { bodyRev: p.rev };
    if (p.rev !== req.baseRev) throw new ApiError(409, "page_changed", null, { bodyRev: p.rev, secrets: [...p.secrets].sort() });
    if (this.refuseAlways !== null) throw new ApiError(400, "link_refused", null, { links: [this.refuseAlways] });
    if (this.spaceFull) throw new ApiError(409, "page_space", null, { max: 1, cap: "campaign" });
    const refused = Object.keys(req.newLinks).filter((h) => this.refused.has(h) && JSON.stringify(req.doc).includes(h));
    if (refused.length > 0) throw new ApiError(400, "link_refused", null, { links: refused.sort() });
    this.stored.set(id, req.doc);
    // The save route's rule for secrets: those the document holds, and each stored one it leaves out that `deleted` does not name.
    const held = secretIds(req.doc);
    p.secrets = [...held, ...p.secrets.filter((s) => !held.includes(s) && !(req.deleted ?? []).includes(s))];
    p.rev += 1;
    p.body = textOf(req.doc);
    p.lastSave = req.saveId;
    return { bodyRev: p.rev };
  }

  props(id: string, props: PropertiesInput): unknown {
    this.sent.push(`props ${id} ${JSON.stringify(props)}`);
    const p = this.pages.get(id);
    if (!p) throw new ApiError(404, "not_found", null);
    for (const key of Object.keys(props.fields ?? {})) if (this.gone.has(key)) throw new ApiError(400, "invalid_body", null, { field: `fields.${key}` });
    this.beforeProps?.();
    if (props.otherNames !== undefined) {
      if (props.otherNamesBase === undefined) throw new ApiError(400, "invalid_body", null, { field: "otherNamesBase" });
      const same = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
      if (!same(p.names, props.otherNamesBase) && !same(p.names, props.otherNames)) throw new ApiError(409, "names_changed", null, { names: [...p.names] });
    }
    const known = props.base?.title;
    if (props.title !== undefined && known !== undefined && p.title !== props.title && !known.includes(p.title)) throw new ApiError(409, "title_changed", null);
    if (this.aliasChanged && props.title !== undefined) throw new ApiError(409, "alias_changed", null);
    const part = props.title === undefined ? Object.keys(props.trueValues ?? {})[0] : "title";
    if (this.moreSee && part !== undefined) throw new ApiError(409, "audience_changed", null, { part, audience: { kind: "party", readers: [] }, value: "Saltmere" });
    if (props.title !== undefined) p.title = props.title;
    if (props.otherNames !== undefined) p.names = [...props.otherNames];
    Object.assign(p.fields, props.fields ?? {});
    return {};
  }
}

/**
 * `hoard.storage` as another tab may hold it a while: once paused, every
 * run waits, in the order asked, until it is resumed.
 */
class PausedLock {
  #paused = false;
  readonly #waiting: Array<() => void> = [];
  pause(): void {
    this.#paused = true;
  }
  resume(): void {
    this.#paused = false;
    while (!this.#paused && this.#waiting.length > 0) this.#waiting.shift()?.();
  }
  readonly lock: StorageLock = <T>(run: () => T): Promise<T> => {
    if (!this.#paused) return Promise.resolve(run());
    return new Promise<T>((resolve, reject) =>
      this.#waiting.push(() => {
        try {
          resolve(run());
        } catch (err) {
          reject(err);
        }
      }),
    );
  };
}

/** A gate a fake request waits at until the test opens it, and a promise that settles once a request reached it. */
function gate(): { open: () => void; wait: () => Promise<void>; reached: Promise<void> } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  let reach = () => {};
  const reached = new Promise<void>((resolve) => (reach = resolve));
  return {
    open,
    wait: () => {
      reach();
      return opened;
    },
    reached,
  };
}

function setUp(storageLock: StorageLock = new QueueLock().lock) {
  const storage = new MemoryStorage();
  const store = new DeviceStore({ storage: () => storage, lock: storageLock, mark: testMark });
  const epochs = new EpochKeeper({ store, post: () => undefined });
  const server = new Server();
  const held = new Set<string>();
  /** Pages whose lock another tab took, or asked for, while the run held it. */
  const lost = new Set<string>();
  let ids = 0;
  let signedOut = 0;
  /** The account the tab shows signed in, null once its sign-in ended on screen while the epoch stays, as after a 401. */
  let shown: string | null = BREE;
  /** Pages whose copies a 404 took, as the page screen hears of them. */
  const gone: string[] = [];
  /** Pages whose copies went because the account is no DM there any more. */
  const formerDm: string[] = [];
  const sender = new CopySender({
    store,
    epochs,
    account: () => shown,
    withPageLock: async (_account, page, run) => {
      if (held.has(page)) return null;
      held.add(page);
      try {
        return await run(() => !lost.has(page));
      } finally {
        held.delete(page);
      }
    },
    net: {
      read: async (_c, page) => server.page(page),
      saveBody: async (_c, page, req) => server.save(page, req),
      setProperties: async (_c, page, props) => server.props(page, props),
    },
    token: () => `sender-${++ids}`,
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
    signedOut: () => signedOut++,
    gone: (page) => gone.push(page),
    formerDm: (page) => formerDm.push(page),
  });
  return { storage, store, epochs, server, held, lost, sender, gone, formerDm, signedOut: () => signedOut, show: (account: string | null) => (shown = account) };
}

function edits(over: Partial<Edits>): Edits {
  return { campaign: CAMPAIGN, title: "Saltmere", at: 1, ackRev: 0, pending: null, body: null, newLinks: {}, props: null, kept: [], lines: [], stuck: null, ...over };
}

async function keep(store: DeviceStore, epochs: EpochKeeper, page: string, e: Edits): Promise<void> {
  const guard: Guard = { account: BREE, page, epoch: epochs.mine() ?? "", token: "editor" };
  assert.equal((await store.claim(guard)).kind, "ok");
  assert.equal(await store.write(guard, e), "ok");
}

const SAVE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

test("the pending save goes first and unchanged, then the edits since from its revision, and the copy goes once both are stored", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ pending: { baseRev: 0, saveId: SAVE_A, doc: body("first"), newLinks: {} }, body: body("first and more") }));
  await sender.run();
  assert.deepEqual(server.sent.slice(0, 2), [`read ${P1}`, `save ${P1} 0 first ${SAVE_A}`]);
  assert.match(server.sent[2] ?? "", new RegExp(`^save ${P1} 1 first and more `));
  assert.equal(server.pages.get(P1)?.body, "first and more");
  assert.equal(store.copies(BREE).length, 0);
});

test("a pending save the server stored before its answer was lost is answered by its save ID, so the edits since never conflict", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.save(P1, { baseRev: 0, saveId: SAVE_A, doc: body("first"), newLinks: {} });
  await keep(store, epochs, P1, edits({ pending: { baseRev: 0, saveId: SAVE_A, doc: body("first"), newLinks: {} }, body: body("second") }));
  await sender.run();
  assert.equal(server.pages.get(P1)?.body, "second");
  assert.equal(server.pages.get(P1)?.rev, 2);
  assert.equal(store.copies(BREE).length, 0);
});

test("copies go oldest first, and a conflict stays, marked for the header, with the edits as the body since", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1, 3);
  server.add(P2);
  await keep(store, epochs, P2, edits({ at: 2, body: body("two") }));
  await keep(store, epochs, P1, edits({ at: 1, body: body("one") }));
  await sender.run();
  assert.deepEqual(
    server.sent.filter((s) => s.startsWith("read")),
    [`read ${P1}`, `read ${P2}`],
  );
  const left = store.copies(BREE);
  assert.deepEqual(
    left.map((c) => [c.page, c.edits.stuck, textOf(c.edits.body)]),
    [[P1, "conflict", "one"]],
  );
  assert.equal(server.pages.get(P2)?.body, "two");
});

test("offline, the run stops and every copy stays as it was", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.offline = true;
  await keep(store, epochs, P1, edits({ body: body("one") }));
  const before = JSON.stringify(store.copies(BREE));
  await sender.run();
  assert.equal(JSON.stringify(store.copies(BREE)), before);
});

test("a page gone takes its copy, and tells the page screen, and a role that no longer writes keeps it, marked", async () => {
  const { store, epochs, server, sender, gone } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P2);
  const p2 = server.pages.get(P2);
  if (p2) p2.canEdit = false;
  await keep(store, epochs, P1, edits({ at: 1, body: body("gone") }));
  await keep(store, epochs, P2, edits({ at: 2, body: body("kept") }));
  await sender.run();
  assert.deepEqual(
    store.copies(BREE).map((c) => [c.page, c.edits.stuck]),
    [[P2, "read_only"]],
  );
  assert.equal(server.sent.some((s) => s.startsWith("save")), false);
  // Whichever meets the 404 first, the sender or the page screen, the screen says the unsaved changes went.
  assert.deepEqual(gone, [P1]);
});

test("a field value the page's type no longer has is kept apart, and the rest of the properties go (M3-ASTRA-10)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ props: { title: "Saltmere Docks", base: OVER_SALTMERE, fields: { status: "destroyed", population: 40 } } }));
  await sender.run();
  assert.equal(server.pages.get(P1)?.title, "Saltmere Docks");
  assert.equal(server.pages.get(P1)?.fields.population, 40);
  const left = store.copies(BREE);
  assert.deepEqual(
    left.map((c) => [c.edits.props, c.edits.kept]),
    [[null, [{ key: "status", label: "Status", value: "destroyed" }]]],
  );
});

for (const what of ["title", "status"] as const) {
  test(`a refused ${what} kept apart leaves the copy with its edit, so one request goes and the copy waits for no other run (TWS-06)`, async () => {
    const { store, epochs, server, sender } = setUp();
    await epochs.adopt(epochs.ticket(), BREE, S1);
    server.add(P1);
    const typed = { [what]: { id: "tab.1", at: 1 } };
    server.beforeProps = () => (server.pages.get(P1)!.title = "Renamed elsewhere");
    await keep(store, epochs, P1, edits({ props: what === "title" ? { title: "Birch", base: OVER_SALTMERE, typed } : { fields: { status: "destroyed" }, typed } }));
    const asked = () => server.sent.filter((s) => s.startsWith("props ")).length;
    await sender.run();
    assert.equal(asked(), 1);
    assert.equal(store.record(BREE, P1)?.edits?.props, null);
    assert.deepEqual(store.record(BREE, P1)?.edits?.kept.map((k) => k.key), [what]);
    await sender.run();
    assert.equal(asked(), 1);
  });
}

test("properties that hold nothing but the edit of a value gone count as none: no request goes for them, and no copy is listed (TWS-06)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ props: { typed: { title: { id: "tab.1", at: 1 } } } }));
  assert.deepEqual(store.copies(BREE), []);
  await sender.run();
  assert.deepEqual(server.sent, []);
});

test("a page another tab holds is its own to send, and a run whose epoch moved sends and writes nothing", async () => {
  const { store, epochs, server, sender, held, storage } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ body: body("one") }));
  held.add(P1);
  await sender.run();
  assert.deepEqual(server.sent, []);
  held.delete(P1);
  // A sign-out elsewhere: the epoch is gone, and so the run sends nothing.
  storage.items.delete("hoard.epoch");
  await sender.run();
  assert.deepEqual(server.sent, []);
});

test("a sign-out in another tab while a page is read stops the run before its pending save goes", async () => {
  const { store, epochs, server, sender, storage } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ pending: { baseRev: 0, saveId: SAVE_A, doc: body("one"), newLinks: {} } }));
  const read = server.page.bind(server);
  server.page = (id) => {
    const page = read(id);
    // Another tab signs out while this read is out: the epoch goes before the answer comes.
    storage.items.delete("hoard.epoch");
    return page;
  };
  await sender.run();
  assert.deepEqual(
    server.sent.filter((s) => s.startsWith("save")),
    [],
  );
});

test("a takeover while the run's read is out sends nothing of the copy, its pending save nor its properties, by the holder's token or the lock's loss (M3D-ASTRA-02)", async () => {
  for (const how of ["claim", "steal", "edit here"] as const) {
    for (const what of ["pending", "props"] as const) {
      const { store, epochs, server, sender, lost } = setUp();
      await epochs.adopt(epochs.ticket(), BREE, S1);
      server.add(P1);
      await keep(store, epochs, P1, what === "pending" ? edits({ pending: { baseRev: 0, saveId: SAVE_A, doc: body("one"), newLinks: {} } }) : edits({ props: { title: "Saltmere Docks", base: OVER_SALTMERE } }));
      const read = server.page.bind(server);
      server.page = (id) => {
        const page = read(id);
        // Another tab takes the page as this read is out: it claims the copy, steals the lock, or asks with Edit here.
        if (how === "claim") void store.claim({ account: BREE, page: P1, epoch: epochs.mine() ?? "", token: "other-tab" });
        else lost.add(P1);
        return page;
      };
      await sender.run();
      assert.deepEqual(
        server.sent.filter((s) => !s.startsWith("read")),
        [],
        `${how}, ${what}`,
      );
      assert.equal(server.pages.get(P1)?.title, "Saltmere", `${how}, ${what}`);
    }
  }
});

test("copies stopped on a conflict or a refusal wait for their page, and the run reads only those a role, an archive or the trash stopped (D-261202-37)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  const P3 = "55555555-5555-4555-8555-000000000003";
  for (const p of [P1, P2, P3]) server.add(p);
  await keep(store, epochs, P1, edits({ at: 1, body: body("mine"), stuck: "conflict" }));
  await keep(store, epochs, P2, edits({ at: 2, body: body("refused"), stuck: "refused" }));
  await keep(store, epochs, P3, edits({ at: 3, body: body("now writable"), stuck: "read_only" }));
  await sender.run();
  assert.deepEqual(server.sent.filter((s) => s.startsWith("read")), [`read ${P3}`]);
  assert.equal(server.pages.get(P3)?.body, "now writable");
  assert.deepEqual(
    store.copies(BREE).map((c) => [c.page, c.edits.stuck]),
    [
      [P1, "conflict"],
      [P2, "refused"],
    ],
  );
});

test("a run that meets a temporary failure says so, with the server's Retry-After, so it goes again on autosave's steps (M3D-ASTRA-08)", async () => {
  for (const failure of ["503", "lost"] as const) {
    const { store, epochs, server, sender } = setUp();
    await epochs.adopt(epochs.ticket(), BREE, S1);
    server.add(P1);
    await keep(store, epochs, P1, edits({ body: body("one") }));
    const save = server.save.bind(server);
    server.save = (id, req) => {
      server.save = save;
      if (failure === "503") throw new ApiError(503, "internal", 4);
      throw new ApiError(0, "network", null);
    };
    assert.deepEqual(await sender.run(), { temporary: true, retryAfter: failure === "503" ? 4 : null }, failure);
    assert.equal(store.copies(BREE).length, 1, failure);
    assert.deepEqual(await sender.run(), { temporary: false, retryAfter: null }, failure);
    assert.equal(server.pages.get(P1)?.body, "one", failure);
    assert.equal(store.copies(BREE).length, 0, failure);
  }
});

test("an answer that cannot be read, to the read or to the properties, fails for now and goes again, as autosave counts it (M3D-ASTRA-08)", async () => {
  for (const where of ["read", "props"] as const) {
    const { store, epochs, server, sender } = setUp();
    await epochs.adopt(epochs.ticket(), BREE, S1);
    server.add(P1);
    await keep(store, epochs, P1, edits({ props: { title: "Birch", base: OVER_SALTMERE } }));
    // An answer that is not JSON, as `api.ts` meets it: a SyntaxError, not an ApiError.
    if (where === "read") {
      const page = server.page.bind(server);
      server.page = (id) => {
        server.page = page;
        throw new SyntaxError("Unexpected token < in JSON at position 0");
      };
    } else {
      const props = server.props.bind(server);
      server.props = (id, input) => {
        server.props = props;
        throw new SyntaxError("Unexpected end of JSON input");
      };
    }
    assert.deepEqual(await sender.run(), { temporary: true, retryAfter: null }, where);
    assert.equal(store.copies(BREE).length, 1, where);
    assert.deepEqual(await sender.run(), { temporary: false, retryAfter: null }, where);
    assert.equal(server.pages.get(P1)?.title, "Birch", where);
    assert.equal(store.copies(BREE).length, 0, where);
  }
});

test("a page gone takes its copy though another tab took it while the run's read was out, and that tab's next write finds it gone (M3D-SEC-09)", async () => {
  const { store, epochs, server, sender, gone } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ body: body("unsaved") }));
  const other: Guard = { account: BREE, page: P1, epoch: epochs.mine() ?? "", token: "other-tab" };
  server.page = (id) => {
    // Another tab takes the page as this read is out, then the account loses access to it.
    void store.claim(other);
    server.pages.delete(id);
    throw new ApiError(404, "not_found", null);
  };
  await sender.run();
  assert.equal(store.record(BREE, P1), null, "the copy went with its page");
  assert.deepEqual(gone, [P1]);
  assert.equal(await store.write(other, edits({ body: body("more") })), "gone");
  assert.equal(store.record(BREE, P1), null);
});


test("each part of the run's fence stops it before the next request: the sign-in on screen, this tab's epoch, and a hold asked for before its claim (round 3)", async () => {
  for (const part of ["sign-in", "this tab's epoch", "hold"] as const) {
    const { store, epochs, server, sender, lost, show } = setUp();
    await epochs.adopt(epochs.ticket(), BREE, S1);
    server.add(P1);
    await keep(store, epochs, P1, edits({ pending: { baseRev: 0, saveId: SAVE_A, doc: body("one"), newLinks: {} } }));
    if (part === "hold") lost.add(P1);
    const read = server.page.bind(server);
    server.page = (id) => {
      // The sign-in on screen ends with the epoch kept (a 401), or this tab begins another sign-in, which drops its epoch.
      if (part === "sign-in") show(null);
      if (part === "this tab's epoch") epochs.forsake();
      return read(id);
    };
    await sender.run();
    assert.deepEqual(
      server.sent.filter((s) => !s.startsWith("read")),
      [],
      part,
    );
    // A run whose hold was asked for before its claim landed writes nothing over the holder's token.
    if (part === "hold") assert.equal(store.record(BREE, P1)?.holder, "editor");
  }
});

test("a page gone answered once the sign-in on screen ended, with the epoch kept, deletes nothing (round 3)", async () => {
  const { store, epochs, server, sender, show, gone } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ body: body("unsaved") }));
  server.page = () => {
    show(null);
    throw new ApiError(404, "not_found", null);
  };
  await sender.run();
  assert.notEqual(store.record(BREE, P1), null);
  assert.deepEqual(gone, []);
});

test("a key the person wrote in another tab while the run sends the body is read again before the properties go, and never goes over theirs (M3D-R4-OPUS-2)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ body: body("since"), props: { title: "Older", base: OVER_SALTMERE, fields: { class: "F1" } } }));
  const save = server.save.bind(server);
  server.save = (id, req) => {
    // While the body goes, the person writes the title in a page screen that keeps no copy, which takes it from the copy.
    void store.strip(BREE, epochs.mine() ?? "", id, { title: { id: "typed since", at: 1 } });
    return save(id, req);
  };
  await sender.run();
  assert.deepEqual(
    server.sent.filter((line) => line.startsWith("props")),
    [`props ${P1} {"fields":{"class":"F1"}}`],
    "the title the person wrote over never went",
  );
  assert.equal(server.pages.get(P1)?.title, "Saltmere");
});

test("a copy's title goes over the titles the copy knows of alone: over another it is kept apart with its words, and the body, the fields and the Other names of the copy still go (D-261223-47)", async () => {
  const everything = { body: body("mine"), props: { title: "Birch", base: OVER_SALTMERE, otherNames: ["Ash"], otherNamesBase: [], fields: { class: "F1" } } };
  for (const [now, title, kept] of [
    // The title it was typed over, as also once another DM renamed the page and named it back.
    ["Saltmere", "Birch", null],
    // The server has it already, its answer lost.
    ["Birch", "Birch", null],
    // Another DM's name, given since.
    ["Drowned Saltmere", "Drowned Saltmere", { key: "title", label: "Title", value: "Birch", why: PAGE_WORDS.titleChanged }],
  ] as const) {
    const { server, store, epochs, sender } = setUp();
    await epochs.adopt(epochs.ticket(), BREE, S1);
    server.add(P1);
    server.pages.get(P1)!.title = now;
    await keep(store, epochs, P1, edits(everything));
    await sender.run();
    const page = server.pages.get(P1)!;
    assert.deepEqual([page.title, page.body, page.fields, page.names], [title, "mine", { class: "F1" }, ["Ash"]], now);
    assert.deepEqual(store.record(BREE, P1)?.edits?.kept ?? [], kept === null ? [] : [kept], now);
    assert.equal(store.record(BREE, P1)?.edits?.props ?? null, null, "nothing left to send");
    // Kept apart, it waits for the person: no later run sends it.
    server.sent.length = 0;
    await sender.run();
    assert.deepEqual(server.sent.filter((line) => line.startsWith("props")), [], now);
  }
});

test("a title sent before another whose answer was lost is one the copy knows of, so the later title goes over it (D-261223-47)", async () => {
  const { server, store, epochs, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.pages.get(P1)!.title = "Bir";
  await keep(store, epochs, P1, edits({ props: { title: "Birch", base: { title: ["Saltmere", "Bir"] } } }));
  await sender.run();
  assert.equal(server.pages.get(P1)?.title, "Birch");
  assert.equal(store.record(BREE, P1)?.edits ?? null, null);
});

test("a title in a copy from before copies kept what it was typed over is never sent: done when the page holds it, else kept apart, and the rest goes (D-261223-47)", async () => {
  for (const now of ["Birch", "Saltmere"]) {
    const { server, store, epochs, sender } = setUp();
    await epochs.adopt(epochs.ticket(), BREE, S1);
    server.add(P1);
    server.pages.get(P1)!.title = now;
    await keep(store, epochs, P1, edits({ props: { title: "Birch", fields: { class: "F1" } } }));
    await sender.run();
    assert.equal(server.pages.get(P1)?.title, now);
    assert.deepEqual(server.pages.get(P1)?.fields, { class: "F1" });
    assert.deepEqual(server.sent.filter((line) => line.startsWith("props")), [`props ${P1} {"fields":{"class":"F1"}}`], now);
    assert.deepEqual((store.record(BREE, P1)?.edits?.kept ?? []).map((k) => [k.key, k.value]), now === "Birch" ? [] : [["title", "Birch"]], now);
  }
});

test("a copy's title refused because the page's alias changed is kept apart with those words, and the rest goes (D-261223-47)", async () => {
  const { server, store, epochs, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.aliasChanged = true;
  await keep(store, epochs, P1, edits({ props: { title: "Birch", base: OVER_SALTMERE, fields: { class: "F1" } } }));
  await sender.run();
  assert.equal(server.pages.get(P1)?.title, "Saltmere");
  assert.deepEqual(server.pages.get(P1)?.fields, { class: "F1" });
  assert.deepEqual(store.record(BREE, P1)?.edits?.kept, [{ key: "title", label: "Title", value: "Birch", why: PAGE_WORDS.aliasChanged }]);
});

test("a copy's title that more people see by now is its draft again, with what its screen showed, for its page to ask about, while the rest goes and nothing goes twice (D-261225-15)", async () => {
  const { server, store, epochs, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.moreSee = true;
  const typed = { title: { id: "t", at: 5 }, class: { id: "c", at: 4 }, played_by: { id: "p", at: 6 } };
  const saw = { title: { kind: "chosen" as const, readers: [BREE] } };
  await keep(store, epochs, P1, edits({ props: { title: "Birch", sawAlias: true, saw, base: OVER_SALTMERE, fields: { class: "F1" }, typed: { title: typed.title, class: typed.class } }, drafts: { fields: { played_by: "Ash" }, typed: { played_by: typed.played_by } } }));
  await sender.run();
  assert.deepEqual([server.pages.get(P1)?.title, server.pages.get(P1)?.fields], ["Saltmere", { class: "F1" }]);
  const left = store.record(BREE, P1)?.edits;
  assert.deepEqual([left?.props, left?.kept], [null, []]);
  assert.deepEqual(left?.drafts, { fields: { played_by: "Ash", title: "Birch" }, typed: { title: typed.title, played_by: typed.played_by }, sawAlias: true, saw, base: OVER_SALTMERE, asks: { title: true } });
  assert.match(server.sent.find((line) => line.startsWith("props"))!, /"saw":\{"title":\{"kind":"chosen"/);
  const before = server.sent.filter((line) => line.startsWith("props")).length;
  await sender.run();
  assert.equal(server.sent.filter((line) => line.startsWith("props")).length, before, "it waits for its page");
  // One the person typed on since stays theirs.
  await keep(store, epochs, P1, edits({ props: { title: "Older", base: OVER_SALTMERE, typed: { title: { id: "o", at: 2 } } }, drafts: { fields: { title: "Birch" }, typed: { title: typed.title } } }));
  await sender.run();
  assert.deepEqual(store.record(BREE, P1)?.edits?.drafts?.fields, { title: "Birch" });
});

test("a copy's value only some read goes with whom it was typed for and what it goes over, and refused it is its draft again, for its page to ask about (D-261225-21)", async () => {
  const { server, store, epochs, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  const [key, edit] = [onlyKey("status"), { id: "s", at: 3 }];
  const said = { saw: { [key]: { kind: "dms" as const, readers: [] } }, base: { [key]: ["Alive"] } };
  const value = { ...said, fields: { [key]: "Dead", class: "F1" }, typed: { [key]: edit } };
  server.moreSee = true;
  await keep(store, epochs, P1, edits({ props: value }));
  await sender.run();
  assert.equal(server.sent.find((line) => line.startsWith("props")), `props ${P1} {"saw":{"status":{"kind":"dms","readers":[]}},"base":{"status":["Alive"]},"fields":{"class":"F1"},"trueValues":{"status":"Dead"}}`);
  assert.deepEqual(server.pages.get(P1)?.fields, { class: "F1" }, "the rest goes on");
  const left = store.record(BREE, P1)?.edits;
  assert.deepEqual([left?.props, left?.kept, left?.drafts], [null, [], { ...said, fields: { [key]: "Dead" }, typed: { [key]: edit }, asks: { [key]: true } }]);
  // One nobody else changed goes, and the copy with it.
  server.moreSee = false;
  await keep(store, epochs, P1, edits({ props: value }));
  await sender.run();
  assert.equal(store.record(BREE, P1)?.edits ?? null, null);
});

test("a copy's Other names, after another device changed the list, merge once onto it by key, and go with its title (M4-NAMES-BASE)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  // Built on Old and Ash: this device added Mira and spelled Ash as ASH. Another device since removed Old and added
  // Vell. The merge takes Old's removal and Vell, and this device's Mira and ASH.
  server.pages.get(P1)!.names = ["Vell", "Ash"];
  await keep(store, epochs, P1, edits({ props: { title: "Birch", base: OVER_SALTMERE, otherNames: ["Old", "Mira", "ASH"], otherNamesBase: ["Old", "Ash"] } }));
  await sender.run();
  assert.deepEqual(server.sent.filter((line) => line.startsWith("props")), [
    `props ${P1} {"title":"Birch","base":{"title":["Saltmere"]},"otherNames":["Old","Mira","ASH"],"otherNamesBase":["Old","Ash"]}`,
    `props ${P1} {"title":"Birch","base":{"title":["Saltmere"]},"otherNames":["Vell","Mira","ASH"],"otherNamesBase":["Vell","Ash"]}`,
  ]);
  assert.deepEqual(server.pages.get(P1)?.names, ["Vell", "Mira", "ASH"]);
  assert.equal(server.pages.get(P1)?.title, "Birch");
  assert.equal(store.record(BREE, P1), null, "stored, the copy goes");
});

test("a copy whose merge meets another names_changed waits for its page, marked, on the list it merged onto (M4-NAMES-BASE)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.pages.get(P1)!.names = ["Vell"];
  let changes = 0;
  server.beforeProps = () => {
    if (++changes === 2) server.pages.get(P1)!.names = ["Vell", "Corin"];
  };
  await keep(store, epochs, P1, edits({ props: { otherNames: ["Mira"], otherNamesBase: [] } }));
  await sender.run();
  assert.equal(server.sent.filter((line) => line.startsWith("props")).length, 2, "one merge, never a third write");
  assert.deepEqual(server.pages.get(P1)?.names, ["Vell", "Corin"]);
  const left = store.record(BREE, P1)?.edits;
  assert.equal(left?.stuck, "refused");
  // The list the refused write sent stays recorded as sent, which the server's answer says it does not hold.
  assert.deepEqual(left?.props, { otherNames: ["Vell", "Mira"], otherNamesBase: ["Vell"], otherNamesSent: [["Vell", "Mira"]] });
});

test("a copy's Other names the server holds already, as after an answer lost, store nothing more, and a merge that changes nothing sends no names (M4-NAMES-BASE)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.add(P2);
  server.pages.get(P1)!.names = ["Ash"];
  server.pages.get(P2)!.names = ["ash", "Vell"];
  await keep(store, epochs, P1, edits({ at: 1, props: { otherNames: ["Ash"], otherNamesBase: [] } }));
  await keep(store, epochs, P2, edits({ at: 2, props: { title: "Birch", base: OVER_SALTMERE, otherNames: ["Ash"], otherNamesBase: [] } }));
  await sender.run();
  assert.deepEqual(server.sent.filter((line) => line.startsWith("props")), [
    `props ${P1} {"otherNames":["Ash"],"otherNamesBase":[]}`,
    `props ${P2} {"title":"Birch","base":{"title":["Saltmere"]},"otherNames":["Ash"],"otherNamesBase":[]}`,
    `props ${P2} {"title":"Birch","base":{"title":["Saltmere"]}}`,
  ]);
  assert.deepEqual(server.pages.get(P2)?.names, ["ash", "Vell"]);
  assert.equal(store.record(BREE, P1), null);
  assert.equal(store.record(BREE, P2), null);
});

test("a list a copy gained while its last list was out stays with the base it was built on and the lists it sent (M4-NAMES-BASE)", () => {
  assert.deepEqual(unsent({ title: "Birch", otherNames: ["Ash", "Vell"], otherNamesBase: ["Ash"], otherNamesSent: [["Ash", "Mira"]] }, { title: "Birch", otherNames: ["Ash"], otherNamesBase: [] }), { otherNames: ["Ash", "Vell"], otherNamesBase: ["Ash"], otherNamesSent: [["Ash", "Mira"]] });
  assert.equal(unsent({ otherNames: ["Ash"], otherNamesBase: [] }, { otherNames: ["Ash"], otherNamesBase: [] }), null);
});

test("ASTRA-01: a copy whose list was stored with its answer lost, then emptied offline and reloaded, removes the name, as its own list is known (M4-NAMES-BASE)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  // Ash was added and stored, its answer lost, then removed offline. The copy kept the list that went.
  server.pages.get(P1)!.names = ["Ash"];
  await keep(store, epochs, P1, edits({ props: { otherNames: [], otherNamesBase: [], otherNamesSent: [["Ash"]] } }));
  await sender.run();
  assert.deepEqual(server.sent.filter((line) => line.startsWith("props")), [`props ${P1} {"otherNames":[],"otherNamesBase":[]}`, `props ${P1} {"otherNames":[],"otherNamesBase":["Ash"]}`], "the sent lists never go to the server");
  assert.deepEqual(server.pages.get(P1)?.names, []);
  assert.equal(store.record(BREE, P1), null);
});

test("a copy whose lost write was stored and then changed by another device, and whose name was removed since, removes it in the merge (M4-NAMES-BASE)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  // Vell went and was stored, its answer lost. Another device added Ash. The person removed Vell offline.
  server.pages.get(P1)!.names = ["Vell", "Ash"];
  await keep(store, epochs, P1, edits({ props: { otherNames: [], otherNamesBase: [], otherNamesSent: [["Vell"]] } }));
  await sender.run();
  assert.deepEqual(server.pages.get(P1)?.names, ["Ash"]);
  assert.equal(store.record(BREE, P1), null);
});

test("a refusal that meets the copy's own list counts as no merge, so the next change by another device still merges once (M4-NAMES-BASE)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.pages.get(P1)!.names = ["Ash"];
  let calls = 0;
  server.beforeProps = () => {
    if (++calls === 2) server.pages.get(P1)!.names = ["Ash", "Vell"];
  };
  await keep(store, epochs, P1, edits({ props: { otherNames: [], otherNamesBase: [], otherNamesSent: [["Ash"]] } }));
  await sender.run();
  assert.equal(calls, 3);
  assert.deepEqual(server.pages.get(P1)?.names, ["Vell"]);
  assert.equal(store.record(BREE, P1), null);
});

test("ASTRA-03: a title a page screen wrote over while the names were being recorded never goes, and the server keeps the newer one (M4-NAMES-BASE)", async () => {
  const base = new QueueLock().lock;
  let calls = 0;
  let armed: number | null = null;
  let strip: (() => Promise<void>) | null = null;
  // hoard.storage, where another tab's strip() runs just before the sender's write that records the names sent.
  const lock: StorageLock = <T>(run: () => T): Promise<T> => {
    calls++;
    if (armed !== null && calls === armed && strip !== null) {
      const first = strip;
      strip = null;
      return first().then(() => base(run));
    }
    return base(run);
  };
  const { store, epochs, server, sender } = setUp(lock);
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ props: { title: "Old", base: OVER_SALTMERE, otherNames: ["Ash"], otherNamesBase: [] } }));
  strip = async () => {
    server.pages.get(P1)!.title = "New";
    await store.strip(BREE, epochs.mine() ?? "", P1, { title: { id: "typed since", at: 1 } });
  };
  // The run's claim, its read of the properties, then the write that records the names sent.
  armed = calls + 3;
  await sender.run();
  assert.equal(strip, null, "the strip ran before the recording write");
  assert.equal(server.pages.get(P1)?.title, "New");
  assert.deepEqual(server.sent.filter((line) => line.startsWith("props")), [`props ${P1} {"otherNames":["Ash"],"otherNamesBase":[]}`]);
  assert.deepEqual(server.pages.get(P1)?.names, ["Ash"]);
});

test("ASTRA-05: a background merge past the bound on a copy that keeps the most values drops the oldest with the line that says so", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.pages.get(P1)!.names = ["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "N10"];
  const kept: KeptField[] = Array.from({ length: MAX_KEPT }, (_, i) => ({ key: `k${i}`, label: "K", value: `v${i}` }));
  await keep(store, epochs, P1, edits({ props: { otherNames: ["Mine"], otherNamesBase: [] }, kept }));
  await sender.run();
  const left = store.record(BREE, P1)?.edits;
  assert.equal(left?.kept.length, MAX_KEPT);
  assert.equal(left?.kept.at(-1)?.value, "Mine");
  assert.deepEqual(left?.lines, [EDITOR_WORDS.keptDropped]);
});

test("a list the sender sends is recorded as sent before it goes, so an answer lost then is known at the next run (M4-NAMES-BASE)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ props: { otherNames: ["Ash"], otherNamesBase: [] } }));
  // Stored, and the answer lost on its way back.
  server.beforeProps = () => {
    server.beforeProps = null;
    server.pages.get(P1)!.names = ["Ash"];
    throw new ApiError(0, "network", null);
  };
  await sender.run();
  assert.deepEqual(store.record(BREE, P1)?.edits?.props, { otherNames: ["Ash"], otherNamesBase: [], otherNamesSent: [["Ash"]] });
});

for (const [name, stored, mine, sent, over] of [
  ["a full list", ["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "N10"], ["Mine"], null, ["Mine"]],
  ["a list with room for one of two", ["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9"], ["Mine", "Yours"], ["N1", "N2", "N3", "N4", "N5", "N6", "N7", "N8", "N9", "Mine"], ["Yours"]],
] as const) {
  test(`ASTRA-02: a copy's names merged onto ${name} another device left keep those past the bound apart with words, and the copy waits for its page (M4-NAMES-BASE)`, async () => {
    const { store, epochs, server, sender } = setUp();
    await epochs.adopt(epochs.ticket(), BREE, S1);
    server.add(P1);
    server.pages.get(P1)!.names = [...stored];
    await keep(store, epochs, P1, edits({ props: { title: "Birch", base: OVER_SALTMERE, otherNames: [...mine], otherNamesBase: [] } }));
    await sender.run();
    assert.equal(server.sent.filter((line) => line.startsWith("props")).length, 1, "nothing more went");
    assert.deepEqual(server.pages.get(P1)?.names, stored);
    const left = store.record(BREE, P1)?.edits;
    assert.equal(left?.stuck, "refused");
    assert.deepEqual(
      left?.kept.map((k) => [k.value, k.why]),
      over.map((n) => [n, "Up to 10 names."]),
    );
    assert.deepEqual(left?.props, { title: "Birch", base: OVER_SALTMERE, ...(sent === null ? {} : { otherNames: [...sent], otherNamesBase: [...stored] }) });
  });
}

test("a copy's Other names, sent and stored, leave the copy, which goes (M3D-OWNER-5)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ props: { otherNames: ["Old", "Ash"] } }));
  await sender.run();
  assert.deepEqual(server.pages.get(P1)?.names, ["Old", "Ash"]);
  assert.deepEqual(
    server.sent.filter((line) => line.startsWith("props")),
    // A copy that kept no base goes on the list the page answered (M4-NAMES-BASE).
    [`props ${P1} {"otherNames":["Old","Ash"],"otherNamesBase":[]}`],
    "sent once",
  );
  assert.equal(store.record(BREE, P1), null);
});

test("what a copy's properties hold that went, a list among them, read anew from storage, is not left to send again (M3D-OWNER-5), and an edit typed since is, though it says the same", () => {
  // A field's value goes by its edit, and the names by their list, which is read anew from storage.
  const list = (names: string[]) => names as unknown as string;
  const at = (n: number) => ({ id: `edit ${n}`, at: n });
  const sent = { title: "Birch", base: { title: ["Ash"] }, otherNames: ["Old"], fields: { places: list(["a"]), class: "F1" }, typed: { title: at(1), places: at(2), class: at(3) } };
  assert.equal(unsent({ ...sent, otherNames: ["Old"] }, sent), null);
  assert.deepEqual(unsent({ ...sent, typed: { ...sent.typed, title: at(4), class: at(5) } }, sent), { title: "Birch", base: { title: ["Ash", "Birch"] }, fields: { class: "F1" }, typed: { title: at(4), class: at(5) } });
});

test("a field refused by name is taken out of the properties stored now, so a title the person wrote over while the first request waited never goes again (M3D-ASTRA-25)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ props: { title: "Older", base: OVER_SALTMERE, fields: { status: "Ruined", class: "F1" } } }));
  const sending = gate();
  const props = server.props.bind(server);
  let first = true;
  server.props = ((id: string, sent: PropertiesInput) => {
    if (!first) return props(id, sent);
    first = false;
    return sending.wait().then(() => props(id, sent));
  }) as Server["props"];
  const run = sender.run();
  await sending.reached;
  // The person writes a newer title in a page screen that keeps no copy, which takes the older from the copy.
  server.pages.get(P1)!.title = "Newer";
  await store.strip(BREE, epochs.mine() ?? "", P1, { title: { id: "typed since", at: 1 } });
  sending.open();
  await run;
  assert.equal(server.pages.get(P1)?.title, "Newer", "the older title never went again");
  assert.deepEqual(server.pages.get(P1)?.fields, { class: "F1" });
  assert.deepEqual(
    server.sent.filter((line) => line.startsWith("props")),
    [`props ${P1} {"title":"Older","base":{"title":["Saltmere"]},"fields":{"status":"Ruined","class":"F1"}}`, `props ${P1} {"fields":{"class":"F1"}}`],
  );
  assert.deepEqual(
    store.record(BREE, P1)?.edits?.kept.map((k) => [k.key, k.value]),
    [["status", "Ruined"]],
  );
});

test("the run reads a properties-only copy under hoard.storage, after a page screen's strip waiting there, never around it (M3D-SEC-16)", async () => {
  const storage = new PausedLock();
  const { store, epochs, server, sender } = setUp(storage.lock);
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  await keep(store, epochs, P1, edits({ props: { title: "Older", base: OVER_SALTMERE } }));
  const reading = gate();
  const read = server.page.bind(server);
  server.page = ((id: string) => reading.wait().then(() => read(id))) as unknown as Server["page"];
  const run = sender.run();
  await reading.reached;
  // Another tab holds hoard.storage. The person writes a newer title in a page screen that keeps no copy: it is
  // stored, while the strip that takes the older from the copy waits for the lock.
  storage.pause();
  const stripping = store.strip(BREE, epochs.mine() ?? "", P1, { title: { id: "typed since", at: 1 } });
  server.pages.get(P1)!.title = "Newer";
  reading.open();
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  storage.resume();
  await stripping;
  await run;
  assert.equal(server.pages.get(P1)?.title, "Newer");
  assert.deepEqual(
    server.sent.filter((line) => line.startsWith("props")),
    [],
    "the older title never went",
  );
});


test("a background send that meets link_refused for a page link turns it into plain text in the copy, sends again, and leaves a line for the page's next opening", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  const gone = "aaaaaaaa-0000-4000-8000-000000000001";
  const kept = "aaaaaaaa-0000-4000-8000-000000000002";
  const page = "bbbbbbbb-0000-4000-8000-000000000001";
  const doc: BodyJson = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "Ask " }, { type: "text", text: "Mira Vell", marks: [{ type: "pageLink", attrs: { link: gone } }] }, { type: "text", text: " and " }, { type: "pageMention", attrs: { link: kept, text: "Corin" } }],
      },
    ],
  };
  server.refused.add(gone);
  await keep(store, epochs, P1, edits({ pending: { baseRev: 0, saveId: SAVE_A, doc, newLinks: { [gone]: page, [kept]: page } } }));
  await sender.run();
  const savedDoc = JSON.stringify(server.stored.get(P1));
  assert.ok(savedDoc.includes('"text":"Ask Mira Vell and "') && !savedDoc.includes(gone), "the refused page link went as its text, joined with the text around it");
  assert.ok(savedDoc.includes(kept), "the other link stayed");
  const saves = server.sent.filter((s) => s.startsWith("save"));
  assert.equal(saves.length, 2, "refused once, then sent again");
  assert.deepEqual(server.newLinks.at(-1), { [kept]: page }, "the resend names only the links it still makes");
  const left = store.copies(BREE);
  assert.deepEqual(left.map((c) => c.edits.lines), [["Mira Vell isn't available, so its link became plain text."]], "the copy stays only for its line");
  assert.equal(left[0]?.edits.body, null);
});

test("a background send that meets link_refused for a mention keeps it a mention, and the copy waits marked for the DM, never turned into text (D-261206-46)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  const gone = "aaaaaaaa-0000-4000-8000-000000000004";
  const page = "bbbbbbbb-0000-4000-8000-000000000004";
  const doc: BodyJson = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "pageMention", attrs: { link: gone, text: "Mira Vell" } }] }] };
  server.refused.add(gone);
  await keep(store, epochs, P1, edits({ pending: { baseRev: 0, saveId: SAVE_A, doc, newLinks: { [gone]: page } } }));
  await sender.run();
  assert.equal(server.sent.filter((s) => s.startsWith("save")).length, 1, "sent once, and not again by itself");
  assert.equal(server.stored.get(P1), undefined, "nothing stored");
  const [left] = store.copies(BREE);
  assert.equal(left?.edits.stuck, "refused", "the copy waits, marked");
  assert.ok(JSON.stringify(left?.edits.body).includes('"type":"pageMention"') && JSON.stringify(left?.edits.body).includes(gone), "the mention stays a mention");
  assert.deepEqual(left?.edits.lines, [], "no line says it became text");
});

test("a server that answers link_refused without end gets 5 sends of the body, then the copy waits as refused", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.refuseAlways = "aaaaaaaa-0000-4000-8000-000000000009";
  const doc: BodyJson = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask the harbor" }] }] };
  await keep(store, epochs, P1, edits({ pending: { baseRev: 0, saveId: SAVE_A, doc, newLinks: {} } }));
  await sender.run();
  assert.equal(server.sent.filter((s) => s.startsWith("save")).length, 6, "the pending save, then 5 tries of the body");
  assert.deepEqual(store.copies(BREE).map((c) => [c.edits.stuck, textOf(c.edits.body)]), [["refused", "Ask the harbor"]], "the body stays on the device");
});

test("a background send refused for another reason keeps the save's new links with its body, so the page's next opening still makes them (B5-OPUS-01)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.spaceFull = true;
  const handle = "aaaaaaaa-0000-4000-8000-000000000003";
  const page = "bbbbbbbb-0000-4000-8000-000000000003";
  const doc: BodyJson = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "pageMention", attrs: { link: handle, text: "Mira Vell" } }] }] };
  await keep(store, epochs, P1, edits({ pending: { baseRev: 0, saveId: SAVE_A, doc, newLinks: { [handle]: page } } }));
  await sender.run();
  const [left] = store.copies(BREE);
  assert.equal(left?.edits.pending, null);
  assert.equal(JSON.stringify(left?.edits.body).includes(handle), true, "the body stays with its link");
  assert.deepEqual(left?.edits.newLinks, { [handle]: page }, "and the link's target with it");
});

test("a pages field held in a copy goes from the sender, and one the page's type dropped is kept apart as its titles (B5-OPUS-16)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  const kept = "aaaaaaaa-0000-4000-8000-000000000004";
  const added = "bbbbbbbb-0000-4000-8000-000000000004";
  await keep(store, epochs, P1, edits({ props: { fields: { location: [{ link: kept }] } }, titles: { location: "Saltmere" } }));
  await sender.run();
  assert.ok(server.sent.includes(`props ${P1} ${JSON.stringify({ fields: { location: [{ link: kept }] } })}`), "the list goes as written");
  assert.equal(store.copies(BREE).length, 0, "and the copy goes once stored");
  server.gone.add("factions");
  await keep(store, epochs, P1, edits({ props: { title: "Mira", base: OVER_SALTMERE, fields: { factions: [{ link: kept }, { pageId: added }] } }, titles: { factions: "Tide Wardens, Lamplighters" } }));
  await sender.run();
  const [left] = store.copies(BREE);
  assert.deepEqual(left?.edits.kept, [{ key: "factions", label: "Factions", value: "Tide Wardens, Lamplighters" }]);
  assert.equal(left?.edits.props, null, "the rest went");
  assert.deepEqual(left?.edits.titles, {});
});

test("a DM page's copy goes, whatever it holds, once the page answers an account that is no DM there, and an only-me page's stays (D-261206-42)", async () => {
  const { store, epochs, server, sender, formerDm } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.add(P2);
  server.pages.get(P2)!.canEdit = false;
  server.dm = false;
  await keep(store, epochs, P1, edits({ body: body("a DM's text"), dm: true }));
  await keep(store, epochs, P2, edits({ body: body("my own text") }));
  await sender.run();
  assert.deepEqual(formerDm, [P1]);
  assert.deepEqual(store.copies(BREE).map((c) => c.page), [P2], "the account's own page's copy waits, read only");
  assert.equal(server.sent.filter((line) => line.startsWith("save")).length, 0, "nothing of the DM page's copy went");
});

test("a DM page's copy whose save or properties answer read only goes as a former DM's, and an only-me page's stays for its page to say", async () => {
  const { store, epochs, server, sender, formerDm } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.add(P2);
  // A DM's answer to the read, then demoted before the save, as a role change between the two requests.
  const save = server.save.bind(server);
  server.save = (id, req) => {
    server.pages.get(id)!.canEdit = false;
    return save(id, req);
  };
  await keep(store, epochs, P1, edits({ at: 1, body: body("one"), dm: true }));
  await keep(store, epochs, P2, edits({ at: 2, body: body("two") }));
  await sender.run();
  assert.deepEqual(formerDm, [P1]);
  assert.deepEqual(
    store.copies(BREE).map((c) => [c.page, c.edits.stuck]),
    [[P2, "read_only"]],
  );
});

test("a body's deleted secrets go with its save, and a conflict keeps them beside the body for the page to send again", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  const SECRET = "77777777-7777-4777-8777-777777777777";
  server.add(P1);
  server.add(P2, 3);
  for (const page of [P1, P2]) server.pages.get(page)!.secrets = [SECRET];
  await keep(store, epochs, P1, edits({ at: 1, body: body("one"), deleted: [SECRET], dm: true }));
  await keep(store, epochs, P2, edits({ at: 2, body: body("two"), deleted: [SECRET], dm: true }));
  await sender.run();
  assert.deepEqual(server.deleted, [[SECRET], [SECRET]]);
  const left = store.copies(BREE);
  assert.deepEqual(
    left.map((c) => [c.page, c.edits.stuck, c.edits.deleted, c.edits.dm]),
    [[P2, "conflict", [SECRET], true]],
  );
});

test("a copy's deletions are named only for the secrets the page's read holds and those its pending save stored, so each save names at most 100", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const withSecrets = (text: string, ids: string[]): BodyJson => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }, ...ids.map((s) => ({ type: "secret", attrs: { id: s }, content: [{ type: "paragraph" }] }))] });
  // The page stores 51 secrets. The copy's pending save deletes them and carries 50 in their place, and its body since
  // deletes those too. Its deletions also name one no save carried, which no tab keeps but an older copy could.
  const stored = Array.from({ length: 51 }, (_, i) => id(i));
  const replacements = Array.from({ length: 50 }, (_, i) => id(100 + i));
  server.pages.get(P1)!.secrets = [...stored];
  const pending: SaveRequest = { baseRev: 0, saveId: SAVE_A, doc: withSecrets("first", replacements), newLinks: {}, deleted: stored };
  await keep(store, epochs, P1, edits({ pending, body: withSecrets("first and more", []), deleted: [...stored, ...replacements, id(999)], dm: true }));
  await sender.run();
  assert.deepEqual(server.deleted, [stored, replacements], "the pending save goes unchanged, then the body since names the 50 it stored");
  assert.deepEqual(server.pages.get(P1)?.secrets, []);
  assert.deepEqual(store.copies(BREE), []);
});

const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const withSecrets = (text: string, ids: readonly string[]): BodyJson => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }, ...ids.map((s) => ({ type: "secret", attrs: { id: s }, content: [{ type: "paragraph" }] }))] });

test("a copy whose pending save left a deletion unnamed, with no body since, sends a save that only deletes, of that save's document, once it is stored (M4C2-ASTRA-04)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1, 1);
  // A copy an older build wrote: its pending save named 100 of the 101 deletions it kept, its body the one sent.
  const deleted = Array.from({ length: 101 }, (_, i) => sid(i));
  server.pages.get(P1)!.secrets = [...deleted, sid(500)];
  const pending: SaveRequest = { baseRev: 1, saveId: SAVE_A, doc: withSecrets("first", [sid(500)]), newLinks: {}, deleted: deleted.slice(0, 100) };
  await keep(store, epochs, P1, edits({ ackRev: 1, pending, deleted, dm: true }));
  await sender.run();
  assert.deepEqual(server.deleted, [deleted.slice(0, 100), [deleted[100]]]);
  assert.match(server.sent.at(-1) ?? "", new RegExp(`^save ${P1} 2 first `), "from the revision the pending save was stored as, with its document");
  assert.deepEqual(server.pages.get(P1)?.secrets, [sid(500)], "every deleted secret is gone, and the one the document holds stays");
  assert.deepEqual(store.copies(BREE), []);
});

test("a copy that holds only deletions sends a save of the page as its own read gave it, the named secrets taken out, from that read's revision, and one whose secrets the page no longer stores goes", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1, 4);
  server.add(P2, 2);
  const [X, Y, Z] = [sid(1), sid(2), sid(3)];
  server.pages.get(P1)!.secrets = [X, Y];
  server.pages.get(P1)!.body = "stored";
  await keep(store, epochs, P1, edits({ at: 1, deleted: [X], dm: true }));
  await keep(store, epochs, P2, edits({ at: 2, deleted: [Z], dm: true }));
  await sender.run();
  assert.deepEqual(server.deleted, [[X]], "nothing goes for a deletion the page does not store");
  const sent = server.stored.get(P1);
  assert.deepEqual(secretIds(sent), [Y], "the document holds the secret it keeps and never the one it names");
  assert.equal(textOf(sent), "stored");
  assert.deepEqual(server.pages.get(P1)?.secrets, [Y]);
  assert.equal(server.pages.get(P1)?.rev, 5);
  assert.deepEqual(store.copies(BREE), []);
});

test("a pending save refused with nothing proved stays the copy's pending save, to go again first and unchanged, beside its body since and its deletions, and nothing more goes (B2-FABLE-13, M4C2-ASTRA-06)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  const [X, Y] = [sid(1), sid(2)];
  server.pages.get(P1)!.secrets = [X];
  // The campaign is archived between the read and the save, which the route answers before its revision check.
  const tried: string[] = [];
  server.save = (_page, req) => {
    tried.push(req.saveId);
    throw new ApiError(409, "campaign_archived", null);
  };
  const pending: SaveRequest = { baseRev: 0, saveId: SAVE_A, doc: withSecrets("first", [Y]), newLinks: {}, deleted: [X] };
  await keep(store, epochs, P1, edits({ pending, body: withSecrets("first and more", []), deleted: [X, Y], dm: true }));
  await sender.run();
  assert.deepEqual(tried, [SAVE_A], "the pending save went, and the body since did not");
  assert.deepEqual(
    store.copies(BREE).map((c) => [c.edits.stuck, c.edits.pending, textOf(c.edits.body), c.edits.deleted]),
    [["archived", pending, "first and more", [X, Y]]],
    "its outcome is not known: a try of it may have been stored before the archive",
  );
});

test("a DM page's copy whose properties answer read only goes as a former DM's", async () => {
  const { store, epochs, server, sender, formerDm } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  server.beforeProps = () => {
    throw new ApiError(403, "read_only", null);
  };
  await keep(store, epochs, P1, edits({ props: { title: "Saltmere Docks", base: OVER_SALTMERE }, dm: true }));
  await sender.run();
  assert.deepEqual(formerDm, [P1]);
  assert.equal(store.copies(BREE).length, 0);
});

test("a save the sender built only to delete that meets a conflict leaves the copy its deletions alone, with no body, no pending save and no stuck mark, never the server's document as the DM's text, and the next run deletes the secret over the other DM's text (M4C2-SEC-09)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1, 4);
  const [X, Y] = [sid(1), sid(2)];
  const page = server.pages.get(P1)!;
  page.secrets = [X, Y];
  page.body = "stored";
  await keep(store, epochs, P1, edits({ deleted: [X], dm: true }));
  // Another DM's save lands between the sender's read and its save.
  const save = server.save.bind(server);
  let raced = false;
  server.save = (id, req) => {
    if (!raced) {
      raced = true;
      page.rev += 1;
      page.body = "another DM's";
      page.lastSave = null;
    }
    return save(id, req);
  };
  await sender.run();
  const [left] = store.copies(BREE);
  assert.ok(left !== undefined, "the copy stays with its deletion");
  assert.deepEqual([left.edits.body, left.edits.pending, left.edits.stuck, left.edits.deleted, left.edits.deletesOnly], [null, null, null, [X], undefined]);
  assert.equal(waitsOnPerson(left.edits), false, "it waits for no person");
  await sender.run();
  assert.deepEqual(page.secrets, [Y], "the next run reads again and deletes X");
  assert.equal(page.body, "another DM's", "and keeps the other DM's text");
  assert.deepEqual(store.copies(BREE), []);
});

test("a save the sender built only to delete keeps its mark as the copy's pending save through a lost answer, so its resend meeting a conflict also leaves the deletions alone (M4C2-SEC-09, M4C2-ASTRA-06's confer)", async () => {
  const { store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1, 4);
  const [X, Y] = [sid(1), sid(2)];
  const page = server.pages.get(P1)!;
  page.secrets = [X, Y];
  page.body = "stored";
  await keep(store, epochs, P1, edits({ deleted: [X], dm: true }));
  const save = server.save.bind(server);
  server.save = () => {
    throw new ApiError(0, "network", null);
  };
  await sender.run();
  const [held] = store.copies(BREE);
  assert.ok(held?.edits.pending, "the save stays pending, to go again unchanged");
  assert.equal(held.edits.deletesOnly, held.edits.pending.saveId, "marked as built only to delete, in the copy the device reads back");
  assert.deepEqual([held.edits.body, held.edits.stuck, held.edits.pending.deleted], [null, null, [X]]);
  // Another DM's save lands, then the copy's next run sends the pending save again, which meets the compare-and-set.
  page.rev += 1;
  page.body = "another DM's";
  page.lastSave = null;
  server.save = save;
  await sender.run();
  const [left] = store.copies(BREE);
  assert.deepEqual([left?.edits.body, left?.edits.pending, left?.edits.stuck, left?.edits.deleted, left?.edits.deletesOnly], [null, null, null, [X], undefined]);
  await sender.run();
  assert.deepEqual(page.secrets, [Y]);
  assert.equal(page.body, "another DM's");
  assert.deepEqual(store.copies(BREE), []);
});

test("a save the sender built only to delete leaves the copy its deletions alone on a refusal past the revision check, and stays pending, not stuck, on one that proves nothing, so the next run sends it again (M4C2-SEC-09)", async () => {
  for (const refusal of ["page_space", "campaign_archived"] as const) {
    const { store, epochs, server, sender } = setUp();
    await epochs.adopt(epochs.ticket(), BREE, S1);
    server.add(P1, 4);
    const [X, Y] = [sid(1), sid(2)];
    const page = server.pages.get(P1)!;
    page.secrets = [X, Y];
    page.body = "stored";
    await keep(store, epochs, P1, edits({ deleted: [X], dm: true }));
    const save = server.save.bind(server);
    server.save = () => {
      throw new ApiError(409, refusal, null, refusal === "page_space" ? { max: 1, cap: "campaign" } : {});
    };
    await sender.run();
    const [left] = store.copies(BREE);
    assert.ok(left !== undefined, refusal);
    if (refusal === "page_space") {
      assert.deepEqual([left.edits.body, left.edits.pending, left.edits.stuck, left.edits.deleted], [null, null, null, [X]], "it was not stored: the deletion alone stays");
    } else {
      assert.deepEqual([left.edits.body, left.edits.stuck, left.edits.pending?.deleted], [null, null, [X]], "a try of it may have been stored: it stays pending, and waits for no person");
      assert.equal(left.edits.deletesOnly, left.edits.pending?.saveId);
    }
    server.save = save;
    await sender.run();
    assert.deepEqual(page.secrets, [Y], `${refusal}: the next run deletes X`);
    assert.equal(page.body, "stored");
    assert.deepEqual(store.copies(BREE), [], refusal);
  }
});

/**
 * A page screen's copy of `page` with its lock, claimed as an editor's is,
 * on the body `ackDoc` as stored, whose writes tell `landed` what the record
 * holds from then on, as the editor keeps it (M5A1-ASTRA-20).
 */
async function editorCopy(store: DeviceStore, epochs: EpochKeeper, page: string, ackDoc: BodyJson | null, links: Record<string, string>, deleted: string[], landed: (edits: Edits | null) => void): Promise<PageCopy<BodyJson>> {
  const guard: Guard = { account: BREE, page, epoch: epochs.mine() ?? "", token: "editor" };
  assert.equal((await store.claim(guard)).kind, "ok");
  return new PageCopy<BodyJson>(
    {
      store,
      guard,
      campaign: CAMPAIGN,
      title: () => "Saltmere",
      same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
      json: (doc) => doc,
      newLinks: () => links,
      deleted: () => deleted,
      schedule: () => () => undefined,
      now: () => 1,
      stopped: () => undefined,
      changed: () => undefined,
      landed,
    },
    { ackRev: 0, ackDoc, pending: null, pendingDoc: null, latest: null, edits: null },
  );
}

test("after a refused closing, a refused page link the background sender turned into text, with its next save failing, leaves the record still the one this tab knew, so a take-up keeps the newer words on screen (M5A1-ASTRA-22)", async () => {
  const { storage, store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  const gone = "aaaaaaaa-0000-4000-8000-000000000005";
  const target = "bbbbbbbb-0000-4000-8000-000000000005";
  const linked = (text: string): BodyJson => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "text", text: "Mira Vell", marks: [{ type: "pageLink", attrs: { link: gone } }] }, { type: "text", text }] }] });
  let known = recordKnown(null);
  const copy = await editorCopy(store, epochs, P1, body(""), { [gone]: target }, [], (edits) => (known = recordKnown(edits)));
  copy.edited(linked("."));
  assert.equal(await copy.flush(), "ok");
  assert.notEqual(known.stamp, null);
  storage.full = true;
  copy.edited(linked(", then the newer words."));
  assert.equal(await copy.close(), "refused");
  // Room again. The link is refused, and the save that goes once more with it as text gets no answer.
  storage.full = false;
  server.refused.add(gone);
  const save = server.save.bind(server);
  server.save = (id, req) => {
    if (Object.keys(req.newLinks).length === 0) throw new ApiError(0, "network", null);
    return save(id, req);
  };
  await sender.run();
  const record = store.record(BREE, P1)?.edits ?? null;
  assert.ok(record?.pending !== null && !JSON.stringify(record).includes(gone), "the link went as text in the save left pending");
  assert.notEqual(recordKnown(record).body, known.body, "so the body differs from the one this tab knew");
  assert.equal(record?.stamp, known.stamp, "the sender kept the stamp");
  assert.equal(stillKnown(known, record), true, "and the take-up leaves the record's body out");
});

test("after a refused closing, a save the background sender built only to delete, left unanswered, leaves the record still the one this tab knew (M5A1-ASTRA-22)", async () => {
  const { storage, store, epochs, server, sender } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  server.add(P1);
  const secret = "cccccccc-0000-4000-8000-000000000001";
  const page = server.pages.get(P1)!;
  page.body = "Stored.";
  page.secrets = [secret];
  let known = recordKnown(null);
  // A copy with no document of its own keeps its deletions alone.
  const copy = await editorCopy(store, epochs, P1, null, {}, [secret], (edits) => (known = recordKnown(edits)));
  assert.equal(await copy.flush(), "ok");
  assert.equal(known.body, "null");
  storage.full = true;
  copy.edited(body("The newer words."));
  assert.equal(await copy.close(), "refused");
  storage.full = false;
  server.save = () => {
    throw new ApiError(0, "network", null);
  };
  await sender.run();
  const record = store.record(BREE, P1)?.edits ?? null;
  assert.equal(record?.deletesOnly, record?.pending?.saveId, "the save built only to delete is pending");
  assert.notEqual(recordKnown(record).body, known.body, "its document is the server's, not the body this tab knew");
  assert.equal(stillKnown(known, record), true);
});

test("another tab's editor that changes the body gives the record a new stamp, and one that closes with nothing typed keeps the one it found (M5A1-ASTRA-22)", async () => {
  const { store, epochs } = setUp();
  await epochs.adopt(epochs.ticket(), BREE, S1);
  let known = recordKnown(null);
  const first = await editorCopy(store, epochs, P1, body(""), {}, [], (edits) => (known = recordKnown(edits)));
  first.edited(body("This tab's words."));
  assert.equal(await first.close(), "ok");
  const mine = known;
  const record = () => store.record(BREE, P1)?.edits ?? null;
  // Another tab opens the record's body and closes with nothing typed.
  let heard: Edits | null = null;
  const idle = await editorCopy(store, epochs, P1, body(""), {}, [], (edits) => (heard = edits));
  idle.edited(body("This tab's words."));
  assert.equal(await idle.close(), "ok");
  assert.notEqual(heard, null);
  assert.equal(record()?.stamp, mine.stamp);
  // A tab that types gives a new one.
  const typing = await editorCopy(store, epochs, P1, body(""), {}, [], () => undefined);
  typing.edited(body("The other tab's words."));
  assert.equal(await typing.close(), "ok");
  assert.notEqual(record()?.stamp, mine.stamp);
  assert.equal(stillKnown(mine, record()), false);
});
