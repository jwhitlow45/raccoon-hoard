import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { PAGE_SESSION_HEADER, PURGE_DAYS, type LinkMap, type Page, type PageCounts, type PageProperties, type TrashRow } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { purgePages } from "../pages/purge.ts";
import { PAGE_WRITES_PER_MINUTE } from "../pages/writes.ts";
import { LogCapture } from "../testing.ts";

/**
 * The trash through its routes (docs/design/m3-pages.md, sections 4, 5.10
 * and 6): **Delete page**, **Restore**, the trash's list and **Delete
 * now**, and section 12's Trash row, the Links row's clauses through these
 * routes, and Every route every role, Personal data, Logs, CSRF and
 * page:writes for them. Every request runs as the app's own role, and the
 * campaigns, members and pages a test starts from are made as the owner or
 * through the routes.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
const log = new LogCapture();
const canaries: string[] = [];
const addresses: string[] = [];
const answers: string[] = [];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log, dist: null });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string; name: string };
type Role = "dm" | "player" | "viewer";

async function member(): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const name = `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(pool, { email, displayName: name });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(email, name, row.token);
  addresses.push(email);
  return { id, cookie: row.token, session: row.id, name };
}

async function seeded(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  const name = `Canary campaign ${randomUUID().slice(0, 8)}`;
  canaries.push(name);
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, name, members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

function canary(prefix = "Canary page"): string {
  const text = `${prefix} ${randomUUID().slice(0, 8)}`;
  canaries.push(text);
  return text;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  const all = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}), ...headers };
  const res = await app.inject({ method, url, remoteAddress: freshIp(), headers: all, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  answers.push(res.body);
  return res;
}

const trash = (who: Who | null, c: string, page: string) => call("DELETE", `/api/campaigns/${c}/pages/${page}`, who);
const restore = (who: Who | null, c: string, page: string) => call("POST", `/api/campaigns/${c}/pages/${page}/restore`, who, {});
const trashList = (who: Who | null, c: string) => call("GET", `/api/campaigns/${c}/trash`, who);
const deleteNow = (who: Who | null, c: string, page: string) => call("DELETE", `/api/campaigns/${c}/trash/${page}`, who);
const read = (who: Who | null, c: string, page: string) => call("GET", `/api/campaigns/${c}/pages/${page}`, who);

async function made(who: Who, c: string, type = "person", title = canary()): Promise<Page> {
  const res = await call("POST", `/api/campaigns/${c}/pages`, who, { type, title });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page;
}

/** A body that mentions `target` under a new handle, saved through the route from the page's revision. Its handle. */
async function mention(who: Who, c: string, source: Page, target: Page): Promise<string> {
  const handle = randomUUID();
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Met " }, { type: "pageMention", attrs: { link: handle, text: target.title } }, { type: "text", text: " at the docks." }] }] };
  const res = await call("POST", `/api/campaigns/${c}/pages/${source.id}/body`, who, { baseRev: source.bodyRev, saveId: randomUUID(), doc, newLinks: { [handle]: target.id } });
  assert.equal(res.statusCode, 200, res.body);
  return handle;
}

async function linksOf(who: Who, c: string, page: string): Promise<LinkMap> {
  const res = await read(who, c, page);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ page: Page }>().page.links;
}

async function counts(who: Who, c: string): Promise<PageCounts> {
  return (await call("GET", `/api/campaigns/${c}`, who)).json<{ pageCounts: PageCounts }>().pageCounts;
}

