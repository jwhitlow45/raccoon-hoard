import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import type { SaveBodyAnswer } from "#shared/editor/save.ts";
import { PAGE_SESSION_HEADER, type CoverAnswer, type Page, type PageCover } from "#shared/pages.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { flat } from "../images/testing.ts";
import { behindPage, contentTimesPast, freshIp, insertAccount, insertImage, insertPage, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { IMAGE_USE_BYTES } from "../pages/images.ts";
import { purgePages } from "../pages/purge.ts";
import { PAGE_WRITES_PER_MINUTE } from "../pages/writes.ts";
import { LogCapture } from "../testing.ts";

/**
 * A page's cover through its route (docs/design/m4b-covers.md, sections 4,
 * 5.1, 5.5 and 9, and section 12's The cover route, Saves and uses and
 * Canaries rows): set, moved, described and removed, each sent twice, the
 * second writing nothing, from an upload, from the body and the same image
 * again, `400 image_refused` alike for every image the page cannot use,
 * `400 invalid_body` for every body that is no cover, every role and every
 * refusal in the properties route's order, the page's budget and the
 * free-disk stop counting the cover's 128 bytes and its description's, a
 * preview and a cross-site request refused, and the log line. Beside the
 * body: a save that keeps the cover, an image in both counted twice,
 * **Duplicate**, the trash, **Delete now** and the purge. And a cover on a
 * page hidden from a Player reaching none of her answers and no log line.
 * Every request runs as the app's own role. Images are seeded as the
 * owner, but one, which comes through the upload route.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** Small page budgets, for the tests that reach them. */
let tight: FastifyInstance;
/** A disk with 1 GiB free, under the 2 GiB floor. */
let lowDisk: FastifyInstance;
let imageDir: string;
const log = new LogCapture();
/** Descriptions and points of covers, as an answer would write them, none of which a log line may hold. */
const canaries: string[] = [];

const TIGHT = { PAGE_BYTES_DMS: 1_048_576, PAGE_BYTES_PER_PLAYER: 1_048_576 };

function config(env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: imageDir, ...env });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 8 });
  owner = ownerPool(db.url);
  imageDir = mkdtempSync(join(tmpdir(), "hoard-covers-route-"));
  app = await buildApp({ config: config(), pool, log, dist: null });
  tight = await buildApp({ config: config(Object.fromEntries(Object.entries(TIGHT).map(([k, v]) => [k, String(v)]))), pool, log, dist: null });
  lowDisk = await buildApp({ config: config(), pool, log, dist: null, measureDisk: async () => ({ bavail: 1_048_576, bsize: 1_024 }) });
});

after(async () => {
  await app?.close();
  await tight?.close();
  await lowDisk?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
  rmSync(imageDir, { recursive: true, force: true });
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

async function campaignOf(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, `Campaign ${id.slice(0, 8)}`, members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

type Call = { on?: FastifyInstance; headers?: Record<string, string>; raw?: string };

function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, opts: Call = {}): Promise<LightMyRequestResponse> {
  const payload = opts.raw ?? (body === undefined ? undefined : JSON.stringify(body));
  return (opts.on ?? app).inject({
    method,
    url,
    remoteAddress: freshIp(),
    headers: {
      "sec-fetch-site": "same-origin",
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
      ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}),
      ...opts.headers,
    },
    ...(payload === undefined ? {} : { payload }),
  });
}

/** A cover as a request sends it, at the middle with no description unless the options say otherwise. */
function cover(image: string, opts: { x?: number; y?: number; description?: string } = {}) {
  return { image, x: opts.x ?? 0.5, y: opts.y ?? 0.5, description: opts.description ?? "" };
}

/** Sends a cover, or null to remove it. */
const setCover = (who: Who | null, campaign: string, page: string, value: unknown, opts: Call = {}) => call("POST", `/api/campaigns/${campaign}/pages/${page}/cover`, who, { cover: value }, opts);

