import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyBaseLogger, FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { buildApp, imageCleanupOf } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { CommitOutcomeUnknown, withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { loadConfig, type Config } from "../config.ts";
import { FREE_DISK_FLOOR, type MeasureDisk } from "../disk.ts";
import { accountWithPassword, freshIp, insertImage, insertPage, insertUse, latch, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { PIPELINE } from "./budget.ts";
import { CLEANUP_BATCH, ImageCleanup, ORPHAN_AGE_MS } from "./cleanup.ts";
import { ImageError } from "./errors.ts";
import { campaignFolder, isTrashDay, storedImagePaths, trashedImagePaths, type StoredImage } from "./paths.ts";
import { flat } from "./testing.ts";
import { trashDay } from "./trash.ts";
import { Images } from "./upload.ts";

/*
 * The cleanup of images against the database, as the app's role
 * (docs/design/m4b-images.md, sections 5.9, 5.10 and 6, section 12's
 * Cleanup row, and m4b-covers.md's row for this commit): the sweep 48
 * hours after an image's last use, a body's or a cover's, and not a minute
 * before, the trash keeping a page's images and an undo bringing one back,
 * departures, freed seats and rejoins taking their images with their rows,
 * repeated cycles never passing a campaign's sum, an account's and a
 * campaign's deletion moving their files through the routes, a lost commit
 * answer for an upload, a sweep and an account's deletion moving and
 * deleting no file in either outcome, the mover merging into a day that
 * holds the campaign's folder and finishing after it was cut off, the
 * sweep and a save on two connections, the trash's days and its early
 * emptying under the disk floor, the orphan sweep and its skip on a
 * database that names none of the folder's campaigns, and a stop ending a
 * run early. Every image file lives in a folder of this file's own, and
 * each check reads where an image's three files are: in their place, in
 * the trash under one day, or gone.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let imageDir: string;
const log = new LogCapture();
const hasher = new TestHasher();
const PASSWORD = "a long cleanup password for tests";
const HOUR = 3_600_000;
/** A minute either side of the 48 hours. */
const MINUTE = 60_000;
const opened: Images[] = [];

function config(env: Record<string, string> = {}): Config {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: imageDir, ...env });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 10 });
  owner = ownerPool(db.url);
  imageDir = mkdtempSync(join(tmpdir(), "hoard-cleanup-"));
  app = await buildApp({ config: config(), pool, log, dist: null, hasher });
});

after(async () => {
  for (const images of opened) await images.close();
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
  rmSync(imageDir, { recursive: true, force: true });
});

/** The cleanup with its own clock, writing to the app's log, as the hourly cleanup runs it. */
function cleanup(opts: { now?: () => number; measureDisk?: MeasureDisk; pool?: pg.Pool; dir?: string } = {}): ImageCleanup {
  return new ImageCleanup({ pool: opts.pool ?? pool, dir: opts.dir ?? imageDir, log: app.log, ...(opts.now ? { now: opts.now } : {}), ...(opts.measureDisk ? { measureDisk: opts.measureDisk } : {}) });
}

type Who = { id: string; cookie: string; session: string };
type Role = "dm" | "player" | "viewer";

