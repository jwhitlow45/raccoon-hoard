import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import type { SaveBodyAnswer } from "#shared/editor/save.ts";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, insertImage, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { IMAGE_USE_BYTES } from "../pages/images.ts";
import { purgePages } from "../pages/purge.ts";
import { LogCapture } from "../testing.ts";

/**
 * Images in a page's body through the routes (docs/design/m4b-images.md,
 * sections 5.7 and 6, and section 12's Saves and uses row): uses that
 * follow the body at every save, each counted 128 bytes of the page's
 * text, `400 image_refused` alike for a missing image, another budget's,
 * another campaign's and a swept one with nothing written, a save applied
 * before answering from its save ID without a plan, **Duplicate** copying
 * uses, the trash keeping them, **Delete now** and the purge dropping
 * them, and on two connections section 6's swap of two images between two
 * pages and astra's save of P racing **Delete now** of Q. Every request
 * runs as the app's own role, and the images are seeded as the owner,
 * since uploads are server/http/images.itest.ts's.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
const log = new LogCapture();
const canaries: string[] = [];

function config() {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 8 });
  owner = ownerPool(db.url);
  app = await buildApp({ config: config(), pool, log, dist: null });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string };
type Role = "dm" | "player" | "viewer";

async function member(): Promise<Who> {
  const id = await insertAccount(pool, { email: `${randomUUID().slice(0, 8)}@example.com`, displayName: `Member ${randomUUID().slice(0, 8)}` });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  return { id, cookie: row.token, session: row.id };
}

async function campaignOf(members: Array<[Who, Role]>): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, $2, $3)", [id, `Campaign ${id.slice(0, 8)}`, members[0]?.[0].id ?? null]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

function call(method: InjectOptions["method"], url: string, who: Who, body?: unknown, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  return on.inject({
    method,
    url,
    remoteAddress: freshIp(),
    headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function made(who: Who, campaign: string, title = "Page"): Promise<string> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages`, who, { type: "person", title });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page.id;
}

/** An image node with its description. */
function image(asset: string, alt = ""): unknown {
  return { type: "image", attrs: { asset, alt } };
}

/** A body of a paragraph and the given blocks. */
function bodyOf(...blocks: unknown[]): unknown {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Mira's hall" }] }, ...blocks] };
}

/** Sends a save from the page's stored revision, or from `baseRev`, with a new save ID unless one is given. */
async function save(who: Who, campaign: string, page: string, doc: unknown, opts: { saveId?: string; baseRev?: number; on?: FastifyInstance; newLinks?: Record<string, string> } = {}): Promise<LightMyRequestResponse> {
  const baseRev = opts.baseRev ?? (await stored(page)).body_rev;
  return call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, { baseRev, saveId: opts.saveId ?? randomUUID(), doc, newLinks: opts.newLinks ?? {} }, opts.on ?? app);
}

async function stored(page: string): Promise<{ body: unknown; body_rev: number; text_bytes: number }> {
  const { rows } = await owner.query("select body, body_rev, text_bytes from pages where id = $1", [page]);
  assert.ok(rows[0], "the page is there");
  return rows[0];
}

/** The images a page uses, as the owner reads its rows, sorted. */
async function uses(page: string): Promise<string[]> {
  const { rows } = await owner.query<{ asset_id: string }>("select asset_id from asset_uses where page_id = $1 order by asset_id", [page]);
  return rows.map((r) => r.asset_id);
}

/** An image's count of uses, and whether it is marked unused. */
async function counted(id: string): Promise<{ uses: number; unused: boolean }> {
  const { rows } = await owner.query<{ uses: number; unused: boolean }>("select uses, unused_since is not null as unused from assets where id = $1", [id]);
  assert.ok(rows[0], `image ${id} is there`);
  return rows[0];
}

