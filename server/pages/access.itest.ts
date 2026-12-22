import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { withTx } from "../auth/tx.ts";
import { withScope, type Scope } from "../campaigns/scope.ts";
import { insertAccount, insertImage, insertPage, insertPlayers, insertSecret, insertTrueValue, insertUse, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, testPool } from "../itesting.ts";
import { CAN_EDIT, WRITES, projectCounts, projectLinkedFrom, projectLinks, projectList, projectMatches, projectPage } from "./project.ts";

/**
 * Who reads and writes which page, as the app's role (docs/design/m3-pages.md,
 * section 2, section 5.1 and Appendix A's "Access, read as the app's
 * role", grown by docs/design/m4-audiences.md, sections 1 and 2): the
 * checks the designs were probed with, run as tests, over pages of every
 * audience, and by milestone 4c's secrets and true values at the end. The
 * rows are seeded as the owner, and every statement under test runs as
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
  /** One's pages only the DMs read, Mira Vell first. */
  dmPages: string[];
  p1Pages: string[];
  p2Pages: string[];
  /** One's DM pages shared with the party, The Docks first. */
  party: string[];
  /** A DM page shared with Cael, and one with Cael and Edda. */
  ledger: string;
  ballad: string;
  /** A party page in the trash. */
  oldPier: string;
  /** Two's page. */
  elsewhere: string;
  /** The DM pages of One that link Cael's first page, each by the handle here. */
  toP1: Map<string, string>;
  /** The Docks' links: to a page only the DMs read, to Saltmere, to no page, and to Cael's first page. */
  docks: { toDm: string; toSaltmere: string; dead: string; toCael: string };
};
let w: World;

/** Every DM page of One, shared or in the trash or not: what a DM of One reads. */
const dmReads = () => sorted([...w.dmPages, ...w.party, w.ledger, w.ballad, w.oldPier]);
const p1Reads = () => sorted([...w.p1Pages, ...w.party, w.ledger, w.ballad]);
const p2Reads = () => sorted([...w.p2Pages, ...w.party, w.ballad]);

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
  const party = [await insertPage(owner, { campaign: one, createdBy: dm1, audience: "party", title: "The Docks", type: "place" }), await insertPage(owner, { campaign: one, createdBy: dm2, audience: "party", title: "Saltmere", type: "place" })];
  const ledger = await insertPage(owner, { campaign: one, createdBy: dm1, audience: "chosen", readers: [p1], title: "Ledger", type: "item" });
  const ballad = await insertPage(owner, { campaign: one, createdBy: dm1, audience: "chosen", readers: [p1, p2], title: "Ballad", type: "lore" });
  const oldPier = await insertPage(owner, { campaign: one, createdBy: dm1, audience: "party", title: "Old Pier", type: "place", trashedAt: new Date() });
  const elsewhere = await insertPage(owner, { campaign: two, createdBy: dm3, title: "Mira Vell" });
  for (const page of [...dmPages, ...p1Pages, ...p2Pages, ...party, ledger, ballad, oldPier]) {
    await owner.query(`insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '"alive"')`, [one, page]);
  }
  const link = (source: string, target: string | null) =>
    owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'Met them at the docks.', 0, 3) returning id", [
      source,
      randomUUID(),
      one,
      target,
    ]);
  const handle = async (source: string, target: string | null) => (await link(source, target)).rows[0].id as string;
  // Cael's first page is linked from 5 DM pages, and Mira, a DM page, from 10 of Cael's.
  const toP1 = new Map<string, string>();
  for (const source of dmPages.slice(1, 6)) toP1.set(source, await handle(source, p1Pages[0]!));
  for (const source of p1Pages.slice(1, 11)) await link(source, dmPages[0]!);
  const docks = { toDm: await handle(party[0]!, dmPages[1]!), toSaltmere: await handle(party[0]!, party[1]!), dead: await handle(party[0]!, null), toCael: await handle(party[0]!, p1Pages[0]!) };
  await owner.query("insert into reveals (campaign_id, page_id, id, from_audience, to_audience, by_id, seq) values ($1, $2, $3, 'dms', 'party', $4, 1)", [one, party[0], randomUUID(), dm1]);
  w = { one, two, dm1, dm2, p1, p2, viewer, dm3, dmPages, p1Pages, p2Pages, party, ledger, ballad, oldPier, elsewhere, toP1, docks };
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/**
 * `fn` as the app's role in `scope`, or with no scope at all, rolled back after, so no test changes the world for the next.
 * With `preview`, the transaction sets `hoard.preview` after the scope, as a previewed read will (docs/design/m4-audiences.md, section 5.4).
 */
