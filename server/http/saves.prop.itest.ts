import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import type { Role } from "#shared/campaigns.ts";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { buildApp, imageCleanupOf } from "../app.ts";
import { hashPassword } from "../auth/passwords.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import { PIPELINE } from "../images/budget.ts";
import { ImageCleanup, ORPHAN_AGE_MS, type CleanupLog } from "../images/cleanup.ts";
import { campaignFolder, isTrashDay, storedImagePaths, trashedCampaignFolder, trashedImagePaths, type StoredImage } from "../images/paths.ts";
import { freshIp, insertImage, insertUse, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { projectLinkedFrom, projectLinks } from "../pages/project.ts";
import { purgePages } from "../pages/purge.ts";
import { LogCapture } from "../testing.ts";

/**
 * Section 6's randomized test for section 12's Saves row
 * (docs/design/m3-pages.md): body saves, properties, **Delete page**,
 * **Restore**, **Delete now**, the purge, role changes, removals, leaves
 * with and without Leave's box, Members' **Delete now**, account and
 * campaign deletions, archives and reopens, sent at once by four accounts
 * through two app instances, each with its own pool, while rows age 31
 * days so the purge has work. The named invariants:
 *
 * - **A 200 is the stored body**: no two accepted saves of a page share a
 *   revision, and the body stored at the end is the one the accepted save
 *   with the highest revision sent, until a later 200 would replace it.
 * - **One revision per accepted save**: a page's `body_rev` is the number
 *   of distinct saves it accepted, from 0 at its making.
 * - **Every attached link is in its body**: each attached body link row's
 *   handle is in its source page's stored body.
 * - **Counts hold after every commit**: each page's `text_bytes` equals
 *   `hoard_page_bytes()` and each `page_bytes` row the sum of its
 *   audience's `text_bytes`, read in one statement while the requests run
 *   and again after them, Leave's box, the trash's Delete now, Members',
 *   freed departures' pages awaiting the purge, the purge and account and
 *   campaign deletions included (OPUS-27).
 * - **Link maps and Linked from name only readable pages outside the
 *   trash**, for every member and every page they read.
 *
 * It grows to images (docs/design/m4b-images.md, section 6): each run
 * seeds images in the DMs' budget and two Players' own, saves add and
 * remove them, another budget's and a swept one among them, **Duplicate**
 * copies a page's uses, and sweeps run with the clock moved. After every
 * commit, read in one statement as the counts are:
 *
 * - **Uses follow the bodies**: each page's uses are the image IDs its
 *   stored body holds, so no image in use was swept.
 * - **Images count their uses**: each image's `uses` equals its rows, and
 *   `unused_since` is set exactly when they are none.
 * - **No use joins two budgets**, and each budget's `image_bytes` equals
 *   the sum of its images' counted bytes.
 *
 * It grows to covers (docs/design/m4b-covers.md, sections 5.5 and 6): each
 * run starts with a cover on a DM page and on a Player's own page and an
 * image in the first one's body, and covers are set, moved, described,
 * removed and picked from the body through the cover route, another
 * budget's and a swept image among them, beside saves, **Duplicate**, the
 * trash, **Restore**, **Delete now**, the purge and sweeps. Uses follow the
 * bodies now reads uses of part `body`, a page's text counts its cover's
 * bytes in the counts above, and two invariants join them:
 *
 * - **A page holds at most one cover**.
 * - **A cover's image is of its page's budget**, as a body's images are.
 *
 * and images count their uses of both parts. No request answers a `5xx`.
 *
 * It grows to the image files (docs/design/m4b-images.md, section 6,
 * D-261212-8): the run's IMAGE_DIR is its own, each seeded image has its
 * full, phone and small files, and a file no row names waits beside them,
 * as an upload whose row never committed leaves one. The sweep runs as
 * the image cleanup runs it, its mover after it, the hourly cleanup runs
 * with its clock 3 days on and the disk under its floor, so the trash
 * empties, and the orphan sweep runs with its clock 25 hours on, so every
 * file is old enough to go, beside the routes' movers after Delete account
 * and Delete campaign. After every step:
 *
 * - **Every row's files are in place, and none is in the trash**: each
 *   `assets` row's three files are under `campaigns/`, and no trash day
 *   holds a file of it.
 *
 * and once the run's last sweep, mover and orphan sweep end, the
 * campaign's folder holds nothing that no row names.
 */

const { seed, runs } = runSettings(process.env);
const PASSWORD = "otter-lantern-maple-harbor-kettle";
const PEOPLE = 4;
const PAGES = 4;
/** Two images of the DMs' budget, then one of person 1's own and one of person 2's. */
const IMAGES = 4;
const DAY = 86_400_000;

const HOUR = 3_600_000;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
const pools: pg.Pool[] = [];
const apps: FastifyInstance[] = [];
let passwordHash: string;
let imageDir: string;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  imageDir = mkdtempSync(join(tmpdir(), "hoard-saves-"));
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: imageDir });
  const hasher = new TestHasher();
  for (let i = 0; i < 2; i++) {
    const pool = testPool({ connectionString: db.url });
    pools.push(pool);
    apps.push(await buildApp({ config, pool, log: new LogCapture(), dist: null, hasher }));
  }
  passwordHash = await hashPassword(hasher, PASSWORD);
});

after(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await Promise.all(pools.map((p) => p.end()));
  await owner?.end();
  await db?.drop();
  if (imageDir) rmSync(imageDir, { recursive: true, force: true });
});

type Who = { id: string; cookie: string; session: string };

/** Fresh accounts for one run, each with a signed-in device whose session page requests name. */
async function people(): Promise<Who[]> {
  const store = new SessionStore(pools[0]!, { name: "hoard", secure: false });
  const made: Who[] = [];
  for (let i = 0; i < PEOPLE; i++) {
    const id = randomUUID();
    await owner.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, $4)", [id, `${id.slice(0, 8)}@example.com`, `Person ${i}`, passwordHash]);
    const row = await withTx(pools[0]!, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
    assert.ok(row);
    made.push({ id, cookie: row.token, session: row.id });
  }
  return made;
}