async function member(): Promise<Who> {
  const id = await accountWithPassword(pool, hasher, { email: `${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD, displayName: `Member ${randomUUID().slice(0, 8)}` });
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

function bodyOf(...images: string[]): unknown {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Mira's hall" }] }, ...images.map((asset) => ({ type: "image", attrs: { asset, alt: "" } }))] };
}

/** A body save of the page with these images, from its stored revision, through `on`. */
async function saveOn(on: FastifyInstance, who: Who, campaign: string, page: string, ...images: string[]): Promise<LightMyRequestResponse> {
  const { rows } = await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [page]);
  return call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, { baseRev: rows[0]?.body_rev, saveId: randomUUID(), doc: bodyOf(...images), newLinks: {} }, on);
}

const save = (who: Who, campaign: string, page: string, ...images: string[]) => saveOn(app, who, campaign, page, ...images);

function cover(who: Who, campaign: string, page: string, image: string | null): Promise<LightMyRequestResponse> {
  return call("POST", `/api/campaigns/${campaign}/pages/${page}/cover`, who, { cover: image === null ? null : { image, x: 0.5, y: 0.5, description: "" } });
}

/** An image seeded as the owner, its three files written in their places as an upload leaves them. */
async function seeded(campaign: string, opts: { owner?: string; createdBy?: string; bytes?: number } = {}): Promise<StoredImage> {
  const id = await insertImage(owner, { campaign, ...opts });
  const image: StoredImage = { campaignId: campaign, id, pipeline: PIPELINE, phone: true };
  const paths = storedImagePaths(imageDir, image);
  for (const path of [paths.full, paths.phone!, paths.small]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, randomBytes(64));
  }
  return image;
}

function live(image: StoredImage): string[] {
  const p = storedImagePaths(imageDir, image);
  return [p.full, p.phone, p.small].filter((path): path is string => path !== null);
}

function trashDays(): string[] {
  return existsSync(join(imageDir, "trash")) ? readdirSync(join(imageDir, "trash")).filter(isTrashDay).sort() : [];
}

/** Where an image's three files are: all in their place, all in the trash under one day, or gone from both. Anything else fails. */
function whereIs(image: StoredImage): "place" | "gone" | { trash: string } {
  const here = live(image).map((path) => existsSync(path));
  const days = trashDays().filter((day) => {
    const t = trashedImagePaths(imageDir, day, image);
    return [t.full, t.phone, t.small].some((path) => path !== null && existsSync(path));
  });
  if (here.every(Boolean) && days.length === 0) return "place";
  if (!here.some(Boolean) && days.length === 0) return "gone";
  if (!here.some(Boolean) && days.length === 1) {
    const t = trashedImagePaths(imageDir, days[0]!, image);
    if ([t.full, t.phone, t.small].every((path) => path === null || existsSync(path))) return { trash: days[0]! };
  }
  assert.fail(`image ${image.id}'s files are split: ${JSON.stringify({ here, days })}`);
}

/**
 * Where an image's files should be once moved: in the trash under the day
 * of `at`, the clock a test gave the cleanup, or unset, of the move's own
 * moment, which each moved file's modified time keeps and which must be
 * within the last minutes. So a run across UTC midnight is checked against
 * the day it filed under, not the day of the check.
 */
function inTrash(image: StoredImage, at?: number): { trash: string } {
  if (at !== undefined) return { trash: trashDay(new Date(at)) };
  const day = trashDays().find((d) => existsSync(trashedImagePaths(imageDir, d, image).full));
  if (day === undefined) return { trash: "nowhere" };
  const moved = statSync(trashedImagePaths(imageDir, day, image).full).mtimeMs;
  assert.ok(Math.abs(Date.now() - moved) < 10 * MINUTE, `image ${image.id} moved at ${new Date(moved).toISOString()}, not just now`);
  return { trash: trashDay(new Date(moved)) };
}

async function rowOf(image: string): Promise<{ uses: number; unused: boolean } | null> {
  const { rows } = await owner.query<{ uses: number; unused: boolean }>("select uses, unused_since is not null as unused from assets where id = $1", [image]);
  return rows[0] ?? null;
}

async function queued(campaign: string): Promise<Array<string | null>> {
  const { rows } = await owner.query<{ id: string | null }>("select id from image_files_gone where campaign_id = $1 order by id nulls first", [campaign]);
  return rows.map((r) => r.id);
}

/** Sets an image's `unused_since` back by `ms`, as the clock moving on would. */
async function unusedFor(image: string, ms: number): Promise<void> {
  const { rowCount } = await owner.query("update assets set unused_since = now() - make_interval(secs => $2::double precision / 1000) where id = $1 and unused_since is not null", [image, ms]);
  assert.equal(rowCount, 1, "the image is unused");
}

/** The log lines with this message since `from`, for one campaign or all. */
function lines(msg: string, from: number, campaignId?: string): Record<string, unknown>[] {
  return log
    .entries()
    .slice(from)
    .filter((l) => l.msg === msg && (campaignId === undefined || l.campaignId === campaignId));
}

const mark = () => log.entries().length;

describe("the sweep", () => {
  test("an image is swept 48 hours after its last use and not a minute before, its three files moved to the trash after it, with its lines", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const page = await made(dm, c);
    const image = await seeded(c, { createdBy: dm.id, bytes: 4 * 4096 + 1024 });
    assert.equal((await save(dm, c, page, image.id)).statusCode, 200);
    assert.equal((await save(dm, c, page)).statusCode, 200, "the last use goes");
    assert.deepEqual(await rowOf(image.id), { uses: 0, unused: true });
    await unusedFor(image.id, 48 * HOUR - MINUTE);
    const from = mark();
    await cleanup().hourly();
    assert.deepEqual(await rowOf(image.id), { uses: 0, unused: true }, "a minute before its 48 hours it stays");
    assert.equal(whereIs(image), "place");
    await unusedFor(image.id, 48 * HOUR + MINUTE);
    await cleanup().hourly();
    assert.equal(await rowOf(image.id), null, "a minute after, it is gone");
    assert.deepEqual(whereIs(image), inTrash(image), "its full, phone and small files are in today's trash");
    assert.deepEqual(await queued(c), [], "and the queue's rows the mover moved are gone");
    assert.deepEqual(lines("images swept", from, c).map(({ count, bytes }) => ({ count, bytes })), [{ count: 1, bytes: 4 * 4096 + 1024 }]);
    assert.deepEqual(lines("image files moved", from, c).map(({ count }) => count), [3]);
    assert.deepEqual((await owner.query("select bytes::int as bytes from image_bytes where campaign_id = $1 and owner_id is null", [c])).rows, [{ bytes: 0 }], "its bytes left the budget");
  });

  test("a campaign with more than 1,000 images due is swept and its queue moved in one run, a call at a time", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    await owner.query(
      `insert into assets (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by, unused_since)
       select $1::uuid, gen_random_uuid(), null, sha256(convert_to($4::text || n::text, 'UTF8')), $2, 10, 10, false, false, 5120, $3, now() - interval '49 hours'
         from generate_series(1, 1001) n`,
      [c, PIPELINE, dm.id, c],
    );
    const from = mark();
    await cleanup().hourly();
    assert.equal(Number((await owner.query<{ n: string }>("select count(*) as n from assets where campaign_id = $1", [c])).rows[0]!.n), 0);
    assert.deepEqual(lines("images swept", from, c).map(({ count, bytes }) => ({ count, bytes })), [{ count: 1001, bytes: 1001 * 5120 }], "one line for the campaign");
    assert.deepEqual(await queued(c), [], "and the mover read the queue to its end");
  });

  test("a call while a run goes on answers that run, for the hourly part and the orphan sweep alike", async () => {
    const c = cleanup();
    const [hourly, again] = [c.hourly(), c.hourly()];
    assert.equal(hourly, again);
    const [orphans, more] = [c.orphans(), c.orphans()];
    assert.equal(orphans, more);
    await Promise.all([hourly, orphans]);
    assert.notEqual(c.hourly(), hourly, "and a call after it ends starts a new run");
    await c.settled();
  });

  test("an upload no page ever used is swept 48 hours on", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const page = await made(dm, c);
    const bytes = await flat(1_200, 800, { color: { r: 9, g: 120, b: 77 } }).png().toBuffer();
    const res = await app.inject({
      method: "POST",
      url: `/api/campaigns/${c}/pages/${page}/images`,
      remoteAddress: freshIp(),
      headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: dm.session, "content-type": "image/png" },
      payload: bytes,
    });
    assert.equal(res.statusCode, 200, res.body);
    const facts = res.json<{ image: { id: string; phone: boolean } }>().image;
    const image: StoredImage = { campaignId: c, id: facts.id, pipeline: PIPELINE, phone: facts.phone };
    assert.equal(whereIs(image), "place");
    await unusedFor(image.id, 48 * HOUR - MINUTE);
    await cleanup().hourly();
    assert.ok(await rowOf(image.id));
    await unusedFor(image.id, 48 * HOUR + MINUTE);
    await cleanup().hourly();
    assert.equal(await rowOf(image.id), null);
    assert.deepEqual(whereIs(image), inTrash(image));
  });

  test("a page in the trash keeps its images however long, and Restore brings them back to its readers", async () => {
    const [dm, bree] = [await member(), await member()];
    const c = await campaignOf([
      [dm, "dm"],
      [bree, "player"],
    ]);
    const page = await insertPage(owner, { campaign: c, createdBy: dm.id, audience: "party" });
    const image = await seeded(c, { createdBy: dm.id });
    assert.equal((await save(dm, c, page, image.id)).statusCode, 200);
    const read = (who: Who) => call("GET", `/api/campaigns/${c}/images/${image.id}/full`, who).then((r) => r.statusCode);
    assert.equal(await read(bree), 200);
    assert.equal((await call("DELETE", `/api/campaigns/${c}/pages/${page}`, dm)).statusCode, 204);
    assert.equal(await read(bree), 404, "in the trash its image serves to no reader");
    await owner.query("update assets set created_at = now() - interval '30 days' where id = $1", [image.id]);
    await cleanup().hourly();
    assert.deepEqual(await rowOf(image.id), { uses: 1, unused: false }, "its use keeps it");
    assert.equal(whereIs(image), "place");
    assert.equal((await call("POST", `/api/campaigns/${c}/pages/${page}/restore`, dm)).statusCode, 200);
    assert.equal(await read(bree), 200, "Restore brings it back");
  });

  test("an undo inside the 48 hours brings an image back, and a save after the sweep meets image_refused with nothing written", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const page = await made(dm, c);
    const image = await seeded(c, { createdBy: dm.id });
    assert.equal((await save(dm, c, page, image.id)).statusCode, 200);
    assert.equal((await save(dm, c, page)).statusCode, 200);
    await unusedFor(image.id, 47 * HOUR);
    assert.equal((await save(dm, c, page, image.id)).statusCode, 200, "the undo's save uses it again");
    assert.deepEqual(await rowOf(image.id), { uses: 1, unused: false });
    await cleanup().hourly();
    assert.equal(whereIs(image), "place");
    assert.equal((await save(dm, c, page)).statusCode, 200);
    await unusedFor(image.id, 48 * HOUR + MINUTE);
    await cleanup().hourly();
    assert.equal(await rowOf(image.id), null);
    const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [page])).rows[0]!.body_rev;
    const late = await save(dm, c, page, image.id);
    assert.equal(late.statusCode, 400);
    assert.deepEqual(late.json(), { error: "image_refused", ids: [image.id] });
    assert.equal((await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [page])).rows[0]!.body_rev, rev, "nothing was written");
  });

  test("a removed cover's image is swept 48 hours later and not a minute before, and an image stays while it is a cover or in a body anywhere", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const [p, q, r, s1, t] = [await made(dm, c, "P"), await made(dm, c, "Q"), await made(dm, c, "R"), await made(dm, c, "S"), await made(dm, c, "T")];
    const [alone, twoCovers, coverAndBody] = [await seeded(c, { createdBy: dm.id }), await seeded(c, { createdBy: dm.id }), await seeded(c, { createdBy: dm.id })];
    // `alone` is P's cover only, `twoCovers` the cover of Q and of R, and `coverAndBody` S's cover and in T's body.
    for (const [page, image] of [
      [p, alone],
      [q, twoCovers],
      [r, twoCovers],
      [s1, coverAndBody],
    ] as const)
      assert.equal((await cover(dm, c, page, image.id)).statusCode, 200);
    assert.equal((await save(dm, c, t, coverAndBody.id)).statusCode, 200);
    for (const page of [p, q, s1]) assert.equal((await cover(dm, c, page, null)).statusCode, 200, "a cover removed");
    assert.deepEqual(await rowOf(alone.id), { uses: 0, unused: true }, "a removed cover's image no other use holds is unused");
    assert.deepEqual(await rowOf(twoCovers.id), { uses: 1, unused: false }, "kept by the other page's cover");
    assert.deepEqual(await rowOf(coverAndBody.id), { uses: 1, unused: false }, "kept by the body that holds it");
    await unusedFor(alone.id, 48 * HOUR - MINUTE);
    await cleanup().hourly();
    assert.ok(await rowOf(alone.id), "a minute before its 48 hours it stays");
    assert.equal(whereIs(alone), "place");
    assert.equal((await cover(dm, c, p, alone.id)).statusCode, 200, "so it can be the cover again");
    await cleanup().hourly();
    assert.deepEqual(await rowOf(alone.id), { uses: 1, unused: false });
    assert.equal((await cover(dm, c, p, null)).statusCode, 200);
    await unusedFor(alone.id, 48 * HOUR + MINUTE);
    await cleanup().hourly();
    assert.equal(await rowOf(alone.id), null, "48 hours after its last use it is gone");
    assert.deepEqual(whereIs(alone), inTrash(alone));
    for (const kept of [twoCovers, coverAndBody]) {
      assert.deepEqual(await rowOf(kept.id), { uses: 1, unused: false });
      assert.equal(whereIs(kept), "place");
    }
  });
});

