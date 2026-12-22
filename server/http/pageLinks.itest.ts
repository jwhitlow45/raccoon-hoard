import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import type { SaveBodyAnswer } from "#shared/editor/save.ts";
import { PAGE_SESSION_HEADER, SENTENCE_MAX_BYTES, type LinkedFromAnswer, type MatchRow, type Page, type PagePreview, type PageProperties } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import type { DiskStats } from "../disk.ts";
import { freshIp, insertAccount, ownerPool, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LINKED_FROM_SQL } from "../pages/project.ts";
import { LogCapture } from "../testing.ts";

/**
 * Links, mentions, stubs, Linked from and previews through their routes
 * (docs/design/m3-pages.md, sections 4, 5.3, 5.5, 5.7, 5.8 and 6, and
 * section 12's rows as far as commit 5 reaches: the Saves row's link
 * clauses, Handles, Links, Menu and stubs, Linked from, Types and fields
 * for pages fields, and Every route every role, Personal data, Logs and
 * CSRF for the new routes). Every request runs as the app's own role, and
 * the campaigns, members and seeded rows are made as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let lowDisk: FastifyInstance;
let lowDiskStatements: string[];
/** An app whose pool runs a test's interference once, just before the statement it names. */
let hooked: FastifyInstance;
let hook: { match: RegExp; run: (values: unknown[]) => Promise<void> } | null = null;
const log = new LogCapture();
const canaries: string[] = [];
const addresses: string[] = [];
const answers: string[] = [];

function config(url: string) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: url, DATABASE_APP_ROLE: TEST_APP_ROLE });
}

/** A pool that runs the pending hook once, as the owner would, right before the first statement it matches. */
function hookedPool(base: pg.Pool): pg.Pool {
  const wrap = <T extends { query: (text: string, values?: unknown[]) => Promise<unknown> }>(target: T) =>
    new Proxy(target, {
      get(t, prop) {
        if (prop === "query") {
          return async (text: string, values?: unknown[]) => {
            const pending = hook;
            if (pending && pending.match.test(text)) {
              hook = null;
              await pending.run(values ?? []);
            }
            return t.query(text, values);
          };
        }
        const value = Reflect.get(t, prop, t) as unknown;
        return typeof value === "function" ? value.bind(t) : value;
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

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: config(db.url), pool, log, dist: null });
  lowDiskStatements = [];
  const short: DiskStats = { bavail: 1_048_576, bsize: 1_024 };
  lowDisk = await buildApp({ config: config(db.url), pool: recordingPool(pool, lowDiskStatements), log, dist: null, measureDisk: async () => short });
  hooked = await buildApp({ config: config(db.url), pool: hookedPool(pool), log, dist: null });
});

