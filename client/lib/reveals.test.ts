import assert from "node:assert/strict";
import { test } from "node:test";
import type { CampaignMember } from "#shared/campaigns.ts";
import type { AudienceInput, HistoryChange, Page, PageAudience, PropertiesInput, RevealItem, TrueValuePart } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import type { SaveRequest } from "./autosave.ts";
import { PageStore } from "./pageStore.ts";
import { itemAudience, itemCounts, itemName } from "./revealWords.ts";
import { itemKey } from "./goesAlong.ts";
import { ItemReveals, settleWrites, storeReveals, type RevealsDeps } from "./reveals.ts";
import { historyOf } from "./sharing.ts";
import { TITLE } from "./pageState.ts";
import { REVEAL_WORDS } from "./revealWords.ts";

/**
 * Revealing an item and hiding it again on one page screen
 * (docs/design/m4-audiences.md, section 5.12): each change names its item
 * and the audience its screen showed as `from`, **Undo** builds on the
 * audience the change answered, the page reads again after each change and
 * after a refusal that says the screen is stale, an item's history lists
 * its own changes alone, and opening another item ends the one before.
 */

const member = (accountId: string, displayName: string): CampaignMember => ({ accountId, displayName, role: "player", you: false });

function harness(opts: { change?: (body: AudienceInput) => Promise<PageAudience>; history?: readonly HistoryChange[]; trimmed?: boolean; settle?: () => Promise<boolean> } = {}) {
  const sent: AudienceInput[] = [];
  let reads = 0;
  // What the screen shows of each item: a change's answer at once, and what a read brings, which the test does by hand.
  const shown = new Map<string, PageAudience>();
  // Which value each real name or field has on the screen, by its item, and those written on it.
  const values = new Map<string, string>();
  const wrote = new Set<string>();
  // The items the page holds no more.
  const gone = new Set<string>();
  const deps: RevealsDeps = {
    transport: {
      change: (body) => {
        sent.push(body);
        return (opts.change ?? ((b) => Promise.resolve({ kind: b.audience, readers: (b.readers ?? []).map((id) => ({ id, displayName: id.toUpperCase() })) })))(body);
      },
      history: () => Promise.resolve({ changes: [...(opts.history ?? [])], trimmed: opts.trimmed ?? false }),
      members: () => Promise.resolve([member("b", "Bree"), member("c", "Corin")]),
    },
    audience: (item) => (gone.has(itemKey(item)) ? null : (shown.get(itemKey(item)) ?? { kind: "dms", readers: [] })),
    valueAt: (item) => values.get(itemKey(item)) ?? null,
    own: { wrote: (part, valueAt) => wrote.has(`${part === "title" ? part : `field/${part}`} ${valueAt}`), unaliased: () => false, gave: () => false },
    changed: (item, audience) => {
      shown.set(itemKey(item), audience);
      reads += 1;
    },
    name: (item) => (item.kind === "secret" ? "This secret" : "The real name"),
    read: () => void (reads += 1),
    moved: () => undefined,
    stands: () => true,
    signedOut: () => undefined,
    stale: () => "stale",
    ...(opts.settle === undefined ? {} : { settle: { stored: opts.settle, words: "unsaved" } }),
  };
  return { reveals: new ItemReveals(deps), sent, reads: () => reads, shown, values, wrote, gone };
}

const secret: RevealItem = { kind: "secret", id: "s1" };

test("a reveal made on an audience a read has replaced since names that one, so the server refuses it", async () => {
  const { reveals, sent, shown } = harness();
  const sharing = reveals.open(secret);
  shown.set(itemKey(secret), { kind: "chosen", readers: [{ id: "c", displayName: "Corin" }] });
  await sharing.share({ kind: "chosen", readers: ["b"] }, { kind: "dms", readers: [] });
  assert.deepEqual(sent[0], { audience: "chosen", readers: ["b"], item: secret, from: { kind: "dms", readers: [] } });
});

test("hiding a value from a question leaves out those the server says are no players any more, and any other refusal stands", async () => {
  const party: PageAudience = { kind: "party", readers: [] };
  const [bree, both] = [{ kind: "chosen" as const, readers: ["b"] }, { kind: "chosen" as const, readers: ["b", "c"] }];
  const without = (gone: readonly string[]) =>
    harness({
      change: async (body) => {
        const ids = (body.readers ?? []).filter((id) => gone.includes(id));
        if (ids.length > 0) throw new ApiError(409, "readers_changed", null, { ids });
        return { kind: body.audience, readers: (body.readers ?? []).map((id) => ({ id, displayName: id })) };
      },
    });
  const corin = without(["c"]);
  assert.deepEqual(await corin.reveals.change(secret, both, party), bree);
  assert.deepEqual(corin.sent.map((b) => b.readers), [["b", "c"], ["b"]]);
  assert.equal(corin.reveals.snapshot()?.sharing.snapshot().error, null);
  const nobody = without(["b", "c"]);
  assert.deepEqual(await nobody.reveals.change(secret, both, party), { kind: "dms", readers: [] });
  assert.equal(nobody.sent.at(-1)?.audience, "dms");
  const stale = harness({ change: () => Promise.reject(new ApiError(409, "audience_changed", null)) });
  assert.equal(await stale.reveals.change(secret, both, party), null);
  assert.equal(stale.sent.length, 1);
});

