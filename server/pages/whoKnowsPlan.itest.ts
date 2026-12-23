import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { withScope } from "../campaigns/scope.ts";
import { EMPTY_BODY, insertAccount, ownerPool, prepareTestDatabase, scratchDatabase, SECRET_BODY, testPool } from "../itesting.ts";
import { WHO_KNOWS_SQL } from "./project.ts";

/**
 * How much **Who knows what**'s statement reads (WHO-KNOWS-SLOW,
 * B4-FABLE-16, docs/design/m4-audiences.md, Appendix A), counted in rows
 * rather than time, so the bounds hold on any machine: each step of the
 * plan's rows out and rows filtered away, times the times it ran. The read
 * policy on `reveals` is estimated to keep a two-hundredth of its rows, so
 * a plan built on that estimate can join changes to changes, or every
 * page to each row sent, in nested loops, which took seconds at 50,000
 * changes. Whatever the statistics say, the statement must read a small
 * multiple of what the campaign holds, and a step it runs again for each
 * row, a lookup, may read only a few rows each time. It is read never
 * analyzed, as before autovacuum reaches a burst of changes, analyzed, and
 * analyzed before a new campaign's changes were made. The test has a
 * database of its own, with autovacuum off for the tables the statement
 * reads, so nothing analyzes them between its steps. Campaigns are seeded
 * as the owner and read as the app's role in a DM's scope.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 2 });
  owner = ownerPool(db.url);
  for (const table of ["reveals", "pages", "page_secrets", "page_true_values", "campaign_members", "campaigns", "users", "asset_uses", "assets", "history_bytes"]) {
    await owner.query(`alter table ${table} set (autovacuum_enabled = false)`);
  }
});

after(async () => {
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

const PAGES = 200;
const SECRETS = 2;
const CHANGES = 20;
/**
 * Rows read for each change, page, secret and value the campaign holds.
 * The statement reads about 7. The statement it replaced read 20 to 30
 * with fresh statistics and over 1,000 with none, and one that read each
 * page's changes by its own lookup read over 200 with none.
 */
const BOUND = 20;
/**
 * Rows a step that runs more than once may read each time. Those the
 * statement runs for each row sent read one row by its key, or for a
 * readers list the 6 membership rows this database holds, which the
 * planner scans whole. A step that reads the pages, the entries or a
 * page's changes again for each row reads tens to thousands.
 */
const RUN_BOUND = 10;

type Plan = {
  "Node Type": string;
  "Relation Name"?: string;
  "CTE Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: Plan[];
};

/** Every row each step returned or filtered away, times its loops. `Actual Rows` and the counts removed are each loop's mean. */
const rowsRead = (n: Plan): number =>
  (n["Actual Rows"] + (n["Rows Removed by Filter"] ?? 0) + (n["Rows Removed by Join Filter"] ?? 0) + (n["Rows Removed by Index Recheck"] ?? 0)) * n["Actual Loops"] +
  (n.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);

/** The step that ran more than once and read the most rows in one run, and those rows. */
function mostRepeated(n: Plan): { rows: number; step: string } {
  const own = n["Actual Loops"] > 1 ? n["Actual Rows"] + (n["Rows Removed by Filter"] ?? 0) + (n["Rows Removed by Join Filter"] ?? 0) + (n["Rows Removed by Index Recheck"] ?? 0) : 0;
  return (n.Plans ?? []).map(mostRepeated).reduce((most, c) => (c.rows > most.rows ? c : most), { rows: own, step: `${n["Node Type"]} ${n["Relation Name"] ?? n["CTE Name"] ?? ""}, ${n["Actual Loops"]} runs` });
}

type World = { campaign: string; dm: string; bree: string };

/**
 * A campaign of 200 DM pages, half the party's and half Bree's, each with
 * a secret of Bree's and one only the DMs read, every other page with a
 * real name of Bree's or a Status the party reads, and 20 kept changes a
 * page among its page, secrets and value, each moving between the DMs,
 * Bree, the party and Corin.
 */