after(async () => {
  for (const a of [app, lowDisk, hooked]) await a?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string };
type Role = "dm" | "player" | "viewer";

async function member(on: pg.Pool = pool): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(on, { email, displayName });
  const store = new SessionStore(on, { name: "hoard", secure: false });
  const row = await withTx(on, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(email, displayName, row.token);
  addresses.push(email);
  return { id, cookie: row.token, session: row.id };
}

async function seeded(members: Array<[Who, Role]>, on: pg.Pool = owner): Promise<string> {
  const id = randomUUID();
  await on.query("insert into campaigns (id, name, created_by) values ($1, $2, $3)", [id, `Campaign ${id.slice(0, 8)}`, members[0]?.[0].id ?? null]);
  for (const [who, role] of members) await on.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

/** Text no other test uses, planted in the log check. */
function canary(prefix = "Canary"): string {
  const text = `${prefix} ${randomUUID().slice(0, 8)}`;
  canaries.push(text);
  return text;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  const all = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}), ...headers };
  const res = await on.inject({ method, url, remoteAddress: freshIp(), headers: all, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  answers.push(res.body);
  return res;
}

async function made(who: Who, campaign: string, type = "person", title = canary("Canary page"), on: FastifyInstance = app): Promise<Page> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages`, who, { type, title }, on);
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page;
}

const read = async (who: Who, campaign: string, page: string): Promise<Page> => {
  const res = await call("GET", `/api/campaigns/${campaign}/pages/${page}`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ page: Page }>().page;
};
const properties = (who: Who | null, campaign: string, page: string, body: unknown, on: FastifyInstance = app) => call("POST", `/api/campaigns/${campaign}/pages/${page}/properties`, who, body, on);
const match = (who: Who | null, campaign: string, body: unknown, on: FastifyInstance = app, headers: Record<string, string> = {}) => call("POST", `/api/campaigns/${campaign}/pages/match`, who, body, on, headers);
const preview = (who: Who | null, campaign: string, page: string) => call("GET", `/api/campaigns/${campaign}/pages/${page}/preview`, who);
const linkedFrom = (who: Who | null, campaign: string, page: string) => call("GET", `/api/campaigns/${campaign}/pages/${page}/linked-from`, who);

type Save = { baseRev: number; saveId: string; doc: unknown; newLinks: Record<string, string> };
const newSave = (baseRev: number, doc: unknown, newLinks: Record<string, string> = {}): Save => ({ baseRev, saveId: randomUUID(), doc, newLinks });
const save = (who: Who, campaign: string, page: string, input: Save, on: FastifyInstance = app) => call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, input, on);

const text = (t: string, marks?: unknown[]) => (marks ? { type: "text", text: t, marks } : { type: "text", text: t });
const mention = (link: string, t: string) => ({ type: "pageMention", attrs: { link, text: t } });
const pageLink = (link: string) => [{ type: "pageLink", attrs: { link } }];
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]) => ({ type: "doc", content });

/** A body of one paragraph naming each handle, the even ones as mentions and the odd ones as page links. */
function linking(...handles: string[]): unknown {
  return doc(paragraph(text(`${canary("Canary sentence")} `), ...handles.flatMap((h, i) => [i % 2 === 0 ? mention(h, "Mira") : text("the harbor", pageLink(h)), text(` and ${i}. `)])));
}

/** The page's link rows as the owner reads them, past the policies. */
async function linkRows(page: string): Promise<Array<{ id: string; source_part: string; target_page_id: string | null; sentence: string; sentence_at: number; sentence_len: number; detached: boolean }>> {
  return (
    await owner.query("select id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at is not null as detached from page_links where source_page_id = $1 order by id", [page])
  ).rows;
}

async function bodyRev(page: string): Promise<number> {
  return (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [page])).rows[0]!.body_rev;
}

/** That every page of the campaign counts what `hoard_page_bytes()` gives it, and each `page_bytes` row the sum of its audience's. */
async function bytesHold(campaign: string): Promise<void> {
  const pages = await owner.query<{ id: string; text_bytes: number; counted: number }>("select id, text_bytes, hoard_page_bytes(id) as counted from pages where campaign_id = $1", [campaign]);
  for (const row of pages.rows) assert.equal(row.text_bytes, row.counted, `page ${row.id}`);
  const { rows } = await owner.query<{ owner_id: string | null; bytes: string; sum: string }>(
    `select b.owner_id, b.bytes::text, coalesce((select sum(p.text_bytes) from pages p where p.campaign_id = b.campaign_id and p.owner_id is not distinct from b.owner_id), 0)::text as sum
       from page_bytes b where b.campaign_id = $1`,
    [campaign],
  );
  for (const row of rows) assert.equal(row.bytes, row.sum, `page_bytes of ${row.owner_id ?? "the DMs"}`);
}

/** A DM and a Player in a new campaign, with a co-DM and a Viewer. */
async function table(): Promise<{ dm: Who; codm: Who; player: Who; viewer: Who; campaign: string }> {
  const [dm, codm, player, viewer] = [await member(), await member(), await member(), await member()];
  const campaign = await seeded([
    [dm, "dm"],
    [codm, "dm"],
    [player, "player"],
    [viewer, "viewer"],
  ]);
  return { dm, codm, player, viewer, campaign };
}

describe("saving links", () => {
  test("a save with mentions and page links stores a row for each new handle with its sentence, and answers them in the link map", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const [mira, harbor] = [await made(dm, campaign, "person"), await made(dm, campaign, "place")];
    const [a, b] = [randomUUID(), randomUUID()];
    const body = doc(paragraph(text("Mira met "), mention(a, "Mira Vell"), text(" at "), text("the harbor", pageLink(b)), text(".")));
    const res = await save(dm, campaign, page.id, newSave(0, body, { [a]: mira.id, [b]: harbor.id.toUpperCase() }));
    assert.equal(res.statusCode, 200, res.body);
    const answer = res.json<SaveBodyAnswer>();
    assert.deepEqual(answer.links, {
      [a]: { pageId: mira.id, title: mira.title, type: "person", status: null, part: "body", cover: null },
      [b]: { pageId: harbor.id, title: harbor.title, type: "place", status: null, part: "body", cover: null },
    });
    const rows = await linkRows(page.id);
    const byId = new Map(rows.map((r) => [r.id, r]));
    // A mention's text is the server's label, its target's title, whatever the editor sent (D-261206-46).
    const sentence = `Mira met ${mira.title} at the harbor.`;
    assert.deepEqual(byId.get(a), { id: a, source_part: "body", target_page_id: mira.id, sentence, sentence_at: 9, sentence_len: mira.title.length, detached: false });
    assert.deepEqual(byId.get(b), { id: b, source_part: "body", target_page_id: harbor.id, sentence, sentence_at: 13 + mira.title.length, sentence_len: 10, detached: false });
    assert.deepEqual((await read(dm, campaign, page.id)).links, answer.links);
    await bytesHold(campaign);
    // New words around a kept link rewrite its sentence, and words that stay the same leave it as it was.
    const reworded = doc(paragraph(text("Later, "), mention(a, "Mira Vell"), text(" left "), text("the harbor", pageLink(b)), text(".")));
    assert.equal((await save(dm, campaign, page.id, newSave(1, reworded))).statusCode, 200);
    const later = `Later, ${mira.title} left the harbor.`;
    assert.deepEqual((await linkRows(page.id)).map((r) => [r.id, r.sentence, r.sentence_at]).sort(), [[a, later, 7], [b, later, 13 + mira.title.length]].sort());
    await bytesHold(campaign);
  });

  test("a new link to a missing page, one the writer cannot read or another campaign's answers 400 link_refused with its handles, sorted, storing nothing, and a page in the trash links", async () => {
    const { dm, player, campaign } = await table();
    const outsider = await member();
    const other = await seeded([[outsider, "dm"]]);
    const page = await made(dm, campaign);
    const theirs = await made(player, campaign);
    const elsewhere = await made(outsider, other);
    const trashed = await made(dm, campaign);
    await owner.query("update pages set trashed_at = now() where id = $1", [trashed.id]);
    const ok = randomUUID();
    for (const target of [randomUUID(), theirs.id, elsewhere.id]) {
      const bad = randomUUID();
      const res = await save(dm, campaign, page.id, newSave(0, linking(ok, bad), { [ok]: trashed.id, [bad]: target }));
      assert.deepEqual([res.statusCode, res.json()], [400, { error: "link_refused", links: [bad] }]);
      assert.equal(await bodyRev(page.id), 0);
      assert.deepEqual(await linkRows(page.id), []);
    }
    const [x, y] = [randomUUID(), randomUUID()].sort();
    const both = await save(dm, campaign, page.id, newSave(0, linking(y!, x!), { [x!]: theirs.id, [y!]: elsewhere.id }));
    assert.deepEqual(both.json(), { error: "link_refused", links: [x, y] });
    // A link to a page in the trash is kept and allowed (D-261202-16), and reads as text until the page comes back.
    const res = await save(dm, campaign, page.id, newSave(0, linking(ok), { [ok]: trashed.id }));
    assert.deepEqual(res.json(), { bodyRev: 1, links: {}, images: [], labels: { [ok]: trashed.title }, kept: [] });
    assert.equal((await linkRows(page.id))[0]?.target_page_id, trashed.id);
  });

  test("a dead page link stays as it is, a mention with no row is refused, a newLinks entry the body lacks or for a handle with a row is ignored, and a body mention of a field's handle stays a dead link", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const [mira, saltmere, other] = [await made(dm, campaign), await made(dm, campaign, "place"), await made(dm, campaign)];
    assert.equal((await properties(dm, campaign, page.id, { fields: { location: [{ pageId: saltmere.id }] } })).statusCode, 200);
    const fieldRow = (await linkRows(page.id))[0]!;
    const [dead, kept, absent] = [randomUUID(), randomUUID(), randomUUID()];
    // A mention's handle with no row has no label the server could store, so the save is refused, while a page link's
    // stays the dead link it was (M4C1-OPUS-8).
    const rowless = await save(dm, campaign, page.id, newSave(0, linking(dead)));
    assert.deepEqual([rowless.statusCode, rowless.json()], [400, { error: "link_refused", links: [dead] }]);
    const first = await save(dm, campaign, page.id, newSave(0, linking(kept, dead, fieldRow.id), { [kept]: mira.id, [absent]: mira.id, [fieldRow.id]: other.id }));
    assert.equal(first.statusCode, 200, first.body);
    const map = first.json<SaveBodyAnswer>().links;
    assert.deepEqual(Object.keys(map).sort(), [fieldRow.id, kept].sort());
    assert.equal(map[fieldRow.id]?.part, "location", "the field's own entry, which the body never reads as its link");
    const rows = await linkRows(page.id);
    assert.deepEqual(rows.map((r) => r.id).sort(), [fieldRow.id, kept].sort(), "no row for the dead handle, the absent one or a second for the field's");
    assert.deepEqual(rows.find((r) => r.id === fieldRow.id), fieldRow, "the field's row is untouched");
    // A newLinks entry for a handle that already has a row cannot move it.
    assert.equal((await save(dm, campaign, page.id, newSave(1, linking(kept, dead, fieldRow.id), { [kept]: other.id }))).statusCode, 200);
    assert.equal((await linkRows(page.id)).find((r) => r.id === kept)?.target_page_id, mira.id);
    const stored = (await owner.query<{ body: unknown }>("select body from pages where id = $1", [page.id])).rows[0]!.body;
    assert.ok(JSON.stringify(stored).includes(dead), "the dead handle stays in the body");
    await bytesHold(campaign);
  });

  test("a save that drops a handle detaches its row, an undo brings it back, and Keep my version reattaches what another device's save dropped, for a co-DM who cannot read the target too", async () => {
    const [dm, codm, promoted] = [await member(), await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
      [promoted, "player"],
    ]);
    // A Player's only-me page, which no DM reads, then its owner made a DM, who links it from a DM page.
    const secret = await made(promoted, campaign);
    await owner.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [campaign, promoted.id]);
    const page = await made(promoted, campaign);
    const h = randomUUID();
    const withLink = linking(h);
    assert.equal((await save(promoted, campaign, page.id, newSave(0, withLink, { [h]: secret.id }))).statusCode, 200);
    // The co-DM reads the link as text, then deletes it, and the row detaches.
    assert.deepEqual((await read(codm, campaign, page.id)).links, {});
    assert.equal((await save(codm, campaign, page.id, newSave(1, doc(paragraph(text("Gone.")))))).statusCode, 200);
    assert.deepEqual((await linkRows(page.id)).map((r) => [r.id, r.detached, r.sentence, r.target_page_id]), [[h, true, "", secret.id]]);
    await bytesHold(campaign);
    // Undo: the co-DM's editor holds the handle again, with no target to send, and the row comes back with its target.
    const undone = await save(codm, campaign, page.id, newSave(2, withLink));
    assert.deepEqual(undone.json(), { bodyRev: 3, links: {}, images: [], labels: { [h]: secret.title }, kept: [] }, "still text for the co-DM");
    const back = (await linkRows(page.id))[0]!;
    assert.deepEqual([back.detached, back.target_page_id], [false, secret.id]);
    assert.ok(back.sentence.length > 0, "its sentence rebuilt");
    assert.deepEqual(Object.keys((await read(promoted, campaign, page.id)).links), [h], "a link for its owner");
    // Another device drops it, and Keep my version saves the older text from the newer revision.
    assert.equal((await save(dm, campaign, page.id, newSave(3, doc(paragraph(text("Dropped elsewhere.")))))).statusCode, 200);
    assert.equal((await save(codm, campaign, page.id, newSave(3, withLink))).statusCode, 409);
    assert.equal((await save(codm, campaign, page.id, newSave(4, withLink))).statusCode, 200);
    assert.deepEqual((await linkRows(page.id)).map((r) => [r.id, r.detached]), [[h, false]]);
    await bytesHold(campaign);
  });

  test("a page keeps at most 500 detached rows, the oldest going first, and a save counts them as it leaves them", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const target = await made(dm, campaign);
    // 500 rows detached a day apart, oldest first, as the owner seeds them.
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at)
       select $1, gen_random_uuid(), $2, 'body', $3, '', 0, 0, now() - make_interval(days => 600 - g) from generate_series(1, 500) g`,
      [page.id, campaign, target.id],
    );
    const oldest = (await owner.query<{ id: string }>("select id from page_links where source_page_id = $1 order by detached_at limit 2", [page.id])).rows.map((r) => r.id);
    const [a, b] = [randomUUID(), randomUUID()];
    assert.equal((await save(dm, campaign, page.id, newSave(0, linking(a, b), { [a]: target.id, [b]: target.id }))).statusCode, 200);
    assert.equal((await save(dm, campaign, page.id, newSave(1, doc(paragraph(text("None left.")))))).statusCode, 200);
    const { rows } = await owner.query<{ detached: number; gone: number }>(
      "select count(*) filter (where detached_at is not null)::int as detached, (select count(*) from unnest($2::uuid[]) o where not exists (select 1 from page_links where source_page_id = $1 and id = o))::int as gone from page_links where source_page_id = $1",
      [page.id, oldest],
    );
    assert.deepEqual(rows[0], { detached: 500, gone: 2 });
    assert.deepEqual((await linkRows(page.id)).filter((r) => r.id === a || r.id === b).map((r) => r.detached), [true, true]);
    await bytesHold(campaign);
  });

  test("a duplicate handle or a target deleted while the save ran answers 400 link_refused naming only that handle, a reattach whose row went runs the save once more, and none answers 500 or 409", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const [t1, t2] = [await made(dm, campaign), await made(dm, campaign)];
    const [a, b] = [randomUUID(), randomUUID()];
    // Another write takes one of the new handles between the plan and the insert.
    hook = {
      match: /^insert into page_links \(source_page_id, id, campaign_id, source_part, source_secret, target_page_id/,
      run: async (values) => {
        await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'location', $4, '', 0, 0)", [values[1], a, values[0], t1.id]);
      },
    };
    const taken = await save(dm, campaign, page.id, newSave(0, linking(a, b), { [a]: t1.id, [b]: t2.id }), hooked);
    assert.deepEqual([taken.statusCode, taken.json()], [400, { error: "link_refused", links: [a] }]);
    assert.equal(await bodyRev(page.id), 0);
    await owner.query("delete from page_links where source_page_id = $1", [page.id]);
    // A target deleted for good between its read and the insert fails the insert's foreign key.
    hook = { match: /^insert into page_links \(source_page_id, id, campaign_id, source_part, source_secret, target_page_id/, run: async () => void (await owner.query("delete from pages where id = $1", [t1.id])) };
    const gone = await save(dm, campaign, page.id, newSave(0, linking(a, b), { [a]: t1.id, [b]: t2.id }), hooked);
    assert.deepEqual([gone.statusCode, gone.json()], [400, { error: "link_refused", links: [a] }]);
    assert.equal(await bodyRev(page.id), 0);
    // A detached row purged between the plan and the reattach: the save runs again, a page link's handle dead, and a
    // mention's, which then has no row and no label, refused (M4C1-OPUS-8).
    const [c, d] = [randomUUID(), randomUUID()];
    const typed = (h: string) => doc(paragraph(text("At "), text("the harbor", pageLink(h)), text(".")));
    assert.equal((await save(dm, campaign, page.id, newSave(0, typed(c), { [c]: t2.id }))).statusCode, 200);
    assert.equal((await save(dm, campaign, page.id, newSave(1, doc(paragraph(text("Dropped.")))))).statusCode, 200);
    hook = { match: /^update page_links l set detached_at = null/, run: async () => void (await owner.query("delete from page_links where source_page_id = $1 and id = $2", [page.id, c])) };
    const again = await save(dm, campaign, page.id, newSave(2, typed(c)), hooked);
    assert.deepEqual([again.statusCode, again.json()], [200, { bodyRev: 3, links: {}, images: [], labels: {}, kept: [] }]);
    assert.equal(hook, null, "the interference ran");
    assert.deepEqual(await linkRows(page.id), []);
    await bytesHold(campaign);
    assert.equal((await save(dm, campaign, page.id, newSave(3, linking(d), { [d]: t2.id }))).statusCode, 200);
    assert.equal((await save(dm, campaign, page.id, newSave(4, doc(paragraph(text("Dropped again.")))))).statusCode, 200);
    hook = { match: /^update page_links l set detached_at = null/, run: async () => void (await owner.query("delete from page_links where source_page_id = $1 and id = $2", [page.id, d])) };
    const refused = await save(dm, campaign, page.id, newSave(5, linking(d)), hooked);
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "link_refused", links: [d] }]);
    assert.equal(hook, null, "the interference ran");
    assert.equal(await bodyRev(page.id), 5, "nothing stored, the row's own count left to the purge this stands in for");
  });

  test("a batch of new links refused by a write that goes away before each is tried alone saves them all, refusing none (B5-OPUS-08)", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const [t1, t2] = [await made(dm, campaign), await made(dm, campaign)];
    const [a, b] = [randomUUID(), randomUUID()];
    // Another write holds one handle as the batch goes in, and lets it go before the rows go in one at a time.
    hook = {
      match: /^insert into page_links \(source_page_id, id, campaign_id, source_part, source_secret, target_page_id/,
      run: async (values) => {
        await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'location', $4, '', 0, 0)", [values[1], a, values[0], t1.id]);
        hook = { match: /^savepoint new_link$/, run: async () => void (await owner.query("delete from page_links where source_page_id = $1 and id = $2", [page.id, a])) };
      },
    };
    const saved = await save(dm, campaign, page.id, newSave(0, linking(a, b), { [a]: t1.id, [b]: t2.id }), hooked);
    assert.equal(hook, null, "both interferences ran");
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(Object.keys(saved.json<SaveBodyAnswer>().links).sort(), [a, b].sort());
    assert.deepEqual((await linkRows(page.id)).map((r) => [r.id, r.source_part, r.target_page_id]).sort(), [
      [a, "body", t1.id],
      [b, "body", t2.id],
    ].sort());
    await bytesHold(campaign);
  });

  test("under 2 GiB free, a save whose new link rows grow the page answers 507 storage_full before any write, though its body shrinks, and one that drops them runs", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const target = await made(dm, campaign);
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(paragraph(text("x".repeat(2_000))))))).statusCode, 200);
    // A shorter body that adds 15 link rows: the body counts less, but its rows and sentences more.
    const handles = Array.from({ length: 15 }, () => randomUUID());
    const shorter = doc(paragraph(...handles.map((h) => mention(h, "M"))));
    const from = lowDiskStatements.length;
    const refused = await save(dm, campaign, page.id, newSave(1, shorter, Object.fromEntries(handles.map((h) => [h, target.id]))), lowDisk);
    assert.deepEqual([refused.statusCode, refused.json()], [507, { error: "storage_full" }]);
    assert.equal(lowDiskStatements.slice(from).some((s) => /^\s*(insert|update|delete)\b/i.test(s) && !/rate_events/.test(s)), false, "no write ran");
    assert.equal(await bodyRev(page.id), 1);
    // With room, it saves, and dropping the links again shrinks the page, which runs short of disk.
    assert.equal((await save(dm, campaign, page.id, newSave(1, shorter, Object.fromEntries(handles.map((h) => [h, target.id]))))).statusCode, 200);
    assert.equal((await save(dm, campaign, page.id, newSave(2, doc(paragraph(text("x")))), lowDisk)).statusCode, 200);
    await bytesHold(campaign);
  });

  test("a properties change waits for a body save that has planned its links, so its field rows cannot change under the sync", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const [place, target] = [await made(dm, campaign, "place"), await made(dm, campaign)];
    const h = randomUUID();
    let finishedMeanwhile: boolean | null = null;
    hook = {
      match: /^\s*update pages set body/,
      run: async () => {
        let done = false;
        const pending = properties(dm, campaign, page.id, { fields: { location: [{ pageId: place.id }] } }).then((res) => {
          done = true;
          return res;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        finishedMeanwhile = done;
        void pending;
      },
    };
    const res = await save(dm, campaign, page.id, newSave(0, linking(h), { [h]: target.id }), hooked);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(finishedMeanwhile, false, "the properties change waited on the page's row");
    for (let i = 0; i < 100 && (await linkRows(page.id)).length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual((await linkRows(page.id)).map((r) => r.source_part).sort(), ["body", "location"]);
    await bytesHold(campaign);
  });
});