/** A pool whose transactions, and its own queries, wait at `hold` before a statement `at` matches, from the first that runs one. */
function holdingPool(base: pg.Pool, at: (text: string, values: unknown[] | undefined) => boolean, hold: Promise<void>): { pool: pg.Pool; reached: Promise<void> } {
  const reached = latch();
  let armed = true;
  const hooked = Object.create(base) as pg.Pool;
  hooked.connect = (async (cb?: unknown) => {
    if (cb !== undefined) return (base.connect as (cb: unknown) => void)(cb);
    const client = await base.connect();
    const original = client.query;
    client.query = (async (...args: unknown[]) => {
      const text = typeof args[0] === "string" ? args[0] : "";
      if (armed && at(text, args[1] as unknown[] | undefined)) {
        armed = false;
        reached.open();
        await hold;
      }
      return (original as (...a: unknown[]) => Promise<unknown>).apply(client, args);
    }) as typeof client.query;
    const release = client.release;
    client.release = ((err?: Error | boolean) => {
      delete (client as { query?: unknown }).query;
      delete (client as { release?: unknown }).release;
      return release.call(client, err);
    }) as typeof client.release;
    return client;
  }) as pg.Pool["connect"];
  hooked.query = (async (...args: unknown[]) => {
    const text = typeof args[0] === "string" ? args[0] : "";
    if (armed && at(text, args[1] as unknown[] | undefined)) {
      armed = false;
      reached.open();
      await hold;
    }
    return (base.query as (...a: unknown[]) => Promise<unknown>).apply(base, args);
  }) as pg.Pool["query"];
  return { pool: hooked, reached: reached.wait };
}

/**
 * A pool whose first transaction to run a statement `marks` matches loses
 * its COMMIT's answer: Postgres applies it, or rolls it back, and the
 * caller meets a dropped connection either way, so withTx throws
 * CommitOutcomeUnknown.
 */
function losingCommit(base: pg.Pool, marks: (text: string, values: unknown[] | undefined) => boolean, outcome: "committed" | "rolled back"): { pool: pg.Pool; lost: () => boolean } {
  let armed = true;
  let lost = false;
  const hooked = Object.create(base) as pg.Pool;
  hooked.connect = (async (cb?: unknown) => {
    if (cb !== undefined) return (base.connect as (cb: unknown) => void)(cb);
    const client = await base.connect();
    const original = client.query;
    let marked = false;
    client.query = (async (...args: unknown[]) => {
      const text = typeof args[0] === "string" ? args[0] : "";
      const run = (...a: unknown[]) => (original as (...a: unknown[]) => Promise<unknown>).apply(client, a);
      if (armed && marked && text === "commit") {
        armed = false;
        lost = true;
        await run(outcome === "committed" ? "commit" : "rollback");
        throw new Error("the connection dropped before the COMMIT's answer");
      }
      if (armed && marks(text, args[1] as unknown[] | undefined)) marked = true;
      return run(...args);
    }) as typeof client.query;
    const release = client.release;
    client.release = ((err?: Error | boolean) => {
      delete (client as { query?: unknown }).query;
      delete (client as { release?: unknown }).release;
      return release.call(client, err);
    }) as typeof client.release;
    return client;
  }) as pg.Pool["connect"];
  return { pool: hooked, lost: () => lost };
}

/** Resolves once the backend running `like` waits on a lock, or fails after 10 seconds. */
async function waitsOnLock(like: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await owner.query("select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like $1 and datname = current_database()", [like]);
    if (rows.length > 0) return;
    if (Date.now() > deadline) throw new Error(`no backend running ${like} waited on a lock`);
    await delay(20);
  }
}

describe("the sweep and a save on two connections", () => {
  test("a save that checked an unused image holds the campaign's lock shared, the sweep waits for it, and the use it commits keeps the image", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const page = await made(dm, c);
    const image = await seeded(c, { createdBy: dm.id });
    await unusedFor(image.id, 49 * HOUR);
    const gate = latch();
    const held = holdingPool(pool, (text, values) => text.includes("hoard_lock_images") && Array.isArray(values?.[0]) && (values[0] as string[]).includes(image.id), gate.wait);
    const saving = await buildApp({ config: config(), pool: held.pool, log: new LogCapture(), dist: null });
    try {
      const saved = saveOn(saving, dm, c, page, image.id);
      await held.reached;
      const sweeping = cleanup().sweep(c);
      await waitsOnLock("%hoard_sweep_images%");
      gate.open();
      assert.equal((await saved).statusCode, 200);
      assert.equal(await sweeping, true);
      assert.deepEqual(await rowOf(image.id), { uses: 1, unused: false }, "the save's use keeps the image the sweep waited for");
    } finally {
      gate.open();
      await saving.close();
    }
  });

  test("a save that meets the sweep's lock waits for it, then finds the image gone and answers image_refused", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const page = await made(dm, c);
    const image = await seeded(c, { createdBy: dm.id });
    await unusedFor(image.id, 49 * HOUR);
    const gate = latch();
    // The sweep's transaction holds the campaign's lock exclusively, its delete done, until the gate opens.
    const held = holdingPool(pool, (text) => text === "commit", gate.wait);
    let sweeping: Promise<boolean> | undefined;
    try {
      const sweeper = cleanup({ pool: held.pool });
      sweeping = sweeper.sweep(c);
      await held.reached;
      const saved = save(dm, c, page, image.id);
      await waitsOnLock("%pg_advisory_xact_lock_shared%");
      gate.open();
      assert.equal(await sweeping, true);
      const answer = await saved;
      assert.equal(answer.statusCode, 400);
      assert.deepEqual(answer.json(), { error: "image_refused", ids: [image.id] });
    } finally {
      gate.open();
      await sweeping;
    }
  });
});

/** A Player's own page with one image of her budget on it, its files in place, as the owner seeds them. */
async function ownImage(campaign: string, player: Who, bytes?: number): Promise<StoredImage> {
  const page = await insertPage(owner, { campaign, owner: player.id, title: "Corin's notes" });
  const image = await seeded(campaign, { owner: player.id, ...(bytes === undefined ? {} : { bytes }) });
  await insertUse(owner, campaign, page, image.id);
  return image;
}