test("a reveal names its item and the audience its screen showed, reads the page again, and Undo builds on what it answered", async () => {
  const { reveals, sent, reads, shown } = harness();
  const sharing = reveals.open(secret);
  // The picker reads the Players as it opens, before the DM picks.
  await sharing.readPlayers();
  assert.equal(await sharing.share({ kind: "chosen", readers: ["b"] }), true);
  assert.deepEqual(sent[0], { audience: "chosen", readers: ["b"], item: secret, from: { kind: "dms", readers: [] } });
  assert.equal(reads(), 1, "the page reads again for its secrets");
  assert.deepEqual(sharing.snapshot().notice, { words: "Shared with Bree.", undo: { kind: "dms", readers: [] }, shows: { valueAt: null, along: null } });
  // Should the screen still show only you, Undo builds on the answer, not on that.
  shown.set(itemKey(secret), { kind: "dms", readers: [] });
  assert.equal(await sharing.undo(), true);
  assert.deepEqual(sent[1], { audience: "dms", item: secret, from: { kind: "chosen", readers: ["b"] } });
});

test("the picker of an item the page holds no more closes for good, though the item comes back", () => {
  const { reveals, gone } = harness();
  reveals.open(secret);
  reveals.shows();
  assert.equal(reveals.snapshot()?.picking, true);
  gone.add(itemKey(secret));
  reveals.shows();
  gone.clear();
  reveals.shows();
  assert.equal(reveals.snapshot()?.picking, false);
});

/** An item only the DMs see, holding a value, on a server that keeps the route's rules, and a screen that shows it as read. */
function hiddenValue(item: RevealItem) {
  const dms: PageAudience = { kind: "dms", readers: [] };
  const bree: PageAudience = { kind: "chosen", readers: [{ id: "b", displayName: "Bree" }] };
  let stored: { audience: PageAudience; valueAt: string | null } = { audience: bree, valueAt: "1.000001" };
  const h = harness({
    change: (body) => {
      const shows = body.audience === "party" || (body.audience === "chosen" && stored.audience.kind === "dms");
      if (stored.valueAt === null || body.from?.kind !== stored.audience.kind || (shows && body.valueAt !== stored.valueAt)) return Promise.reject(new ApiError(409, "audience_changed", null));
      stored = { ...stored, audience: body.audience === "chosen" ? bree : { kind: body.audience, readers: [] } };
      return Promise.resolve(stored.audience);
    },
  });
  const key = itemKey(item);
  const reads = () => {
    h.shown.set(key, stored.audience);
    if (stored.valueAt === null) h.values.delete(key);
    else h.values.set(key, stored.valueAt);
    h.reveals.shows();
  };
  reads();
  /** Writes the value anew, or removes it. It starts out as the DMs' alone where there was none. */
  const writes = (valueAt: string | null) => void (stored = { audience: stored.valueAt === null ? dms : stored.audience, valueAt });
  return { ...h, writes, reads, stored: () => stored.audience.kind };
}