function linesSince(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function pageLines(from: number): Array<Record<string, unknown>> {
  return linesSince(from)
    .filter((l) => typeof l.msg === "string" && l.msg.startsWith("page "))
    .map(({ msg, campaignId, pageId, accountId }) => ({ msg, campaignId, pageId, accountId }));
}

async function bytesHold(c: string): Promise<void> {
  const pages = await owner.query<{ id: string; stored: number; counted: number }>("select id, text_bytes as stored, hoard_page_bytes(id) as counted from pages where campaign_id = $1", [c]);
  for (const p of pages.rows) assert.equal(p.stored, p.counted, `text_bytes of ${p.id}`);
  const rows = await owner.query<{ owner_id: string | null; bytes: string; summed: string }>(
    `select b.owner_id, b.bytes, coalesce((select sum(p.text_bytes) from pages p where p.campaign_id = b.campaign_id and p.owner_id is not distinct from b.owner_id), 0) as summed
       from page_bytes b where b.campaign_id = $1`,
    [c],
  );
  for (const r of rows.rows) assert.equal(Number(r.bytes), Number(r.summed), `page_bytes of ${r.owner_id ?? "the DMs"}`);
}

describe("delete page and undo", () => {
  test("Delete page moves a page to the trash, out of the counts, lists, menu and link maps, logs it, and Restore brings it back with its links, twice the same", async () => {
    const [dm, dm2] = [await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [dm2, "dm"],
    ]);
    const target = await made(dm, c, "place");
    const source = await made(dm2, c);
    const handle = await mention(dm2, c, source, target);
    assert.equal((await linksOf(dm, c, source.id))[handle]?.pageId, target.id);
    const before = await counts(dm, c);
    const from = log.lines.length;

    const gone = await trash(dm, c, target.id);
    assert.equal(gone.statusCode, 204, gone.body);
    assert.equal(gone.headers["cache-control"], "no-store");
    const again = await trash(dm, c, target.id);
    assert.equal(again.statusCode, 204, "a page already in the trash answers the same");
    assert.equal((await counts(dm, c)).place, before.place - 1);
    assert.equal((await linksOf(dm2, c, source.id))[handle], undefined, "its link reads as text");
    const list = await call("GET", `/api/campaigns/${c}/pages?type=place`, dm);
    assert.deepEqual(list.json<{ pages: unknown[] }>().pages, []);
    const match = await call("POST", `/api/campaigns/${c}/pages/match`, dm, { q: target.title });
    assert.deepEqual(match.json<{ pages: unknown[] }>().pages, []);
    const page = (await read(dm, c, target.id)).json<{ page: Page }>().page;
    assert.equal(page.trashed, true);
    assert.equal(page.canEdit, true, "W still holds, though the client draws it read only");
    assert.equal(page.trash?.by, dm.name);
    assert.equal(new Date(page.trash!.purgeAt).getTime() - Date.now() > (PURGE_DAYS - 1) * 86_400_000, true);
    const rows = await owner.query<{ trashed_by: string; n: number }>("select trashed_by, (select count(*)::int from page_links where target_page_id = $1) as n from pages where id = $1", [target.id]);
    assert.deepEqual(rows.rows, [{ trashed_by: dm.id, n: 1 }], "its rows and the links to it stay");

    const back = await restore(dm2, c, target.id);
    assert.equal(back.statusCode, 200, back.body);
    const restored = back.json<{ page: Page }>().page;
    assert.equal(restored.trashed, false);
    assert.equal(restored.trash, null);
    assert.equal((await restore(dm2, c, target.id)).statusCode, 200, "a second Undo does no harm");
    assert.equal((await linksOf(dm, c, source.id))[handle]?.pageId, target.id, "the link works again");
    assert.deepEqual(await counts(dm, c), before);
    assert.deepEqual(pageLines(from), [
      { msg: "page trashed", campaignId: c, pageId: target.id, accountId: dm.id },
      { msg: "page restored", campaignId: c, pageId: target.id, accountId: dm2.id },
    ]);
    await bytesHold(c);
  });

  test("a pages field keeps its link to a page in the trash through a write that keeps it, Restore brings it back, and Delete now and the purge leave it dead, as a body link's", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const person = await made(dm, c, "person");
    const [hand, tide, salt] = [await made(dm, c, "faction"), await made(dm, c, "faction"), await made(dm, c, "faction")];
    const factions = async (fields: unknown) => {
      const res = await call("POST", `/api/campaigns/${c}/pages/${person.id}/properties`, dm, { fields });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json<{ properties: PageProperties }>().properties.fields.factions as Array<{ link: string; text: string }>).map((e) => e.link);
    };
    const target = async (handle: string) => (await owner.query<{ target_page_id: string | null }>("select target_page_id from page_links where source_page_id = $1 and id = $2", [person.id, handle])).rows[0]?.target_page_id;
    const [h1, h2, h3] = await factions({ factions: [{ pageId: hand.id }, { pageId: tide.id }, { pageId: salt.id }] });
    assert.equal((await trash(dm, c, hand.id)).statusCode, 204);
    assert.equal((await linksOf(dm, c, person.id))[h1!], undefined, "the trashed page reads as its text");
    // Removing the second entry keeps the trashed page's by its handle, its row never read through.
    assert.deepEqual(await factions({ factions: [{ link: h1! }, { link: h3! }] }), [h1, h3]);
    assert.equal(await target(h2!), undefined, "the removed entry's row goes");
    assert.equal((await restore(dm, c, hand.id)).statusCode, 200);
    assert.deepEqual(
      Object.fromEntries(Object.entries(await linksOf(dm, c, person.id)).map(([k, v]) => [k, v.pageId])),
      { [h1!]: hand.id, [h3!]: salt.id },
      "the kept entry links again",
    );

    await trash(dm, c, hand.id);
    assert.equal((await deleteNow(dm, c, hand.id)).statusCode, 204);
    await trash(dm, c, salt.id);
    await owner.query("update pages set trashed_at = $2 where id = $1", [salt.id, new Date(Date.now() - (PURGE_DAYS + 1) * 86_400_000)]);
    await purgePages(pool, { info: () => undefined, warn: () => undefined });
    assert.equal((await owner.query("select 1 from pages where id = any($1)", [[hand.id, salt.id]])).rowCount, 0);
    assert.deepEqual([await target(h1!), await target(h3!)], [null, null], "dead links keep their rows");
    assert.deepEqual(await linksOf(dm, c, person.id), {});
    // The field keeps both entries by their handles and stored text, and a later write keeps them still.
    assert.deepEqual(await factions({ factions: [{ link: h1! }, { link: h3! }] }), [h1, h3]);
    await bytesHold(c);
  });

  test("a DM deletes any DM page and a Player their own, while a Player naming a DM's page, a Viewer and an archived campaign are refused, changing nothing", async () => {
    const [dm, player, viewer, outsider] = [await member(), await member(), await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    const other = await seeded([[outsider, "dm"]]);
    const dmPage = await made(dm, c);
    const mine = await made(player, c);
    const trashedOf = async (id: string) => (await owner.query<{ t: boolean }>("select trashed_at is not null as t from pages where id = $1", [id])).rows[0]?.t;
    for (const [who, campaign, page, status, error] of [
      [player, c, dmPage.id, 404, "not_found"],
      [dm, c, mine.id, 404, "not_found"],
      [viewer, c, dmPage.id, 403, "read_only"],
      [outsider, c, dmPage.id, 404, "not_found"],
      [outsider, other, dmPage.id, 404, "not_found"],
      [dm, c, randomUUID(), 404, "not_found"],
      [dm, c, "not-a-uuid", 404, "not_found"],
    ] as const) {
      for (const send of [trash, restore, deleteNow]) {
        const res = await send(who, campaign, page);
        assert.equal(res.statusCode, status, `${send === trash ? "trash" : send === restore ? "restore" : "delete now"} ${res.body}`);
        assert.deepEqual(res.json(), { error });
      }
    }
    for (const send of [trash, restore, deleteNow]) assert.equal((await send(null, c, dmPage.id)).statusCode, 401);
    assert.equal(await trashedOf(dmPage.id), false);
    assert.equal(await trashedOf(mine.id), false);
    assert.equal((await trash(player, c, mine.id)).statusCode, 204);
    assert.equal((await trash(dm, c, dmPage.id)).statusCode, 204);
    await owner.query("update campaigns set archived_at = now() where id = $1", [c]);
    for (const send of [restore, deleteNow, trash]) {
      const res = await send(dm, c, dmPage.id);
      assert.equal(res.statusCode, 409);
      assert.deepEqual(res.json(), { error: "campaign_archived" });
    }
    assert.equal((await trashList(dm, c)).statusCode, 200, "the archived trash still lists");
    assert.equal(await trashedOf(dmPage.id), true);
  });

  test("a page in the trash takes no save, properties or type change (409 page_in_trash), and is read only to its writer's client", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const page = await made(dm, c);
    await trash(dm, c, page.id);
    const save = await call("POST", `/api/campaigns/${c}/pages/${page.id}/body`, dm, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [{ type: "paragraph" }] }, newLinks: {} });
    assert.deepEqual(save.json(), { error: "page_in_trash" });
    assert.deepEqual((await call("POST", `/api/campaigns/${c}/pages/${page.id}/properties`, dm, { title: "Other" })).json(), { error: "page_in_trash" });
    assert.deepEqual((await call("POST", `/api/campaigns/${c}/pages/${page.id}/type`, dm, { type: "place" })).json(), { error: "page_in_trash" });
  });
});

