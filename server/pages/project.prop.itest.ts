import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { PAGE_LIST_SIZE, type FieldValue, type LinkMap, type Page as PageAnswer, type PageCounts, type PageListRow, type PageSort } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS, type PageType } from "#shared/pageTypes.ts";
import { withScope } from "../campaigns/scope.ts";
import { EMPTY_BODY, insertAccount, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { projectCounts, projectList, projectPage, projectProperties, type ListAnswer } from "./project.ts";

/**
 * The projection against an independent visibility model
 * (docs/design/m3-pages.md, section 12, Projection, M3-ASTRA-06, SEC-05,
 * OPUS-6), as far as commit 2 builds it: the page answer with its fields
 * and link map, the properties answer, the counts and the lists with their
 * cursors. Random campaigns, members of every role or none, archives,
 * pages of both audiences owned by members, former members and members
 * whose role changed since, in the trash or not, with Status and Other
 * names, and links from readable sources to unreadable, trashed, deleted
 * and detached targets. Every output of project.ts, run as the app's role,
 * must equal the model's for every account in every campaign scope, and a
 * change confined to rows an account cannot read must change none of its
 * answers. The model reads nothing from the database: it is written from
 * section 2's R and section 4's answers alone.
 */

const { seed, runs } = runSettings(process.env);
const ACCOUNTS = 5;
const ROLES = ["dm", "player", "viewer"] as const;
type Role = (typeof ROLES)[number];
/** Few types and two-letter titles, so lists hold ties and pages of other types, and the database's collation and the model's order agree. */
const TYPES = ["person", "place", "character"] as const satisfies readonly PageType[];
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;
let accounts: string[];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url });
  accounts = [];
  for (let i = 0; i < ACCOUNTS; i++) accounts.push(await insertAccount(owner));
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

type PageModel = {
  id: string;
  campaign: number;
  type: PageType;
  title: string;
  owner: number | null;
  trashed: boolean;
  updatedAt: number;
  fields: Record<string, FieldValue>;
};
type LinkModel = { source: number; handle: string; target: number | null; part: string; detached: boolean };
type World = { campaigns: Array<{ id: string; roles: Array<Role | null>; archived: boolean }>; pages: PageModel[]; links: LinkModel[] };

const titleShape = fc.array(fc.constantFrom("a", "b"), { minLength: 1, maxLength: 2 }).map((t) => t.join(""));
const pageShape = fc.record({
  campaign: fc.nat({ max: 1 }),
  type: fc.constantFrom(...TYPES),
  title: titleShape,
  owner: fc.option(fc.nat({ max: ACCOUNTS - 1 }), { nil: null }),
  trashed: fc.boolean(),
  updatedAt: fc.nat({ max: 20 }),
  status: fc.option(fc.constantFrom("alive", "dead", "missing"), { nil: null }),
  otherNames: fc.option(fc.array(titleShape, { minLength: 1, maxLength: 2 }), { nil: null }),
});
const worldShape = fc.record({
  campaigns: fc.array(
    fc.record({ roles: fc.array(fc.option(fc.constantFrom(...ROLES), { nil: null }), { minLength: ACCOUNTS, maxLength: ACCOUNTS }), archived: fc.boolean() }),
    { minLength: 2, maxLength: 2 },
  ),
  pages: fc.array(pageShape, { minLength: 1, maxLength: 12 }),
  links: fc.array(fc.record({ source: fc.nat(), target: fc.option(fc.nat(), { nil: null }), part: fc.constantFrom("body", "location"), detached: fc.boolean() }), { maxLength: 8 }),
});

type Shape<A> = A extends fc.Arbitrary<infer T> ? T : never;

/** A change to rows one account cannot read: which page by place, and what. */
const changeShape = fc.record({ account: fc.nat({ max: ACCOUNTS - 1 }), campaign: fc.nat({ max: 1 }), pick: fc.nat(), what: fc.constantFrom("retitle", "trash", "untrash", "retype", "field", "delete", "add", "link") });