for (const item of [{ kind: "field", key: "status" }, { kind: "title" }] satisfies RevealItem[]) {
  const what = item.kind === "title" ? "a real name" : "a value";

  test(`Undo of a hide never shows a player another ${item.kind === "title" ? "real name" : "value"} than the one hidden, whoever wrote it, and stands only beside that one (MEMBERS-FIRST-OPUS-9, ${what})`, async () => {
    const h = hiddenValue(item);
    const sharing = h.reveals.open(item);
    const hides = async () => {
      assert.equal(await sharing.share({ kind: "dms", readers: [] }), true);
      h.reads();
      assert.equal(sharing.snapshot().notice?.words, "Hidden from Bree.");
    };
    await hides();
    // Another DM writes another one, which this screen has not heard of.
    h.writes("2.000001");
    assert.equal(await sharing.undo(), false);
    assert.deepEqual([h.stored(), sharing.snapshot().error, sharing.snapshot().notice], ["dms", "stale", null]);
    // An honest Undo gives back what was hidden.
    h.reads();
    await sharing.share({ kind: "chosen", readers: ["b"] });
    await hides();
    assert.equal(await sharing.undo(), true);
    assert.equal(h.stored(), "chosen");
    // One the DM writes right after the hide: it is no surprise to a share, and still not what Undo is about.
    h.reads();
    await hides();
    h.writes("3.000001");
    h.wrote.add(`${itemKey(item)} 3.000001`);
    const early = h.sent.length;
    assert.equal(await sharing.undo(), false, "tapped before the screen shows it as stored");
    assert.deepEqual([h.sent.length, h.stored()], [early + 1, "dms"]);
    h.reads();
    await sharing.share({ kind: "chosen", readers: ["b"] });
    await hides();
    h.writes("4.000001");
    h.wrote.add(`${itemKey(item)} 4.000001`);
    h.reads();
    assert.equal(sharing.snapshot().notice, null, "gone once it is stored");
    // Removed and written anew.
    await sharing.share({ kind: "chosen", readers: ["b"] });
    await hides();
    h.writes(null);
    h.reads();
    assert.equal(sharing.snapshot().notice, null);
    h.writes("5.000001");
    h.reads();
    assert.equal(sharing.snapshot().notice, null, "it does not come back beside a new one");
    assert.equal(h.stored(), "dms");
  });

  test(`the picker's share goes out only with the one it showed or the one the DM typed, and a hide whatever is stored (MFL-SOL-06, ${what})`, async () => {
    const h = hiddenValue(item);
    const sharing = h.reveals.open(item);
    // The picker's drawing and another DM's new one behind it.
    h.writes("2.000001");
    assert.equal(await sharing.share({ kind: "dms", readers: [] }), true, "hiding never waits for the right one");
    h.reads();
    h.writes("3.000001");
    assert.equal(await sharing.share({ kind: "party", readers: [] }), false);
    assert.deepEqual([h.stored(), sharing.snapshot().error], ["dms", "stale"]);
    // Read as the DM presses: the button they pressed was drawn with the one before.
    h.reads();
    h.writes("4.000001");
    h.reads();
    assert.equal(await sharing.share({ kind: "party", readers: [] }, { kind: "dms", readers: [] }, { valueAt: "3.000001", along: null }), false);
    assert.equal(h.sent.at(-1)?.valueAt, "3.000001");
    // Another part typed here at the same time, as one write stores them, is not this one.
    h.wrote.add("field/class 4.000001");
    assert.equal(await sharing.share({ kind: "party", readers: [] }, { kind: "dms", readers: [] }, { valueAt: "3.000001", along: null }), false);
    assert.equal(h.sent.at(-1)?.valueAt, "3.000001");
    // Typed here just before, and stored while the share waited for it.
    h.wrote.add(`${itemKey(item)} 4.000001`);
    assert.equal(await sharing.share({ kind: "party", readers: [] }, { kind: "dms", readers: [] }, { valueAt: "3.000001", along: null }), true);
    assert.equal(h.stored(), "party");
  });
}

test("a stale screen's refusal says so and reads the page again, and the item's history is its own", async () => {
  const change = (item: HistoryChange["item"], extra: Partial<HistoryChange> = {}): HistoryChange => ({ id: `${item}${extra.secretId ?? extra.key ?? ""}`, item, at: "2026-12-06T21:41:00.000Z", by: "Ash", from: { kind: "dms", readers: [] }, to: { kind: "party", readers: [] }, ...extra });
  const { reveals, reads } = harness({
    change: () => Promise.reject(new ApiError(409, "audience_changed", null)),
    history: [change("page"), change("secret", { secretId: "s1" }), change("secret", { secretId: "s2" }), change("title"), change("field", { key: "status" })],
  });
  const sharing = reveals.open(secret);
  await sharing.readHistory();
  // The controller holds the page's whole history, and the picker lists the item's own from it, filtered once.
  assert.equal(sharing.snapshot().history?.length, 5);
  assert.deepEqual(historyOf(sharing.snapshot().history ?? [], secret, "dms", sharing.snapshot().historyTrimmed).changes.map((c) => c.id), ["secrets1"]);
  assert.equal(await sharing.share({ kind: "party", readers: [] }), false);
  assert.equal(sharing.snapshot().error, "stale");
  assert.equal(reads(), 1);
});

test("opening another item ends the one before, and opening the same one again keeps its controller and clears its line, as the page's picker does", async () => {
  const { reveals } = harness();
  const first = reveals.open(secret);
  await first.share({ kind: "party", readers: [] });
  assert.equal(first.snapshot().notice?.words, "Shared with the party.");
  assert.equal(reveals.open({ kind: "secret", id: "s1" }), first, "the same item keeps its controller");
  assert.equal(first.snapshot().notice, null);
  const title = reveals.open({ kind: "title" });
  assert.notEqual(title, first);
  assert.equal(await first.share({ kind: "dms", readers: [] }), false, "the ended controller takes no answer");
  assert.equal(first.snapshot().notice, null, "and shows nothing more");
  reveals.end();
  assert.equal(await title.share({ kind: "party", readers: [] }), false, "an answer after the screen closed shows nothing");
  assert.equal(itemKey({ kind: "field", key: "status" }), "field/status");
});