const leaves = (campaign: string, who: Who) => owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, who.id]);
const departedFor = (campaign: string, who: Who, days: number) =>
  owner.query("update page_owner_departures set departed_at = now() - make_interval(days => $3) where campaign_id = $1 and account_id = $2", [campaign, who.id, days]);
const frees = (campaign: string, who: Who) => owner.query("update page_owner_departures set freed_at = now() where campaign_id = $1 and account_id = $2", [campaign, who.id]);

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();

/** An invite link's token, for Players, which `joins()` redeems. */
async function inviteOf(campaign: string, by: Who): Promise<Buffer> {
  const token = randomBytes(32);
  await owner.query("insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at) values ($1, $2, $3, 'player', $4, 50, now() + interval '7 days')", [
    randomUUID(),
    campaign,
    by.id,
    sha256(token),
  ]);
  return token;
}

/** A join by an invite link through `hoard_redeem_invite()`, as the app's role in the joiner's scope, as the join route makes it: joined, or refused as full. */
async function joins(campaign: string, token: Buffer, who: Who, cap: number): Promise<"joined" | "full"> {
  try {
    const { rows } = await withScope(pool, { account: who.id }, (tx) => tx.query<{ joined: boolean }>("select joined from hoard_redeem_invite($1, false, $2, $3)", [sha256(token), campaign, cap]));
    assert.equal(rows[0]?.joined, true);
    return "joined";
  } catch (err) {
    if ((err as { constraint?: string }).constraint === "campaign_full") return "full";
    throw err;
  }
}

describe("departures, freed seats and rejoins", () => {
  test("a departed member's images stay for a rejoin within 30 days, and go at once with the departure's row, their files in the trash", async () => {
    const [dm, bree] = [await member(), await member()];
    const c = await campaignOf([
      [dm, "dm"],
      [bree, "player"],
    ]);
    const image = await ownImage(c, bree);
    await leaves(c, bree);
    await departedFor(c, bree, 29);
    await cleanup().hourly();
    assert.ok(await rowOf(image.id), "29 days on, her image waits for her");
    assert.equal(whereIs(image), "place");
    await joins(c, await inviteOf(c, dm), bree, 50);
    await cleanup().hourly();
    assert.ok(await rowOf(image.id), "and is hers again once she rejoins");
    assert.equal((await call("GET", `/api/campaigns/${c}/images/${image.id}/full`, bree)).statusCode, 200);
    await leaves(c, bree);
    await departedFor(c, bree, 31);
    const from = mark();
    await cleanup().hourly();
    assert.equal(await rowOf(image.id), null, "past 30 days it goes with her page and her departure, with no 48 hours");
    assert.deepEqual(whereIs(image), inTrash(image), "in the same run, its files move to the trash");
    assert.deepEqual((await owner.query("select 1 from page_owner_departures where campaign_id = $1", [c])).rows, []);
    assert.deepEqual(lines("image files moved", from, c).map(({ count }) => count), [3]);
  });

  test("a freed seat's images go at its purge, and at a rejoin before it, whose files the next cleanup moves", async () => {
    const [dm, bree, corin] = [await member(), await member(), await member()];
    const c = await campaignOf([
      [dm, "dm"],
      [bree, "player"],
      [corin, "player"],
    ]);
    const [hers, his] = [await ownImage(c, bree), await ownImage(c, corin)];
    for (const who of [bree, corin]) {
      await leaves(c, who);
      await frees(c, who);
    }
    assert.equal(await joins(c, await inviteOf(c, dm), corin, 50), "joined");
    assert.equal(await rowOf(his.id), null, "the rejoin of a freed seat deletes his images with his pages");
    assert.deepEqual(await queued(c), [his.id], "and queues his files");
    assert.equal(whereIs(his), "place", "which no deletion's word moves");
    await cleanup().hourly();
    assert.equal(await rowOf(hers.id), null, "her freed seat's images go at the purge");
    assert.deepEqual(whereIs(hers), inTrash(hers));
    assert.deepEqual(whereIs(his), inTrash(his), "and the cleanup moves his files from the queue");
    assert.deepEqual(await queued(c), []);
  });

  test("repeated joins, leaves, frees, purges and rejoins never hold more than the campaign's sum of image budgets", async () => {
    const cap = 3;
    const perPlayer = 2 * 1_048_576;
    const dmsBudget = 336 * 1_048_576;
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    await seeded(c, { createdBy: dm.id, bytes: dmsBudget });
    const people = await Promise.all(Array.from({ length: 6 }, () => member()));
    const files = new Map<string, StoredImage[]>();
    // A fixed sequence from a small generator, so a failure repeats.
    let seed = 0x5eed;
    const next = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const step = async (label: string) => {
      const { rows } = await owner.query<{ total: string; budgets: string; worst: string | null }>(
        `select coalesce(sum(b.bytes), 0) as total, count(*) filter (where b.owner_id is not null) as budgets,
                max(b.bytes - (select coalesce(sum(a.bytes), 0) from assets a where a.campaign_id = b.campaign_id and a.owner_id is not distinct from b.owner_id)) as worst
           from image_bytes b where b.campaign_id = $1`,
        [c],
      );
      const row = rows[0]!;
      assert.ok(Number(row.total) <= dmsBudget + 2 * cap * perPlayer, `${label}: ${row.total} bytes`);
      assert.ok(Number(row.budgets) <= 2 * cap, `${label}: ${row.budgets} members' budgets`);
      assert.equal(Number(row.worst ?? 0), 0, `${label}: each budget holds its images' bytes`);
    };
    let joined = 0;
    let refused = 0;
    for (let i = 0; i < 80; i++) {
      const who = people[next(people.length)]!;
      const { rows } = await owner.query<{ member: boolean; departed: boolean }>(
        `select exists (select 1 from campaign_members where campaign_id = $1 and account_id = $2) as member,
                exists (select 1 from page_owner_departures where campaign_id = $1 and account_id = $2) as departed`,
        [c, who.id],
      );
      const state = rows[0]!;
      const pick = next(4);
      if (!state.member && pick < 2) {
        if ((await joins(c, await inviteOf(c, dm), who, cap)) === "full") refused++;
        else {
          joined++;
          // A full budget, as uploads up to the limit leave it.
          const { rows: held } = await owner.query<{ bytes: string }>("select coalesce(sum(bytes), 0) as bytes from assets where campaign_id = $1 and owner_id = $2", [c, who.id]);
          const room = perPlayer - Number(held[0]!.bytes);
          if (room > 0) files.set(who.id, [...(files.get(who.id) ?? []), await ownImage(c, who, room)]);
        }
      } else if (state.member && pick < 3) await leaves(c, who);
      else if (state.departed && pick === 3) await (next(2) === 0 ? frees(c, who) : departedFor(c, who, 31));
      else await cleanup().hourly();
      await step(`step ${i}`);
    }
    assert.ok(joined >= 5 && refused >= 1, `the run joined ${joined} times and was refused ${refused} times`);
    for (const who of people) {
      await leaves(c, who);
      await frees(c, who);
    }
    await cleanup().hourly();
    await step("at the end");
    assert.deepEqual((await owner.query("select owner_id from image_bytes where campaign_id = $1", [c])).rows, [{ owner_id: null }], "every departed budget is gone");
    for (const image of [...files.values()].flat()) assert.deepEqual(whereIs(image), inTrash(image));
  });
});