async function as<T>(scope: Scope | null, fn: (tx: pg.PoolClient) => Promise<T>, preview?: string): Promise<T> {
  const rollback = new Error("roll back");
  let out: T | undefined;
  const run = async (tx: pg.PoolClient) => {
    if (preview !== undefined) await tx.query("select set_config('hoard.preview', $1, true)", [preview]);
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

/**
 * How one statement ends, inside a savepoint so a refusal leaves the transaction usable. With `named`, a
 * check's refusal comes back as its constraint's name, since `pages_readers_check` and the trigger
 * `pages_readers_players` share a SQLSTATE.
 */
async function attempt(tx: pg.ClientBase, sql: string, values: unknown[] = [], named = false): Promise<number | string> {
  await tx.query("savepoint a");
  try {
    const n = (await tx.query(sql, values)).rowCount ?? 0;
    await tx.query("release savepoint a");
    return n;
  } catch (err) {
    await tx.query("rollback to savepoint a");
    const { code, constraint } = err as { code?: string; constraint?: string };
    if (named && code === CHECK && constraint) return constraint;
    return refusalOf(err) ?? code ?? String(err);
  }
}

const CHECK = "23514";
const insertPageSql = "insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body) values ($1, $2, 'person', 'New', '{new}', $3, $4, $5, '{}')";

describe("reading pages", () => {
  test("no scope reads no page, field, link or change of history", async () => {
    const counts = await as(null, async (tx) => (await tx.query("select (select count(*) from pages) + (select count(*) from page_fields) + (select count(*) from page_links) + (select count(*) from reveals) as n")).rows[0].n);
    assert.equal(Number(counts), 0);
  });

  test("a DM reads every page that is not only me, shared or in the trash, and no only-me page, and a DM of One naming Two reads nothing", async () => {
    for (const dm of [w.dm1, w.dm2]) {
      assert.deepEqual(await as({ account: dm, campaign: w.one }, (tx) => ids(tx, "select id from pages")), dmReads());
    }
    assert.deepEqual(await as({ account: w.dm1, campaign: w.two }, (tx) => ids(tx, "select id from pages")), [], "a scope naming a campaign the DM is not in");
    assert.deepEqual(await as({ account: w.dm3, campaign: w.one }, (tx) => ids(tx, "select id from pages")), [], "Two's DM naming One");
    assert.deepEqual(await as({ account: w.dm3, campaign: w.two }, (tx) => ids(tx, "select id from pages")), [w.elsewhere]);
    assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => ids(tx, "select id from pages where id = any($1)", [[w.p1Pages[0], w.elsewhere]])), [], "named by ID");
  });

  test("a Player reads their own only-me pages, the party's outside the trash and those shared with them, a Viewer the party's, and none reads another page even named by ID", async () => {
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => ids(tx, "select id from pages")), p1Reads());
    assert.deepEqual(await as({ account: w.p2, campaign: w.one }, (tx) => ids(tx, "select id from pages")), p2Reads());
    assert.deepEqual(await as({ account: w.viewer, campaign: w.one }, (tx) => ids(tx, "select id from pages")), sorted(w.party));
    const named = [w.dmPages[0], w.p2Pages[0], w.oldPier, w.elsewhere];
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => ids(tx, "select id from pages where id = any($1)", [named])), [], "a DM page, another's only-me page, a party page in the trash and another campaign's");
    assert.deepEqual(await as({ account: w.p2, campaign: w.one }, (tx) => ids(tx, "select id from pages where id = any($1)", [[...w.p1Pages, w.ledger]])), [], "nor a page shared with another Player");
    assert.deepEqual(await as({ account: w.viewer, campaign: w.one }, (tx) => ids(tx, "select id from pages where id = any($1)", [[w.ledger, w.ballad, w.oldPier]])), [], "a Viewer reads no chosen page");
    assert.equal(await as({ account: w.p1, campaign: w.one }, async (tx) => (await tx.query("select 1 from page_fields where page_id = any($1)", [[w.dmPages[0], w.oldPier]])).rowCount), 0, "no field of a page it cannot read");
  });

  test("fields follow their page, and a link row reaches a reader who does not write its source only when its target is null or one they read (D-261206-7)", async () => {
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => ids(tx, "select page_id as id from page_fields")), p1Reads());
    assert.deepEqual(await as({ account: w.dm2, campaign: w.one }, (tx) => ids(tx, "select page_id as id from page_fields")), dmReads());
    assert.deepEqual(await as({ account: w.viewer, campaign: w.one }, (tx) => ids(tx, "select page_id as id from page_fields")), sorted(w.party));
    // Linked from, links first: Cael's page is linked from 5 DM pages, none of which Cael reads, and from The Docks, which he reads.
    const linkedFrom = (tx: pg.ClientBase, target: string) =>
      ids(tx, "with l as materialized (select source_page_id from page_links where target_page_id = $1 and detached_at is null) select p.id from l join pages p on p.id = l.source_page_id", [target]);
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => linkedFrom(tx, w.p1Pages[0]!)), [w.party[0]]);
    assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => linkedFrom(tx, w.dmPages[0]!)), []);
    assert.equal(await as({ account: w.dm1, campaign: w.one }, async (tx) => (await tx.query("select 1 from page_links where target_page_id = $1", [w.dmPages[0]])).rowCount), 0, "nor their link rows");
    // A co-DM reads the DM pages' raw link rows to Cael's page, and joining the target under the policies gives no entry for a link map.
    const raw = await as({ account: w.dm2, campaign: w.one }, async (tx) => (await tx.query<{ id: string; target_page_id: string }>("select id, target_page_id from page_links where source_page_id = any($1)", [[...w.toP1.keys()]])).rows);
    assert.deepEqual(new Map(raw.map((r) => [r.id, r.target_page_id])), new Map([...w.toP1.values()].map((handle) => [handle, w.p1Pages[0]])));
    const map = await as({ account: w.dm2, campaign: w.one }, (tx) => ids(tx, "select l.id from page_links l join pages t on t.campaign_id = l.campaign_id and t.id = l.target_page_id where l.source_page_id = any($1)", [[...w.toP1.keys()]]));
    assert.deepEqual(map, []);

    // The Docks' rows, by who reads them: its writers all four, and each reader those whose target is none or one they read.
    const docksRows = (scope: Scope) => as(scope, (tx) => ids(tx, "select id from page_links where source_page_id = $1", [w.party[0]]));
    const { toDm, toSaltmere, dead, toCael } = w.docks;
    assert.deepEqual(await docksRows({ account: w.dm2, campaign: w.one }), sorted([toDm, toSaltmere, dead, toCael]));
    assert.deepEqual(await docksRows({ account: w.p1, campaign: w.one }), sorted([toSaltmere, dead, toCael]), "Cael reads his own page");
    assert.deepEqual(await docksRows({ account: w.p2, campaign: w.one }), sorted([toSaltmere, dead]));
    assert.deepEqual(await docksRows({ account: w.viewer, campaign: w.one }), sorted([toSaltmere, dead]));
    assert.equal(await as({ account: w.p2, campaign: w.one }, async (tx) => (await tx.query("select 1 from page_links where target_page_id = any($1)", [[w.dmPages[1], w.p1Pages[0]]])).rowCount), 0, "no row names those targets to Edda");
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

  test("a match by title key finds a Player's page for that Player and not for a DM, and a party page for a Player and a Viewer", async () => {
    const match = (tx: pg.ClientBase, key: string) => ids(tx, "select id from pages where exists (select 1 from unnest(title_keys) k where starts_with(k, $1))", [key]);
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => match(tx, "cor")), [w.p1Pages[0]]);
    assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => match(tx, "cor")), []);
    assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => match(tx, "mira")), [w.dmPages[0]], "not Two's Mira Vell");
    for (const account of [w.p2, w.viewer]) assert.deepEqual(await as({ account, campaign: w.one }, (tx) => match(tx, "thedocks")), [w.party[0]]);
    assert.deepEqual(await as({ account: w.p2, campaign: w.one }, (tx) => match(tx, "ledger")), [], "not a page shared with another Player");
    assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => match(tx, "oldpier")), [], "nor a party page in the trash");
  });

  test("the DMs read the campaign's changes of audience, and a Player, a Viewer and another campaign's DM read none", async () => {
    const read = (account: string, campaign: string) => as({ account, campaign }, async (tx) => (await tx.query("select 1 from reveals")).rowCount);
    assert.equal(await read(w.dm2, w.one), 1);
    for (const [account, campaign] of [[w.p1, w.one], [w.viewer, w.one], [w.dm3, w.two], [w.dm3, w.one]] as const) assert.equal(await read(account, campaign), 0);
  });
});

describe("reading pages through project.ts (docs/design/m4-audiences.md, Appendix A)", () => {
  test("the counts, a type's list, a link map, Linked from and the menu's matches each hold what their reader reads and nothing more", async () => {
    const one = w.one;
    const places = (account: string) => as({ account, campaign: one }, async (tx) => (await projectCounts(tx, one)).place);
    assert.deepEqual([await places(w.dm1), await places(w.p1), await places(w.viewer)], [9, 2, 2], "seven DM places and two party places, the one in the trash left out");
    const listed = (account: string) =>
      as({ account, campaign: one }, async (tx) => {
        const list = await projectList(tx, one, { type: "place", sort: "name" });
        return list === "no_cursor" ? [] : list.pages.map((p) => p.title);
      });
    assert.deepEqual(await listed(w.p2), ["Saltmere", "The Docks"]);
    assert.deepEqual(await as({ account: w.p2, campaign: one }, async (tx) => Object.keys(await projectLinks(tx, one, w.party[0]!))), [w.docks.toSaltmere]);
    assert.deepEqual(await as({ account: w.p1, campaign: one }, async (tx) => Object.keys(await projectLinks(tx, one, w.party[0]!)).sort()), sorted([w.docks.toSaltmere, w.docks.toCael]));
    const from = await as({ account: w.viewer, campaign: one }, (tx) => projectLinkedFrom(tx, one, w.party[1]!));
    assert.deepEqual(from?.links.map((l) => l.pageId), [w.party[0]]);
    assert.deepEqual(await as({ account: w.p1, campaign: one }, async (tx) => (await projectMatches(tx, one, "led", undefined)).pages.map((p) => p.id)), [w.ledger]);
    assert.deepEqual(await as({ account: w.p2, campaign: one }, async (tx) => (await projectMatches(tx, one, "led", undefined)).pages), []);
    const page = await as({ account: w.p2, campaign: one }, (tx) => projectPage(tx, one, w.ballad));
    assert.equal(page?.canEdit, false, "a Player reads a page shared with them and writes none of it");
    assert.equal(await as({ account: w.p2, campaign: one }, (tx) => projectPage(tx, one, w.ledger)), null);
  });
});

