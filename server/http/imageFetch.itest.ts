import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { IMAGE_UPLOAD_MAX_BYTES } from "#shared/images.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { createEgress, type Egress } from "../egress.ts";
import { startEgressStub, type EgressStub } from "../fixtures/egressStub.ts";
import { fetchChecks, newImageChecks, WindowLimiter } from "../images/limits.ts";
import { FETCH_SLOT_LIMITS, IntakeSlots } from "../images/slots.ts";
import { flat, ftypFile, NOT_IMAGES } from "../images/testing.ts";
import { freshIp, insertAccount, insertPage, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/*
 * Adding an image from its address through its route
 * (docs/design/m4b-images.md, sections 4, 5.5, 7 and 9, and section 12's
 * Fetch by address, Every route every role, Logs and CSRF, Same answers
 * and Canaries rows for fetches). Every request runs as the app's own
 * role, out through the real public way to a stand-in for squid and the
 * internet (server/fixtures/egressStub.ts), and the pictures are decoded by
 * the real decoder. The campaigns, members and pages a test starts from are
 * made as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let stub: EgressStub;
let egress: Egress;
let app: FastifyInstance;
let off: FastifyInstance;
let imageDir: string;
let offDir: string;
const hourly = new WindowLimiter(3_600_000);
const fetchSlots = new IntakeSlots(FETCH_SLOT_LIMITS);
const log = new LogCapture();
/** Text no log line may hold: display names, addresses and their parts, cookies, digests and IMAGE_DIR itself. */
const canaries: string[] = [];

function config(dir: string, env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: dir, ...env });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  stub = await startEgressStub();
  for (const name of ["pictures.example.com", "photos.example.net", "wrong.example.org"]) stub.dns.set(name, ["93.184.215.14"]);
  canaries.push("pictures.example.com", "photos.example.net", "93.184.215.14");
  egress = createEgress({ production: false, EGRESS_STRICT_PROXY: stub.strictProxy, EGRESS_PUBLIC_PROXY: stub.publicProxy }, { tls: { ca: stub.ca } });
  imageDir = mkdtempSync(join(tmpdir(), "hoard-image-fetch-"));
  offDir = mkdtempSync(join(tmpdir(), "hoard-image-fetch-off-"));
  canaries.push(imageDir);
  app = await buildApp({ config: config(imageDir), pool, log, dist: null, strict: egress.strict, publicWay: egress.public, images: { hourly, fetchSlots, fetchTimeoutMs: 3_000 } });
  off = await buildApp({ config: config(offDir, { IMAGE_FETCH: "0" }), pool, log, dist: null, strict: egress.strict, publicWay: egress.public });
});

after(async () => {
  await app?.close();
  await off?.close();
  await egress?.close();
  await stub?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
  for (const dir of [imageDir, offDir]) if (dir) rmSync(dir, { recursive: true, force: true });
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

type Call = { type?: string; payload?: InjectOptions["payload"]; headers?: Record<string, string>; on?: FastifyInstance };

function fetchImage(who: Who | null, campaign: string, page: string, url: unknown, opts: Call = {}): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {
    "sec-fetch-site": "same-origin",
    "content-type": opts.type ?? "application/json",
    ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}),
    ...opts.headers,
  };
  return (opts.on ?? app).inject({ method: "POST", url: `/api/campaigns/${campaign}/pages/${page}/images/fetch`, remoteAddress: freshIp(), headers, payload: opts.payload ?? JSON.stringify({ url }) });
}

/** A picture no other test fetches, served at a new address on a public name, which the address's parts join the canaries. */
let shade = 0;
async function served(opts: { host?: string; bytes?: Buffer; type?: string } = {}): Promise<{ url: string; bytes: Buffer; width: number }> {
  shade++;
  const host = opts.host ?? "pictures.example.com";
  const width = 64 + (shade % 50);
  const bytes = opts.bytes ?? (await flat(width, 48, { color: { r: shade % 256, g: (shade >> 8) % 256, b: 99 } }).png().toBuffer());
  const path = `/canary-path-${shade}-${randomUUID().slice(0, 8)}.png`;
  canaries.push(path, `${host}${path}`);
  return { url: stub.picture(host, path, bytes, opts.type ?? "image/png"), bytes, width };
}

const ok = (res: LightMyRequestResponse, why: string) => assert.equal(res.statusCode, 200, `${why}: ${res.body}`);
const refused = (res: LightMyRequestResponse, status: number, code: string, why: string) => {
  assert.equal(res.statusCode, status, `${why}: ${res.body}`);
  assert.equal(res.json<{ error: string }>().error, code, why);
  assert.equal(res.headers["cache-control"], "no-store", `${why}: a refusal is never kept`);
};

