import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { PAGE_SESSION_HEADER, type CoverAnswer, type Page } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, insertImage, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * A page's cover raced on two connections through the routes, as the app's
 * own role (docs/design/m4b-covers.md, section 6, and section 12's Races
 * row): m4b's swap of two images between two pages with a cover write on
 * one side, held at each step of its write and with either image's ID
 * first, a cover write and a body save of one page in either order, the
 * sweep beside a cover write in either order, and two writers setting one
 * page's cover at once. A held request waits at a statement of its own
 * transaction, through a pool whose connections hold the statement a gate
 * matches, and the other request's wait is read from `pg_stat_activity`.
 * The randomized saves test grows to covers in
 * server/http/saves.prop.itest.ts.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let imageDir: string;
const log = new LogCapture();

function config() {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: imageDir });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 8 });
  owner = ownerPool(db.url);
  imageDir = mkdtempSync(join(tmpdir(), "hoard-cover-races-"));
  app = await buildApp({ config: config(), pool, log, dist: null });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
  rmSync(imageDir, { recursive: true, force: true });
});

/** Gates a failed test left shut, opened after it, so no held statement outlives its test and holds a lock the next one meets. */
const openers: Array<() => void> = [];

afterEach(() => {
  for (const open of openers.splice(0)) open();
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

function call(method: InjectOptions["method"], url: string, who: Who, body: unknown, on: FastifyInstance): Promise<LightMyRequestResponse> {
  return on.inject({
    method,
    url,
    remoteAddress: freshIp(),
    headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function made(who: Who, campaign: string, title: string): Promise<string> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages`, who, { type: "person", title }, app);
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page.id;
}

/** An image node with its description. */
function image(asset: string): unknown {
  return { type: "image", attrs: { asset, alt: "" } };
}

/** A body of a paragraph and the given images. */
function bodyOf(...assets: string[]): unknown {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Mira's hall" }] }, ...assets.map(image)] };
}

/** Sends a save from the page's stored revision. */
async function save(who: Who, campaign: string, page: string, doc: unknown, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const { rows } = await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [page]);
  return call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, { baseRev: rows[0]!.body_rev, saveId: randomUUID(), doc, newLinks: {} }, on);
}

/** Sets a page's cover to `asset` at a point, or removes it for null. */
function cover(who: Who, campaign: string, page: string, asset: string | null, on: FastifyInstance = app, x = 0.5): Promise<LightMyRequestResponse> {
  return call("POST", `/api/campaigns/${campaign}/pages/${page}/cover`, who, { cover: asset === null ? null : { image: asset, x, y: 0.5, description: "" } }, on);
}

/** A page's uses of one part, as the owner reads its rows, sorted. */
async function uses(page: string, part: "body" | "cover"): Promise<string[]> {
  const { rows } = await owner.query<{ asset_id: string }>("select asset_id from asset_uses where page_id = $1 and part = $2 order by asset_id", [page, part]);
  return rows.map((r) => r.asset_id);
}

/** An image's count of uses, and whether it is marked unused. */
async function counted(id: string): Promise<{ uses: number; unused: boolean }> {
  const { rows } = await owner.query<{ uses: number; unused: boolean }>("select uses, unused_since is not null as unused from assets where id = $1", [id]);
  assert.ok(rows[0], `image ${id} is there`);
  return rows[0];
}

/** Each page of the campaign counts what `hoard_page_bytes()` gives it, and each image its rows of both parts. */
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

type World = { dm: Who; dm2: Who; campaign: string };

/** A campaign with two DMs. */
async function world(): Promise<World> {
  const [dm, dm2] = [await member(), await member()];
  return { dm, dm2, campaign: await campaignOf([[dm, "dm"], [dm2, "dm"]]) };
}

/** An image of the DMs' budget, with `id` when the test needs one ID before another. */
const dmsImage = (w: World, id?: string) => insertImage(owner, { campaign: w.campaign, createdBy: w.dm.id, ...(id === undefined ? {} : { id }) });

/**
 * A pool whose connections hold the first statement `match` finds until
 * the test opens the gate, so a test holds a request at a step of its
 * transaction through the route, with the locks it took before that step.
 */
function heldAt(match: RegExp): { pool: pg.Pool; reached: Promise<void>; open: () => void } {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let arrived!: () => void;
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  let armed = true;
  openers.push(release);
  const wrap = (client: pg.PoolClient) =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return async (text: unknown, values?: unknown[]) => {
            if (armed && typeof text === "string" && match.test(text)) {
              armed = false;
              arrived();
              await held;
            }
            return target.query(text as string, values);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const gated = new Proxy(pool, {
    get(target, prop) {
      if (prop === "connect") return async () => wrap(await target.connect());
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { pool: gated, reached, open: release };
}

/** An app over a pool that holds one statement, built for one request and closed after it. */
async function heldApp(match: RegExp): Promise<{ app: FastifyInstance; reached: Promise<void>; open: () => void }> {
  const gate = heldAt(match);
  return { app: await buildApp({ config: config(), pool: gate.pool, log, dist: null }), reached: gate.reached, open: gate.open };
}

/** Resolves once the held request reaches its statement, or fails at once when it is answered first, so a test never hangs on it. */
function reachedBefore(point: Promise<void>, answer: Promise<LightMyRequestResponse>): Promise<void> {
  return Promise.race([
    point,
    answer.then((res) => {
      throw new Error(`the held request was answered ${res.statusCode} before it reached its step: ${res.body}`);
    }),
  ]);
}

/** Waits until a backend of this database waits on a lock of `event`, as `pg_stat_activity` names it, or fails after 5 seconds. */
async function waitingOn(event: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = $1", [event]);
    if ((rows[0]?.n ?? 0) > 0) return;
    await delay(10);
  }
  throw new Error(`no request waited on a ${event} lock`);
}

/** The cover write's statements a test holds it at: the old cover's delete, after both images are locked, or the new cover's insert, after the delete. */
const COVER_DELETE = /delete from asset_uses where campaign_id = \$1 and page_id = \$2 and part = \$4 and asset_id = \$3/;
const COVER_INSERT = /insert into asset_uses \(campaign_id, page_id, part, asset_id, focus_x, focus_y, description\)/;
/** The cover write's read of the stored cover, after the campaign's lock, the page's row and the plan of its image. */
const COVER_READ = /^select u\.asset_id from asset_uses u where u\.campaign_id = \$1 and u\.page_id = \$2 and u\.part = \$3$/;

const deadlocks = () => log.entries().filter((e) => e.msg === "request deadlocked").length;

describe("a cover write on two connections (section 6)", () => {
  test("a cover write on page P that swaps image A for B, beside a save of page Q that swaps B for A, both commit whichever image's ID comes first and at whichever step the cover write is held: it locks both images in ID order before any use changes, so the save waits holding neither (rule 1)", async () => {
    for (const first of ["A", "B"] as const) {
      for (const step of [COVER_DELETE, COVER_INSERT]) {
        const w = await world();
        const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
        const [a, b] = first === "A" ? [low, high] : [high, low];
        await dmsImage(w, a);
        await dmsImage(w, b);
        const [p, q] = [await made(w.dm, w.campaign, "P"), await made(w.dm2, w.campaign, "Q")];
        assert.equal((await cover(w.dm, w.campaign, p, a)).statusCode, 200);
        assert.equal((await save(w.dm2, w.campaign, q, bodyOf(b))).statusCode, 200);
        const before = deadlocks();
        const held = await heldApp(step);
        const where = `${first} first, held before ${step === COVER_DELETE ? "the delete" : "the insert"}`;
        try {
          const writing = cover(w.dm, w.campaign, p, b, held.app);
          await reachedBefore(held.reached, writing);
          const saving = save(w.dm2, w.campaign, q, bodyOf(a));
          // The save meets the images the cover write holds at its own lock of both, so it holds neither when the write goes on.
          await waitingOn("transactionid");
          held.open();
          const [written, saved] = await Promise.all([writing, saving]);
          assert.equal(written.statusCode, 200, `${where}: ${written.body}`);
          assert.equal(saved.statusCode, 200, `${where}: ${saved.body}`);
        } finally {
          held.open();
          await held.app.close();
        }
        assert.equal(deadlocks(), before, `${where}: no deadlock`);
        assert.deepEqual([await uses(p, "cover"), await uses(p, "body"), await uses(q, "body"), await uses(q, "cover")], [[b], [], [a], []], where);
        assert.deepEqual([await counted(a), await counted(b)], [{ uses: 1, unused: false }, { uses: 1, unused: false }], where);
        await countsHold(w.campaign);
      }
    }
  });

  test("a cover write and a body save of one page serialize on its row in either order: the save keeps the cover, the cover write keeps the body, and every count is exact", async () => {
    for (const first of ["cover", "save"] as const) {
      const w = await world();
      const [c, d, e] = [await dmsImage(w), await dmsImage(w), await dmsImage(w)];
      const p = await made(w.dm, w.campaign, "P");
      assert.equal((await save(w.dm, w.campaign, p, bodyOf(d))).statusCode, 200);
      // The first request is held once it holds the page's row: the cover write at its insert, the save at its lock of its images.
      const held = await heldApp(first === "cover" ? COVER_INSERT : /hoard_lock_images/);
      try {
        const leading = first === "cover" ? cover(w.dm, w.campaign, p, c, held.app) : save(w.dm, w.campaign, p, bodyOf(d, e), held.app);
        await reachedBefore(held.reached, leading);
        const following = first === "cover" ? save(w.dm2, w.campaign, p, bodyOf(d, e)) : cover(w.dm2, w.campaign, p, c);
        await waitingOn("transactionid");
        held.open();
        const answers = await Promise.all([leading, following]);
        for (const res of answers) assert.equal(res.statusCode, 200, `${first} first: ${res.body}`);
      } finally {
        held.open();
        await held.app.close();
      }
      assert.deepEqual([await uses(p, "cover"), await uses(p, "body")], [[c], [d, e].sort()], `${first} first`);
      const page = (await call("GET", `/api/campaigns/${w.campaign}/pages/${p}`, w.dm, undefined, app)).json<{ page: Page }>().page;
      assert.deepEqual([page.cover?.id, page.images.map((i) => i.id)], [c, [d, e].sort()], `${first} first: the page answer`);
      assert.deepEqual([await counted(c), await counted(d), await counted(e)], [1, 1, 1].map(() => ({ uses: 1, unused: false })));
      await countsHold(w.campaign);
    }
  });

  test("Duplicate of a page whose cover is image A and whose body holds B, beside a save of another page that adds both, are both answered: it locks the cover's image with the body's, in ID order, before any use of the copy goes in (section 5.5, rule 1)", async () => {
    for (const first of ["A", "B"] as const) {
      const w = await world();
      const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
      const [a, b] = first === "A" ? [low, high] : [high, low];
      await dmsImage(w, a);
      await dmsImage(w, b);
      const [source, other] = [await made(w.dm, w.campaign, "Source"), await made(w.dm2, w.campaign, "Other")];
      assert.equal((await save(w.dm, w.campaign, source, bodyOf(b))).statusCode, 200);
      assert.equal((await cover(w.dm, w.campaign, source, a)).statusCode, 200);
      const before = deadlocks();
      // Held at the copy's first use, once its images are locked and before its uses go in, whose trigger would lock them too.
      const held = await heldApp(/insert into asset_uses \(campaign_id, page_id, part, source_secret, asset_id\) select/);
      let copy: LightMyRequestResponse;
      try {
        const copying = call("POST", `/api/campaigns/${w.campaign}/pages/${source}/duplicate`, w.dm, {}, held.app);
        await reachedBefore(held.reached, copying);
        const saving = save(w.dm2, w.campaign, other, bodyOf(a, b));
        await waitingOn("transactionid");
        held.open();
        const [copied, saved] = await Promise.all([copying, saving]);
        assert.equal(copied.statusCode, 201, `${first} first: ${copied.body}`);
        assert.equal(saved.statusCode, 200, `${first} first: ${saved.body}`);
        copy = copied;
      } finally {
        held.open();
        await held.app.close();
      }
      assert.equal(deadlocks(), before, `${first} first: no deadlock`);
      const id = copy.json<{ page: Page }>().page.id;
      assert.deepEqual([await uses(id, "cover"), await uses(id, "body")], [[a], [b]], `${first} first: the copy's cover and body`);
      assert.deepEqual([await counted(a), await counted(b)], [{ uses: 3, unused: false }, { uses: 3, unused: false }]);
      await countsHold(w.campaign);
    }
  });

  test("two writers setting one page's cover at once: the later commit wins, and each answer carries the cover it set", async () => {
    const w = await world();
    const [x, y] = [await dmsImage(w), await dmsImage(w)];
    const p = await made(w.dm, w.campaign, "P");
    const held = await heldApp(COVER_INSERT);
    let answers: LightMyRequestResponse[];
    try {
      const firstWrite = cover(w.dm, w.campaign, p, x, held.app, 0.25);
      await reachedBefore(held.reached, firstWrite);
      const secondWrite = cover(w.dm2, w.campaign, p, y, app, 0.75);
      await waitingOn("transactionid");
      held.open();
      answers = await Promise.all([firstWrite, secondWrite]);
    } finally {
      held.open();
      await held.app.close();
    }
    const [one, two] = answers.map((res) => {
      assert.equal(res.statusCode, 200, res.body);
      return res.json<CoverAnswer>();
    });
    assert.deepEqual([one!.cover?.id, one!.cover?.x, two!.cover?.id, two!.cover?.x], [x, 0.25, y, 0.75], "each answer carries the cover it set");
    assert.ok(Date.parse(two!.updatedAt) >= Date.parse(one!.updatedAt));
    assert.deepEqual(await uses(p, "cover"), [y], "the later commit wins");
    for (const who of [w.dm, w.dm2]) {
      const page = (await call("GET", `/api/campaigns/${w.campaign}/pages/${p}`, who, undefined, app)).json<{ page: Page }>().page;
      assert.deepEqual([page.cover?.id, page.cover?.x], [y, 0.75], "each writer reads the later cover at the next read");
    }
    assert.deepEqual([await counted(x), await counted(y)], [{ uses: 0, unused: true }, { uses: 1, unused: false }], "the first image, used by no page, is unused");
    await countsHold(w.campaign);
  });
});