/** Seeds a world as the owner, in two new campaigns, and returns its model. */
async function seedWorld(shape: Shape<typeof worldShape>): Promise<World> {
  const campaigns = shape.campaigns.map((c) => ({ id: randomUUID(), roles: c.roles, archived: c.archived }));
  for (const c of campaigns) {
    await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, 'Projection', $2, case when $3 then now() end)", [c.id, accounts[0], c.archived]);
    for (const [i, role] of c.roles.entries()) if (role) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [c.id, accounts[i], role]);
  }
  const pages: PageModel[] = [];
  for (const p of shape.pages) {
    const fields: Record<string, FieldValue> = {};
    if (p.status !== null && p.type !== "place") fields.status = p.status;
    if (p.otherNames !== null) fields.other_names = p.otherNames;
    const page: PageModel = { id: randomUUID(), campaign: p.campaign, type: p.type, title: p.title, owner: p.owner, trashed: p.trashed, updatedAt: BASE + p.updatedAt * 1_000, fields };
    await insertModelPage(campaigns, page);
    pages.push(page);
  }
  const links: LinkModel[] = [];
  for (const l of shape.links) {
    const source = l.source % pages.length;
    // A link's target is in its source's campaign, as the foreign key holds it. Another campaign's page is named only by the reads below.
    const sameCampaign = pages.flatMap((p, i) => (p.campaign === pages[source]!.campaign ? [i] : []));
    const target = l.target === null ? null : (sameCampaign[l.target % sameCampaign.length] ?? null);
    const link: LinkModel = { source, handle: randomUUID(), target, part: l.part, detached: l.detached };
    await insertModelLink(campaigns, pages, link);
    links.push(link);
  }
  return { campaigns, pages, links };
}

async function insertModelPage(campaigns: World["campaigns"], page: PageModel): Promise<void> {
  await owner.query(
    `insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, updated_at, trashed_at)
     values ($1, $2, $3, $4, '{}', $5, $6, $6, $7, $8, case when $9 then now() end)`,
    [page.id, campaigns[page.campaign]!.id, page.type, page.title, page.owner === null ? "dms" : "author", page.owner === null ? null : accounts[page.owner], JSON.stringify(EMPTY_BODY), new Date(page.updatedAt), page.trashed],
  );
  for (const [key, value] of Object.entries(page.fields)) {
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, $3, $4)", [campaigns[page.campaign]!.id, page.id, key, JSON.stringify(value)]);
  }
}

async function insertModelLink(campaigns: World["campaigns"], pages: PageModel[], link: LinkModel): Promise<void> {
  const source = pages[link.source]!;
  await owner.query(
    `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at)
     values ($1, $2, $3, $4, $5, 'A sentence', 0, 1, case when $6 then now() end)`,
    [source.id, link.handle, campaigns[source.campaign]!.id, link.part, link.target === null ? null : pages[link.target]!.id, link.detached],
  );
}

// The model: section 2's R, and section 4's answers built from it.

function roleOf(w: World, account: number, campaign: number): Role | null {
  return w.campaigns[campaign]!.roles[account] ?? null;
}

function readable(w: World, account: number, campaign: number, p: PageModel): boolean {
  if (p.campaign !== campaign) return false;
  const role = roleOf(w, account, campaign);
  return p.owner === null ? role === "dm" : p.owner === account && role !== null;
}

function writable(w: World, account: number, campaign: number, p: PageModel): boolean {
  const role = roleOf(w, account, campaign);
  return readable(w, account, campaign, p) && (role === "dm" || role === "player") && !w.campaigns[campaign]!.archived;
}

function linkMapOf(w: World, account: number, campaign: number, source: number): LinkMap {
  const map: LinkMap = {};
  const shown = w.links.filter((l) => l.source === source && !l.detached && l.target !== null).sort((a, b) => (a.handle < b.handle ? -1 : 1));
  for (const l of shown) {
    const t = w.pages[l.target!]!;
    if (!readable(w, account, campaign, t) || t.trashed) continue;
    map[l.handle] = { pageId: t.id, title: t.title, type: t.type, status: typeof t.fields.status === "string" ? t.fields.status : null, part: l.part };
  }
  return map;
}

function pageOf(w: World, account: number, campaign: number, id: string): PageAnswer | null {
  const i = w.pages.findIndex((p) => p.id === id);
  const p = w.pages[i];
  if (!p || !readable(w, account, campaign, p)) return null;
  return {
    id: p.id,
    type: p.type,
    title: p.title,
    audience: p.owner === null ? "dms" : "author",
    fields: Object.fromEntries(Object.entries(p.fields).sort(([a], [b]) => (a < b ? -1 : 1))),
    body: EMPTY_BODY,
    bodyRev: 0,
    links: linkMapOf(w, account, campaign, i),
    updatedAt: new Date(p.updatedAt).toISOString(),
    canEdit: writable(w, account, campaign, p),
    trashed: p.trashed,
  };
}