type Op =
  | { kind: "save"; who: number | null; page: number; mention: number | null; stale: boolean; images: number[] }
  | { kind: "cover"; who: number | null; page: number; what: "set" | "move" | "body" | "remove"; image: number; x: number; described: boolean }
  | { kind: "trashRestore"; who: number | null; page: number }
  | { kind: "duplicate"; who: number | null; page: number }
  | { kind: "sweep" | "hourly" | "orphans" }
  | { kind: "title"; who: number | null; page: number }
  | { kind: "location"; who: number | null; page: number; target: number }
  | { kind: "trash" | "restore" | "deleteNow"; who: number | null; page: number }
  | { kind: "age"; page: number; what: "trash" | "detach" | "depart"; purge: boolean }
  | { kind: "purge" }
  | { kind: "role"; target: number; role: Role }
  | { kind: "remove"; target: number }
  | { kind: "leave"; who: number; box: boolean }
  | { kind: "free" }
  | { kind: "deleteAccount"; who: number }
  | { kind: "archive" | "reopen" | "deleteCampaign" }
  | { kind: "check" };

const person = fc.nat({ max: PEOPLE - 1 });
/** Who writes to a page: mostly its maker, null here, sometimes anyone, whose write the page's audience may refuse. */
const writer = fc.oneof({ weight: 4, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: person });
const other = fc.integer({ min: 1, max: PEOPLE - 1 });
const page = fc.nat({ max: PAGES - 1 });
/** The images a save's body holds, by place among the run's, a repeat and another budget's among them. */
const imagesOf = fc.array(fc.nat({ max: IMAGES - 1 }), { maxLength: 3 });
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 8, arbitrary: fc.record({ kind: fc.constant("save" as const), who: writer, page, mention: fc.option(page, { nil: null }), stale: fc.constantFrom(false, false, false, true), images: imagesOf }) },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("cover" as const),
      who: writer,
      page,
      // A pick from the body twice as often, since it needs a page whose body holds an image when it goes.
      what: fc.constantFrom("set" as const, "move" as const, "body" as const, "body" as const, "remove" as const),
      image: fc.nat({ max: IMAGES - 1 }),
      x: fc.nat({ max: 10_000 }),
      described: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("trashRestore" as const), who: writer, page }) },
  // Twice what it was before covers, so copies of a page with a cover are reached in every set of runs.
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("duplicate" as const), who: writer, page }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("sweep" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("hourly" as const, "orphans" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("title" as const), who: writer, page }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("location" as const), who: writer, page, target: page }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("trash" as const, "restore" as const, "deleteNow" as const), who: writer, page }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("age" as const), page, what: fc.constantFrom("trash" as const, "detach" as const, "depart" as const), purge: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("purge" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("role" as const), target: other, role: fc.constantFrom<Role>("dm", "player", "viewer") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("remove" as const), target: other }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("leave" as const), who: other, box: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("free" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("deleteAccount" as const), who: other }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constantFrom("archive" as const, "reopen" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("deleteCampaign" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("check" as const) }) },
);
const request = fc.record({ op, app: fc.nat({ max: 1 }), wait: fc.nat({ max: 40 }) });
/** Person 1 is a DM or a Player, person 3 a Player or a Viewer. Person 0 is a DM throughout, and person 2 a Player. */
const setup = fc.record({ one: fc.constantFrom<Role>("dm", "player"), three: fc.constantFrom<Role>("player", "viewer") });

/** An accepted body save: its page, the revision it answered and the marker its text carries. */
type Accepted = { page: string; rev: number; saveId: string; marker: string };

/** How often the runs met each image and cover path, so a test that never reached one fails rather than passes. */
const reached = {
  imagesSaved: 0,
  refused: 0,
  duplicated: 0,
  swept: 0,
  filesMoved: 0,
  orphansMoved: 0,
  trashEmptied: 0,
  coverSet: 0,
  coverMoved: 0,
  coverFromBody: 0,
  coverRemoved: 0,
  coverRefused: 0,
  coverCopied: 0,
  coverTrashedAndRestored: 0,
  coverDeletedForGood: 0,
};

/** The cleanup's lines while the requests run, counted in `reached`, so the runs show they moved files, swept orphans and emptied the trash. */
const counting = (obj: Record<string, unknown>, msg: string): void => {
  const n = Number(obj.count ?? obj.days ?? 0);
  if (msg === "images swept") reached.swept += n;
  else if (msg === "image files moved") reached.filesMoved += n;
  else if (msg === "image files cleaned") reached.orphansMoved += n;
  else if (msg === "image trash emptied" || msg === "image trash emptied early") reached.trashEmptied += n;
};
const countingLog = { info: counting, warn: counting } as unknown as CleanupLog;
const quietLog: CleanupLog = { info: () => undefined, warn: () => undefined };

/** The image cleanup as an app instance runs it, on that instance's pool and the run's IMAGE_DIR, with its clock moved `ahead` and the disk under its floor or not. */
function imageCleanup(pool: pg.Pool, opts: { ahead?: number; short?: boolean; log?: CleanupLog } = {}): ImageCleanup {
  return new ImageCleanup({
    pool,
    dir: imageDir,
    log: opts.log ?? countingLog,
    now: () => Date.now() + (opts.ahead ?? 0),
    measureDisk: async () => ({ bavail: opts.short ? 0 : Number.MAX_SAFE_INTEGER, bsize: 4096 }),
  });
}

/** The full, phone and small files of image `id`, a seeded row's or one no row has, written where an upload places them. */
function placeFiles(campaign: string, id: string): StoredImage {
  const image: StoredImage = { campaignId: campaign, id, pipeline: PIPELINE, phone: true };
  const p = storedImagePaths(imageDir, image);
  for (const path of [p.full, p.phone!, p.small]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, randomBytes(32));
  }
  return image;
}