describe("deletions through the routes", () => {
  test("Delete account moves the files of its own images to the trash once it commits, and leaves those it made for the DMs", async () => {
    const [dm, bree] = [await member(), await member()];
    const c = await campaignOf([
      [dm, "dm"],
      [bree, "player"],
    ]);
    const hers = await ownImage(c, bree);
    const made = await seeded(c, { createdBy: bree.id });
    const from = mark();
    const res = await call("DELETE", "/api/account", bree, { password: PASSWORD });
    assert.equal(res.statusCode, 204, res.body);
    await imageCleanupOf(app).settled();
    assert.equal(await rowOf(hers.id), null);
    assert.deepEqual(whereIs(hers), inTrash(hers));
    assert.equal(whereIs(made), "place", "an image she added to the DMs' budget stays, with no maker");
    assert.deepEqual(await queued(c), []);
    assert.deepEqual(lines("image files moved", from, c).map(({ count }) => count), [3]);
  });

  test("Delete campaign moves its folder to the trash, merging into a day that holds the campaign's folder already", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const page = await made(dm, c);
    const [swept, kept, other] = [await seeded(c, { createdBy: dm.id }), await seeded(c, { createdBy: dm.id }), await seeded(c, { createdBy: dm.id })];
    assert.equal((await save(dm, c, page, kept.id)).statusCode, 200);
    await unusedFor(swept.id, 49 * HOUR);
    await unusedFor(other.id, 49 * HOUR);
    await cleanup().hourly();
    assert.deepEqual(whereIs(swept), inTrash(swept), "the day holds the campaign's folder already");
    const res = await call("DELETE", `/api/campaigns/${c}`, dm, { name: `Campaign ${c.slice(0, 8)}` });
    assert.equal(res.statusCode, 204, res.body);
    await imageCleanupOf(app).settled();
    assert.ok(!existsSync(campaignFolder(imageDir, c)), "the folder left its place");
    for (const image of [swept, kept, other]) assert.deepEqual(whereIs(image), inTrash(image), "every file is in the day, the earlier ones kept");
    assert.deepEqual(await queued(c), []);
  });

  test("Delete campaign by its ID in capitals, which the route takes, moves its folder all the same", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const image = await seeded(c, { createdBy: dm.id });
    const from = mark();
    const res = await call("DELETE", `/api/campaigns/${c.toUpperCase()}`, dm, { name: `Campaign ${c.slice(0, 8)}` });
    assert.equal(res.statusCode, 204, res.body);
    await imageCleanupOf(app).settled();
    assert.deepEqual(lines("image move failed", from), []);
    assert.ok(!existsSync(campaignFolder(imageDir, c)), "the folder left its place");
    assert.deepEqual(whereIs(image), inTrash(image));
    assert.deepEqual(await queued(c), []);
  });
});

/** A logger that keeps nothing, for the uploads here, whose own lines are server/http/images.itest.ts's. */
const quiet = (): void => undefined;
const quietLog = { level: "info", info: quiet, warn: quiet, error: quiet, debug: quiet, trace: quiet, fatal: quiet, silent: quiet, child: () => quietLog } as unknown as FastifyBaseLogger;
const noWay = { hop: () => Promise.reject(new Error("no fetch goes out here")) };

async function imagesOn(opts: { pool?: pg.Pool; measureDisk?: MeasureDisk } = {}): Promise<Images> {
  const images = await Images.open({ config: config(), pool: opts.pool ?? pool, log: quietLog, way: noWay, ...(opts.measureDisk ? { measureDisk: opts.measureDisk } : {}) });
  opened.push(images);
  return images;
}

async function picture(seed: number): Promise<Buffer> {
  return flat(1_200, 800, { color: { r: seed % 256, g: (seed >> 8) % 256, b: 200 } }).png().toBuffer();
}

function upload(images: Images, who: Who, campaign: string, page: string, bytes: Buffer) {
  return images.upload({ actor: { account: who.id, campaign }, pageId: page, body: Readable.from([bytes]), log: quietLog });
}

/** Every file under a folder, by its path, sorted. */
function filesUnder(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

describe("a commit whose answer is lost moves and deletes no file, whichever way it went", () => {
  for (const outcome of ["committed", "rolled back"] as const) {
    test(`an upload ${outcome}: its files stay, the mover finds nothing, and the orphan sweep takes them after 24 hours only if no row committed`, async () => {
      const dm = await member();
      const c = await campaignOf([[dm, "dm"]]);
      const page = await insertPage(owner, { campaign: c, createdBy: dm.id });
      const losing = losingCommit(pool, (text, values) => text.includes("insert into assets") && values?.[0] === c, outcome);
      const images = await imagesOn({ pool: losing.pool });
      await assert.rejects(upload(images, dm, c, page, await picture(outcome.length)), (err: unknown) => err instanceof CommitOutcomeUnknown);
      assert.equal(losing.lost(), true);
      const placed = filesUnder(campaignFolder(imageDir, c));
      assert.equal(placed.length, 3, "its full, phone and small files were placed");
      const { rows } = await owner.query<{ id: string }>("select id from assets where campaign_id = $1", [c]);
      assert.equal(rows.length, outcome === "committed" ? 1 : 0);
      await cleanup().hourly();
      await cleanup().orphans();
      assert.deepEqual(await queued(c), []);
      assert.deepEqual(filesUnder(campaignFolder(imageDir, c)), placed, "no file moved or went, under 24 hours");
      const later = Date.now() + ORPHAN_AGE_MS + HOUR;
      await cleanup({ now: () => later }).orphans();
      if (outcome === "committed") {
        assert.deepEqual(filesUnder(campaignFolder(imageDir, c)), placed, "a row that committed keeps its files however old");
      } else {
        assert.deepEqual(filesUnder(campaignFolder(imageDir, c)), [], "with no row, the orphan sweep takes them after 24 hours");
        const day = trashDay(new Date(later));
        assert.deepEqual(
          placed.map((path) => existsSync(join(imageDir, "trash", day, path.slice(imageDir.length + 1)))),
          [true, true, true],
          "to the trash, at their own paths",
        );
      }
    });

    test(`a sweep ${outcome}: no file moves on its word, and the same run's mover moves what the queue says committed`, async () => {
      const dm = await member();
      const c = await campaignOf([[dm, "dm"]]);
      const image = await seeded(c, { createdBy: dm.id });
      await unusedFor(image.id, 49 * HOUR);
      const losing = losingCommit(pool, (text, values) => text.includes("hoard_sweep_images") && values?.[0] === c, outcome);
      const from = mark();
      await cleanup({ pool: losing.pool }).hourly();
      assert.equal(losing.lost(), true);
      assert.equal(lines("image sweep failed", from, c).length, 1);
      assert.deepEqual(await rowOf(image.id), outcome === "committed" ? null : { uses: 0, unused: true });
      // The queue holds the deletion only if it committed, so the mover runs after a failed sweep all the same (D-261212-10).
      assert.deepEqual(whereIs(image), outcome === "committed" ? inTrash(image) : "place");
      assert.deepEqual(await queued(c), []);
      await cleanup().hourly();
      assert.equal(await rowOf(image.id), null);
      assert.deepEqual(whereIs(image), inTrash(image), "the next cleanup moves it, from the queue or after sweeping it again");
      assert.deepEqual(await queued(c), []);
    });

    test(`an account's deletion ${outcome}: no file moves on its word, and the next cleanup moves what the queue says committed`, async () => {
      const [dm, bree] = [await member(), await member()];
      const c = await campaignOf([
        [dm, "dm"],
        [bree, "player"],
      ]);
      const hers = await ownImage(c, bree);
      const losing = losingCommit(pool, (text, values) => text.startsWith("delete from users where id") && values?.[0] === bree.id, outcome);
      const deleting = await buildApp({ config: config(), pool: losing.pool, log: new LogCapture(), dist: null, hasher });
      try {
        const res = await call("DELETE", "/api/account", bree, { password: PASSWORD }, deleting);
        assert.equal(losing.lost(), true);
        assert.equal(res.statusCode, 500);
        await imageCleanupOf(deleting).settled();
      } finally {
        await deleting.close();
      }
      assert.equal(whereIs(hers), "place", "no file moved or went");
      const gone = (await owner.query("select 1 from users where id = $1", [bree.id])).rowCount === 0;
      assert.equal(gone, outcome === "committed");
      assert.deepEqual(await queued(c), outcome === "committed" ? [hers.id] : []);
      await cleanup().hourly();
      assert.deepEqual(whereIs(hers), outcome === "committed" ? inTrash(hers) : "place");
      assert.deepEqual(await queued(c), []);
    });
  }
});

describe("the mover", () => {
  test("cut off midway, it keeps the queue's rows, logs the failure's code alone, and finishes on its next run", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const images = [await seeded(c, { createdBy: dm.id }), await seeded(c, { createdBy: dm.id }), await seeded(c, { createdBy: dm.id })].sort((a, b) => a.id.localeCompare(b.id));
    for (const image of images) await unusedFor(image.id, 49 * HOUR);
    // Something in the way of the second image's first file stops the mover there.
    const obstacle = trashedImagePaths(imageDir, trashDay(new Date()), images[1]!).full;
    mkdirSync(join(obstacle, "in-the-way"), { recursive: true });
    const from = mark();
    await cleanup().hourly();
    const failed = lines("image move failed", from, c);
    assert.equal(failed.length, 1);
    assert.match(String(failed[0]!.code), /^E[A-Z]+$/);
    assert.ok(!log.text.includes(imageDir), "no line names a file");
    assert.deepEqual(whereIs(images[0]!), inTrash(images[0]!), "the first image's files moved before the stop");
    assert.equal(whereIs(images[2]!), "place");
    assert.deepEqual(await queued(c), images.map((image) => image.id), "and every row of the batch stays");
    rmSync(obstacle, { recursive: true });
    const again = mark();
    await cleanup().hourly();
    for (const image of images) assert.deepEqual(whereIs(image), inTrash(image));
    assert.deepEqual(await queued(c), []);
    assert.deepEqual(lines("image files moved", again, c).map(({ count }) => count), [6], "the files already moved count for nothing more");
  });
});