test("the picker shuts and the item stays, so its change can still be undone, and only an open picker's shutting tells the page (D-261224-4)", async () => {
  const { reveals } = harness();
  let told = 0;
  reveals.subscribe(() => told++);
  reveals.close();
  assert.equal(told, 0, "with no item open there is none to shut");
  const sharing = reveals.open(secret);
  assert.deepEqual([reveals.snapshot()?.picking, told], [true, 1]);
  await sharing.share({ kind: "party", readers: [] });
  reveals.close();
  assert.deepEqual([reveals.snapshot()?.picking, reveals.snapshot()?.sharing === sharing, sharing.snapshot().notice?.words, told], [false, true, "Shared with the party.", 2]);
  reveals.close();
  assert.equal(told, 2);
});

/**
 * A DM's page whose Status only the DMs read at first, on a server that
 * stores each reveal as its request arrives and answers each request with
 * the server as it stood when the request went, held until the test lets
 * it answer, as a slow connection does.
 */
function slowPage(opts: { trashed?: boolean } = {}) {
  let audience: TrueValuePart["audience"] = "dms";
  let retried = 0;
  const out: Array<{ kind: "read" | "reveal"; answer: () => void; refuse: (error: unknown) => void }> = [];
  const page = (): Page => ({
    id: "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b",
    type: "person",
    title: "Mira Vell",
    audience: { kind: "party", readers: [] },
    fields: { status: "alive" },
    values: { alias: null, fields: { status: "dead" }, parts: [{ part: "status", audience, readers: [], valueAt: "1766620800.000001" }], linkedFrom: 0 },
    body: { type: "doc", content: [{ type: "paragraph" }] },
    bodyRev: 1,
    links: {},
    labels: {},
    updatedAt: "",
    canEdit: true,
    trashed: opts.trashed === true,
    trash: null,
    images: [],
    cover: null,
    secrets: [],
  });
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => {
          const now = page();
          return new Promise((resolve, reject) => out.push({ kind: "read", answer: () => resolve(now), refuse: reject }));
        },
        write: () => Promise.reject(new Error("not asked")),
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => void retried++,
    },
  );
  const changes: AudienceInput[] = [];
  const change = (body: AudienceInput): Promise<PageAudience> => {
    changes.push(body);
    return new Promise((resolve, reject) =>
      out.push({
        kind: "reveal",
        answer: () => {
          audience = body.audience;
          resolve({ kind: body.audience, readers: [] });
        },
        refuse: reject,
      }),
    );
  };
  return { store, out, change, changes, shown: () => store.snapshot().server?.values?.parts[0]?.audience, retried: () => retried };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const status: RevealItem = { kind: "field", key: "status" };

test("a hide asked while the read after a reveal is out goes after that read, so once the hide is stored no read is out that would show the item revealed again (M4C3-ASTRA-12's rule)", async () => {
  const s = slowPage();
  s.out.shift()!.answer();
  await settled();
  const queued = storeReveals(s.store, s.change);
  const shown: unknown[] = [s.shown()];
  s.store.subscribe(() => {
    const now = s.shown();
    if (shown.at(-1) !== now) shown.push(now);
  });
  const revealed = queued.change({ audience: "party", item: status, from: { kind: "dms", readers: [] } });
  await settled();
  assert.deepEqual(s.out.map((o) => o.kind), ["reveal"]);
  const before = s.store.snapshot().server;
  s.out.shift()!.answer();
  assert.deepEqual(await revealed, { kind: "party", readers: [] });
  await settled();
  // Only a page the store is given passes through its labels (M4C3-ASTRA-14), and the reveal's answer gives none.
  assert.equal(s.store.snapshot().server, before, "the reveal's answer leaves the page as it was, its body and labels included");
  queued.changed(status, { kind: "party", readers: [] });
  assert.equal(s.shown(), "party", "its caller shows what it answered at once");
  assert.equal(s.store.snapshot().server?.body, before?.body);
  await settled();
  // The reveal is stored, and the read after it went with the server as the reveal left it, an answer slow to come.
  assert.deepEqual(s.out.map((o) => o.kind), ["read"]);
  // What is still out once the hide is stored: a read sent before it would answer after it with the item revealed.
  let outWhenHidden: string[] | null = null;
  const hide = queued.change({ audience: "dms", item: status, from: { kind: "party", readers: [] } }).then((answer) => {
    outWhenHidden = s.out.map((o) => o.kind);
    return answer;
  });
  await settled();
  assert.deepEqual(s.out.map((o) => o.kind), ["read"], "the hide waits for the read out, which then can never answer after it");
  s.out.shift()!.answer();
  await settled();
  assert.equal(s.shown(), "party", "and the read shows the same while the hide waits");
  assert.deepEqual(s.out.map((o) => o.kind), ["reveal"]);
  s.out.shift()!.answer();
  assert.deepEqual(await hide, { kind: "dms", readers: [] });
  queued.changed(status, { kind: "dms", readers: [] });
  await settled();
  s.out.shift()!.answer();
  await settled();
  assert.deepEqual(outWhenHidden, [], "no read sent before the hide is out once it is stored");
  assert.equal(s.shown(), "dms");
  assert.deepEqual(shown, ["dms", "party", "dms"], "the item shows its audiences in the order they were stored");
  assert.equal(s.out.length, 0);
  assert.equal(s.changes.length, 2);
});

