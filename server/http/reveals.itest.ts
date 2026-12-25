import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { checkDocument } from "#shared/editor/check.ts";
import { bodyHandles } from "#shared/editor/handles.ts";
import type { SaveBodyAnswer } from "#shared/editor/save.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import { alongInput, FIELDS_MAX, PAGE_SESSION_HEADER, READERS_MAX, SENTENCE_MAX_BYTES, type HistoryAnswer, type HistoryChange, type Page, type PageAudience, type PageListRow } from "#shared/pages.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import type { DiskStats } from "../disk.ts";
import { asShown, sawOn } from "../fixtures/asShown.ts";
import { behindPage, contentTimesPast, freshIp, insertAccount, insertPage, insertSecret, insertTrueValue, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Reveals of a secret, a real name and a field's value, and hiding each
 * again, through the audience route (docs/design/m4-audiences.md, sections
 * 5.3, 5.10 and 5.12, section 12's Reveals row, with Every route every role,
 * Logs and CSRF for the route's `item`): each item's history row and key,
 * the `from` check of a stale screen, a reveal to a Player who cannot yet
 * read the page, the alias's steps in history, the stamps of a deleted
 * secret's readers (M4C2-SEC-05), and a save's answer naming the secrets
 * it kept (M4C2-SEC-06). Every request runs as the app's own role, and
 * every campaign, page, secret and value a test starts from is made as
 * the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** A disk with 1 GiB free, under the 2 GiB floor. */
let lowDisk: FastifyInstance;
/** The DMs' budget at its least, 1 MiB, which a test fills with a page of that many counted bytes. */
let tight: FastifyInstance;
const TIGHT_DMS = 1_048_576;
const log = new LogCapture();
/** Display names, titles, real names, values and secrets' words, none of which may reach the log. */
const canaries: string[] = [];

function config() {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 12 });
  owner = ownerPool(db.url);
  app = await buildApp({ config: config(), pool, log, dist: null });
  const short: DiskStats = { bavail: 1_048_576, bsize: 1_024 };
  lowDisk = await buildApp({ config: config(), pool, log, dist: null, measureDisk: async () => short });
  tight = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, PAGE_BYTES_DMS: String(TIGHT_DMS) }), pool, log, dist: null });
});

after(async () => {
  await app?.close();
  await lowDisk?.close();
  await tight?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string; name: string };

/** An account with a canary name, and a signed-in device of it. */
async function member(name: string): Promise<Who> {
  const id = await insertAccount(pool, { email: `canary-${randomUUID().slice(0, 8)}@example.com`, displayName: name });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(row.token);
  return { id, cookie: row.token, session: row.id, name };
}

/** A canary word, unique to the test, which no log line may hold. */
function canary(what: string): string {
  const word = `${what} ${randomUUID().slice(0, 8)}`;
  canaries.push(word);
  return word;
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

/**
 * A campaign with two DMs, two Players, a Viewer and a Player of another
 * campaign, and a party page with a secret only the DMs read, a real name
 * only the DMs read behind its alias, and a Status only the DMs read
 * beside the page-wide one.
 */
async function table(opts: { audience?: "dms" | "party" | "chosen"; readers?: (w: { bree: Who; corin: Who }) => string[] } = {}) {
  const [dm, dm2, bree, corin, viewer, stranger] = [await member("Ash"), await member("Wren"), await member("Bree"), await member("Corin"), await member("Vale"), await member("Sol")];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Canary campaign', $2)", [campaign, dm.id]);
  for (const [who, role] of [
    [dm, "dm"],
    [dm2, "dm"],
    [bree, "player"],
    [corin, "player"],
    [viewer, "viewer"],
  ] as const) {
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [campaign, who.id, role]);
  }
  const other = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Other campaign', $2)", [other, stranger.id]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [other, stranger.id]);
  const alias = canary("Harbormaster");
  const realName = canary("Mira Vell");
  const words = canary("The ledger is forged");
  const status = "dead";
  const page = await insertPage(owner, {
    campaign,
    title: alias,
    type: "person",
    createdBy: dm.id,
    audience: opts.audience ?? "party",
    ...(opts.readers ? { readers: opts.readers({ bree, corin }) } : {}),
    body: { type: "doc", content: [paragraph("Open text.")] },
  });
  await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"alive\"')", [campaign, page]);
  await insertTrueValue(owner, { campaign, page, part: "title", value: realName });
  await insertTrueValue(owner, { campaign, page, part: "status", value: status });
  const secret = await insertSecret(owner, { campaign, page, at: 1, body: { type: "doc", content: [paragraph(words)] } });
  // Counted as the routes count it, so a change that ends with `storeBytes()` stores what it found.
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
  await owner.query("update pages set updated_at = '2025-01-01', created_at = '2025-01-01' where id = $1", [page]);
  await owner.query("update page_secrets set updated_at = '2025-01-01' where page_id = $1", [page]);
  await owner.query("update page_true_values set updated_at = '2025-01-01' where page_id = $1", [page]);
  return { dm, dm2, bree, corin, viewer, stranger, campaign, other, page, secret, alias, realName, words };
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  const all = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}), ...headers };
  return on.inject({ method, url, remoteAddress: freshIp(), headers: all, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

const reveal = (who: Who | null, campaign: string, page: string, body: unknown, on: FastifyInstance = app, headers: Record<string, string> = {}) => call("POST", `/api/campaigns/${campaign}/pages/${page}/audience`, who, body, on, headers);
const read = (who: Who, campaign: string, page: string) => call("GET", `/api/campaigns/${campaign}/pages/${page}`, who);

async function page(who: Who, campaign: string, id: string): Promise<Page> {
  const res = await read(who, campaign, id);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ page: Page }>().page;
}

async function revealed(who: Who, campaign: string, id: string, body: object, on: FastifyInstance = app): Promise<PageAudience> {
  const res = await reveal(who, campaign, id, asShown(await page(who, campaign, id), body), on);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ audience: PageAudience }>().audience;
}

async function changes(who: Who, campaign: string, id: string): Promise<HistoryChange[]> {
  const res = await call("GET", `/api/campaigns/${campaign}/pages/${id}/history`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ changes: HistoryChange[] }>().changes;
}

/** The page's own row, its items' audiences and times, and its history, read as the owner past the policies. */
async function stored(id: string): Promise<unknown> {
  const row = (await owner.query("select audience, readers, title, body, body_rev, updated_at, text_bytes from pages where id = $1", [id])).rows[0];
  const secrets = (await owner.query("select id, audience, readers, body, updated_at from page_secrets where page_id = $1 order by id", [id])).rows;
  const values = (await owner.query("select part, value, audience, readers, updated_at from page_true_values where page_id = $1 order by part", [id])).rows;
  const reveals = (await owner.query("select item, secret_id, field_key, from_audience, from_readers, to_audience, to_readers, seq from reveals where page_id = $1 order by seq", [id])).rows;
  return { row, secrets, values, reveals };
}