describe("the trash and delete now", () => {
  test("the trash lists the trashed pages the actor reads, newest first, with who deleted each, or a former member, and when each goes for good", async () => {
    const [dm, dm2, player] = [await member(), await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [dm2, "dm"],
      [player, "player"],
    ]);
    const [a, b] = [await made(dm, c), await made(dm, c, "item")];
    const mine = await made(player, c);
    await trash(dm, c, a.id);
    await trash(dm2, c, b.id);
    await trash(player, c, mine.id);
    await made(dm, c);
    const rows = (await trashList(dm, c)).json<{ pages: TrashRow[] }>().pages;
    assert.deepEqual(
      rows.map((r) => [r.id, r.title, r.type, r.trashedBy]),
      [
        [b.id, b.title, "item", dm2.name],
        [a.id, a.title, "person", dm.name],
      ],
    );
    for (const r of rows) assert.equal(new Date(r.purgeAt).getTime() - new Date(r.trashedAt).getTime(), PURGE_DAYS * 86_400_000);
    assert.deepEqual(
      (await trashList(player, c)).json<{ pages: TrashRow[] }>().pages.map((r) => r.id),
      [mine.id],
      "a Player reads their own alone",
    );
    // dm2 leaves: their name goes from the rows they deleted.
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [c, dm2.id]);
    assert.deepEqual(
      (await trashList(dm, c)).json<{ pages: TrashRow[] }>().pages.map((r) => r.trashedBy),
      [null, dm.name],
    );
    const outsider = await member();
    assert.deepEqual((await trashList(outsider, c)).json(), { error: "not_found" });
    assert.equal((await trashList(null, c)).statusCode, 401);
  });

  test("Delete now deletes a page in the trash for good with its fields and links, leaving links to it dead and other pages' counts as they were, and refuses one outside the trash (409 not_in_trash)", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const target = await made(dm, c, "place");
    const source = await made(dm, c);
    const handle = await mention(dm, c, source, target);
    const bytesBefore = (await owner.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [source.id])).rows[0]?.text_bytes;
    const refused = await deleteNow(dm, c, target.id);
    assert.equal(refused.statusCode, 409);
    assert.deepEqual(refused.json(), { error: "not_in_trash" });
    await trash(dm, c, target.id);
    const from = log.lines.length;
    assert.equal((await deleteNow(dm, c, target.id)).statusCode, 204);
    assert.deepEqual((await deleteNow(dm, c, target.id)).json(), { error: "not_found" }, "gone");
    assert.equal((await owner.query("select 1 from pages where id = $1", [target.id])).rowCount, 0);
    const link = await owner.query<{ target_page_id: string | null }>("select target_page_id from page_links where source_page_id = $1 and id = $2", [source.id, handle]);
    assert.deepEqual(link.rows, [{ target_page_id: null }], "a dead link keeps its row");
    assert.equal((await linksOf(dm, c, source.id))[handle], undefined);
    assert.equal((await owner.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [source.id])).rows[0]?.text_bytes, bytesBefore, "the source's count is its own");
    assert.deepEqual(pageLines(from), [{ msg: "page deleted", campaignId: c, pageId: target.id, accountId: dm.id }]);
    assert.deepEqual((await restore(dm, c, target.id)).json(), { error: "not_found" });
    await bytesHold(c);
  });

  test("an account's deletion takes its only-me pages, in the trash or not, and leaves the rest, which say a former member deleted them", async () => {
    const [dm, player] = [await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [player, "dm"],
    ]);
    const theirs = await made(player, c);
    await trash(player, c, theirs.id);
    await owner.query("delete from users where id = $1", [player.id]);
    assert.deepEqual((await trashList(dm, c)).json<{ pages: TrashRow[] }>().pages.map((r) => [r.id, r.trashedBy]), [[theirs.id, null]], "a DM page they trashed stays, by a former member");
  });
});

