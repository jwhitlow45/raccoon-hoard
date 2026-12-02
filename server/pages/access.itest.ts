import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { withTx } from "../auth/tx.ts";
import { withScope, type Scope } from "../campaigns/scope.ts";
import { insertAccount, insertPage, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, testPool } from "../itesting.ts";

/**
 * Who reads and writes which page, as the app's role (docs/design/m3-pages.md,
 * section 2, section 5.1 and Appendix A's "Access, read as the app's
 * role"): the checks the design was probed with, run as tests. The rows
 * are seeded as the owner, and every statement under test runs as
 * hoard_test_app in the scope a route would set.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;

/** Campaign One: DMs Bree and Dana, Players Cael and Edda, Viewer Finn. Campaign Two: DM Gale. */
type World = {
  one: string;
  two: string;
  dm1: string;
  dm2: string;
  p1: string;
  p2: string;
  viewer: string;
  dm3: string;
  /** One's DM pages, Mira Vell first. */
  dmPages: string[];
  p1Pages: string[];
  p2Pages: string[];
  /** Two's page. */
  elsewhere: string;
  /** The DM pages of One that link Cael's first page, each by the handle here. */
  toP1: Map<string, string>;
};
let w: World;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url, max: 4 });

  const account = (displayName: string) => insertAccount(owner, { displayName });
  const [dm1, dm2, p1, p2, viewer, dm3] = [await account("Bree"), await account("Dana"), await account("Cael"), await account("Edda"), await account("Finn"), await account("Gale")];
  const [one, two] = [randomUUID(), randomUUID()];
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $3), ($2, 'Two', $4)", [one, two, dm1, dm3]);
  await owner.query(
    `insert into campaign_members (campaign_id, account_id, role)
     values ($1, $3, 'dm'), ($1, $4, 'dm'), ($1, $5, 'player'), ($1, $6, 'player'), ($1, $7, 'viewer'), ($2, $8, 'dm')`,
    [one, two, dm1, dm2, p1, p2, viewer, dm3],
  );
  const dmPages = [await insertPage(owner, { campaign: one, createdBy: dm1, title: "Mira Vell" })];
  for (let i = 0; i < 7; i++) dmPages.push(await insertPage(owner, { campaign: one, createdBy: i % 2 ? dm1 : dm2, title: `Place ${i}`, type: "place" }));
  const p1Pages: string[] = [];
  const p2Pages: string[] = [];
  for (let i = 0; i < 12; i++) p1Pages.push(await insertPage(owner, { campaign: one, owner: p1, title: i === 0 ? "Corin" : `Clue ${i}` }));
  for (let i = 0; i < 3; i++) p2Pages.push(await insertPage(owner, { campaign: one, owner: p2, title: `Rumor ${i}` }));
  const elsewhere = await insertPage(owner, { campaign: two, createdBy: dm3, title: "Mira Vell" });
  for (const page of [...dmPages, ...p1Pages, ...p2Pages]) {
    await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '"alive"')`, [one, page]);
  }
  const link = (source: string, target: string) =>
    owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Met them at the docks.', 0, 3) returning id", [
      source,
      randomUUID(),
      one,
      target,
    ]);
  // Cael's first page is linked from 5 DM pages, and Mira, a DM page, from 10 of Cael's.
  const toP1 = new Map<string, string>();
  for (const source of dmPages.slice(1, 6)) toP1.set(source, (await link(source, p1Pages[0]!)).rows[0].id as string);
  for (const source of p1Pages.slice(1, 11)) await link(source, dmPages[0]!);
  w = { one, two, dm1, dm2, p1, p2, viewer, dm3, dmPages, p1Pages, p2Pages, elsewhere, toP1 };
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/** `fn` as the app's role in `scope`, or with no scope at all, rolled back after, so no test changes the world for the next. */
async function as<T>(scope: Scope | null, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const rollback = new Error("roll back");
  let out: T | undefined;
  const run = async (tx: pg.PoolClient) => {
    out = await fn(tx);
    throw rollback;
  };
  await (scope === null ? withTx(app, run) : withScope(app, scope, run)).catch((err: unknown) => {
    if (err !== rollback) throw err;
  });
  return out as T;
}

const ids = async (tx: pg.ClientBase, sql: string, values: unknown[] = []) => (await tx.query<{ id: string }>(sql, values)).rows.map((r) => r.id).sort();
const sorted = (list: string[]) => [...list].sort();

/** How one statement ends, inside a savepoint so a refusal leaves the transaction usable. */
async function attempt(tx: pg.ClientBase, sql: string, values: unknown[] = []): Promise<number | string> {
  await tx.query("savepoint a");
  try {
    const n = (await tx.query(sql, values)).rowCount ?? 0;
    await tx.query("release savepoint a");
    return n;
  } catch (err) {
    await tx.query("rollback to savepoint a");
    return refusalOf(err) ?? (err as { code?: string }).code ?? String(err);
  }
}

const insertPageSql = "insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body) values ($1, $2, 'person', 'New', '{new}', $3, $4, $5, '{}')";

describe("reading pages", () => {
  test("no scope reads no page, field or link", async () => {
    const counts = await as(null, async (tx) => (await tx.query("select (select count(*) from pages) + (select count(*) from page_fields) + (select count(*) from page_links) as n")).rows[0].n);
    assert.equal(Number(counts), 0);
  });

  test("a DM reads every DM page and no only-me page, and a DM of One naming Two reads nothing", async () => {
    for (const dm of [w.dm1, w.dm2]) {
      assert.deepEqual(await as({ account: dm, campaign: w.one }, (tx) => ids(tx, "select id from pages")), sorted(w.dmPages));
    }
    assert.deepEqual(await as({ account: w.dm1, campaign: w.two }, (tx) => ids(tx, "select id from pages")), [], "a scope naming a campaign the DM is not in");
    assert.deepEqual(await as({ account: w.dm3, campaign: w.one }, (tx) => ids(tx, "select id from pages")), [], "Two's DM naming One");
    assert.deepEqual(await as({ account: w.dm3, campaign: w.two }, (tx) => ids(tx, "select id from pages")), [w.elsewhere]);
    assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => ids(tx, "select id from pages where id = any($1)", [[w.p1Pages[0], w.elsewhere]])), [], "named by ID");
  });

  test("a Player reads their own only-me pages alone, even named by ID, and a Viewer reads none it did not write", async () => {
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => ids(tx, "select id from pages")), sorted(w.p1Pages));
    assert.deepEqual(await as({ account: w.p2, campaign: w.one }, (tx) => ids(tx, "select id from pages")), sorted(w.p2Pages));
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => ids(tx, "select id from pages where id = any($1)", [[w.dmPages[0], w.p2Pages[0]]])), []);
    assert.deepEqual(await as({ account: w.p2, campaign: w.one }, (tx) => ids(tx, "select id from pages where id = any($1)", [w.p1Pages])), []);
    assert.deepEqual(await as({ account: w.viewer, campaign: w.one }, (tx) => ids(tx, "select id from pages")), []);
    assert.equal(await as({ account: w.p1, campaign: w.one }, async (tx) => (await tx.query("select 1 from page_fields where page_id = $1", [w.dmPages[0]])).rowCount), 0, "no field of a DM page");
  });

  test("fields and links follow their page, and a link's read follows its source alone", async () => {
    const own = (pages: string[]) => sorted(pages);
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => ids(tx, "select page_id as id from page_fields")), own(w.p1Pages));
    assert.deepEqual(await as({ account: w.dm2, campaign: w.one }, (tx) => ids(tx, "select page_id as id from page_fields")), own(w.dmPages));
    // Linked from, links first: Cael's page is linked from 5 DM pages, none of which Cael reads, and Mira from 10 of Cael's, none of which a DM reads.
    const linkedFrom = (tx: pg.ClientBase, target: string) =>
      ids(tx, "with l as materialized (select source_page_id from page_links where target_page_id = $1 and detached_at is null) select p.id from l join pages p on p.id = l.source_page_id", [target]);
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => linkedFrom(tx, w.p1Pages[0]!)), []);
    assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => linkedFrom(tx, w.dmPages[0]!)), []);
    assert.equal(await as({ account: w.dm1, campaign: w.one }, async (tx) => (await tx.query("select 1 from page_links where target_page_id = $1", [w.dmPages[0]])).rowCount), 0, "nor their link rows");
    // A co-DM reads the DM pages' raw link rows to Cael's page, and joining the target under the policies gives no entry for a link map.
    const raw = await as({ account: w.dm2, campaign: w.one }, async (tx) => (await tx.query<{ id: string; target_page_id: string }>("select id, target_page_id from page_links where source_page_id = any($1)", [[...w.toP1.keys()]])).rows);
    assert.deepEqual(new Map(raw.map((r) => [r.id, r.target_page_id])), new Map([...w.toP1.values()].map((handle) => [handle, w.p1Pages[0]])));
    const map = await as({ account: w.dm2, campaign: w.one }, (tx) => ids(tx, "select l.id from page_links l join pages t on t.campaign_id = l.campaign_id and t.id = l.target_page_id where l.source_page_id = any($1)", [[...w.toP1.keys()]]));
    assert.deepEqual(map, []);
  });

  test("an account reads its own departures in every scope and no one else's, a DM's of their campaign included", async () => {
    // Seeded as the owner, since only commit 6's trigger writes them and the app's role cannot.
    const [x, y] = [await insertAccount(owner), await insertAccount(owner)];
    const departures = [[w.one, x], [w.two, x], [w.one, y]].map(([campaign, account]) => ({ campaign: campaign!, account: account!, id: randomUUID() }));
    for (const d of departures) await owner.query("insert into page_owner_departures (campaign_id, account_id, id) values ($1, $2, $3)", [d.campaign, d.account, d.id]);
    try {
      const read = (scope: Scope) => as(scope, (tx) => ids(tx, "select id from page_owner_departures"));
      const ofX = sorted(departures.filter((d) => d.account === x).map((d) => d.id));
      assert.deepEqual(await read({ account: x }), ofX, "account scope, as Delete account reads them");
      assert.deepEqual(await read({ account: x, campaign: w.one }), ofX);
      assert.deepEqual(await read({ account: y }), departures.filter((d) => d.account === y).map((d) => d.id));
      for (const scope of [{ account: w.dm1 }, { account: w.dm1, campaign: w.one }, { account: w.dm3, campaign: w.two }]) {
        assert.deepEqual(await read(scope), [], `a DM reads no departure, ${JSON.stringify(scope)}`);
      }
    } finally {
      await owner.query("delete from page_owner_departures where account_id = any($1)", [[x, y]]);
    }
  });

  test("a match by title key finds a Player's page for that Player and not for a DM", async () => {
    const match = (tx: pg.ClientBase, key: string) => ids(tx, "select id from pages where exists (select 1 from unnest(title_keys) k where starts_with(k, $1))", [key]);
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => match(tx, "cor")), [w.p1Pages[0]]);
    assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => match(tx, "cor")), []);
    assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => match(tx, "mira")), [w.dmPages[0]], "not Two's Mira Vell");
  });
});

describe("writing pages", () => {
  test("a Player's update of a DM page and delete of another Player's page touch nothing, and each writer changes only what W admits", async () => {
    await as({ account: w.p1, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, "update pages set title = 'Mine' where id = $1", [w.dmPages[0]]), 0);
      assert.equal(await attempt(tx, "delete from pages where id = $1", [w.p2Pages[0]]), 0);
      assert.equal(await attempt(tx, "update page_fields set value = '\"dead\"' where page_id = $1", [w.dmPages[0]]), 0);
      assert.equal(await attempt(tx, "delete from page_links where source_page_id = any($1)", [[...w.toP1.keys()]]), 0);
      assert.equal(await attempt(tx, "update pages set title = title"), w.p1Pages.length);
      assert.equal(await attempt(tx, "delete from page_links"), 10, "the links of their own pages");
    });
    await as({ account: w.dm2, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, "update pages set title = title"), w.dmPages.length, "a DM writes every DM page, a co-DM's included");
      assert.equal(await attempt(tx, "delete from page_fields"), w.dmPages.length);
      assert.equal(await attempt(tx, "delete from pages where id = any($1)", [w.p1Pages]), 0);
    });
  });

  test("a Player's DM page, a Viewer's only-me page, a DM's only-me page and a page in another's name are refused, and each maker's own goes in", async () => {
    await as({ account: w.p1, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "dms", null, w.p1]), "refused");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.p2, w.p1]), "refused", "owned by another");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.p1, w.p2]), "refused", "made in another's name");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.two, "author", w.p1, w.p1]), "refused", "in another campaign than the scope's");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.p1, w.p1]), 1);
    });
    await as({ account: w.viewer, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.viewer, w.viewer]), "refused");
    });
    await as({ account: w.dm1, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.dm1, w.dm1]), "refused");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "dms", null, w.dm1]), 1);
    });
  });

  test("a field or link goes in only on a page its writer may write", async () => {
    const field = "insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'location', '[]')";
    const link = "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)";
    await as({ account: w.p1, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, field, [w.one, w.dmPages[0]]), "refused");
      assert.equal(await attempt(tx, link, [w.dmPages[0], randomUUID(), w.one, w.p1Pages[0]]), "refused");
      assert.equal(await attempt(tx, field, [w.one, w.p1Pages[0]]), 1);
      // A link's target needs no read of it in the policies: the route reads it first, since foreign keys bypass them.
      assert.equal(await attempt(tx, link, [w.p1Pages[0], randomUUID(), w.one, w.dmPages[0]]), 1);
    });
  });

  test("a link to another campaign's page fails its foreign key with a missing page's words and no key values", async () => {
    await as({ account: w.dm1, campaign: w.one }, async (tx) => {
      const details: string[] = [];
      const missing = randomUUID();
      for (const target of [w.elsewhere, missing]) {
        await tx.query("savepoint a");
        await assert.rejects(
          tx.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)", [w.dmPages[0], randomUUID(), w.one, target]),
          (err: { code?: string; detail?: string }) => {
            assert.equal(err.code, "23503");
            details.push(err.detail ?? "");
            return true;
          },
        );
        await tx.query("rollback to savepoint a");
      }
      // Compared with each other, not with English words, which lc_messages translates.
      assert.equal(details[0], details[1], "the same detail for another campaign's page and a missing one");
      for (const id of [w.one, w.elsewhere, missing, w.two]) assert.ok(!details.join(" ").includes(id), "no key value");
    });
  });

  test("the column privileges keep a page's campaign, audience, owner and maker, a field's page and key, and a link's source and target, for a DM too", async () => {
    await as({ account: w.dm1, campaign: w.one }, async (tx) => {
      for (const sql of [
        "update pages set audience = 'dms'",
        "update pages set owner_id = null",
        "update pages set campaign_id = campaign_id",
        "update pages set created_by = null",
        "update pages set id = id",
        "update page_fields set campaign_id = campaign_id",
        "update page_fields set page_id = page_id",
        "update page_fields set key = key",
        "update page_links set target_page_id = null",
        "update page_links set source_page_id = source_page_id",
        "update page_links set campaign_id = campaign_id",
        "update page_links set source_part = source_part",
        "update page_links set id = id",
        "insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, body_rev) values (gen_random_uuid(), hoard_campaign_id(), 'lore', 'x', '{}', 'dms', hoard_account_id(), '{}', 5)",
      ]) {
        assert.equal(await attempt(tx, sql), "no privilege", sql);
      }
    });
  });
});

describe("roles and archives", () => {
  test("a Viewer reads the only-me pages it made as a Player and writes none, and an archived campaign's DM still reads and writes nothing", async () => {
    const mine = await insertPage(owner, { campaign: w.one, owner: w.viewer, title: "Old notes" });
    try {
      await as({ account: w.viewer, campaign: w.one }, async (tx) => {
        assert.deepEqual(await ids(tx, "select id from pages"), [mine]);
        assert.equal(await attempt(tx, "update pages set title = 'x'"), 0);
        assert.equal(await attempt(tx, "delete from pages"), 0);
      });
    } finally {
      await owner.query("delete from pages where id = $1", [mine]);
    }
    await owner.query("update campaigns set archived_at = now() where id = $1", [w.one]);
    try {
      await as({ account: w.dm1, campaign: w.one }, async (tx) => {
        assert.deepEqual(await ids(tx, "select id from pages"), sorted(w.dmPages), "reads still");
        assert.equal(await attempt(tx, "update pages set title = title"), 0);
        assert.equal(await attempt(tx, "delete from page_fields"), 0);
        assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "dms", null, w.dm1]), "refused");
      });
    } finally {
      await owner.query("update campaigns set archived_at = null where id = $1", [w.one]);
    }
  });

  test("a role change reads by the new role at the next statement: a Player made a DM reads the DM pages and keeps their own, and a DM made a Player loses the DM pages they wrote", async () => {
    await owner.query("update campaign_members set role = case account_id when $2 then 'dm' else 'player' end where campaign_id = $1 and account_id in ($2, $3)", [w.one, w.p1, w.dm1]);
    try {
      assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => ids(tx, "select id from pages")), sorted([...w.dmPages, ...w.p1Pages]));
      assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => ids(tx, "select id from pages")), []);
      await as({ account: w.p1, campaign: w.one }, async (tx) => {
        assert.equal(await attempt(tx, "update pages set title = title where owner_id = $1", [w.p1]), w.p1Pages.length, "still writes their own only-me pages");
        assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.p1, w.p1]), "refused", "and makes DM pages from now on");
      });
    } finally {
      await owner.query("update campaign_members set role = case account_id when $2 then 'player' else 'dm' end where campaign_id = $1 and account_id in ($2, $3)", [w.one, w.p1, w.dm1]);
    }
  });

  test("hoard_can_write() is true for a DM or Player of an open campaign and false for anyone else, with no actor or no campaign", async () => {
    const canWrite = async (scope: Scope | null) => as(scope, async (tx) => (await tx.query<{ ok: boolean | null }>("select hoard_can_write() as ok")).rows[0]?.ok);
    assert.equal(await canWrite({ account: w.dm1, campaign: w.one }), true);
    assert.equal(await canWrite({ account: w.p1, campaign: w.one }), true);
    assert.equal(await canWrite({ account: w.viewer, campaign: w.one }), false);
    assert.equal(await canWrite({ account: w.dm3, campaign: w.one }), false, "a stranger to the campaign");
    assert.equal(await canWrite({ account: w.dm1 }), false, "no campaign in scope");
    assert.equal(await canWrite(null), false, "no actor");
    const onlyCampaign = await withTx(app, async (tx) => {
      await tx.query("select set_config('hoard.campaign_id', $1, true)", [w.one]);
      return (await tx.query<{ ok: boolean }>("select hoard_can_write() as ok")).rows[0]?.ok;
    });
    assert.equal(onlyCampaign, false, "a campaign with no actor");
    await owner.query("update campaigns set archived_at = now() where id = $1", [w.one]);
    try {
      assert.equal(await canWrite({ account: w.dm1, campaign: w.one }), false, "an archived campaign");
    } finally {
      await owner.query("update campaigns set archived_at = null where id = $1", [w.one]);
    }
  });
});

describe("the policies' predicates", () => {
  test("R and W are written apart: no read policy calls hoard_can_write(), and every write policy holds all of W, a field's and a link's applied to their page", async () => {
    const { rows } = await owner.query<{ table: string; policy: string; cmd: string; qual: string | null; check: string | null }>(
      "select tablename as table, policyname as policy, cmd, qual, with_check as check from pg_policies where tablename in ('pages', 'page_fields', 'page_links') order by 1, 2",
    );
    assert.equal(rows.length, 12, "four policies on each table");
    // W's audience part as Postgres writes pages_change's: R holds the same members with a role check of its own, so only the text tells a child
    // policy that reads its page under R from one that applies W to it, until milestone 4 widens R.
    const change = rows.find((r) => r.policy === "pages_change")?.qual ?? "";
    const audience = change.slice(change.indexOf("(((audience = 'dms'"), -1);
    assert.match(audience, /^\(\(\(audience = 'dms'.*owner_id = \( SELECT hoard_account_id\(\) AS hoard_account_id\)\)\)\)$/s);
    const onPage = audience.replaceAll("(audience", "(p.audience").replaceAll("(owner_id", "(p.owner_id");
    for (const r of rows) {
      const parts = r.cmd === "SELECT" ? [r.qual] : r.cmd === "INSERT" ? [r.check] : r.cmd === "UPDATE" ? [r.qual, r.check] : [r.qual];
      for (const [i, text] of parts.entries()) {
        const label = `${r.policy}'s ${r.cmd === "INSERT" || i === 1 ? "check" : "using"}`;
        assert.ok(text, label);
        if (r.cmd === "SELECT") {
          assert.doesNotMatch(text, /hoard_can_write/, label);
          continue;
        }
        assert.match(text, /\( SELECT hoard_can_write\(\) AS hoard_can_write\)/, label);
        if (r.table !== "pages") assert.ok(text.includes(onPage) && text.includes("(p.campaign_id = ( SELECT hoard_campaign_id() AS hoard_campaign_id))"), `${label} applies W to its page`);
        else if (r.cmd !== "INSERT") assert.ok(text.includes(audience), `${label} holds W`);
      }
    }
  });
});