/** Each page of the campaign counts what `hoard_page_bytes()` gives it, uses at 128 bytes each, and each image its rows' count. */
async function countsHold(campaign: string): Promise<void> {
  const { rows } = await owner.query<{ problem: string }>(
    `select 'page ' || p.id || ' stores ' || p.text_bytes || ' but counts ' || hoard_page_bytes(p.id) as problem
       from pages p where p.campaign_id = $1 and p.text_bytes is distinct from hoard_page_bytes(p.id)
     union all
     select 'image ' || a.id || ' counts ' || a.uses || ' uses'
       from assets a where a.campaign_id = $1 and (a.uses <> (select count(*) from asset_uses u where u.asset_id = a.id) or (a.uses = 0) <> (a.unused_since is not null))`,
    [campaign],
  );
  assert.deepEqual(rows.map((r) => r.problem), []);
}

type World = { dm: Who; dm2: Who; bree: Who; viewer: Who; campaign: string; other: string; dms: string[]; breeOwn: string; otherCampaigns: string };

/** A campaign with two DMs, Bree a Player and a Viewer, three images of the DMs' budget, one of Bree's own, and another campaign's image. */
async function world(): Promise<World> {
  const [dm, dm2, bree, viewer] = [await member(), await member(), await member(), await member()];
  const campaign = await campaignOf([
    [dm, "dm"],
    [dm2, "dm"],
    [bree, "player"],
    [viewer, "viewer"],
  ]);
  const other = await campaignOf([[dm, "dm"]]);
  const dms = [await insertImage(owner, { campaign, createdBy: dm.id }), await insertImage(owner, { campaign, createdBy: dm2.id }), await insertImage(owner, { campaign, createdBy: dm.id, phone: false, width: 640, height: 480 })];
  const breeOwn = await insertImage(owner, { campaign, owner: bree.id });
  const otherCampaigns = await insertImage(owner, { campaign: other, createdBy: dm.id });
  return { dm, dm2, bree, viewer, campaign, other, dms, breeOwn, otherCampaigns };
}