function linesSince(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const party = (item: unknown, from?: unknown) => ({ audience: "party", item, ...(from === undefined ? {} : { from }) });
const only = (item: unknown, from?: unknown) => ({ audience: "dms", item, ...(from === undefined ? {} : { from }) });
const chosen = (item: unknown, ...who: Who[]) => ({ audience: "chosen", readers: who.map((w) => w.id), item });
const dmsAlone = { kind: "dms", readers: [] };

describe("revealing an item", () => {
  test("a secret, the real name and a field's value each reveal to chosen Players and the party and hide again, each answered in the DM's shape and recorded with its item and key", async () => {
    const t = await table();
    const items = [{ kind: "secret", id: t.secret }, { kind: "title" }, { kind: "field", key: "status" }] as const;
    const from = log.lines.length;
    for (const item of items) {
      assert.deepEqual(await revealed(t.dm, t.campaign, t.page, chosen(item, t.bree)), { kind: "chosen", readers: [{ id: t.bree.id, displayName: "Bree" }] });
      assert.deepEqual(await revealed(t.dm2, t.campaign, t.page, party(item)), { kind: "party", readers: [] });
      assert.deepEqual(await revealed(t.dm, t.campaign, t.page, only(item)), { kind: "dms", readers: [] });
    }
    const list = await changes(t.dm, t.campaign, t.page);
    assert.deepEqual(
      list.map((c) => [c.item, c.secretId ?? null, c.key ?? null, c.by, c.from.kind, c.to.kind, c.to.readers.map((r) => r.displayName)]),
      [
        ["field", null, "status", "Ash", "party", "dms", []],
        ["field", null, "status", "Wren", "chosen", "party", []],
        ["field", null, "status", "Ash", "dms", "chosen", ["Bree"]],
        ["title", null, null, "Ash", "party", "dms", []],
        ["title", null, null, "Wren", "chosen", "party", []],
        ["title", null, null, "Ash", "dms", "chosen", ["Bree"]],
        ["secret", t.secret, null, "Ash", "party", "dms", []],
        ["secret", t.secret, null, "Wren", "chosen", "party", []],
        ["secret", t.secret, null, "Ash", "dms", "chosen", ["Bree"]],
      ],
    );
    const lines = linesSince(from).filter((l) => l.msg === "audience changed");
    assert.deepEqual(
      lines.map(({ item, secretId, key, from: was, to, readers, pageId }) => ({ item, secretId, key, from: was, to, readers, pageId })),
      items.flatMap((item) =>
        (
          [
            ["dms", "chosen", 1],
            ["chosen", "party", 0],
            ["party", "dms", 0],
          ] as const
        ).map(([was, to, readers]) => ({ item: item.kind, secretId: item.kind === "secret" ? t.secret : undefined, key: item.kind === "field" ? "status" : undefined, from: was, to, readers, pageId: t.page })),
      ),
    );
    const text = log.lines.join("");
    for (const word of canaries) assert.ok(!text.includes(word), "no title, real name, value, secret's words, name or token in the log");
  });

  test("each Player reads an item exactly while both it and the page reach them, as text with no frame for the party and Shared with you by name", async () => {
    const t = await table();
    const before = await page(t.bree, t.campaign, t.page);
    assert.equal(before.title, t.alias);
    assert.deepEqual(before.secrets, []);
    assert.equal(before.fields.status, "alive");
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "title" }, t.bree));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.bree));
    const bree = await page(t.bree, t.campaign, t.page);
    assert.equal(bree.title, t.realName);
    assert.equal(bree.fields.status, "dead");
    assert.deepEqual(
      bree.secrets.map((s) => ({ id: s.id, you: s.you, audience: s.audience })),
      [{ id: t.secret, you: true, audience: undefined }],
    );
    const corin = await page(t.corin, t.campaign, t.page);
    assert.equal(corin.title, t.alias);
    assert.equal(corin.fields.status, "alive");
    assert.deepEqual(corin.secrets, []);
    // A Player's own answer neither names the other readers nor the alias, and a preview as Bree reads what Bree reads.
    assert.equal(bree.values, undefined);
    const previewed = await call("GET", `/api/campaigns/${t.campaign}/pages/${t.page}`, t.dm, undefined, app, { [PREVIEW_HEADER]: t.bree.id });
    assert.equal(previewed.statusCode, 200, previewed.body);
    assert.deepEqual(
      (({ title, fields, secrets }) => ({ title, fields, secrets }))(previewed.json<{ page: Page }>().page),
      (({ title, fields, secrets }) => ({ title, fields, secrets }))(bree),
    );
    await revealed(t.dm, t.campaign, t.page, party({ kind: "secret", id: t.secret }));
    for (const who of [t.bree, t.corin, t.viewer]) {
      const read = await page(who, t.campaign, t.page);
      assert.deepEqual(
        read.secrets.map((s) => Object.keys(s).sort()),
        [["at", "body", "id", "updatedAt"]],
        "the party reads a revealed secret as ordinary text, with no audience or mark",
      );
    }
    // Hidden again, the items leave every Player's answer at their next read, and the page-wide values stand.
    for (const item of [{ kind: "secret", id: t.secret }, { kind: "title" }, { kind: "field", key: "status" }]) await revealed(t.dm, t.campaign, t.page, only(item));
    const again = await page(t.bree, t.campaign, t.page);
    assert.deepEqual([again.title, again.fields.status, again.secrets], [t.alias, "alive", []]);
  });

  test("an item's change moves no reader's page time, nor any content time, and a stale screen's from answers 409 audience_changed", async () => {
    const t = await table();
    const before = await stored(t.page);
    const corinBefore = (await page(t.corin, t.campaign, t.page)).updatedAt;
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    await revealed(t.dm, t.campaign, t.page, party({ kind: "title" }));
    const after = (await stored(t.page)) as { row: unknown; secrets: Array<{ updated_at: Date }>; values: Array<{ updated_at: Date }> };
    assert.deepEqual(after.row, (before as { row: unknown }).row, "the page row is as it was");
    assert.deepEqual(
      after.secrets.map((s) => s.updated_at),
      (before as { secrets: Array<{ updated_at: Date }> }).secrets.map((s) => s.updated_at),
    );
    assert.deepEqual(
      after.values.map((v) => v.updated_at),
      (before as { values: Array<{ updated_at: Date }> }).values.map((v) => v.updated_at),
    );
    assert.equal((await page(t.corin, t.campaign, t.page)).updatedAt, corinBefore, "Corin's time stays");
    // A screen that read the secret as only you, before another DM shared it with Bree, is refused, and so is one for
    // an item gone since. A from that is right goes through.
    const stale = await reveal(t.dm2, t.campaign, t.page, party({ kind: "secret", id: t.secret }, dmsAlone));
    assert.equal(stale.statusCode, 409, stale.body);
    assert.deepEqual(stale.json(), { error: "audience_changed" });
    const same = await reveal(t.dm2, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    assert.equal(same.statusCode, 200);
    const sameStale = await reveal(t.dm2, t.campaign, t.page, { ...party({ kind: "title" }), from: { kind: "dms", readers: [] } });
    assert.equal(sameStale.statusCode, 409, "even the audience already asked for answers 409 when from is stale");
    const right = await reveal(t.dm2, t.campaign, t.page, { ...only({ kind: "title" }), from: { kind: "party", readers: [] } });
    assert.equal(right.statusCode, 200, right.body);
    const gone = randomUUID();
    const missingWithFrom = await reveal(t.dm, t.campaign, t.page, party({ kind: "secret", id: gone }, dmsAlone));
    assert.deepEqual([missingWithFrom.statusCode, missingWithFrom.json()], [409, { error: "audience_changed" }]);
    const missing = await reveal(t.dm, t.campaign, t.page, party({ kind: "field", key: "location" }));
    assert.equal(missing.statusCode, 404, missing.body);
  });

  test("a page is shown to more people only while no more goes out with it than its screen showed: whom each item is set for and which value it has, but never the time of its text (D-261225-17)", async () => {
    const t = await table({ audience: "dms" });
    const share = (body: object) => reveal(t.dm, t.campaign, t.page, body);
    const refused = async (body: object, why: string) => {
      const res = await share(body);
      assert.deepEqual([res.statusCode, res.json()], [409, { error: "audience_changed" }], why);
    };
    const shown = () => page(t.dm, t.campaign, t.page);
    const hide = async () => assert.equal((await share({ audience: "dms" })).statusCode, 200, "hiding never has to say it");
    // Every item is only the DMs', so there is nothing to say.
    assert.equal((await share({ audience: "party" })).statusCode, 200);
    await hide();
    const status = { kind: "field", key: "status" };
    const secret = { kind: "secret", id: t.secret };

    // Another DM sets an item for a player after the screen read the page.
    for (const item of [secret, status, { kind: "title" }]) {
      const before = await shown();
      await revealed(t.dm2, t.campaign, t.page, chosen(item, t.bree));
      await refused(asShown(before, { audience: "party" }), `${item.kind} was only the DMs'`);
      await refused({ audience: "party" }, "nothing said counts as nothing going along");
      const bree = await shown();
      await revealed(t.dm2, t.campaign, t.page, chosen(item, t.bree, t.corin));
      await refused(asShown(bree, { audience: "chosen", readers: [t.corin.id] }), `${item.kind} was Bree's alone`);
      // Set for fewer, or for nobody, less goes out than the screen showed.
      const both = await shown();
      await revealed(t.dm2, t.campaign, t.page, chosen(item, t.bree));
      assert.equal((await share(asShown(both, { audience: "chosen", readers: [t.corin.id] }))).statusCode, 200);
      await hide();
      await revealed(t.dm2, t.campaign, t.page, only(item));
      assert.equal((await share(asShown(both, { audience: "party" }))).statusCode, 200);
      await hide();
    }

    // Another DM writes the value anew.
    await revealed(t.dm, t.campaign, t.page, party(status));
    const read = await shown();
    const write = async (body: unknown) => {
      const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm2, body);
      assert.equal(res.statusCode, 200, res.body);
    };
    await write({ trueValues: { status: "missing" }, saw: sawOn(read) });
    await refused(asShown(read, { audience: "party" }), "the value is another");
    // The secret's text and the page's change as it is shared, and the party reads them as they are then.
    await revealed(t.dm, t.campaign, t.page, party(secret));
    const typed = await shown();
    await owner.query("update page_secrets set updated_at = now() where id = $1", [t.secret]);
    await owner.query("update pages set body_rev = body_rev + 1, updated_at = now() where id = $1", [t.page]);
    assert.equal((await share(asShown(typed, { audience: "party" }))).statusCode, 200);
    // To the same people and to fewer it says nothing.
    assert.equal((await share({ audience: "chosen", readers: [t.bree.id] })).statusCode, 200);
    await refused({ audience: "chosen", readers: [t.bree.id, t.corin.id] }, "one more player reads it");
    await hide();

    // Without its alias the page's own title is the real name, which no item of the page tells any more.
    const aliased = await shown();
    await write(asShown(aliased, { alias: null }));
    await refused(asShown(aliased, { audience: "party" }), "the alias is gone");
    assert.equal((await share(asShown(await shown(), { audience: "party" }))).statusCode, 200);
    assert.deepEqual((await page(t.bree, t.campaign, t.page)).title, t.realName);
  });

  test("what goes along goes with a page's own change alone, each item once named as an item is", async () => {
    const t = await table({ audience: "dms" });
    for (const body of [
      { ...party({ kind: "secret", id: t.secret }), along: { players: [], items: [] } },
      { audience: "party", along: { players: [], items: [{ item: { kind: "page" }, from: dmsAlone }] } },
      { audience: "party", along: { players: [], items: [{ item: { kind: "secret", id: t.secret } }] } },
      { audience: "party", along: { players: [t.bree.id], items: [{ item: { kind: "secret", id: t.secret }, from: { kind: "chosen", readers: [1] } }] } },
      { audience: "party", along: { players: [], items: Array.from({ length: 122 }, () => ({ item: { kind: "secret", id: t.secret }, from: dmsAlone })) } },
    ]) {
      const res = await reveal(t.dm, t.campaign, t.page, body);
      assert.equal(res.statusCode, 400, res.body);
    }
    // A page at every cap: 100 secrets, a real name and 20 values, each set by name for every Player of the largest campaign.
    const from = { kind: "chosen" as const, readers: Array.from({ length: READERS_MAX }, () => randomUUID()) };
    const valueAt = "1766600000.000000";
    const along = alongInput([
      ...Array.from({ length: 100 }, () => ({ item: { kind: "secret" as const, id: randomUUID() }, from })),
      { item: { kind: "title" }, from, valueAt },
      ...Array.from({ length: FIELDS_MAX }, (_, i) => ({ item: { kind: "field" as const, key: `${"k".repeat(31)}${"abcdefghijklmnopqrst"[i]}` }, from, valueAt })),
    ]);
    const res = await reveal(t.dm, t.campaign, t.page, { audience: "party", along });
    assert.equal(res.statusCode, 200, res.body);
  });

  test("a real name or a value is shown to more people only while the one the asker's screen showed is stored, which each write of it changes and no change of its audience does, and hiding it always works (MEMBERS-FIRST-OPUS-9)", async () => {
    const t = await table();
    const write = async (body: unknown) => {
      const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm2, body);
      assert.equal(res.statusCode, 200, res.body);
    };
    const valueAt = async (part: string) => (await page(t.dm, t.campaign, t.page)).values?.parts.find((p) => p.part === part)?.valueAt;
    for (const { item, part, values } of [
      { item: { kind: "field", key: "status" }, part: "status", values: [{ trueValues: { status: "missing" } }, { trueValues: { status: "dead" } }] },
      { item: { kind: "title" }, part: "title", values: [{ title: canary("Vessa"), sawAlias: true }, { title: t.realName, sawAlias: true }] },
    ]) {
      const first = await valueAt(part);
      assert.match(first ?? "", /^\d+\.\d{6}$/);
      await revealed(t.dm, t.campaign, t.page, { ...chosen(item, t.bree), valueAt: first });
      await revealed(t.dm, t.campaign, t.page, { ...only(item), valueAt: first });
      assert.equal(await valueAt(part), first, "an audience's change leaves it, so an honest Undo still goes out");
      const before = await stored(t.page);
      await write(values[0]);
      const second = await valueAt(part);
      assert.notEqual(second, first);
      // Another one than the screen showed, and one that leaves out the value, the audience or both.
      for (const says of [{ from: dmsAlone, valueAt: first }, { from: dmsAlone }, { valueAt: second }, {}]) {
        for (const to of [chosen(item, t.bree), party(item)]) {
          const refused = await reveal(t.dm, t.campaign, t.page, { ...to, ...says });
          assert.deepEqual([refused.statusCode, refused.json()], [409, { error: "audience_changed" }], JSON.stringify(says));
        }
      }
      assert.deepEqual((await changes(t.dm, t.campaign, t.page)).length, ((before as { reveals: unknown[] }).reveals).length, "nothing was recorded");
      // The same words again are another writing of them, which that screen did not see either.
      await write(values[1]);
      assert.equal((await reveal(t.dm, t.campaign, t.page, { ...party(item), from: dmsAlone, valueAt: first })).statusCode, 409);
      await revealed(t.dm, t.campaign, t.page, { ...chosen(item, t.bree, t.corin), valueAt: await valueAt(part) });
      // Hidden from one, from everybody, and the audience it has already: none shows it to anybody more, so none has to say
      // what its screen showed.
      for (const says of [{ valueAt: first }, {}]) {
        for (const to of [chosen(item, t.corin), chosen(item, t.corin), only(item)]) {
          const hid = await reveal(t.dm, t.campaign, t.page, { ...to, ...says });
          assert.equal(hid.statusCode, 200, hid.body);
        }
        await revealed(t.dm, t.campaign, t.page, chosen(item, t.bree, t.corin));
      }
      // From Corin to Bree hides it from one and shows it to another, so it is held to the value too.
      await revealed(t.dm, t.campaign, t.page, chosen(item, t.corin));
      const corins = { from: { kind: "chosen", readers: [t.corin.id] } };
      assert.equal((await reveal(t.dm, t.campaign, t.page, { ...chosen(item, t.bree), ...corins, valueAt: first })).statusCode, 409);
      await revealed(t.dm, t.campaign, t.page, only(item));
    }
    // Removed and written anew, it is another one.
    const removed = await valueAt("status");
    await write({ trueValues: { status: null } });
    assert.equal((await reveal(t.dm, t.campaign, t.page, { ...party({ kind: "field", key: "status" }), from: dmsAlone, valueAt: removed })).statusCode, 409);
    await write({ trueValues: { status: "dead" } });
    assert.equal((await reveal(t.dm, t.campaign, t.page, { ...party({ kind: "field", key: "status" }), from: dmsAlone, valueAt: removed })).statusCode, 409);
    // It goes with a real name or a value alone, in the form the page's answer has it.
    for (const body of [{ audience: "party", valueAt: "1.000000" }, { ...party({ kind: "secret", id: t.secret }), valueAt: "1.000000" }, { ...party({ kind: "title" }), valueAt: "yesterday" }]) {
      assert.equal((await reveal(t.dm, t.campaign, t.page, body)).statusCode, 400);
    }
    // Who else reads the page learns nothing of it.
    assert.equal((await page(t.bree, t.campaign, t.page)).values, undefined);
  });

  test("the same audience twice records one change, a reader list naming anyone but a current Player answers readers_changed, and the database's own check is named for each table", async () => {
    const t = await table();
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.bree, t.corin));
    const once = await stored(t.page);
    await revealed(t.dm, t.campaign, t.page, { audience: "chosen", readers: [t.corin.id.toUpperCase(), t.bree.id], item: { kind: "field", key: "status" } });
    assert.deepEqual(await stored(t.page), once, "nothing written");
    for (const item of [{ kind: "secret", id: t.secret }, { kind: "title" }, { kind: "field", key: "status" }]) {
      for (const who of [t.viewer, t.dm2, t.stranger]) {
        const res = await reveal(t.dm, t.campaign, t.page, asShown(await page(t.dm, t.campaign, t.page), chosen(item, t.bree, who)));
        assert.equal(res.statusCode, 409, res.body);
        assert.deepEqual(res.json(), { error: "readers_changed", ids: [who.id] });
      }
    }
    assert.deepEqual(await stored(t.page), once);
    // The trigger holds the same rule for a path that skips the route, under its own table's name.
    for (const [sql, constraint] of [
      ["update page_secrets set audience = 'chosen', readers = array[$2::uuid] where page_id = $1", "page_secrets_readers_players"],
      ["update page_true_values set audience = 'chosen', readers = array[$2::uuid] where page_id = $1 and part = 'title'", "page_true_values_readers_players"],
    ] as const) {
      await assert.rejects(
        withScope(pool, { account: t.dm.id, campaign: t.campaign }, (tx) => tx.query(sql, [t.page, t.viewer.id])),
        (err: { constraint?: string }) => err.constraint === constraint,
      );
    }
  });

  test("a reveal to a Player who cannot read the page yet is stored, and reaches them once the page is shared", async () => {
    const t = await table({ audience: "dms" });
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    assert.equal((await read(t.bree, t.campaign, t.page)).statusCode, 404, "the page itself stays only the DMs'");
    await revealed(t.dm, t.campaign, t.page, { audience: "chosen", readers: [t.corin.id] });
    assert.deepEqual((await page(t.corin, t.campaign, t.page)).secrets, [], "Corin reads the page and not Bree's secret");
    await revealed(t.dm, t.campaign, t.page, { audience: "chosen", readers: [t.bree.id, t.corin.id] });
    assert.deepEqual(
      (await page(t.bree, t.campaign, t.page)).secrets.map((s) => s.id),
      [t.secret],
    );
  });

  test("a widening meets the free-disk stop and a narrowing never does", async () => {
    const t = await table();
    const wide = await reveal(t.dm, t.campaign, t.page, asShown(await page(t.dm, t.campaign, t.page), party({ kind: "title" })), lowDisk);
    assert.equal(wide.statusCode, 507, wide.body);
    await revealed(t.dm, t.campaign, t.page, party({ kind: "title" }));
    assert.deepEqual(await revealed(t.dm, t.campaign, t.page, only({ kind: "title" }), lowDisk), { kind: "dms", readers: [] });
  });

  test("every role but a DM who writes the page is refused, previewing too, and a cross-site or text/plain request changes nothing", async () => {
    const t = await table();
    const item = { kind: "secret", id: t.secret };
    const before = await stored(t.page);
    for (const who of [t.bree, t.corin]) assert.equal((await reveal(who, t.campaign, t.page, party(item))).statusCode, 403);
    assert.deepEqual((await reveal(t.viewer, t.campaign, t.page, party(item))).json(), { error: "read_only" });
    assert.equal((await reveal(t.stranger, t.campaign, t.page, party(item))).statusCode, 404);
    assert.equal((await reveal(null, t.campaign, t.page, party(item))).statusCode, 401);
    assert.equal((await reveal(t.dm, t.campaign, randomUUID(), party(item))).statusCode, 404);
    assert.equal((await reveal(t.dm, t.campaign, t.page, party(item), app, { [PREVIEW_HEADER]: t.bree.id })).statusCode, 400);
    assert.equal((await reveal(t.dm, t.campaign, t.page, party(item), app, { "sec-fetch-site": "cross-site" })).statusCode, 403);
    const plain = await app.inject({
      method: "POST",
      url: `/api/campaigns/${t.campaign}/pages/${t.page}/audience`,
      remoteAddress: freshIp(),
      headers: { "sec-fetch-site": "same-origin", "content-type": "text/plain", cookie: `hoard=${t.dm.cookie}`, [PAGE_SESSION_HEADER]: t.dm.session },
      payload: JSON.stringify(party(item)),
    });
    assert.ok(plain.statusCode >= 400, plain.body);
    for (const body of [
      { audience: "party", item: { kind: "secret", id: "not-an-id" } },
      { audience: "party", item: { kind: "field", key: "title" } },
      { audience: "party", item: { kind: "field", key: "Bad Key" } },
      { audience: "party", item: { kind: "value" } },
    ]) {
      assert.equal((await reveal(t.dm, t.campaign, t.page, body)).statusCode, 400, JSON.stringify(body));
    }
    // An only-me page holds no item.
    const mine = await insertPage(owner, { campaign: t.campaign, owner: t.bree.id, createdBy: t.bree.id, title: "Bree's notes" });
    assert.equal((await reveal(t.bree, t.campaign, mine, party({ kind: "title" }))).statusCode, 400);
    assert.deepEqual(await stored(t.page), before);
  });
});