/** A folder's entries, none when a move took it meanwhile. */
function entriesOf(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** The files under a campaign's folder, two folders down as the server places them, by path. */
function filesIn(folder: string): string[] {
  return entriesOf(folder)
    .filter((entry) => entry.isDirectory())
    .flatMap((prefix) => entriesOf(join(folder, prefix.name)).map((entry) => join(folder, prefix.name, entry.name)));
}

/**
 * **Every row's files are in place, and none is in the trash**: the
 * campaign's rows whose files are not each in their place, or that a
 * trash day holds a file of. The files are read before the rows, so a
 * deletion that commits between the two is never read as a row whose
 * files went: a row read after the files was there while they were read,
 * since no deleted row comes back and no row is added while the requests
 * run.
 */
async function fileProblems(campaign: string): Promise<string[]> {
  const placed = new Set(filesIn(campaignFolder(imageDir, campaign)));
  const days = entriesOf(join(imageDir, "trash")).filter((entry) => isTrashDay(entry.name));
  const trashed = days.flatMap((day) => filesIn(trashedCampaignFolder(imageDir, day.name, campaign)));
  const { rows } = await owner.query<{ id: string; pipeline: number; phone: boolean }>("select id, pipeline, phone from assets where campaign_id = $1", [campaign]);
  const problems: string[] = [];
  for (const row of rows) {
    const p = storedImagePaths(imageDir, { campaignId: campaign, id: row.id, pipeline: row.pipeline, phone: row.phone });
    for (const path of [p.full, p.phone, p.small]) if (path !== null && !placed.has(path)) problems.push(`image ${row.id} has no ${basename(path)} in its place`);
    for (const path of trashed) if (basename(path).startsWith(row.id)) problems.push(`image ${row.id}'s ${basename(path)} is in the trash`);
  }
  return problems;
}

/** The files in a campaign's folder that no row names, once every deletion's files should have moved. */
async function strayFiles(campaign: string): Promise<string[]> {
  const { rows } = await owner.query<{ id: string }>("select id from assets where campaign_id = $1", [campaign]);
  const named = new Set(rows.map((r) => r.id));
  return filesIn(campaignFolder(imageDir, campaign)).filter((path) => !named.has(basename(path).slice(0, 36)));
}

/** What one run starts from: its accounts, campaign, pages with each page's maker and images, and the accepted saves its requests collect. */
type Run = { who: Who[]; campaign: string; name: string; pages: string[]; makers: number[]; images: string[]; revs: number[]; accepted: Accepted[]; problems: string[] };

async function makePage(on: FastifyInstance, who: Who, campaign: string, type: string, title: string): Promise<string> {
  const res = await on.inject({
    method: "POST",
    url: `/api/campaigns/${campaign}/pages`,
    remoteAddress: freshIp(),
    headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session },
    payload: JSON.stringify({ type, title }),
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page.id;
}

/** A body of one paragraph that carries `marker`, with a mention under a new handle when `target` is given, then `images`, one in a list item. */
function bodyOf(marker: string, target: string | null, images: readonly string[] = []): { doc: unknown; newLinks: Record<string, string> } {
  const blocks = images.map((asset, i) => {
    const image = { type: "image", attrs: { asset, alt: `Image ${i}` } };
    return i === 1 ? { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }, image] }] } : image;
  });
  if (target === null) return { doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: marker }] }, ...blocks] }, newLinks: {} };
  const handle = randomUUID();
  return {
    doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `${marker} met ` }, { type: "pageMention", attrs: { link: handle, text: "Someone" } }] }, ...blocks] },
    newLinks: { [handle]: target },
  };
}