function countsOf(w: World, account: number, campaign: number): PageCounts {
  const counts = Object.fromEntries(PAGE_TYPE_KEYS.map((t) => [t, 0])) as PageCounts;
  for (const p of w.pages) if (readable(w, account, campaign, p) && !p.trashed) counts[p.type] += 1;
  return counts;
}

function listOf(w: World, account: number, campaign: number, type: PageType, sort: PageSort, after: string | undefined): ListAnswer {
  const before = (a: PageModel, b: PageModel): boolean => (sort === "name" ? a.title < b.title || (a.title === b.title && a.id < b.id) : a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.id > b.id));
  let rows = w.pages.filter((p) => readable(w, account, campaign, p) && !p.trashed && p.type === type).sort((a, b) => (before(a, b) ? -1 : 1));
  if (after !== undefined) {
    const cursor = w.pages.find((p) => p.id === after && readable(w, account, campaign, p));
    if (!cursor) return "no_cursor";
    rows = rows.filter((p) => before(cursor, p));
  }
  const pages: PageListRow[] = rows.slice(0, PAGE_LIST_SIZE).map((p) => ({
    id: p.id,
    title: p.title,
    type: p.type,
    status: typeof p.fields.status === "string" ? p.fields.status : null,
    otherName: Array.isArray(p.fields.other_names) ? ((p.fields.other_names[0] as string | undefined) ?? null) : null,
    updatedAt: new Date(p.updatedAt).toISOString(),
  }));
  return { pages, after: rows.length > PAGE_LIST_SIZE ? (pages.at(-1)?.id ?? null) : null };
}

/** Every answer of the projection one account receives in one campaign's scope, as the projection and as the model give it. */
async function answers(w: World, account: number, campaign: number, cursors: string[], ids: string[]): Promise<{ got: unknown; want: unknown }> {
  const lists: Array<[PageType, PageSort, string | undefined]> = [];
  for (const type of TYPES) for (const sort of ["name", "changed"] as const) for (const after of [undefined, ...cursors]) lists.push([type, sort, after]);
  // One statement at a time, as a route runs them on its transaction's one connection.
  const got = await withScope(app, { account: accounts[account]!, campaign: w.campaigns[campaign]!.id }, async (tx) => {
    const id = w.campaigns[campaign]!.id;
    const pages: unknown[] = [];
    for (const pageId of ids) pages.push([await projectPage(tx, id, pageId), await projectProperties(tx, id, pageId)]);
    const counts = await projectCounts(tx, id);
    const listed: ListAnswer[] = [];
    for (const [type, sort, after] of lists) listed.push(await projectList(tx, id, { type, sort, after }));
    return { pages, counts, lists: listed };
  });
  const want = {
    pages: ids.map((id) => {
      const page = pageOf(w, account, campaign, id);
      return [page, page && { properties: { id: page.id, type: page.type, title: page.title, fields: page.fields, updatedAt: page.updatedAt }, links: page.links }];
    }),
    counts: countsOf(w, account, campaign),
    lists: lists.map(([type, sort, after]) => listOf(w, account, campaign, type, sort, after)),
  };
  return { got, want };
}

/** A page ID no page has, which every scope reads as missing. */
const randomUUIDFixed = "00000000-0000-4000-8000-000000000000";