describe("the alias's steps in history", () => {
  test("Use an alias records the real name hidden from the party on a page others read, and Remove alias records its reveal", async () => {
    const t = await table();
    const plainPage = await insertPage(owner, { campaign: t.campaign, title: canary("Mira Vell"), type: "person", createdBy: t.dm.id, audience: "party" });
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [plainPage]);
    const props = (body: unknown) => call("POST", `/api/campaigns/${t.campaign}/pages/${plainPage}/properties`, t.dm, body);
    const set = await props({ alias: canary("Harbormaster") });
    assert.equal(set.statusCode, 200, set.body);
    let list = await changes(t.dm, t.campaign, plainPage);
    assert.deepEqual(
      list.map((c) => [c.item, c.from.kind, c.to.kind]),
      [["title", "party", "dms"]],
    );
    // Changing the alias leaves the real name as it was, so it records nothing.
    assert.equal((await props({ alias: canary("The Factor") })).statusCode, 200);
    assert.equal((await changes(t.dm, t.campaign, plainPage)).length, 1);
    await revealed(t.dm, t.campaign, plainPage, chosen({ kind: "title" }, t.bree));
    assert.equal((await props(asShown(await page(t.dm, t.campaign, plainPage), { alias: null }))).statusCode, 200);
    list = await changes(t.dm, t.campaign, plainPage);
    assert.deepEqual(
      list.map((c) => [c.item, c.from.kind, c.from.readers.map((r) => r.displayName), c.to.kind]),
      [
        ["title", "chosen", ["Bree"], "party"],
        ["title", "dms", [], "chosen"],
        ["title", "party", [], "dms"],
      ],
    );
  });

  test("on a page only the DMs read, an alias's steps record nothing, and a real name the party already reads is removed with no row", async () => {
    const t = await table({ audience: "dms" });
    const mine = await insertPage(owner, { campaign: t.campaign, title: canary("Mira Vell"), type: "person", createdBy: t.dm.id });
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [mine]);
    const props = (body: unknown) => call("POST", `/api/campaigns/${t.campaign}/pages/${mine}/properties`, t.dm, body);
    assert.equal((await props({ alias: canary("Harbormaster") })).statusCode, 200);
    assert.equal((await props(asShown(await page(t.dm, t.campaign, mine), { alias: null }))).statusCode, 200);
    assert.deepEqual(await changes(t.dm, t.campaign, mine), []);
    await revealed(t.dm, t.campaign, t.page, party({ kind: "title" }));
    await revealed(t.dm, t.campaign, t.page, { audience: "party" });
    const before = (await changes(t.dm, t.campaign, t.page)).length;
    assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, asShown(await page(t.dm, t.campaign, t.page), { alias: null }))).statusCode, 200);
    assert.equal((await changes(t.dm, t.campaign, t.page)).length, before);
  });
});

describe("Who knows what's items, by the stretches when page and item both reached a member", () => {
  /** A member's list as each entry's key and whether they read it now. */
  async function list(who: Who, campaign: string, member: string): Promise<Array<[string, boolean]>> {
    const res = await call("GET", `/api/campaigns/${campaign}/who-knows-what?member=${member}`, who);
    assert.equal(res.statusCode, 200, res.body);
    return res.json<{ entries: Array<{ entry: string; reads: boolean }> }>().entries.map((e) => [e.entry, e.reads]);
  }

  test("a secret revealed and hidden again before its page reached a Player is not theirs to remember, while one they read with its page is (M4C4-ASTRA-06)", async () => {
    const t = await table({ audience: "dms" });
    const secret = `${t.page}/secret/${t.secret}`;
    // Bree: the secret reaches her and goes again while only the DMs read the page, then the page is shared with her.
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    await revealed(t.dm, t.campaign, t.page, only({ kind: "secret", id: t.secret }));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "page" }, t.bree));
    assert.deepEqual(await list(t.dm, t.campaign, t.bree.id), [[t.page, true]], "the page alone, which she reads now");
    // Corin: the page, then the secret, then both hidden, so he read them together.
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "page" }, t.bree, t.corin));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.corin));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "page" }, t.bree));
    await revealed(t.dm, t.campaign, t.page, only({ kind: "secret", id: t.secret }));
    assert.deepEqual(
      (await list(t.dm, t.campaign, t.corin.id)).map(([entry, reads]) => [entry, reads]).sort(),
      [
        [t.page, false],
        [secret, false],
      ].sort(),
      "both no longer read, each with its own change",
    );
    // Bree still never read the secret with the page: shown to her once more only after the page was hidden from her.
    await revealed(t.dm, t.campaign, t.page, only({ kind: "page" }));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    await revealed(t.dm, t.campaign, t.page, only({ kind: "secret", id: t.secret }));
    assert.deepEqual(await list(t.dm, t.campaign, t.bree.id), [[t.page, false]]);
  });

  test("a secret's excerpt is cut by code points with an ellipsis and names each page it mentions by the DM's title (M4C4-FABLE-10)", async () => {
    const t = await table();
    const realName = canary("Mira Real");
    const target = await insertPage(owner, { campaign: t.campaign, audience: "party", title: "Harbor Alias" });
    await insertTrueValue(owner, { campaign: t.campaign, page: target, part: "title", value: realName });
    const [h, id] = [randomUUID(), randomUUID()];
    const keys = "\u{1F5DD}".repeat(90);
    const doc = { type: "doc", content: [paragraph("Open text."), { type: "secret", attrs: { id }, content: [{ type: "paragraph", content: [{ type: "pageMention", attrs: { link: h, text: "Harbor Alias" } }, { type: "text", text: ` ${keys}` }] }] }] };
    const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [t.page])).rows[0]!.body_rev;
    const saved = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, { baseRev: rev, saveId: randomUUID(), doc, newLinks: { [h]: target }, deleted: [] });
    assert.equal(saved.statusCode, 200, saved.body);
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id }, t.bree));
    const res = await call("GET", `/api/campaigns/${t.campaign}/who-knows-what?member=${t.bree.id}`, t.dm);
    assert.equal(res.statusCode, 200, res.body);
    const entry = res.json<{ entries: Array<{ secretId?: string; excerpt?: string }> }>().entries.find((e) => e.secretId === id);
    assert.equal(entry?.excerpt, `${[...`${realName} ${keys}`].slice(0, 80).join("")}…`, "80 code points, never half a character, then the ellipsis");
  });

  test("a departure, which writes no history, counts the page as theirs only until its next change, so a secret revealed to them after it is not theirs to remember (M4C4-ASTRA-06)", async () => {
    const t = await table({ audience: "dms" });
    const role = (r: string) => owner.query("update campaign_members set role = $3 where campaign_id = $1 and account_id = $2", [t.campaign, t.corin.id, r]);
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "page" }, t.corin));
    // Corin stops being a Player, which takes him out of the page's list with no history, and the page then goes to Bree.
    await role("viewer");
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "page" }, t.bree));
    await role("player");
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.corin));
    assert.deepEqual(await list(t.dm, t.campaign, t.corin.id), [[t.page, false]], "the page he read before, and not the secret he never read with it");
  });
});