async function send(o: Op, on: FastifyInstance, pool: pg.Pool, run: Run): Promise<LightMyRequestResponse | null> {
  const { who, campaign, pages } = run;
  const inject = (actor: Who, method: "GET" | "POST" | "DELETE", url: string, body?: unknown) =>
    on.inject({
      method,
      url,
      remoteAddress: freshIp(),
      headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${actor.cookie}`, [PAGE_SESSION_HEADER]: actor.session, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
  const at = (n: number) => `/api/campaigns/${campaign}/pages/${pages[n]!}`;
  const by = (w: number | null, n: number) => who[w ?? run.makers[n]!]!;
  switch (o.kind) {
    case "save": {
      const saveId = randomUUID();
      const marker = `m${saveId.slice(0, 8)}`;
      const base = run.revs[o.page]!;
      const baseRev = o.stale ? Math.max(0, base - 1) + (base === 0 ? 1 : 0) : base;
      const { doc, newLinks } = bodyOf(
        marker,
        o.mention === null ? null : pages[o.mention]!,
        o.images.map((i) => run.images[i]!),
      );
      const res = await inject(by(o.who, o.page), "POST", `${at(o.page)}/body`, { baseRev, saveId, doc, newLinks });
      if (res.statusCode === 400 && res.json<{ error: string }>().error === "image_refused") reached.refused++;
      if (res.statusCode === 200) {
        if (o.images.length > 0) reached.imagesSaved++;
        const rev = res.json<{ bodyRev: number }>().bodyRev;
        run.accepted.push({ page: pages[o.page]!, rev, saveId, marker });
        run.revs[o.page] = Math.max(run.revs[o.page]!, rev);
      } else if (res.statusCode === 409 && res.json<{ error: string }>().error === "page_changed") {
        run.revs[o.page] = Math.max(run.revs[o.page]!, res.json<{ bodyRev: number }>().bodyRev);
      }
      return res;
    }
    case "cover": {
      // A move sends the stored cover's image at a new point, and a pick from the body one of the body's images, each read
      // as the owner when the request goes, so the run's own order decides what they name. A move or a removal goes to the
      // first page from the one drawn that has a cover then, so most of them meet one.
      const covered = await Promise.all(pages.map(coverOf));
      const n = o.what === "move" || o.what === "remove" ? ([0, 1, 2, 3].map((k) => (o.page + k) % PAGES).find((k) => covered[k] !== null) ?? o.page) : o.page;
      const stored = covered[n] ?? null;
      const inBody = (await owner.query<{ asset_id: string }>("select asset_id from asset_uses where page_id = $1 and part = 'body' order by asset_id", [pages[n]!])).rows.map((r) => r.asset_id);
      const picked = o.what === "move" && stored !== null ? stored : o.what === "body" && inBody.length > 0 ? inBody[o.image % inBody.length]! : run.images[o.image]!;
      const description = o.described ? `Cover été ${randomUUID().slice(0, 4)}` : "";
      const res = await inject(by(o.who, n), "POST", `${at(n)}/cover`, { cover: o.what === "remove" ? null : { image: picked, x: o.x / 10_000, y: 0.5, description } });
      if (res.statusCode === 400 && res.json<{ error: string }>().error === "image_refused") reached.coverRefused++;
      if (res.statusCode === 200) {
        if (o.what === "remove") reached.coverRemoved += stored === null ? 0 : 1;
        else if (o.what === "move" && stored !== null) reached.coverMoved++;
        else if (o.what === "body" && inBody.length > 0) reached.coverFromBody++;
        else reached.coverSet++;
      }
      return res;
    }
    case "trashRestore": {
      const covered = (await coverOf(pages[o.page]!)) !== null;
      const trashed = await inject(by(o.who, o.page), "DELETE", at(o.page));
      const restored = await inject(by(o.who, o.page), "POST", `${at(o.page)}/restore`, {});
      if (covered && trashed.statusCode === 204 && restored.statusCode === 200) reached.coverTrashedAndRestored++;
      return trashed.statusCode >= 500 ? trashed : restored;
    }
    case "duplicate": {
      const res = await inject(by(o.who, o.page), "POST", `${at(o.page)}/duplicate`, {});
      if (res.statusCode === 201) {
        reached.duplicated++;
        if ((await coverOf(res.json<{ page: Page }>().page.id)) !== null) reached.coverCopied++;
      }
      return res;
    }
    case "sweep": {
      // Two days on, every image no page uses is due, and the sweep deletes it, then its mover moves the files.
      await owner.query("update assets set unused_since = now() - interval '49 hours' where campaign_id = $1 and unused_since is not null", [campaign]);
      const cleanup = imageCleanup(pool);
      await cleanup.sweep(campaign);
      // As the hourly run moves them, each failure logged, since a move may fail while another step empties the trash, and the next run moves it.
      await cleanup.afterDeletion([campaign]);
      return null;
    }
    case "hourly":
      // Three days on with the disk short, so the trash empties early and its days pass their 48 hours.
      await imageCleanup(pool, { ahead: 3 * 24 * HOUR, short: true }).hourly();
      return null;
    case "orphans":
      // 25 hours on, every file is old enough for the orphan sweep, which takes those no row names.
      await imageCleanup(pool, { ahead: ORPHAN_AGE_MS + HOUR }).orphans();
      return null;
    case "title":
      return inject(by(o.who, o.page), "POST", `${at(o.page)}/properties`, { title: `Title ${randomUUID().slice(0, 4)}` });
    case "location":
      return inject(by(o.who, o.page), "POST", `${at(o.page)}/properties`, { fields: { location: [{ pageId: pages[o.target]! }] } });
    case "trash":
      return inject(by(o.who, o.page), "DELETE", at(o.page));
    case "restore":
      return inject(by(o.who, o.page), "POST", `${at(o.page)}/restore`, {});
    case "deleteNow": {
      // Delete page first, as the trash's own step follows it, so Delete now meets a page in the trash.
      const covered = (await coverOf(pages[o.page]!)) !== null;
      await inject(by(o.who, o.page), "DELETE", at(o.page));
      const res = await inject(by(o.who, o.page), "DELETE", `/api/campaigns/${campaign}/trash/${pages[o.page]!}`);
      if (covered && res.statusCode === 204) reached.coverDeletedForGood++;
      return res;
    }
    case "age": {
      const long = new Date(Date.now() - 31 * DAY);
      // A page not in the trash goes there too, as by a former member, so the purge has pages to delete.
      if (o.what === "trash") await owner.query("update pages set trashed_at = $2 where id = $1", [pages[o.page]!, long]);
      else if (o.what === "detach") await owner.query("update page_links set detached_at = $2 where source_page_id = $1 and detached_at is not null", [pages[o.page]!, long]);
      else await owner.query("update page_owner_departures set departed_at = $2 where campaign_id = $1", [campaign, long]);
      if (o.purge) await purged(pool, campaign);
      return null;
    }
    case "purge":
      await purged(pool, campaign);
      return null;
    case "role":
      return inject(who[0]!, "POST", `/api/campaigns/${campaign}/members/${who[o.target]!.id}/role`, { role: o.role });
    case "remove":
      return inject(who[0]!, "DELETE", `/api/campaigns/${campaign}/members/${who[o.target]!.id}`, { endSharedInvites: false });
    case "leave":
      return inject(who[o.who]!, "POST", `/api/campaigns/${campaign}/leave`, o.box ? { deletePrivatePages: true } : {});
    case "free": {
      const { rows } = await owner.query<{ id: string }>("select id from page_owner_departures where campaign_id = $1 and freed_at is null order by id limit 1", [campaign]);
      return inject(who[0]!, "DELETE", `/api/campaigns/${campaign}/held-seats/${rows[0]?.id ?? randomUUID()}`);
    }
    case "deleteAccount":
      return inject(who[o.who]!, "DELETE", "/api/account", { password: PASSWORD });
    case "archive":
    case "reopen":
      return inject(who[0]!, "POST", `/api/campaigns/${campaign}/${o.kind}`, {});
    case "deleteCampaign":
      return inject(who[0]!, "DELETE", `/api/campaigns/${campaign}`, { name: run.name });
    case "check":
      run.problems.push(...(await countProblems(campaign)), ...(await imageProblems(campaign)));
      return null;
  }
}

/** A page's cover's image as the owner reads its row, or null. */
async function coverOf(page: string): Promise<string | null> {
  const { rows } = await owner.query<{ asset_id: string }>("select asset_id from asset_uses where page_id = $1 and part = 'cover'", [page]);
  return rows[0]?.asset_id ?? null;
}

/** The cleanup's purge, as one app instance runs it, counting the pages with a cover it deleted for good. */
async function purged(pool: pg.Pool, campaign: string): Promise<void> {
  const covered = async () =>
    new Set((await owner.query<{ page_id: string }>("select page_id from asset_uses where campaign_id = $1 and part = 'cover'", [campaign])).rows.map((r) => r.page_id));
  const before = await covered();
  await purgePages(pool, { info: () => undefined, warn: () => undefined });
  const after = await covered();
  const { rows } = await owner.query<{ id: string }>("select id from pages where id = any($1::uuid[])", [[...before]]);
  const left = new Set(rows.map((r) => r.id));
  // A cover gone with its page, not one a cover route removed meanwhile.
  reached.coverDeletedForGood += [...before].filter((page) => !left.has(page) && !after.has(page)).length;
}

/**
 * **Counts hold**, read in one statement as the owner, so it sees one
 * committed state: each page whose `text_bytes` is not `hoard_page_bytes()`,
 * each `page_bytes` row that is not the sum of its audience's pages, and
 * each audience whose pages count bytes with no row to hold them.
 */
async function countProblems(campaign: string): Promise<string[]> {
  const { rows } = await owner.query<{ problem: string }>(
    `select 'page ' || p.id || ' stores ' || p.text_bytes || ' but counts ' || hoard_page_bytes(p.id) as problem
       from pages p where p.campaign_id = $1 and p.text_bytes is distinct from hoard_page_bytes(p.id)
     union all
     select 'page_bytes of ' || coalesce(b.owner_id::text, 'the DMs') || ' holds ' || b.bytes || ' but its pages count '
            || coalesce((select sum(p.text_bytes) from pages p where p.campaign_id = b.campaign_id and p.owner_id is not distinct from b.owner_id), 0)
       from page_bytes b where b.campaign_id = $1
        and b.bytes <> coalesce((select sum(p.text_bytes) from pages p where p.campaign_id = b.campaign_id and p.owner_id is not distinct from b.owner_id), 0)
     union all
     select 'no page_bytes row for ' || coalesce(s.owner_id::text, 'the DMs') || ', whose pages count ' || s.bytes
       from (select p.owner_id, sum(p.text_bytes) as bytes from pages p where p.campaign_id = $1 group by p.owner_id) s
      where s.bytes <> 0 and not exists (select 1 from page_bytes b where b.campaign_id = $1 and b.owner_id is not distinct from s.owner_id)`,
    [campaign],
  );
  return rows.map((r) => r.problem);
}

/**
 * **Uses follow the bodies**, of part `body`, **images count their uses**
 * of both parts, **no use joins two budgets**, **a page holds at most one
 * cover** and **a cover's image is of its page's budget**, with each
 * budget's `image_bytes`, read in one statement as the owner.
 */
async function imageProblems(campaign: string): Promise<string[]> {
  const { rows } = await owner.query<{ problem: string }>(
    `select 'page ' || p.id || ' holds images {' || array_to_string(b.ids, ',') || '} but uses {' || array_to_string(u.ids, ',') || '}' as problem
       from pages p
       left join lateral (select array_agg(distinct x #>> '{}' order by x #>> '{}') as ids
                            from jsonb_path_query(p.body, 'strict $.** ? (@.type == "image").attrs.asset') x) b on true
       left join lateral (select array_agg(n.asset_id::text order by n.asset_id::text) as ids from asset_uses n where n.page_id = p.id and n.part = 'body') u on true
      where p.campaign_id = $1 and coalesce(b.ids, '{}'::text[]) is distinct from coalesce(u.ids, '{}'::text[])
     union all
     select 'image ' || a.id || ' counts ' || a.uses || ' uses, has ' || r.n || ', unused since ' || coalesce(a.unused_since::text, 'never')
       from assets a cross join lateral (select count(*)::int as n from asset_uses n where n.asset_id = a.id) r
      where a.campaign_id = $1 and (a.uses <> r.n or (a.unused_since is not null) <> (r.n = 0))
     union all
     select 'a use of ' || n.asset_id || ' on page ' || n.page_id || ' joins two budgets'
       from asset_uses n join pages p on p.id = n.page_id join assets a on a.id = n.asset_id
      where n.campaign_id = $1 and n.part = 'body' and p.owner_id is distinct from a.owner_id
     union all
     select 'page ' || n.page_id || ' holds ' || count(*) || ' covers'
       from asset_uses n where n.campaign_id = $1 and n.part = 'cover' group by n.page_id having count(*) > 1
     union all
     select 'the cover of page ' || n.page_id || ' is image ' || n.asset_id || ' of another budget'
       from asset_uses n join pages p on p.id = n.page_id join assets a on a.id = n.asset_id
      where n.campaign_id = $1 and n.part = 'cover' and p.owner_id is distinct from a.owner_id
     union all
     select 'image_bytes of ' || coalesce(b.owner_id::text, 'the DMs') || ' holds ' || b.bytes || ' but its images count ' || s.sum
       from image_bytes b cross join lateral (select coalesce(sum(a.bytes), 0) as sum from assets a where a.campaign_id = b.campaign_id and a.owner_id is not distinct from b.owner_id) s
      where b.campaign_id = $1 and b.bytes <> s.sum`,
    [campaign],
  );
  return rows.map((r) => r.problem);
}

/** **A 200 is the stored body** and **one revision per accepted save**, for each page of the run still there. */
async function saveProblems(accepted: readonly Accepted[], pages: readonly string[]): Promise<string[]> {
  const problems: string[] = [];
  const { rows } = await owner.query<{ id: string; body: string; body_rev: number }>("select id, body::text as body, body_rev from pages where id = any($1::uuid[])", [pages]);
  for (const id of pages) {
    const mine = accepted.filter((a) => a.page === id);
    const byRev = new Map<number, Accepted>();
    for (const a of mine) {
      const seen = byRev.get(a.rev);
      if (seen && seen.saveId !== a.saveId) problems.push(`page ${id} accepted two saves at revision ${a.rev}`);
      byRev.set(a.rev, a);
    }
    const row = rows.find((r) => r.id === id);
    if (!row) continue;
    const saves = new Set(mine.map((a) => a.saveId)).size;
    if (row.body_rev !== saves) problems.push(`page ${id} is at revision ${row.body_rev} after ${saves} accepted saves`);
    const last = [...mine].sort((a, b) => b.rev - a.rev)[0];
    if (last && !row.body.includes(last.marker)) problems.push(`page ${id} does not store the body its revision ${last.rev} save was answered for`);
  }
  return problems;
}

/** **Every attached link is in its body**: attached body link rows of the campaign whose handle their source's body does not hold. */
async function linkProblems(campaign: string): Promise<string[]> {
  const { rows } = await owner.query<{ id: string; source: string }>(
    `select l.id, l.source_page_id as source from page_links l join pages p on p.id = l.source_page_id
      where l.campaign_id = $1 and l.source_part = 'body' and l.detached_at is null and position(l.id::text in p.body::text) = 0`,
    [campaign],
  );
  return rows.map((r) => `attached link ${r.id} of page ${r.source} is not in its body`);
}

/** The pages of `ids` that `account` cannot read outside the trash in `campaign`, by section 2's R, as the owner reads the rows. */
async function unreadable(campaign: string, account: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await owner.query<{ id: string }>(
    `select p.id from pages p join campaign_members m on m.campaign_id = p.campaign_id and m.account_id = $2
      where p.id = any($3::uuid[]) and p.campaign_id = $1 and p.trashed_at is null
        and ((p.audience = 'dms' and m.role = 'dm') or (p.audience = 'author' and p.owner_id = $2))`,
    [campaign, account, ids],
  );
  const ok = new Set(rows.map((r) => r.id));
  return ids.filter((id) => !ok.has(id));
}

/** **Link maps and Linked from name only readable pages outside the trash**, for every member and every page they read. */
async function projectionProblems(campaign: string, pool: pg.Pool): Promise<string[]> {
  const problems: string[] = [];
  const { rows: members } = await owner.query<{ account_id: string }>("select account_id from campaign_members where campaign_id = $1", [campaign]);
  const { rows: pageRows } = await owner.query<{ id: string }>("select id from pages where campaign_id = $1", [campaign]);
  for (const { account_id: account } of members) {
    const named = await withScope(pool, { account, campaign }, async (tx) => {
      const ids: string[] = [];
      for (const { id } of pageRows) {
        for (const target of Object.values(await projectLinks(tx, campaign, id))) ids.push(target.pageId);
        for (const row of (await projectLinkedFrom(tx, campaign, id))?.links ?? []) ids.push(row.pageId);
      }
      return ids;
    });
    for (const id of await unreadable(campaign, account, [...new Set(named)])) problems.push(`account ${account} was shown page ${id}`);
  }
  return problems;
}

/** A page's first cover, through the route as its maker, and an image in its body through a save the run counts as accepted. */
async function start(run: Run, n: number, coverImage: string, bodyImage: string): Promise<void> {
  const maker = run.who[run.makers[n]!]!;
  const inject = (url: string, body: unknown) =>
    apps[0]!.inject({
      method: "POST",
      url,
      remoteAddress: freshIp(),
      headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${maker.cookie}`, [PAGE_SESSION_HEADER]: maker.session },
      payload: JSON.stringify(body),
    });
  const at = `/api/campaigns/${run.campaign}/pages/${run.pages[n]!}`;
  const saveId = randomUUID();
  const marker = `m${saveId.slice(0, 8)}`;
  const saved = await inject(`${at}/body`, { baseRev: 0, saveId, doc: bodyOf(marker, null, [bodyImage]).doc, newLinks: {} });
  assert.equal(saved.statusCode, 200, saved.body);
  run.accepted.push({ page: run.pages[n]!, rev: 1, saveId, marker });
  run.revs[n] = 1;
  const covered = await inject(`${at}/cover`, { cover: { image: coverImage, x: 0.5, y: 0.5, description: "First cover" } });
  assert.equal(covered.statusCode, 200, covered.body);
}