describe("one save against two databases", () => {
  test("answers the same when the second holds an unreadable source with the same handle (M3-ASTRA-04)", async () => {
    const second = await scratchDatabase();
    await prepareTestDatabase(second.url);
    const secondOwner = ownerPool(second.url);
    const secondPool = testPool({ connectionString: second.url });
    const secondApp = await buildApp({ config: config(second.url), pool: secondPool, log, dist: null });
    try {
      // The same world in both, every ID fixed.
      const ids = { dm: randomUUID(), player: randomUUID(), campaign: randomUUID(), page: randomUUID(), target: randomUUID(), hidden: randomUUID(), hiddenTarget: randomUUID() };
      const handle = randomUUID();
      const sessions: Who[] = [];
      for (const [o, p] of [
        [owner, pool],
        [secondOwner, secondPool],
      ] as const) {
        for (const account of [ids.dm, ids.player]) await o.query("insert into users (id, email, display_name, password_hash) values ($1, $2, 'Same', 'x')", [account, `${account}@example.com`]);
        await o.query("insert into campaigns (id, name, created_by) values ($1, 'Same', $2)", [ids.campaign, ids.dm]);
        await o.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player')", [ids.campaign, ids.dm, ids.player]);
        for (const [id, audience, ownerId] of [
          [ids.page, "dms", null],
          [ids.target, "dms", null],
          [ids.hidden, "author", ids.player],
          [ids.hiddenTarget, "author", ids.player],
        ] as const) {
          await o.query(
            `insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, text_bytes, updated_at)
             values ($1, $2, 'person', 'Same', '{same}', $3, $4, $4, '{"type":"doc","content":[{"type":"paragraph"}]}', 0, '2026-12-01T00:00:00Z')`,
            [id, ids.campaign, audience, ownerId],
          );
        }
        const store = new SessionStore(p, { name: "hoard", secure: false });
        const row = await withTx(p, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, ids.dm));
        assert.ok(row);
        sessions.push({ id: ids.dm, cookie: row.token, session: row.id });
      }
      // Only the second holds a Player's page whose link row has the same handle, attached and detached in turn.
      await secondOwner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Hidden', 0, 6)", [ids.hidden, handle, ids.campaign, ids.hiddenTarget]);
      const runs: string[][] = [];
      for (const [i, a] of [app, secondApp].entries()) {
        const who = sessions[i]!;
        const saveId = randomUUID();
        const out: string[] = [];
        for (const input of [
          { baseRev: 0, saveId, doc: linking(handle), newLinks: { [handle]: ids.target } },
          { baseRev: 0, saveId, doc: linking(handle), newLinks: { [handle]: ids.target } },
          { baseRev: 1, saveId: randomUUID(), doc: doc(paragraph(text("Dropped."))), newLinks: {} },
          { baseRev: 2, saveId: randomUUID(), doc: linking(handle), newLinks: {} },
          { baseRev: 3, saveId: randomUUID(), doc: linking(handle, randomUUID()), newLinks: { [handle]: ids.hiddenTarget } },
        ]) {
          const res = await a.inject({ method: "POST", url: `/api/campaigns/${ids.campaign}/pages/${ids.page}/body`, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session }, payload: JSON.stringify(input) });
          out.push(`${res.statusCode} ${res.body}`);
        }
        runs.push(out);
      }
      assert.deepEqual(runs[1], runs[0]);
      assert.ok(runs[0]!.every((r) => r.startsWith("200 ")), runs[0]!.join("\n"));
    } finally {
      await secondApp.close();
      await secondPool.end();
      await secondOwner.end();
      await second.drop();
    }
  });
});