describe("a revealed value removed", () => {
  /** A member's Who knows what, as entries of the page's items by their entry keys. */
  async function knows(who: Who, campaign: string, member: string): Promise<string[]> {
    const res = await call("GET", `/api/campaigns/${campaign}/who-knows-what?member=${member}`, who);
    assert.equal(res.statusCode, 200, res.body);
    return res.json<{ entries: Array<{ entry: string }> }>().entries.map((e) => e.entry);
  }

  /** The campaign's history total against its rows' counted bytes. */
  async function historyCounts(campaign: string): Promise<{ total: number; rows: number }> {
    const { rows } = await owner.query<{ total: string | null; rows: string | null }>(
      `select (select bytes::text from history_bytes where campaign_id = $1) as total,
              (select sum(256 + 16 * (cardinality(from_readers) + cardinality(to_readers)))::text from reveals where campaign_id = $1) as rows`,
      [campaign],
    );
    return { total: Number(rows[0]?.total ?? 0), rows: Number(rows[0]?.rows ?? 0) };
  }

  const fieldChanges = async (t: { dm: Who; campaign: string; page: string }) => (await changes(t.dm, t.campaign, t.page)).filter((c) => c.item === "field");

  test("Remove and Change type take a value's history with it, so a later value of the field starts with none and is on no one's list, while the real name's history stays (M4C4-FABLE-4)", async () => {
    const t = await table();
    const entry = `${t.page}/field/status`;
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.bree));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "title" }, t.bree));
    assert.equal((await fieldChanges(t)).length, 1);
    assert.ok((await knows(t.dm, t.campaign, t.bree.id)).includes(entry));
    const removed = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: null } });
    assert.equal(removed.statusCode, 200, removed.body);
    assert.deepEqual(await fieldChanges(t), [], "the value's history went with it");
    assert.equal((await owner.query("select 1 from reveals where page_id = $1 and item = 'field'", [t.page])).rowCount, 0);
    assert.ok(!(await knows(t.dm, t.campaign, t.bree.id)).includes(entry), "Bree's list no longer names it");
    const totals = await historyCounts(t.campaign);
    assert.equal(totals.total, totals.rows, "the campaign's history total gave the rows' bytes back");
    // A later value of the field starts only you, with no history, on no one's list.
    const added = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: "missing" } });
    assert.equal(added.statusCode, 200, added.body);
    assert.deepEqual(await fieldChanges(t), []);
    for (const member of [t.bree.id, t.corin.id, "party"]) assert.ok(!(await knows(t.dm, t.campaign, member)).includes(entry), `${member} has no entry for it`);
    // Revealed to the party and dropped by Change type, it goes the same way.
    await revealed(t.dm, t.campaign, t.page, party({ kind: "field", key: "status" }));
    assert.equal((await fieldChanges(t)).length, 1);
    const changed = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/type`, t.dm, { type: "lore" });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.deepEqual(await fieldChanges(t), []);
    assert.ok(!(await knows(t.dm, t.campaign, "party")).includes(entry));
    const after = await historyCounts(t.campaign);
    assert.equal(after.total, after.rows);
    // The real name's own changes stay, and Remove alias records its reveal beside them.
    assert.deepEqual((await changes(t.dm, t.campaign, t.page)).filter((c) => c.item === "title").map((c) => c.to.kind), ["chosen"]);
    const unaliased = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, asShown(await page(t.dm, t.campaign, t.page), { alias: null }));
    assert.equal(unaliased.statusCode, 200, unaliased.body);
    assert.deepEqual((await changes(t.dm, t.campaign, t.page)).filter((c) => c.item === "title").map((c) => c.to.kind), ["party", "chosen"]);
  });

  test("the history calls the campaign's history trimmed only once a trim took a change, never for Remove or a save that deletes a secret, each taking its own changes, and for good after one, through another item's deletion too (B4-FABLE-20, M4C4-ASTRA-12)", async () => {
    const t = await table();
    const answer = async () => {
      const res = await call("GET", `/api/campaigns/${t.campaign}/pages/${t.page}/history`, t.dm);
      assert.equal(res.statusCode, 200, res.body);
      return res.json<HistoryAnswer>();
    };
    const remove = async () => assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: null } })).statusCode, 200);
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.bree));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    assert.deepEqual(await answer().then((a) => [a.changes.map((c) => c.item), a.trimmed]), [["secret", "field"], false]);
    // Remove takes the value's changes with it, and a save that deletes the secret takes its own.
    await remove();
    const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [t.page])).rows[0]!.body_rev;
    const deleted = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, { baseRev: rev, saveId: randomUUID(), doc: { type: "doc", content: [paragraph("Open text.")] }, newLinks: {}, deleted: [t.secret] });
    assert.equal(deleted.statusCode, 200, deleted.body);
    assert.deepEqual(await answer(), { changes: [], trimmed: false }, "a deletion alone leaves the history whole");
    // 498 older changes of the page, then its own 499th and 500th trim nothing, and its 501st trims its oldest.
    await owner.query(
      "insert into reveals (campaign_id, page_id, id, from_audience, to_audience, seq) select $1, $2, gen_random_uuid(), 'party', 'party', g from generate_series(1, 498) g",
      [t.campaign, t.page],
    );
    await revealed(t.dm, t.campaign, t.page, { audience: "dms" });
    await revealed(t.dm, t.campaign, t.page, { audience: "party" });
    assert.deepEqual(await answer().then((a) => [a.changes.length, a.trimmed]), [500, false]);
    await revealed(t.dm, t.campaign, t.page, { audience: "dms" });
    assert.deepEqual(await answer().then((a) => [a.changes.length, a.trimmed]), [500, true]);
    // Astra's case: another item's deletion after the trim takes the page below 500 kept, and the history stays trimmed.
    assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: "dead" } })).statusCode, 200);
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.bree));
    await remove();
    assert.deepEqual(await answer().then((a) => [a.changes.length, a.trimmed]), [499, true]);
  });
});

describe("a deleted secret's readers", () => {
  /** Saves a DM's document through the route, from the page's revision. */
  async function save(who: Who, campaign: string, id: string, doc: unknown, deleted: string[] = []): Promise<SaveBodyAnswer> {
    const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [id])).rows[0]!.body_rev;
    const res = await call("POST", `/api/campaigns/${campaign}/pages/${id}/body`, who, { baseRev: rev, saveId: randomUUID(), doc, deleted });
    assert.equal(res.statusCode, 200, res.body);
    return res.json<SaveBodyAnswer>();
  }

  async function time(who: Who, campaign: string, id: string): Promise<string> {
    return (await page(who, campaign, id)).updatedAt;
  }

  test("Delete secret moves the page time of that secret's readers alone: Bree's for one shared with her, the DMs' always, everyone's for the party's", async () => {
    const t = await table();
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    const party2 = await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 1, place: 1, audience: "party", body: { type: "doc", content: [paragraph("Seen by all.")] } });
    await owner.query("update page_secrets set updated_at = '2025-01-01' where page_id = $1", [t.page]);
    const doc = (ids: string[]) => ({ type: "doc", content: [paragraph("Open text."), ...ids.map((id) => ({ type: "secret", attrs: { id }, content: [paragraph(id === t.secret ? t.words : "Seen by all.")] }))] });
    await save(t.dm, t.campaign, t.page, doc([t.secret, party2]));
    const before = { bree: await time(t.bree, t.campaign, t.page), corin: await time(t.corin, t.campaign, t.page), viewer: await time(t.viewer, t.campaign, t.page), dm: await time(t.dm, t.campaign, t.page) };
    const answer = await save(t.dm, t.campaign, t.page, doc([party2]), [t.secret]);
    assert.deepEqual(answer.kept, []);
    const after = { bree: await time(t.bree, t.campaign, t.page), corin: await time(t.corin, t.campaign, t.page), viewer: await time(t.viewer, t.campaign, t.page), dm: await time(t.dm, t.campaign, t.page) };
    assert.ok(after.bree > before.bree, "Bree read the secret, so her time moves");
    assert.equal(after.corin, before.corin, "Corin never read it");
    assert.equal(after.viewer, before.viewer);
    assert.ok(after.dm > before.dm);
    const preview = await call("GET", `/api/campaigns/${t.campaign}/pages/${t.page}`, t.dm, undefined, app, { [PREVIEW_HEADER]: t.corin.id });
    assert.equal(preview.json<{ page: Page }>().page.updatedAt, after.corin, "a preview as Corin reads Corin's time");
    // The party's secret was read by every reader of the page, so its deletion moves the page's own time.
    await save(t.dm, t.campaign, t.page, doc([]), [party2]);
    const last = { corin: await time(t.corin, t.campaign, t.page), viewer: await time(t.viewer, t.campaign, t.page) };
    assert.ok(last.corin > after.corin && last.viewer > after.viewer);
    // The stamps count 64 bytes each, and the page's count matches the rule.
    const { rows } = await owner.query<{ n: number; same: boolean }>("select (select count(*)::int from secret_stamps where page_id = $1) as n, text_bytes = hoard_page_bytes(id) as same from pages where id = $1", [t.page]);
    assert.deepEqual(rows[0], { n: 2, same: true });
  });

  test("a save that deletes an empty secret only the DMs read, freeing 51 bytes for the page's first 64-byte stamp, saves under the free-disk floor and at a full budget, while one that also grows the body meets both (B4-FABLE-18)", async () => {
    for (const [on, refusal] of [
      [lowDisk, [507, { error: "storage_full" }]],
      [tight, [409, { error: "page_space", max: TIGHT_DMS, cap: "campaign" }]],
    ] as const) {
      const t = await table();
      const empty = { type: "doc", content: [{ type: "paragraph" }] };
      await owner.query("update page_secrets set body = $2::jsonb where id = $1", [t.secret, JSON.stringify(empty)]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [t.page]);
      // A save that keeps it builds the body's Yjs state, which a deletion then leaves as it is.
      await save(t.dm, t.campaign, t.page, { type: "doc", content: [paragraph("Open text."), { type: "secret", attrs: { id: t.secret }, content: [{ type: "paragraph" }] }] });
      const freed = (await owner.query<{ n: number }>("select octet_length(body::text) as n from page_secrets where id = $1", [t.secret])).rows[0]!.n;
      assert.equal(freed, 51);
      assert.equal((await owner.query("select 1 from secret_stamps where page_id = $1", [t.page])).rowCount, 0, "no stamp yet");
      await insertPage(owner, { campaign: t.campaign, title: "Big", textBytes: TIGHT_DMS });
      const send = async (text: string) => {
        const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [t.page])).rows[0]!.body_rev;
        return call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, { baseRev: rev, saveId: randomUUID(), doc: { type: "doc", content: [paragraph(text)] }, deleted: [t.secret] }, on);
      };
      // Text beside the deletion grows the page past what the secret frees, the stamp left out, so it is refused.
      const before = await stored(t.page);
      const grown = await send(`Open text. ${"More words. ".repeat(10)}`);
      assert.deepEqual([grown.statusCode, grown.json()], refusal);
      assert.deepEqual(await stored(t.page), before, "nothing stored");
      const deleted = await send("Open text.");
      assert.equal(deleted.statusCode, 200, deleted.body);
      const after = (await owner.query<{ stamps: number; ok: boolean }>("select (select count(*)::int from secret_stamps where page_id = $1) as stamps, text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [t.page])).rows[0];
      assert.deepEqual(after, { stamps: 1, ok: true }, "the DMs' stamp, counted in the page's bytes");
    }
  });

  test("a secret shared with Bree deleted while only Corin reads the page stamps no one but the DMs, so Bree's time stays once the page reaches her (M4C4-FABLE-5)", async () => {
    const t = await table({ audience: "chosen", readers: (w) => [w.corin.id] });
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    await save(t.dm, t.campaign, t.page, { type: "doc", content: [paragraph("Open text.")] }, [t.secret]);
    const stamps = (await owner.query<{ reader: string | null }>("select reader from secret_stamps where page_id = $1", [t.page])).rows;
    assert.deepEqual(stamps, [{ reader: null }], "Bree never read the page, so she read no secret of it");
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "page" }, t.bree, t.corin));
    assert.equal(await time(t.bree, t.campaign, t.page), await time(t.corin, t.campaign, t.page), "Bree's time is Corin's, the page's own");
  });

  test("a Player who leaves or stops being a Player takes their stamps with them, and their pages' counted bytes and the DMs' total fall with them, and a page's list by last change follows each reader's time (M4C4-ASTRA-05, M4C4-SOL-01, M4C4-OPUS-6, M4C4-FABLE-7)", async () => {
    const t = await table();
    const other = await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 1, place: 1, audience: "chosen", readers: [t.corin.id], body: { type: "doc", content: [paragraph("For Corin.")] } });
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    await save(t.dm, t.campaign, t.page, { type: "doc", content: [paragraph("Open text.")] }, [t.secret, other]);
    assert.equal((await owner.query("select 1 from secret_stamps where reader = $1", [t.bree.id])).rowCount, 1);
    assert.equal((await owner.query("select 1 from secret_stamps where reader = $1", [t.corin.id])).rowCount, 1);
    const list = await call("GET", `/api/campaigns/${t.campaign}/pages?type=person&sort=changed`, t.bree);
    assert.equal(list.statusCode, 200, list.body);
    const row = list.json<{ pages: PageListRow[] }>().pages.find((p) => p.id === t.page);
    assert.equal(row?.updatedAt, await time(t.bree, t.campaign, t.page));
    /** The page's stored count against its rule, and the DMs' total against their pages' counts. */
    const counts = async () =>
      (
        await owner.query<{ text_bytes: number; rule: number; total: string; sum: string }>(
          `select p.text_bytes, hoard_page_bytes(p.id) as rule, b.bytes::text as total,
                  (select sum(q.text_bytes) from pages q where q.campaign_id = p.campaign_id and q.owner_id is null)::text as sum
             from pages p join page_bytes b on b.campaign_id = p.campaign_id and b.owner_id is null where p.id = $1`,
          [t.page],
        )
      ).rows[0]!;
    const before = await counts();
    assert.deepEqual([before.text_bytes, before.total], [before.rule, before.sum]);
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [t.campaign, t.bree.id]);
    assert.equal((await owner.query("select 1 from secret_stamps where reader = $1", [t.bree.id])).rowCount, 0);
    const left = await counts();
    assert.deepEqual([left.text_bytes, left.total, left.text_bytes], [left.rule, left.sum, before.text_bytes - 64], "the leaver's stamp leaves the page's count and the DMs' total");
    // A demotion takes a Player out as a departure does.
    await owner.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [t.campaign, t.corin.id]);
    assert.equal((await owner.query("select 1 from secret_stamps where reader = $1", [t.corin.id])).rowCount, 0);
    const demoted = await counts();
    assert.deepEqual([demoted.text_bytes, demoted.total, demoted.text_bytes], [demoted.rule, demoted.sum, left.text_bytes - 64]);
  });

  test("a revealed value removed moves the page time of its readers alone, Bree's for one shared with her, the DMs' always, everyone's for the party's, and one dropped by Change type moves everyone's through the page's own time, with no stamp (M4C4-OPUS-5, B4-FABLE-15)", async () => {
    const t = await table();
    const remove = async () => assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: null } })).statusCode, 200);
    const add = async (value: string) => assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: value } })).statusCode, 200);
    const old = async () => {
      await owner.query("update pages set updated_at = '2025-01-01' where id = $1", [t.page]);
      await owner.query("update page_true_values set updated_at = '2025-01-01' where page_id = $1", [t.page]);
      await owner.query("update page_secrets set updated_at = '2025-01-01' where page_id = $1", [t.page]);
      await owner.query("update secret_stamps set stamped_at = '2025-01-01' where page_id = $1", [t.page]);
    };
    const times = async () => ({ bree: await time(t.bree, t.campaign, t.page), corin: await time(t.corin, t.campaign, t.page), viewer: await time(t.viewer, t.campaign, t.page), dm: await time(t.dm, t.campaign, t.page) });
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.bree));
    await old();
    const before = await times();
    await remove();
    const after = await times();
    assert.ok(after.bree > before.bree, "Bree read the value, so her time moves");
    assert.equal(after.corin, before.corin, "Corin never read it");
    assert.equal(after.viewer, before.viewer);
    assert.ok(after.dm > before.dm, "the DMs read every value");
    const preview = await call("GET", `/api/campaigns/${t.campaign}/pages/${t.page}`, t.dm, undefined, app, { [PREVIEW_HEADER]: t.corin.id });
    assert.equal(preview.json<{ page: Page }>().page.updatedAt, after.corin, "a preview as Corin reads Corin's time");
    // The party's value was read by every reader of the page, so its removal moves the page's own time.
    await add("missing");
    await revealed(t.dm, t.campaign, t.page, party({ kind: "field", key: "status" }));
    await old();
    const shown = await times();
    await remove();
    const gone = await times();
    assert.ok(gone.corin > shown.corin && gone.viewer > shown.viewer && gone.bree > shown.bree);
    // Change type drops a value shared with Corin. It raises the page's own time, which moves every reader's, so it
    // writes no stamp, which would only add bytes.
    await add("dead");
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.corin));
    await old();
    const typedBefore = await times();
    const changed = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/type`, t.dm, { type: "lore" });
    assert.equal(changed.statusCode, 200, changed.body);
    const typedAfter = await times();
    assert.ok(typedAfter.corin > typedBefore.corin && typedAfter.bree > typedBefore.bree && typedAfter.viewer > typedBefore.viewer && typedAfter.dm > typedBefore.dm, "every reader's time moves");
    const fresh = (await owner.query("select 1 from secret_stamps where page_id = $1 and stamped_at > '2025-01-01'", [t.page])).rowCount;
    assert.equal(fresh, 0, "Change type writes no stamp");
    const counted = await owner.query<{ ok: boolean }>("select text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [t.page]);
    assert.equal(counted.rows[0]?.ok, true, "the page counts its stamps");
  });

  test("a deletion is never refused for the stamps it writes: under the free-disk floor and at a full budget, Remove of a small value only the DMs read, of a revealed value and of a true Other names list each save, and Change type writes none (B4-FABLE-15)", async () => {
    for (const on of [lowDisk, tight]) {
      const t = await table();
      const remove = (trueValues: Record<string, unknown>, extra: Record<string, unknown> = {}) => call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues, ...extra }, on);
      const set = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { other_names: ["Mira the Quiet"] }, trueNamesBase: [] });
      assert.equal(set.statusCode, 200, set.body);
      await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "other_names" }, t.corin));
      // The DMs' budget full, past its cap, for the tight server.
      await insertPage(owner, { campaign: t.campaign, title: "Big", textBytes: TIGHT_DMS });
      const stamps = async () => (await owner.query<{ n: number }>("select count(*)::int as n from secret_stamps where page_id = $1", [t.page])).rows[0]!.n;
      const counted = async () => (await owner.query<{ ok: boolean }>("select text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [t.page])).rows[0]!.ok;
      // "dead", 6 bytes only the DMs read, takes the page's first stamp, the DMs' 64 bytes.
      const small = await remove({ status: null });
      assert.equal(small.statusCode, 200, small.body);
      assert.equal(await stamps(), 1, "the DMs' stamp");
      // A list of one name revealed to Corin adds his stamp, 64 bytes for its 18.
      const unnamed = await remove({ other_names: null }, { trueNamesBase: ["Mira the Quiet"] });
      assert.equal(unnamed.statusCode, 200, unnamed.body);
      assert.equal(await stamps(), 2, "and Corin's");
      assert.equal(await counted(), true, "the stamps count in the page's bytes");
      // Change type drops a Status revealed to Bree, and writes no stamp, so it never grows the page.
      assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: "dead" } })).statusCode, 200);
      await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.bree));
      const typed = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/type`, t.dm, { type: "lore" }, on);
      assert.equal(typed.statusCode, 200, typed.body);
      assert.equal(await stamps(), 2);
      assert.equal(await counted(), true);
    }
  });

  test("a value written beside a removal still meets the free-disk floor and the budget, only the removal's own stamps left out (B4-FABLE-15)", async () => {
    for (const [on, refusal] of [
      [lowDisk, { error: "storage_full" }],
      [tight, { error: "page_space", max: TIGHT_DMS, cap: "campaign" }],
    ] as const) {
      for (const stamped of [false, true]) {
        const t = await table();
        if (stamped) {
          // A true Other names list only the DMs read, set and removed, leaves the DMs' stamp, which the next removal only moves.
          for (const [names, base] of [
            [["Mira the Quiet"], []],
            [null, ["Mira the Quiet"]],
          ] as const) {
            assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { other_names: names }, trueNamesBase: base })).statusCode, 200);
          }
        }
        await insertPage(owner, { campaign: t.campaign, title: "Big", textBytes: TIGHT_DMS });
        const before = await stored(t.page);
        const stamps = (await owner.query("select 1 from secret_stamps where page_id = $1", [t.page])).rowCount;
        // The removal frees 6 bytes and a new stamp would add 64, which are left out, while a page-wide Other name of 40
        // bytes grows the page. A stamp the removal only moves adds nothing to leave out.
        const both = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: null }, otherNames: ["Mira of the long harbor road, once known"], otherNamesBase: [] }, on);
        assert.deepEqual([both.statusCode, both.json()], [on === lowDisk ? 507 : 409, refusal], stamped ? "its stamp moved" : "its stamp new");
        assert.deepEqual(await stored(t.page), before, "nothing stored");
        assert.equal((await owner.query("select 1 from secret_stamps where page_id = $1", [t.page])).rowCount, stamps);
      }
    }
    // The DMs' total 30 bytes under the cap: a removal beside 7 bytes of growth stays under it once its own stamp is
    // left out, though the stamp takes the stored total past it.
    const t = await table();
    const total = async () => Number((await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [t.campaign])).rows[0]?.bytes ?? 0);
    await insertPage(owner, { campaign: t.campaign, title: "Big", textBytes: TIGHT_DMS - 30 - (await total()) });
    assert.equal(await total(), TIGHT_DMS - 30);
    const within = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: null }, otherNames: ["Mira Vell"], otherNamesBase: [] }, tight);
    assert.equal(within.statusCode, 200, within.body);
    assert.equal(await total(), TIGHT_DMS - 30 + 7 + 64, "its stamp counts in the stored total");
  });

  test("under the free-disk floor, removing a true Other names list that frees more than its stamps add is stored, its bytes taken off the estimate, and writing one is stored as a hide (M4C4-ASTRA-11)", async () => {
    const t = await table();
    const names = Array.from({ length: 10 }, (_, i) => `Old name ${i} of the harbormaster, long gone and kept for the DMs alone`);
    const set = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { other_names: names }, trueNamesBase: [] });
    assert.equal(set.statusCode, 200, set.body);
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "other_names" }, t.bree));
    const bytes = async () => (await owner.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [t.page])).rows[0]!.text_bytes;
    const list = (await owner.query<{ n: number }>("select octet_length(value::text) as n from page_true_values where page_id = $1 and part = 'other_names'", [t.page])).rows[0]!.n;
    assert.ok(list > 2 * 64, "the list holds more than its two stamps count");
    const before = await bytes();
    const unnamed = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { other_names: null }, trueNamesBase: names }, lowDisk);
    assert.equal(unnamed.statusCode, 200, unnamed.body);
    assert.equal(await bytes(), before - list + 2 * 64, "the page shrinks by the list, less the DMs' and Bree's stamps");
    assert.equal((await owner.query("select 1 from page_true_values where page_id = $1 and part = 'other_names'", [t.page])).rowCount, 0);
    // Writing a list hides names, which is never refused for the page's own bytes (OPUS-32), the free disk included.
    const hidden = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { other_names: names }, trueNamesBase: [] }, lowDisk);
    assert.equal(hidden.statusCode, 200, hidden.body);
  });

  test("a removal sent with a changed alias is never refused for its own stamps by the rewrite's budget either, which spares them once, whether the write only hides or not, while the sources' growth still meets the budget and the free-disk floor (M4C4-ASTRA-15)", async () => {
    /**
     * The page under the alias A, with a one-name true Other names list beside its true Status, both only the DMs read,
     * and a DM page that mentions it, "See A.", whose body, label and sentence an alias of BB each grows by a byte.
     */
    const world = async () => {
      const t = await table();
      const properties = (body: unknown) => call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, body);
      assert.equal((await properties({ alias: "A" })).statusCode, 200);
      assert.equal((await properties({ trueValues: { other_names: ["X"] }, trueNamesBase: [] })).statusCode, 200);
      const source = await insertPage(owner, { campaign: t.campaign, createdBy: t.dm.id, title: "Source" });
      const h = randomUUID();
      const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "See " }, { type: "pageMention", attrs: { link: h, text: "A" } }, { type: "text", text: "." }] }] };
      const saved = await call("POST", `/api/campaigns/${t.campaign}/pages/${source}/body`, t.dm, { baseRev: 0, saveId: randomUUID(), doc, newLinks: { [h]: t.page }, deleted: [] });
      assert.equal(saved.statusCode, 200, saved.body);
      const filler = await insertPage(owner, { campaign: t.campaign, title: "Big", textBytes: 0 });
      return { ...t, source, h, filler };
    };
    type World = Awaited<ReturnType<typeof world>>;
    const total = async (w: World) => Number((await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [w.campaign])).rows[0]?.bytes ?? 0);
    /** Sets the DMs' total to `to` through the filler's counted bytes, so the total stays its pages' sum. */
    const fill = async (w: World, to: number) => owner.query("update pages set text_bytes = text_bytes + $2 where id = $1", [w.filler, to - (await total(w))]);
    const stamps = async (w: World) => (await owner.query("select 1 from secret_stamps where page_id = $1", [w.page])).rowCount;
    /** What the write changes: the page's title and true values, its stamps, and the source's label. */
    const state = async (w: World) => ({
      title: (await owner.query<{ title: string }>("select title from pages where id = $1", [w.page])).rows[0]!.title,
      values: (await owner.query<{ part: string }>("select part from page_true_values where page_id = $1 order by part", [w.page])).rows.map((r) => r.part),
      stamps: await stamps(w),
      label: (await owner.query<{ label: string }>("select label from page_links where id = $1", [w.h])).rows[0]!.label,
    });
    // The Status's "dead" frees 6 bytes, and the list's ["X"] 5, which leaves the write to change the alias alone. Each
    // writes the page's first stamp, the DMs', 64 bytes. Removing the Status meets the budget for the page's own bytes,
    // and removing the list only hides.
    for (const [send, freed, only] of [
      [{ trueValues: { status: null } }, 6, ["other_names", "title"]],
      [{ trueValues: { other_names: null }, trueNamesBase: ["X"] }, 5, ["status", "title"]],
    ] as const) {
      const write = (w: World, alias: string, on: FastifyInstance) => call("POST", `/api/campaigns/${w.campaign}/pages/${w.page}/properties`, w.dm, { ...send, alias }, on);
      const initial = { title: "A", values: ["other_names", "status", "title"], stamps: 0, label: "A" };
      const stored = { title: "BB", values: only, stamps: 1, label: "BB" };
      // Astra's case: 20 bytes under the cap, the new stamp takes the total 41 past it, while all else shrinks it by 3.
      const astra = await world();
      await fill(astra, TIGHT_DMS - 20);
      const fits = await write(astra, "BB", tight);
      assert.equal(fits.statusCode, 200, fits.body);
      assert.deepEqual(await state(astra), stored);
      assert.equal(await total(astra), TIGHT_DMS - 20 - freed + 64 + 3, "the stamp counts in the stored total");
      // To the byte: the stamp is spared once, and the bytes the removal frees count against the source's growth.
      const edge = await world();
      assert.deepEqual(await state(edge), initial);
      await fill(edge, TIGHT_DMS + freed - 3 + 1);
      const past = await write(edge, "BB", tight);
      assert.deepEqual([past.statusCode, past.json()], [409, { error: "page_space", max: TIGHT_DMS, cap: "campaign", part: "links" }], `${freed}: one byte past`);
      assert.deepEqual(await state(edge), initial, "nothing stored");
      await fill(edge, TIGHT_DMS + freed - 3);
      const exact = await write(edge, "BB", tight);
      assert.equal(exact.statusCode, 200, exact.body);
      assert.deepEqual(await state(edge), stored);
      // Under the free-disk floor the rewrite meets the stop by the sources' growth alone: an alias that grows the
      // source is refused, and one that grows nothing is stored with the removal and its stamp.
      const low = await world();
      const grows = await write(low, "BB", lowDisk);
      assert.deepEqual([grows.statusCode, grows.json()], [507, { error: "storage_full" }]);
      assert.deepEqual(await state(low), initial, "nothing stored");
      const same = await write(low, "B", lowDisk);
      assert.equal(same.statusCode, 200, same.body);
      assert.deepEqual(await state(low), { ...stored, title: "B", label: "B" });
      for (const w of [astra, edge, low]) {
        const counted = await owner.query<{ ok: boolean }>("select bool_and(text_bytes = hoard_page_bytes(id)) as ok from pages where id = any($1::uuid[])", [[w.page, w.source]]);
        assert.equal(counted.rows[0]?.ok, true, "each page counts what it stores");
      }
    }
  });

  test("a save's answer names the stored secrets its document left out, and only those", async () => {
    const t = await table();
    const other = await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 0 });
    const answer = await save(t.dm, t.campaign, t.page, { type: "doc", content: [paragraph("Open text."), { type: "secret", attrs: { id: t.secret }, content: [paragraph(t.words)] }] });
    assert.deepEqual(answer.kept, [other]);
    const both = await save(t.dm, t.campaign, t.page, {
      type: "doc",
      content: [{ type: "secret", attrs: { id: other }, content: [paragraph("Back.")] }, paragraph("Open text."), { type: "secret", attrs: { id: t.secret }, content: [paragraph(t.words)] }],
    });
    assert.deepEqual(both.kept, []);
  });
});

describe("secrets whose audiences do not nest", () => {
  const mention = (link: string, text: string) => ({ type: "pageMention", attrs: { link, text } });
  const said = (before: string, link: string, text: string) => ({ type: "paragraph", content: [{ type: "text", text: before }, mention(link, text), { type: "text", text: "." }] });
  const secretOf = (id: string, ...content: unknown[]) => ({ type: "secret", attrs: { id }, content });

  async function save(who: Who, campaign: string, id: string, doc: unknown, newLinks: Record<string, string> = {}): Promise<SaveBodyAnswer> {
    const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [id])).rows[0]!.body_rev;
    const res = await call("POST", `/api/campaigns/${campaign}/pages/${id}/body`, who, { baseRev: rev, saveId: randomUUID(), doc, newLinks, deleted: [] });
    assert.equal(res.statusCode, 200, res.body);
    return res.json<SaveBodyAnswer>();
  }

  const rowOf = async (handle: string) => (await owner.query<{ source_secret: string | null; target_page_id: string | null; label: string | null }>("select source_secret, target_page_id, label from page_links where id = $1 and detached_at is null", [handle])).rows[0];

  test("a handle a stale document's secret shares with a kept secret of another audience is renewed in the kept one, so each secret's readers read a live link, and the kept secret's time stays", async () => {
    const t = await table();
    const target = await insertPage(owner, { campaign: t.campaign, audience: "party", title: canary("Saltmere") });
    const h = randomUUID();
    const forBree = randomUUID();
    await save(t.dm, t.campaign, t.page, { type: "doc", content: [paragraph("Open text."), secretOf(forBree, said("Bree knows ", h, "Saltmere"))] }, { [h]: target });
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: forBree }, t.bree));
    // A secret for Corin holding the same handle, as a document from another tab could leave it, which this tab never read.
    const forCorin = await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 0, audience: "chosen", readers: [t.corin.id], body: { type: "doc", content: [said("Corin knows ", h, "Saltmere")] } });
    await owner.query("update page_secrets set updated_at = '2025-02-01' where id = $1", [forCorin]);
    assert.equal((await page(t.corin, t.campaign, t.page)).links[h], undefined, "before: Corin's copy of the link is dead, its row being Bree's secret's");
    const answer = await save(t.dm, t.campaign, t.page, { type: "doc", content: [paragraph("Open text."), secretOf(forBree, said("Bree knows ", h, "Saltmere"))] });
    assert.deepEqual(answer.kept, [forCorin, t.secret], "the save kept both secrets its document left out, in the body's order");
    const corinBody = (await owner.query<{ body: unknown; updated_at: Date }>("select body, updated_at from page_secrets where id = $1", [forCorin])).rows[0]!;
    const renewed = (corinBody.body as { content: Array<{ content: Array<{ attrs?: { link?: string } }> }> }).content[0]!.content[1]!.attrs!.link!;
    assert.notEqual(renewed, h, "the kept secret holds a handle of its own");
    assert.equal(corinBody.updated_at.toISOString(), "2025-02-01T00:00:00.000Z", "its text did not change, so its time stays");
    const label = (await rowOf(h))?.label;
    assert.ok(label);
    assert.deepEqual(await rowOf(h), { source_secret: forBree, target_page_id: target, label });
    assert.deepEqual(await rowOf(renewed), { source_secret: forCorin, target_page_id: target, label }, "the new row links to the same page with the same label");
    const corin = await page(t.corin, t.campaign, t.page);
    assert.equal(corin.links[renewed]?.pageId, target, "Corin reads his secret's link live");
    assert.equal(corin.links[h], undefined, "and never Bree's row");
    assert.equal((await page(t.bree, t.campaign, t.page)).links[h]?.pageId, target, "Bree reads hers live");
    assert.equal((await page(t.bree, t.campaign, t.page)).links[renewed], undefined);
    const counted = await owner.query<{ ok: boolean }>("select text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [t.page]);
    assert.equal(counted.rows[0]?.ok, true, "the page counts its new row");
  });

  /** The document a DM's editor holds once it reads the page: the public body with every secret spliced back. */
  async function dmDocument(t: { dm: Who; campaign: string; page: string }) {
    const read = await page(t.dm, t.campaign, t.page);
    return spliceDocument(read.body, read.secrets);
  }

  test("a kept secret's handle the public body and a sent secret hold too is renewed in the kept one, so no two secrets hold it and the DM's next document saves, its public link dropped included (M4C4-ASTRA-10)", async () => {
    const t = await table();
    const target = await insertPage(owner, { campaign: t.campaign, audience: "party", title: canary("Saltmere") });
    const h = randomUUID();
    const [kept, sent] = [randomUUID(), randomUUID()];
    await save(t.dm, t.campaign, t.page, { type: "doc", content: [said("Everyone knows ", h, "Saltmere"), secretOf(kept, said("Kept knows ", h, "Saltmere"))] }, { [h]: target });
    // A valid document holding the public link and a new secret that holds it too, which leaves the stored secret out.
    const answer = await save(t.dm, t.campaign, t.page, { type: "doc", content: [said("Everyone knows ", h, "Saltmere"), secretOf(sent, said("Sent knows ", h, "Saltmere"))] });
    assert.ok(answer.kept.includes(kept), "the stored secret is kept");
    const keptBody = (await owner.query<{ body: unknown }>("select body from page_secrets where id = $1", [kept])).rows[0]!.body;
    const sentBody = (await owner.query<{ body: unknown }>("select body from page_secrets where id = $1", [sent])).rows[0]!.body;
    const [renewed] = bodyHandles(keptBody);
    assert.ok(renewed !== undefined && renewed !== h, "the kept secret holds a handle of its own");
    assert.deepEqual(bodyHandles(sentBody), [h], "the sent secret keeps the handle its editor holds");
    const label = (await rowOf(h))?.label;
    assert.ok(label);
    assert.deepEqual(await rowOf(h), { source_secret: null, target_page_id: target, label }, "the public body owns the old row");
    assert.deepEqual(await rowOf(renewed), { source_secret: kept, target_page_id: target, label }, "the new row links to the same page with the same label");
    // The next document the DM's editor sends is the state read back, so it must pass the check that refuses two secrets
    // holding one handle, and so must the same document with the public link dropped.
    const whole = await dmDocument(t);
    assert.equal(checkDocument(whole).ok, true, "the DM's next document saves");
    const dropped = { ...whole, content: (whole.content ?? []).slice(1) };
    assert.equal(checkDocument(dropped).ok, true);
    await save(t.dm, t.campaign, t.page, dropped);
    assert.equal((await rowOf(h))?.source_secret, sent, "the old row goes to the one secret holding it");
    const counted = await owner.query<{ ok: boolean }>("select text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [t.page]);
    assert.equal(counted.rows[0]?.ok, true);
  });

  test("a kept secret's handle renewed to a page the writer cannot read keeps its target with no read of it, so the save is not refused for a handle its document does not hold, while a new link to that page still is (B4-FABLE-21)", async () => {
    const t = await table();
    // An only-me page of one DM, as a Player made a DM keeps, which the other DM cannot read.
    const mine = await insertPage(owner, { campaign: t.campaign, owner: t.dm.id, title: canary("Ash's notes") });
    const h = randomUUID();
    const [kept, sent] = [randomUUID(), randomUUID()];
    await save(t.dm, t.campaign, t.page, { type: "doc", content: [said("Everyone knows ", h, "notes"), secretOf(kept, said("Kept knows ", h, "notes"))] }, { [h]: mine });
    const label = (await rowOf(h))?.label;
    assert.ok(label);
    // The other DM's document holds the public link and a new secret holding it too, and leaves the stored one out.
    const stale = (...more: unknown[]) => ({ type: "doc", content: [said("Everyone knows ", h, label), ...more, secretOf(sent, said("Sent knows ", h, label))] });
    const before = await stored(t.page);
    const [mention, pageLink] = [randomUUID(), randomUUID()];
    const linkTo = (handle: string) => ({ type: "paragraph", content: [{ type: "text", text: "the notes", marks: [{ type: "pageLink", attrs: { link: handle } }] }] });
    const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [t.page])).rows[0]!.body_rev;
    const refused = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm2, {
      baseRev: rev,
      saveId: randomUUID(),
      doc: stale(said("Now ", mention, "notes"), linkTo(pageLink)),
      newLinks: { [mention]: mine, [pageLink]: mine },
      deleted: [],
    });
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "link_refused", links: [mention, pageLink].sort() }], "the new links the writer made, and no renewed one");
    assert.deepEqual(await stored(t.page), before, "nothing stored");
    const answer = await save(t.dm2, t.campaign, t.page, stale());
    assert.ok(answer.kept.includes(kept), "the stored secret is kept");
    const [renewed] = bodyHandles((await owner.query<{ body: unknown }>("select body from page_secrets where id = $1", [kept])).rows[0]!.body);
    assert.ok(renewed !== undefined && renewed !== h, "the kept secret holds a handle of its own");
    assert.deepEqual(await rowOf(renewed), { source_secret: kept, target_page_id: mine, label }, "its row links to the same page with the same label");
    assert.equal((await page(t.dm2, t.campaign, t.page)).links[renewed], undefined, "which the other DM still cannot read");
    assert.equal((await page(t.dm, t.campaign, t.page)).links[renewed]?.pageId, mine, "and its owner reads live");
  });

  test("a kept secret's dead links another secret holds are renewed too, a dead row keeping its label with no target and a page link with no row staying rowless, and of two kept secrets holding one handle the later one's is renewed (M4C4-ASTRA-10)", async () => {
    const t = await table();
    const gone = await insertPage(owner, { campaign: t.campaign, audience: "party", title: canary("Sunken keep") });
    const [dead, rowless, legacy] = [randomUUID(), randomUUID(), randomUUID()];
    const linkTo = (handle: string) => ({ type: "paragraph", content: [{ type: "text", text: "the map", marks: [{ type: "pageLink", attrs: { link: handle } }] }] });
    const [kept, sent] = [randomUUID(), randomUUID()];
    await save(t.dm, t.campaign, t.page, { type: "doc", content: [paragraph("Open text."), secretOf(kept, said("Kept knows ", dead, "Sunken keep"), linkTo(rowless))] }, { [dead]: gone });
    // Its target deleted for good, the row stays with its label and no target, a dead link.
    await owner.query("delete from pages where id = $1", [gone]);
    const label = (await rowOf(dead))?.label;
    assert.ok(label);
    assert.deepEqual(await rowOf(dead), { source_secret: kept, target_page_id: null, label });
    // Two stored secrets holding one handle, as a save before the rule against it could leave them, both left out below.
    const [first, second] = [
      await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 0, body: { type: "doc", content: [linkTo(legacy)] } }),
      await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 0, place: 1, body: { type: "doc", content: [linkTo(legacy)] } }),
    ];
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [t.page]);
    const answer = await save(t.dm, t.campaign, t.page, { type: "doc", content: [paragraph("Open text."), secretOf(sent, said("Sent knows ", dead, "Sunken keep"), linkTo(rowless))] });
    assert.ok([kept, first, second].every((id) => answer.kept.includes(id)), "every stored secret left out is kept");
    const keptBody = (await owner.query<{ body: unknown }>("select body from page_secrets where id = $1", [kept])).rows[0]!.body;
    const [renewedDead, renewedRowless] = bodyHandles(keptBody);
    assert.ok(renewedDead !== dead && renewedRowless !== rowless, "both of the kept secret's handles are its own");
    assert.deepEqual(await rowOf(renewedDead!), { source_secret: kept, target_page_id: null, label }, "a dead row's renewal keeps its label and stays dead");
    assert.equal(await rowOf(renewedRowless!), undefined, "a page link with no row stays a dead link with none");
    assert.equal((await rowOf(dead))?.source_secret, sent);
    const bodyOf = async (id: string) => bodyHandles((await owner.query<{ body: unknown }>("select body from page_secrets where id = $1", [id])).rows[0]!.body);
    assert.deepEqual(await bodyOf(first), [legacy], "the first of two kept secrets keeps its handle");
    assert.notDeepEqual(await bodyOf(second), [legacy], "and the later one takes its own");
    assert.equal(checkDocument(await dmDocument(t)).ok, true, "the DM's next document saves");
    const counted = await owner.query<{ ok: boolean }>("select text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [t.page]);
    assert.equal(counted.rows[0]?.ok, true);
  });

  test("a document whose two secrets hold one handle is refused with 400 invalid_body and stores nothing, whatever their audiences, while the public body may share a handle with a secret (M4C4-ASTRA-01, M4C4-SOL-02, M4C4-FABLE-6)", async () => {
    const t = await table();
    const target = await insertPage(owner, { campaign: t.campaign, audience: "party", title: canary("Saltmere") });
    const h = randomUUID();
    const [forBree, forParty] = [randomUUID(), randomUUID()];
    const before = await stored(t.page);
    const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [t.page])).rows[0]!.body_rev;
    const two = { type: "doc", content: [secretOf(forBree, said("Bree knows ", h, "Saltmere")), paragraph("Open text."), secretOf(forParty, said("Everyone knows ", h, "Saltmere"))] };
    const refused = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, { baseRev: rev, saveId: randomUUID(), doc: two, newLinks: { [h]: target }, deleted: [] });
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "invalid_body", field: "doc" }]);
    assert.deepEqual(await stored(t.page), before, "nothing stored");
    assert.equal(await rowOf(h), undefined);
    // A page link in one secret and a page link in another are one handle too.
    const links = { type: "doc", content: [secretOf(forBree, { type: "paragraph", content: [{ type: "text", text: "here", marks: [{ type: "pageLink", attrs: { link: h } }] }] }), secretOf(forParty, { type: "paragraph", content: [{ type: "text", text: "there", marks: [{ type: "pageLink", attrs: { link: h } }] }] })] };
    const again = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, { baseRev: rev, saveId: randomUUID(), doc: links, newLinks: { [h]: target }, deleted: [] });
    assert.equal(again.statusCode, 400, again.body);
    // The public body and a secret share one, which the public body owns, so every reader of the secret reads it live.
    await save(t.dm, t.campaign, t.page, { type: "doc", content: [said("Everyone knows ", h, "Saltmere"), secretOf(forBree, said("Bree knows ", h, "Saltmere"))] }, { [h]: target });
    assert.equal((await rowOf(h))?.source_secret, null);
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: forBree }, t.bree));
    for (const who of [t.bree, t.corin, t.viewer]) assert.equal((await page(who, t.campaign, t.page)).links[h]?.pageId, target, `${who.name} reads it live`);
  });

  test("a hidden name's rewrite takes a secret row's sentence from the secret the row names, after a reveal and after a Player leaves, never from another secret holding its handle (M4C4-ASTRA-01, M4C4-OPUS-2, M4C4-FABLE-13)", async () => {
    const t = await table();
    const dana = await member("Dana");
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [t.campaign, dana.id]);
    const title = canary("Saltmere");
    const target = await insertPage(owner, { campaign: t.campaign, audience: "party", title });
    // Two secrets holding one handle, as a save before the rule against it could store them, and its row named for the
    // second, which Bree and Dana read. The first, Corin's alone, stands before it in the document.
    const h = randomUUID();
    const corinOnly = canary("Only Corin knows");
    const forCorin = await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 0, audience: "chosen", readers: [t.corin.id], body: { type: "doc", content: [said(`${corinOnly} `, h, title)] } });
    const forBree = await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 1, place: 1, audience: "chosen", readers: [t.bree.id, dana.id], body: { type: "doc", content: [said("Bree knows ", h, title)] } });
    await owner.query(
      "insert into page_links (source_page_id, id, campaign_id, source_part, source_secret, target_page_id, sentence, sentence_at, sentence_len, sentence_marks, label) values ($1, $2, $3, 'body', $4, $5, $6, 11, $7, '[]', $8)",
      [t.page, h, t.campaign, forBree, target, `Bree knows ${title}.`, title.length, title],
    );
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [t.page]);
    const sentence = async () => (await owner.query<{ sentence: string; source_secret: string }>("select sentence, source_secret from page_links where id = $1", [h])).rows[0]!;
    // Corin's secret revealed to the party, wider than Bree's, then the target's name hidden.
    await revealed(t.dm, t.campaign, t.page, party({ kind: "secret", id: forCorin }));
    const harbor = canary("Harbor");
    assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${target}/properties`, t.dm, { alias: harbor })).statusCode, 200);
    let now = await sentence();
    assert.deepEqual(now, { sentence: `Bree knows ${harbor}.`, source_secret: forBree }, "the row takes its own secret's words, never Corin's");
    // Dana leaves, so Bree's list and Corin's are one reader each, and the name changes again.
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: forCorin }, t.corin));
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [t.campaign, dana.id]);
    const wharf = canary("Wharf");
    assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${target}/properties`, t.dm, { alias: wharf })).statusCode, 200);
    now = await sentence();
    assert.deepEqual(now, { sentence: `Bree knows ${wharf}.`, source_secret: forBree });
    const linkedFrom = (await call("GET", `/api/campaigns/${t.campaign}/pages/${target}/linked-from`, t.bree)).json<{ links: Array<{ sentence: string }> }>();
    assert.ok(linkedFrom.links.every((l) => !l.sentence.includes(corinOnly)), "Bree's Linked from holds nothing of Corin's secret");
  });
  test("a save whose kept secret's renewed handle would take the state past 500 handles is refused with 400 invalid_body and stores nothing, and one that reaches 500 is stored (M4C4-ASTRA-03, M4C4-FABLE-8)", async () => {
    for (const dead of [498, 499]) {
      const t = await table();
      const target = await insertPage(owner, { campaign: t.campaign, audience: "party", title: canary("Saltmere") });
      const h = randomUUID();
      const kept = randomUUID();
      await save(t.dm, t.campaign, t.page, { type: "doc", content: [paragraph("Open text."), secretOf(kept, said("Kept knows ", h, "Saltmere"))] }, { [h]: target });
      // A stale document that leaves the kept secret out, with page links to no page, which stay dead links, and a secret
      // holding the kept one's handle: `dead` + 1 handles sent, one more once the kept secret's is renewed.
      const deadLinks = { type: "paragraph", content: Array.from({ length: dead }, (_, i) => ({ type: "text", text: `w${i} `, marks: [{ type: "pageLink", attrs: { link: randomUUID() } }] })) };
      const doc = { type: "doc", content: [deadLinks, secretOf(randomUUID(), said("Sent knows ", h, "Saltmere"))] };
      const before = await stored(t.page);
      const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [t.page])).rows[0]!.body_rev;
      const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, { baseRev: rev, saveId: randomUUID(), doc, newLinks: {}, deleted: [] });
      if (dead === 499) {
        assert.deepEqual([res.statusCode, res.json()], [400, { error: "invalid_body", field: "doc" }], "501 handles once renewed");
        assert.deepEqual(await stored(t.page), before, "nothing stored");
      } else {
        assert.equal(res.statusCode, 200, res.body);
        const handles = (await owner.query<{ n: number }>("select count(*)::int as n from page_links where source_page_id = $1 and detached_at is null", [t.page])).rows[0]!.n;
        assert.equal(handles, 2, "the shared handle's row and the kept secret's new one, the dead links having none");
      }
    }
  });
});

describe("a page's link sentences, each its own source's, whoever reads them", () => {
  const long = "word ".repeat(30);
  const said = (link: string) => ({ type: "paragraph", content: [{ type: "text", text: long }, { type: "pageMention", attrs: { link, text: "the target" } }, { type: "text", text: ` ${long}` }] });

  /** Every attached row's sentence, marks included, by its handle. */
  async function sentences(page: string): Promise<Map<string, string>> {
    const { rows } = await owner.query<{ id: string; sentence: string; sentence_at: number; sentence_len: number; marks: string | null }>(
      "select id, sentence, sentence_at, sentence_len, sentence_marks::text as marks from page_links where source_page_id = $1 and detached_at is null order by id",
      [page],
    );
    return new Map(rows.map((r) => [r.id, JSON.stringify([r.sentence, r.sentence_at, r.sentence_len, r.marks])]));
  }

  test("a cut sentence names a second mention it holds whole by the title each viewer reads, Bree the real name revealed to her and Corin the alias, while a mention the cut splits keeps its stored label for both (M4C4-SOL-05)", async () => {
    const t = await table();
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "title" }, t.bree));
    const [whole, split] = [await insertPage(owner, { campaign: t.campaign, audience: "party", title: canary("Saltmere") }), await insertPage(owner, { campaign: t.campaign, audience: "party", title: canary("Gull Rock") })];
    const source = await insertPage(owner, { campaign: t.campaign, audience: "party", title: canary("Ledger"), body: { type: "doc", content: [paragraph("Start.")] } });
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [source]);
    const h = { whole: randomUUID(), wholeAlias: randomUUID(), split: randomUUID(), splitAlias: randomUUID() };
    const mention = (link: string, text: string) => ({ type: "pageMention", attrs: { link, text } });
    // The first sentence runs past 256 bytes after both mentions, so it is cut at its end with the alias's mention whole in
    // it. In the second, the alias's mention starts 248 characters on, so the cut at 253 bytes splits it.
    const after = " and on along the harbor road".repeat(12);
    const body = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Mira met " }, mention(h.whole, "Saltmere"), { type: "text", text: " with " }, mention(h.wholeAlias, t.alias), { type: "text", text: after }] },
        { type: "paragraph", content: [{ type: "text", text: "Mira met " }, mention(h.split, "Gull Rock"), { type: "text", text: ` ${"x ".repeat(110)}` }, mention(h.splitAlias, t.alias), { type: "text", text: after }] },
      ],
    };
    const saved = await call("POST", `/api/campaigns/${t.campaign}/pages/${source}/body`, t.dm, { baseRev: 0, saveId: randomUUID(), doc: body, newLinks: { [h.whole]: whole, [h.wholeAlias]: t.page, [h.split]: split, [h.splitAlias]: t.page }, deleted: [] });
    assert.equal(saved.statusCode, 200, saved.body);
    const stored = async (handle: string) => (await owner.query<{ sentence: string; marks: Array<[string, number, number]> | null }>("select sentence, sentence_marks as marks from page_links where id = $1", [handle])).rows[0]!;
    const cut = await stored(h.whole);
    assert.ok(cut.sentence.endsWith("…") && cut.sentence.includes(t.alias), cut.sentence);
    assert.deepEqual(cut.marks, [[h.wholeAlias, cut.sentence.indexOf(t.alias), t.alias.length]], "the cut sentence keeps the whole mention's mark");
    const splitRow = await stored(h.split);
    assert.ok(splitRow.sentence.endsWith("…") && !splitRow.sentence.includes(t.alias) && splitRow.sentence.includes(t.alias.slice(0, 4)), splitRow.sentence);
    assert.deepEqual(splitRow.marks, [], "no mark for a mention the cut splits");
    const sentenceFor = async (who: Who, target: string) => {
      const res = await call("GET", `/api/campaigns/${t.campaign}/pages/${target}/linked-from`, who);
      assert.equal(res.statusCode, 200, res.body);
      const links = res.json<{ links: Array<{ sentence: string }> }>().links;
      assert.equal(links.length, 1);
      return links[0]!.sentence;
    };
    const [bree, corin] = [await sentenceFor(t.bree, whole), await sentenceFor(t.corin, whole)];
    assert.ok(bree.includes(t.realName) && !bree.includes(t.alias), `Bree reads the real name revealed to her: ${bree}`);
    assert.ok(corin.includes(t.alias) && !corin.includes(t.realName), `Corin reads the alias: ${corin}`);
    const [breeSplit, corinSplit] = [await sentenceFor(t.bree, split), await sentenceFor(t.corin, split)];
    assert.equal(breeSplit, corinSplit, "the split mention reads as stored for both");
    assert.ok(!breeSplit.includes(t.realName));
  });

  test("reveals and hides change no sentence, a save after them stores every sentence as it was, past what milestone 3's 128 KiB held, and a hidden name's rewrite stores what a save then would (M4C4-ASTRA-02, M4C4-ASTRA-07)", async () => {
    const t = await table();
    const title = canary("Target");
    const target = await insertPage(owner, { campaign: t.campaign, audience: "party", title });
    const place = await insertPage(owner, { campaign: t.campaign, audience: "party", type: "place", title: "Saltmere" });
    // In document order: a secret only the DMs read, one for the party, one for Bree, another only the DMs read, each
    // with 115 sentences cut to 256 bytes, more than the page's old 128 KiB held whole, and a public sentence.
    const [first, forParty, forBree, last] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const handles = Array.from({ length: 460 }, () => randomUUID());
    const open = randomUUID();
    const secretOf = (id: string, i: number) => ({ type: "secret", attrs: { id }, content: handles.slice(i * 115, (i + 1) * 115).map(said) });
    const doc = { type: "doc", content: [paragraph("Open text."), secretOf(first, 0), secretOf(forParty, 1), secretOf(forBree, 2), secretOf(last, 3), { type: "paragraph", content: [{ type: "text", text: "The guards answer to " }, { type: "pageMention", attrs: { link: open, text: "the target" } }, { type: "text", text: "." }] }] };
    const save = async (newLinks: Record<string, string> = {}) => {
      const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [t.page])).rows[0]!.body_rev;
      const saved = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, { baseRev: rev, saveId: randomUUID(), doc, newLinks, deleted: [] });
      assert.equal(saved.statusCode, 200, saved.body);
    };
    await save(Object.fromEntries([...handles, open].map((h) => [h, target])));
    const located = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { location: [{ pageId: place }] } });
    assert.equal(located.statusCode, 200, located.body);
    const start = await sentences(t.page);
    const rows = (await owner.query<{ sentence: string; source_part: string }>("select sentence, source_part from page_links where source_page_id = $1 and detached_at is null", [t.page])).rows;
    assert.equal(rows.length, 462);
    for (const r of rows) {
      assert.ok(Buffer.byteLength(r.sentence) <= SENTENCE_MAX_BYTES, `${Buffer.byteLength(r.sentence)} bytes`);
      if (r.source_part === "body" && r.sentence !== `The guards answer to ${title}.`) assert.ok(r.sentence.includes(`word ${title} word`), "each keeps words around its own link");
    }
    assert.ok(rows.some((r) => r.sentence === "Location: Saltmere"), "the value only the DMs read keeps its whole sentence");
    // Each reveal and hide, of a secret or a value, rewrites no sentence and moves no counted byte.
    const bytesOf = async () => (await owner.query<{ text_bytes: number }>("select text_bytes from pages where id = $1", [t.page])).rows[0]!.text_bytes;
    const counted = await bytesOf();
    await revealed(t.dm, t.campaign, t.page, party({ kind: "secret", id: forParty }));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: forBree }, t.bree));
    await revealed(t.dm, t.campaign, t.page, party({ kind: "field", key: "location" }));
    assert.deepEqual(await sentences(t.page), start, "the reveals rewrote nothing");
    // A save after the reveals, which once charged the party's value after the secrets only the DMs read, stores each
    // sentence as it was (M4C4-ASTRA-07, M4C4-OPUS-1, M4C4-FABLE-3, M4C4-SOL-04).
    await save();
    assert.deepEqual(await sentences(t.page), start, "a save after the reveals stores every sentence as it was");
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: last }, t.bree));
    await revealed(t.dm, t.campaign, t.page, only({ kind: "secret", id: forParty }));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: first }, t.corin));
    await save();
    assert.deepEqual(await sentences(t.page), start, "nor after lists that do not nest, Bree's and Corin's");
    assert.equal(await bytesOf(), counted);
    const linkedFrom = (await call("GET", `/api/campaigns/${t.campaign}/pages/${target}/linked-from`, t.bree)).json<{ links: Array<{ sentence: string }> }>();
    assert.ok(linkedFrom.links.every((l) => l.sentence === `The guards answer to ${title}.` || l.sentence.includes(`word ${title} word`)), "Bree's Linked from shows each sentence with its words around it");
    // An alias on the target rewrites every sentence of the page from its own source, as a save then stores it (D-261206-43).
    const aliased = await call("POST", `/api/campaigns/${t.campaign}/pages/${target}/properties`, t.dm, { alias: canary("Harbor") });
    assert.equal(aliased.statusCode, 200, aliased.body);
    const rewritten = await sentences(t.page);
    assert.notDeepEqual(rewritten, start, "the labels changed");
    await save();
    assert.deepEqual(await sentences(t.page), rewritten, "a save stores what the rewrite stored");
    const same = await owner.query<{ ok: boolean }>("select text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [t.page]);
    assert.equal(same.rows[0]?.ok, true, "the page counts its sentences as they are");
  });
});

describe("a write's content time, taken once after its page's lock (M4C4-SOL-03)", () => {
  const secretNode = (id: string, text: string) => ({ type: "secret", attrs: { id }, content: [paragraph(text)] });
  const doc = (open: string, ...secrets: unknown[]) => ({ type: "doc", content: [paragraph(open), ...secrets] });
  const body = async (t: { campaign: string; page: string }, d: unknown, deleted: string[] = []) => {
    const rev = (await owner.query<{ body_rev: number }>("select body_rev from pages where id = $1", [t.page])).rows[0]!.body_rev;
    return { baseRev: rev, saveId: randomUUID(), doc: d, deleted };
  };
  const ok = (res: LightMyRequestResponse) => assert.equal(res.statusCode, 200, res.body);

  test("a save that waited for another write of its page stamps its body, its secrets, a new secret and a swapped pair after that write", async () => {
    const t = await table();
    const second = await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 1, place: 1, body: { type: "doc", content: [paragraph("Second.")] } });
    ok(await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, await body(t, doc("Open text.", secretNode(t.secret, t.words), secretNode(second, "Second.")))));
    const added = randomUUID();
    const sent = await body(t, doc("Open text, changed.", secretNode(second, "Second."), secretNode(t.secret, `${t.words} Changed.`), secretNode(added, "New.")));
    const { held, answer } = await behindPage(owner, t.page, () => call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, sent));
    ok(answer);
    const past = await contentTimesPast(owner, t.page, held);
    assert.equal(past.page, true, "the body's time");
    assert.equal(past[`secret ${t.secret}`], true, "a changed secret's time");
    assert.equal(past[`secret ${added}`], true, "a new secret's time");
    assert.equal(past[`secret ${second}`], false, "a secret the save left as it was keeps its time");
    const swapped = Object.keys(past).filter((k) => k.startsWith("order "));
    assert.equal(swapped.length, 1, "the swapped pair is stamped");
    assert.equal(past[swapped[0]!], true, "the swapped pair's time");
  });

  test("a save that waited deletes a party secret and one Bree read, stamping her, the DMs and the party's page after that write", async () => {
    const t = await table();
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "secret", id: t.secret }, t.bree));
    const all = await insertSecret(owner, { campaign: t.campaign, page: t.page, at: 1, place: 1, audience: "party", body: { type: "doc", content: [paragraph("Seen by all.")] } });
    ok(await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, await body(t, doc("Open text.", secretNode(t.secret, t.words), secretNode(all, "Seen by all.")))));
    const sent = await body(t, doc("Open text."), [t.secret, all]);
    const { held, answer } = await behindPage(owner, t.page, () => call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/body`, t.dm, sent));
    ok(answer);
    const past = await contentTimesPast(owner, t.page, held);
    assert.equal(past["stamp dms"], true, "the DMs' stamp");
    assert.equal(past[`stamp ${t.bree.id}`], true, "Bree's stamp");
    assert.equal(past.page, true, "the party read a deleted secret, so the page's own time moves, past the write it waited for");
  });

  test("a properties write that waited stamps the page, a field, a true value and the real name after that write", async () => {
    const t = await table();
    const fields = await behindPage(owner, t.page, () => call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { fields: { status: "missing" }, trueValues: { status: "alive" } }));
    ok(fields.answer);
    const past = await contentTimesPast(owner, t.page, fields.held);
    assert.equal(past.page, true, "the page's time");
    assert.equal(past["field status"], true, "the field's time");
    assert.equal(past["value status"], true, "the true value's time");
    const renamed = await behindPage(owner, t.page, () => call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { title: `${t.realName} the Second`, sawAlias: true }));
    ok(renamed.answer);
    assert.equal((await contentTimesPast(owner, t.page, renamed.held))["value title"], true, "the real name's time");
  });

  test("Remove of a revealed value, after waiting, stamps its readers after the write it waited for, and Change type moves the page's own time past it and stamps no one (B4-FABLE-15)", async () => {
    const t = await table();
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.bree));
    const removed = await behindPage(owner, t.page, () => call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: null } }));
    ok(removed.answer);
    const past = await contentTimesPast(owner, t.page, removed.held);
    assert.equal(past["stamp dms"], true, "the DMs' stamp");
    assert.equal(past[`stamp ${t.bree.id}`], true, "Bree's stamp");
    ok(await call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/properties`, t.dm, { trueValues: { status: "dead" } }));
    await revealed(t.dm, t.campaign, t.page, chosen({ kind: "field", key: "status" }, t.corin));
    const typed = await behindPage(owner, t.page, () => call("POST", `/api/campaigns/${t.campaign}/pages/${t.page}/type`, t.dm, { type: "lore" }));
    ok(typed.answer);
    const after = await contentTimesPast(owner, t.page, typed.held);
    assert.equal(after.page, true, "the new type's time, which every reader's takes");
    assert.equal(after["stamp dms"], false, "the DMs' stamp stays as Remove left it");
    assert.equal(after[`stamp ${t.corin.id}`], undefined, "Corin has no stamp");
  });
});