test("a reveal in the page's queue settles with its own refusal, the queue goes on, the store asks for the campaign only through the reveal's control, and none is sent while the page cannot be written", async () => {
  const s = slowPage();
  s.out.shift()!.answer();
  await settled();
  const queued = storeReveals(s.store, s.change);
  const refused = queued.change({ audience: "party", item: status, from: { kind: "dms", readers: [] } });
  await settled();
  s.out.shift()!.refuse(new ApiError(404, "not_found", null));
  await assert.rejects(refused, (err: unknown) => err instanceof ApiError && err.code === "not_found");
  await settled();
  assert.equal(s.retried(), 0, "the reveal's control asks for the campaign itself");
  // The store read the page again for a refusal that says it moved on, and goes on with the next ask.
  while (s.out[0]?.kind === "read") {
    s.out.shift()!.answer();
    await settled();
  }
  const next = queued.change({ audience: "party", item: status, from: { kind: "dms", readers: [] } });
  await settled();
  assert.deepEqual(s.out.map((o) => o.kind), ["reveal"]);
  s.out.shift()!.answer();
  assert.deepEqual(await next, { kind: "party", readers: [] });

  const trashed = slowPage({ trashed: true });
  trashed.out.shift()!.answer();
  await settled();
  const none = storeReveals(trashed.store, trashed.change).change({ audience: "party", item: status, from: { kind: "dms", readers: [] } });
  await assert.rejects(none, (err: unknown) => err instanceof ApiError && err.code === "page_in_trash");
  await settled();
  assert.equal(trashed.changes.length, 0, "no reveal is sent for a page in the trash");
  assert.equal(trashed.out.length, 0);
});

test("a secret the DM just saved has its audience at once, only you, for its label and the counts, one the save deleted goes, and one the document left out stays (B4-FABLE-1)", async () => {
  const [x, y] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  const block = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
  const secretNode = (id: string, text: string) => ({ type: "secret", attrs: { id }, content: [block(text)] });
  const sent: SaveRequest[] = [];
  // Whether the save's answer carries its labels, as every answer of this server's does, or none, as an older one's.
  let labeled = true;
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        // A secret the party reads already, from the read the page opened with.
        read: () =>
          Promise.resolve({
            id: "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b",
            type: "place",
            title: "Saltmere",
            audience: { kind: "party", readers: [] },
            fields: {},
            body: { type: "doc", content: [block("Docks."), secretNode(x, "Old.")] },
            bodyRev: 1,
            links: {},
            labels: {},
            updatedAt: "",
            canEdit: true,
            trashed: false,
            trash: null,
            images: [],
            cover: null,
            secrets: [{ id: x, at: 1, body: { type: "doc", content: [block("Old.")] }, updatedAt: "", audience: "party", readers: [] }],
          } satisfies Page),
        write: () => Promise.reject(new Error("not asked")),
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: (req) => {
          sent.push(req);
          return Promise.resolve({ bodyRev: req.baseRev + 1, links: {}, ...(labeled ? { labels: {} } : {}) });
        },
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
  await settled();
  const server = () => store.snapshot().server!;
  const save = async (content: unknown[], deleted?: string[]) => {
    await store.saveBody({ baseRev: server().bodyRev!, saveId: `s${sent.length}`, doc: { type: "doc", content } as SaveRequest["doc"], newLinks: {}, ...(deleted === undefined ? {} : { deleted }) });
    await settled();
  };

  // Add a secret, and the save is stored: no read went, and the new secret is the DMs' with no readers.
  await save([block("Docks."), secretNode(x, "Old."), secretNode(y, "New.")]);
  assert.deepEqual(itemAudience(server(), { kind: "secret", id: y }), { kind: "dms", readers: [] });
  assert.deepEqual(itemAudience(server(), { kind: "secret", id: x }), { kind: "party", readers: [] }, "a secret the page held keeps what the last read said");
  assert.deepEqual(itemCounts(server(), 1).map((c) => c.words), ["Only you: 1 secret", "The party: 1 secret"]);
  // A save of text alone leaves the secrets as they were, the same array.
  const before = server().secrets;
  await save([block("Docks at dawn."), secretNode(x, "Old."), secretNode(y, "New.")]);
  assert.equal(server().secrets, before);
  // Delete secret: the save names it, and it goes from the counts and can't be revealed.
  await save([block("Docks at dawn."), secretNode(y, "New.")], [x]);
  assert.equal(itemAudience(server(), { kind: "secret", id: x }), null);
  assert.deepEqual(itemCounts(server(), 1).map((c) => c.words), ["Only you: 1 secret"]);
  // A stored secret the document leaves out without deleting it stays, as the server keeps it.
  await save([block("Docks at dawn.")]);
  assert.deepEqual(itemAudience(server(), { kind: "secret", id: y }), { kind: "dms", readers: [] });
  // An answer with no labels, which sets the body alone, gives a new secret its audience all the same.
  labeled = false;
  const z = "00000000-0000-4000-8000-000000000003";
  await save([block("Docks at dawn."), secretNode(z, "Newer.")]);
  assert.deepEqual(itemAudience(server(), { kind: "secret", id: z }), { kind: "dms", readers: [] });
  assert.equal(sent.length, 5);
});