describe("writing pages", () => {
  test("a Player's and a Viewer's writes touch no DM page they read or not, nor another Player's, and each writer changes only what W admits", async () => {
    await as({ account: w.p1, campaign: w.one }, async (tx) => {
      for (const page of [w.dmPages[0], w.party[0], w.ledger, w.ballad]) {
        assert.equal(await attempt(tx, "update pages set title = 'Mine' where id = $1", [page]), 0, page);
        assert.equal(await attempt(tx, "update page_fields set value = '\"dead\"' where page_id = $1", [page]), 0, page);
        assert.equal(await attempt(tx, "delete from page_links where source_page_id = $1", [page]), 0, page);
        assert.equal(await attempt(tx, "delete from pages where id = $1", [page]), 0, page);
      }
      assert.equal(await attempt(tx, "delete from pages where id = $1", [w.p2Pages[0]]), 0);
      assert.equal(await attempt(tx, "delete from page_links where source_page_id = any($1)", [[...w.toP1.keys()]]), 0);
      assert.equal(await attempt(tx, "update pages set title = title"), w.p1Pages.length);
      assert.equal(await attempt(tx, "delete from page_links"), 10, "the links of their own pages");
    });
    await as({ account: w.viewer, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, "update pages set title = title"), 0);
      assert.equal(await attempt(tx, "delete from page_fields"), 0);
      assert.equal(await attempt(tx, "delete from pages"), 0);
    });
    await as({ account: w.dm2, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, "update pages set title = title"), dmReads().length, "a DM writes every DM page, shared or a co-DM's");
      assert.equal(await attempt(tx, "delete from page_fields"), dmReads().length);
      assert.equal(await attempt(tx, "delete from pages where id = any($1)", [w.p1Pages]), 0);
    });
  });

  test("a Player's DM page, a Viewer's only-me page, a DM's only-me page and a page in another's name are refused, and each maker's own goes in", async () => {
    await as({ account: w.p1, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "dms", null, w.p1]), "refused");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "party", null, w.p1]), "refused", "a shared page");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.p2, w.p1]), "refused", "owned by another");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.p1, w.p2]), "refused", "made in another's name");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.two, "author", w.p1, w.p1]), "refused", "in another campaign than the scope's");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.p1, w.p1]), 1);
    });
    await as({ account: w.viewer, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.viewer, w.viewer]), "refused");
    });
    await as({ account: w.dm1, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.dm1, w.dm1]), "refused", "a DM who owns no only-me page here");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "party", null, w.dm1]), "refused", "a new page starts only you");
      assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "dms", null, w.dm1]), 1);
    });
  });

  test("a DM makes an only-me page only while they own one in the campaign, as a promoted DM's Duplicate does, and only in their own name (D-261206-45)", async () => {
    const kept = await insertPage(owner, { campaign: w.one, owner: w.dm2, title: "Dana's notes" });
    const elsewhere = await insertPage(owner, { campaign: w.two, owner: w.dm1, title: "Bree's notes in Two" });
    try {
      await as({ account: w.dm2, campaign: w.one }, async (tx) => {
        assert.deepEqual(await ids(tx, "select id from pages where owner_id is not null"), [kept], "and reads it alone of the only-me pages");
        assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.dm2, w.dm2]), 1);
        assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.dm1, w.dm2]), "refused", "owned by a DM who owns none");
      });
      await as({ account: w.dm1, campaign: w.one }, async (tx) => {
        assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.dm1, w.dm1]), "refused", "one owned in another campaign counts for nothing here");
      });
      await owner.query("update campaigns set archived_at = now() where id = $1", [w.one]);
      await as({ account: w.dm2, campaign: w.one }, async (tx) => {
        assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.dm2, w.dm2]), "refused", "an archived campaign");
      });
    } finally {
      await owner.query("update campaigns set archived_at = null where id = $1", [w.one]);
      await owner.query("delete from pages where id = any($1)", [[kept, elsewhere]]);
    }
  });

  test("a field or link goes in only on a page its writer may write", async () => {
    const field = "insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'location', '[]')";
    const link = "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, '', 0, 0)";
    await as({ account: w.p1, campaign: w.one }, async (tx) => {
      for (const page of [w.dmPages[0]!, w.party[1]!, w.ledger]) {
        assert.equal(await attempt(tx, field, [w.one, page]), "refused", page);
        assert.equal(await attempt(tx, link, [page, randomUUID(), w.one, w.p1Pages[0]]), "refused", page);
      }
      assert.equal(await attempt(tx, field, [w.one, w.p1Pages[0]]), 1);
      // A link's target needs no read of it in the policies: the route reads it first, since foreign keys bypass them.
      assert.equal(await attempt(tx, link, [w.p1Pages[0], randomUUID(), w.one, w.dmPages[0]]), 1);
    });
    await as({ account: w.dm1, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, link, [w.party[1], randomUUID(), w.one, w.dmPages[0]]), 1, "a DM writes a shared page's links");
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

  test("the column privileges keep a page's campaign, owner and maker, a field's page and key, and a link's source and target, for a DM too", async () => {
    await as({ account: w.dm1, campaign: w.one }, async (tx) => {
      for (const sql of [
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
        "insert into pages (id, campaign_id, type, title, title_keys, audience, readers, created_by, body) values (gen_random_uuid(), hoard_campaign_id(), 'lore', 'x', '{}', 'dms', '{}', hoard_account_id(), '{}')",
      ]) {
        assert.equal(await attempt(tx, sql), "no privilege", sql);
      }
    });
  });

  test("a page's audience and readers change only under W, and the checks keep a DM's page off only me, a Player's on it, and readers on chosen pages alone (docs/design/m4-audiences.md, section 2)", async () => {
    await as({ account: w.dm1, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, "update pages set audience = audience, readers = readers"), dmReads().length, "every DM page, and no only-me page");
      assert.equal(await attempt(tx, "update pages set audience = 'party' where id = $1", [w.dmPages[0]]), 1);
      assert.equal(await attempt(tx, "update pages set audience = 'chosen', readers = $2 where id = $1", [w.dmPages[1], [w.p2]]), 1);
      assert.equal(await attempt(tx, "update pages set audience = 'dms', readers = '{}' where id = $1", [w.ledger]), 1);
      // The new row must stay one the DM reads, so R refuses it before the check does.
      assert.equal(await attempt(tx, "update pages set audience = 'author' where id = $1", [w.dmPages[2]]), "refused", "a DM's page made only me");
      assert.equal(await attempt(tx, "update pages set audience = 'chosen' where id = $1", [w.dmPages[2]], true), "pages_readers_check", "chosen without readers");
      assert.equal(await attempt(tx, "update pages set readers = $2 where id = $1", [w.dmPages[2], [w.p1]], true), "pages_readers_check", "readers on an only-you page");
      assert.equal(await attempt(tx, "update pages set readers = $2 where id = $1", [w.party[1], [w.p1]], true), "pages_readers_check", "readers on a party page");
      assert.equal(await attempt(tx, "update pages set audience = 'party' where id = $1", [w.p1Pages[0]]), 0, "no only-me page of another");
    });
    await as({ account: w.p1, campaign: w.one }, async (tx) => {
      assert.equal(await attempt(tx, "update pages set audience = 'party' where id = $1", [w.p1Pages[0]]), CHECK, "a Player's page widened");
      assert.equal(await attempt(tx, "update pages set audience = 'dms' where id = $1", [w.p1Pages[0]]), CHECK);
      assert.equal(await attempt(tx, "update pages set readers = $2 where id = $1", [w.p1Pages[0], [w.p2]], true), "pages_readers_check", "readers on an only-me page");
      assert.equal(await attempt(tx, "update pages set audience = 'party' where id = any($1)", [[w.ledger, w.ballad]]), 0, "nor a page shared with them");
    });

    // 500 readers and no more, in a campaign of its own with 501 Players, since a list names only Players (D-261207-2).
    const [dm, campaign] = [await insertAccount(owner), randomUUID()];
    await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Crowd', $2)", [campaign, dm]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [campaign, dm]);
    try {
      const players = await insertPlayers(owner, campaign, 501);
      const page = await insertPage(owner, { campaign, createdBy: dm, audience: "chosen", readers: players.slice(0, 1) });
      await as({ account: dm, campaign }, async (tx) => {
        assert.equal(await attempt(tx, "update pages set readers = $2 where id = $1", [page, players], true), "pages_readers_check", "501 readers");
        assert.equal(await attempt(tx, "update pages set readers = $2 where id = $1", [page, players.slice(0, 500)]), 1, "500");
      });
    } finally {
      await owner.query("delete from campaigns where id = $1", [campaign]);
    }
  });

  test("a page lists only current Players of its campaign, each once: a Viewer, a DM, a stranger, another campaign's Player, a departed Player, a duplicate and a null are refused, and a Player goes in (D-261207-2)", async () => {
    const [stranger, theirs, departed] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $3, 'player'), ($2, $4, 'player')", [w.two, w.one, theirs, departed]);
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.one, departed]);
    try {
      await as({ account: w.dm1, campaign: w.one }, async (tx) => {
        const share = (page: string, readers: Array<string | null>) => attempt(tx, "update pages set audience = 'chosen', readers = $2 where id = $1", [page, readers], true);
        for (const [label, readers] of [
          ["a Viewer", [w.viewer]],
          ["a DM", [w.dm2]],
          ["a stranger", [stranger]],
          ["another campaign's Player", [theirs]],
          ["a Player who left", [departed]],
          ["a Player twice", [w.p1, w.p1]],
          ["a null", [w.p1, null]],
          ["a Viewer beside a Player", [w.p2, w.viewer]],
        ] as const) {
          assert.equal(await share(w.dmPages[3]!, [...readers]), "pages_readers_players", label);
          // Ballad already lists both Players, so each of these is checked as an addition to a list.
          assert.equal(await share(w.ballad, [w.p1, w.p2, ...readers]), "pages_readers_players", `${label}, added to a list`);
        }
        assert.equal(await share(w.dmPages[3]!, [w.p1, w.p2]), 1, "Players go in");
        assert.equal(await share(w.ledger, [w.p2]), 1, "and in place of another");
      });
    } finally {
      // Deleting the accounts takes their member and departure rows with them.
      await owner.query("delete from users where id = any($1)", [[stranger, theirs, departed]]);
    }
  });
});