describe("the trash", () => {
  test("a day of files goes once its last moment is 48 hours past, and not before", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const image = await seeded(c, { createdBy: dm.id });
    await unusedFor(image.id, 49 * HOUR);
    const now = Date.now();
    // A disk with room, so only the 48 hours decide.
    const measureDisk: MeasureDisk = async () => ({ bavail: FREE_DISK_FLOOR, bsize: 2 });
    await cleanup({ now: () => now, measureDisk }).hourly();
    const day = trashDay(new Date(now));
    assert.deepEqual(whereIs(image), { trash: day });
    const dayEnds = Date.parse(`${day}T00:00:00Z`) + 24 * HOUR;
    await cleanup({ now: () => dayEnds + 48 * HOUR - 1, measureDisk }).hourly();
    assert.deepEqual(whereIs(image), { trash: day }, "48 hours after its day ends, less a millisecond, it waits, though it moved far more than 2 hours before");
    const from = mark();
    await cleanup({ now: () => dayEnds + 48 * HOUR, measureDisk }).hourly();
    assert.equal(whereIs(image), "gone");
    assert.ok(Number(lines("image trash emptied", from)[0]?.days) >= 1);
  });

  test("under the disk floor, trash older than 2 hours goes first with its warn line, so departures and a campaign's deletion stop uploads for 2 hours and one cleanup at most", async () => {
    rmSync(join(imageDir, "trash"), { recursive: true, force: true });
    mkdirSync(join(imageDir, "trash"), { mode: 0o700 });
    // The disk is short while the trash holds anything, as if the trash had filled it.
    const measureDisk: MeasureDisk = async () => ({ bavail: filesUnder(join(imageDir, "trash")).length > 0 ? 0 : FREE_DISK_FLOOR / 4096 + 1, bsize: 4096 });
    const [dm, bree] = [await member(), await member()];
    const [doomed, kept] = [
      await campaignOf([
        [dm, "dm"],
        [bree, "player"],
      ]),
      await campaignOf([[dm, "dm"]]),
    ];
    const page = await insertPage(owner, { campaign: kept, createdBy: dm.id });
    const hers = await ownImage(doomed, bree);
    const theirs = await seeded(doomed, { createdBy: dm.id });
    await leaves(doomed, bree);
    await frees(doomed, bree);
    const moved = Date.now();
    await cleanup({ now: () => moved, measureDisk }).hourly();
    assert.deepEqual(whereIs(hers), inTrash(hers, moved), "a freed seat's images go to the trash");
    assert.equal((await call("DELETE", `/api/campaigns/${doomed}`, dm, { name: `Campaign ${doomed.slice(0, 8)}` })).statusCode, 204);
    await imageCleanupOf(app).settled();
    assert.deepEqual(whereIs(theirs), inTrash(theirs, moved), "and the deleted campaign's folder");
    const refused = await upload(await imagesOn({ measureDisk }), dm, kept, page, await picture(7)).then(
      () => "added",
      (err: unknown) => (err instanceof ImageError ? `${err.status} ${err.code}` : String(err)),
    );
    assert.equal(refused, "507 storage_full", "uploads stop under the floor");
    const from = mark();
    await cleanup({ now: () => moved + HOUR, measureDisk }).hourly();
    assert.deepEqual(lines("image trash emptied early", from), [], "a file that moved an hour ago still waits");
    assert.deepEqual(whereIs(theirs), inTrash(theirs, moved));
    await cleanup({ now: () => moved + 2 * HOUR + MINUTE, measureDisk }).hourly();
    const early = lines("image trash emptied early", from);
    assert.equal(early.length, 1);
    assert.equal(early[0]!.level, 40, "at warn");
    assert.equal(early[0]!.days, 1);
    for (const image of [hers, theirs]) assert.equal(whereIs(image), "gone");
    const added = await upload(await imagesOn({ measureDisk }), dm, kept, page, await picture(8));
    assert.equal(added.reused, false, "and uploads go on after the one cleanup");
  });
});

describe("the disk reading", () => {
  test("one that fails empties nothing early and writes its warn line with the code alone", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const image = await seeded(c, { createdBy: dm.id });
    await unusedFor(image.id, 49 * HOUR);
    const moved = Date.now();
    await cleanup({ now: () => moved, measureDisk: async () => ({ bavail: FREE_DISK_FLOOR, bsize: 2 }) }).hourly();
    assert.deepEqual(whereIs(image), inTrash(image, moved));
    const failing: MeasureDisk = async () => {
      throw Object.assign(new Error(`statfs failed for ${imageDir}`), { code: "EIO" });
    };
    const from = mark();
    await cleanup({ now: () => moved + 3 * HOUR, measureDisk: failing }).hourly();
    assert.deepEqual(whereIs(image), inTrash(image, moved), "a file that waited 3 hours stays, as with room on the disk");
    assert.deepEqual(
      lines("image trash failed", from).map(({ code, level }) => ({ code, level })),
      [{ code: "EIO", level: 40 }],
    );
    assert.ok(!log.text.includes(imageDir), "no line names the folder");
  });
});

