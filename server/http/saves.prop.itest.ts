import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import type { Role } from "#shared/campaigns.ts";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { hashPassword } from "../auth/passwords.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import { freshIp, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { projectLinkedFrom, projectLinks } from "../pages/project.ts";
import { purgePages } from "../pages/purge.ts";
import { LogCapture } from "../testing.ts";

/**
 * Section 6's randomized test for section 12's Saves row
 * (docs/design/m3-pages.md): body saves, properties, **Delete page**,
 * **Restore**, **Delete now**, the purge, role changes, removals, leaves
 * with and without Leave's box, **Free this seat now**, account and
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
 *   and again after them, Leave's box, Delete now, Free this seat now,
 *   freed departures' pages awaiting the purge, the purge and account and
 *   campaign deletions included (OPUS-27).
 * - **Link maps and Linked from name only readable pages outside the
 *   trash**, for every member and every page they read.
 *
 * No request answers a `5xx`.
 */

const { seed, runs } = runSettings(process.env);
const PASSWORD = "otter-lantern-maple-harbor-kettle";
const PEOPLE = 4;
const PAGES = 4;
const DAY = 86_400_000;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
const pools: pg.Pool[] = [];
const apps: FastifyInstance[] = [];
let passwordHash: string;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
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
  | { kind: "save"; who: number | null; page: number; mention: number | null; stale: boolean }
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
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 8, arbitrary: fc.record({ kind: fc.constant("save" as const), who: writer, page, mention: fc.option(page, { nil: null }), stale: fc.constantFrom(false, false, false, true) }) },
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

/** What one run starts from: its accounts, campaign and pages with each page's maker, and the accepted saves its requests collect. */
type Run = { who: Who[]; campaign: string; name: string; pages: string[]; makers: number[]; revs: number[]; accepted: Accepted[]; problems: string[] };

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

/** A body of one paragraph that carries `marker`, with a mention under a new handle when `target` is given. */
function bodyOf(marker: string, target: string | null): { doc: unknown; newLinks: Record<string, string> } {
  if (target === null) return { doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: marker }] }] }, newLinks: {} };
  const handle = randomUUID();
  return {
    doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `${marker} met ` }, { type: "pageMention", attrs: { link: handle, text: "Someone" } }] }] },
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
      const { doc, newLinks } = bodyOf(marker, o.mention === null ? null : pages[o.mention]!);
      const res = await inject(by(o.who, o.page), "POST", `${at(o.page)}/body`, { baseRev, saveId, doc, newLinks });
      if (res.statusCode === 200) {
        const rev = res.json<{ bodyRev: number }>().bodyRev;
        run.accepted.push({ page: pages[o.page]!, rev, saveId, marker });
        run.revs[o.page] = Math.max(run.revs[o.page]!, rev);
      } else if (res.statusCode === 409 && res.json<{ error: string }>().error === "page_changed") {
        run.revs[o.page] = Math.max(run.revs[o.page]!, res.json<{ bodyRev: number }>().bodyRev);
      }
      return res;
    }
    case "title":
      return inject(by(o.who, o.page), "POST", `${at(o.page)}/properties`, { title: `Title ${randomUUID().slice(0, 4)}` });
    case "location":
      return inject(by(o.who, o.page), "POST", `${at(o.page)}/properties`, { fields: { location: [{ pageId: pages[o.target]! }] } });
    case "trash":
      return inject(by(o.who, o.page), "DELETE", at(o.page));
    case "restore":
      return inject(by(o.who, o.page), "POST", `${at(o.page)}/restore`, {});
    case "deleteNow":
      // Delete page first, as the trash's own step follows it, so Delete now meets a page in the trash.
      await inject(by(o.who, o.page), "DELETE", at(o.page));
      return inject(by(o.who, o.page), "DELETE", `/api/campaigns/${campaign}/trash/${pages[o.page]!}`);
    case "age": {
      const long = new Date(Date.now() - 31 * DAY);
      // A page not in the trash goes there too, as by a former member, so the purge has pages to delete.
      if (o.what === "trash") await owner.query("update pages set trashed_at = $2 where id = $1", [pages[o.page]!, long]);
      else if (o.what === "detach") await owner.query("update page_links set detached_at = $2 where source_page_id = $1 and detached_at is not null", [pages[o.page]!, long]);
      else await owner.query("update page_owner_departures set departed_at = $2 where campaign_id = $1", [campaign, long]);
      if (o.purge) await purged(pool);
      return null;
    }
    case "purge":
      await purged(pool);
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
      run.problems.push(...(await countProblems(campaign)));
      return null;
  }
}

/** The cleanup's purge, as one app instance runs it. */
async function purged(pool: pg.Pool): Promise<void> {
  await purgePages(pool, { info: () => undefined, warn: () => undefined });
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

test("body saves, properties, the trash, the purge, departures, seats, account and campaign deletions and archives sent at once through two app instances keep the saves' invariants", async () => {
  await fc.assert(
    fc.asyncProperty(setup, fc.array(request, { minLength: 4, maxLength: 14 }), async (made, requests) => {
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
      const run: Run = { who, campaign, name, pages, makers: [0, 0, 2, 1], revs: pages.map(() => 0), accepted: [], problems: [] };
      const answers = await Promise.all(
        requests.map(async (r) => {
          await delay(r.wait);
          return send(r.op, apps[r.app]!, pools[r.app]!, run);
        }),
      );
      for (const [i, res] of answers.entries()) {
        if (res === null) continue;
        assert.ok([200, 204, 400, 401, 403, 404, 409, 429].includes(res.statusCode), `${requests[i]!.op.kind}: ${res.statusCode} ${res.body}`);
      }
      // Counts hold after every commit, while the requests ran and after them.
      assert.deepEqual(run.problems, [], "counts while the requests ran");
      assert.deepEqual(await countProblems(campaign), [], "counts after them");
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
      assert.deepEqual(await linkProblems(campaign), []);
    }),
    { seed, numRuns: runs ?? 60 },
  );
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