test("body saves, properties, covers, the trash, the purge, departures, seats, account and campaign deletions and archives sent at once through two app instances keep the saves' invariants", async () => {
  await fc.assert(
    // Up to 18 requests a run, 14 before covers, so the saves keep their share of a run beside the cover steps.
    fc.asyncProperty(setup, fc.array(request, { minLength: 4, maxLength: 18 }), async (made, requests) => {
      const who = await people();
      const name = `Saves ${randomUUID().slice(0, 8)}`;
      const roles: Role[] = ["dm", made.one, "player", made.three];
      const campaign = await seedCampaign(
        owner,
        roles.map((r, i) => [who[i]!.id, r] as const),
        { name },
      );
      // Two DM pages, a Player's only-me page and person 1's, a DM page or an only-me page by its role. Places take no Location.
      const pages = [
        await makePage(apps[0]!, who[0]!, campaign, "person", "Mira"),
        await makePage(apps[0]!, who[0]!, campaign, "place", "Saltmere"),
        await makePage(apps[1]!, who[2]!, campaign, "person", "Corin"),
        await makePage(apps[1]!, who[1]!, campaign, "place", "Vel"),
      ];
      const images = [
        await insertImage(owner, { campaign, createdBy: who[0]!.id }),
        await insertImage(owner, { campaign, createdBy: who[0]!.id }),
        await insertImage(owner, { campaign, owner: who[1]!.id }),
        await insertImage(owner, { campaign, owner: who[2]!.id }),
      ];
      for (const image of images) placeFiles(campaign, image);
      // A file no row names, as an upload whose row never committed leaves, for the orphan sweep.
      placeFiles(campaign, randomUUID());
      const run: Run = { who, campaign, name, pages, makers: [0, 0, 2, 1], images, revs: pages.map(() => 0), accepted: [], problems: [] };
      // Covers from the start, the DMs' first image on the first DM page, whose body holds the second, and person 2's own
      // image on her page, whose body holds it too, so trash, Restore, Delete now, Duplicate and a pick from the body meet
      // pages with covers and body images in most runs.
      await start(run, 0, images[0]!, images[1]!);
      await start(run, 2, images[3]!, images[3]!);
      const answers = await Promise.all(
        requests.map(async (r) => {
          await delay(r.wait);
          const res = await send(r.op, apps[r.app]!, pools[r.app]!, run);
          run.problems.push(...(await fileProblems(campaign)).map((p) => `after ${r.op.kind}: ${p}`));
          return res;
        }),
      );
      await Promise.all(apps.map((a) => imageCleanupOf(a).settled()));
      for (const [i, res] of answers.entries()) {
        if (res === null) continue;
        assert.ok([200, 201, 204, 400, 401, 403, 404, 409, 429].includes(res.statusCode), `${requests[i]!.op.kind}: ${res.statusCode} ${res.body}`);
      }
      // Counts hold after every commit, while the requests ran and after them.
      assert.deepEqual(run.problems, [], "counts while the requests ran");
      assert.deepEqual(await countProblems(campaign), [], "counts after them");
      assert.deepEqual(await imageProblems(campaign), [], "images after them");
      assert.deepEqual(await saveProblems(run.accepted, pages), []);
      assert.deepEqual(await linkProblems(campaign), []);
      assert.deepEqual(await projectionProblems(campaign, pools[0]!), []);
      // Everything the purge can take is made due, so the last purge deletes trashed pages, detached links and
      // departed owners' pages in every run, and the counts still hold after it.
      const long = new Date(Date.now() - 31 * DAY);
      await owner.query("update pages set trashed_at = $2 where campaign_id = $1 and trashed_at is not null", [campaign, long]);
      await owner.query("update page_links set detached_at = $2 where campaign_id = $1 and detached_at is not null", [campaign, long]);
      await owner.query("update page_owner_departures set departed_at = $2 where campaign_id = $1", [campaign, long]);
      await purgePages(pools[1]!, { info: () => undefined, warn: () => undefined });
      assert.deepEqual(await countProblems(campaign), [], "counts after a last purge");
      await owner.query("update assets set unused_since = now() - interval '49 hours' where campaign_id = $1 and unused_since is not null", [campaign]);
      const last = imageCleanup(pools[1]!, { log: quietLog });
      await last.sweep(campaign);
      await last.move(campaign);
      assert.deepEqual(await imageProblems(campaign), [], "images after a last purge and sweep");
      assert.deepEqual(await linkProblems(campaign), []);
      assert.deepEqual(await fileProblems(campaign), [], "files after a last purge, sweep and mover");
      // Three days on, so a file an earlier orphan sweep set 25 hours ahead with a move that failed is old enough too.
      await imageCleanup(pools[0]!, { ahead: 3 * 24 * HOUR, log: quietLog }).orphans();
      assert.deepEqual(await fileProblems(campaign), [], "files after an orphan sweep");
      assert.deepEqual(await strayFiles(campaign), [], "and no file is left that no row names");
    }),
    { seed, numRuns: runs ?? 60 },
  );
  for (const [path, count] of Object.entries(reached)) assert.ok(count > 0, `no run reached ${path}`);
});