describe("a body's images and the page's uses", () => {
  test("uses follow the body at every save, each counted 128 bytes of the page's text, and the answer carries the facts of the images the body uses", async () => {
    const w = await world();
    const [a, b, c] = w.dms as [string, string, string];
    const page = await made(w.dm, w.campaign);
    const alt = `Canary description ${randomUUID().slice(0, 8)}`;
    canaries.push(alt);
    const first = await save(w.dm, w.campaign, page, bodyOf(image(a, alt)));
    assert.equal(first.statusCode, 200, first.body);
    const answer = first.json<SaveBodyAnswer>();
    assert.deepEqual(answer.images, [{ id: a, width: 1024, height: 768, phone: true }]);
    assert.deepEqual(await uses(page), [a]);
    assert.deepEqual(await counted(a), { uses: 1, unused: false });
    const { rows: one } = await owner.query<{ text_bytes: number; body_bytes: number }>("select text_bytes, octet_length(body::text) as body_bytes from pages where id = $1", [page]);
    assert.equal(one[0]!.text_bytes, one[0]!.body_bytes + IMAGE_USE_BYTES, "the body's text and 128 bytes for its one use");

    // The same image twice is one use, and an image in a list item and in a table cell counts as any other.
    const listed = { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }, image(b)] }] };
    const tabled = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [image(c)] }] }] };
    const second = await save(w.dm, w.campaign, page, bodyOf(image(a), image(a, "again"), listed, tabled));
    assert.equal(second.statusCode, 200, second.body);
    assert.deepEqual(await uses(page), [a, b, c].sort());
    assert.deepEqual(
      second.json<SaveBodyAnswer>().images,
      [
        { id: a, width: 1024, height: 768, phone: true },
        { id: b, width: 1024, height: 768, phone: true },
        { id: c, width: 640, height: 480, phone: false },
      ].sort((x, y) => (x.id < y.id ? -1 : 1)),
    );
    assert.equal((await counted(a)).uses, 1, "one use however often the body shows it");

    const third = await save(w.dm, w.campaign, page, bodyOf(image(b)));
    assert.equal(third.statusCode, 200, third.body);
    assert.deepEqual(await uses(page), [b]);
    assert.deepEqual(await counted(a), { uses: 0, unused: true }, "an image the body dropped is marked unused");
    assert.deepEqual(await counted(c), { uses: 0, unused: true });
    const none = await save(w.dm, w.campaign, page, bodyOf());
    assert.equal(none.statusCode, 200, none.body);
    assert.deepEqual(await uses(page), []);
    assert.deepEqual(none.json<SaveBodyAnswer>().images, []);
    await countsHold(w.campaign);

    // A Player's own page takes the Player's own image.
    const own = await made(w.bree, w.campaign);
    const mine = await save(w.bree, w.campaign, own, bodyOf(image(w.breeOwn, "Bree's map")));
    assert.equal(mine.statusCode, 200, mine.body);
    assert.deepEqual(await uses(own), [w.breeOwn]);
    await countsHold(w.campaign);
    assert.equal(log.lines.find((line) => line.includes(alt)), undefined, "no log line holds a description");
  });

  test("an image the page cannot use, missing, swept, another budget's or another campaign's, answers 400 image_refused alike with the IDs sent, and nothing is written", async () => {
    const w = await world();
    const [a] = w.dms as [string];
    const page = await made(w.dm, w.campaign);
    assert.equal((await save(w.dm, w.campaign, page, bodyOf(image(a)))).statusCode, 200);
    const before = await stored(page);
    const swept = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm.id });
    await owner.query("delete from assets where id = $1", [swept]);
    const refusals: Record<string, string> = { missing: randomUUID(), swept, "another budget's": w.breeOwn, "another campaign's": w.otherCampaigns };
    const shapes = new Set<string>();
    for (const [kind, id] of Object.entries(refusals)) {
      const res = await save(w.dm, w.campaign, page, bodyOf(image(id)));
      assert.equal(res.statusCode, 400, `${kind}: ${res.body}`);
      assert.deepEqual(res.json(), { error: "image_refused", ids: [id] }, kind);
      assert.equal(res.headers["cache-control"], "no-store");
      shapes.add(JSON.stringify({ status: res.statusCode, type: res.headers["content-type"], body: res.body.replace(id, "ID") }));
      const now = await stored(page);
      assert.deepEqual(now, before, `${kind}: nothing written`);
      assert.deepEqual(await uses(page), [a], `${kind}: the uses are as they were`);
    }
    assert.equal(shapes.size, 1, "every refusal answers the same, but for the ID");

    // A body with a usable image and two refused ones names only those two, sorted, and adds nothing.
    const [x, y] = [randomUUID(), w.otherCampaigns];
    const mixed = await save(w.dm, w.campaign, page, bodyOf(image(w.dms[1]!), image(y), image(x)));
    assert.equal(mixed.statusCode, 400);
    assert.deepEqual(mixed.json(), { error: "image_refused", ids: [x, y].sort() });
    assert.deepEqual(await uses(page), [a]);
    assert.deepEqual(await counted(w.dms[1]!), { uses: 0, unused: true });

    // The other way round: a DMs' image on a Player's own page, and the Player's own image on a DM page by a DM.
    const own = await made(w.bree, w.campaign);
    const dmsOnOwn = await save(w.bree, w.campaign, own, bodyOf(image(a)));
    assert.equal(dmsOnOwn.statusCode, 400);
    assert.deepEqual(dmsOnOwn.json(), { error: "image_refused", ids: [a] });
    assert.deepEqual(await uses(own), []);

    // Made a DM, Bree reads her own images and the DMs' alike, so only the budget check keeps each on its own pages.
    await owner.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [w.campaign, w.bree.id]);
    const ownOnDms = await save(w.bree, w.campaign, page, bodyOf(image(w.breeOwn)));
    assert.deepEqual([ownOnDms.statusCode, ownOnDms.json()], [400, { error: "image_refused", ids: [w.breeOwn] }], "her own image on a DM page");
    const dmsOnHers = await save(w.bree, w.campaign, own, bodyOf(image(a)));
    assert.deepEqual([dmsOnHers.statusCode, dmsOnHers.json()], [400, { error: "image_refused", ids: [a] }], "a DMs' image on her own page");
    assert.deepEqual(await uses(page), [a]);
    assert.deepEqual(await uses(own), []);
    await countsHold(w.campaign);
  });

  test("under the free-disk floor a save that only adds an image is refused as added text is, and one that drops an image passes", async () => {
    const w = await world();
    const [a, b] = w.dms as [string, string];
    const page = await made(w.dm, w.campaign);
    assert.equal((await save(w.dm, w.campaign, page, bodyOf(image(a), image(a)))).statusCode, 200);
    const low = await buildApp({ config: config(), pool, log, dist: null, measureDisk: async () => ({ bavail: 1_048_576, bsize: 1_024 }) });
    try {
      // A body of the same length with a second image: the new use's 128 bytes are its only growth.
      const grown = await save(w.dm, w.campaign, page, bodyOf(image(a), image(b)), { on: low });
      assert.equal(grown.statusCode, 507, grown.body);
      assert.deepEqual(grown.json(), { error: "storage_full" });
      assert.deepEqual(await uses(page), [a]);
      // Swapping one image for another grows nothing, and dropping them shrinks the page.
      assert.equal((await save(w.dm, w.campaign, page, bodyOf(image(b), image(b)), { on: low })).statusCode, 200);
      assert.deepEqual(await uses(page), [b]);
      assert.equal((await save(w.dm, w.campaign, page, bodyOf(), { on: low })).statusCode, 200);
      assert.deepEqual(await uses(page), []);
    } finally {
      await low.close();
    }
  });

  test("a save applied before answers from its save ID without planning its images, whatever happened to them since", async () => {
    const w = await world();
    const [a] = w.dms as [string];
    const page = await made(w.dm, w.campaign);
    const saveId = randomUUID();
    const first = await save(w.dm, w.campaign, page, bodyOf(image(a)), { saveId, baseRev: 0 });
    assert.equal(first.statusCode, 200, first.body);
    // The image goes as an operator would remove it, use and all, which a plan would now refuse.
    await owner.query("delete from asset_uses where page_id = $1", [page]);
    await owner.query("delete from assets where id = $1", [a]);
    const retry = await save(w.dm, w.campaign, page, bodyOf(image(a)), { saveId, baseRev: 0 });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(retry.json<SaveBodyAnswer>().bodyRev, 1);
  });

  test("Duplicate copies its source's uses, counted in the copy's bytes, and adds no image, for a DM page and a Player's own", async () => {
    const w = await world();
    const [a, b] = w.dms as [string, string];
    const source = await made(w.dm, w.campaign);
    assert.equal((await save(w.dm, w.campaign, source, bodyOf(image(a), image(b)))).statusCode, 200);
    const { rows: before } = await owner.query<{ n: number }>("select count(*)::int as n from assets where campaign_id = $1", [w.campaign]);
    const res = await call("POST", `/api/campaigns/${w.campaign}/pages/${source}/duplicate`, w.dm2, {});
    assert.equal(res.statusCode, 201, res.body);
    const copy = res.json<{ page: Page }>().page;
    assert.deepEqual(await uses(copy.id), [a, b].sort());
    assert.deepEqual(copy.images.map((i) => i.id), [a, b].sort(), "the copy's answer lists its images");
    assert.equal((await counted(a)).uses, 2);
    const { rows: after } = await owner.query<{ n: number }>("select count(*)::int as n from assets where campaign_id = $1", [w.campaign]);
    assert.equal(after[0]!.n, before[0]!.n, "no image is added");
    // The copy saves as any page: dropping one image leaves the source's use.
    const copied = await stored(copy.id);
    assert.equal((await save(w.dm2, w.campaign, copy.id, bodyOf(image(b)), { baseRev: copied.body_rev })).statusCode, 200);
    assert.deepEqual(await counted(a), { uses: 1, unused: false });

    const own = await made(w.bree, w.campaign);
    assert.equal((await save(w.bree, w.campaign, own, bodyOf(image(w.breeOwn)))).statusCode, 200);
    const mine = await call("POST", `/api/campaigns/${w.campaign}/pages/${own}/duplicate`, w.bree, {});
    assert.equal(mine.statusCode, 201, mine.body);
    assert.deepEqual(await uses(mine.json<{ page: Page }>().page.id), [w.breeOwn]);
    await countsHold(w.campaign);
  });

  test("the trash keeps a page's uses and Restore keeps them, while Delete now and the purge drop them and mark images left with none unused", async () => {
    const w = await world();
    const [a, b] = w.dms as [string, string];
    const page = await made(w.dm, w.campaign);
    assert.equal((await save(w.dm, w.campaign, page, bodyOf(image(a)))).statusCode, 200);
    assert.ok((await call("DELETE", `/api/campaigns/${w.campaign}/pages/${page}`, w.dm)).statusCode < 300);
    assert.deepEqual(await uses(page), [a], "the trash keeps them");
    assert.deepEqual(await counted(a), { uses: 1, unused: false });
    assert.ok((await call("POST", `/api/campaigns/${w.campaign}/pages/${page}/restore`, w.dm, {})).statusCode < 300);
    assert.deepEqual(await uses(page), [a]);
    assert.ok((await call("DELETE", `/api/campaigns/${w.campaign}/pages/${page}`, w.dm)).statusCode < 300);
    const gone = await call("DELETE", `/api/campaigns/${w.campaign}/trash/${page}`, w.dm);
    assert.ok(gone.statusCode < 300, gone.body);
    assert.deepEqual(await counted(a), { uses: 0, unused: true }, "Delete now takes the uses with the page");

    const purged = await made(w.dm, w.campaign);
    assert.equal((await save(w.dm, w.campaign, purged, bodyOf(image(b)))).statusCode, 200);
    assert.ok((await call("DELETE", `/api/campaigns/${w.campaign}/pages/${purged}`, w.dm)).statusCode < 300);
    await owner.query("update pages set trashed_at = now() - interval '31 days' where id = $1", [purged]);
    await purgePages(pool, { info: () => undefined, warn: () => undefined });
    assert.deepEqual(await counted(b), { uses: 0, unused: true }, "the purge takes them too");
    await countsHold(w.campaign);
  });
});

