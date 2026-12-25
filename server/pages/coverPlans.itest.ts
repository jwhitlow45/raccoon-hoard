import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { KNOWS_PAGE_SIZE } from "#shared/whoKnows.ts";
import type { Queryable } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { PIPELINE } from "../images/budget.ts";
import { EMPTY_BODY, insertAccount, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { projectLinkedFrom, projectList, projectMatches, projectPreview, projectWhoKnows } from "./project.ts";

/*
 * What a cover costs an answer (docs/design/m4b-covers.md, section 5.2,
 * section 12's Projection plan test and its Cover cost row, Appendix C).
 * Every answer that names a page with its cover joins `COVER` to the rows
 * it sends, after its own order and limit, so on a campaign of 5,000
 * party pages, each with its own cover, the cover's lookup must run once a
 * row sent, never once a candidate: a type's list of 101 by name and by
 * last change, the matches for a key every page has, the menu's 8 recent
 * pages, a preview, Linked from with 600 pages linking to one, and Who
 * knows what's first 100, as a Player and as a DM. The plan is read with
 * `explain analyze` as the app's role, and every scan of `asset_uses` for a
 * cover is counted, by its loops and the rows they read.
 *
 * FABLE-16: the bound is the lookup count, which a lookup before the limit
 * fails by 5,000 against 101, not a ratio of timings around 2 ms, which a
 * busy machine moves. The timings, with covers and without, the median of
 * 7 runs, are printed for the As built record alone.
 */

const PAGES = 5_000;
/** Pages linking to the first one, past Linked from's 500, so its own limit is the one that binds. */
const LINKING = 600;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;
let dm: string;
let player: string;
let covered: Seeded;
let bare: Seeded;

type Seeded = { campaign: string; target: string };

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url });
  dm = await insertAccount(owner, { displayName: "Ash" });
  player = await insertAccount(owner, { displayName: "Bree" });
  covered = await seed(true);
  bare = await seed(false);
  await owner.query("analyze");
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/**
 * A campaign of 5,000 party pages of one type, "Mira 0001" to "Mira
 * 5000", changed a second apart, a DM and a Player, and 600 pages linking
 * to the first. With `covers`, each page has its own image of the DMs'
 * budget as its cover, as Appendix C's probe had them.
 */
async function seed(covers: boolean): Promise<Seeded> {
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Cover cost', $2)", [campaign, dm]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player')", [campaign, dm, player]);
  await owner.query(
    `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, updated_at)
     select gen_random_uuid(), $1, 'person', 'Mira ' || lpad(n::text, 4, '0'), array['mira' || lpad(n::text, 4, '0'), lpad(n::text, 4, '0')],
            'party', $2, $3::jsonb, now() - n * interval '1 second'
       from generate_series(1, ${PAGES}) n`,
    [campaign, dm, JSON.stringify(EMPTY_BODY)],
  );
  if (covers) {
    await owner.query(
      `insert into assets (campaign_id, id, sha256, pipeline, width, height, phone, still, bytes, created_by)
       select $1, gen_random_uuid(), sha256(convert_to(gen_random_uuid()::text, 'UTF8')), ${PIPELINE}, 1024, 768, true, false, 13312, $2
         from generate_series(1, ${PAGES})`,
      [campaign, dm],
    );
    await owner.query(
      `insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description)
       select $1, p.id, 'cover', a.id, 5000, 5000, ''
         from (select id, row_number() over (order by id) as n from pages where campaign_id = $1) p
         join (select id, row_number() over (order by id) as n from assets where campaign_id = $1) a using (n)`,
      [campaign],
    );
  }
  const { rows } = await owner.query<{ id: string }>("select id from pages where campaign_id = $1 and title = 'Mira 0001'", [campaign]);
  const target = rows[0]!.id;
  await owner.query(
    `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len)
     select p.id, gen_random_uuid(), $1, 'body', $2, 'Mira waits at the docks.', 0, 4
       from pages p where p.campaign_id = $1 and p.id <> $2 order by p.title limit ${LINKING}`,
    [campaign, target],
  );
  return { campaign, target };
}

type Node = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; "Actual Loops"?: number; "Actual Rows"?: number; Plans?: Node[]; [key: string]: unknown };

/** Every node of a plan. */
const nodes = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

/**
 * The cover's lookups in a plan: each scan of `asset_uses` that reads a
 * cover, by the partial index that holds covers alone or a condition
 * naming the part, with the times it ran and the rows those runs read.
 * Image access under I reads `asset_uses` by image too, but never for a
 * part, so it is not counted.
 */
function coverLookups(plan: Node): { loops: number; rows: number } {
  let loops = 0;
  let rows = 0;
  for (const node of nodes(plan)) {
    if (node["Relation Name"] !== "asset_uses") continue;
    const conditions = ["Index Cond", "Filter", "Recheck Cond"].map((k) => String(node[k] ?? "")).join(" ");
    if (node["Index Name"] !== "asset_uses_cover" && !conditions.includes("'cover'")) continue;
    loops += node["Actual Loops"] ?? 0;
    rows += (node["Actual Loops"] ?? 0) * (node["Actual Rows"] ?? 0);
  }
  return { loops, rows };
}