/** An answer's status, body and headers but those that differ for every answer, so two refusals can be compared whole. */
function shape(res: LightMyRequestResponse): unknown {
  const { date: _date, "x-request-id": _id, ...headers } = res.headers;
  return { status: res.statusCode, body: res.body, headers };
}

describe("fetching an image by its address", () => {
  test("a DM fetches one for a DM page: its row in the DMs' budget, through the checked address, and one log line of IDs with nothing of the address", async () => {
    const w = await world();
    const { url, bytes, width } = await served();
    const before = { tunnels: stub.tunnels.length, lookups: stub.lookups.length };
    const res = await fetchImage(w.dm, w.campaign, w.dmPage, url);
    ok(res, "the fetch");
    const facts = res.json<{ image: { id: string; width: number; height: number; phone: boolean; still: boolean } }>().image;
    assert.deepEqual({ ...facts, id: "" }, { id: "", width, height: 48, phone: false, still: false });
    const { rows } = await owner.query("select owner_id, created_by, sha256 from assets where id = $1", [facts.id]);
    assert.equal(rows[0].owner_id, null, "the DMs' budget");
    assert.equal(rows[0].created_by, w.dm.id);
    assert.deepEqual(rows[0].sha256, createHash("sha256").update(bytes).digest(), "the digest of the bytes fetched");
    canaries.push(createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(
      stub.lookups.slice(before.lookups).map((l) => [l.name, l.type]),
      [["pictures.example.com", "A"]],
    );
    assert.deepEqual(
      stub.tunnels.slice(before.tunnels).map((t) => [t.port, t.target, t.status]),
      [
        ["strict", "cloudflare-dns.com:443", 200],
        ["public", "93.184.215.14:443", 200],
      ],
    );
    const line = log.entries().find((e) => e.msg === "image added" && e.imageId === facts.id);
    assert.deepEqual(
      { ...line, time: undefined, reqId: undefined, level: undefined, pid: undefined, hostname: undefined },
      { msg: "image added", campaignId: w.campaign, pageId: w.dmPage, accountId: w.dm.id, imageId: facts.id, bytes: line?.bytes, fetched: true, reused: false, time: undefined, reqId: undefined, level: undefined, pid: undefined, hostname: undefined },
    );
    assert.equal(typeof line?.bytes, "number");
    const tmp = join(imageDir, "tmp");
    assert.deepEqual(readdirSync(tmp).flatMap((d) => readdirSync(join(tmp, d))), [], "no temporary file is left");
  });

  test("the same picture fetched again, or uploaded first, is the same image of the budget and a reuse, while a Player's fetch of it makes her own (D-261208-104)", async () => {
    const w = await world();
    const { url, bytes } = await served();
    const first = await fetchImage(w.dm, w.campaign, w.dmPage, url);
    ok(first, "first");
    const again = await fetchImage(w.dm, w.campaign, w.dmPage, url);
    ok(again, "again");
    assert.equal(again.json<{ image: { id: string } }>().image.id, first.json<{ image: { id: string } }>().image.id);
    assert.equal(log.entries().findLast((e) => e.msg === "image added")?.reused, true);
    // A Player fetching the bytes only a DM page holds gets a new image of her own, answered as any new image is.
    const mine = await fetchImage(w.player, w.campaign, w.ownPage, url);
    ok(mine, "the Player's fetch");
    const id = mine.json<{ image: { id: string } }>().image.id;
    assert.notEqual(id, first.json<{ image: { id: string } }>().image.id);
    assert.deepEqual({ ...mine.json<{ image: object }>().image, id: "" }, { ...first.json<{ image: object }>().image, id: "" });
    const { rows } = await owner.query("select owner_id from assets where id = $1", [id]);
    assert.equal(rows[0].owner_id, w.player.id);
    assert.equal(log.entries().findLast((e) => e.msg === "image added")?.reused, false);
    // An upload of the same bytes after a fetch is that image too.
    const uploaded = await app.inject({
      method: "POST",
      url: `/api/campaigns/${w.campaign}/pages/${w.dmPage}/images`,
      remoteAddress: freshIp(),
      headers: { "sec-fetch-site": "same-origin", "content-type": "image/png", cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: w.dm.session },
      payload: bytes,
    });
    ok(uploaded, "the upload");
    assert.equal(uploaded.json<{ image: { id: string } }>().image.id, first.json<{ image: { id: string } }>().image.id);
  });

  test("with IMAGE_FETCH=0 the route answers 403 fetch_off before anything goes out, and the server's settings say so", async () => {
    const w = await world();
    const { url } = await served();
    const before = { tunnels: stub.tunnels.length, lookups: stub.lookups.length };
    refused(await fetchImage(w.dm, w.campaign, w.dmPage, url, { on: off }), 403, "fetch_off", "fetch off");
    refused(await fetchImage(w.dm, w.campaign, w.dmPage, "http://not.an.address", { on: off }), 403, "fetch_off", "fetch off, before the address's own check");
    assert.equal(stub.tunnels.length, before.tunnels, "no tunnel");
    assert.equal(stub.lookups.length, before.lookups, "no lookup");
    assert.equal((await off.inject({ method: "GET", url: "/api/config" })).json<{ imageFetch: unknown }>().imageFetch, false);
    assert.equal((await app.inject({ method: "GET", url: "/api/config" })).json<{ imageFetch: unknown }>().imageFetch, true);
    // Signed out, the session's 401 comes first, as on every route.
    refused(await fetchImage(null, w.campaign, w.dmPage, url, { on: off }), 401, "no_session", "signed out");
  });

  test("an address its own check refuses answers 400 bad_url with nothing sent out, and a body that is not one address 400 invalid_body", async () => {
    const w = await world();
    const before = { tunnels: stub.tunnels.length, lookups: stub.lookups.length };
    for (const url of ["http://pictures.example.com/a.png", "https://127.0.0.1/a.png", "https://pictures.example.com:8443/a.png", "https://user@pictures.example.com/a.png", "https://localhost/a.png", `https://pictures.example.com/${"a".repeat(2_100)}`, "not an address"]) {
      refused(await fetchImage(w.dm, w.campaign, w.dmPage, url), 400, "bad_url", url.slice(0, 60));
    }
    for (const payload of ["{}", JSON.stringify({ url: 1 }), JSON.stringify({ url: "https://pictures.example.com/a.png", more: 1 }), JSON.stringify(["https://pictures.example.com/a.png"]), JSON.stringify({ url: "x".repeat(10_000) })]) {
      refused(await fetchImage(w.dm, w.campaign, w.dmPage, null, { payload }), 400, "invalid_body", payload.slice(0, 60));
    }
    assert.equal(stub.tunnels.length, before.tunnels, "no tunnel");
    assert.equal(stub.lookups.length, before.lookups, "no lookup");
  });

  test("every failure past the address's check is the same 422 fetch_failed, status, headers and body, each logged by its code alone", async () => {
    const w = await world();
    const reached = await served({ host: "wrong.example.org" });
    stub.dns.set("inward.example.com", ["93.184.215.14", "10.1.2.3"]);
    stub.dns.set("nowhere.example.com", []);
    stub.dns.set("dead.example.com", (res: ServerResponse) => {
      res.writeHead(502).end();
    });
    stub.dns.set("tunnel.example.com", ["151.101.1.69"]);
    stub.refused.add("151.101.1.69");
    stub.pictures.set("pictures.example.com/missing.png", (_req, res) => {
      res.writeHead(404).end();
    });
    stub.pictures.set("pictures.example.com/compressed.png", (_req, res) => {
      res.writeHead(200, { "content-type": "image/png", "content-encoding": "br" }).end(Buffer.alloc(10));
    });
    stub.pictures.set("pictures.example.com/away", (_req, res) => {
      res.writeHead(302, { location: "https://inward.example.com/x.png" }).end();
    });
    const shapes: unknown[] = [];
    for (const url of [
      "https://inward.example.com/a.png",
      "https://nowhere.example.com/a.png",
      "https://dead.example.com/a.png",
      "https://tunnel.example.com/a.png",
      reached.url,
      "https://pictures.example.com/missing.png",
      "https://pictures.example.com/compressed.png",
      "https://pictures.example.com/away",
    ]) {
      const res = await fetchImage(w.dm, w.campaign, w.dmPage, url);
      refused(res, 422, "fetch_failed", url);
      shapes.push(shape(res));
    }
    stub.refused.delete("151.101.1.69");
    for (const s of shapes) assert.deepEqual(s, shapes[0], "each failure answers alike");
    const lines = log.entries().filter((e) => e.msg === "image refused" && e.code === "fetch_failed" && e.pageId === w.dmPage);
    assert.equal(lines.length, 8);
    for (const line of lines) assert.deepEqual(Object.keys(line).filter((k) => !["level", "time", "pid", "hostname", "reqId"].includes(k)).sort(), ["accountId", "campaignId", "code", "msg", "pageId"]);
  });

  test("a body past 10 MiB by its header is 413 too_large, bytes that are no image 415 unsupported_type, and an AVIF 422 unsupported_avif", async () => {
    const w = await world();
    stub.pictures.set("pictures.example.com/huge.png", (_req, res) => {
      res.writeHead(200, { "content-type": "image/png", "content-length": String(IMAGE_UPLOAD_MAX_BYTES + 1) });
      res.flushHeaders();
    });
    refused(await fetchImage(w.dm, w.campaign, w.dmPage, "https://pictures.example.com/huge.png"), 413, "too_large", "by its header");
    const html = await served({ bytes: NOT_IMAGES.html ?? Buffer.from("<!doctype html><p>no picture</p>"), type: "image/png" });
    refused(await fetchImage(w.dm, w.campaign, w.dmPage, html.url), 415, "unsupported_type", "an HTML page sent as a PNG");
    const avif = await served({ bytes: ftypFile("avif", ["mif1", "miaf"]), type: "image/avif" });
    refused(await fetchImage(w.dm, w.campaign, w.dmPage, avif.url), 422, "unsupported_avif", "an AVIF");
    for (const code of ["too_large", "unsupported_type", "unsupported_avif"]) assert.ok(log.entries().some((e) => e.msg === "image refused" && e.code === code && e.pageId === w.dmPage), code);
  });

  test("every role: a Viewer, a reader, a stranger, no session, made-up IDs, the trash, an archive and a preview are refused before anything goes out", async () => {
    const w = await world();
    const archived = await world({ archived: true });
    const trashed = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm.id, trashedAt: new Date() });
    const hidden = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm.id });
    const { url } = await served();
    const before = { tunnels: stub.tunnels.length, lookups: stub.lookups.length };
    const cases: Array<[LightMyRequestResponse, number, string, string]> = [
      [await fetchImage(w.viewer, w.campaign, w.partyPage, url), 403, "read_only", "a Viewer"],
      [await fetchImage(w.player, w.campaign, w.partyPage, url), 403, "read_only", "a Player on a party page"],
      [await fetchImage(w.player, w.campaign, hidden, url), 404, "not_found", "a Player on a page they cannot read"],
      [await fetchImage(w.dm, w.campaign, w.ownPage, url), 404, "not_found", "a DM on a Player's own page"],
      [await fetchImage(w.stranger, w.campaign, w.dmPage, url), 404, "not_found", "another campaign's member"],
      [await fetchImage(null, w.campaign, w.dmPage, url), 401, "no_session", "signed out"],
      [await fetchImage(w.dm, w.campaign, randomUUID(), url), 404, "not_found", "a made-up page"],
      [await fetchImage(w.dm, randomUUID(), w.dmPage, url), 404, "not_found", "a made-up campaign"],
      [await fetchImage(w.dm, w.campaign, "not-an-id", url), 404, "not_found", "a page that is no ID"],
      [await fetchImage(w.dm, w.campaign, trashed, url), 409, "page_in_trash", "a page in the trash"],
      [await fetchImage(archived.dm, archived.campaign, archived.dmPage, url), 409, "campaign_archived", "an archived campaign"],
      [await fetchImage(w.dm, w.campaign, w.dmPage, url, { headers: { [PREVIEW_HEADER]: w.player.id } }), 400, "previewing", "a DM previewing"],
    ];
    for (const [res, status, code, why] of cases) refused(res, status, code, why);
    assert.equal(stub.lookups.length, before.lookups, "no lookup");
    assert.equal(stub.tunnels.length, before.tunnels, "no tunnel");
  });

  test("a cross-site request, text/plain and a form's types are refused, and nothing goes out", async () => {
    const w = await world();
    const { url } = await served();
    const before = stub.lookups.length;
    refused(await fetchImage(w.dm, w.campaign, w.dmPage, url, { headers: { "sec-fetch-site": "cross-site" } }), 403, "cross_origin", "cross-site");
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const res = await fetchImage(w.dm, w.campaign, w.dmPage, url, { type });
      assert.equal(res.statusCode, 415, `${type}: ${res.body}`);
    }
    assert.equal(stub.lookups.length, before);
  });
});