/** Text a gated statement matches, and what it waits for before it runs. */
type Gate = { match: RegExp; wait: () => Promise<void> };

/**
 * A pool whose connections hold each statement a gate matches until the
 * gate opens, each gate for its first matching statement alone, so a test
 * can hold a save at a step of its transaction through the route.
 */
function gatedPool(base: pg.Pool, gates: Gate[]): pg.Pool {
  const left = [...gates];
  const wrap = (client: pg.PoolClient) =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return async (text: unknown, values?: unknown[]) => {
            const sql = typeof text === "string" ? text : "";
            const at = left.findIndex((g) => g.match.test(sql));
            if (at >= 0) await left.splice(at, 1)[0]!.wait();
            return target.query(text as string, values);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "connect") return async () => wrap(await target.connect());
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A gate that opens once `count` statements have reached it, so each waits for the others. */
function barrier(count: number): () => Promise<void> {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return () => {
    arrived++;
    if (arrived >= count) open();
    return opened;
  };
}

/** Waits until a request of this database waits on a lock of `event`, as `pg_stat_activity` names it. */
async function waitingOn(event: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = $1", [event]);
    if ((rows[0]?.n ?? 0) > 0) return;
    await delay(10);
  }
  throw new Error(`no request waited on a ${event} lock`);
}