describe("the sweep beside a cover write (section 6, rule 2)", () => {
  /** The hourly sweep of one campaign, as the owner with no scope, in a transaction of its own whose backend the test reads. */
  function sweeping(campaign: string): Promise<string[]> {
    return owner.query<{ image_id: string }>("select image_id from hoard_sweep_images($1)", [campaign]).then((r) => r.rows.map((row) => row.image_id));
  }

  test("the sweep waits on the campaign's lock for a cover write that planned an image unused for 49 hours, so the cover goes in and the image stays", async () => {
    const w = await world();
    const image = await dmsImage(w);
    await owner.query("update assets set unused_since = now() - interval '49 hours' where id = $1", [image]);
    const p = await made(w.dm, w.campaign, "P");
    const held = await heldApp(COVER_READ);
    let swept: string[];
    try {
      const writing = cover(w.dm, w.campaign, p, image, held.app);
      await reachedBefore(held.reached, writing);
      const sweep = sweeping(w.campaign);
      await waitingOn("advisory");
      held.open();
      assert.equal((await writing).statusCode, 200);
      swept = await sweep;
    } finally {
      held.open();
      await held.app.close();
    }
    assert.deepEqual(swept, [], "the sweep then finds the image in use");
    assert.deepEqual(await uses(p, "cover"), [image]);
    assert.deepEqual(await counted(image), { uses: 1, unused: false });
    await countsHold(w.campaign);
  });

  test("a cover write that meets the sweep holding the campaign's lock waits for it, then finds the image gone and answers image_refused, writing nothing, as an image picked after its 48 hours does", async () => {
    const w = await world();
    const image = await dmsImage(w);
    await owner.query("update assets set unused_since = now() - interval '49 hours' where id = $1", [image]);
    const p = await made(w.dm, w.campaign, "P");
    const { rows } = await owner.query<{ updated_at: string }>("select updated_at::text from pages where id = $1", [p]);
    const client = await owner.connect();
    let released = false;
    const finish = async () => {
      if (released) return;
      released = true;
      await client.query("commit").catch(() => undefined);
      client.release();
    };
    openers.push(() => void finish());
    let refused: LightMyRequestResponse;
    try {
      await client.query("begin");
      const swept = await client.query<{ image_id: string }>("select image_id from hoard_sweep_images($1)", [w.campaign]);
      assert.deepEqual(swept.rows.map((r) => r.image_id), [image], "the sweep deletes the image and holds the campaign's lock");
      const writing = cover(w.dm, w.campaign, p, image);
      await waitingOn("advisory");
      await finish();
      refused = await writing;
    } finally {
      await finish();
    }
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "image_refused", ids: [image] }]);
    assert.deepEqual(await uses(p, "cover"), []);
    assert.deepEqual((await owner.query<{ updated_at: string }>("select updated_at::text from pages where id = $1", [p])).rows, rows, "updated_at kept");
    await countsHold(w.campaign);
  });
});