describe("the link map", () => {
  test("shows a target's current title and Status, reads as text while it is in the trash or for a reader without it, comes back when it leaves the trash, and goes for good with it", async () => {
    const { dm, codm, player, campaign } = await table();
    const page = await made(dm, campaign);
    const target = await made(dm, campaign);
    const h = randomUUID();
    assert.equal((await save(dm, campaign, page.id, newSave(0, linking(h), { [h]: target.id }))).statusCode, 200);
    const renamed = canary("Canary renamed");
    assert.equal((await properties(dm, campaign, target.id, { title: renamed, fields: { status: "dead" } })).statusCode, 200);
    assert.deepEqual((await read(codm, campaign, page.id)).links, { [h]: { pageId: target.id, title: renamed, type: "person", status: "dead", part: "body", cover: null } });
    await owner.query("update pages set trashed_at = now() where id = $1", [target.id]);
    assert.deepEqual((await read(dm, campaign, page.id)).links, {});
    await owner.query("update pages set trashed_at = null where id = $1", [target.id]);
    assert.deepEqual(Object.keys((await read(dm, campaign, page.id)).links), [h]);
    // A Player's own page linking a DM page: its owner reads the link as text.
    const own = await made(player, campaign);
    const p = randomUUID();
    const refused = await save(player, campaign, own.id, newSave(0, linking(p), { [p]: target.id }));
    assert.deepEqual(refused.json(), { error: "link_refused", links: [p] }, "a Player cannot link a page they cannot read");
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)", [own.id, p, campaign, target.id]);
    assert.deepEqual((await read(player, campaign, own.id)).links, {});
    await owner.query("delete from pages where id = $1", [target.id]);
    assert.deepEqual((await read(dm, campaign, page.id)).links, {});
    assert.equal((await linkRows(page.id))[0]?.target_page_id, null, "a dead link keeps its row");
  });
});

describe("matching names", () => {
  test("finds pages by every key rule, an exact key first, then a title's start, a later word, Other names and the shorter title, never one the asker cannot read or in the trash", async () => {
    const { dm, player, viewer, campaign } = await table();
    const outsider = await member();
    const other = await seeded([[outsider, "dm"]]);
    const aldric = await made(dm, campaign, "person", "Ser Aldríc of Vel");
    const vel = await made(dm, campaign, "place", "Vel");
    const velvet = await made(dm, campaign, "place", "Velvet Tower");
    const mira = await made(dm, campaign, "person", "Mira’s Rest");
    const harbor = await made(dm, campaign, "person", "Old Hand");
    assert.equal((await properties(dm, campaign, harbor.id, { otherNames: ["Harbormaster", "Velma"], otherNamesBase: [] })).statusCode, 200);
    const trashed = await made(dm, campaign, "person", "Veltrash");
    await owner.query("update pages set trashed_at = now() where id = $1", [trashed.id]);
    const hidden = await made(player, campaign, "person", "Velhidden");
    await made(outsider, other, "person", "Velsewhere");
    const titles = async (who: Who, body: unknown) => {
      const res = await match(who, campaign, body);
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ pages: MatchRow[] }>().pages.map((p) => (p.name ? `${p.title} · ${p.name}` : p.title));
    };
    assert.deepEqual(await titles(dm, { q: "vel" }), ["Vel", "Ser Aldríc of Vel", "Velvet Tower", "Old Hand · Velma"]);
    assert.deepEqual(await titles(dm, { q: "VEL" }), await titles(dm, { q: "vel" }));
    for (const q of ["ser ald", "Ser Ald", "SER  ALDRIC", "aldric", "Aldríc of", "of vel"]) assert.deepEqual(await titles(dm, { q }), ["Ser Aldríc of Vel"], q);
    assert.deepEqual(await titles(dm, { q: "miras" }), ["Mira’s Rest"]);
    assert.deepEqual(await titles(dm, { q: "Mira's r" }), ["Mira’s Rest"]);
    assert.deepEqual(await titles(dm, { q: "harbor" }), ["Old Hand · Harbormaster"]);
    assert.deepEqual(await titles(dm, { q: "vel", types: ["place"] }), ["Vel", "Velvet Tower"]);
    assert.deepEqual(await titles(dm, { q: "zzzq" }), []);
    // A Player's own page, never a DM's, and nothing of another campaign or the trash.
    assert.deepEqual(await titles(player, { q: "vel" }), ["Velhidden"]);
    assert.deepEqual(await titles(viewer, { q: "vel" }), []);
    assert.equal((await titles(dm, { q: "velh" })).length, 0, "a hidden page never matches");
    // Text with no letters or digits lists the 8 pages changed last.
    for (let i = 0; i < 6; i++) await made(dm, campaign, "item", `Item ${i}`);
    await owner.query("update pages set updated_at = now() + interval '1 hour' where id = $1", [aldric.id]);
    const recent = await match(dm, campaign, { q: " ’ " });
    const rows = recent.json<{ pages: MatchRow[] }>().pages;
    assert.equal(rows.length, 8);
    assert.equal(rows[0]?.id, aldric.id);
    assert.ok(!rows.some((r) => r.id === trashed.id || r.id === hidden.id));
    assert.equal((await match(dm, campaign, { q: "" })).json<{ pages: MatchRow[] }>().pages.length, 8);
    // A row carries the Status mark's key, and at most 8 rows come back.
    assert.equal((await properties(dm, campaign, vel.id, { fields: { status: "destroyed" } })).statusCode, 200);
    assert.deepEqual((await match(dm, campaign, { q: "vel", types: ["place"] })).json<{ pages: MatchRow[] }>().pages[0], { id: vel.id, title: "Vel", type: "place", status: "destroyed", name: null, text: "Vel", cover: null });
    assert.equal((await match(dm, campaign, { q: "item" })).json<{ pages: MatchRow[] }>().pages.length, 6);
    for (const bad of [{}, { q: "x".repeat(257) }, { q: "vel", types: [] }, { q: "vel", types: ["dragon"] }, { q: 5 }]) assert.equal((await match(dm, campaign, bad)).statusCode, 400, JSON.stringify(bad));
    assert.ok(velvet && mira);
  });

  test("exact says whether a matched page's title, a later word of it or an Other name has the text's key, and a key's start alone is not exact", async () => {
    const { dm, player, campaign } = await table();
    const mira = await made(dm, campaign, "person", "Mira Vell");
    assert.equal((await properties(dm, campaign, mira.id, { otherNames: ["Mira", "Harbormaster"], otherNamesBase: [] })).statusCode, 200);
    await made(dm, campaign, "person", "Miranda");
    const exact = async (who: Who, body: unknown) => {
      const res = await match(who, campaign, body);
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ exact: boolean }>().exact;
    };
    // The title matches "Mira" too, so the row names no Other name, but the Other name "Mira" is the text's key.
    assert.equal((await match(dm, campaign, { q: "mira" })).json<{ pages: MatchRow[] }>().pages[0]?.name, null);
    for (const q of ["mira", "MIRA VELL", "vell", "harbormaster", "Harbor master"]) assert.equal(await exact(dm, { q }), true, q);
    for (const q of ["mir", "harbor", "vel", "miran", "", " ’ "]) assert.equal(await exact(dm, { q }), false, q);
    assert.equal(await exact(dm, { q: "mira", types: ["place"] }), false, "a page of a type the field leaves out is no match");
    assert.equal(await exact(player, { q: "mira" }), false, "nor a page the asker cannot read");
  });

  test("a stub made from the create row is a new page of the asker's audience, which the next match finds", async () => {
    const { dm, player, campaign } = await table();
    const name = canary("Canary stub");
    assert.deepEqual((await match(dm, campaign, { q: name })).json(), { pages: [], exact: false });
    const dmStub = await made(dm, campaign, "faction", name);
    const playerStub = await made(player, campaign, "faction", name);
    assert.deepEqual([dmStub.audience, playerStub.audience], [{ kind: "dms", readers: [] }, { kind: "author" }]);
    assert.deepEqual((await match(dm, campaign, { q: name })).json<{ pages: MatchRow[] }>().pages.map((p) => p.id), [dmStub.id]);
    assert.deepEqual((await match(player, campaign, { q: name })).json<{ pages: MatchRow[] }>().pages.map((p) => p.id), [playerStub.id]);
  });
});

