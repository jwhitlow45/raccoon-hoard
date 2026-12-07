import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { PropertiesBody } from "#shared/pages.ts";
import { HttpError } from "../auth/http.ts";
import { SlowLimits } from "../auth/ratelimit.ts";
import { withScope } from "../campaigns/scope.ts";
import { FreeDisk } from "../disk.ts";
import { insertAccount, insertPage, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { createPage, setProperties, type PageDeps } from "./pages.ts";

/**
 * The caps and byte budgets by who writes a page, not by who reads it
 * (docs/design/m4-audiences.md, section 7, D-261206-8 and D-261206-30), as
 * `createPage()` and the writes that end in `storeBytes()` run them as the
 * app's role: the DMs' cap and budget count a page with no owner whatever
 * its audience, and a Player who reads shared pages counts only their own.
 * Pages are seeded as the owner, shared as milestone 4's route would leave
 * them.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url, max: 4 });
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

/** Small caps and budgets, so a test reaches each with a few rows. */
function deps(config: Partial<PageDeps["config"]> = {}): PageDeps {
  return {
    limits: new SlowLimits(app),
    config: { PAGES_PER_CAMPAIGN: 3, PAGES_PER_PLAYER: 2, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 1_000_000, PAGE_BYTES_PER_PLAYER: 1_000, ...config },
    disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
  };
}

const LOG = { info: () => undefined };

/** A campaign with a DM and two Players, made as the owner. */
async function world(): Promise<{ campaign: string; dm: string; player: string; other: string }> {
  const [dm, player, other] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player'), ($1, $4, 'player')", [campaign, dm, player, other]);
  return { campaign, dm, player, other };
}

/** How a page creation as `account` ends: the new page's audience, or the refusal's code and body. */
async function made(campaign: string, account: string, config: Partial<PageDeps["config"]> = {}): Promise<string | { code: string; extra: unknown }> {
  const actor = { account, campaign };
  return withScope(app, actor, (tx) => createPage(tx, deps(config), actor, { type: "person", title: "New" }, LOG)).then(
    (page) => page.audience,
    (err: unknown) => {
      if (err instanceof HttpError) return { code: err.code, extra: err.extra };
      throw err;
    },
  );
}

describe("caps by who writes a page (D-261206-8)", () => {
  test("the DMs' cap counts every page with no owner, shared with the party or chosen Players, in the trash or not", async () => {
    const w = await world();
    await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "party" });
    await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "chosen", readers: [w.player], trashedAt: new Date() });
    assert.equal(await made(w.campaign, w.dm), "dms", "two shared pages and the new one make three");
    assert.deepEqual(await made(w.campaign, w.dm), { code: "page_limit", extra: { max: 3, cap: "campaign" } });
    await owner.query("update pages set audience = 'dms', readers = '{}' where campaign_id = $1", [w.campaign]);
    assert.deepEqual(await made(w.campaign, w.dm), { code: "page_limit", extra: { max: 3, cap: "campaign" } }, "the same once they are hidden again");
  });

  test("a Player who reads shared pages counts only their own toward their cap (D-261206-30)", async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: i === 0 ? "party" : "chosen", readers: i === 0 ? undefined : [w.player] });
    await insertPage(owner, { campaign: w.campaign, owner: w.other });
    assert.equal(await made(w.campaign, w.player), "author");
    assert.equal(await made(w.campaign, w.player), "author");
    assert.deepEqual(await made(w.campaign, w.player), { code: "page_limit", extra: { max: 2, cap: "player" } });
  });
});

describe("byte budgets by who writes a page (D-261206-8)", () => {
  test("a write that grows a shared page counts against the DMs' budget, never a Player's, and refuses only past the DMs' own", async () => {
    const w = await world();
    const actor = { account: w.dm, campaign: w.campaign };
    // The DMs' pages hold more than a Player's budget, and far less than the DMs'.
    await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, textBytes: 5_000 });
    const shared = [await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "party" }), await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "chosen", readers: [w.player] })];
    const write = (page: string, status: string, config: Partial<PageDeps["config"]> = {}) =>
      withScope(app, actor, (tx) => setProperties(tx, deps(config), actor, page, PropertiesBody.parse({ fields: { status } }))).then(
        () => null,
        (err: unknown) => {
          if (err instanceof HttpError) return { code: err.code, extra: err.extra };
          throw err;
        },
      );
    for (const page of shared) assert.equal(await write(page, "alive"), null, page);
    const bytes = async () => (await owner.query<{ owner_id: string | null; bytes: string }>("select owner_id, bytes from page_bytes where campaign_id = $1", [w.campaign])).rows.map((r) => [r.owner_id, Number(r.bytes)]);
    const counted = await bytes();
    assert.equal(counted.length, 1, "one row, the DMs'");
    assert.equal(counted[0]?.[0], null);
    assert.ok(Number(counted[0]?.[1]) > 5_000);
    assert.deepEqual(await write(shared[0]!, "missing", { PAGE_BYTES_DMS: 5_000 }), { code: "page_space", extra: { max: 5_000, cap: "campaign" } }, "the DMs' budget, full");
    assert.equal(await write(shared[0]!, "dead", { PAGE_BYTES_DMS: 5_000 }), null, "a write that shrinks the page passes");
  });
});