test("a widening waits for the page's writes and is refused with words when they are not all stored, Undo of a hide among them, and a narrowing goes at once (B4-FABLE-2)", async () => {
  let asked = 0;
  let stored: (ok: boolean) => void = () => undefined;
  const { reveals, sent, shown } = harness({
    settle: () => {
      asked += 1;
      return new Promise((resolve) => (stored = resolve));
    },
  });
  const sharing = reveals.open(secret);
  const widening = sharing.share({ kind: "chosen", readers: ["b"] });
  await settled();
  assert.equal(asked, 1);
  assert.equal(sharing.snapshot().busy, true, "the picker shows it busy while the writes go");
  assert.equal(sent.length, 0, "nothing goes before the page's writes are stored");
  stored(false);
  assert.equal(await widening, false);
  assert.deepEqual([sharing.snapshot().busy, sharing.snapshot().error], [false, "unsaved"]);
  assert.equal(sent.length, 0);

  // A narrowing publishes nothing, so it goes at once, whatever the page's writes.
  shown.set(itemKey(secret), { kind: "party", readers: [] });
  assert.equal(await sharing.share({ kind: "dms", readers: [] }), true);
  assert.equal(asked, 1, "a hide waits for nothing");
  assert.deepEqual(sent.map((b) => b.audience), ["dms"]);
  // Undo of that hide widens again, so it waits too.
  const undo = sharing.undo();
  await settled();
  assert.equal(asked, 2);
  assert.equal(sent.length, 1);
  stored(true);
  assert.equal(await undo, true);
  assert.deepEqual(sent.map((b) => b.audience), ["dms", "party"]);
  // Bree for Corin takes the item from Corin but widens it to Bree, so it waits as well.
  shown.set(itemKey(secret), { kind: "chosen", readers: [{ id: "c", displayName: "Corin" }] });
  const swap = sharing.share({ kind: "chosen", readers: ["b"] });
  await settled();
  assert.equal(asked, 3);
  stored(true);
  assert.equal(await swap, true);
});

test("a reveal on a page whose editor's last save is stuck is refused and sends nothing, a hide goes, and a title typed just before goes first once the editor's text is stored (B4-FABLE-2)", async () => {
  const s = slowPage();
  s.out.shift()!.answer();
  await settled();
  const writes: PropertiesInput[] = [];
  const order: string[] = [];
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => Promise.resolve(s.store.snapshot().server!),
        write: (body) => {
          writes.push(body);
          order.push("write");
          return Promise.resolve({ properties: { id: "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b", type: "person", title: String(body.title), fields: {}, updatedAt: "" }, links: {} });
        },
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
  await settled();
  // The editor's last save waits on a conflict, so the editor says its text is not stored.
  let editorStored = false;
  store.beforeCopy(() => Promise.resolve(editorStored));
  const changes: AudienceInput[] = [];
  const queued = storeReveals(store, (body) => {
    changes.push(body);
    order.push("reveal");
    return Promise.resolve({ kind: body.audience, readers: [] });
  });
  let audience: PageAudience = { kind: "dms", readers: [] };
  const reveals = new ItemReveals({
    transport: { change: queued.change, history: () => Promise.resolve({ changes: [], trimmed: false }), members: () => Promise.resolve([member("b", "Bree")]) },
    audience: () => audience,
    valueAt: () => null,
    own: { wrote: () => false, unaliased: () => false, gave: () => false },
    changed: () => undefined,
    name: () => "Status",
    read: () => undefined,
    moved: () => undefined,
    stands: () => true,
    signedOut: () => undefined,
    stale: () => REVEAL_WORDS.stale,
    settle: { stored: () => settleWrites(store, null), words: REVEAL_WORDS.unsaved },
  });
  const sharing = reveals.open(status);
  assert.equal(await sharing.share({ kind: "party", readers: [] }), false);
  assert.equal(sharing.snapshot().error, REVEAL_WORDS.unsaved);
  assert.equal(changes.length, 0, "no reveal is sent while the editor's text is not stored");
  // A hide goes at once, the stuck save notwithstanding.
  audience = { kind: "party", readers: [] };
  assert.equal(await sharing.share({ kind: "dms", readers: [] }), true);
  assert.deepEqual(changes.map((c) => c.audience), ["dms"]);
  // Once the editor's text is stored, a title typed just before goes first, then the reveal.
  editorStored = true;
  audience = { kind: "dms", readers: [] };
  store.dispatch({ type: "type", key: TITLE, value: "Mira Vell of Saltmere" });
  assert.equal(await sharing.share({ kind: "party", readers: [] }), true);
  assert.deepEqual(writes, [{ title: "Mira Vell of Saltmere" }]);
  assert.deepEqual(order, ["reveal", "write", "reveal"]);
});