/** A projection's statements as it runs them, with their values, so the test explains the very text a route sends. */
async function statementsOf(account: string, campaign: string, run: (q: Queryable) => Promise<unknown>): Promise<Array<{ text: string; values: unknown[] }>> {
  const seen: Array<{ text: string; values: unknown[] }> = [];
  await withScope(app, { account, campaign }, (tx) =>
    run({
      query: ((text: string, values?: unknown[]) => {
        seen.push({ text, values: values ?? [] });
        return tx.query(text, values);
      }) as Queryable["query"],
    }),
  );
  return seen.filter((s) => s.text.includes("cover_id"));
}

/** One statement's plan as it ran, as the app's role in the account's scope. */
async function analyzed(account: string, campaign: string, statement: { text: string; values: unknown[] }, opts = "analyze, format json"): Promise<{ plan: Node; ms: number }> {
  return withScope(app, { account, campaign }, async (tx) => {
    const { rows } = await tx.query<{ "QUERY PLAN": Array<{ Plan: Node; "Execution Time": number }> }>(`explain (${opts}) ${statement.text}`, statement.values);
    const out = rows[0]!["QUERY PLAN"][0]!;
    return { plan: out.Plan, ms: out["Execution Time"] };
  });
}

/** Each answer that carries covers, with the most rows it sends, which bounds its lookups. */
function answers(s: Seeded): Array<{ name: string; sent: number; run: (q: Queryable) => Promise<unknown>; dmOnly?: boolean }> {
  return [
    { name: "a type's list by name", sent: 101, run: (q) => projectList(q, s.campaign, { type: "person", sort: "name" }) },
    { name: "a type's list by last change", sent: 101, run: (q) => projectList(q, s.campaign, { type: "person", sort: "changed" }) },
    { name: "the pages changed last of every type, as Home lists them", sent: 9, run: (q) => projectList(q, s.campaign, { sort: "changed", limit: 8 }) },
    { name: "the matches for a key every page has", sent: 8, run: (q) => projectMatches(q, s.campaign, "mira", undefined) },
    { name: "the menu's recent pages", sent: 8, run: (q) => projectMatches(q, s.campaign, "", undefined) },
    { name: "a preview", sent: 1, run: (q) => projectPreview(q, s.campaign, s.target) },
    { name: "Linked from", sent: 500, run: (q) => projectLinkedFrom(q, s.campaign, s.target) },
    { name: "Who knows what for the party", sent: KNOWS_PAGE_SIZE + 1, run: (q) => projectWhoKnows(q, s.campaign, null), dmOnly: true },
  ];
}

describe("the cover's lookups", () => {
  test("on 5,000 pages with covers, each answer looks a cover up once for each row it sends, as a Player and as a DM, never once a candidate", async () => {
    for (const [who, account] of [
      ["Player", player],
      ["DM", dm],
    ] as const) {
      for (const answer of answers(covered)) {
        if (answer.dmOnly && account !== dm) continue;
        const statements = await statementsOf(account, covered.campaign, answer.run);
        assert.equal(statements.length, 1, `${answer.name} as a ${who}: one statement reads covers`);
        const { plan } = await analyzed(account, covered.campaign, statements[0]!);
        const lookups = coverLookups(plan);
        assert.ok(lookups.loops > 0, `${answer.name} as a ${who}: the plan looks covers up`);
        assert.ok(lookups.loops <= answer.sent, `${answer.name} as a ${who}: ${lookups.loops} lookups for ${answer.sent} rows sent`);
        assert.ok(lookups.rows <= answer.sent, `${answer.name} as a ${who}: the lookups read ${lookups.rows} covers for ${answer.sent} rows sent`);
      }
    }
  });

  test("the answers carry a cover for each row sent, so the lookups counted are the ones that found them", async () => {
    const list = await withScope(app, { account: player, campaign: covered.campaign }, (tx) => projectList(tx, covered.campaign, { type: "person", sort: "name" }));
    assert.ok(list !== "no_cursor");
    assert.equal(list.pages.length, 100);
    assert.ok(list.pages.every((p) => p.cover !== null && p.cover.x === 0.5 && p.cover.y === 0.5));
    const bareList = await withScope(app, { account: player, campaign: bare.campaign }, (tx) => projectList(tx, bare.campaign, { type: "person", sort: "name" }));
    assert.ok(bareList !== "no_cursor" && bareList.pages.every((p) => p.cover === null));
    const linked = await withScope(app, { account: player, campaign: covered.campaign }, (tx) => projectLinkedFrom(tx, covered.campaign, covered.target));
    assert.ok(linked);
    assert.equal(new Set(linked.links.map((l) => l.pageId)).size, 500);
    assert.equal(linked.more, LINKING - 500);
    assert.ok(linked.links.every((l) => l.cover !== null));
  });

  test("the cost, with covers and without, the median of 7 runs as a Player, recorded and not bounded (FABLE-16)", async (t) => {
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    for (const name of ["a type's list by name", "the pages changed last of every type, as Home lists them", "the menu's recent pages"]) {
      const timings: string[] = [];
      for (const [label, s] of [
        ["no cover", bare],
        ["covers", covered],
      ] as const) {
        const answer = answers(s).find((a) => a.name === name)!;
        const statement = (await statementsOf(player, s.campaign, answer.run))[0]!;
        const runs: number[] = [];
        for (let i = 0; i < 7; i++) runs.push((await analyzed(player, s.campaign, statement, "analyze, buffers, timing off, format json")).ms);
        timings.push(`${label} ${median(runs).toFixed(2)} ms`);
      }
      t.diagnostic(`${name}: ${timings.join(", ")}`);
    }
  });
});