describe("saves with images on two connections (section 6)", () => {
  test("page P drops image A and adds B while page Q drops B and adds A, at once, and both saves are stored", async () => {
    const w = await world();
    const [a, b] = w.dms as [string, string];
    const [p, q] = [await made(w.dm, w.campaign, "P"), await made(w.dm2, w.campaign, "Q")];
    assert.equal((await save(w.dm, w.campaign, p, bodyOf(image(a)))).statusCode, 200);
    assert.equal((await save(w.dm2, w.campaign, q, bodyOf(image(b)))).statusCode, 200);
    // Each save waits at the first statement of its use sync until the other is there too, so both sync at once.
    const meet = barrier(2);
    const sync = /hoard_lock_images|delete from asset_uses|insert into asset_uses/;
    const gated = gatedPool(pool, [
      { match: sync, wait: meet },
      { match: sync, wait: meet },
    ]);
    const twin = await buildApp({ config: config(), pool: gated, log, dist: null });
    try {
      const [fromP, fromQ] = await Promise.all([save(w.dm, w.campaign, p, bodyOf(image(b)), { on: twin }), save(w.dm2, w.campaign, q, bodyOf(image(a)), { on: twin })]);
      assert.equal(fromP.statusCode, 200, fromP.body);
      assert.equal(fromQ.statusCode, 200, fromQ.body);
    } finally {
      await twin.close();
    }
    assert.deepEqual(await uses(p), [b]);
    assert.deepEqual(await uses(q), [a]);
    assert.deepEqual(await counted(a), { uses: 1, unused: false });
    assert.deepEqual(await counted(b), { uses: 1, unused: false });
    await countsHold(w.campaign);
  });

  test("a save of P that changes its link to trashed page Q and drops image A, racing Delete now of Q, which also uses A, is answered, and so is Delete now (M4B-ASTRA-10)", async () => {
    const w = await world();
    const [a] = w.dms as [string];
    const [p, q] = [await made(w.dm, w.campaign, "P"), await made(w.dm, w.campaign, "Q")];
    const handle = randomUUID();
    const mention = (before: string) => ({ type: "paragraph", content: [{ type: "text", text: `${before} ` }, { type: "pageMention", attrs: { link: handle, text: "Q" } }] });
    assert.equal((await save(w.dm, w.campaign, p, { type: "doc", content: [mention("Ask"), image(a)] }, { newLinks: { [handle]: q } })).statusCode, 200);
    assert.equal((await save(w.dm, w.campaign, q, bodyOf(image(a)))).statusCode, 200);
    assert.ok((await call("DELETE", `/api/campaigns/${w.campaign}/pages/${q}`, w.dm)).statusCode < 300);
    // P's save holds its link row, rewritten for its new sentence, then waits before it locks its images.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const atLock = new Promise<void>((resolve) => (reached = resolve));
    const gated = gatedPool(pool, [
      {
        match: /hoard_lock_images/,
        wait: () => {
          reached();
          return held;
        },
      },
    ]);
    const twin = await buildApp({ config: config(), pool: gated, log, dist: null });
    try {
      const fromP = save(w.dm, w.campaign, p, { type: "doc", content: [mention("Then ask")] }, { on: twin });
      await atLock;
      const deleting = call("DELETE", `/api/campaigns/${w.campaign}/trash/${q}`, w.dm2);
      await waitingOn("advisory");
      release();
      const [saved, deleted] = await Promise.all([fromP, deleting]);
      assert.equal(saved.statusCode, 200, saved.body);
      assert.ok(deleted.statusCode < 300, deleted.body);
    } finally {
      release();
      await twin.close();
    }
    assert.deepEqual(await uses(p), []);
    assert.deepEqual(await counted(a), { uses: 0, unused: true });
    const { rows } = await owner.query("select 1 from pages where id = $1", [q]);
    assert.equal(rows.length, 0, "Q is gone");
    await countsHold(w.campaign);
  });
});
