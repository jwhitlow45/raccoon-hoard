import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import sharp from "sharp";
import { IMAGE_UPLOAD_MAX_BYTES } from "#shared/images.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { countedBytes } from "../images/budget.ts";
import { WindowLimiter } from "../images/limits.ts";
import { storedImagePaths } from "../images/paths.ts";
import { animatedWebp, flat, ftypFile, NOT_IMAGES, pngWith, withSegments } from "../images/testing.ts";
import { freshIp, insertAccount, insertPage, insertUse, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/*
 * Images through their routes (docs/design/m4b-images.md, sections 4,
 * 5.1 to 5.3, 5.11 and 7, and section 12's Intake, Serving, Same answers,
 * Every route every role, Logs and CSRF rows for uploads). Every request
 * runs as the app's own role. The campaigns, members, pages, images and
 * uses a test starts from are made as the owner. Budgets and reuse are
 * server/images/budgets.itest.ts's, and the twins server/http/twins.prop.itest.ts's.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let imageDir: string;
const log = new LogCapture();
/** Text no log line may hold: display names, addresses, cookies, digests, file names and IMAGE_DIR itself. */
const canaries: string[] = [];

function config(env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: imageDir, ...env });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  imageDir = mkdtempSync(join(tmpdir(), "hoard-images-route-"));
  canaries.push(imageDir);
  app = await buildApp({ config: config(), pool, log, dist: null });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
  rmSync(imageDir, { recursive: true, force: true });
});

type Who = { id: string; cookie: string; session: string };
type Role = "dm" | "player" | "viewer";

async function member(): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(pool, { email, displayName });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(email, displayName, row.token);
  return { id, cookie: row.token, session: row.id };
}

async function campaignOf(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, `Canary campaign ${id.slice(0, 8)}`, members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

type Call = { who?: Who | null; type?: string; payload?: InjectOptions["payload"]; headers?: Record<string, string>; on?: FastifyInstance };

async function call(method: InjectOptions["method"], url: string, opts: Call = {}): Promise<LightMyRequestResponse> {
  const who = opts.who ?? null;
  const headers: Record<string, string> = {
    "sec-fetch-site": "same-origin",
    ...(opts.type === undefined ? {} : { "content-type": opts.type }),
    ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}),
    ...opts.headers,
  };
  return (opts.on ?? app).inject({ method, url, remoteAddress: freshIp(), headers, ...(opts.payload === undefined ? {} : { payload: opts.payload }) });
}

const upload = (who: Who | null, campaign: string, page: string, bytes: Buffer | PassThrough, opts: Omit<Call, "who" | "payload"> = {}) =>
  call("POST", `/api/campaigns/${campaign}/pages/${page}/images`, { who, type: "image/png", payload: bytes, ...opts });
const image = (who: Who | null, campaign: string, id: string, size = "full", opts: Omit<Call, "who"> & { query?: string } = {}) =>
  call("GET", `/api/campaigns/${campaign}/images/${id}/${size}${opts.query ?? ""}`, { who, ...opts });

/** A picture no other test sends, so its bytes make a new image wherever they go. */
let shade = 0;
async function picture(width = 64, height = 48, format: "png" | "jpeg" | "webp" | "gif" = "png"): Promise<Buffer> {
  shade++;
  return flat(width, height, { color: { r: shade % 256, g: (shade >> 8) % 256, b: 77 } })[format]().toBuffer();
}

/** A campaign with a DM, a Player and a Viewer, a DM page, a party page, the Player's own page, and another campaign's member. */
async function world(opts: { archived?: boolean } = {}) {
  const [dm, player, viewer, stranger] = [await member(), await member(), await member(), await member()];
  const campaign = await campaignOf(
    [
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ],
    opts,
  );
  await campaignOf([[stranger, "dm"]]);
  const dmPage = await insertPage(owner, { campaign, createdBy: dm.id });
  const partyPage = await insertPage(owner, { campaign, audience: "party", createdBy: dm.id });
  const ownPage = await insertPage(owner, { campaign, owner: player.id });
  return { dm, player, viewer, stranger, campaign, dmPage, partyPage, ownPage };
}

const ok = (res: LightMyRequestResponse, why: string) => assert.equal(res.statusCode, 200, `${why}: ${res.body}`);
const refused = (res: LightMyRequestResponse, status: number, code: string, why: string) => {
  assert.equal(res.statusCode, status, `${why}: ${res.body}`);
  assert.equal(res.json<{ error: string }>().error, code, why);
  assert.equal(res.headers["cache-control"], "no-store", `${why}: a refusal is never kept`);
};