describe("a fetch's limits", () => {
  test("30 fetches an hour an account within its 120 new images: each refused 429 naming its own limit, spending nothing, while uploads go on", async () => {
    const w = await world();
    for (let i = 0; i < 30; i++) hourly.record(fetchChecks(w.dm.id));
    const { url } = await served();
    const before = stub.lookups.length;
    const res = await fetchImage(w.dm, w.campaign, w.dmPage, url);
    refused(res, 429, "rate_limited", "the 31st fetch");
    assert.equal(res.json<{ limit: string }>().limit, "images:fetch");
    assert.ok(Number(res.headers["retry-after"]) > 0);
    assert.equal(hourly.count(`images:new:${w.dm.id}`), 0, "a refusal spends none of images:new");
    assert.equal(stub.lookups.length, before, "nothing went out");
    // Another account's fetches are its own.
    ok(await fetchImage(w.player, w.campaign, w.ownPage, url), "the Player's fetch");

    const v = await world();
    for (let i = 0; i < 120; i++) hourly.record(newImageChecks(v.dm.id, v.campaign, false));
    const full = await fetchImage(v.dm, v.campaign, v.dmPage, url);
    refused(full, 429, "rate_limited", "images:new spent");
    assert.equal(full.json<{ limit: string }>().limit, "images:new");
    assert.equal(hourly.count(`images:fetch:${v.dm.id}`), 0);

    const u = await world();
    ok(await fetchImage(u.dm, u.campaign, u.dmPage, url), "one fetch");
    assert.equal(hourly.count(`images:fetch:${u.dm.id}`), 1, "a fetch spends one of images:fetch");
    assert.equal(hourly.count(`images:new:${u.dm.id}`), 1, "and one of images:new");
    assert.equal(hourly.count(`images:new:dms:${u.campaign}`), 1, "and one of the DM pages' 240");
  });

  test("one fetch slot an account and 4 on the server, apart from the intake slots: a second fetch while one is held answers 503 busy, and the slot comes back however a fetch ends", async () => {
    const w = await world();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const bytes = await flat(90, 40, { color: { r: 1, g: 2, b: 3 } }).png().toBuffer();
    stub.pictures.set("pictures.example.com/held.png", (_req, res) => {
      void held.then(() => {
        res.writeHead(200, { "content-type": "image/png", "content-length": String(bytes.length) }).end(bytes);
      });
    });
    const first = fetchImage(w.dm, w.campaign, w.dmPage, "https://pictures.example.com/held.png");
    const deadline = Date.now() + 5_000;
    while (fetchSlots.held("account", w.dm.id) === 0) {
      assert.ok(Date.now() < deadline, "the first fetch holds its slot");
      await new Promise((r) => setTimeout(r, 5));
    }
    const { url } = await served();
    const second = await fetchImage(w.dm, w.campaign, w.dmPage, url);
    refused(second, 503, "busy", "the account's one slot");
    assert.equal(second.headers["retry-after"], "2");
    // An upload takes an intake slot, which the fetch does not hold.
    const upload = await app.inject({
      method: "POST",
      url: `/api/campaigns/${w.campaign}/pages/${w.dmPage}/images`,
      remoteAddress: freshIp(),
      headers: { "sec-fetch-site": "same-origin", "content-type": "image/png", cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: w.dm.session },
      payload: await flat(91, 40, { color: { r: 4, g: 5, b: 6 } }).png().toBuffer(),
    });
    ok(upload, "an upload beside the fetch");
    release();
    ok(await first, "the held fetch");
    assert.equal(fetchSlots.inUse, 0, "every slot is back");
    // A fetch that fails gives its slot back too.
    stub.pictures.set("pictures.example.com/gone.png", (_req, res) => {
      res.writeHead(404).end();
    });
    refused(await fetchImage(w.dm, w.campaign, w.dmPage, "https://pictures.example.com/gone.png"), 422, "fetch_failed", "a failure");
    assert.equal(fetchSlots.inUse, 0);
    assert.equal(FETCH_SLOT_LIMITS.total, 4);
    assert.equal(FETCH_SLOT_LIMITS.perAccount, 1);
  });

  test("a fetch that runs past its time answers fetch_failed and keeps nothing", { timeout: 20_000 }, async () => {
    const w = await world();
    stub.pictures.set("pictures.example.com/forever.png", () => undefined);
    const started = Date.now();
    refused(await fetchImage(w.dm, w.campaign, w.dmPage, "https://pictures.example.com/forever.png"), 422, "fetch_failed", "past its time");
    assert.ok(Date.now() - started < 8_000);
    assert.equal(fetchSlots.inUse, 0);
    const tmp = join(imageDir, "tmp");
    assert.deepEqual(readdirSync(tmp).flatMap((d) => readdirSync(join(tmp, d))), [], "no temporary file is left");
  });
});

describe("the log", () => {
  test("no line holds an address or any part of one, a name, a digest, a cookie or the image folder", () => {
    const text = log.text;
    for (const canary of canaries) assert.ok(!text.includes(canary), `the log holds ${canary.slice(0, 40)}`);
    assert.ok(!text.includes("https://"), "no address at all");
  });
});