describe("roles and archives", () => {
  test("a Viewer reads the only-me pages it made as a Player and the party's, and writes none, and an archived campaign's DM still reads and writes nothing", async () => {
    const mine = await insertPage(owner, { campaign: w.one, owner: w.viewer, title: "Old notes" });
    try {
      await as({ account: w.viewer, campaign: w.one }, async (tx) => {
        assert.deepEqual(await ids(tx, "select id from pages"), sorted([mine, ...w.party]));
        assert.equal(await attempt(tx, "update pages set title = 'x'"), 0);
        assert.equal(await attempt(tx, "delete from pages"), 0);
      });
    } finally {
      await owner.query("delete from pages where id = $1", [mine]);
    }
    await owner.query("update campaigns set archived_at = now() where id = $1", [w.one]);
    try {
      await as({ account: w.dm1, campaign: w.one }, async (tx) => {
        assert.deepEqual(await ids(tx, "select id from pages"), dmReads(), "reads still");
        assert.equal(await attempt(tx, "update pages set title = title"), 0);
        assert.equal(await attempt(tx, "update pages set audience = 'party' where id = $1", [w.dmPages[0]]), 0, "nor shares one");
        assert.equal(await attempt(tx, "delete from page_fields"), 0);
        assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "dms", null, w.dm1]), "refused");
      });
      assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => ids(tx, "select id from pages")), p1Reads(), "a Player still reads what is shared with them");
    } finally {
      await owner.query("update campaigns set archived_at = null where id = $1", [w.one]);
    }
  });

  test("a role change reads by the new role at the next statement: a Player made a DM reads the DM pages, keeps their own and leaves every reader list, and a DM made a Player reads the party's pages alone", async () => {
    const lists = async () => (await owner.query<{ id: string; audience: string; readers: string[] }>("select id, audience, readers from pages where id = any($1) order by id", [[w.ledger, w.ballad]])).rows;
    const before = await lists();
    await owner.query("update campaign_members set role = case account_id when $2 then 'dm' else 'player' end where campaign_id = $1 and account_id in ($2, $3)", [w.one, w.p1, w.dm1]);
    try {
      assert.deepEqual(await as({ account: w.p1, campaign: w.one }, (tx) => ids(tx, "select id from pages")), sorted([...dmReads(), ...w.p1Pages]));
      assert.deepEqual(await as({ account: w.dm1, campaign: w.one }, (tx) => ids(tx, "select id from pages")), sorted(w.party), "no reader list names a Player who was a DM");
      const after = new Map((await lists()).map((r) => [r.id, r]));
      assert.deepEqual([after.get(w.ledger)?.audience, after.get(w.ledger)?.readers], ["dms", []], "an emptied list falls back to only you");
      assert.deepEqual([after.get(w.ballad)?.audience, after.get(w.ballad)?.readers], ["chosen", [w.p2]]);
      await as({ account: w.p1, campaign: w.one }, async (tx) => {
        assert.equal(await attempt(tx, "update pages set title = title where owner_id = $1", [w.p1]), w.p1Pages.length, "still writes their own only-me pages");
        assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "author", w.p1, w.p1]), 1, "and copies one, owning some (D-261206-45)");
        assert.equal(await attempt(tx, insertPageSql, [randomUUID(), w.one, "dms", null, w.p1]), 1, "and makes DM pages from now on");
      });
    } finally {
      await owner.query("update campaign_members set role = case account_id when $2 then 'player' else 'dm' end where campaign_id = $1 and account_id in ($2, $3)", [w.one, w.p1, w.dm1]);
      for (const row of before) await owner.query("update pages set audience = $2, readers = $3 where id = $1", [row.id, row.audience, row.readers]);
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

describe("the viewer functions (docs/design/m4-audiences.md, section 2)", () => {
  type Viewer = { preview: string; role: string | null; id: string | null };
  const viewer = (scope: Scope | null, preview?: string) => as(scope, async (tx) => (await tx.query<Viewer>("select hoard_preview() as preview, hoard_viewer_role() as role, hoard_viewer_id() as id")).rows[0], preview);

  test("read the actor with no preview, a Player or the party for a DM of the scope's campaign, and anything else as no one", async () => {
    const one = (account: string) => ({ account, campaign: w.one });
    assert.deepEqual(await viewer(one(w.dm1)), { preview: "", role: "dm", id: w.dm1 });
    assert.deepEqual(await viewer(one(w.viewer)), { preview: "", role: "viewer", id: w.viewer });
    assert.deepEqual(await viewer(one(w.dm1), w.p1), { preview: w.p1, role: "player", id: w.p1 });
    assert.deepEqual(await viewer(one(w.dm1), w.p1.toUpperCase()), { preview: w.p1.toUpperCase(), role: "player", id: w.p1 }, "an ID in upper case reads as its lower-case form");
    assert.deepEqual(await viewer(one(w.dm2), "party"), { preview: "party", role: "viewer", id: null });
    for (const preview of [w.viewer, w.dm2, w.dm1, randomUUID(), "Party", " ", "not-a-uuid", `${w.p1} `]) {
      assert.deepEqual(await viewer(one(w.dm1), preview), { preview, role: null, id: null }, `a DM's preview of ${JSON.stringify(preview)}`);
    }
    for (const account of [w.p2, w.viewer]) {
      for (const preview of [w.p1, "party"]) assert.deepEqual(await viewer(one(account), preview), { preview, role: null, id: null }, "a preview set by someone who is no DM");
    }
    assert.deepEqual(await viewer({ account: w.dm3, campaign: w.two }, w.p1), { preview: w.p1, role: null, id: null }, "a Player of another campaign");
    assert.deepEqual(await viewer({ account: w.dm3, campaign: w.one }, "party"), { preview: "party", role: null, id: null }, "a DM of another campaign naming this one");
    assert.deepEqual(await viewer({ account: w.dm1 }, "party"), { preview: "party", role: null, id: null }, "no campaign in scope");
    assert.deepEqual(await viewer(null, "party"), { preview: "party", role: null, id: null }, "no scope");
    assert.deepEqual(await viewer(null), { preview: "", role: null, id: null });
  });

  test("a DM's preview reads what that Player or the party reads, never the DM's own only-me pages, and a preview anyone else sets reads nothing, not even their own pages", async () => {
    const kept = await insertPage(owner, { campaign: w.one, owner: w.dm2, title: "Dana's notes" });
    try {
      const read = (account: string, preview: string, sql = "select id from pages") => as({ account, campaign: w.one }, (tx) => ids(tx, sql), preview);
      assert.deepEqual(await read(w.dm2, w.p1), sorted([...w.party, w.ledger, w.ballad]), "Cael's own reads without his only-me pages");
      assert.deepEqual(await read(w.dm2, w.p2), sorted([...w.party, w.ballad]));
      assert.deepEqual(await read(w.dm2, "party"), sorted(w.party), "what a Viewer reads, with no only-me page");
      assert.deepEqual(await read(w.dm2, w.p1, "select page_id as id from page_fields"), sorted([...w.party, w.ledger, w.ballad]));
      assert.deepEqual(await read(w.dm2, w.p2, "select id from page_links where source_page_id = any(array(select id from pages))"), sorted([w.docks.toSaltmere, w.docks.dead]), "link rows as Edda reads them");
      assert.deepEqual(await read(w.dm2, w.p1, "select id from reveals"), [], "and no history");
      for (const preview of [w.viewer, w.dm1, randomUUID(), "nobody"]) assert.deepEqual(await read(w.dm2, preview), [], `a preview of ${preview}`);
      for (const account of [w.p1, w.viewer]) {
        assert.deepEqual(await read(account, "party"), [], "a Player or Viewer who sets one reads nothing");
        assert.deepEqual(await read(account, account), []);
      }
    } finally {
      await owner.query("delete from pages where id = $1", [kept]);
    }
  });
});

describe("the policies' predicates", () => {
  test("R, O and W are written apart: no read policy calls hoard_can_write(), every write policy holds all of W on owner_id, a field's and a link's applied to their page, and no insert, update or delete policy calls a viewer function (OPUS-3, OPUS-14)", async () => {
    const { rows } = await owner.query<{ table: string; policy: string; cmd: string; qual: string | null; check: string | null }>(
      "select tablename as table, policyname as policy, cmd, qual, with_check as check from pg_policies where tablename in ('pages', 'page_fields', 'page_links') order by 1, 2",
    );
    assert.equal(rows.length, 12, "four policies on each table");
    // W's writer part as Postgres writes pages_change's. R reads past it, so only the text tells a child policy that reads its page under R
    // from one that applies W to it.
    const change = rows.find((r) => r.policy === "pages_change")?.qual ?? "";
    const writers = change.slice(change.indexOf("(((owner_id IS NULL)"), -1);
    assert.match(writers, /^\(\(\(owner_id IS NULL\) AND \(\( SELECT hoard_role\(hoard_campaign_id\(\)\) AS hoard_role\) = 'dm'::text\)\) OR \(owner_id = \( SELECT hoard_account_id\(\) AS hoard_account_id\)\)\)$/s);
    const onPage = writers.replaceAll("(owner_id", "(p.owner_id");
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
        else if (r.cmd !== "INSERT") assert.ok(text.includes(writers), `${label} holds W`);
      }
    }
    // Every table's: a viewer function reads for a preview, which never writes (D-261206-13).
    const writes = await owner.query<{ policy: string; qual: string | null; check: string | null }>("select policyname as policy, qual, with_check as check from pg_policies where schemaname = 'public' and cmd <> 'SELECT'");
    assert.ok(["pages_make", "pages_change", "fields_make", "links_delete", "reveals_make", "members_role"].every((name) => writes.rows.some((r) => r.policy === name)), "the write policies of every table");
    for (const r of writes.rows) assert.doesNotMatch(`${r.qual ?? ""} ${r.check ?? ""}`, /hoard_viewer_|hoard_preview/, r.policy);
  });

  test("an image's use applies its page's W to write and its page's R to read, an image goes in only as its budget's writer, and of the image policies only I and a DM's read of a true cover read the viewer functions (docs/design/m4b-images.md, section 2)", async () => {
    const { rows } = await owner.query<{ table: string; policy: string; cmd: string; qual: string | null; check: string | null }>(
      "select tablename as table, policyname as policy, cmd, qual, with_check as check from pg_policies where tablename in ('pages', 'assets', 'asset_uses', 'image_bytes') order by 2",
    );
    const text = (policy: string) => {
      const r = rows.find((row) => row.policy === policy);
      assert.ok(r, policy);
      return `${r.qual ?? ""} ${r.check ?? ""}`;
    };
    assert.deepEqual(
      rows.filter((r) => r.table !== "pages").map((r) => `${r.table} ${r.policy} ${r.cmd}`),
      ["assets assets_make INSERT", "assets assets_read SELECT", "image_bytes image_bytes_read SELECT", "asset_uses uses_delete DELETE", "asset_uses uses_make INSERT", "asset_uses uses_read SELECT"],
      "no update policy and no delete policy on images, and none at all on the budgets but their read",
    );
    const change = rows.find((r) => r.policy === "pages_change")?.qual ?? "";
    const onPage = change.slice(change.indexOf("(((owner_id IS NULL)"), -1).replaceAll("(owner_id", "(p.owner_id");
    for (const policy of ["uses_make", "uses_delete"]) {
      assert.ok(text(policy).includes(onPage), `${policy} applies W's writers to its page`);
      assert.ok(text(policy).includes("( SELECT hoard_can_write() AS hoard_can_write)") && text(policy).includes("(p.campaign_id = ( SELECT hoard_campaign_id() AS hoard_campaign_id))"), `${policy} applies the rest of W`);
    }
    assert.match(text("uses_make"), /AND hoard_image_in_budget\(asset_uses\.asset_id, p\.owner_id\)\)\)\)\)\s*$/, "and a use goes in only for an image of its page's own budget");
    assert.ok(text("uses_make").includes("((asset_uses.part <> 'true_cover'::text) OR (p.owner_id IS NULL))"), "and a true cover only on a page with no owner, which alone holds a real name");
    assert.match(text("uses_read"), /EXISTS \( SELECT 1\s+FROM pages p\s+WHERE \(\(p\.campaign_id = asset_uses\.campaign_id\) AND \(p\.id = asset_uses\.page_id\)\)\)/, "a use reads under its page's R");
    assert.match(text("assets_make"), /\( SELECT hoard_can_write\(\) AS hoard_can_write\) AND \(created_by = \( SELECT hoard_account_id\(\) AS hoard_account_id\)\)/, "an image goes in as its writer, who writes");
    // A true cover with no real name beside it reads to a DM with no preview, which is the viewer's role (milestone 4c's commit 1).
    const dmsTrueCover = "((part <> 'true_cover'::text) OR (( SELECT hoard_viewer_role() AS hoard_viewer_role) = 'dm'::text) OR (EXISTS";
    for (const r of rows.filter((row) => row.table !== "pages")) {
      const all = `${r.qual ?? ""} ${r.check ?? ""}`;
      if (r.cmd === "SELECT") assert.doesNotMatch(all, /hoard_can_write/, r.policy);
      if (r.policy === "assets_read") assert.match(all, /hoard_viewer_role\(\).*hoard_preview\(\)/s, "I reads for the viewer, so a preview reads as its Player");
      else if (r.policy === "uses_read") {
        assert.equal(all.split(dmsTrueCover).length, 2, "a use reads the viewer's role once, for a true cover");
        assert.doesNotMatch(all.replace(dmsTrueCover, ""), /hoard_viewer_|hoard_preview/, "and reads the actor alone otherwise");
      } else assert.doesNotMatch(all, /hoard_viewer_|hoard_preview/, `${r.policy} reads the actor alone`);
    }
  });

  test("CAN_EDIT is W as pages_change writes it with no preview, says for each member what an update would touch (OPUS-3), and reads false in a preview (D-261206-36)", async () => {
    assert.equal(CAN_EDIT, `(${WRITES} and (select hoard_preview()) = '')`, "canEdit is W with no preview");
    const client = await owner.connect();
    try {
      await client.query(`create temporary view can_edit as select ${WRITES} as can_edit from pages p`);
      const view = (await client.query<{ def: string }>("select pg_get_viewdef('can_edit'::regclass) as def")).rows[0]!.def;
      const change = (await client.query<{ qual: string }>("select qual from pg_policies where policyname = 'pages_change'")).rows[0]!.qual;
      // The answer reads W's null as false, as the policy does.
      const expression = /^\s*SELECT COALESCE\((.*), false\) AS can_edit\s+FROM pages p;?\s*$/s.exec(view)?.[1];
      assert.ok(expression, view);
      assert.ok(change.endsWith(`AND ${expression.slice(1, -1)})`), `${expression} closes ${change}`);
    } finally {
      client.release(true);
    }
    for (const account of [w.dm1, w.p1, w.p2, w.viewer, w.dm3]) {
      await as({ account, campaign: w.one }, async (tx) => {
        const editable = await ids(tx, `select p.id from pages p where ${CAN_EDIT}`);
        await tx.query("savepoint u");
        const updated = sorted((await tx.query<{ id: string }>("update pages set title = title returning id")).rows.map((r) => r.id));
        await tx.query("rollback to savepoint u");
        assert.deepEqual(editable, updated, account);
      });
    }
    // A DM who previews still holds W, which reads the actor, so only the preview's clause keeps canEdit false.
    for (const preview of [w.p1, "party"]) {
      await as(
        { account: w.dm1, campaign: w.one },
        async (tx) => {
          assert.ok((await ids(tx, `select p.id from pages p where ${WRITES}`)).length > 0, "W still holds for the DM");
          assert.deepEqual(await ids(tx, `select p.id from pages p where ${CAN_EDIT}`), [], `canEdit in a preview of ${preview}`);
        },
        preview,
      );
    }
  });
});