test("a widening's wait asks the values only the DMs see first, and the page's store only once their fields show what is stored (B4-FABLE-2)", async () => {
  const asked: string[] = [];
  const store = { settle: () => (asked.push("store"), Promise.resolve(true)) };
  assert.equal(await settleWrites(store, { settle: () => (asked.push("values"), Promise.resolve(false)) }), false);
  assert.deepEqual(asked, ["values"]);
  assert.equal(await settleWrites(store, { settle: () => (asked.push("values"), Promise.resolve(true)) }), true);
  assert.equal(await settleWrites({ settle: () => (asked.push("store"), Promise.resolve(false)) }, null), false);
  assert.deepEqual(asked, ["values", "values", "store", "store"]);
});

test("the page's store knows which values and which real name were written on this screen, and no other's in the same answers (MFL-SOL-06)", async () => {
  const start = slowPage();
  start.out.shift()!.answer();
  await settled();
  const read = start.store.snapshot().server!;
  const part = (name: string, valueAt: string): TrueValuePart => ({ part: name, audience: "dms", readers: [], valueAt });
  let parts: TrueValuePart[] = [];
  const store = new PageStore(
    { role: "dm", archived: false },
    {
      transport: {
        read: () => Promise.resolve(read),
        write: () => Promise.resolve({ properties: { id: read.id, type: read.type, title: "Vessa", fields: {}, updatedAt: "", values: { alias: "The Harbormaster", fields: {}, parts, linkedFrom: 0 } }, links: {}, labels: {} }),
        retype: () => Promise.reject(new Error("not asked")),
        saveBody: () => Promise.reject(new Error("not asked")),
      },
      generation: () => 0,
      schedule: () => () => undefined,
      signedOut: () => undefined,
      retry: () => undefined,
    },
  );
  await settled();
  parts = [part("class", "2.000001"), part("status", "3.000001"), part("title", "1.000001")];
  await store.sendValues({ trueValues: { status: "missing" } });
  const wrote = () => parts.map((p) => store.wrote(p.part, p.valueAt));
  assert.deepEqual(wrote(), [false, true, false], "another DM's class and real name came with it");
  parts = [part("status", "4.000001"), part("title", "5.000001")];
  store.dispatch({ type: "type", key: TITLE, value: "Vessa" });
  store.dispatch({ type: "submit", key: TITLE });
  await settled();
  assert.deepEqual(wrote(), [false, true]);
  await store.sendValues({ trueValues: { status: null } });
  assert.deepEqual(wrote(), [false, true], "a removal writes no value");
  // Another DM stored both at once, so both have one time, and the DM here then wrote the Status that was there already.
  parts = [part("class", "6.000001"), part("status", "6.000001")];
  await store.sendValues({ trueValues: { status: "missing" } });
  assert.deepEqual(wrote(), [false, true], "the class of that time is still another DM's (MFL-SOL-12)");
});

test("a list of Other names only the DMs read reveals, hides again and undoes as a value does, by its field's key, and counts as a value (M4C4-ASTRA-08)", async () => {
  const names: RevealItem = { kind: "field", key: "other_names" };
  const { reveals, sent, shown } = harness();
  const sharing = reveals.open(names);
  await sharing.readPlayers();
  assert.equal(await sharing.share({ kind: "chosen", readers: ["b"] }), true);
  shown.set(itemKey(names), { kind: "chosen", readers: [{ id: "b", displayName: "Bree" }] });
  assert.equal(await sharing.share({ kind: "dms", readers: [] }), true, "hidden again");
  assert.equal(await sharing.undo(), true);
  assert.deepEqual(sent, [
    { audience: "chosen", readers: ["b"], item: names, from: { kind: "dms", readers: [] } },
    { audience: "dms", item: names, from: { kind: "chosen", readers: ["b"] } },
    { audience: "chosen", readers: ["b"], item: names, from: { kind: "dms", readers: [] } },
  ]);
  const page = { type: "person" as const, audience: { kind: "party" as const, readers: [] }, secrets: [], values: { alias: null, fields: {}, parts: [{ part: "other_names", audience: "dms" as const, readers: [], valueAt: "1766620800.000001" }], linkedFrom: 0 } };
  assert.equal(itemName(names, page), "Other names");
  assert.deepEqual(itemAudience(page, names), { kind: "dms", readers: [] });
  assert.deepEqual(itemCounts(page, 1).map((c) => c.words), ["Only you: 1 value"]);
});