async function seed(): Promise<World> {
  const [dm, bree, corin] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Plan', $2)", [campaign, dm]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player'), ($1, $4, 'player')", [campaign, dm, bree, corin]);
  await owner.query(
    `insert into pages (id, campaign_id, type, title, title_keys, audience, readers, body, text_bytes)
     select gen_random_uuid(), $1, 'person', 'Page ' || n, array['page' || n], case when n % 2 = 0 then 'party' else 'chosen' end,
            case when n % 2 = 0 then '{}'::uuid[] else array[$2::uuid] end, $4::jsonb, 0
       from generate_series(1, $3::int) n`,
    [campaign, bree, PAGES, JSON.stringify(EMPTY_BODY)],
  );
  const numbered = `(select id, row_number() over (order by id) as n from pages where campaign_id = $1)`;
  await owner.query(
    `insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place)
     select $1, p.id, gen_random_uuid(), case when s = 0 then 'chosen' else 'dms' end, case when s = 0 then array[$2::uuid] else '{}'::uuid[] end,
            $4::jsonb, '\\x01', 0, s
       from ${numbered} p cross join generate_series(0, $3::int - 1) s`,
    [campaign, bree, SECRETS, JSON.stringify(SECRET_BODY)],
  );
  await owner.query(
    `insert into page_true_values (campaign_id, page_id, id, part, value, audience, readers)
     select $1, p.id, gen_random_uuid(), case when p.n % 4 = 1 then 'title' else 'status' end, case when p.n % 4 = 1 then '"Real name"'::jsonb else '"dead"'::jsonb end,
            case when p.n % 4 = 1 then 'chosen' else 'party' end, case when p.n % 4 = 1 then array[$2::uuid] else '{}'::uuid[] end
       from ${numbered} p where p.n % 2 = 1`,
    [campaign, bree],
  );
  // Even changes are the page's, and odd ones a secret's or, on a page that holds one, its value's.
  await owner.query(
    `insert into reveals (campaign_id, page_id, id, item, secret_id, field_key, value_id, from_audience, from_readers, to_audience, to_readers, seq, at)
     select $1, p.id, gen_random_uuid(), c.item, case when c.item = 'secret' then s.id end, case when c.item = 'field' then v.part end, case when c.item = 'field' then v.id end,
            (array['dms', 'chosen', 'party', 'chosen'])[k % 4 + 1], case k % 4 when 1 then array[$2::uuid] when 3 then array[$3::uuid] else '{}'::uuid[] end,
            (array['dms', 'chosen', 'party', 'chosen'])[(k + 1) % 4 + 1], case (k + 1) % 4 when 1 then array[$2::uuid] when 3 then array[$3::uuid] else '{}'::uuid[] end,
            k + 1, timestamptz '2026-01-01' + make_interval(secs => p.n * 1000 + k)
       from ${numbered} p
       cross join generate_series(0, $4::int - 1) k
       left join page_true_values v on v.page_id = p.id
       left join page_secrets s on s.page_id = p.id and s.place = (k / 2) % $5::int
       cross join lateral (select case when k % 2 = 0 then 'page' when k % 4 = 3 and v.id is not null then case when v.part = 'title' then 'title' else 'field' end else 'secret' end as item) c`,
    [campaign, bree, corin, CHANGES, SECRETS],
  );
  return { campaign, dm, bree };
}

/** The changes, pages, secrets and values the campaign holds. */
async function held(campaign: string): Promise<number> {
  const { rows } = await owner.query<{ n: number }>(
    `select ((select count(*) from reveals where campaign_id = $1) + (select count(*) from pages where campaign_id = $1)
           + (select count(*) from page_secrets where campaign_id = $1) + (select count(*) from page_true_values where campaign_id = $1))::int as n`,
    [campaign],
  );
  return rows[0]!.n;
}

/** Bree's list and the party's, the first request and one after a cursor, each within the bounds. */
async function withinBound(w: World, statistics: string): Promise<void> {
  const size = await held(w.campaign);
  assert.equal(size, PAGES * CHANGES + PAGES + PAGES * SECRETS + PAGES / 2, "the campaign as seeded");
  for (const member of [w.bree, null]) {
    const first = await withScope(pool, { account: w.dm, campaign: w.campaign }, async (tx) => (await tx.query<{ entry: string }>(WHO_KNOWS_SQL, [w.campaign, member, null, 101])).rows);
    assert.equal(first.length, 101, "a full page, so every row sent is looked up");
    for (const cursor of [null, first[50]!.entry]) {
      const plan = await withScope(pool, { account: w.dm, campaign: w.campaign }, async (tx) => {
        const { rows } = await tx.query<{ "QUERY PLAN": Array<{ Plan: Plan }> }>(`explain (analyze, timing off, format json) ${WHO_KNOWS_SQL}`, [w.campaign, member, cursor, cursor === null ? 101 : 102]);
        return rows[0]!["QUERY PLAN"][0]!.Plan;
      });
      const read = rowsRead(plan);
      const what = `${statistics}, ${member === null ? "the party" : "Bree"}${cursor === null ? "" : " after a cursor"}: ${read} rows read for ${size} held, ${(read / size).toFixed(1)} each`;
      assert.ok(read <= BOUND * size, what);
      const most = mostRepeated(plan);
      assert.ok(most.rows <= RUN_BOUND, `${what}, and ${most.rows} rows a run by ${most.step}`);
    }
  }
}

describe("who knows what's plan", () => {
  test("reads a small multiple of what the campaign holds, and a few rows each time in a step run for each row, with its statistics never taken, fresh, and taken before its changes (WHO-KNOWS-SLOW, B4-FABLE-16)", async () => {
    const first = await seed();
    await withinBound(first, "never analyzed");
    await owner.query("analyze");
    await withinBound(first, "analyzed");
    const later = await seed();
    await withinBound(later, "analyzed before the campaign's changes");
  });
});