async function made(who: Who, campaign: string, title = "Page", type = "person"): Promise<string> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages`, who, { type, title });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page.id;
}

/** The page as `who` reads it, or the refusal's status. */
async function read(who: Who, campaign: string, page: string): Promise<Page | number> {
  const res = await call("GET", `/api/campaigns/${campaign}/pages/${page}`, who);
  return res.statusCode === 200 ? res.json<{ page: Page }>().page : res.statusCode;
}

/** An image node with its description. */
function image(asset: string, alt = ""): unknown {
  return { type: "image", attrs: { asset, alt } };
}

/** A body of a paragraph of `text` and the given blocks. */
function bodyOf(...blocks: unknown[]): unknown {
  return textBody("Mira's hall", ...blocks);
}

function textBody(text: string, ...blocks: unknown[]): unknown {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }, ...blocks] };
}

async function save(who: Who, campaign: string, page: string, doc: unknown, opts: { on?: FastifyInstance; newLinks?: Record<string, string> } = {}): Promise<LightMyRequestResponse> {
  const baseRev = (await stored(page)).body_rev;
  return call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, { baseRev, saveId: randomUUID(), doc, newLinks: opts.newLinks ?? {} }, { on: opts.on ?? app });
}

/** A page's row as the owner reads it, `updated_at` also as Postgres writes it, so a write that keeps it compares to the microsecond. */
async function stored(page: string): Promise<{ body_rev: number; text_bytes: number; updated_at: Date; exact: string; counted: number }> {
  const { rows } = await owner.query("select body_rev, text_bytes, updated_at, updated_at::text as exact, hoard_page_bytes(id) as counted from pages where id = $1", [page]);
  assert.ok(rows[0], "the page is there");
  return rows[0];
}

/** A page's uses as the owner reads its rows, `part image`, sorted. */
async function uses(page: string): Promise<string[]> {
  const { rows } = await owner.query<{ u: string }>("select part || ' ' || asset_id as u from asset_uses where page_id = $1 order by part, asset_id", [page]);
  return rows.map((r) => r.u);
}

/** A page's stored cover, as the owner reads its row, or null. */
async function coverRow(page: string): Promise<{ asset_id: string; focus_x: number; focus_y: number; description: string } | null> {
  const { rows } = await owner.query("select asset_id, focus_x, focus_y, description from asset_uses where page_id = $1 and part = 'cover'", [page]);
  return rows[0] ?? null;
}

/** An image's count of uses, and whether it is marked unused. */
async function counted(id: string): Promise<{ uses: number; unused: boolean }> {
  const { rows } = await owner.query<{ uses: number; unused: boolean }>("select uses, unused_since is not null as unused from assets where id = $1", [id]);
  assert.ok(rows[0], `image ${id} is there`);
  return rows[0];
}

/** Each page of the campaign counts what `hoard_page_bytes()` gives it, and each image its rows' count. */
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

/** The `page cover changed` lines for a page, without pino's own fields. */
function coverLines(page: string): Array<Record<string, unknown>> {
  return log
    .entries()
    .filter((e) => e.msg === "page cover changed" && e.pageId === page)
    .map(({ time: _t, reqId: _r, level: _l, pid: _p, hostname: _h, ...rest }) => rest);
}

/** The DMs' bytes in a campaign, as the trigger on pages keeps them. */
async function dmsBytes(campaign: string): Promise<number> {
  const { rows } = await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [campaign]);
  return Number(rows[0]?.bytes ?? 0);
}

type World = { dm: Who; dm2: Who; bree: Who; viewer: Who; stranger: Who; campaign: string; other: string; dms: string[]; breeOwn: string; otherCampaigns: string };

/**
 * A campaign with two DMs, Bree a Player and a Viewer, three images of the
 * DMs' budget, the third with no phone file, one of Bree's own, and
 * another campaign, whose DM is a stranger here, with an image of its own.
 */
async function world(): Promise<World> {
  const [dm, dm2, bree, viewer, stranger] = [await member(), await member(), await member(), await member(), await member()];
  const campaign = await campaignOf([
    [dm, "dm"],
    [dm2, "dm"],
    [bree, "player"],
    [viewer, "viewer"],
  ]);
  const other = await campaignOf([[stranger, "dm"]]);
  const dms = [await insertImage(owner, { campaign, createdBy: dm.id }), await insertImage(owner, { campaign, createdBy: dm2.id }), await insertImage(owner, { campaign, createdBy: dm.id, phone: false, width: 640, height: 480 })];
  const breeOwn = await insertImage(owner, { campaign, owner: bree.id, width: 300, height: 400, phone: false });
  const otherCampaigns = await insertImage(owner, { campaign: other, createdBy: stranger.id });
  return { dm, dm2, bree, viewer, stranger, campaign, other, dms, breeOwn, otherCampaigns };
}

const ok = (res: LightMyRequestResponse, why: string) => assert.equal(res.statusCode, 200, `${why}: ${res.body}`);
const answerOf = (res: LightMyRequestResponse) => res.json<CoverAnswer>();

describe("setting a cover", () => {
  test("a DM sets, moves, describes and removes a cover, each sent twice, and the second of each writes nothing, keeps updated_at and logs nothing", async () => {
    const w = await world();
    const [a] = w.dms as [string];
    const page = await made(w.dm, w.campaign);
    const description = `Canary cover ${randomUUID().slice(0, 8)}`;
    canaries.push(description, "0.1357", "0.8642");
    const steps: Array<[string, unknown, PageCover | null]> = [
      ["set", cover(a), { id: a, width: 1024, height: 768, phone: true, x: 0.5, y: 0.5, description: "" }],
      ["moved", cover(a, { x: 0.1357, y: 0.8642 }), { id: a, width: 1024, height: 768, phone: true, x: 0.1357, y: 0.8642, description: "" }],
      ["described", cover(a, { x: 0.1357, y: 0.8642, description }), { id: a, width: 1024, height: 768, phone: true, x: 0.1357, y: 0.8642, description }],
      ["removed", null, null],
    ];
    for (const [step, sent, want] of steps) {
      const before = await stored(page);
      const first = await setCover(w.dm, w.campaign, page, sent);
      ok(first, step);
      const answer = answerOf(first);
      assert.deepEqual(answer.cover, want, step);
      const changed = await stored(page);
      assert.ok(changed.exact !== before.exact && changed.updated_at >= before.updated_at, `${step}: updated_at rises`);
      assert.equal(answer.updatedAt, changed.updated_at.toISOString(), `${step}: the answer's updatedAt is the page's`);
      const page1 = await read(w.dm, w.campaign, page);
      assert.ok(typeof page1 === "object");
      assert.deepEqual(page1.cover, want, `${step}: the page answer carries the route's cover`);
      assert.equal(page1.updatedAt, answer.updatedAt);
      const lines = coverLines(page).length;
      // The same request again, as a retry after a lost answer: the stored state, with nothing written or logged.
      const second = await setCover(w.dm, w.campaign, page, sent);
      ok(second, `${step} again`);
      assert.deepEqual(second.json(), first.json(), `${step} again answers the same`);
      assert.deepEqual(await stored(page), changed, `${step} again writes nothing and keeps updated_at`);
      assert.equal(coverLines(page).length, lines, `${step} again logs nothing`);
    }
    assert.deepEqual(await counted(a), { uses: 0, unused: true }, "a removed cover leaves its image unused");
    assert.deepEqual(await uses(page), []);
    assert.deepEqual(
      coverLines(page),
      [a, a, a, null].map((imageId) => ({ msg: "page cover changed", campaignId: w.campaign, pageId: page, accountId: w.dm.id, imageId })),
      "one line a change, naming the image alone, null once removed",
    );

    // Removing the cover of a page that has none writes nothing and logs nothing.
    const bare = await made(w.dm, w.campaign);
    const before = await stored(bare);
    const none = await setCover(w.dm, w.campaign, bare, null);
    ok(none, "none stored");
    assert.equal(answerOf(none).cover, null);
    assert.deepEqual(await stored(bare), before);
    assert.equal(coverLines(bare).length, 0);
    await countsHold(w.campaign);
  });

  test("a cover write that waited for another write of its page stamps the page after that write (M4C4-SOL-03)", async () => {
    const w = await world();
    const page = await made(w.dm, w.campaign);
    const { held, answer } = await behindPage(owner, page, () => setCover(w.dm, w.campaign, page, cover(w.dms[0]!)));
    ok(answer, "set behind another write");
    assert.equal((await contentTimesPast(owner, page, held)).page, true);
  });

  test("the point is rounded to 4 places, the size and phone flag are the image's, and the page answer's cover is the route's", async () => {
    const w = await world();
    const c = w.dms[2]!;
    const page = await made(w.dm, w.campaign);
    const res = await setCover(w.dm, w.campaign, page, cover(c, { x: 0.123456, y: 0.99996 }));
    ok(res, "a point past 4 places");
    assert.deepEqual(answerOf(res).cover, { id: c, width: 640, height: 480, phone: false, x: 0.1235, y: 1, description: "" });
    assert.deepEqual(await coverRow(page), { asset_id: c, focus_x: 1235, focus_y: 10000, description: "" });
    const edges = await setCover(w.dm, w.campaign, page, cover(c, { x: 0, y: 1 }));
    ok(edges, "the edges");
    assert.deepEqual([answerOf(edges).cover?.x, answerOf(edges).cover?.y], [0, 1]);
    const page1 = await read(w.dm, w.campaign, page);
    assert.ok(typeof page1 === "object");
    assert.deepEqual(page1.cover, answerOf(edges).cover);
    // A point that rounds to the stored one is the stored cover, and writes nothing.
    const before = await stored(page);
    ok(await setCover(w.dm, w.campaign, page, cover(c, { x: 0.00001, y: 0.99999 })), "a point that rounds to the stored one");
    assert.deepEqual(await stored(page), before);
  });

  test("a cover comes from an upload, from an image the body uses, and the same image again, and the page's images stay the body's", async () => {
    const w = await world();
    const [, b] = w.dms as [string, string];
    const page = await made(w.dm, w.campaign);
    const uploaded = await app.inject({
      method: "POST",
      url: `/api/campaigns/${w.campaign}/pages/${page}/images`,
      remoteAddress: freshIp(),
      headers: { "sec-fetch-site": "same-origin", "content-type": "image/png", cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: w.dm.session },
      payload: await flat(64, 48, { color: { r: 12, g: 34, b: 56 } }).png().toBuffer(),
    });
    ok(uploaded, "the upload");
    const facts = uploaded.json<{ image: { id: string } }>().image;
    assert.deepEqual(await counted(facts.id), { uses: 0, unused: true }, "an upload is unused until the cover route uses it");
    const fromUpload = await setCover(w.dm, w.campaign, page, cover(facts.id));
    ok(fromUpload, "a cover from the upload");
    assert.deepEqual(answerOf(fromUpload).cover, { id: facts.id, width: 64, height: 48, phone: false, x: 0.5, y: 0.5, description: "" });
    assert.deepEqual(await counted(facts.id), { uses: 1, unused: false });

    // An image the body uses becomes the cover as well: two rows and two uses of one image.
    ok(await save(w.dm, w.campaign, page, bodyOf(image(b, "Harbor"))), "the body's image");
    const fromBody = await setCover(w.dm, w.campaign, page, cover(b, { description: "Harbor" }));
    ok(fromBody, "a cover from the body");
    assert.deepEqual(await uses(page), [`body ${b}`, `cover ${b}`]);
    assert.deepEqual(await counted(b), { uses: 2, unused: false });
    assert.deepEqual(await counted(facts.id), { uses: 0, unused: true }, "the upload it replaced is unused again");
    const page1 = await read(w.dm, w.campaign, page);
    assert.ok(typeof page1 === "object");
    assert.deepEqual(page1.images.map((i) => i.id), [b], "the page's images are its body's");
    // The same image again, at the same point with the same words, is the stored cover.
    const before = await stored(page);
    ok(await setCover(w.dm, w.campaign, page, cover(b, { description: "Harbor" })), "the same image again");
    assert.deepEqual(await stored(page), before);

    // A cover whose image is in no body: the page's images leave it out.
    const plain = await made(w.dm, w.campaign);
    ok(await setCover(w.dm, w.campaign, plain, cover(facts.id)), "a cover alone");
    const page2 = await read(w.dm, w.campaign, plain);
    assert.ok(typeof page2 === "object");
    assert.deepEqual(page2.images, [], "the cover is never one of the page's images");
    assert.equal(page2.cover?.id, facts.id);
    await countsHold(w.campaign);
  });

  test("an image the page cannot use, missing, swept, another budget's or another campaign's, answers 400 image_refused alike with the ID sent, and nothing is written", async () => {
    const w = await world();
    const [a] = w.dms as [string];
    const page = await made(w.dm, w.campaign);
    ok(await setCover(w.dm, w.campaign, page, cover(a, { description: "Kept" })), "a stored cover");
    const before = await stored(page);
    const kept = await coverRow(page);
    const lines = coverLines(page).length;
    const swept = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm.id });
    await owner.query("delete from assets where id = $1", [swept]);
    const refusals: Record<string, string> = { missing: randomUUID(), swept, "another budget's": w.breeOwn, "another campaign's": w.otherCampaigns };
    const shapes = new Set<string>();
    for (const [kind, id] of Object.entries(refusals)) {
      const res = await setCover(w.dm, w.campaign, page, cover(id, { description: "Kept" }));
      assert.equal(res.statusCode, 400, `${kind}: ${res.body}`);
      assert.deepEqual(res.json(), { error: "image_refused", ids: [id] }, kind);
      assert.equal(res.headers["cache-control"], "no-store");
      shapes.add(JSON.stringify({ status: res.statusCode, type: res.headers["content-type"], body: res.body.replace(id, "ID") }));
      assert.deepEqual(await stored(page), before, `${kind}: nothing written`);
      assert.deepEqual(await coverRow(page), kept, `${kind}: the cover is as it was`);
    }
    assert.equal(shapes.size, 1, "every refusal answers the same, but for the ID");
    assert.equal(coverLines(page).length, lines, "no refusal logs a change");

    // The other way round: a DMs' image on Bree's own page.
    const own = await made(w.bree, w.campaign);
    const dmsOnOwn = await setCover(w.bree, w.campaign, own, cover(a));
    assert.deepEqual([dmsOnOwn.statusCode, dmsOnOwn.json()], [400, { error: "image_refused", ids: [a] }]);
    assert.equal(await coverRow(own), null);
    // Made a DM, Bree reads her own images and the DMs' alike, so only the budget check keeps each on its own pages.
    await owner.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [w.campaign, w.bree.id]);
    const ownOnDms = await setCover(w.bree, w.campaign, page, cover(w.breeOwn));
    assert.deepEqual([ownOnDms.statusCode, ownOnDms.json()], [400, { error: "image_refused", ids: [w.breeOwn] }], "her own image on a DM page");
    const dmsOnHers = await setCover(w.bree, w.campaign, own, cover(a));
    assert.deepEqual([dmsOnHers.statusCode, dmsOnHers.json()], [400, { error: "image_refused", ids: [a] }], "a DMs' image on her own page");
    ok(await setCover(w.bree, w.campaign, own, cover(w.breeOwn)), "her own image on her own page");
    await countsHold(w.campaign);
  });

  test("a body that is no cover answers 400 invalid_body and writes nothing, while a ZWJ emoji, a ZWNJ, U+200B and 300 code points pass", async () => {
    const w = await world();
    const [a] = w.dms as [string];
    const page = await made(w.dm, w.campaign);
    const before = await stored(page);
    const astral = "\u{1D49C}";
    const bad: Record<string, unknown> = {
      "no cover": undefined,
      "a string": "cover",
      "x below 0": cover(a, { x: -0.0001 }),
      "x past 1": cover(a, { x: 1.0001 }),
      "y below 0": cover(a, { y: -1 }),
      "y past 1": cover(a, { y: 2 }),
      "x as text": { ...cover(a), x: "0.5" },
      "y missing": { image: a, x: 0.5, description: "" },
      "x null": { ...cover(a), x: null },
      "301 code points": cover(a, { description: "x".repeat(301) }),
      "301 astral code points": cover(a, { description: astral.repeat(301) }),
      "a control character": cover(a, { description: "Mira\u0007" }),
      "a line break": cover(a, { description: "Mira\nVell" }),
      "a NUL": cover(a, { description: "Mira\u0000" }),
      "U+2028": cover(a, { description: "Mira\u2028Vell" }),
      "U+2029": cover(a, { description: "Mira\u2029Vell" }),
      "a lone surrogate": cover(a, { description: "Mira\ud800" }),
      "no description": { image: a, x: 0.5, y: 0.5 },
      "a description that is no text": { ...cover(a), description: 7 },
      "an upper-case ID": cover(a.toUpperCase()),
      "an ID of version 1": cover(`${a.slice(0, 14)}1${a.slice(15)}`),
      "an ID that is no UUID": cover("not-an-image"),
      "no image": { x: 0.5, y: 0.5, description: "" },
    };
    for (const [why, value] of Object.entries(bad)) {
      const res = value === undefined ? await call("POST", `/api/campaigns/${w.campaign}/pages/${page}/cover`, w.dm, {}) : await setCover(w.dm, w.campaign, page, value);
      assert.equal(res.statusCode, 400, `${why}: ${res.body}`);
      assert.equal(res.json<{ error: string }>().error, "invalid_body", why);
      assert.deepEqual(await stored(page), before, `${why}: nothing written`);
    }
    assert.equal(await coverRow(page), null);
    for (const description of ["Mira \u{1F469}\u200D\u{1F469}\u200D\u{1F467} Vell", "a\u200Cb\u200Bc", "x".repeat(300), astral.repeat(300), "Mira\u200EVell"]) {
      const res = await setCover(w.dm, w.campaign, page, cover(a, { description }));
      ok(res, JSON.stringify(description));
      assert.equal(answerOf(res).cover?.description, description);
      assert.equal((await coverRow(page))?.description, description, "stored as sent");
    }
    await countsHold(w.campaign);
  });

  test("every role: a DM and a Player on their own pages set covers, and every refusal comes in the properties route's order, writing nothing", async () => {
    const w = await world();
    const [a, b] = w.dms as [string, string];
    const dmPage = await made(w.dm, w.campaign, "Ledger");
    const partyPage = await insertPage(owner, { campaign: w.campaign, audience: "party", createdBy: w.dm.id });
    const own = await made(w.bree, w.campaign, "Bree's notes");
    const trashed = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm.id, trashedAt: new Date() });
    const strangers = await insertPage(owner, { campaign: w.other, createdBy: w.stranger.id });
    const archived = await campaignOf([
      [w.dm, "dm"],
      [w.bree, "player"],
    ], { archived: true });
    const archivedImage = await insertImage(owner, { campaign: archived, createdBy: w.dm.id });
    const archivedPage = await insertPage(owner, { campaign: archived, createdBy: w.dm.id });
    const archivedParty = await insertPage(owner, { campaign: archived, audience: "party", createdBy: w.dm.id });
    const archivedTrashed = await insertPage(owner, { campaign: archived, createdBy: w.dm.id, trashedAt: new Date() });
    // Pages made as the owner count their bytes as a write would have stored them.
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = any($1::uuid[])", [[w.campaign, w.other, archived]]);

    ok(await setCover(w.dm, w.campaign, dmPage, cover(a)), "a DM on a DM page");
    ok(await setCover(w.dm2, w.campaign, dmPage, cover(b)), "another DM on the same page, the last write winning");
    assert.equal((await coverRow(dmPage))?.asset_id, b);
    ok(await setCover(w.bree, w.campaign, own, cover(w.breeOwn, { description: "Bree's sketch" })), "a Player on her own only-me page");
    const mine = await read(w.bree, w.campaign, own);
    assert.ok(typeof mine === "object");
    assert.deepEqual(mine.cover, { id: w.breeOwn, width: 300, height: 400, phone: false, x: 0.5, y: 0.5, description: "Bree's sketch" });

    const madeUp = randomUUID();
    const cases: Array<[string, Who | null, string, string, string, number, string]> = [
      ["a Viewer", w.viewer, w.campaign, dmPage, a, 403, "read_only"],
      ["a Viewer with an image she cannot use", w.viewer, w.campaign, dmPage, w.otherCampaigns, 403, "read_only"],
      ["a Viewer at a party page she reads", w.viewer, w.campaign, partyPage, a, 403, "read_only"],
      ["a Player at a party page she reads", w.bree, w.campaign, partyPage, w.breeOwn, 403, "read_only"],
      ["a Player at a party page, with an image she cannot use", w.bree, w.campaign, partyPage, w.otherCampaigns, 403, "read_only"],
      ["a Player at a DM page she cannot read", w.bree, w.campaign, dmPage, w.breeOwn, 404, "not_found"],
      ["a Player at a DM page in the trash", w.bree, w.campaign, trashed, w.breeOwn, 404, "not_found"],
      ["a DM at a page in the trash", w.dm, w.campaign, trashed, a, 409, "page_in_trash"],
      ["a DM at a page in the trash, with an image it cannot use", w.dm, w.campaign, trashed, w.otherCampaigns, 409, "page_in_trash"],
      ["another campaign's member", w.stranger, w.campaign, dmPage, a, 404, "not_found"],
      ["another campaign's page under this campaign's path", w.dm, w.campaign, strangers, a, 404, "not_found"],
      ["a made-up page", w.dm, w.campaign, madeUp, a, 404, "not_found"],
      ["a made-up campaign", w.dm, randomUUID(), dmPage, a, 404, "not_found"],
      ["an archived campaign", w.dm, archived, archivedPage, archivedImage, 409, "campaign_archived"],
      ["an archived campaign's page in the trash", w.dm, archived, archivedTrashed, archivedImage, 409, "campaign_archived"],
      ["a Player at an archived campaign's party page", w.bree, archived, archivedParty, archivedImage, 409, "campaign_archived"],
      ["no session", null, w.campaign, dmPage, a, 401, "no_session"],
    ];
    const pages = [dmPage, partyPage, own, trashed, strangers, archivedPage, archivedParty, archivedTrashed];
    const rows = async () => Promise.all(pages.map(async (p) => [await stored(p), await coverRow(p)]));
    const before = await rows();
    for (const [why, who, campaign, page, img, status, code] of cases) {
      const res = await setCover(who, campaign, page, cover(img));
      assert.deepEqual([res.statusCode, res.json<{ error: string }>().error], [status, code], `${why}: ${res.body}`);
      // The properties route asked the same answers the same, so the cover route keeps its order.
      const props = await call("POST", `/api/campaigns/${campaign}/pages/${page}/properties`, who, { title: "Moved" });
      assert.deepEqual([props.statusCode, props.json<{ error: string }>().error], [status, code], `${why}: the properties route's answer`);
    }
    for (const page of ["not-a-page", "00000000-0000-0000-0000-000000000000"]) {
      const res = await setCover(w.dm, w.campaign, page, cover(a));
      assert.deepEqual([res.statusCode, res.json<{ error: string }>().error], [404, "not_found"], page);
    }
    // A body that is no cover answers before the page is read, for anyone with a session.
    const early = await setCover(w.stranger, w.campaign, madeUp, cover(a, { x: 2 }));
    assert.deepEqual([early.statusCode, early.json<{ error: string }>().error], [400, "invalid_body"]);
    assert.deepEqual(await rows(), before, "no refusal wrote anything");
    await countsHold(w.campaign);
  });

  test("a cover counts 128 bytes and its description's in its page's text, against its writers' budget", async () => {
    const w = await world();
    const [a, b] = w.dms as [string, string];
    const page = await made(w.dm, w.campaign);
    const bare = (await stored(page)).text_bytes;
    ok(await setCover(w.dm, w.campaign, page, cover(a), { on: tight }), "a cover with no description");
    assert.equal((await stored(page)).text_bytes, bare + IMAGE_USE_BYTES);
    const words = "Mira's portrait, été";
    ok(await setCover(w.dm, w.campaign, page, cover(a, { description: words }), { on: tight }), "described");
    assert.equal((await stored(page)).text_bytes, bare + IMAGE_USE_BYTES + Buffer.byteLength(words), "128 bytes and the description's UTF-8 bytes");
    // The DMs' pages fill their budget to the byte.
    await insertPage(owner, { campaign: w.campaign, title: "Big", textBytes: TIGHT.PAGE_BYTES_DMS - (await dmsBytes(w.campaign)) });
    assert.equal(await dmsBytes(w.campaign), TIGHT.PAGE_BYTES_DMS);
    const before = await stored(page);
    const longer = await setCover(w.dm, w.campaign, page, cover(a, { description: `${words}!` }), { on: tight });
    assert.deepEqual([longer.statusCode, longer.json()], [409, { error: "page_space", max: TIGHT.PAGE_BYTES_DMS, cap: "campaign" }], "a longer description grows the page past the budget");
    assert.deepEqual(await stored(page), before, "nothing written");
    ok(await setCover(w.dm, w.campaign, page, cover(b, { x: 0.25, description: words }), { on: tight }), "another image and point at the same bytes");
    ok(await setCover(w.dm, w.campaign, page, null, { on: tight }), "a removal shrinks the page");
    const again = await setCover(w.dm, w.campaign, page, cover(a, { description: `${words}!` }), { on: tight });
    assert.deepEqual([again.statusCode, again.json()], [409, { error: "page_space", max: TIGHT.PAGE_BYTES_DMS, cap: "campaign" }], "a new cover past the budget");
    // Bree's own pages count against her own budget alone.
    const own = await made(w.bree, w.campaign);
    ok(await setCover(w.bree, w.campaign, own, cover(w.breeOwn), { on: tight }), "Bree's budget is apart from the DMs'");
    await insertPage(owner, { campaign: w.campaign, owner: w.bree.id, title: "Big", textBytes: TIGHT.PAGE_BYTES_PER_PLAYER });
    const hers = await setCover(w.bree, w.campaign, own, cover(w.breeOwn, { description: "Longer" }), { on: tight });
    assert.deepEqual([hers.statusCode, hers.json()], [409, { error: "page_space", max: TIGHT.PAGE_BYTES_PER_PLAYER, cap: "player" }]);
  });

  test("under the free-disk floor a cover write that grows its page is refused, and one that keeps or shrinks its bytes passes", async () => {
    const w = await world();
    const [a, b] = w.dms as [string, string];
    const page = await made(w.dm, w.campaign);
    ok(await setCover(w.dm, w.campaign, page, cover(a, { description: "Mira" })), "a cover while the disk has room");
    const fresh = await made(w.dm, w.campaign);
    const full = await setCover(w.dm, w.campaign, fresh, cover(a), { on: lowDisk });
    assert.deepEqual([full.statusCode, full.json()], [507, { error: "storage_full" }], "a new cover grows its page");
    assert.equal(await coverRow(fresh), null);
    assert.deepEqual(await counted(a), { uses: 1, unused: false }, "the refused cover counted no use");
    ok(await setCover(w.dm, w.campaign, page, cover(a, { x: 0.2, y: 0.3, description: "Mira" }), { on: lowDisk }), "moved, at the same bytes");
    ok(await setCover(w.dm, w.campaign, page, cover(b, { x: 0.2, y: 0.3, description: "Vell" }), { on: lowDisk }), "another image with words of the same length");
    ok(await setCover(w.dm, w.campaign, page, cover(b, { x: 0.2, y: 0.3, description: "V" }), { on: lowDisk }), "shorter words");
    const before = await stored(page);
    const grown = await setCover(w.dm, w.campaign, page, cover(b, { x: 0.2, y: 0.3, description: "Vel" }), { on: lowDisk });
    assert.deepEqual([grown.statusCode, grown.json()], [507, { error: "storage_full" }], "longer words grow it by two bytes");
    assert.deepEqual(await stored(page), before);
    assert.equal((await coverRow(page))?.description, "V");
    ok(await setCover(w.dm, w.campaign, page, null, { on: lowDisk }), "a removal");
    assert.equal(await coverRow(page), null);
    await countsHold(w.campaign);
  });

  test("a preview, a cross-site request and text/plain are refused before anything is written", async () => {
    const w = await world();
    const [a] = w.dms as [string];
    const page = await made(w.dm, w.campaign);
    const before = await stored(page);
    for (const preview of [w.bree.id, "party"]) {
      const res = await setCover(w.dm, w.campaign, page, cover(a), { headers: { [PREVIEW_HEADER]: preview } });
      assert.deepEqual([res.statusCode, res.json()], [400, { error: "previewing" }], preview);
    }
    const url = `/api/campaigns/${w.campaign}/pages/${page}/cover`;
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }]) {
      const res = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "content-type": "application/json", cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: w.dm.session, ...headers }, payload: JSON.stringify({ cover: cover(a) }) });
      assert.deepEqual([res.statusCode, res.json()], [403, { error: "cross_origin" }], JSON.stringify(headers));
    }
    const plain = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "text/plain", cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: w.dm.session }, payload: JSON.stringify({ cover: cover(a) }) });
    assert.equal(plain.statusCode, 415);
    // A request from a screen another sign-in replaced names another session (D-261202-34).
    const stale = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${w.dm.cookie}`, [PAGE_SESSION_HEADER]: randomUUID() }, payload: JSON.stringify({ cover: cover(a) }) });
    assert.deepEqual([stale.statusCode, stale.json()], [409, { error: "session_changed" }]);
    assert.deepEqual(await stored(page), before);
    assert.equal(await coverRow(page), null);
  });

  test("the cover route counts against page:writes as every route that writes a page does", async () => {
    const w = await world();
    const page = await made(w.dm, w.campaign);
    for (let i = 0; i < PAGE_WRITES_PER_MINUTE; i++) ok(await setCover(w.dm, w.campaign, page, null), `write ${i}`);
    const limited = await setCover(w.dm, w.campaign, page, null);
    assert.deepEqual([limited.statusCode, limited.json()], [429, { error: "rate_limited" }]);
    ok(await setCover(w.dm2, w.campaign, page, null), "another session writes on");
  });
});

describe("a cover beside the body, Duplicate, the trash and the purge", () => {
  test("a body save keeps the cover, an image in the body and the cover counts two uses and stays used while either stays, and the page's images are the body's alone", async () => {
    const w = await world();
    const [a, b] = w.dms as [string, string];
    const page = await made(w.dm, w.campaign);
    ok(await setCover(w.dm, w.campaign, page, cover(a, { x: 0.3, description: "Mira" })), "a cover");
    const saved = await save(w.dm, w.campaign, page, bodyOf(image(b)));
    ok(saved, "a save that adds an image");
    assert.deepEqual(saved.json<SaveBodyAnswer>().images.map((i) => i.id), [b], "the save's images are the body's");
    assert.deepEqual(await uses(page), [`body ${b}`, `cover ${a}`]);
    assert.deepEqual(await coverRow(page), { asset_id: a, focus_x: 3000, focus_y: 5000, description: "Mira" }, "the save kept the cover as it was");
    // The cover's image in the body too: two rows, two uses.
    ok(await save(w.dm, w.campaign, page, bodyOf(image(a), image(b))), "the cover's image in the body");
    assert.deepEqual(await uses(page), [...[`body ${a}`, `body ${b}`].sort(), `cover ${a}`]);
    assert.deepEqual(await counted(a), { uses: 2, unused: false });
    const page1 = await read(w.dm, w.campaign, page);
    assert.ok(typeof page1 === "object");
    assert.deepEqual(page1.images.map((i) => i.id), [a, b].sort());
    assert.equal(page1.cover?.id, a);
    // The body drops it: the cover keeps it used.
    ok(await save(w.dm, w.campaign, page, bodyOf()), "a save that drops every image");
    assert.deepEqual(await uses(page), [`cover ${a}`]);
    assert.deepEqual(await counted(a), { uses: 1, unused: false });
    assert.deepEqual(await counted(b), { uses: 0, unused: true });
    const page2 = await read(w.dm, w.campaign, page);
    assert.ok(typeof page2 === "object");
    assert.deepEqual(page2.images, [], "a cover is never among the body's images");
    // The other order: the cover goes while the body keeps the image used.
    ok(await save(w.dm, w.campaign, page, bodyOf(image(a))), "the image in the body again");
    ok(await setCover(w.dm, w.campaign, page, null), "the cover removed");
    assert.deepEqual(await counted(a), { uses: 1, unused: false }, "the body keeps it used");
    ok(await save(w.dm, w.campaign, page, bodyOf()), "and dropped from the body");
    assert.deepEqual(await counted(a), { uses: 0, unused: true }, "used by neither, it is unused");
    await countsHold(w.campaign);
  });

  test("under the free-disk floor a body save that grows a page with a cover by a few bytes is refused, and an unchanged or shrinking one passes", async () => {
    const w = await world();
    const [a] = w.dms as [string];
    const page = await made(w.dm, w.campaign);
    ok(await save(w.dm, w.campaign, page, textBody("Mira's hall")), "a body");
    // The stored cover's 128 bytes and its description's are on both sides of the save's count, so only the body's change decides.
    ok(await setCover(w.dm, w.campaign, page, cover(a, { description: "x".repeat(40) })), "a cover of 168 counted bytes");
    ok(await save(w.dm, w.campaign, page, textBody("Mira's hall"), { on: lowDisk }), "the same body again");
    const grown = await save(w.dm, w.campaign, page, textBody("Mira's hall!!!"), { on: lowDisk });
    assert.deepEqual([grown.statusCode, grown.json()], [507, { error: "storage_full" }], "three bytes more");
    ok(await save(w.dm, w.campaign, page, textBody("Mira's"), { on: lowDisk }), "a shorter body");
    assert.equal((await coverRow(page))?.asset_id, a);
    await countsHold(w.campaign);
  });

  test("Duplicate copies the cover with its point and description, for a page whose cover is also in its body and for one whose is not", async () => {
    const w = await world();
    const [a, b, c] = w.dms as [string, string, string];
    const both = await made(w.dm, w.campaign, "Mira Vell");
    ok(await save(w.dm, w.campaign, both, bodyOf(image(a))), "the body's image");
    ok(await setCover(w.dm, w.campaign, both, cover(a, { x: 0.2, y: 0.8, description: "Mira at the docks" })), "the same image as its cover");
    const res = await call("POST", `/api/campaigns/${w.campaign}/pages/${both}/duplicate`, w.dm2, {});
    assert.equal(res.statusCode, 201, res.body);
    const copy = res.json<{ page: Page }>().page;
    const source = await read(w.dm, w.campaign, both);
    assert.ok(typeof source === "object");
    assert.deepEqual(copy.cover, { id: a, width: 1024, height: 768, phone: true, x: 0.2, y: 0.8, description: "Mira at the docks" });
    assert.deepEqual(copy.cover, source.cover, "the copy's cover is its source's");
    assert.deepEqual(await uses(copy.id), [`body ${a}`, `cover ${a}`], "one row of each part, the cover copied once");
    assert.deepEqual(await counted(a), { uses: 4, unused: false });

    const apart = await made(w.dm, w.campaign, "Saltmere", "place");
    ok(await save(w.dm, w.campaign, apart, bodyOf(image(c))), "a body with another image");
    ok(await setCover(w.dm, w.campaign, apart, cover(b, { x: 0.9, y: 0.1, description: "" })), "a cover the body does not hold");
    const other = await call("POST", `/api/campaigns/${w.campaign}/pages/${apart}/duplicate`, w.dm, {});
    assert.equal(other.statusCode, 201, other.body);
    const copied = other.json<{ page: Page }>().page;
    assert.deepEqual(copied.cover, { id: b, width: 1024, height: 768, phone: true, x: 0.9, y: 0.1, description: "" });
    assert.deepEqual(copied.images.map((i) => i.id), [c]);
    assert.deepEqual(await uses(copied.id), [`body ${c}`, `cover ${b}`]);

    // A Player's own page, with her own image.
    const own = await made(w.bree, w.campaign);
    ok(await setCover(w.bree, w.campaign, own, cover(w.breeOwn, { description: "Bree" })), "her cover");
    const mine = await call("POST", `/api/campaigns/${w.campaign}/pages/${own}/duplicate`, w.bree, {});
    assert.equal(mine.statusCode, 201, mine.body);
    assert.deepEqual(mine.json<{ page: Page }>().page.cover?.description, "Bree");
    // A page with no cover copies none.
    const bare = await made(w.dm, w.campaign);
    const none = await call("POST", `/api/campaigns/${w.campaign}/pages/${bare}/duplicate`, w.dm, {});
    assert.equal(none.json<{ page: Page }>().page.cover, null);
    await countsHold(w.campaign);
  });

  test("the trash keeps a cover and Restore brings it back to its readers, while Delete now and the purge drop it and mark an image left with no use unused", async () => {
    const w = await world();
    const [a, b] = w.dms as [string, string];
    const page = await made(w.dm, w.campaign, "Harbor");
    ok(await call("POST", `/api/campaigns/${w.campaign}/pages/${page}/audience`, w.dm, { audience: "party" }), "shared with the party");
    ok(await setCover(w.dm, w.campaign, page, cover(a, { description: "Harbor at dusk" })), "a cover");
    const shown = await read(w.bree, w.campaign, page);
    assert.ok(typeof shown === "object");
    assert.equal(shown.cover?.id, a, "Bree reads it");
    assert.ok((await call("DELETE", `/api/campaigns/${w.campaign}/pages/${page}`, w.dm)).statusCode < 300);
    assert.deepEqual(await uses(page), [`cover ${a}`], "the trash keeps it");
    assert.deepEqual(await counted(a), { uses: 1, unused: false });
    assert.equal(await read(w.bree, w.campaign, page), 404, "the trash hides it from Bree with its page");
    const inTrash = await read(w.dm, w.campaign, page);
    assert.ok(typeof inTrash === "object");
    assert.equal(inTrash.cover?.id, a, "its writers read it in the trash");
    assert.ok((await call("POST", `/api/campaigns/${w.campaign}/pages/${page}/restore`, w.dm, {})).statusCode < 300);
    const back = await read(w.bree, w.campaign, page);
    assert.ok(typeof back === "object");
    assert.deepEqual(back.cover, shown.cover, "Restore brings it back to Bree");
    assert.ok((await call("DELETE", `/api/campaigns/${w.campaign}/pages/${page}`, w.dm)).statusCode < 300);
    const gone = await call("DELETE", `/api/campaigns/${w.campaign}/trash/${page}`, w.dm);
    assert.ok(gone.statusCode < 300, gone.body);
    assert.deepEqual(await counted(a), { uses: 0, unused: true }, "Delete now takes the cover with the page");

    const purged = await made(w.dm, w.campaign);
    ok(await setCover(w.dm, w.campaign, purged, cover(b)), "another cover");
    assert.ok((await call("DELETE", `/api/campaigns/${w.campaign}/pages/${purged}`, w.dm)).statusCode < 300);
    await owner.query("update pages set trashed_at = now() - interval '31 days' where id = $1", [purged]);
    await purgePages(pool, { info: () => undefined, warn: () => undefined });
    assert.deepEqual(await counted(b), { uses: 0, unused: true }, "the purge takes it too");
    await countsHold(w.campaign);
  });
});

describe("canaries", () => {
  test("a cover on a page hidden from a Player reaches none of her answers, its image answers her 404, and her readable page's cover reaches her", async () => {
    const w = await world();
    const hiddenImage = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm.id, width: 777, height: 555 });
    const shownImage = w.dms[0]!;
    const description = `Canary hidden cover ${randomUUID().slice(0, 8)}`;
    canaries.push(description, "0.7331", "0.1357");
    const hidden = await made(w.dm, w.campaign, "Hidden Mira");
    const party = await made(w.dm, w.campaign, "Party Mira");
    ok(await call("POST", `/api/campaigns/${w.campaign}/pages/${party}/audience`, w.dm, { audience: "party" }), "shared with the party");
    ok(await setCover(w.dm, w.campaign, hidden, cover(hiddenImage, { x: 0.7331, y: 0.1357, description })), "the hidden page's cover");
    ok(await setCover(w.dm, w.campaign, party, cover(shownImage, { x: 0.25, y: 0.75, description: "Shown cover" })), "the party page's cover");
    // Each links the other, so a link map, Linked from and a mention each name the hidden page to the DM.
    const mention = (handle: string, text: string) => ({ type: "paragraph", content: [{ type: "text", text: "See " }, { type: "pageMention", attrs: { link: handle, text } }] });
    const [toHidden, toParty] = [randomUUID(), randomUUID()];
    ok(await save(w.dm, w.campaign, party, { type: "doc", content: [mention(toHidden, "Hidden Mira")] }, { newLinks: { [toHidden]: hidden } }), "the party page links the hidden one");
    ok(await save(w.dm, w.campaign, hidden, { type: "doc", content: [mention(toParty, "Party Mira")] }, { newLinks: { [toParty]: party } }), "the hidden page links the party one");
    const c = w.campaign;
    const reads: Array<[string, () => Promise<LightMyRequestResponse>]> = [
      ["the hidden page", () => call("GET", `/api/campaigns/${c}/pages/${hidden}`, w.bree)],
      ["the party page", () => call("GET", `/api/campaigns/${c}/pages/${party}`, w.bree)],
      ["the list by name", () => call("GET", `/api/campaigns/${c}/pages?type=person&sort=name`, w.bree)],
      ["the list by change", () => call("GET", `/api/campaigns/${c}/pages?type=person&sort=changed`, w.bree)],
      ["the recent pages", () => call("POST", `/api/campaigns/${c}/pages/match`, w.bree, { q: "" })],
      ["the matches", () => call("POST", `/api/campaigns/${c}/pages/match`, w.bree, { q: "mira" })],
      ["the hidden page's preview", () => call("GET", `/api/campaigns/${c}/pages/${hidden}/preview`, w.bree)],
      ["the party page's preview", () => call("GET", `/api/campaigns/${c}/pages/${party}/preview`, w.bree)],
      ["Linked from", () => call("GET", `/api/campaigns/${c}/pages/${party}/linked-from`, w.bree)],
      ["the trash", () => call("GET", `/api/campaigns/${c}/trash`, w.bree)],
      ["the hidden cover's image", () => call("GET", `/api/campaigns/${c}/images/${hiddenImage}/small`, w.bree)],
    ];
    const secrets = [hiddenImage, description, "0.7331", "0.1357", '"width":777', '"height":555'];
    let saw = false;
    for (const [what, ask] of reads) {
      const res = await ask();
      for (const secret of secrets) assert.equal(res.body.includes(secret), false, `${what} holds ${secret}: ${res.body}`);
      if (res.body.includes(shownImage)) saw = true;
    }
    assert.ok(saw, "the party page's cover reaches her");
    assert.equal((await call("GET", `/api/campaigns/${c}/pages/${hidden}`, w.bree)).statusCode, 404);
    assert.equal((await call("GET", `/api/campaigns/${c}/images/${hiddenImage}/small`, w.bree)).statusCode, 404);
    const shown = await read(w.bree, c, party);
    assert.ok(typeof shown === "object");
    assert.deepEqual(shown.cover, { id: shownImage, width: 1024, height: 768, phone: true, x: 0.25, y: 0.75, description: "Shown cover" });
    assert.deepEqual(shown.links, {}, "the link to the hidden page reads as text, its cover with it");
    // The DM reads both, so the hidden cover is there to be missed.
    const dms = await call("POST", `/api/campaigns/${c}/pages/match`, w.dm, { q: "mira" });
    assert.ok(dms.body.includes(hiddenImage) && dms.body.includes("0.7331"), "the DM's matches carry the hidden page's cover");
    const dmLinks = await read(w.dm, c, party);
    assert.ok(typeof dmLinks === "object");
    assert.deepEqual(dmLinks.links[toHidden]?.cover, { id: hiddenImage, width: 777, height: 555, x: 0.7331, y: 0.1357 }, "the DM's link map carries it, without its description");
  });

  test("no log line holds a cover's description or point", () => {
    assert.ok(canaries.length >= 6, "the tests above planted their canaries");
    assert.ok(log.text.includes("page cover changed"), "the route logged its changes");
    for (const line of log.lines) {
      if (!line.includes("page cover changed")) continue;
      assert.deepEqual(Object.keys(JSON.parse(line) as object).filter((k) => !["level", "time", "pid", "hostname", "reqId"].includes(k)).sort(), ["accountId", "campaignId", "imageId", "msg", "pageId"]);
    }
    const entries = log.entries();
    for (const canary of canaries) assert.equal(logHolds(entries, canary), false, canary);
  });

  test("a request's time that holds a point's digits by chance is no canary's, and the point anywhere else in a line is", () => {
    const timed = { level: 30, msg: "request completed", responseTime: 10.135741949081421 };
    assert.equal(logHolds([timed], "0.1357"), false, "Fastify's float is no leak");
    assert.equal(logHolds([{ ...timed, cover: { x: 0.1357 } }], "0.1357"), true, "a point beside it still is");
    assert.equal(logHolds([{ level: 30, msg: "page cover changed", note: "at 0.1357" }], "0.1357"), true, "and so is one in words");
  });
});

/**
 * Whether a log entry holds a canary anywhere but in `responseTime`, the
 * float Fastify writes on each request's last line, whose digits hold a
 * point's four, as `10.13574…` holds 0.1357, in about one run in 65 of this
 * file. Dropping that one field keeps every other place a point could leak.
 */
function logHolds(entries: readonly Record<string, unknown>[], canary: string): boolean {
  return entries.some(({ responseTime: _, ...rest }) => JSON.stringify(rest).includes(canary));
}
