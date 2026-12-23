import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { SECRETS_PER_CAMPAIGN_MAX } from "#shared/editor/check.ts";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { HttpError } from "../auth/http.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import { runSchemaOn } from "../db.ts";
import { freshIp, insertAccount, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { holdSecretsCap, insertSecrets } from "../pages/secrets.ts";
import { LogCapture } from "../testing.ts";

/**
 * A campaign's secrets at their cap (docs/design/m4-audiences.md, section 7,
 * D-261223-22): 50,000, those of pages in the trash included, so a member's
 * leave rewrites at most that many reader lists. A save that adds one past
 * it, and **Duplicate** of a page that holds one, answer `409 secret_limit`
 * and store nothing, a deletion at the cap passes, another campaign's
 * secrets count apart, and two adds at once are held to the cap by the
 * trigger's lock. The route counts once a save's deletions are done, so a
 * swap at the cap passes, and the trigger holds 50,100 against any writer
 * (D-261223-43). A leave's removals pass the reader check without its
 * queries, which a session's own setting cannot turn into a way to add a
 * reader. Every request runs as the app's own role, and the campaign's
 * other rows are seeded as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
const log = new LogCapture();

type Who = { id: string; cookie: string; session: string };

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

async function member(): Promise<Who> {
  const id = await insertAccount(pool);
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  return { id, cookie: row.token, session: row.id };
}

/** A campaign with `dm` as its DM and `count` secrets on pages of its own, a hundred to a page, seeded as the owner in batches. */
async function campaignWith(dm: Who, count: number): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Full', $2)", [id, dm.id]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [id, dm.id]);
  const pages = Math.ceil(count / 100);
  await owner.query(
    `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes)
     select gen_random_uuid(), $1, 'person', 'Seeded', '{seeded}', 'dms', $2, '{"type":"doc","content":[{"type":"paragraph"}]}', 0
       from generate_series(1, $3)`,
    [id, dm.id, pages],
  );
  // The seed's batches stay at 10,000 rows, as every large seed does on the shared database.
  for (let start = 0; start < count; start += 10_000) {
    await owner.query(
      `insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place)
       select $1, p.id, gen_random_uuid(), 'dms', '{"type":"doc","content":[{"type":"paragraph"}]}', '\\x01', 0, n.place
         from (select id, row_number() over (order by id) - 1 as k from pages where campaign_id = $1) p
         cross join generate_series(0, 99) as n (place)
        where p.k * 100 + n.place >= $2 and p.k * 100 + n.place < $3`,
      [id, start, Math.min(start + 10_000, count)],
    );
  }
  assert.equal(await secretsIn(id), count);
  return id;
}

async function secretsIn(campaign: string): Promise<number> {
  return (await owner.query<{ n: number }>("select count(*)::int as n from page_secrets where campaign_id = $1", [campaign])).rows[0]!.n;
}

async function call(method: InjectOptions["method"], url: string, who: Who, body?: unknown): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session };
  return app.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

