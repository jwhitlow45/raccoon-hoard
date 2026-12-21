import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { checkDocument } from "#shared/editor/check.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { withScope, type Scope } from "../campaigns/scope.ts";
import { FreeDisk } from "../disk.ts";
import { insertAccount, insertImage, insertPage, insertSecret, insertUse, latch, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { saveBody } from "./body.ts";
import type { PageDeps } from "./pages.ts";

/**
 * A save that deletes a secret, raced on two connections as the app's role
 * against another page's save (docs/design/m4-audiences.md, section 5.9,
 * docs/design/m4b-images.md, section 6, rule 1): the deleted secret's
 * images are locked in ID order with the rest before its deletion's
 * cascade drops its uses, whose trigger takes the image rows. Locked any
 * later, the cascade would take an image out of ID order while holding a
 * larger one, and a save of another page that locks both in order would
 * meet it in a cycle.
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

const DEPS: PageDeps = {
  limits: null as unknown as SlowLimits,
  config: { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 268_435_456, PAGE_BYTES_PER_PLAYER: 2_097_152 },
  disk: new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n })),
};

/** What a test left open when it failed, ended after it, so no transaction outlives its test. */
const pending: Array<Promise<unknown>> = [];
const finishers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const finish of finishers.splice(0)) await finish().catch(() => undefined);
  await Promise.allSettled(pending.splice(0));
});

/** Resolves with the lock kind the backend `pid` waits on, or fails after 10 seconds. */
async function waitingOn(pid: number): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await owner.query<{ type: string | null; event: string | null }>("select wait_event_type as type, wait_event as event from pg_stat_activity where pid = $1", [pid]);
    if (rows[0]?.type === "Lock" && rows[0].event) return rows[0].event;
    if (Date.now() > deadline) throw new Error(`backend ${pid} never waited on a lock: ${JSON.stringify(rows[0] ?? null)}`);
    await delay(20);
  }
}

/** A save through `saveBody()` in its own scoped transaction, whose backend a test can watch wait. */
function saving(scope: Scope & { account: string; campaign: string }, page: string, baseRev: number, doc: unknown, deleted: string[] = []): { pid: Promise<number>; result: Promise<number> } {
  const checked = checkDocument(doc);
  assert.ok(checked.ok);
  const known = latch();
  let pid = 0;
  const result = withScope(app, scope, async (tx) => {
    pid = (await tx.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
    known.open();
    return saveBody(tx, DEPS, scope, page, { baseRev, saveId: randomUUID(), body: checked.body, secrets: checked.secrets, newLinks: {}, deleted });
  });
  pending.push(result.catch(() => undefined));
  return { pid: known.wait.then(() => pid), result };
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const image = (asset: string) => ({ type: "image", attrs: { asset, alt: "" } });

test("a save of page A that deletes a secret using image X and adds Y, racing a save of page B that adds X and drops Y, both commit: A locks X with Y before the deletion's cascade takes X, so B waits holding neither", async () => {
  const [dm, dm2] = [await insertAccount(owner), await insertAccount(owner)];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Locks', $2)", [campaign, dm]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'dm')", [campaign, dm, dm2]);
  // X before Y in ID order, as the locks take them, so a cascade that took X after Y would take it out of order.
  const [x, y] = [randomUUID(), randomUUID()].sort() as [string, string];
  await insertImage(owner, { campaign, id: x });
  await insertImage(owner, { campaign, id: y });
  const a = await insertPage(owner, { campaign, body: { type: "doc", content: [paragraph("A")] } });
  const b = await insertPage(owner, { campaign, body: { type: "doc", content: [paragraph("B"), image(y)] } });
  const s = await insertSecret(owner, { campaign, page: a, body: { type: "doc", content: [image(x)] } });
  await insertUse(owner, campaign, a, x, s);
  await insertUse(owner, campaign, b, y);
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1", [campaign]);

  // A row lock on the secret holds A's save at its deletion, after it locked its images and before the cascade runs.
  const blocker = await owner.connect();
  let open = true;
  const finish = async () => {
    if (!open) return;
    open = false;
    try {
      await blocker.query("rollback");
    } finally {
      blocker.release();
    }
  };
  finishers.push(finish);
  await blocker.query("begin");
  await blocker.query("select 1 from page_secrets where id = $1 for key share", [s]);

  const saveA = saving({ account: dm, campaign }, a, 0, { type: "doc", content: [paragraph("A"), image(y)] }, [s]);
  assert.equal(await waitingOn(await saveA.pid), "transactionid", "A waits at the secret's deletion");
  const saveB = saving({ account: dm2, campaign }, b, 0, { type: "doc", content: [paragraph("B"), image(x)] });
  assert.equal(await waitingOn(await saveB.pid), "transactionid", "B waits at the images A locked");
  await finish();
  assert.equal(await saveA.result, 1);
  assert.equal(await saveB.result, 1);

  assert.equal((await owner.query("select 1 from page_secrets where id = $1", [s])).rowCount, 0, "the secret is deleted");
  const uses = (await owner.query<{ page_id: string; source_secret: string | null; asset_id: string }>("select page_id, source_secret, asset_id from asset_uses where campaign_id = $1 order by page_id", [campaign])).rows;
  assert.deepEqual(
    uses.map((u) => [u.page_id, u.source_secret, u.asset_id]),
    [
      [a, null, y],
      [b, null, x],
    ].sort((p, q) => (p[0]! < q[0]! ? -1 : 1)),
  );
  assert.deepEqual((await owner.query("select id, uses from assets where id = any($1) order by id", [[x, y]])).rows, [
    { id: x, uses: 1 },
    { id: y, uses: 1 },
  ]);
});