describe("the orphan sweep", () => {
  test("moves files no row names that are more than 24 hours old, and a deleted campaign's folder, leaving a younger file, a row's files and names the server never writes", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const named = await seeded(c, { createdBy: dm.id });
    const longAgo = new Date(Date.now() - 30 * 24 * HOUR);
    for (const path of live(named)) utimesSync(path, longAgo, longAgo);
    const old = orphanAt(c, ORPHAN_AGE_MS + MINUTE);
    const young = orphanAt(c, ORPHAN_AGE_MS - MINUTE);
    const stray = join(campaignFolder(imageDir, c), "ab", "notes.txt");
    const misplaced = join(campaignFolder(imageDir, c), "ab", `${randomUUID().replace(/^../, "cd")}-full-v2.webp`);
    for (const path of [stray, misplaced]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "x");
      utimesSync(path, longAgo, longAgo);
    }
    // Two campaigns deleted while the server was stopped, whose folders' rows never queued: one all old, one with a young file too.
    const [gone, going] = [randomUUID(), randomUUID()];
    const goneFiles = [orphanAt(gone, 3 * ORPHAN_AGE_MS), orphanAt(gone, 2 * ORPHAN_AGE_MS)];
    const [goingOld, goingYoung] = [orphanAt(going, 2 * ORPHAN_AGE_MS), orphanAt(going, HOUR)];
    const from = mark();
    const cleaned = await cleanup().orphans();
    assert.equal(whereIs(named), "place", "a row's files stay however old");
    assert.deepEqual(whereIs(old), inTrash(old));
    assert.equal(whereIs(young), "place", "a file under 24 hours old stays, as an upload still to commit");
    assert.ok(existsSync(stray) && existsSync(misplaced), "names the server never writes there stay");
    for (const image of goneFiles) assert.deepEqual(whereIs(image), inTrash(image));
    assert.ok(!existsSync(campaignFolder(imageDir, gone)), "and the deleted campaign's folder goes once empty");
    assert.deepEqual(whereIs(goingOld), inTrash(goingOld));
    assert.equal(whereIs(goingYoung), "place");
    assert.ok(cleaned >= 12, `${cleaned} files cleaned`);
    assert.deepEqual(lines("image files cleaned", from).map(({ count }) => count), [cleaned]);
    assert.equal(await cleanup().orphans(), 0, "a second run finds nothing more");
  });

  test("a campaign's folder it cannot read is logged with its campaign and code, and the campaigns after it are still swept", { skip: process.getuid?.() === 0 }, async () => {
    const dm = await member();
    const [first, second] = [await campaignOf([[dm, "dm"]]), await campaignOf([[dm, "dm"]])].sort();
    const blocked = orphanAt(first!, ORPHAN_AGE_MS + HOUR);
    const old = orphanAt(second!, ORPHAN_AGE_MS + HOUR);
    chmodSync(campaignFolder(imageDir, first!), 0o000);
    const from = mark();
    try {
      await cleanup().orphans();
    } finally {
      chmodSync(campaignFolder(imageDir, first!), 0o700);
    }
    assert.deepEqual(
      lines("image orphan sweep failed", from).map(({ campaignId, code }) => ({ campaignId, code })),
      [{ campaignId: first, code: "EACCES" }],
    );
    assert.equal(whereIs(blocked), "place");
    assert.deepEqual(whereIs(old), inTrash(old), "the campaign after it is swept all the same");
    await cleanup().orphans();
    assert.deepEqual(whereIs(blocked), inTrash(blocked), "and the next run tries the first again");
  });

  test("a folder whose campaigns the database names none of is left whole with a warn line, as on the wrong database, and a deleted campaign's folder beside a live one goes", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "hoard-cleanup-elsewhere-"));
    const beside = mkdtempSync(join(tmpdir(), "hoard-cleanup-beside-"));
    try {
      // Another database's campaigns, their files a month old.
      const theirs = [orphanAt(randomUUID(), 30 * 24 * HOUR, true, elsewhere), orphanAt(randomUUID(), 30 * 24 * HOUR, false, elsewhere)];
      const from = mark();
      assert.equal(await cleanup({ dir: elsewhere }).orphans(), 0);
      assert.deepEqual(
        lines("image orphan sweep skipped", from).map(({ folders, level }) => ({ folders, level })),
        [{ folders: 2, level: 40 }],
      );
      for (const image of theirs) {
        const p = storedImagePaths(elsewhere, image);
        assert.ok([p.full, p.phone, p.small].every((path) => path === null || existsSync(path)), "every file stays in its place");
      }
      assert.ok(!existsSync(join(elsewhere, "trash")), "and nothing went to the trash");

      const dm = await member();
      const c = await campaignOf([[dm, "dm"]]);
      const kept = orphanAt(c, 30 * 24 * HOUR, true, beside);
      await insertImage(owner, { campaign: c, createdBy: dm.id, id: kept.id });
      const deleted = orphanAt(randomUUID(), 30 * 24 * HOUR, true, beside);
      const again = mark();
      assert.equal(await cleanup({ dir: beside }).orphans(), 3, "a deleted campaign's three files");
      assert.deepEqual(lines("image orphan sweep skipped", again), []);
      assert.ok(!existsSync(campaignFolder(beside, deleted.campaignId)), "its folder goes");
      const p = storedImagePaths(beside, kept);
      assert.ok([p.full, p.phone!, p.small].every((path) => existsSync(path)), "and the live campaign's row keeps its files");
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
      rmSync(beside, { recursive: true, force: true });
    }
  });
});