describe("Linked from", () => {
  test("lists readable sources outside the trash that link here through an attached body or field link, by title, with up to 3 sentences each and the link's words marked, never this page", async () => {
    const { dm, player, campaign } = await table();
    const target = await made(dm, campaign, "place", canary("Canary target"));
    const [b, a] = [await made(dm, campaign, "person", "B source"), await made(dm, campaign, "person", "A source")];
    const handles = Array.from({ length: 5 }, () => randomUUID());
    assert.equal((await save(dm, campaign, b.id, newSave(0, linking(...handles), Object.fromEntries(handles.map((h) => [h, target.id]))))).statusCode, 200);
    assert.equal((await properties(dm, campaign, a.id, { fields: { location: [{ pageId: target.id }], status: "dead" } })).statusCode, 200);
    // A link from the page itself, a detached one, one from a page in the trash and one from a Player's page: none listed.
    const self = randomUUID();
    assert.equal((await save(dm, campaign, target.id, newSave(0, linking(self), { [self]: target.id }))).statusCode, 200);
    const [gone, trashedSource] = [await made(dm, campaign, "person", "C gone"), await made(dm, campaign, "person", "D trashed")];
    const g = randomUUID();
    assert.equal((await save(dm, campaign, gone.id, newSave(0, linking(g), { [g]: target.id }))).statusCode, 200);
    assert.equal((await save(dm, campaign, gone.id, newSave(1, doc(paragraph(text("Dropped.")))))).statusCode, 200);
    const t = randomUUID();
    assert.equal((await save(dm, campaign, trashedSource.id, newSave(0, linking(t), { [t]: target.id }))).statusCode, 200);
    await owner.query("update pages set trashed_at = now() where id = $1", [trashedSource.id]);
    const theirs = await made(player, campaign);
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Hidden sentence', 0, 6)", [theirs.id, randomUUID(), campaign, target.id]);
    const res = await linkedFrom(dm, campaign, target.id);
    assert.equal(res.statusCode, 200, res.body);
    const answer = res.json<LinkedFromAnswer>();
    assert.equal(answer.more, 0);
    assert.deepEqual(
      answer.links.map((l) => [l.title, l.status]),
      [["A source", "dead"], ["B source", null], ["B source", null], ["B source", null]],
      "A's field link, then 3 of B's 5 body links",
    );
    assert.equal(answer.links[0]?.sentence.slice(answer.links[0].at, answer.links[0].at + answer.links[0].length), target.title);
    for (const l of answer.links.slice(1)) assert.ok([target.title, "the harbor"].includes(l.sentence.slice(l.at, l.at + l.length)), l.sentence);
    assert.equal(answer.links[0]?.sentence, `Location: ${target.title}`);
    assert.deepEqual((await linkedFrom(player, campaign, theirs.id)).json(), { links: [], more: 0 });
    assert.equal((await linkedFrom(player, campaign, target.id)).statusCode, 404, "a page the asker cannot read");
  });

  test("a page that 2,000 pages link lists the first 500 by title and counts the rest, and its plan reads the links before the pages", async () => {
    const { dm, campaign } = await table();
    const target = await made(dm, campaign);
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, body)
       select gen_random_uuid(), $1, 'person', 'Source ' || lpad(g::text, 4, '0'), '{}', 'dms', '{"type":"doc","content":[{"type":"paragraph"}]}' from generate_series(1, 2000) g`,
      [campaign],
    );
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, body)
       select gen_random_uuid(), $1, 'place', 'Unlinked ' || g, '{}', 'dms', '{"type":"doc","content":[{"type":"paragraph"}]}' from generate_series(1, 2000) g`,
      [campaign],
    );
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len)
       select p.id, gen_random_uuid(), $1, 'body', $2, 'Links ' || p.title, 6, 6 from pages p, generate_series(1, 2) n where p.campaign_id = $1 and p.title like 'Source %'`,
      [campaign, target.id],
    );
    await owner.query("analyze pages; analyze page_links; analyze page_fields");
    const res = await linkedFrom(dm, campaign, target.id);
    const answer = res.json<LinkedFromAnswer>();
    assert.equal(answer.more, 1_500);
    assert.equal(new Set(answer.links.map((l) => l.pageId)).size, 500);
    assert.equal(answer.links.length, 1_000, "two sentences of each");
    assert.equal(answer.links[0]?.title, "Source 0001");
    assert.equal(answer.links.at(-1)?.title, "Source 0500");
    const plan = await withScope(pool, { account: dm.id, campaign }, async (tx) => (await tx.query<{ "QUERY PLAN": unknown }>(`explain (format json) ${LINKED_FROM_SQL}`, [campaign, target.id])).rows[0]!["QUERY PLAN"]);
    const nodes: Array<Record<string, unknown>> = [];
    const walk = (node: unknown) => {
      if (typeof node !== "object" || node === null) return;
      if (Array.isArray(node)) return node.forEach(walk);
      const n = node as Record<string, unknown>;
      if (typeof n["Node Type"] === "string") nodes.push(n);
      for (const value of Object.values(n)) walk(value);
    };
    walk(plan);
    const text = await withScope(pool, { account: dm.id, campaign }, async (tx) => (await tx.query<{ "QUERY PLAN": string }>(`explain ${LINKED_FROM_SQL}`, [campaign, target.id])).rows.map((r) => r["QUERY PLAN"]).join("\n"));
    // The target's links are a materialized step of their own, and no other part of the plan reads page_links, so no
    // loop over the readable pages probes the links for each (Appendix A).
    const cte = nodes.find((n) => n["Subplan Name"] === "CTE l");
    assert.ok(cte, text);
    const inside = new Set<Record<string, unknown>>();
    const mark = (node: unknown) => {
      if (typeof node !== "object" || node === null) return;
      if (Array.isArray(node)) return node.forEach(mark);
      const n = node as Record<string, unknown>;
      if (typeof n["Node Type"] === "string") inside.add(n);
      for (const value of Object.values(n)) mark(value);
    };
    mark(cte);
    const reads = nodes.filter((n) => n["Relation Name"] === "page_links" || (typeof n["Index Name"] === "string" && (n["Index Name"] as string).startsWith("page_links")));
    assert.ok(reads.length > 0 && reads.every((n) => inside.has(n)), text);
    assert.ok(nodes.some((n) => n["Node Type"] === "CTE Scan" && n["CTE Name"] === "l" && !inside.has(n)), text);
  });
});

describe("previews", () => {
  test("show the title, type, Status, Other names and the body's first 280 characters as plain text, never for a page in the trash or one the asker cannot read", async () => {
    const { dm, player, campaign } = await table();
    const page = await made(dm, campaign, "person", canary("Canary preview"));
    assert.deepEqual((await preview(dm, campaign, page.id)).json(), { preview: { title: page.title, type: "person", status: null, otherNames: [], excerpt: "", cover: null } });
    assert.equal((await properties(dm, campaign, page.id, { otherNames: ["Harbormaster"], otherNamesBase: [], fields: { status: "missing" } })).statusCode, 200);
    const h = randomUUID();
    const mira = await made(dm, campaign, "person", "Mira Vell");
    const body = doc({ type: "heading", attrs: { level: 1 }, content: [text("Heading")] }, paragraph(text("Met   "), mention(h, "Mira"), text(" here."), { type: "hardBreak" }, text("Next line.")), paragraph(text("y".repeat(400))));
    assert.equal((await save(dm, campaign, page.id, newSave(0, body, { [h]: mira.id }))).statusCode, 200);
    const shown = (await preview(dm, campaign, page.id)).json<{ preview: PagePreview }>().preview;
    assert.deepEqual([shown.status, shown.otherNames], ["missing", ["Harbormaster"]]);
    assert.ok(shown.excerpt.startsWith("Heading Met Mira Vell here. Next line. yyy"), shown.excerpt);
    assert.equal([...shown.excerpt].length, 281);
    assert.ok(shown.excerpt.endsWith("y…"));
    assert.equal((await preview(player, campaign, page.id)).statusCode, 404);
    await owner.query("update pages set trashed_at = now() where id = $1", [page.id]);
    assert.deepEqual((await preview(dm, campaign, page.id)).json(), { error: "not_found" });
  });
});

describe("pages fields", () => {
  test("a pages field takes pages of its types as handles, with a link row and its sentence for each, and replaces or deletes them", async () => {
    const { dm, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const saltmere = await made(dm, campaign, "place", canary("Canary place"));
    const [f1, f2] = [await made(dm, campaign, "faction", "The Gilded Hand"), await made(dm, campaign, "faction", "The Tide")];
    const set = await properties(dm, campaign, person.id, { fields: { location: [{ pageId: saltmere.id }], factions: [{ pageId: f1.id }, { pageId: f2.id.toUpperCase() }] } });
    assert.equal(set.statusCode, 200, set.body);
    const answer = set.json<{ properties: PageProperties; links: Page["links"] }>();
    const location = answer.properties.fields.location as Array<{ link: string; text: string }>;
    const factions = answer.properties.fields.factions as Array<{ link: string; text: string }>;
    assert.deepEqual(location.map((v) => v.text), [saltmere.title]);
    assert.deepEqual(factions.map((v) => v.text), ["The Gilded Hand", "The Tide"]);
    assert.deepEqual(answer.links[location[0]!.link], { pageId: saltmere.id, title: saltmere.title, type: "place", status: null, part: "location", cover: null });
    assert.deepEqual(answer.links[factions[1]!.link], { pageId: f2.id, title: "The Tide", type: "faction", status: null, part: "factions", cover: null });
    const rows = await linkRows(person.id);
    const row = (handle: string) => rows.find((r) => r.id === handle)!;
    assert.deepEqual([row(location[0]!.link).sentence, row(location[0]!.link).sentence_at, row(location[0]!.link).sentence_len], [`Location: ${saltmere.title}`, 10, saltmere.title.length]);
    assert.equal(row(factions[1]!.link).sentence.slice(row(factions[1]!.link).sentence_at, row(factions[1]!.link).sentence_at + row(factions[1]!.link).sentence_len), "The Tide");
    await bytesHold(campaign);
    // A new value drops the pages it no longer names, a page it names again keeps its handle (B5-OPUS-16), and null
    // deletes the field and its links.
    const replaced = await properties(dm, campaign, person.id, { fields: { factions: [{ pageId: f2.id }] } });
    const now = replaced.json<{ properties: PageProperties }>().properties.fields.factions as Array<{ link: string }>;
    assert.deepEqual(now.map((v) => v.link), [factions[1]!.link]);
    assert.deepEqual((await linkRows(person.id)).map((r) => r.source_part).sort(), ["factions", "location"]);
    assert.equal((await properties(dm, campaign, person.id, { fields: { location: null } })).statusCode, 200);
    assert.deepEqual((await linkRows(person.id)).map((r) => r.source_part), ["factions"]);
    await bytesHold(campaign);
  });

  test("refuses a page of a type the field does not take, a missing, unreadable or other campaign's page with 400 link_refused naming the field, and too many or repeated pages with 400 invalid_body, changing nothing", async () => {
    const { dm, player, campaign } = await table();
    const outsider = await member();
    const other = await seeded([[outsider, "dm"]]);
    const person = await made(dm, campaign, "person");
    const [place, faction, theirs, elsewhere] = [await made(dm, campaign, "place"), await made(dm, campaign, "faction"), await made(player, campaign, "place"), await made(outsider, other, "place")];
    for (const target of [faction.id, randomUUID(), theirs.id, elsewhere.id]) {
      assert.deepEqual((await properties(dm, campaign, person.id, { fields: { location: [{ pageId: target }] } })).json(), { error: "link_refused", field: "fields.location" });
    }
    for (const [body, field] of [
      [{ fields: { location: [{ pageId: place.id }, { pageId: place.id }] } }, "fields.location"],
      [{ fields: { factions: [{ pageId: faction.id }, { pageId: faction.id }] } }, "fields.factions"],
      [{ fields: { factions: Array.from({ length: 6 }, () => ({ pageId: randomUUID() })) } }, "fields.factions"],
      [{ fields: { location: [] } }, "fields.location"],
      [{ fields: { location: "Saltmere" } }, "fields.location"],
      [{ fields: { location: [{ pageId: "nope" }] } }, "fields.location"],
    ] as const) {
      const res = await properties(dm, campaign, person.id, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.equal(res.json<{ error: string; field: string }>().error, "invalid_body", JSON.stringify(body));
      assert.ok(res.json<{ field: string }>().field.startsWith(field), res.body);
    }
    // A Player's own page links only their own pages, and a page in the trash is allowed.
    const own = await made(player, campaign, "person");
    assert.deepEqual((await properties(player, campaign, own.id, { fields: { location: [{ pageId: place.id }] } })).json(), { error: "link_refused", field: "fields.location" });
    await owner.query("update pages set trashed_at = now() where id = $1", [place.id]);
    assert.equal((await properties(dm, campaign, person.id, { fields: { location: [{ pageId: place.id }] } })).statusCode, 200);
    assert.deepEqual((await read(dm, campaign, person.id)).links, {}, "a trashed target reads as text");
  });

  test("another page's pages field keeps a page whose type changed, though the field does not take its new type", async () => {
    const { dm, campaign } = await table();
    const place = await made(dm, campaign, "place");
    const person = await made(dm, campaign, "person");
    const set = await properties(dm, campaign, person.id, { fields: { location: [{ pageId: place.id }] } });
    const handle = (set.json<{ properties: PageProperties }>().properties.fields.location as Array<{ link: string }>)[0]!.link;
    assert.equal((await call("POST", `/api/campaigns/${campaign}/pages/${place.id}/type`, dm, { type: "faction" })).statusCode, 200);
    assert.deepEqual((await read(dm, campaign, person.id)).links, { [handle]: { pageId: place.id, title: place.title, type: "faction", status: null, part: "location", cover: null } });
    // Setting it again now refuses the faction, by the field's types.
    assert.deepEqual((await properties(dm, campaign, person.id, { fields: { location: [{ pageId: place.id }] } })).json(), { error: "link_refused", field: "fields.location" });
  });

  test("a field's sentence is its own, whole beside body rows that hold 128 KiB, and cut only to its own 256 bytes", async () => {
    const { dm, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const place = await made(dm, campaign, "place", "Saltmere Harbor");
    // Body rows whose sentences hold all but 12 bytes of 128 KiB, seeded as the owner, as no save of milestone 3 could.
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len)
       select $1, gen_random_uuid(), $2, 'body', $3, repeat('s', 1024), 0, 1 from generate_series(1, 127) g`,
      [person.id, campaign, place.id],
    );
    await owner.query(
      "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, repeat('s', 1012), 0, 1)",
      [person.id, randomUUID(), campaign, place.id],
    );
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [person.id]);
    assert.equal((await properties(dm, campaign, person.id, { fields: { location: [{ pageId: place.id }] } })).statusCode, 200);
    const field = (await linkRows(person.id)).find((r) => r.source_part === "location")!;
    assert.deepEqual([field.sentence, field.sentence_at, field.sentence_len], ["Location: Saltmere Harbor", 10, 15]);
    // A title of 70 four-byte characters, past the row's own bytes, is cut around its start, whatever the other rows hold.
    const far = await made(dm, campaign, "place", "\u{10400}".repeat(70));
    assert.equal((await properties(dm, campaign, person.id, { fields: { location: [{ pageId: far.id }] } })).statusCode, 200);
    const cut = (await linkRows(person.id)).find((r) => r.source_part === "location")!;
    assert.ok(Buffer.byteLength(cut.sentence) <= SENTENCE_MAX_BYTES && Buffer.byteLength(cut.sentence) > SENTENCE_MAX_BYTES - 3, cut.sentence);
    assert.ok(cut.sentence.slice(cut.sentence_at, cut.sentence_at + cut.sentence_len).startsWith("\u{10400}".repeat(60)));
    await bytesHold(campaign);
  });

  test("under 2 GiB free, a pages field that grows the page answers 507 storage_full before any write, counting its link rows, while one that keeps or shrinks it runs", async () => {
    const { dm, campaign } = await table();
    const character = await made(dm, campaign, "character");
    const place = await made(dm, campaign, "place", "X");
    const from = lowDiskStatements.length;
    const res = await properties(dm, campaign, character.id, { fields: { location: [{ pageId: place.id }] } }, lowDisk);
    assert.deepEqual([res.statusCode, res.json()], [507, { error: "storage_full" }]);
    assert.equal(lowDiskStatements.slice(from).some((s) => /^\s*(insert|update|delete)\b/i.test(s) && !/rate_events/.test(s)), false, "no write ran");
    assert.equal((await properties(dm, campaign, character.id, { fields: { location: [{ pageId: place.id }] } })).statusCode, 200);
    // The same page again counts the same, its old row taken out as its new one goes in.
    assert.equal((await properties(dm, campaign, character.id, { fields: { location: [{ pageId: place.id }] } }, lowDisk)).statusCode, 200);
    // A text field's 200 characters out and a link in: the values shrink, but the link's row grows the page in all.
    assert.equal((await properties(dm, campaign, character.id, { fields: { location: null, class: "c".repeat(200) } })).statusCode, 200);
    const swap = await properties(dm, campaign, character.id, { fields: { class: null, location: [{ pageId: place.id }] } }, lowDisk);
    assert.deepEqual([swap.statusCode, swap.json()], [507, { error: "storage_full" }]);
    assert.equal((await properties(dm, campaign, character.id, { fields: { class: null } }, lowDisk)).statusCode, 200);
    await bytesHold(campaign);
  });
});