test("each invariant's check finds a planted fault", async () => {
  const who = await people();
  const campaign = await seedCampaign(owner, [
    [who[0]!.id, "dm"],
    [who[1]!.id, "player"],
  ]);
  const dmPage = await makePage(apps[0]!, who[0]!, campaign, "person", "Mira");
  const playerPage = await makePage(apps[0]!, who[1]!, campaign, "person", "Corin");
  assert.deepEqual(await countProblems(campaign), []);
  assert.deepEqual(await saveProblems([], [dmPage]), []);
  assert.deepEqual(await linkProblems(campaign), []);
  assert.deepEqual(await projectionProblems(campaign, pools[0]!), []);
  assert.deepEqual(await imageProblems(campaign), []);

  // Files: a row's file moved to the trash, as a mover or orphan sweep that took a live file would, then one gone, and
  // a file no row names, each planted and put right after.
  const filed = placeFiles(campaign, await insertImage(owner, { campaign, createdBy: who[0]!.id }));
  assert.deepEqual(await fileProblems(campaign), []);
  assert.deepEqual(await strayFiles(campaign), []);
  const here = storedImagePaths(imageDir, filed);
  const there = trashedImagePaths(imageDir, "2026-12-12", filed);
  mkdirSync(dirname(there.small), { recursive: true });
  renameSync(here.small, there.small);
  assert.deepEqual(await fileProblems(campaign), [`image ${filed.id} has no ${basename(here.small)} in its place`, `image ${filed.id}'s ${basename(here.small)} is in the trash`], "a live file moved to the trash");
  renameSync(there.small, here.small);
  rmSync(here.phone!);
  assert.deepEqual(await fileProblems(campaign), [`image ${filed.id} has no ${basename(here.phone!)} in its place`], "a live file gone");
  writeFileSync(here.phone!, "x");
  assert.deepEqual(await fileProblems(campaign), []);
  placeFiles(campaign, randomUUID());
  assert.equal((await strayFiles(campaign)).length, 3, "a file no row names");
  rmSync(campaignFolder(imageDir, campaign), { recursive: true });
  assert.deepEqual(await fileProblems(campaign), [`image ${filed.id} has no ${basename(here.full)} in its place`, `image ${filed.id} has no ${basename(here.phone!)} in its place`, `image ${filed.id} has no ${basename(here.small)} in its place`]);
  await owner.query("delete from assets where id = $1", [filed.id]);
  assert.deepEqual(await fileProblems(campaign), []);

  // Images: a use the body does not hold, a body image with no use, uses off by one, a use joining two budgets and a
  // budget's bytes off by one, each planted as the owner and put right after. The table's own check keeps unused_since
  // set exactly when uses is 0, so that half of the invariant cannot be planted.
  const image = await insertImage(owner, { campaign, createdBy: who[0]!.id });
  const theirs = await insertImage(owner, { campaign, owner: who[1]!.id });
  const bodyWith = (ids: string[]) => owner.query("update pages set body = $2::jsonb where id = $1", [dmPage, JSON.stringify(bodyOf("m", null, ids).doc)]);
  await insertUse(owner, campaign, dmPage, image);
  assert.equal((await imageProblems(campaign)).length, 1, "a use the body does not hold");
  await bodyWith([image, image]);
  assert.deepEqual(await imageProblems(campaign), [], "one image held twice is one use");
  await bodyWith([image, theirs]);
  assert.equal((await imageProblems(campaign)).length, 1, "a body image with no use");
  await bodyWith([image]);
  await owner.query("update assets set uses = uses + 1 where id = $1", [image]);
  assert.equal((await imageProblems(campaign)).length, 1, "uses off by one");
  await owner.query("update assets set uses = uses - 1 where id = $1", [image]);
  // The owner passes by the policy that refuses the app such a use.
  await insertUse(owner, campaign, dmPage, theirs);
  await bodyWith([image, theirs]);
  assert.ok((await imageProblems(campaign)).some((p) => p.includes("joins two budgets")), "a use joining two budgets");
  await owner.query("delete from asset_uses where asset_id = $1", [theirs]);
  await bodyWith([image]);
  await owner.query("update image_bytes set bytes = bytes + 1 where campaign_id = $1 and owner_id is null", [campaign]);
  assert.equal((await imageProblems(campaign)).length, 1, "image_bytes off by one");
  await owner.query("update image_bytes set bytes = bytes - 1 where campaign_id = $1 and owner_id is null", [campaign]);
  assert.deepEqual(await imageProblems(campaign), []);
  await owner.query("delete from asset_uses where asset_id = $1", [image]);
  await bodyWith([]);
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [dmPage]);
  assert.deepEqual(await countProblems(campaign), []);

  // Covers (docs/design/m4b-covers.md, section 6): a cover the body does not hold is no body's problem, and with the same
  // image in the body too its image counts both uses. A cover inserted with the page's bytes left as they were, a
  // second cover, which only the unique index refuses, and another budget's cover, each planted and put right after.
  const coverRow = (page: string, asset: string) =>
    owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, 5000, 5000, 'Planted')", [campaign, page, asset]);
  await coverRow(dmPage, image);
  assert.equal((await countProblems(campaign)).length, 1, "a page whose text_bytes leaves out its cover's bytes");
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [dmPage]);
  assert.deepEqual(await countProblems(campaign), []);
  assert.deepEqual(await imageProblems(campaign), [], "a cover the body does not hold");
  await bodyWith([image]);
  await insertUse(owner, campaign, dmPage, image);
  assert.deepEqual(await imageProblems(campaign), [], "an image in the body and the cover counts two uses");
  await owner.query("delete from asset_uses where page_id = $1 and part = 'body'", [dmPage]);
  await bodyWith([]);
  // The unique index keeps a second cover out even for the owner, so the check is shown biting with it dropped for a moment.
  const second = await insertImage(owner, { campaign, createdBy: who[0]!.id });
  await owner.query("drop index asset_uses_cover");
  try {
    await coverRow(dmPage, second);
    assert.deepEqual(await imageProblems(campaign), [`page ${dmPage} holds 2 covers`], "a page with two covers");
    await owner.query("delete from asset_uses where page_id = $1 and asset_id = $2", [dmPage, second]);
  } finally {
    await owner.query("create unique index if not exists asset_uses_cover on asset_uses (page_id) where part = 'cover'");
  }
  await owner.query("delete from asset_uses where page_id = $1 and part = 'cover'", [dmPage]);
  // The owner passes by the policy that refuses the app another budget's cover.
  await coverRow(dmPage, theirs);
  assert.deepEqual(await imageProblems(campaign), [`the cover of page ${dmPage} is image ${theirs} of another budget`], "another budget's cover");
  await owner.query("delete from asset_uses where page_id = $1 and part = 'cover'", [dmPage]);
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [dmPage]);
  assert.deepEqual(await imageProblems(campaign), []);
  assert.deepEqual(await countProblems(campaign), []);

  // Counts: a page's stored bytes off by one, then a page_bytes row off by one, then a row missing.
  await owner.query("update pages set text_bytes = text_bytes + 1 where id = $1", [dmPage]);
  assert.equal((await countProblems(campaign)).length, 1, "a page's text_bytes");
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [dmPage]);
  await owner.query("update page_bytes set bytes = bytes + 1 where campaign_id = $1 and owner_id is null", [campaign]);
  assert.equal((await countProblems(campaign)).length, 1, "a page_bytes row");
  await owner.query("delete from page_bytes where campaign_id = $1 and owner_id is null", [campaign]);
  assert.equal((await countProblems(campaign)).length, 1, "a missing page_bytes row");

  // Saves: an accepted save whose body is not stored, one more accepted save than the revision, and two at one revision.
  const marker = "never-stored";
  assert.equal((await saveProblems([{ page: dmPage, rev: 0, saveId: randomUUID(), marker }], [dmPage])).length, 2, "a revision not raised, and its body not stored");
  const twice = [
    { page: dmPage, rev: 1, saveId: randomUUID(), marker },
    { page: dmPage, rev: 1, saveId: randomUUID(), marker },
  ];
  assert.ok((await saveProblems(twice, [dmPage])).some((p) => p.includes("two saves at revision 1")));

  // Links: an attached body link row whose handle the body does not hold.
  await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)", [dmPage, randomUUID(), campaign, dmPage]);
  assert.equal((await linkProblems(campaign)).length, 1);

  // Projection: a trashed page, and one the account cannot read, named to it.
  await owner.query("update pages set trashed_at = now() where id = $1", [dmPage]);
  assert.deepEqual(await unreadable(campaign, who[0]!.id, [dmPage, playerPage]), [dmPage, playerPage]);
  await owner.query("update pages set trashed_at = null where id = $1", [dmPage]);
  assert.deepEqual(await unreadable(campaign, who[0]!.id, [dmPage]), []);
});