describe("a stop", () => {
  test("a close during the hourly run waits for the call in flight alone, and the rest of the run waits for the next", async () => {
    const dm = await member();
    const [first, second] = [await campaignOf([[dm, "dm"]]), await campaignOf([[dm, "dm"]])].sort();
    // More than one call's worth of images due in the first campaign, and in the second an image due and a page due for the purge.
    await owner.query(
      `insert into assets (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by, unused_since)
       select $1::uuid, gen_random_uuid(), null, sha256(convert_to($4::text || n::text, 'UTF8')), $2, 10, 10, false, false, 5120, $3, now() - interval '49 hours'
         from generate_series(1, 1001) n`,
      [first, PIPELINE, dm.id, first],
    );
    const image = await seeded(second!, { createdBy: dm.id });
    await unusedFor(image.id, 49 * HOUR);
    const page = await insertPage(owner, { campaign: second!, createdBy: dm.id, trashedAt: new Date(Date.now() - 31 * 24 * HOUR) });
    // A trash day long past its 48 hours, which the run's last step would delete.
    const oldDay = join(imageDir, "trash", "2000-01-01");
    mkdirSync(join(oldDay, "campaigns"), { recursive: true });
    const gate = latch();
    const held = holdingPool(pool, (text, values) => text.includes("hoard_sweep_images") && values?.[0] === first, gate.wait);
    const stopping = cleanup({ pool: held.pool });
    const run = stopping.hourly();
    await Promise.race([held.reached, run.then(() => assert.fail("the run ended without reaching the held call"))]);
    const closed = stopping.close();
    gate.open();
    await closed;
    await run;
    const count = async (sql: string, campaign: string) => Number((await owner.query<{ n: string }>(sql, [campaign])).rows[0]!.n);
    assert.equal(await count("select count(*) as n from assets where campaign_id = $1", first!), 1, "the sweep's call in flight commits, and its next call never starts");
    assert.equal(await count("select count(*) as n from image_files_gone where campaign_id = $1", first!), 1_000, "nor the mover after it");
    assert.deepEqual(await rowOf(image.id), { uses: 0, unused: true }, "the next campaign's sweep never starts");
    assert.equal(await count("select count(*) as n from pages where id = $1", page), 1, "nor its purge");
    assert.ok(existsSync(oldDay), "nor the trash's step");
    await cleanup().hourly();
    assert.equal(await count("select count(*) as n from assets where campaign_id = $1", first!), 0, "the next run does it all");
    assert.deepEqual(await queued(first!), []);
    assert.deepEqual(whereIs(image), inTrash(image));
    assert.equal(await count("select count(*) as n from pages where id = $1", page), 0);
    assert.ok(!existsSync(oldDay));
  });

  test("a close during the orphan sweep lets the campaign's batch in flight finish and starts no question, move or batch after it, and the campaigns after it wait (M4B5-ASTRA-02)", async () => {
    const dm = await member();
    const [first, second] = [await campaignOf([[dm, "dm"]]), await campaignOf([[dm, "dm"]])].sort();
    // Two files each, more than two batches of a thousand.
    const many = Array.from({ length: CLEANUP_BATCH + 1 }, () => orphanAt(first!, ORPHAN_AGE_MS + HOUR, false));
    const b = orphanAt(second!, ORPHAN_AGE_MS + HOUR);
    const gate = latch();
    const asks = (text: string, values: unknown[] | undefined) => text.includes("hoard_image_rows") && values?.[0] === first;
    const held = holdingPool(pool, asks, gate.wait);
    let asked = 0;
    const counting = Object.create(held.pool) as pg.Pool;
    counting.query = ((...args: unknown[]) => {
      if (asks(typeof args[0] === "string" ? args[0] : "", args[1] as unknown[] | undefined)) asked++;
      return (held.pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as pg.Pool["query"];
    const stopping = cleanup({ pool: counting });
    const run = stopping.orphans();
    await Promise.race([held.reached, run.then(() => assert.fail("the run ended without reaching the held call"))]);
    const closed = stopping.close();
    gate.open();
    await closed;
    assert.equal(await run, CLEANUP_BATCH, "the batch in flight moves its files");
    assert.equal(asked, 1, "and no question starts after the stop");
    const left = () => many.flatMap((image) => live(image)).filter((path) => existsSync(path)).length;
    assert.equal(left(), 2 * many.length - CLEANUP_BATCH, "nor any move");
    assert.equal(whereIs(b), "place", "and the next campaign waits");
    assert.ok((await cleanup().orphans()) >= 2 * many.length - CLEANUP_BATCH, "the next run moves the rest");
    assert.equal(left(), 0);
    assert.deepEqual(whereIs(b), inTrash(b));
  });

  test("a close amid a campaign of young files alone, more than a batch of them, stops its walk before its next folder or file, and the campaigns after it wait (M4B5-ASTRA-02)", async () => {
    // The stop lands on a two-character folder's first file, where the walk's next step is that folder's next file, and
    // on the last file of the first folder it reads, where its next step is the next folder.
    for (const at of ["first file", "last file"] as const) {
      const dm = await member();
      const [first, second] = [await campaignOf([[dm, "dm"]]), await campaignOf([[dm, "dm"]])].sort();
      // Files under 24 hours old fill no batch, so the check before each batch never reads the stop among them.
      const young = Array.from({ length: CLEANUP_BATCH + 1 }, () => orphanAt(first!, HOUR, false));
      const b = orphanAt(second!, ORPHAN_AGE_MS + HOUR);
      const folder = campaignFolder(imageDir, first!);
      const stopping = cleanup();
      let closed: Promise<void> | null = null;
      let target: string | null = null;
      const afterStop: string[] = [];
      const unwatch = watchFiles((fn, path, answer) => {
        if (!path.startsWith(`${folder}/`)) return;
        if (closed !== null) {
          afterStop.push(`${fn} ${path}`);
        } else if (fn === "readdir" && target === null) {
          void answer.then(
            (entries) => {
              const names = (entries as Array<{ name: string }>).map((entry) => entry.name);
              if (at === "last file") target = join(path, names.at(-1)!);
              else if (names.length > 1) target = join(path, names[0]!);
            },
            () => undefined,
          );
        } else if (fn === "stat" && path === target) {
          closed = stopping.close();
        }
      });
      try {
        await stopping.orphans();
        assert.ok(closed, `${at}: the stop came amid the campaign's walk`);
        await closed;
      } finally {
        unwatch();
      }
      assert.deepEqual(afterStop, [], `${at}: no folder or file of the campaign is read after the stop`);
      assert.equal(whereIs(b), "place", `${at}: and the next campaign waits`);
      assert.ok((await cleanup().orphans()) >= 3, `${at}: the next run goes on`);
      assert.deepEqual(whereIs(b), inTrash(b));
      assert.ok(young.every((image) => whereIs(image) === "place"), `${at}: and young files stay`);
    }
  });

  test("a close during the hourly run's early emptying stops its walk of the trash, and the next run goes on (M4B5-ASTRA-02)", async () => {
    // A file that has waited 3 hours in today's trash, which only the early emptying deletes.
    const file = join(imageDir, "trash", trashDay(new Date()), "campaigns", randomUUID(), "ab", "waited.webp");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "waited");
    const waited = new Date(Date.now() - 3 * HOUR);
    utimesSync(file, waited, waited);
    const gate = latch();
    const reading = latch();
    // The disk reads under the floor, once the stop has come.
    const short: MeasureDisk = async () => {
      reading.open();
      await gate.wait;
      return { bavail: 0, bsize: 4096 };
    };
    const stopping = cleanup({ measureDisk: short });
    const run = stopping.hourly();
    await reading.wait;
    const closed = stopping.close();
    gate.open();
    await closed;
    await run;
    assert.ok(existsSync(file), "the walk read the stop before its first file");
    await cleanup({ measureDisk: async () => ({ bavail: 0, bsize: 4096 }) }).hourly();
    assert.ok(!existsSync(file), "the next run empties it");
  });
});

describe("the server's own times", () => {
  test("an app given its times runs the image cleanup a moment after its start, and the orphan sweep at its own, and one given none runs neither", async () => {
    const dm = await member();
    const c = await campaignOf([[dm, "dm"]]);
    const image = await seeded(c, { createdBy: dm.id });
    await unusedFor(image.id, 49 * HOUR);
    const orphan = orphanAt(c, ORPHAN_AGE_MS + HOUR, false);
    const untimed = await buildApp({ config: config(), pool, log: new LogCapture(), dist: null });
    await delay(300);
    await untimed.close();
    assert.ok(await rowOf(image.id), "an app with no times sweeps nothing");
    assert.equal(whereIs(orphan), "place");
    const timed = await buildApp({ config: config(), pool, log: new LogCapture(), dist: null, cleanupTimes: { afterBootMs: 50, everyMs: HOUR }, orphanTimes: { afterBootMs: 50, everyMs: 24 * HOUR } });
    try {
      // Each wait reads what no move leaves half done: the row and its queue row gone, which the mover deletes after the
      // files, and every file of the orphan gone from its place. Where the files are is read once the runs have ended.
      for (let i = 0; i < 100 && ((await rowOf(image.id)) !== null || (await queued(c)).length > 0); i++) await delay(50);
      for (let i = 0; i < 100 && live(orphan).some((path) => existsSync(path)); i++) await delay(50);
      await imageCleanupOf(timed).settled();
    } finally {
      await timed.close();
    }
    assert.equal(await rowOf(image.id), null);
    assert.deepEqual(whereIs(image), inTrash(image));
    assert.deepEqual(whereIs(orphan), inTrash(orphan));
  });
});

/**
 * Calls `seen` with each call of `readdir()` or `stat()` from node:fs/promises in this process, its path and its
 * answer, until the returned function puts them back. syncBuiltinESMExports() carries the change into every module's
 * named imports, so the cleanup's walk is watched without a seam of its own.
 */
function watchFiles(seen: (fn: "readdir" | "stat", path: string, answer: Promise<unknown>) => void): () => void {
  type Call = (...args: unknown[]) => Promise<unknown>;
  const promises = createRequire(import.meta.url)("node:fs/promises") as Record<"readdir" | "stat", Call>;
  const originals = { readdir: promises.readdir, stat: promises.stat };
  for (const fn of ["readdir", "stat"] as const) {
    promises[fn] = (...args: unknown[]) => {
      const answer = originals[fn](...args);
      seen(fn, String(args[0]), answer);
      return answer;
    };
  }
  syncBuiltinESMExports();
  return () => {
    Object.assign(promises, originals);
    syncBuiltinESMExports();
  };
}

/** An image's files with no row, written with a modified time `age` ago, a phone file among them unless `phone` is false, under `dir`. */
function orphanAt(campaign: string, age: number, phone = true, dir = imageDir): StoredImage {
  const image: StoredImage = { campaignId: campaign, id: randomUUID(), pipeline: PIPELINE, phone };
  const at = new Date(Date.now() - age);
  const p = storedImagePaths(dir, image);
  for (const path of [p.full, p.phone, p.small].filter((path): path is string => path !== null)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, randomBytes(16));
    utimesSync(path, at, at);
  }
  return image;
}