async function made(who: Who, campaign: string): Promise<Page> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages`, who, { type: "person", title: "Saltmere" });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page;
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const secret = (id: string, text: string) => ({ type: "secret", attrs: { id }, content: [paragraph(text)] });
const doc = (...blocks: unknown[]) => ({ type: "doc", content: blocks });

function save(who: Who, campaign: string, page: string, baseRev: number, body: unknown, deleted?: string[]): Promise<LightMyRequestResponse> {
  return call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, { baseRev, saveId: randomUUID(), doc: body, newLinks: {}, ...(deleted ? { deleted } : {}) });
}

async function bodyRevOf(page: string): Promise<number> {
  return (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [page])).rows[0]!.body_rev;
}

describe("a campaign's secrets at their cap", () => {
  test("the cap is the trigger's, and a save that adds the last one is stored while one past it answers 409 secret_limit with the cap and stores nothing", async () => {
    const dm = await member();
    const campaign = await campaignWith(dm, SECRETS_PER_CAMPAIGN_MAX - 1);
    // A Player who reads a hundred of them, so the count takes in the secrets with readers beside those without.
    const player = await member();
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, player.id]);
    await owner.query("update page_secrets set audience = 'chosen', readers = array[$2::uuid] where id in (select id from page_secrets where campaign_id = $1 limit 100)", [campaign, player.id]);
    const page = await made(dm, campaign);
    const [first, second] = [randomUUID(), randomUUID()];
    const one = await save(dm, campaign, page.id, page.bodyRev!, doc(paragraph("Docks."), secret(first, "The harbormaster is a spy.")));
    assert.equal(one.statusCode, 200, one.body);
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX);

    const rev = await bodyRevOf(page.id);
    const past = await save(dm, campaign, page.id, rev, doc(paragraph("Docks."), secret(first, "The harbormaster is a spy."), secret(second, "So is the cook.")));
    assert.equal(past.statusCode, 409, past.body);
    assert.deepEqual(past.json(), { error: "secret_limit", max: 50_000 });
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX, "nothing stored");
    assert.equal(await bodyRevOf(page.id), rev, "the save rolled back whole");

    const copy = await call("POST", `/api/campaigns/${campaign}/pages/${page.id}/duplicate`, dm, {});
    assert.equal(copy.statusCode, 409, copy.body);
    assert.deepEqual(copy.json(), { error: "secret_limit", max: 50_000 });
    assert.equal((await owner.query("select 1 from pages where campaign_id = $1 and title like '%(copy)%'", [campaign])).rowCount, 0, "no copy made");

    // A save that only deletes asks no count, and frees room for the next.
    const freed = await save(dm, campaign, page.id, rev, doc(paragraph("Docks.")), [first]);
    assert.equal(freed.statusCode, 200, freed.body);
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX - 1);
    const again = await save(dm, campaign, page.id, await bodyRevOf(page.id), doc(paragraph("Docks."), secret(second, "So is the cook.")));
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX);

    // Another campaign's secrets count apart.
    const other = await campaignWith(dm, 1);
    const elsewhere = await made(dm, other);
    const theirs = await save(dm, other, elsewhere.id, elsewhere.bodyRev!, doc(secret(randomUUID(), "Elsewhere.")));
    assert.equal(theirs.statusCode, 200, theirs.body);
    assert.equal(await secretsIn(other), 2);
  });

  test("two adds at once, one secret short of the cap: the second waits for the first's lock and is refused by the route's count once the first commits", async () => {
    const dm = await member();
    const campaign = await campaignWith(dm, SECRETS_PER_CAMPAIGN_MAX - 1);
    const [a, b] = [await made(dm, campaign), await made(dm, campaign)];
    const scope = { account: dm.id, campaign };
    // As a save adds one: the insert, whose trigger's bound is 50,100, and then the route's count under its lock.
    const add = async (tx: pg.PoolClient, page: string) => {
      const id = randomUUID();
      await insertSecrets(tx, campaign, page, [{ id, at: 0, place: 0, body: doc(paragraph("A secret.")) }], new Map([[id, new Uint8Array([1])]]));
      await holdSecretsCap(tx, 1, 0);
    };
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let added = () => {};
    const inserted = new Promise<void>((resolve) => (added = resolve));
    const first = withScope(pool, scope, async (tx) => {
      try {
        await add(tx, a.id);
      } finally {
        added();
      }
      await held;
    });
    // Each transaction ends whatever an assertion says, so a failure here leaves no lock for a later test to wait on.
    let second: Promise<unknown> = Promise.resolve();
    try {
      await inserted;
      second = withScope(pool, scope, (tx) => add(tx, b.id)).then(
        () => "stored",
        (err: unknown) => err,
      );
      // The second insert is in, its trigger waiting on the campaign's secrets lock the first holds.
      for (let waited = 0; ; waited += 50) {
        const { rowCount } = await owner.query("select 1 from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())");
        if (rowCount === 1) break;
        assert.ok(waited < 10_000, "the second add waits on the lock");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      release();
      await Promise.allSettled([first, second]);
    }
    await first;
    const refused = await second;
    assert.ok(refused instanceof HttpError && refused.status === 409 && refused.code === "secret_limit" && refused.extra?.max === 50_000, String(refused));
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX);
  });

  test("at the cap a save that swaps secrets or deletes more than it adds passes, even in a campaign already past the cap, and one that grows the campaign is refused and stores nothing", async () => {
    const dm = await member();
    const campaign = await campaignWith(dm, SECRETS_PER_CAMPAIGN_MAX - 2);
    const page = await made(dm, campaign);
    const [s1, s2, s3, s4, s5, s6] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const body = (...ids: string[]) => doc(paragraph("Docks."), ...ids.map((id) => secret(id, `Secret ${id}.`)));
    const stored = async () => (await owner.query<{ id: string }>("select id from page_secrets where page_id = $1 order by id", [page.id])).rows.map((r) => r.id);
    const two = await save(dm, campaign, page.id, page.bodyRev!, body(s1, s2));
    assert.equal(two.statusCode, 200, two.body);
    // One more, as a database from before the cap may hold, which the trigger's bound of 50,100 lets the owner add.
    await owner.query(
      `insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place)
       select $1, id, gen_random_uuid(), 'dms', '{"type":"doc","content":[{"type":"paragraph"}]}', '\\x01', 0, 100 from pages where campaign_id = $1 and title = 'Seeded' limit 1`,
      [campaign],
    );
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX + 1);

    const swap = await save(dm, campaign, page.id, await bodyRevOf(page.id), body(s2, s3), [s1]);
    assert.equal(swap.statusCode, 200, `one for one leaves the campaign no larger: ${swap.body}`);
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX + 1);
    const shrink = await save(dm, campaign, page.id, await bodyRevOf(page.id), body(s4), [s2, s3]);
    assert.equal(shrink.statusCode, 200, `two deleted for one added: ${shrink.body}`);
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX);

    const rev = await bodyRevOf(page.id);
    const grow = await save(dm, campaign, page.id, rev, body(s5, s6), [s4]);
    assert.equal(grow.statusCode, 409, grow.body);
    assert.deepEqual(grow.json(), { error: "secret_limit", max: 50_000 });
    assert.equal(await bodyRevOf(page.id), rev, "the save rolled back whole");
    assert.deepEqual(await stored(), [s4], "its deletion with it");
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX);

    // The trigger's bound, which holds against a write that never asks the route's count: one page's 100 secrets past
    // the cap pass it, and the 101st is refused.
    const scope = { account: dm.id, campaign };
    const some = (n: number) => {
      const rows = Array.from({ length: n }, (_, place) => ({ id: randomUUID(), at: 0, place, body: doc(paragraph("A secret.")) }));
      return { rows, anchors: new Map(rows.map((r) => [r.id, new Uint8Array([1])])) };
    };
    const undone = new Error("rolled back");
    const past = await withScope(pool, scope, async (tx) => {
      const { rows, anchors } = some(100);
      await insertSecrets(tx, campaign, page.id, rows, anchors);
      const within = (await tx.query<{ within: boolean }>("select hoard_secrets_within_cap() as within")).rows[0]!.within;
      throw Object.assign(undone, { within });
    }).catch((err: unknown) => err);
    assert.equal(past, undone);
    assert.equal((past as { within?: boolean }).within, false, "the route's count refuses 50,100");
    const over = await withScope(pool, scope, (tx) => {
      const { rows, anchors } = some(101);
      return insertSecrets(tx, campaign, page.id, rows, anchors);
    }).catch((err: unknown) => err);
    assert.ok(over instanceof HttpError && over.status === 409 && over.code === "secret_limit", String(over));
    assert.equal(await secretsIn(campaign), SECRETS_PER_CAMPAIGN_MAX);

    // The count answers yes at the cap for the scope's campaign, and no with no campaign in scope.
    const ask = (scope: { account: string; campaign?: string }) => withScope(pool, scope, async (tx) => (await tx.query<{ within: boolean }>("select hoard_secrets_within_cap() as within")).rows[0]!.within);
    assert.equal(await ask(scope), true);
    assert.equal(await ask({ account: dm.id }), false);
  });

  test("three savers and a duplicator at once, ten secrets short of the cap, adding and deleting: the campaign ends within the cap, and each refused save stored nothing", async () => {
    const dm = await member();
    const campaign = await campaignWith(dm, SECRETS_PER_CAMPAIGN_MAX - 14);
    const source = await made(dm, campaign);
    const four = await save(dm, campaign, source.id, source.bodyRev!, doc(...Array.from({ length: 4 }, (_, i) => secret(randomUUID(), `Copied ${i}.`))));
    assert.equal(four.statusCode, 200, four.body);
    const pages = [await made(dm, campaign), await made(dm, campaign), await made(dm, campaign)];
    const answers: string[] = [];
    // Each saver adds three and deletes one, then adds one and deletes two, six times, so each save grows or shrinks.
    const saver = async (page: Page): Promise<string[]> => {
      let rev = page.bodyRev!;
      let held: string[] = [];
      for (let round = 0; round < 6; round++) {
        const deleting = held.slice(0, round % 2 === 0 ? 1 : 2);
        const next = [...held.filter((id) => !deleting.includes(id)), ...Array.from({ length: round % 2 === 0 ? 3 : 1 }, () => randomUUID())];
        const res = await save(dm, campaign, page.id, rev, doc(paragraph("Race."), ...next.map((id) => secret(id, "A secret."))), deleting);
        answers.push(res.statusCode === 200 ? "stored" : `${res.statusCode} ${res.json<{ error: string }>().error}`);
        if (res.statusCode === 200) {
          held = next;
          rev = res.json<{ bodyRev: number }>().bodyRev;
        }
      }
      return held;
    };
    const duplicator = async () => {
      for (let round = 0; round < 4; round++) {
        const res = await call("POST", `/api/campaigns/${campaign}/pages/${source.id}/duplicate`, dm, {});
        answers.push(res.statusCode === 201 ? "stored" : `${res.statusCode} ${res.json<{ error: string }>().error}`);
      }
    };
    const [held] = await Promise.all([Promise.all(pages.map(saver)), duplicator()]);
    assert.ok(await secretsIn(campaign) <= SECRETS_PER_CAMPAIGN_MAX, `${await secretsIn(campaign)} secrets`);
    assert.deepEqual([...new Set(answers)].sort(), ["409 secret_limit", "stored"], answers.join(", "));
    for (const [i, page] of pages.entries()) {
      const stored = (await owner.query<{ id: string }>("select id from page_secrets where page_id = $1", [page.id])).rows.map((r) => r.id);
      assert.deepEqual(stored.sort(), [...held[i]!].sort(), `saver ${i} holds what its last stored save left`);
    }
  });

  test("the app's role cannot attach hoard_secrets_capped() to a table of its own, and attached to another table by the owner it refuses before it counts anything", async () => {
    const own = await pool.connect();
    try {
      await own.query("create temporary table spoof (campaign_id uuid)");
      await assert.rejects(
        own.query("create trigger spoof_capped after insert on spoof referencing new table as added for each statement execute function public.hoard_secrets_capped()"),
        (err: { code?: string }) => err.code === "42501",
      );
    } finally {
      own.release(true);
    }
    const client = await owner.connect();
    try {
      await client.query("begin");
      await client.query("create table spoof (campaign_id uuid)");
      await client.query("create trigger spoof_capped after insert on spoof referencing new table as added for each statement execute function hoard_secrets_capped()");
      await assert.rejects(client.query("insert into spoof values (gen_random_uuid())"), (err: { code?: string; message?: string }) => err.code === "42501" && /runs only as the trigger on page_secrets/.test(err.message ?? ""));
    } finally {
      await client.query("rollback");
      client.release();
    }
  });
});

describe("a leave's removals and the reader check", () => {
  /** A campaign with `dm`, two Players and a secret that names both, as the owner seeds it, the check off for `readers` when given. */
  async function shared(dm: Who, readers?: (p1: string, p2: string) => string[]): Promise<{ campaign: string; p1: Who; p2: Who; secret: string }> {
    const campaign = await campaignWith(dm, 1);
    const [p1, p2] = [await member(), await member()];
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player'), ($1, $3, 'player')", [campaign, p1.id, p2.id]);
    const { id: secret } = (await owner.query<{ id: string }>("select id from page_secrets where campaign_id = $1", [campaign])).rows[0]!;
    const client = await owner.connect();
    try {
      await client.query("begin");
      if (readers) await client.query("alter table page_secrets disable trigger page_secrets_readers_players");
      await client.query("update page_secrets set audience = 'chosen', readers = $2 where id = $1", [secret, readers ? readers(p1.id, p2.id) : [p1.id, p2.id]]);
      if (readers) await client.query("alter table page_secrets enable trigger page_secrets_readers_players");
      await client.query("commit");
    } finally {
      client.release();
    }
    return { campaign, p1, p2, secret };
  }

  async function readersOf(secret: string): Promise<string[]> {
    return (await owner.query<{ readers: string[] }>("select readers from page_secrets where id = $1", [secret])).rows[0]!.readers;
  }

  test("a session that names an ID in hoard.forgetting may take only that ID out with no query, and any other list, an addition or a second copy among them, takes the full check, as does a setting that is no ID", async () => {
    const dm = await member();
    const { campaign, p1, p2, secret } = await shared(dm);
    const stranger = await insertAccount(pool);
    const write = (forgetting: string, readers: string[]) =>
      withScope(pool, { account: dm.id, campaign }, async (tx) => {
        await tx.query("select set_config('hoard.forgetting', $1, true)", [forgetting]);
        const { rowCount } = await tx.query("update page_secrets set readers = $2 where id = $1", [secret, readers]);
        assert.equal(rowCount, 1);
      }).then(
        () => "stored",
        (err: { constraint?: string; code?: string }) => err.constraint ?? err.code,
      );
    assert.equal(await write(p1.id, [p2.id, stranger]), "page_secrets_readers_players", "an addition beside the named removal");
    assert.equal(await write(p1.id, [p2.id, p2.id]), "page_secrets_readers_players", "a second copy in the removed ID's place");
    assert.equal(await write("not an ID", [p1.id, stranger]), "page_secrets_readers_players", "a setting that is no ID, with an addition");
    assert.equal(await write("not an ID", [p2.id]), "stored", "a setting that is no ID, with a removal the full check passes");
    assert.deepEqual(await readersOf(secret), [p2.id]);
    assert.equal(await write(p2.id, [p2.id, stranger]), "page_secrets_readers_players", "an addition while the setting names an ID the list holds");
  });

  test("a leave takes the member out of a list the full check would refuse, since it passes each removal without it, so nothing in a list can keep them in", async () => {
    const dm = await member();
    // A second copy of a reader, which no write through the check can store.
    const { campaign, p1, p2, secret } = await shared(dm, (one, two) => [one, two, two]);
    const left = await call("POST", `/api/campaigns/${campaign}/leave`, p1, {});
    assert.equal(left.statusCode, 204, left.body);
    assert.deepEqual(await readersOf(secret), [p2.id, p2.id]);
    assert.equal((await owner.query("select 1 from campaign_members where campaign_id = $1 and account_id = $2", [campaign, p1.id])).rowCount, 0);
  });
});

describe("a secret's row, which a leave writes again", () => {
  test("moves a long body out of the row rather than compressing it in, keeps its reader list and anchor in the row, and the schema sets both again on a table that lost them", async () => {
    const storage = async () => ({
      options: (await owner.query<{ options: string[] | null }>("select reloptions as options from pg_class where oid = 'page_secrets'::regclass")).rows[0]!.options,
      columns: (
        await owner.query<{ name: string; storage: string }>(
          "select attname as name, attstorage::text as storage from pg_attribute where attrelid = 'page_secrets'::regclass and attname in ('body', 'readers', 'anchor') order by 1",
        )
      ).rows,
    });
    const expected = {
      options: ["toast_tuple_target=512"],
      columns: [
        { name: "anchor", storage: "m" },
        { name: "body", storage: "x" },
        { name: "readers", storage: "m" },
      ],
    };
    assert.deepEqual(await storage(), expected);
    // A body near 2 KB takes its row past Postgres's 2 KB, where by default Postgres compresses the body until the row
    // fits and keeps it in the row. Here it goes out of the row.
    const dm = await member();
    const campaign = await campaignWith(dm, 1);
    const words = Array.from({ length: 240 }, (_, i) => `word${(i * 7919) % 1000}`).join(" ");
    await owner.query("update page_secrets set body = $2 where campaign_id = $1", [campaign, doc(paragraph(words))]);
    const { rows } = await owner.query<{ apart: boolean; bytes: number }>(
      "select pg_column_toast_chunk_id(body) is not null as apart, pg_column_size(body)::int as bytes from page_secrets where campaign_id = $1",
      [campaign],
    );
    assert.ok(words.length > 1_800 && words.length < 2_000, `${words.length} characters`);
    assert.deepEqual(rows.map((r) => r.apart), [true], `a body of ${rows[0]?.bytes} bytes as stored is out of the row`);

    // A restore's dump may carry neither, so the next start sets them again.
    await owner.query("alter table page_secrets reset (toast_tuple_target), alter column readers set storage extended, alter column anchor set storage extended");
    await runSchemaOn(owner, TEST_APP_ROLE);
    assert.deepEqual(await storage(), expected);
  });
});