/** A pages field's stored entries, `[{link, text}]`, as the page answers them. */
const entriesOf = (props: { fields: Record<string, unknown> }, key: string) => (props.fields[key] ?? []) as Array<{ link: string; text: string }>;

describe("pages fields keep what they name by handle (D-261202-38)", () => {
  test("a change keeps each entry it names by its handle, so a page in the trash stays when another is removed, and comes back when it leaves the trash", async () => {
    const { dm, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const [hand, tide] = [await made(dm, campaign, "faction", "The Gilded Hand"), await made(dm, campaign, "faction", "The Tide")];
    const set = await properties(dm, campaign, person.id, { fields: { factions: [{ pageId: hand.id }, { pageId: tide.id }] } });
    const [h1, h2] = entriesOf(set.json<{ properties: PageProperties }>().properties, "factions").map((e) => e.link);
    await owner.query("update pages set trashed_at = now() where id = $1", [hand.id]);
    const page = await read(dm, campaign, person.id);
    assert.deepEqual(Object.keys(page.links), [h2!], "the trashed page reads as its text");
    // Removing The Tide sends the entry the writer cannot open by its handle.
    const removed = await properties(dm, campaign, person.id, { fields: { factions: [{ link: h1! }] } });
    assert.equal(removed.statusCode, 200, removed.body);
    assert.deepEqual(entriesOf(removed.json<{ properties: PageProperties }>().properties, "factions"), [{ link: h1!, text: "The Gilded Hand" }]);
    assert.deepEqual(
      (await linkRows(person.id)).map((r) => [r.id, r.target_page_id, r.sentence, r.sentence_at, r.sentence_len, r.detached]),
      [[h1!, hand.id, "Factions: The Gilded Hand", 10, 15, false]],
      "the kept row keeps its handle and target, its sentence written from its stored text",
    );
    await owner.query("update pages set trashed_at = null where id = $1", [hand.id]);
    assert.deepEqual((await read(dm, campaign, person.id)).links, { [h1!]: { pageId: hand.id, title: "The Gilded Hand", type: "faction", status: null, part: "factions", cover: null } });
    await bytesHold(campaign);
  });

  test("the same write sent twice, as a copy's sent again, leaves the field's handles as the first did, and a page named again keeps its row (B5-OPUS-16)", async () => {
    const { dm, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const [hand, tide, lamps] = [await made(dm, campaign, "faction", "The Gilded Hand"), await made(dm, campaign, "faction", "The Tide"), await made(dm, campaign, "faction", "Lamplighters")];
    const set = await properties(dm, campaign, person.id, { fields: { factions: [{ pageId: hand.id }, { pageId: tide.id }] } });
    const [h1, h2] = entriesOf(set.json<{ properties: PageProperties }>().properties, "factions").map((e) => e.link);
    const add = { fields: { factions: [{ link: h1! }, { link: h2! }, { pageId: lamps.id }] } };
    const first = await properties(dm, campaign, person.id, add);
    const again = await properties(dm, campaign, person.id, add);
    assert.equal(again.statusCode, 200, again.body);
    const entries = (answer: typeof first) => entriesOf(answer.json<{ properties: PageProperties }>().properties, "factions");
    assert.deepEqual(entries(again), entries(first), "the same handles and texts");
    assert.deepEqual((await linkRows(person.id)).map((r) => r.id).sort(), entries(first).map((e) => e.link).sort(), "no row more");
    // A page the field names, sent by its ID rather than its handle, keeps its row too.
    const byId = await properties(dm, campaign, person.id, { fields: { factions: [{ pageId: hand.id }] } });
    assert.deepEqual(entries(byId), [{ link: h1!, text: "The Gilded Hand" }]);
    assert.deepEqual((await linkRows(person.id)).map((r) => [r.id, r.target_page_id]), [[h1!, hand.id]]);
    await bytesHold(campaign);
  });

  test("a full field of five dead links loses one alone and empties, each kept by its handle with its stored text", async () => {
    const { dm, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const factions = [];
    for (let i = 0; i < 5; i++) factions.push(await made(dm, campaign, "faction", `Faction ${i}`));
    const set = await properties(dm, campaign, person.id, { fields: { factions: factions.map((f) => ({ pageId: f.id })) } });
    const handles = entriesOf(set.json<{ properties: PageProperties }>().properties, "factions").map((e) => e.link);
    await owner.query("delete from pages where id = any($1::uuid[])", [factions.map((f) => f.id)]);
    assert.deepEqual((await read(dm, campaign, person.id)).links, {});
    const four = await properties(dm, campaign, person.id, { fields: { factions: handles.slice(1).map((link) => ({ link })) } });
    assert.equal(four.statusCode, 200, four.body);
    assert.deepEqual(entriesOf(four.json<{ properties: PageProperties }>().properties, "factions").map((e) => e.text), ["Faction 1", "Faction 2", "Faction 3", "Faction 4"]);
    assert.deepEqual((await linkRows(person.id)).map((r) => [r.id, r.target_page_id]).sort(), handles.slice(1).map((h) => [h, null]).sort());
    assert.equal((await properties(dm, campaign, person.id, { fields: { factions: null } })).statusCode, 200);
    assert.deepEqual(await linkRows(person.id), []);
    await bytesHold(campaign);
  });

  test("a handle invented, a body's, another field's, another page's or named twice, and a page a kept link names already, answer one 400 link_refused naming the field, changing nothing", async () => {
    const { dm, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const other = await made(dm, campaign, "person");
    const place = await made(dm, campaign, "place");
    const [f1, f2] = [await made(dm, campaign, "faction"), await made(dm, campaign, "faction")];
    const set = await properties(dm, campaign, person.id, { fields: { location: [{ pageId: place.id }], factions: [{ pageId: f1.id }] } });
    const props = set.json<{ properties: PageProperties }>().properties;
    const [location, faction] = [entriesOf(props, "location")[0]!.link, entriesOf(props, "factions")[0]!.link];
    const body = randomUUID();
    assert.equal((await save(dm, campaign, person.id, newSave(0, linking(body), { [body]: f2.id }))).statusCode, 200);
    const theirs = entriesOf((await properties(dm, campaign, other.id, { fields: { factions: [{ pageId: f2.id }] } })).json<{ properties: PageProperties }>().properties, "factions")[0]!.link;
    const rowsBefore = await linkRows(person.id);
    const fieldsBefore = (await read(dm, campaign, person.id)).fields;
    const answers = new Set<string>();
    for (const factions of [
      [{ link: faction }, { link: randomUUID() }],
      [{ link: body }],
      [{ link: location }],
      [{ link: theirs }],
      [{ link: faction }, { link: faction }],
      [{ link: faction }, { pageId: f1.id }],
    ]) {
      const res = await properties(dm, campaign, person.id, { fields: { factions } });
      assert.equal(res.statusCode, 400, JSON.stringify(factions));
      answers.add(res.body);
    }
    assert.deepEqual([...answers], [JSON.stringify({ error: "link_refused", field: "fields.factions" })], "one answer for every handle the field does not hold");
    assert.deepEqual(await linkRows(person.id), rowsBefore);
    assert.deepEqual((await read(dm, campaign, person.id)).fields, fieldsBefore);
  });

  test("an entry whose row is gone, detached, moved to another field or another page, or a row the stored value does not list, is refused by its row and its value alike, never kept", async () => {
    const { dm, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const other = await made(dm, campaign, "person");
    const factions = [];
    for (let i = 0; i < 5; i++) factions.push(await made(dm, campaign, "faction"));
    const set = await properties(dm, campaign, person.id, { fields: { factions: factions.slice(0, 4).map((f) => ({ pageId: f.id })) } });
    const [gone, detached, moved, away] = entriesOf(set.json<{ properties: PageProperties }>().properties, "factions").map((e) => e.link);
    // Each row is changed under the stored value as the owner, as no route would.
    await owner.query("delete from page_links where id = $1", [gone]);
    await owner.query("update page_links set detached_at = now() where id = $1", [detached]);
    await owner.query("update page_links set source_part = 'location' where id = $1", [moved]);
    await owner.query("update page_links set source_page_id = $2 where id = $1", [away, other.id]);
    const unlisted = randomUUID();
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'factions', $4, '', 0, 0)", [person.id, unlisted, campaign, factions[4]!.id]);
    for (const link of [gone, detached, moved, away, unlisted]) {
      const res = await properties(dm, campaign, person.id, { fields: { factions: [{ link: link! }] } });
      assert.deepEqual([res.statusCode, res.json()], [400, { error: "link_refused", field: "fields.factions" }], link);
    }
  });

  test("under 2 GiB free, keeping a field's entries runs, and a page added beside them answers 507 storage_full, counting the kept rows' sentences again", async () => {
    const { dm, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const [f1, f2, f3] = [await made(dm, campaign, "faction", "The Gilded Hand"), await made(dm, campaign, "faction", "The Tide"), await made(dm, campaign, "faction", "Ash")];
    const set = await properties(dm, campaign, person.id, { fields: { factions: [{ pageId: f1.id }, { pageId: f2.id }] } });
    const kept = entriesOf(set.json<{ properties: PageProperties }>().properties, "factions").map((e) => ({ link: e.link }));
    assert.equal((await properties(dm, campaign, person.id, { fields: { factions: kept } }, lowDisk)).statusCode, 200);
    // The new row alone weighs less than the two old rows taken out, so only the kept rows' new sentences grow the page.
    const grown = await properties(dm, campaign, person.id, { fields: { factions: [...kept, { pageId: f3.id }] } }, lowDisk);
    assert.deepEqual([grown.statusCode, grown.json()], [507, { error: "storage_full" }]);
    await bytesHold(campaign);
  });

  test("a kept handle gone since a device copy was written answers 400 link_refused naming the field", async () => {
    const { dm, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const [f1, f2, f3] = [await made(dm, campaign, "faction"), await made(dm, campaign, "faction"), await made(dm, campaign, "faction")];
    const first = entriesOf((await properties(dm, campaign, person.id, { fields: { factions: [{ pageId: f1.id }] } })).json<{ properties: PageProperties }>().properties, "factions")[0]!.link;
    // Another device replaces the field, so the copy's handle is gone.
    assert.equal((await properties(dm, campaign, person.id, { fields: { factions: [{ pageId: f2.id }] } })).statusCode, 200);
    const stale = await properties(dm, campaign, person.id, { fields: { factions: [{ link: first }, { pageId: f3.id }] } });
    assert.deepEqual([stale.statusCode, stale.json()], [400, { error: "link_refused", field: "fields.factions" }]);
    assert.deepEqual((await linkRows(person.id)).map((r) => r.target_page_id), [f2.id]);
  });

  test("a DM keeps a link to a page they cannot read with no read of it, the answer naming nothing of it, and the field's most counts kept and new", async () => {
    const { dm, player, campaign } = await table();
    const person = await made(dm, campaign, "person");
    const hidden = await made(player, campaign, "faction", canary("Canary hidden faction"));
    // A link only the owner could make, to a Player's only-me page, as a field of the DM's page.
    const h = randomUUID();
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'factions', $4, '', 0, 0)", [person.id, h, campaign, hidden.id]);
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'factions', $3)", [campaign, person.id, JSON.stringify([{ link: h, text: "Written as" }])]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [person.id]);
    const factions = [];
    for (let i = 0; i < 5; i++) factions.push(await made(dm, campaign, "faction"));
    const kept = await properties(dm, campaign, person.id, { fields: { factions: [{ link: h }, ...factions.slice(0, 4).map((f) => ({ pageId: f.id }))] } });
    assert.equal(kept.statusCode, 200, kept.body);
    assert.ok(!kept.body.includes(hidden.id) && !kept.body.includes(hidden.title), "the answer names nothing of the hidden page");
    const answer = kept.json<{ properties: PageProperties; links: Page["links"] }>();
    assert.deepEqual(entriesOf(answer.properties, "factions")[0], { link: h, text: "Written as" });
    assert.equal(Object.hasOwn(answer.links, h), false);
    const row = (await linkRows(person.id)).find((r) => r.id === h)!;
    assert.deepEqual([row.target_page_id, row.sentence.startsWith("Factions: Written as")], [hidden.id, true]);
    const handles = entriesOf(answer.properties, "factions").map((e) => ({ link: e.link }));
    assert.equal((await properties(dm, campaign, person.id, { fields: { factions: [...handles.slice(1), { pageId: factions[4]!.id }] } })).statusCode, 200);
    // Location takes one page, so one kept and one new is past its most.
    const [p1, p2] = [await made(dm, campaign, "place"), await made(dm, campaign, "place")];
    const located = entriesOf((await properties(dm, campaign, person.id, { fields: { location: [{ pageId: p1.id }] } })).json<{ properties: PageProperties }>().properties, "location")[0]!.link;
    const past = await properties(dm, campaign, person.id, { fields: { location: [{ link: located }, { pageId: p2.id }] } });
    assert.deepEqual([past.statusCode, past.json()], [400, { error: "invalid_body", field: "fields.location" }]);
    await bytesHold(campaign);
  });
});

describe("every route, every role", () => {
  test("the match, preview and Linked from routes answer one 404 not_found for a page the asker cannot read, a made-up or malformed ID and another campaign, 401 signed out, and a Viewer matches only what it reads", async () => {
    const { dm, player, viewer, campaign } = await table();
    const outsider = await member();
    const other = await seeded([[outsider, "dm"]]);
    const dmPage = await made(dm, campaign);
    const playerPage = await made(player, campaign);
    const outsidePage = await made(outsider, other);
    const notFound = (await preview(dm, campaign, randomUUID())).json();
    const headersOf = (res: LightMyRequestResponse) => Object.fromEntries(Object.entries(res.headers).filter(([k]) => !["date", "content-length", "connection"].includes(k)));
    const reference = headersOf(await preview(dm, campaign, randomUUID()));
    const missing: Array<[Who, string, string]> = [
      [outsider, campaign, dmPage.id],
      [dm, campaign, randomUUID()],
      [dm, campaign, "not-a-page"],
      [player, campaign, dmPage.id],
      [dm, campaign, playerPage.id],
      [viewer, campaign, playerPage.id],
      [viewer, campaign, dmPage.id],
      [dm, campaign, outsidePage.id],
      [dm, randomUUID(), dmPage.id],
    ];
    for (const [who, c, page] of missing) {
      for (const res of [await preview(who, c, page), await linkedFrom(who, c, page)]) {
        assert.equal(res.statusCode, 404, res.body);
        assert.deepEqual(res.json(), notFound);
        assert.deepEqual(headersOf(res), reference);
      }
    }
    for (const res of [await match(outsider, campaign, { q: "" }), await match(dm, randomUUID(), { q: "" })]) {
      assert.equal(res.statusCode, 404);
      assert.deepEqual(res.json(), notFound);
    }
    for (const res of [await preview(null, campaign, dmPage.id), await linkedFrom(null, campaign, dmPage.id), await match(null, campaign, { q: "" })]) assert.deepEqual([res.statusCode, res.json()], [401, { error: "no_session" }]);
    assert.deepEqual((await match(viewer, campaign, { q: "" })).json(), { pages: [], exact: false });
    assert.equal((await preview(dm, campaign, dmPage.id)).headers["cache-control"], "no-store");
    for (const res of [await linkedFrom(dm, campaign, dmPage.id), await match(dm, campaign, { q: "" })]) assert.equal(res.headers["cache-control"], "no-store");
  });

  test("each answers 409 session_changed to a request naming another session, before anything else", async () => {
    const { dm, codm, campaign } = await table();
    const page = await made(dm, campaign);
    for (const [method, url, body] of [
      ["POST", `/api/campaigns/${campaign}/pages/match`, { q: "" }],
      ["GET", `/api/campaigns/${campaign}/pages/${page.id}/preview`, undefined],
      ["GET", `/api/campaigns/${campaign}/pages/${page.id}/linked-from`, undefined],
    ] as const) {
      for (const named of [{ [PAGE_SESSION_HEADER]: "" }, { [PAGE_SESSION_HEADER]: codm.session }, { [PAGE_SESSION_HEADER]: randomUUID() }]) {
        assert.deepEqual((await call(method, url, dm, body, app, named)).json(), { error: "session_changed" }, url);
      }
    }
  });
});

describe("CSRF", () => {
  test("the match route refuses a cross-site request and text/plain", async () => {
    const { dm, campaign } = await table();
    const url = `/api/campaigns/${campaign}/pages/match`;
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }]) {
      const res = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "content-type": "application/json", cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: dm.session, ...headers }, payload: JSON.stringify({ q: "" }) });
      assert.deepEqual([res.statusCode, res.json()], [403, { error: "cross_origin" }]);
    }
    const plain = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "text/plain", cookie: `hoard=${dm.cookie}`, [PAGE_SESSION_HEADER]: dm.session }, payload: JSON.stringify({ q: "" }) });
    assert.equal(plain.statusCode, 415);
  });
});

describe("personal data and logs", () => {
  test("no answer holds an email address, and no log line holds a title, a sentence, a match's text, a name or a cookie", async () => {
    // A match's own text, planted through every route that reads one.
    const { dm, campaign } = await table();
    const typed = canary("Canary typed");
    await match(dm, campaign, { q: typed });
    await match(dm, campaign, { q: typed, types: ["person"] });
    assert.ok(answers.length > 100);
    const all = answers.join("\n");
    for (const address of addresses) assert.equal(all.includes(address), false, "an address in an answer");
    const lines = log.lines.join("");
    assert.ok(lines.includes("page created"));
    for (const word of canaries) assert.equal(lines.includes(word), false, word);
  });
});