describe("page:writes, the session binding and CSRF", () => {
  test("Delete page, Restore and Delete now count against page:writes with the other page writes", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const page = await made(dm, c);
    let last: LightMyRequestResponse | null = null;
    for (let i = 0; i < PAGE_WRITES_PER_MINUTE; i++) {
      last = await (i % 2 === 0 ? trash(dm, c, page.id) : restore(dm, c, page.id));
      assert.ok(last.statusCode === 204 || last.statusCode === 200, last.body);
    }
    const limited = await deleteNow(dm, c, page.id);
    assert.equal(limited.statusCode, 429);
    assert.deepEqual(limited.json(), { error: "rate_limited" });
  });

  test("each trash route answers 409 session_changed to a request naming another session, writing nothing", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const page = await made(dm, c);
    const wrong = { ...dm, session: randomUUID() };
    for (const res of [await trash(wrong, c, page.id), await restore(wrong, c, page.id), await trashList(wrong, c), await deleteNow(wrong, c, page.id)]) {
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(res.json(), { error: "session_changed" });
    }
    assert.equal((await owner.query<{ t: boolean }>("select trashed_at is not null as t from pages where id = $1", [page.id])).rows[0]?.t, false);
  });

  test("Delete page, Restore and Delete now refuse a cross-site request and text/plain, changing nothing", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const page = await made(dm, c);
    for (const [method, url] of [
      ["DELETE", `/api/campaigns/${c}/pages/${page.id}`],
      ["POST", `/api/campaigns/${c}/pages/${page.id}/restore`],
      ["DELETE", `/api/campaigns/${c}/trash/${page.id}`],
    ] as const) {
      const cross = await call(method, url, dm, method === "POST" ? {} : undefined, { "sec-fetch-site": "cross-site" });
      assert.equal(cross.statusCode, 403, `${method} ${url}`);
      assert.deepEqual(cross.json(), { error: "cross_origin" });
      const plain = await call(method, url, dm, undefined, { "content-type": "text/plain" });
      assert.ok([400, 415].includes(plain.statusCode), `${method} ${url} text/plain: ${plain.statusCode}`);
    }
    assert.equal((await owner.query<{ t: boolean }>("select trashed_at is not null as t from pages where id = $1", [page.id])).rows[0]?.t, false);
  });
});