describe("uploads", () => {
  test("a DM adds an image to a DM page: its row in the DMs' budget, its files, its counted bytes and one log line of IDs", async () => {
    const w = await world();
    const bytes = await picture(3_000, 1_000, "jpeg");
    const res = await upload(w.dm, w.campaign, w.dmPage, bytes, { type: "image/jpeg" });
    ok(res, "the upload");
    const { image: facts } = res.json<{ image: { id: string; width: number; height: number; phone: boolean; still: boolean } }>();
    assert.deepEqual({ ...facts, id: "" }, { id: "", width: 2_048, height: 683, phone: true, still: false });
    const { rows } = await owner.query("select owner_id, created_by, pipeline, width, height, phone, still, bytes, uses, sha256 from assets where id = $1", [facts.id]);
    const row = rows[0];
    assert.equal(row.owner_id, null, "the DMs' budget");
    assert.equal(row.created_by, w.dm.id);
    assert.deepEqual(row.sha256, createHash("sha256").update(bytes).digest(), "the digest of the bytes received");
    const paths = storedImagePaths(imageDir, { campaignId: w.campaign, id: facts.id, pipeline: row.pipeline, phone: true });
    assert.ok(existsSync(paths.full) && existsSync(paths.phone!));
    assert.equal(row.bytes, countedBytes(statSync(paths.full).size, statSync(paths.phone!).size));
    const budget = await owner.query("select bytes from image_bytes where campaign_id = $1 and owner_id is null", [w.campaign]);
    assert.equal(Number(budget.rows[0].bytes), row.bytes);
    canaries.push(createHash("sha256").update(bytes).digest("hex"), paths.full);
    const line = log.entries().find((e) => e.msg === "image added" && e.imageId === facts.id);
    assert.deepEqual(
      { ...line, time: undefined, reqId: undefined, level: undefined, pid: undefined, hostname: undefined },
      { msg: "image added", campaignId: w.campaign, pageId: w.dmPage, accountId: w.dm.id, imageId: facts.id, bytes: row.bytes, fetched: false, reused: false, time: undefined, reqId: undefined, level: undefined, pid: undefined, hostname: undefined },
    );
    assert.deepEqual(readdirSync(join(imageDir, "tmp")).flatMap((d) => readdirSync(join(imageDir, "tmp", d))), [], "no temporary file is left");
  });

  test("a Player adds one to their own only-me page, counted in their own budget, and an animated one says still", async () => {
    const w = await world();
    const res = await upload(w.player, w.campaign, w.ownPage, await animatedWebp(3, 40, 30), { type: "image/webp" });
    ok(res, "the Player's upload");
    const facts = res.json<{ image: { id: string; still: boolean; phone: boolean } }>().image;
    assert.equal(facts.still, true);
    assert.equal(facts.phone, false);
    const { rows } = await owner.query("select owner_id from assets where id = $1", [facts.id]);
    assert.equal(rows[0].owner_id, w.player.id);
  });

  test("every role: a Viewer, a reader, a stranger, no session, made-up IDs, the trash, an archive and a preview are each refused before the body is read", async () => {
    const w = await world();
    const trashed = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm.id, trashedAt: new Date() });
    const hidden = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm.id });
    const bytes = await picture();
    const cases: Array<[LightMyRequestResponse, number, string, string]> = [
      [await upload(w.viewer, w.campaign, w.partyPage, bytes), 403, "read_only", "a Viewer"],
      [await upload(w.player, w.campaign, w.partyPage, bytes), 403, "read_only", "a Player on a party page"],
      [await upload(w.player, w.campaign, hidden, bytes), 404, "not_found", "a Player on a page they cannot read"],
      [await upload(w.dm, w.campaign, w.ownPage, bytes), 404, "not_found", "a DM on a Player's own page"],
      [await upload(w.stranger, w.campaign, w.dmPage, bytes), 404, "not_found", "another campaign's member"],
      [await upload(null, w.campaign, w.dmPage, bytes), 401, "no_session", "signed out"],
      [await upload(w.dm, w.campaign, randomUUID(), bytes), 404, "not_found", "a made-up page"],
      [await upload(w.dm, randomUUID(), w.dmPage, bytes), 404, "not_found", "a made-up campaign"],
      [await upload(w.dm, w.campaign, "not-a-page", bytes), 404, "not_found", "a page that is no ID"],
      [await upload(w.dm, w.campaign, trashed, bytes), 409, "page_in_trash", "a page in the trash"],
      [await upload(w.dm, w.campaign, w.dmPage, bytes, { headers: { [PREVIEW_HEADER]: "party" } }), 400, "previewing", "a preview"],
      [await upload(w.dm, w.campaign, w.dmPage, bytes, { headers: { [PAGE_SESSION_HEADER]: randomUUID() } }), 409, "session_changed", "another session's screen"],
    ];
    const archived = await world({ archived: true });
    cases.push([await upload(archived.dm, archived.campaign, archived.dmPage, bytes), 409, "campaign_archived", "an archived campaign"]);
    for (const [res, status, code, why] of cases) {
      refused(res, status, code, why);
      assert.equal(res.headers.connection, "close", `${why}: the unread body is never drained`);
    }
    const { rows } = await owner.query("select count(*)::int as n from assets where campaign_id = any($1)", [[w.campaign, archived.campaign]]);
    assert.equal(rows[0].n, 0);
  });

  test("the type and the declared length are refused before a byte is read, a cross-site request before anything, and SVG by its type or its bytes", async () => {
    const w = await world();
    const bytes = await picture();
    for (const type of ["image/svg+xml", "IMAGE/SVG+XML; charset=utf-8", "text/plain", "application/json", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "video/mp4"]) {
      const res = await upload(w.dm, w.campaign, w.dmPage, bytes, { type });
      refused(res, 415, "unsupported_type", type);
      assert.equal(res.headers.connection, "close", type);
    }
    const noType = await call("POST", `/api/campaigns/${w.campaign}/pages/${w.dmPage}/images`, { who: w.dm });
    refused(noType, 415, "unsupported_type", "no type");
    const long = await upload(w.dm, w.campaign, w.dmPage, bytes, { headers: { "content-length": String(IMAGE_UPLOAD_MAX_BYTES + 1) } });
    refused(long, 413, "too_large", "a Content-Length past 10 MiB");
    const signedOutLong = await upload(null, w.campaign, w.dmPage, bytes, { headers: { "content-length": String(IMAGE_UPLOAD_MAX_BYTES + 1) } });
    refused(signedOutLong, 413, "too_large", "before the session");
    const crossSite = await upload(w.dm, w.campaign, w.dmPage, bytes, { headers: { "sec-fetch-site": "cross-site" } });
    refused(crossSite, 403, "cross_origin", "a cross-site request");
    const noFetchSite = await upload(w.dm, w.campaign, w.dmPage, bytes, { headers: { "sec-fetch-site": "", origin: "https://evil.example" } });
    assert.equal(noFetchSite.statusCode, 403, "a foreign origin");
    // SVG sent as a PNG reaches the decoder, which refuses it by its bytes.
    refused(await upload(w.dm, w.campaign, w.dmPage, NOT_IMAGES.svg!), 415, "unsupported_type", "SVG by its bytes");
  });

  test("the pipeline's refusals answer their codes and log one line of IDs, and a body of 10 MiB passes, which no parser buffered", async () => {
    const w = await world();
    const before = log.entries().length;
    refused(await upload(w.dm, w.campaign, w.dmPage, NOT_IMAGES.pdf!), 415, "unsupported_type", "a PDF");
    refused(await upload(w.dm, w.campaign, w.dmPage, await flat(32, 32).avif().toBuffer(), { type: "image/avif" }), 422, "unsupported_avif", "an AVIF");
    refused(await upload(w.dm, w.campaign, w.dmPage, ftypFile("heic", ["mif1"])), 422, "unsupported_avif", "a HEIC");
    refused(await upload(w.dm, w.campaign, w.dmPage, await flat(16_385, 1).png().toBuffer()), 422, "image_too_big", "past the longest side");
    refused(await upload(w.dm, w.campaign, w.dmPage, withSegments(await picture(16, 16, "jpeg"), 0xe1, 5_000)), 422, "bad_image", "past a count");
    const lines = log.entries().slice(before).filter((e) => e.msg === "image refused");
    assert.deepEqual(
      lines.map((e) => e.code),
      ["unsupported_type", "unsupported_avif", "unsupported_avif", "image_too_big", "bad_image"],
    );
    for (const l of lines) assert.deepEqual(Object.keys(l).filter((k) => !["level", "time", "pid", "hostname", "reqId", "msg"].includes(k)).sort(), ["accountId", "campaignId", "code", "pageId"]);
    // A PNG of 10 MiB less its text: well past the 64 KiB any parser of the app's would take.
    const big = pngWith(await picture(20, 20), [{ type: "tEXt", data: Buffer.alloc(IMAGE_UPLOAD_MAX_BYTES - 400, 0x41) }]);
    assert.ok(big.length <= IMAGE_UPLOAD_MAX_BYTES && big.length > IMAGE_UPLOAD_MAX_BYTES - 1_000);
    ok(await upload(w.dm, w.campaign, w.dmPage, big), "a body of 10 MiB");
  });

  test("the free-disk stop answers 507 storage_full before the body is read", async () => {
    const w = await world();
    const short = await buildApp({ config: config(), pool, log, dist: null, measureDisk: async () => ({ bavail: 1_024, bsize: 1_024 }) });
    try {
      const res = await upload(w.dm, w.campaign, w.dmPage, await picture(), { on: short });
      refused(res, 507, "storage_full", "a disk under 2 GiB free");
      assert.equal(res.headers.connection, "close");
    } finally {
      await short.close();
    }
  });

  test("slots: one an account, two a campaign and four on the server, refused busy with Retry-After 2, and the hour spent only once a slot is held", async () => {
    const hourly = new WindowLimiter(3_600_000);
    const held = await buildApp({ config: config(), pool, log, dist: null, images: { hourly } });
    try {
      const a = await world();
      const b = await world();
      const dm2 = await member();
      const dm3 = await member();
      for (const who of [dm2, dm3]) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [a.campaign, who.id]);
      const streams: Array<[PassThrough, Buffer]> = [];
      const open = async (who: Who, w: { campaign: string; dmPage: string }) => {
        const bytes = await picture();
        const body = new PassThrough();
        streams.push([body, bytes]);
        body.write(bytes.subarray(0, 10));
        return upload(who, w.campaign, w.dmPage, body, { on: held });
      };
      const busy = async (res: Promise<LightMyRequestResponse>, why: string) => {
        const r = await res;
        refused(r, 503, "busy", why);
        assert.equal(r.headers["retry-after"], "2", why);
        assert.equal(r.headers.connection, "close", why);
      };
      // A campaign of a.dm's own where nothing is held, so only the account's own slot can refuse there.
      const solo = await campaignOf([[a.dm, "dm"]]);
      const soloPage = await insertPage(owner, { campaign: solo, createdBy: a.dm.id });
      const waiting = [open(a.dm, a), open(dm2, a)];
      await new Promise((r) => setTimeout(r, 200));
      const spent = hourly.count(`images:new:${a.dm.id}`);
      await busy(upload(a.dm, solo, soloPage, await picture(), { on: held }), "a second upload of one account, in another campaign");
      assert.equal(hourly.count(`images:new:${a.dm.id}`), spent, "a refusal for a slot spends no hour");
      await busy(upload(dm3, a.campaign, a.dmPage, await picture(), { on: held }), "a third in one campaign");
      waiting.push(open(b.dm, b), open(b.player, { campaign: b.campaign, dmPage: b.ownPage }));
      await new Promise((r) => setTimeout(r, 200));
      const c = await world();
      await busy(upload(c.dm, c.campaign, c.dmPage, await picture(), { on: held }), "a fifth on the server");
      for (const [body, bytes] of streams) body.end(bytes.subarray(10));
      for (const res of await Promise.all(waiting)) ok(res, "a held upload finishes");
      ok(await upload(c.dm, c.campaign, c.dmPage, await picture(), { on: held }), "a slot comes back");
    } finally {
      await held.close();
    }
  });

  test("the hourly limit refuses with its name and Retry-After, per account and for DM pages per campaign, and a slow upload spends 10", async () => {
    let now = Date.now();
    const hourly = new WindowLimiter(3_600_000, () => now);
    // Each read of the clock moves it 4 seconds, so a body or a decode read across 4 readings counts as slow.
    const limited = await buildApp({ config: config(), pool, log, dist: null, images: { hourly, now: () => now } });
    try {
      const w = await world();
      for (let i = 0; i < 120; i++) hourly.record([{ key: `images:new:${w.dm.id}`, limit: 120 }]);
      const res = await upload(w.dm, w.campaign, w.dmPage, await picture(), { on: limited });
      refused(res, 429, "rate_limited", "past 120 an hour");
      assert.equal(res.json<{ limit: string }>().limit, "images:new");
      assert.ok(log.entries().some((e) => e.msg === "rate limited" && e.limit === "images:new"), "the refusal writes its family");
      assert.ok(Number(res.headers["retry-after"]) > 3_500);
      ok(await upload(w.player, w.campaign, w.ownPage, await picture(), { on: limited }), "another account of the campaign");
      const v = await world();
      for (let i = 0; i < 240; i++) hourly.record([{ key: `images:new:dms:${v.campaign}`, limit: 240 }]);
      refused(await upload(v.dm, v.campaign, v.dmPage, await picture(), { on: limited }), 429, "rate_limited", "past 240 for DM pages");
      ok(await upload(v.player, v.campaign, v.ownPage, await picture(), { on: limited }), "a Player's own page never meets the DMs' count");
      // A slow one: the clock jumps 16 seconds while the body arrives.
      const s = await world();
      const body = new PassThrough();
      const slow = upload(s.dm, s.campaign, s.dmPage, body, { on: limited });
      await new Promise((r) => setTimeout(r, 100));
      now += 16_000;
      body.end(await picture());
      ok(await slow, "a slow body still lands");
      assert.equal(hourly.count(`images:new:${s.dm.id}`), 10, "and spends 10 of the hour");
      assert.equal(hourly.count(`images:new:dms:${s.campaign}`), 10);
      const quick = await world();
      ok(await upload(quick.dm, quick.campaign, quick.dmPage, await picture(), { on: limited }), "a quick one");
      assert.equal(hourly.count(`images:new:${quick.dm.id}`), 1, "spends 1");
    } finally {
      await limited.close();
    }
  });

  test("a body past 10 MiB as it streams is too large, one under its rate is too slow, and one cut off leaves no slot or file behind", async () => {
    const quickLimits = await buildApp({ config: config(), pool, log, dist: null, images: { body: { deadlineMs: 2_000, minBytesPerSec: 32 * 1_024, graceMs: 300, checkEveryMs: 50 } } });
    await quickLimits.listen({ port: 0, host: "127.0.0.1" });
    const port = (quickLimits.server.address() as AddressInfo).port;
    const w = await world();
    const send = (feed: (req: ReturnType<typeof httpRequest>) => void) =>
      new Promise<{ status: number; body: string; closed: boolean }>((resolve) => {
        const req = httpRequest({
          host: "127.0.0.1",
          port,
          method: "POST",
          path: `/api/campaigns/${w.campaign}/pages/${w.dmPage}/images`,
          headers: { "content-type": "image/png", "sec-fetch-site": "same-origin", cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: w.dm.session },
        });
        let answered: { status: number; body: string } | null = null;
        req.on("response", (res) => {
          let body = "";
          res.on("data", (c: Buffer) => (body += c.toString()));
          res.on("end", () => {
            answered = { status: res.statusCode ?? 0, body };
          });
        });
        req.on("close", () => resolve({ ...(answered ?? { status: 0, body: "" }), closed: true }));
        req.on("error", () => undefined);
        feed(req);
      });
    try {
      const tooLarge = await send((req) => {
        const chunk = Buffer.alloc(1_048_576, 7);
        let sent = 0;
        const more = () => {
          while (sent < 12 && req.write(chunk)) sent++;
          if (sent < 12) req.once("drain", more);
          else req.end();
        };
        more();
      });
      assert.equal(tooLarge.status, 413, tooLarge.body);
      assert.match(tooLarge.body, /too_large/);
      assert.ok(tooLarge.closed, "the connection is closed, never drained");
      const tooSlow = await send((req) => {
        req.write(Buffer.alloc(100));
        const timer = setInterval(() => req.write(Buffer.alloc(100)), 100);
        req.on("close", () => clearInterval(timer));
      });
      assert.equal(tooSlow.status, 408, tooSlow.body);
      assert.match(tooSlow.body, /too_slow/);
      // Cut off by the client: no answer to read, and nothing of it left on the server.
      await new Promise<void>((resolve) => {
        const req = httpRequest({
          host: "127.0.0.1",
          port,
          method: "POST",
          path: `/api/campaigns/${w.campaign}/pages/${w.dmPage}/images`,
          headers: { "content-type": "image/png", "content-length": "100000", "sec-fetch-site": "same-origin", cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: w.dm.session },
        });
        req.on("error", () => resolve());
        req.write(Buffer.alloc(1_000));
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 200);
      });
      await new Promise((r) => setTimeout(r, 300));
      const after = await upload(w.dm, w.campaign, w.dmPage, await picture(), { on: quickLimits });
      ok(after, "the account's slot came back");
      assert.deepEqual(readdirSync(join(imageDir, "tmp")).flatMap((d) => readdirSync(join(imageDir, "tmp", d))), [], "no temporary file is left");
    } finally {
      await quickLimits.close();
    }
  });
});