/**
 * Milestone 4c's secrets and true values (docs/design/m4-audiences.md,
 * section 2, Appendix B and section 12's Page access and Catalog and no
 * scope rows), with the image uses milestone 4b's notes leave for 4c
 * (docs/design/m4b-images.md and docs/design/m4b-covers.md, section 11).
 * The pages here are made for this block and deleted after it, so the
 * world's counts above stay as they were.
 */
describe("secrets and true values (milestone 4c)", () => {
  /** Harbor, a party page, holds a secret of each audience, a real name only you read, a Status the party reads and a Location Cael reads. */
  type Harbor = {
    page: string;
    party: string;
    forP1: string;
    dms: string;
    forP2: string;
    title: string;
    status: string;
    location: string;
    /** Link rows inside the secret for Cael, inside the DMs' secret, and in the Location true value. */
    links: { inP1: string; inDms: string; inLocation: string };
    /** Images: the body's, the secret for Cael's, the DMs' secret's, and the real name's true cover. */
    images: { body: string; inP1: string; inDms: string; trueCover: string };
  };
  let h: Harbor;
  /** A page shared with Cael alone, holding a secret for Edda, who cannot read the page, and one for the party. */
  let shared: { page: string; forP2: string; party: string };
  /** A party page in the trash and an only-you page, each with a party secret. */
  let trashed: { page: string; secret: string };
  let hidden: { page: string; secret: string };

  before(async () => {
    const one = w.one;
    const page = await insertPage(owner, { campaign: one, createdBy: w.dm1, audience: "party", title: "Harbor", type: "place" });
    const secret = (opts: { page?: string; id?: string; audience?: "dms" | "party" | "chosen"; readers?: string[] }) =>
      insertSecret(owner, { campaign: one, page: opts.page ?? page, id: opts.id, audience: opts.audience, readers: opts.readers });
    // IDs in this order, so each order change below pairs a secret a reader reads with one they do not, as first and as second.
    const order = [randomUUID(), randomUUID(), randomUUID(), randomUUID()].sort();
    const [forP2, forP1, party, dms] = [
      await secret({ id: order[0], audience: "chosen", readers: [w.p2] }),
      await secret({ id: order[1], audience: "chosen", readers: [w.p1] }),
      await secret({ id: order[2], audience: "party" }),
      await secret({ id: order[3] }),
    ];
    const title = await insertTrueValue(owner, { campaign: one, page, part: "title", value: "Mira's Harbor", keys: ["mira"] });
    const status = await insertTrueValue(owner, { campaign: one, page, part: "standing", value: "destroyed", audience: "party" });
    const location = await insertTrueValue(owner, { campaign: one, page, part: "part_of", value: [], audience: "chosen", readers: [w.p1] });
    const link = async (opts: { secret?: string; value?: string }) => {
      const id = randomUUID();
      await owner.query(
        "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, source_secret, source_value, label) values ($1, $2, $3, $4, $5, 'Saltmere hides it.', 0, 8, $6, $7, 'Saltmere')",
        [page, id, one, opts.value ? "part_of" : "body", w.party[1], opts.secret ?? null, opts.value ?? null],
      );
      return id;
    };
    const links = { inP1: await link({ secret: forP1 }), inDms: await link({ secret: dms }), inLocation: await link({ value: location }) };
    const image = () => insertImage(owner, { campaign: one, createdBy: w.dm1 });
    const images = { body: await image(), inP1: await image(), inDms: await image(), trueCover: await image() };
    await insertUse(owner, one, page, images.body);
    await insertUse(owner, one, page, images.inP1, forP1);
    await insertUse(owner, one, page, images.inDms, dms);
    await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'true_cover', $3, 0, 0, 'Mira')", [one, page, images.trueCover]);
    const pair = (first: string, second: string) => owner.query("insert into secret_order_changes (campaign_id, page_id, first_id, second_id) values ($1, $2, $3, $4)", [one, page, first, second]);
    await pair(forP1, party);
    await pair(party, dms);
    await pair(forP2, party);
    // Deleted secrets' stamps: the DMs' and Cael's (M4C2-SEC-05).
    await owner.query("insert into secret_stamps (campaign_id, page_id, reader) values ($1, $2, null), ($1, $2, $3)", [one, page, w.p1]);
    h = { page, party, forP1, dms, forP2, title, status, location, links, images };

    const sharedPage = await insertPage(owner, { campaign: one, createdBy: w.dm2, audience: "chosen", readers: [w.p1], title: "Cael's letter", type: "handout" });
    shared = { page: sharedPage, forP2: await secret({ page: sharedPage, audience: "chosen", readers: [w.p2] }), party: await secret({ page: sharedPage, audience: "party" }) };
    const trashedPage = await insertPage(owner, { campaign: one, createdBy: w.dm1, audience: "party", title: "Old Harbor", type: "place", trashedAt: new Date() });
    trashed = { page: trashedPage, secret: await secret({ page: trashedPage, audience: "party" }) };
    const hiddenPage = await insertPage(owner, { campaign: one, createdBy: w.dm1, title: "The plan" });
    hidden = { page: hiddenPage, secret: await secret({ page: hiddenPage, audience: "party" }) };
  });

  after(async () => {
    await owner.query("delete from pages where id = any($1)", [[h.page, shared.page, trashed.page, hidden.page]]);
    await owner.query("delete from assets where id = any($1)", [Object.values(h.images)]);
  });

  /** What a scope reads of this block's rows, each list sorted. */
  const reads = (scope: Scope | null, preview?: string) =>
    as(
      scope,
      async (tx) => ({
        secrets: await ids(tx, "select id from page_secrets where page_id = any($1)", [[h.page, shared.page, trashed.page, hidden.page]]),
        values: await ids(tx, "select id from page_true_values where page_id = $1", [h.page]),
        links: await ids(tx, "select id from page_links where source_page_id = $1 and (source_secret is not null or source_value is not null)", [h.page]),
        orders: (await tx.query<{ n: number }>("select count(*)::int as n from secret_order_changes where page_id = $1", [h.page])).rows[0]!.n,
        uses: sorted((await tx.query<{ asset_id: string }>("select asset_id from asset_uses where page_id = $1", [h.page])).rows.map((r) => r.asset_id)),
        images: await ids(tx, "select id from assets where id = any($1)", [Object.values(h.images)]),
      }),
      preview,
    );

  test("a secret, a true value, a link inside one, an order change and an image's use inside a secret or as a true cover each read under their page's R and their own audience, for every role and under no scope", async () => {
    const all = {
      secrets: sorted([h.party, h.forP1, h.dms, h.forP2, shared.forP2, shared.party, trashed.secret, hidden.secret]),
      values: sorted([h.title, h.status, h.location]),
      links: sorted(Object.values(h.links)),
      orders: 3,
      uses: sorted(Object.values(h.images)),
      images: sorted(Object.values(h.images)),
    };
    for (const dm of [w.dm1, w.dm2]) assert.deepEqual(await reads({ account: dm, campaign: w.one }), all, "a DM reads every one, in the trash and on an only-you page included");
    const cael = {
      secrets: sorted([h.party, h.forP1, shared.party]),
      values: sorted([h.status, h.location]),
      links: sorted([h.links.inP1, h.links.inLocation]),
      orders: 1,
      uses: sorted([h.images.body, h.images.inP1]),
      images: sorted([h.images.body, h.images.inP1]),
    };
    assert.deepEqual(await reads({ account: w.p1, campaign: w.one }), cael, "Cael: the party's and his own, never one for Edda nor one of a page he cannot read");
    const edda = { secrets: sorted([h.party, h.forP2]), values: [h.status], links: [], orders: 1, uses: [h.images.body], images: [h.images.body] };
    assert.deepEqual(await reads({ account: w.p2, campaign: w.one }), edda, "Edda: hers on a page she reads, and not hers on a page shared with Cael alone");
    const finn = { secrets: [h.party], values: [h.status], links: [], orders: 0, uses: [h.images.body], images: [h.images.body] };
    assert.deepEqual(await reads({ account: w.viewer, campaign: w.one }), finn, "a Viewer: the party's alone");
    const none = { secrets: [], values: [], links: [], orders: 0, uses: [], images: [] };
    assert.deepEqual(await reads({ account: w.dm3, campaign: w.one }), none, "another campaign's DM naming One");
    assert.deepEqual(await reads({ account: w.dm1, campaign: w.two }), none, "a DM of One in Two's scope");
    assert.deepEqual(await reads(null), none, "no scope");
    assert.deepEqual(await reads({ account: w.dm2, campaign: w.one }, w.p1), cael, "a DM's preview of Cael reads as Cael");
    assert.deepEqual(await reads({ account: w.dm2, campaign: w.one }, "party"), finn, "and of the party as a Viewer");
    for (const preview of [w.viewer, randomUUID()]) assert.deepEqual(await reads({ account: w.dm2, campaign: w.one }, preview), none, `a preview of ${preview} reads nothing`);
    assert.deepEqual(await reads({ account: w.p1, campaign: w.one }, "party"), none, "a preview a Player sets reads nothing");
  });

  test("a true cover with no real name beside it reads, counts and deletes alike for every DM, stays hidden from a Player, a Viewer and a preview, and no true cover goes on a page with an owner (FABLE-3, M4C1-OPUS-4, M4C1-OPUS-5)", async () => {
    // A party page every member reads, so only the cover's own clause hides it.
    const page = await insertPage(owner, { campaign: w.one, createdBy: w.dm1, audience: "party", title: "Lantern", type: "place" });
    const [image, next] = [await insertImage(owner, { campaign: w.one, createdBy: w.dm1 }), await insertImage(owner, { campaign: w.one, createdBy: w.dm1 })];
    const trueCover = "insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'true_cover', $3, 0, 0, 'Lantern')";
    await owner.query(trueCover, [w.one, page, image]);
    try {
      const counted = (await owner.query<{ n: number }>("select hoard_page_bytes($1) as n", [page])).rows[0]!.n;
      const seen = (scope: Scope, preview?: string) => as(scope, async (tx) => (await tx.query<{ asset_id: string }>("select asset_id from asset_uses where page_id = $1", [page])).rows.map((r) => r.asset_id), preview);
      for (const dm of [w.dm1, w.dm2]) {
        assert.deepEqual(await seen({ account: dm, campaign: w.one }), [image], "a DM reads it");
        await as({ account: dm, campaign: w.one }, async (tx) => {
          assert.equal((await tx.query<{ n: number }>("select hoard_page_bytes($1) as n", [page])).rows[0]!.n, counted, "counts it as the owner does");
          assert.equal(await attempt(tx, "delete from asset_uses where page_id = $1 and part = 'true_cover'", [page]), 1, "deletes it");
          assert.equal(await attempt(tx, trueCover, [w.one, page, next]), 1, "and puts the next in its place");
        });
      }
      for (const account of [w.p1, w.p2, w.viewer]) assert.deepEqual(await seen({ account, campaign: w.one }), [], `${account} reads none`);
      for (const preview of [w.p1, "party"]) assert.deepEqual(await seen({ account: w.dm2, campaign: w.one }, preview), [], `a DM's preview of ${preview} reads none`);
      // A Player's own page takes their own image as its cover, and no true cover, since no real name goes there.
      await as({ account: w.p1, campaign: w.one }, async (tx) => {
        const own = await insertImage(tx, { campaign: w.one, owner: w.p1 });
        const use = (part: string) => attempt(tx, "insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, $3, $4, 0, 0, '')", [w.one, w.p1Pages[0], part, own]);
        assert.equal(await use("true_cover"), "refused", "a true cover on a Player's own page");
        assert.equal(await use("cover"), 1, "a cover on it");
      });
    } finally {
      await owner.query("delete from pages where id = $1", [page]);
      await owner.query("delete from assets where id = any($1)", [[image, next]]);
    }
  });

  test("only a DM who writes a page writes its secrets, true values, order changes and deletions' stamps: a Player, a Viewer, another campaign's DM and an archived campaign's DM write none, and none goes on an only-me page (M4C4-FABLE-5)", async () => {
    const writes = (scope: Scope) =>
      as(scope, async (tx) => ({
        secrets: await attempt(tx, "update page_secrets set body = body, updated_at = updated_at where page_id = $1", [h.page]),
        values: await attempt(tx, "update page_true_values set value = value where page_id = $1", [h.page]),
        orders: await attempt(tx, "update secret_order_changes set changed_at = changed_at where page_id = $1", [h.page]),
        deleted: await attempt(tx, "delete from page_secrets where page_id = $1", [h.page]),
        made: await attempt(tx, "insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place) values ($1, $2, gen_random_uuid(), 'dms', '{}', '\\x01', 0, 0)", [w.one, h.page]),
        valued: await attempt(tx, "insert into page_true_values (campaign_id, page_id, id, part, value, audience) values ($1, $2, gen_random_uuid(), 'part_of', '[]', 'dms') on conflict do nothing", [w.one, h.page]),
        stamps: await attempt(tx, "update secret_stamps set stamped_at = stamped_at where page_id = $1", [h.page]),
        unstamped: await attempt(tx, "delete from secret_stamps where page_id = $1", [h.page]),
        stamped: await attempt(tx, "insert into secret_stamps (campaign_id, page_id, reader) values ($1, $2, $3)", [w.one, h.page, w.p2]),
      }));
    assert.deepEqual(await writes({ account: w.dm2, campaign: w.one }), { secrets: 4, values: 3, orders: 3, deleted: 4, made: 1, valued: 0, stamps: 2, unstamped: 2, stamped: 1 }, "a DM writes them all");
    const nothing = { secrets: 0, values: 0, orders: 0, deleted: 0, made: "refused", valued: "refused", stamps: 0, unstamped: 0, stamped: "refused" };
    for (const account of [w.p1, w.p2, w.viewer, w.dm3]) assert.deepEqual(await writes({ account, campaign: w.one }), nothing, account);
    await owner.query("update campaigns set archived_at = now() where id = $1", [w.one]);
    try {
      assert.deepEqual(await writes({ account: w.dm1, campaign: w.one }), nothing, "an archived campaign's DM");
    } finally {
      await owner.query("update campaigns set archived_at = null where id = $1", [w.one]);
    }
    // A Player's own only-me page takes no secret and no true value, from its owner or a DM.
    for (const account of [w.p1, w.dm1]) {
      await as({ account, campaign: w.one }, async (tx) => {
        assert.equal(await attempt(tx, "insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place) values ($1, $2, gen_random_uuid(), 'dms', '{}', '\\x01', 0, 0)", [w.one, w.p1Pages[0]]), "refused", account);
        assert.equal(await attempt(tx, "insert into page_true_values (campaign_id, page_id, id, part, value, audience) values ($1, $2, gen_random_uuid(), 'title', '\"x\"', 'dms')", [w.one, w.p1Pages[0]]), "refused", account);
        assert.equal(await attempt(tx, "insert into secret_stamps (campaign_id, page_id, reader) values ($1, $2, null)", [w.one, w.p1Pages[0]]), "refused", account);
      });
    }
  });

  test("the column privileges keep a secret's, a true value's and an order change's campaign, page and ID, a true value's part and a link's source, and the reader lists hold only current Players of the campaign, each once (D-261207-2)", async () => {
    await as({ account: w.dm1, campaign: w.one }, async (tx) => {
      for (const sql of [
        "update page_secrets set campaign_id = campaign_id",
        "update page_secrets set page_id = page_id",
        "update page_secrets set id = id",
        "update page_secrets set created_at = created_at",
        "update page_true_values set part = part",
        "update page_true_values set page_id = page_id",
        "update page_true_values set id = id",
        "update secret_order_changes set first_id = first_id",
        "update secret_order_changes set page_id = page_id",
        "update page_links set source_page_id = source_page_id",
      ]) {
        assert.equal(await attempt(tx, sql), "no privilege", sql);
      }
      assert.equal(await attempt(tx, "update page_links set source_secret = $2, label = 'Saltmere' where id = $1", [h.links.inDms, h.forP1]), 1, "a link moves between its page's items, with the server's label");
      for (const [table, id] of [
        ["page_secrets", h.dms],
        ["page_true_values", h.title],
      ] as const) {
        const share = (readers: Array<string | null>) => attempt(tx, `update ${table} set audience = 'chosen', readers = $2 where id = $1`, [id, readers], true);
        for (const [label, readers] of [
          ["a Viewer", [w.viewer]],
          ["a DM", [w.dm2]],
          ["another campaign's DM", [w.dm3]],
          ["a Player twice", [w.p1, w.p1]],
          ["a null", [w.p1, null]],
        ] as const) {
          assert.equal(await share([...readers]), `${table}_readers_players`, `${table}: ${label}`);
        }
        assert.equal(await share([w.p1, w.p2]), 1, `${table}: Players go in`);
        assert.equal(await attempt(tx, `update ${table} set readers = '{}' where id = $1`, [id], true), `${table}_check`, `${table}: chosen without readers`);
        assert.equal(await attempt(tx, `update ${table} set audience = 'party' where id = $1`, [id], true), `${table}_check`, `${table}: readers on the party`);
      }
    });
  });

  test("a Player made a DM and a Player made a Viewer leave every secret's and true value's reader list at once, an emptied list falling back to only you, and no updated_at moves (D-261206-3)", async () => {
    const lists = async () =>
      (await owner.query<{ id: string; audience: string; readers: string[]; updated_at: Date }>("select id, audience, readers, updated_at from page_secrets where id = any($1) union all select id, audience, readers, updated_at from page_true_values where id = $2 order by id", [[h.forP1, h.forP2, shared.forP2], h.location])).rows;
    const before = await lists();
    for (const [account, role] of [
      [w.p1, "dm"],
      [w.p2, "viewer"],
    ] as const) {
      await owner.query("update campaign_members set role = $3 where campaign_id = $1 and account_id = $2", [w.one, account, role]);
    }
    try {
      const after = await lists();
      assert.deepEqual(
        after.map((r) => ({ id: r.id, audience: r.audience, readers: r.readers })),
        before.map((r) => ({ id: r.id, audience: "dms", readers: [] })),
        "each list held one of them, so each falls back to only you",
      );
      assert.deepEqual(after.map((r) => r.updated_at), before.map((r) => r.updated_at), "and no time moves");
      assert.deepEqual((await reads({ account: w.p2, campaign: w.one })).secrets, [h.party], "a Viewer reads the party's secret alone");
    } finally {
      for (const account of [w.p1, w.p2]) await owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [w.one, account]);
      for (const r of before) {
        const table = r.id === h.location ? "page_true_values" : "page_secrets";
        await owner.query(`update ${table} set audience = $2, readers = $3 where id = $1`, [r.id, r.audience, r.readers]);
      }
    }
  });

  test("their policies are written as R and W are: every write policy holds all of W on a page with no owner, no read policy calls hoard_can_write(), and the read policies of links and uses read the item's own policy (M4C4-FABLE-5 for the stamps)", async () => {
    const { rows } = await owner.query<{ table: string; policy: string; cmd: string; qual: string | null; check: string | null }>(
      "select tablename as table, policyname as policy, cmd, qual, with_check as check from pg_policies where tablename in ('page_secrets', 'page_true_values', 'secret_order_changes', 'secret_stamps') order by 1, 2",
    );
    assert.deepEqual(
      rows.map((r) => `${r.table} ${r.cmd}`).sort(),
      [
        "page_secrets DELETE",
        "page_secrets INSERT",
        "page_secrets SELECT",
        "page_secrets UPDATE",
        "page_true_values DELETE",
        "page_true_values INSERT",
        "page_true_values SELECT",
        "page_true_values UPDATE",
        "secret_order_changes DELETE",
        "secret_order_changes INSERT",
        "secret_order_changes SELECT",
        "secret_order_changes UPDATE",
        "secret_stamps DELETE",
        "secret_stamps INSERT",
        "secret_stamps SELECT",
        "secret_stamps UPDATE",
      ],
    );
    const change = (await owner.query<{ qual: string }>("select qual from pg_policies where policyname = 'pages_change'")).rows[0]!.qual;
    const onPage = change.slice(change.indexOf("(((owner_id IS NULL)"), -1).replaceAll("(owner_id", "(p.owner_id");
    for (const r of rows) {
      const parts = r.cmd === "SELECT" || r.cmd === "DELETE" ? [r.qual] : r.cmd === "INSERT" ? [r.check] : [r.qual, r.check];
      for (const text of parts) {
        assert.ok(text, r.policy);
        if (r.cmd === "SELECT") {
          assert.doesNotMatch(text, /hoard_can_write/, r.policy);
          continue;
        }
        assert.ok(text.includes(onPage), `${r.policy} applies W's writers to its page`);
        assert.ok(text.includes("(p.owner_id IS NULL) AND (p.campaign_id = ( SELECT hoard_campaign_id() AS hoard_campaign_id)) AND ( SELECT hoard_can_write() AS hoard_can_write)"), `${r.policy} holds the rest of W, on a page with no owner`);
      }
    }
    for (const policy of ["secrets_read", "true_values_read"]) {
      const text = rows.find((r) => r.policy === policy)?.qual ?? "";
      assert.match(text, /EXISTS \( SELECT 1\s+FROM pages p\s+WHERE/, `${policy} reads its page under R`);
      assert.match(text, /hoard_viewer_role\(\).*hoard_viewer_id\(\)/s, `${policy} reads its own audience for the viewer`);
    }
    const reads = async (policy: string) => (await owner.query<{ qual: string }>("select qual from pg_policies where policyname = $1", [policy])).rows[0]!.qual;
    assert.match(await reads("links_read"), /source_secret IS NULL\) OR \(EXISTS \( SELECT 1\s+FROM page_secrets s/, "a link inside a secret reads under the secret's policy");
    assert.match(await reads("links_read"), /source_value IS NULL\) OR \(EXISTS \( SELECT 1\s+FROM page_true_values v/, "and one in a true value under its");
    assert.match(await reads("uses_read"), /source_secret IS NULL\) OR \(EXISTS \( SELECT 1\s+FROM page_secrets s/, "a use inside a secret reads under the secret's policy");
    assert.match(
      await reads("uses_read"),
      /part <> 'true_cover'::text\) OR \(\( SELECT hoard_viewer_role\(\) AS hoard_viewer_role\) = 'dm'::text\) OR \(EXISTS \( SELECT 1\s+FROM page_true_values v\s+WHERE \(\(v\.page_id = asset_uses\.page_id\) AND \(v\.part = 'title'::text\)\)\)\)/,
      "and a true cover under the real name's, or for a DM with no preview",
    );
  });
});