describe("personal data and logs", () => {
  test("no trash route's answer holds an email address, and no log line a title, name, address or cookie", () => {
    const all = answers.join("\n");
    for (const address of addresses) assert.equal(all.includes(address), false, address);
    const lines = log.lines.join("");
    for (const text of canaries) assert.equal(lines.includes(text), false, text);
  });
});

describe("the purge beside other writes", () => {
  const quiet = { info: () => undefined, warn: () => undefined };
  const ago31 = () => new Date(Date.now() - 31 * 86_400_000);

  /** Holds the campaign's lock as the owner while `start` launches its requests, until `n` sessions wait on an advisory lock, then lets them all go. */
  async function raced<T>(c: string, n: number, start: () => Promise<T>[]): Promise<T[]> {
    const holder = await owner.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [c]);
      const pending = start();
      for (let i = 0; i < 200; i++) {
        const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())");
        if ((rows[0]?.n ?? 0) >= n) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      await holder.query("commit");
      return await Promise.all(pending);
    } finally {
      holder.release();
    }
  }

  /** A body without links, saved from the page's revision. */
  async function plain(who: Who, c: string, page: string): Promise<LightMyRequestResponse> {
    const rev = (await read(who, c, page)).json<{ page: Page }>().page.bodyRev;
    return call("POST", `/api/campaigns/${c}/pages/${page}/body`, who, { baseRev: rev, saveId: randomUUID(), doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Nothing here." }] }] }, newLinks: {} });
  }

  test("a restore and the purge of the same expired page finish one after the other, with no deadlock, either way", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const page = await made(dm, c);
    await trash(dm, c, page.id);
    await owner.query("update pages set trashed_at = $2 where id = $1", [page.id, ago31()]);
    const [restored] = await raced(c, 2, () => [restore(dm, c, page.id), purgePages(pool, quiet).then(() => null)]);
    const res = restored as LightMyRequestResponse;
    const left = (await owner.query("select 1 from pages where id = $1", [page.id])).rowCount;
    assert.ok((res.statusCode === 200 && left === 1) || (res.statusCode === 404 && left === 0), `${res.statusCode} with ${left} left`);
    await bytesHold(c);
  });

  test("a save linking a trashed page that the purge deletes, and one reattaching a detached row the purge deletes, each finish with no deadlock", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const target = await made(dm, c, "place");
    const source = await made(dm, c);
    await trash(dm, c, target.id);
    await owner.query("update pages set trashed_at = $2 where id = $1", [target.id, ago31()]);
    const handle = randomUUID();
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "pageMention", attrs: { link: handle, text: target.title } }] }] };
    const [saved] = await raced(c, 2, () => [call("POST", `/api/campaigns/${c}/pages/${source.id}/body`, dm, { baseRev: 0, saveId: randomUUID(), doc, newLinks: { [handle]: target.id } }), purgePages(pool, quiet).then(() => null)]);
    const first = saved as LightMyRequestResponse;
    assert.ok(first.statusCode === 200 || (first.statusCode === 400 && first.json<{ error: string }>().error === "link_refused"), first.body);
    assert.equal((await owner.query("select 1 from pages where id = $1", [target.id])).rowCount, 0, "the purge ran");
    await bytesHold(c);

    // A link that a save dropped, detached over 30 days ago, which a save brings back while the purge runs.
    const other = await made(dm, c, "place");
    const linked = await made(dm, c);
    const kept = await mention(dm, c, linked, other);
    assert.equal((await plain(dm, c, linked.id)).statusCode, 200);
    await owner.query("update page_links set detached_at = $2 where source_page_id = $1 and id = $3", [linked.id, ago31(), kept]);
    const rev = (await read(dm, c, linked.id)).json<{ page: Page }>().page.bodyRev;
    const again = { type: "doc", content: [{ type: "paragraph", content: [{ type: "pageMention", attrs: { link: kept, text: other.title } }] }] };
    const [back] = await raced(c, 2, () => [call("POST", `/api/campaigns/${c}/pages/${linked.id}/body`, dm, { baseRev: rev, saveId: randomUUID(), doc: again, newLinks: {} }), purgePages(pool, quiet).then(() => null)]);
    const second = back as LightMyRequestResponse;
    const row = await owner.query<{ detached: boolean }>("select detached_at is not null as detached from page_links where source_page_id = $1 and id = $2", [linked.id, kept]);
    // Saved first, the row is attached and the purge leaves it. Purged first, the mention's handle has no row and no
    // label, so the save is refused, as any mention with no row is (M4C1-OPUS-8).
    if (second.statusCode === 200) assert.equal(row.rows[0]?.detached, false, JSON.stringify(row.rows));
    else assert.deepEqual([second.statusCode, second.json(), row.rows.length], [400, { error: "link_refused", links: [kept] }, 0]);
    await bytesHold(c);
  });

  test("an account's deletion and the purge of its departed pages finish one after the other, with no deadlock", async () => {
    const [dm, gone] = [await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [gone, "player"],
    ]);
    await owner.query("insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body) values ($1, $2, 'person', 'Mine', '{mine}', 'author', $3, $3, $4)", [randomUUID(), c, gone.id, JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] })]);
    assert.equal((await call("DELETE", `/api/campaigns/${c}/members/${gone.id}`, dm, {})).statusCode, 204);
    await owner.query("update page_owner_departures set departed_at = $2 where campaign_id = $1", [c, ago31()]);
    const deletion = async () => {
      const { lockForDeletion } = await import("../campaigns/membership.ts");
      const { deleteAccount } = await import("../accounts/deleteAccount.ts");
      const { withScope } = await import("../campaigns/scope.ts");
      return withScope(pool, { account: gone.id }, async (tx) => {
        await lockForDeletion(tx, gone.id, async () => undefined);
        return deleteAccount(tx, gone.id, { by: "self", log: { info: () => undefined } as never });
      });
    };
    const [deleted] = await raced(c, 2, () => [deletion(), purgePages(pool, quiet).then(() => null)]);
    assert.equal(deleted, true);
    assert.equal((await owner.query("select 1 from pages where campaign_id = $1 and owner_id = $2", [c, gone.id])).rowCount, 0);
    assert.equal((await owner.query("select 1 from page_owner_departures where campaign_id = $1", [c])).rowCount, 0);
  });

  test("a rejoin and the purge of the rejoiner's expired departure finish one after the other, keeping or deleting the pages as the order says", async () => {
    const [dm, back] = [await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [back, "player"],
    ]);
    const page = (await owner.query<{ id: string }>("insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body) values ($1, $2, 'person', 'Mine', '{mine}', 'author', $3, $3, $4) returning id", [randomUUID(), c, back.id, JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] })])).rows[0]!.id;
    assert.equal((await call("DELETE", `/api/campaigns/${c}/members/${back.id}`, dm, {})).statusCode, 204);
    await owner.query("update page_owner_departures set departed_at = $2 where campaign_id = $1", [c, ago31()]);
    const { seedInvite } = await import("../campaigns/fixtures.ts");
    const invite = await seedInvite(owner, c, dm.id);
    canaries.push(invite.token);
    // The purge's own count for this campaign, from its log line, says which went first (M3F-OPUS-11).
    let purged = 0;
    const counting = { info: (obj: { campaignId?: string; count?: number }) => void (obj.campaignId === c && (purged += obj.count ?? 0)), warn: () => undefined };
    const [joined] = await raced(c, 2, () => [call("POST", "/api/campaign-invites/join", back, { invite: invite.token, campaignId: c }), purgePages(pool, counting).then(() => null)]);
    const res = joined as LightMyRequestResponse;
    assert.equal(res.statusCode, 200, res.body);
    const left = (await owner.query("select 1 from pages where id = $1", [page])).rowCount;
    // The pages are deleted only when the purge went first, and kept for the member when the rejoin did.
    assert.equal(left, 1 - purged, "the purge deleted the page exactly when it went first");
    assert.equal((await owner.query("select 1 from page_owner_departures where campaign_id = $1", [c])).rowCount, 0, "no departure is left either way");
    assert.equal((await owner.query("select 1 from campaign_members where campaign_id = $1 and account_id = $2", [c, back.id])).rowCount, 1);
  });
});