describe("serving", () => {
  /** A world with an image of each budget, a DM page and the Player's own page using them, and a party page using the DMs'. */
  async function served() {
    const w = await world();
    const dmImage = (await upload(w.dm, w.campaign, w.dmPage, await picture(1_500, 800))).json<{ image: { id: string } }>().image.id;
    const smallImage = (await upload(w.dm, w.campaign, w.dmPage, await picture(40, 30))).json<{ image: { id: string } }>().image.id;
    const ownImage = (await upload(w.player, w.campaign, w.ownPage, await picture(50, 50))).json<{ image: { id: string } }>().image.id;
    return { ...w, dmImage, smallImage, ownImage };
  }

  test("an image's answer carries its fixed type, nosniff, a sandbox, same-origin, Vary: Cookie and a year of private cache, and HEAD the same headers", async () => {
    const w = await served();
    const res = await image(w.dm, w.campaign, w.dmImage);
    ok(res, "the full file");
    const file = readFileSync(storedImagePaths(imageDir, { campaignId: w.campaign, id: w.dmImage, pipeline: 1, phone: true }).full);
    assert.deepEqual(res.rawPayload, file);
    assert.equal(res.headers["content-type"], "image/webp");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["cross-origin-resource-policy"], "same-origin");
    assert.equal(res.headers["content-security-policy"], "default-src 'none'; sandbox");
    assert.equal(res.headers["content-length"], String(file.length));
    assert.equal(res.headers["cache-control"], "private, max-age=31536000, immutable");
    assert.equal(res.headers.vary, "Cookie");
    const head = await call("HEAD", `/api/campaigns/${w.campaign}/images/${w.dmImage}/full`, { who: w.dm });
    assert.equal(head.statusCode, 200);
    assert.equal(head.rawPayload.length, 0);
    for (const h of ["content-type", "content-length", "cache-control", "vary", "content-security-policy", "cross-origin-resource-policy"]) assert.equal(head.headers[h], res.headers[h], h);
    const phone = await image(w.dm, w.campaign, w.dmImage, "phone");
    ok(phone, "the phone file");
    assert.ok(phone.rawPayload.length < res.rawPayload.length);
    const fallback = await image(w.dm, w.campaign, w.smallImage, "phone");
    assert.deepEqual(fallback.rawPayload, (await image(w.dm, w.campaign, w.smallImage)).rawPayload, "no phone file serves the full one");
  });

  test("every miss answers the same 404, status, headers and body, and a row without its file is logged", async () => {
    const w = await served();
    const other = await served();
    const reference = await image(w.player, w.campaign, randomUUID());
    const misses: Array<[string, LightMyRequestResponse]> = [
      ["the DMs' image unused, to a Player", await image(w.player, w.campaign, w.dmImage)],
      ["a bad size", await image(w.player, w.campaign, w.ownImage, "thumb")],
      ["an ID that is no UUID", await image(w.player, w.campaign, "not-an-id")],
      ["another campaign's image", await image(w.player, w.campaign, other.dmImage)],
      ["another campaign's image by its own path", await image(w.player, other.campaign, other.dmImage)],
    ];
    const missing = await upload(w.player, w.campaign, w.ownPage, await picture());
    const missingId = missing.json<{ image: { id: string } }>().image.id;
    unlinkSync(storedImagePaths(imageDir, { campaignId: w.campaign, id: missingId, pipeline: 1, phone: false }).full);
    misses.push(["a row whose file is gone", await image(w.player, w.campaign, missingId)]);
    const strip = (r: LightMyRequestResponse) => ({ status: r.statusCode, body: r.body, headers: { ...r.headers, date: undefined } });
    for (const [why, res] of misses) assert.deepEqual(strip(res), strip(reference), why);
    assert.equal(reference.statusCode, 404);
    assert.deepEqual(reference.json(), { error: "not_found" });
    assert.ok(log.entries().some((e) => e.msg === "image file missing" && e.imageId === missingId && e.campaignId === w.campaign && e.level === 40));
  });

  test("I decides: a budget's writers read its images before any use, a reader through a page that uses one, and Hide again, the trash, a departure and a role change take effect at the next request", async () => {
    const w = await served();
    ok(await image(w.dm, w.campaign, w.dmImage), "a DM reads the DMs' images unused");
    ok(await image(w.player, w.campaign, w.ownImage), "a Player reads her own unused");
    assert.equal((await image(w.dm, w.campaign, w.ownImage)).statusCode, 404, "a DM never reads a member's own image no page shows them");
    assert.equal((await image(w.viewer, w.campaign, w.dmImage)).statusCode, 404);
    await insertUse(owner, w.campaign, w.partyPage, w.dmImage);
    ok(await image(w.player, w.campaign, w.dmImage), "a Player through a party page");
    ok(await image(w.viewer, w.campaign, w.dmImage), "a Viewer through a party page");
    // Hide again: the page back to the DMs alone.
    await owner.query("update pages set audience = 'dms' where id = $1", [w.partyPage]);
    assert.equal((await image(w.player, w.campaign, w.dmImage)).statusCode, 404, "hidden again");
    await owner.query("update pages set audience = 'party' where id = $1", [w.partyPage]);
    await owner.query("update pages set trashed_at = now(), trashed_by = $2 where id = $1", [w.partyPage, w.dm.id]);
    assert.equal((await image(w.player, w.campaign, w.dmImage)).statusCode, 404, "a page in the trash hides its images from readers");
    ok(await image(w.dm, w.campaign, w.dmImage), "and not from its writers");
    await owner.query("update pages set trashed_at = null, trashed_by = null where id = $1", [w.partyPage]);
    await owner.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [w.campaign, w.player.id]);
    // A Viewer keeps reading her own only-me pages, as O does, and so her own images, though she adds none.
    ok(await image(w.player, w.campaign, w.ownImage), "a Player made a Viewer still reads her own");
    refused(await upload(w.player, w.campaign, w.ownPage, await picture()), 403, "read_only", "and adds none");
    ok(await image(w.player, w.campaign, w.dmImage), "and still reads the party's");
    await owner.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [w.campaign, w.player.id]);
    ok(await image(w.player, w.campaign, w.smallImage), "made a DM, she reads the DMs' images");
    ok(await image(w.player, w.campaign, w.ownImage), "and her own");
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, w.player.id]);
    assert.equal((await image(w.player, w.campaign, w.dmImage)).statusCode, 404, "a member who left reads nothing");
    await owner.query("update campaigns set archived_at = now() where id = $1", [w.campaign]);
    ok(await image(w.dm, w.campaign, w.dmImage), "an archived campaign serves its images");
    ok(await image(w.viewer, w.campaign, w.dmImage), "to its readers too");
  });

  test("the page answer lists the images its body uses, with their sizes and phone flags, to its readers alone", async () => {
    const w = await served();
    await insertUse(owner, w.campaign, w.partyPage, w.dmImage);
    await insertUse(owner, w.campaign, w.partyPage, w.smallImage);
    const page = await call("GET", `/api/campaigns/${w.campaign}/pages/${w.partyPage}`, { who: w.viewer });
    ok(page, "the party page");
    const listed = page.json<{ page: { images: unknown[] } }>().page.images;
    const expected = [
      { id: w.dmImage, width: 1_500, height: 800, phone: true },
      { id: w.smallImage, width: 40, height: 30, phone: false },
    ].sort((a, b) => (a.id < b.id ? -1 : 1));
    assert.deepEqual(listed, expected);
    const own = await call("GET", `/api/campaigns/${w.campaign}/pages/${w.ownPage}`, { who: w.player });
    assert.deepEqual(own.json<{ page: { images: unknown[] } }>().page.images, [], "an unused image is in no page's answer");
  });

  test("Preview as reads by its preview query: equal to the Player's own answers, never kept, a DM's alone, and the query nowhere else", async () => {
    const w = await served();
    await insertUse(owner, w.campaign, w.partyPage, w.dmImage);
    const asPlayer = `?preview=${w.player.id}`;
    for (const [id, size] of [
      [w.dmImage, "full"],
      [w.ownImage, "full"],
      [w.smallImage, "phone"],
      [randomUUID(), "full"],
    ] as const) {
      const own = await image(w.player, w.campaign, id, size);
      const previewed = await image(w.dm, w.campaign, id, size, { query: asPlayer });
      // A preview reads no only-me page, so the Player's own image, which her own budget lets her read, reads as hers would not.
      if (id === w.ownImage) {
        assert.equal(previewed.statusCode, 404, "a preview reads no Player's own budget");
        continue;
      }
      assert.equal(previewed.statusCode, own.statusCode, `${id}: the preview's status is the Player's`);
      assert.deepEqual(previewed.rawPayload, own.rawPayload);
      if (previewed.statusCode === 200) assert.equal(previewed.headers["cache-control"], "no-store", "a previewed image is not kept");
    }
    ok(await image(w.dm, w.campaign, w.dmImage, "full", { query: "?preview=party" }), "the party reads the party page's image");
    assert.equal((await image(w.dm, w.campaign, w.smallImage, "full", { query: "?preview=party" })).statusCode, 404);
    refused(await image(w.player, w.campaign, w.dmImage, "full", { query: `?preview=${w.player.id}` }), 403, "dm_only", "a Player cannot preview");
    refused(await image(w.dm, w.campaign, w.dmImage, "full", { query: `?preview=${w.viewer.id}` }), 409, "not_a_player", "a Viewer is no Player");
    refused(await image(w.dm, w.campaign, w.dmImage, "full", { headers: { [PREVIEW_HEADER]: "party" } }), 400, "previewing", "the header on the image route");
    refused(await image(w.dm, w.campaign, w.dmImage, "full", { query: "?preview=party&preview=party" }), 400, "previewing", "a repeated query");
    refused(await image(w.dm, w.campaign, w.dmImage, "full", { query: "?preview=" }), 400, "previewing", "an empty query");
    refused(await image(w.dm, w.campaign, w.dmImage, "full", { query: "?preview" }), 400, "previewing", "a query with no value");
    refused(await call("GET", `/api/campaigns/${w.campaign}/pages/${w.partyPage}?preview=party`, { who: w.dm }), 400, "previewing", "the query on a page read");
    refused(await call("GET", `/api/campaigns/${w.campaign}?preview=party`, { who: w.dm }), 400, "previewing", "the query on the campaign");
    refused(await call("POST", `/api/campaigns/${w.campaign}/pages/${w.dmPage}/images?preview=party`, { who: w.dm, type: "image/png", payload: await picture() }), 400, "previewing", "the query on an upload");
  });

  test("no session answers 401, a cookie that names no live session also clears the cache, and none does without a cookie", async () => {
    const w = await served();
    const none = await image(null, w.campaign, w.dmImage);
    refused(none, 401, "no_session", "no cookie");
    assert.equal(none.headers["clear-site-data"], undefined);
    const dead = await call("GET", `/api/campaigns/${w.campaign}/images/${w.dmImage}/full`, { headers: { cookie: "hoard=not-a-live-session" } });
    refused(dead, 401, "no_session", "a dead cookie");
    assert.equal(dead.headers["clear-site-data"], '"cache"');
    await owner.query("delete from auth_sessions where id = $1", [w.viewer.session]);
    const ended = await image(w.viewer, w.campaign, w.dmImage);
    refused(ended, 401, "no_session", "a session ended elsewhere");
    assert.equal(ended.headers["clear-site-data"], '"cache"');
    const otherRoute = await call("GET", "/api/account", { headers: { cookie: "hoard=not-a-live-session" } });
    assert.equal(otherRoute.statusCode, 401);
    assert.equal(otherRoute.headers["clear-site-data"], '"cache"', "every route's 401 to a dead cookie");
    const wrong = await call("POST", "/api/sign-in", { type: "application/json", payload: JSON.stringify({ email: "nobody@example.com", password: "wrong password here" }), headers: { cookie: "hoard=not-a-live-session" } });
    assert.notEqual(wrong.headers["clear-site-data"], '"cache"', "a wrong sign-in is no dead session");
  });

  test("image reads count 3,000 a minute a session on their own key, apart from the everyday 600", async () => {
    const w = await served();
    const reads = await buildApp({ config: config(), pool, log, dist: null });
    try {
      const url = `/api/campaigns/${w.campaign}/images/${w.dmImage}/full`;
      const headers = { "sec-fetch-site": "same-origin", cookie: `hoard=${w.dm.cookie}` };
      for (let i = 0; i < 3_000; i++) {
        const res = await reads.inject({ method: i % 2 ? "HEAD" : "GET", url, remoteAddress: "198.51.100.9", headers });
        if (res.statusCode !== 200) assert.fail(`read ${i}: ${res.statusCode} ${res.body}`);
      }
      const past = await reads.inject({ method: "GET", url, remoteAddress: "198.51.100.9", headers });
      assert.equal(past.statusCode, 429, "the 3,001st");
      assert.ok(log.entries().some((e) => e.msg === "rate limited" && e.limit === "images:read"), "the refusal writes its family");
      const everyday = await reads.inject({ method: "GET", url: `/api/campaigns/${w.campaign}/pages/${w.dmPage}`, remoteAddress: "198.51.100.9", headers: { ...headers, [PAGE_SESSION_HEADER]: w.dm.session } });
      assert.equal(everyday.statusCode, 200, "the everyday 600 are untouched");
    } finally {
      await reads.close();
    }
  });

  test("the read's transaction ends before the first byte, so a reader that stops reading holds no pool connection", async () => {
    const w = await world();
    // Noise, so the WebP is large enough (about 1 MiB) to fill the socket's buffers while the reader waits.
    const big = await sharp({ create: { width: 1_400, height: 1_400, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 60 }, background: "#000" } })
      .png()
      .toBuffer();
    assert.ok(big.length < IMAGE_UPLOAD_MAX_BYTES);
    const id = (await upload(w.dm, w.campaign, w.dmPage, big)).json<{ image: { id: string } }>().image.id;
    const listening = await buildApp({ config: config(), pool, log, dist: null });
    await listening.listen({ port: 0, host: "127.0.0.1" });
    try {
      const port = (listening.server.address() as AddressInfo).port;
      await new Promise<void>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: `/api/campaigns/${w.campaign}/images/${id}/full`, headers: { cookie: `hoard=${w.dm.cookie}` } }, (res) => {
          assert.equal(res.statusCode, 200);
          res.pause();
          setTimeout(() => {
            try {
              assert.equal(pool.totalCount - pool.idleCount, 0, "no connection is out while the reader waits");
              req.destroy();
              resolve();
            } catch (err) {
              reject(err);
            }
          }, 200);
        });
        req.on("error", () => undefined);
        req.end();
      });
    } finally {
      await listening.close();
    }
  });
});

describe("logs", () => {
  test("no line holds an address, a display name, a cookie, a digest, a file name or the image folder", () => {
    const text = log.text;
    assert.ok(text.includes("image added"));
    for (const canary of canaries) assert.ok(!text.includes(canary), `a log line holds ${canary}`);
  });
});