/** Applies a change confined to rows `account` cannot read in `campaign`'s scope, to the database and the model. False when it found none to make. */
async function changeUnreadable(w: World, change: Shape<typeof changeShape>): Promise<boolean> {
  // A deleted page has no row left to change. Its ID stays in the model, so the reads still ask for it and must find nothing.
  const hidden = w.pages.map((p, i) => [p, i] as const).filter(([p]) => p.campaign >= 0 && !readable(w, change.account, change.campaign, p));
  const c = w.campaigns;
  if (change.what === "add") {
    // A page in an audience the account cannot read: another account's only-me page, or a DM page for an account that is no DM there.
    const role = roleOf(w, change.account, change.campaign);
    const ownerOf = role === "dm" ? (change.account + 1 + (change.pick % (ACCOUNTS - 1))) % ACCOUNTS : null;
    const page: PageModel = { id: randomUUID(), campaign: change.campaign, type: TYPES[change.pick % TYPES.length]!, title: "ab", owner: ownerOf, trashed: false, updatedAt: BASE + 5_000, fields: { status: "dead" } };
    if (readable(w, change.account, change.campaign, page)) return false;
    await insertModelPage(c, page);
    w.pages.push(page);
    return true;
  }
  const picked = hidden[change.pick % Math.max(1, hidden.length)];
  if (!picked) return false;
  const [page, index] = picked;
  const campaignId = c[page.campaign]!.id;
  switch (change.what) {
    case "retitle":
      page.title = page.title === "a" ? "b" : "a";
      page.updatedAt += 1_000;
      await owner.query("update pages set title = $2, updated_at = $3 where id = $1", [page.id, page.title, new Date(page.updatedAt)]);
      return true;
    case "trash":
    case "untrash":
      page.trashed = change.what === "trash";
      await owner.query("update pages set trashed_at = case when $2 then now() end where id = $1", [page.id, page.trashed]);
      return true;
    case "retype":
      page.type = TYPES[(TYPES.indexOf(page.type as (typeof TYPES)[number]) + 1) % TYPES.length]!;
      await owner.query("update pages set type = $2 where id = $1", [page.id, page.type]);
      return true;
    case "field":
      page.fields.other_names = ["b"];
      await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'other_names', '[\"b\"]') on conflict (page_id, key) do update set value = excluded.value", [campaignId, page.id]);
      return true;
    case "delete":
      await owner.query("delete from pages where id = $1", [page.id]);
      // The cascade takes its own fields and links, and a link to it keeps its row with no target.
      w.links = w.links.filter((l) => l.source !== index).map((l) => (l.target === index ? { ...l, target: null } : l));
      page.campaign = -1;
      return true;
    case "link": {
      const target = w.pages.findIndex((p) => p.campaign === page.campaign && p.id !== page.id);
      const link: LinkModel = { source: index, handle: randomUUID(), target: target < 0 ? null : target, part: "body", detached: false };
      await insertModelLink(c, w.pages, link);
      w.links.push(link);
      return true;
    }
  }
  return false;
}

/** Two DM pages that account 0 cannot read: delete the first, then add a field and a link by the pick that found it. */
const DELETE_THEN_CHANGE: [Shape<typeof worldShape>, number[], Array<Shape<typeof changeShape>>] = [
  {
    campaigns: [
      { roles: [null, "dm", "player", null, null], archived: false },
      { roles: ["dm", null, null, null, null], archived: false },
    ],
    pages: [
      { campaign: 0, type: "person", title: "a", owner: null, trashed: false, updatedAt: 1, status: "dead", otherNames: null },
      { campaign: 0, type: "person", title: "b", owner: null, trashed: false, updatedAt: 2, status: null, otherNames: ["ab"] },
    ],
    links: [{ source: 1, target: 0, part: "body", detached: false }],
  },
  [0],
  [
    { account: 0, campaign: 0, pick: 0, what: "delete" },
    { account: 0, campaign: 0, pick: 0, what: "field" },
    { account: 0, campaign: 0, pick: 0, what: "link" },
  ],
];

test("every output of the projection equals the model's for every account in every scope, and changes to rows an account cannot read change none of its answers", async () => {
  await fc.assert(
    fc.asyncProperty(worldShape, fc.array(fc.nat(), { maxLength: 2 }), fc.array(changeShape, { minLength: 1, maxLength: 3 }), async (shape, cursorPicks, changes) => {
      const w = await seedWorld(shape);
      // Cursors from any page, readable or not, the other campaign's included, and one that is no page's.
      const cursors = [...cursorPicks.map((n) => w.pages[n % w.pages.length]!.id), randomUUIDFixed];
      const ids = () => [...w.pages.map((p) => p.id), randomUUIDFixed];
      for (let account = 0; account < ACCOUNTS; account++) {
        for (let campaign = 0; campaign < 2; campaign++) {
          const { got, want } = await answers(w, account, campaign, cursors, ids());
          assert.deepEqual(got, want, `account ${account} in campaign ${campaign}`);
        }
      }
      for (const change of changes) {
        const asked = ids();
        const before = await answers(w, change.account, change.campaign, cursors, asked);
        if (!(await changeUnreadable(w, change))) continue;
        const after = await answers(w, change.account, change.campaign, cursors, asked);
        assert.deepEqual(after.got, before.got, `a ${change.what} hidden from account ${change.account} changed its answers`);
        const now = await answers(w, change.account, change.campaign, cursors, ids());
        assert.deepEqual(now.got, now.want, `account ${change.account} after a ${change.what}`);
      }
    }),
    { seed, numRuns: runs ?? 25, examples: [DELETE_THEN_CHANGE] },
  );
});