test("an item or a page with none of its changes kept says what is true: shared before the history kept while shared now, and while only the DMs read it not shared yet until the campaign's history is trimmed, and not shared in the history kept after, whatever the count kept (B4-FABLE-12, M4C4-ASTRA-12, B4-FABLE-20)", () => {
  const row = (id: string, item: HistoryChange["item"], extra: Partial<HistoryChange> = {}): HistoryChange => ({ id, item, at: "", by: null, from: { kind: "dms", readers: [] }, to: { kind: "party", readers: [] }, ...extra });
  const short = [row("p1", "page"), row("s2", "secret", { secretId: "s2" })];
  // A campaign whose history no trim ever cut: every change of the item is kept, so none kept means none made.
  assert.deepEqual(historyOf(short, secret, "dms", false), { changes: [], none: "Not shared yet." });
  assert.deepEqual(historyOf([], { kind: "page" }, "dms", false), { changes: [], none: "Not shared yet." });
  // Once a trim cut it, even a short history may have lost the item's changes.
  assert.deepEqual(historyOf(short, secret, "dms", true), { changes: [], none: "Not shared in the history kept." });
  assert.deepEqual(historyOf([], { kind: "page" }, "dms", true), { changes: [], none: "Not shared in the history kept." });
  for (const trimmed of [false, true]) {
    assert.deepEqual(historyOf(short, secret, "party", trimmed), { changes: [], none: "Shared before the history kept." });
    assert.deepEqual(historyOf(short, secret, "chosen", trimmed), { changes: [], none: "Shared before the history kept." });
  }
  // A page with 500 changes kept, none its own: the count says nothing, the trim's mark does.
  const full = Array.from({ length: 500 }, (_, i) => row(`f${i}`, "field", { key: "status" }));
  assert.deepEqual(historyOf(full, { kind: "page" }, "dms", false), { changes: [], none: "Not shared yet." });
  assert.deepEqual(historyOf(full, { kind: "page" }, "dms", true), { changes: [], none: "Not shared in the history kept." });
  assert.deepEqual(historyOf(full, { kind: "page" }, "party", true), { changes: [], none: "Shared before the history kept." });
  // Astra's case: the secret's own changes were trimmed past the 500, then a DM deleted another item, which took its rows
  // with it, so the history holds fewer than 500 and none of the secret's. The trim's mark stays, so it may have been shown.
  const kept = Array.from({ length: 500 }, (_, i) => (i < 20 ? row(`o${i}`, "secret", { secretId: "other" }) : row(`v${i}`, "field", { key: "status" })));
  const afterDeletion = kept.filter((c) => c.secretId !== "other");
  assert.equal(afterDeletion.length, 480);
  assert.deepEqual(historyOf(afterDeletion, secret, "dms", true), { changes: [], none: "Not shared in the history kept." });
  // The same deletion with no trim before it took only the other secret's own changes, so the history stays whole.
  assert.deepEqual(historyOf(afterDeletion, secret, "dms", false), { changes: [], none: "Not shared yet." });
  assert.deepEqual(historyOf(short, { kind: "page" }, "party", true), { changes: [short[0]], none: null });
});

test("an item's change with no audience on screen is refused with words and the page reads again, never sent without what it was built on (M4C4-OPUS-7)", async () => {
  const sent: AudienceInput[] = [];
  let reads = 0;
  const reveals = new ItemReveals({
    transport: { change: (body) => (sent.push(body), Promise.resolve({ kind: body.audience, readers: [] })), history: () => Promise.resolve({ changes: [], trimmed: false }), members: () => Promise.resolve([]) },
    audience: () => null,
    valueAt: () => null,
    own: { wrote: () => false, unaliased: () => false, gave: () => false },
    changed: () => undefined,
    name: () => "This secret",
    read: () => void (reads += 1),
    moved: () => undefined,
    stands: () => true,
    signedOut: () => undefined,
    stale: () => "stale",
  });
  const sharing = reveals.open(secret);
  assert.equal(await sharing.share({ kind: "party", readers: [] }), false);
  assert.equal(sharing.snapshot().error, "stale");
  assert.equal(sent.length, 0);
  assert.equal(reads, 1);
});
