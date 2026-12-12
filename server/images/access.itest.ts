import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { withTx } from "../auth/tx.ts";
import { withScope, type Scope } from "../campaigns/scope.ts";
import { insertAccount, insertImage, insertPage, insertUse, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, SMALL_IMAGE_BYTES, testPool } from "../itesting.ts";
import { deleteForGood } from "../pages/trash.ts";
import { PIPELINE } from "./budget.ts";

/**
 * Who reads and writes which image, as the app's role
 * (docs/design/m4b-images.md, sections 1, 2, 5.9 and 5.10, and section 12's
 * Image access row): Appendix A's run on Postgres 17 as tests, and the
 * writes each role is refused. A DM's and a Player's uses of their own
 * budget's images go in, a use across budgets, campaigns or a page its
 * writer does not write is refused by the policy whatever a route checked,
 * and a Viewer, a reader who does not write, and an archived campaign's
 * members make nothing. Campaigns, members and pages are seeded as the
 * owner, and so are the images a test needs before any write of its own.
 * Grown to covers (docs/design/m4b-covers.md, section 2, Appendix C and
 * section 12's Image access row): a cover is a use of part `cover`, so the
 * same policies and I admit it, its point and its description to its
 * page's readers alone, and refuse it across budgets and to anyone who
 * does not write its page, and the grant refuses every update of one.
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

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();

/** One campaign as Appendix A's run had it, grown: DMs Bree and Dana, Player Corin with an only-me page, Player Edda with none, and Viewer Finn. */
type World = { campaign: string; dm: string; dm2: string; player: string; bare: string; viewer: string; dmPage: string; playerPage: string; link: Buffer };

async function world(): Promise<World> {
  const account = (displayName: string) => insertAccount(owner, { displayName });
  const [dm, dm2, player, bare, viewer] = [await account("Bree"), await account("Dana"), await account("Corin"), await account("Edda"), await account("Finn")];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'One', $2)", [campaign, dm]);
  await owner.query(
    "insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'dm'), ($1, $4, 'player'), ($1, $5, 'player'), ($1, $6, 'viewer')",
    [campaign, dm, dm2, player, bare, viewer],
  );
  const dmPage = await insertPage(owner, { campaign, createdBy: dm, title: "Saltmere" });
  const playerPage = await insertPage(owner, { campaign, owner: player, title: "Corin's notes" });
  const link = randomBytes(32);
  await owner.query(
    "insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at) values ($1, $2, $3, 'player', $4, 50, now() + interval '7 days')",
    [randomUUID(), campaign, dm, sha256(link)],
  );
  return { campaign, dm, dm2, player, bare, viewer, dmPage, playerPage, link };
}

/** `fn` as the app's role in `scope`, committed, or with `preview` set for the transaction after the scope. */
async function as<T>(scope: Scope, fn: (tx: pg.PoolClient) => Promise<T>, preview?: string): Promise<T> {
  return withScope(app, scope, async (tx) => {
    if (preview !== undefined) await tx.query("select set_config('hoard.preview', $1, true)", [preview]);
    return fn(tx);
  });
}

/** How one statement ended, in a savepoint so a refusal leaves the transaction usable: the rows it touched, or the refusal. */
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

/** An image's insert as the app's role, as an upload's commit makes it, in the caller's transaction. */
function addImage(tx: pg.ClientBase, campaign: string, ownerId: string | null, createdBy: string, id: string = randomUUID()): Promise<number | string> {
  return attempt(
    tx,
    "insert into assets (campaign_id, id, owner_id, sha256, pipeline, width, height, phone, still, bytes, created_by) values ($1, $2, $3, $4, 1, 1024, 768, true, false, $5, $6)",
    [campaign, id, ownerId, randomBytes(32), SMALL_IMAGE_BYTES, createdBy],
  );
}

function addUse(tx: pg.ClientBase, campaign: string, page: string, image: string): Promise<number | string> {
  return attempt(tx, "insert into asset_uses (campaign_id, page_id, asset_id) values ($1, $2, $3)", [campaign, page, image]);
}

/** A page's cover as the cover route writes it, its point in ten-thousandths, in the caller's transaction. */
function addCover(tx: pg.ClientBase, campaign: string, page: string, image: string, x = 5000, y = 5000, description = ""): Promise<number | string> {
  return attempt(tx, "insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, $4, $5, $6)", [
    campaign,
    page,
    image,
    x,
    y,
    description,
  ]);
}

const ids = async (tx: pg.ClientBase, sql: string, values: unknown[] = []) => (await tx.query<{ id: string }>(sql, values)).rows.map((r) => r.id).sort();
const sorted = (list: string[]) => [...list].sort();
const counted = async (page: string) => (await owner.query<{ n: number }>("select hoard_page_bytes($1) as n", [page])).rows[0]!.n;
const usesOf = async (image: string) => (await owner.query<{ uses: number; unused: boolean }>("select uses, unused_since is not null as unused from assets where id = $1", [image])).rows[0];

describe("Appendix A's run, as the app's role", () => {
  test("a DM's use of a DMs' image on a DM page and a Player's of her own image on her own page go in, each counting one use and 128 bytes of its page, and the uses across budgets and the DM's image in the Player's budget are refused", async () => {
    const w = await world();
    const [dmsImage, playerImage] = [randomUUID(), randomUUID()];
    const [dmBefore, playerBefore] = [await counted(w.dmPage), await counted(w.playerPage)];
    await as({ account: w.dm, campaign: w.campaign }, async (tx) => {
      assert.equal(await addImage(tx, w.campaign, null, w.dm, dmsImage), 1);
      assert.equal(await addUse(tx, w.campaign, w.dmPage, dmsImage), 1);
    });
    await as({ account: w.player, campaign: w.campaign }, async (tx) => {
      assert.equal(await addImage(tx, w.campaign, w.player, w.player, playerImage), 1);
      assert.equal(await addUse(tx, w.campaign, w.playerPage, playerImage), 1);
    });
    assert.deepEqual([await usesOf(dmsImage), await usesOf(playerImage)], [{ uses: 1, unused: false }, { uses: 1, unused: false }]);
    assert.deepEqual([await counted(w.dmPage), await counted(w.playerPage)], [dmBefore + 128, playerBefore + 128]);

    await as({ account: w.player, campaign: w.campaign }, async (tx) => {
      assert.equal(await addUse(tx, w.campaign, w.playerPage, dmsImage), "refused", "the DMs' image on the Player's own page");
    });
    await as({ account: w.dm, campaign: w.campaign }, async (tx) => {
      assert.equal(await addUse(tx, w.campaign, w.dmPage, playerImage), "refused", "the Player's image on a DM page");
      assert.equal(await addImage(tx, w.campaign, w.player, w.dm), "refused", "an image in the Player's budget, by the DM");
      assert.equal(await addImage(tx, w.campaign, w.player, w.player), "refused", "or in the Player's name");
    });
    assert.deepEqual((await owner.query("select page_id, asset_id from asset_uses where campaign_id = $1 order by 1", [w.campaign])).rows.length, 2, "nothing else went in");
  });

  test("hoard_image_in_budget() answers the Player true for her own image as her own and false for the rest, and hoard_lock_images() locks only an image of the caller's own budget", async () => {
    const w = await world();
    const dmsImage = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    const playerImage = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    const inBudget = (tx: pg.ClientBase, image: string, pageOwner: string | null) => tx.query<{ yes: boolean }>("select hoard_image_in_budget($1, $2) as yes", [image, pageOwner]).then((r) => r.rows[0]!.yes);
    await as({ account: w.player, campaign: w.campaign }, async (tx) => {
      assert.deepEqual(
        [await inBudget(tx, playerImage, w.player), await inBudget(tx, dmsImage, null), await inBudget(tx, playerImage, null), await inBudget(tx, dmsImage, w.player)],
        [true, false, false, false],
      );
    });
    for (const [account, mine] of [
      [w.player, playerImage],
      [w.dm, dmsImage],
    ] as const) {
      const locked = await as({ account, campaign: w.campaign }, async (tx) => {
        await tx.query("select hoard_lock_images($1::uuid[])", [[dmsImage, playerImage]]);
        // Another connection finds the caller's own image locked and the other free.
        const free = await owner.connect();
        try {
          await free.query("begin");
          const held: string[] = [];
          for (const image of [dmsImage, playerImage]) {
            const outcome = await free.query("savepoint s").then(() => free.query("select 1 from assets where id = $1 for no key update nowait", [image])).then(
              () => free.query("release savepoint s").then(() => false),
              (err: { code?: string }) => free.query("rollback to savepoint s").then(() => err.code === "55P03"),
            );
            if (outcome) held.push(image);
          }
          await free.query("rollback");
          return held;
        } finally {
          free.release();
        }
      });
      assert.deepEqual(locked, [mine], account === w.dm ? "the DM's" : "the Player's");
    }
  });

  test("the Player reads only her own image and budget until the DM page that uses the DMs' image is shared with the party, then both images, and a Viewer and the other Player read the shared one alone", async () => {
    const w = await world();
    const dmsImage = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    const playerImage = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    await insertUse(owner, w.campaign, w.dmPage, dmsImage);
    await insertUse(owner, w.campaign, w.playerPage, playerImage);
    const reads = (account: string) =>
      as({ account, campaign: w.campaign }, async (tx) => ({
        images: await ids(tx, "select id from assets"),
        uses: await ids(tx, "select asset_id as id from asset_uses"),
        budgets: (await tx.query<{ owner_id: string | null }>("select owner_id from image_bytes")).rows.map((r) => r.owner_id),
      }));
    assert.deepEqual(await reads(w.player), { images: [playerImage], uses: [playerImage], budgets: [w.player] });
    assert.deepEqual(await reads(w.dm), { images: [dmsImage], uses: [dmsImage], budgets: [null] }, "a DM reads the DMs' budget and no member's own");
    assert.deepEqual(await reads(w.viewer), { images: [], uses: [], budgets: [] });
    await owner.query("update pages set audience = 'party' where id = $1", [w.dmPage]);
    assert.deepEqual(await reads(w.player), { images: sorted([dmsImage, playerImage]), uses: sorted([dmsImage, playerImage]), budgets: [w.player] });
    assert.deepEqual(await reads(w.viewer), { images: [dmsImage], uses: [dmsImage], budgets: [] });
    assert.deepEqual(await reads(w.bare), { images: [dmsImage], uses: [dmsImage], budgets: [] });
    // In the trash a shared page's images leave its readers, while its DMs still read them.
    await owner.query("update pages set trashed_at = now() where id = $1", [w.dmPage]);
    assert.deepEqual((await reads(w.player)).images, [playerImage]);
    assert.deepEqual((await reads(w.dm2)).images, [dmsImage]);
  });

  test("Delete now of the DM page leaves its image unused, and 49 hours on hoard_purge_due() names the campaign, the sweep deletes the image with no scope and answers its files and bytes, and the queue empties once they move", async () => {
    const w = await world();
    const image = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    await insertUse(owner, w.campaign, w.dmPage, image);
    await owner.query("update pages set trashed_at = now() where id = $1", [w.dmPage]);
    const actor = { account: w.dm, campaign: w.campaign };
    await withScope(app, actor, (tx) => deleteForGood(tx, actor, w.dmPage));
    assert.deepEqual(await usesOf(image), { uses: 0, unused: true }, "its last use went with the page");
    const due = async () => (await app.query<{ id: string }>("select c as id from hoard_purge_due() as c")).rows.some((r) => r.id === w.campaign);
    assert.equal(await due(), false, "not before 48 hours");
    await owner.query("update assets set unused_since = now() - interval '49 hours' where id = $1", [image]);
    assert.equal(await due(), true);
    const swept = await withTx(app, (tx) => tx.query("select * from hoard_sweep_images($1)", [w.campaign]));
    assert.deepEqual(swept.rows, [{ image_id: image, pipeline: PIPELINE, phone: true, bytes: SMALL_IMAGE_BYTES }]);
    assert.deepEqual((await owner.query("select bytes from image_bytes where campaign_id = $1", [w.campaign])).rows, [{ bytes: "0" }], "its bytes left the DMs' budget");
    const queued = await withTx(app, (tx) => tx.query("select * from hoard_files_gone($1)", [w.campaign]));
    assert.deepEqual(queued.rows, [{ image_id: image, pipeline: PIPELINE, phone: true }]);
    assert.equal(await due(), true, "files to move keep it due");
    await withTx(app, (tx) => tx.query("select hoard_files_moved($1, $2::uuid[])", [w.campaign, [image]]));
    assert.equal(await due(), false);
  });

  test("a Player who leaves and whose seat is freed loses her page and her image in one purge, which queues its files and drops her budget's row, and a deleted campaign leaves one row for its folder", async () => {
    const w = await world();
    const image = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    await insertUse(owner, w.campaign, w.playerPage, image);
    await as({ account: w.player, campaign: w.campaign }, (tx) => tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, w.player]));
    assert.equal((await owner.query("select 1 from assets where id = $1", [image])).rowCount, 1, "a departure keeps its images for a rejoin");
    assert.deepEqual(await as({ account: w.player, campaign: w.campaign }, (tx) => ids(tx, "select id from assets")), [], "while she, no member now, reads none of them");
    // The departure is the DM's to free by its ID, which Members' held seats give, but not to read, so the owner reads it.
    const departure = (await owner.query<{ id: string }>("select id from page_owner_departures where campaign_id = $1 and account_id = $2", [w.campaign, w.player])).rows[0]!.id;
    const freed = await as({ account: w.dm, campaign: w.campaign }, async (tx) => (await tx.query<{ freed: string | null }>("select hoard_free_seat($1) as freed", [departure])).rows[0]!.freed);
    assert.equal(freed, w.player);
    await withTx(app, (tx) => tx.query("select * from hoard_purge_campaign($1)", [w.campaign]));
    assert.equal((await owner.query("select 1 from pages where id = $1", [w.playerPage])).rowCount, 0);
    assert.equal((await owner.query("select 1 from assets where id = $1", [image])).rowCount, 0, "and her image in the same purge");
    assert.deepEqual((await owner.query("select id from image_files_gone where campaign_id = $1", [w.campaign])).rows, [{ id: image }]);
    assert.deepEqual((await owner.query("select owner_id from image_bytes where campaign_id = $1", [w.campaign])).rows, [], "her budget's row at 0 goes too");
    await owner.query("delete from campaigns where id = $1", [w.campaign]);
    assert.deepEqual((await owner.query("select id from image_files_gone where campaign_id = $1", [w.campaign])).rows, [{ id: null }]);
  });

  test("a purge keeps a departed Player's images while her 30 days run, and a rejoin before a freed seat's purge deletes them with her pages", async () => {
    const w = await world();
    const image = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    await insertUse(owner, w.campaign, w.playerPage, image);
    await as({ account: w.player, campaign: w.campaign }, (tx) => tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, w.player]));
    await withTx(app, (tx) => tx.query("select * from hoard_purge_campaign($1)", [w.campaign]));
    assert.equal((await owner.query("select 1 from assets where id = $1", [image])).rowCount, 1, "a departure not freed keeps them");
    await owner.query("update page_owner_departures set freed_at = now() where campaign_id = $1", [w.campaign]);
    const joined = await withScope(app, { account: w.player }, async (tx) => (await tx.query("select * from hoard_redeem_invite($1, false, $2, 50)", [sha256(w.link), w.campaign])).rows);
    assert.equal(joined.length, 1);
    assert.equal((await owner.query("select 1 from assets where id = $1", [image])).rowCount, 0, "the rejoin deleted her image");
    assert.deepEqual((await owner.query("select id from image_files_gone where campaign_id = $1", [w.campaign])).rows, [{ id: image }]);
    assert.deepEqual(await as({ account: w.player, campaign: w.campaign }, (tx) => ids(tx, "select id from assets")), [], "so she reads none of them");
  });

  test("a Player who leaves and rejoins before her seat is freed finds her images as she left them, and reads them again", async () => {
    const w = await world();
    const image = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    await insertUse(owner, w.campaign, w.playerPage, image);
    await as({ account: w.player, campaign: w.campaign }, (tx) => tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, w.player]));
    const joined = await withScope(app, { account: w.player }, async (tx) => (await tx.query("select * from hoard_redeem_invite($1, false, $2, 50)", [sha256(w.link), w.campaign])).rows);
    assert.equal(joined.length, 1);
    assert.deepEqual(await usesOf(image), { uses: 1, unused: false }, "the join kept her image and its use");
    assert.deepEqual(await as({ account: w.player, campaign: w.campaign }, (tx) => ids(tx, "select id from assets")), [image]);
    assert.equal((await owner.query("select 1 from image_files_gone where campaign_id = $1", [w.campaign])).rowCount, 0, "and queued no file");
  });

  test("deleting an account deletes its own images and queues their files, keeps the DMs' images it made with no maker, and hoard_named_campaigns() names a campaign whose images alone name it", async () => {
    const w = await world();
    const own = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    const made = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm2 });
    // Dana made a DM image and left, and her departure is gone, so only the image names her here.
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, w.dm2]);
    await owner.query("delete from page_owner_departures where campaign_id = $1", [w.campaign]);
    const named = (account: string) => withScope(app, { account }, async (tx) => ids(tx, "select c as id from hoard_named_campaigns($1) c", [account]));
    assert.deepEqual(await named(w.dm2), [w.campaign]);
    assert.deepEqual(await withScope(app, { account: w.dm }, async (tx) => ids(tx, "select c as id from hoard_named_campaigns($1) c", [w.dm2])), [], "and to no one else");
    await owner.query("delete from users where id = $1", [w.dm2]);
    assert.deepEqual((await owner.query("select created_by from assets where id = $1", [made])).rows, [{ created_by: null }]);
    await owner.query("delete from users where id = $1", [w.player]);
    assert.equal((await owner.query("select 1 from assets where id = $1", [own])).rowCount, 0);
    assert.deepEqual((await owner.query("select id from image_files_gone where campaign_id = $1", [w.campaign])).rows, [{ id: own }]);
    assert.deepEqual((await owner.query("select owner_id, bytes from image_bytes where campaign_id = $1", [w.campaign])).rows, [{ owner_id: null, bytes: String(SMALL_IMAGE_BYTES) }], "her budget's row went with her account");
  });
});

describe("writes each role is refused", () => {
  test("a Viewer, a Player without an only-me page, a Player at a page shared with her, a member of another campaign, and every member of an archived campaign put in no image and no use, while a promoted DM who owns an only-me page adds to her own budget", async () => {
    const w = await world();
    const dmsImage = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    const playerImage = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    const viewerPage = await insertPage(owner, { campaign: w.campaign, owner: w.viewer });
    const viewerImage = await insertImage(owner, { campaign: w.campaign, owner: w.viewer });
    const shared = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "party" });
    const [elsewhere, theirDm] = [randomUUID(), await insertAccount(owner)];
    await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Two', $2)", [elsewhere, theirDm]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [elsewhere, theirDm]);
    const theirPage = await insertPage(owner, { campaign: elsewhere, createdBy: theirDm });
    const theirImage = await insertImage(owner, { campaign: elsewhere, createdBy: theirDm });

    await as({ account: w.viewer, campaign: w.campaign }, async (tx) => {
      assert.equal(await addImage(tx, w.campaign, w.viewer, w.viewer), "refused", "a Viewer's own image, with an only-me page of her own");
      assert.equal(await addImage(tx, w.campaign, null, w.viewer), "refused", "a Viewer's DM image");
      assert.equal(await addUse(tx, w.campaign, viewerPage, viewerImage), "refused", "a Viewer's use on her own page");
      assert.equal(await addUse(tx, w.campaign, shared, dmsImage), "refused");
    });
    await as({ account: w.bare, campaign: w.campaign }, async (tx) => {
      assert.equal(await addImage(tx, w.campaign, w.bare, w.bare), "refused", "a Player who owns no only-me page");
      assert.equal(await addUse(tx, w.campaign, shared, dmsImage), "refused", "a use on a page shared with her");
      assert.equal(await attempt(tx, "delete from asset_uses"), 0, "and she deletes none");
    });
    await insertUse(owner, w.campaign, shared, dmsImage);
    await as({ account: w.player, campaign: w.campaign }, async (tx) => {
      assert.equal(await addUse(tx, w.campaign, shared, playerImage), "refused", "her own image on a page shared with her");
      assert.equal(await attempt(tx, "delete from asset_uses where page_id = $1", [shared]), 0, "a use of a page she reads and does not write");
      assert.equal(await addImage(tx, w.campaign, w.player, w.dm), "refused", "her budget in another's name");
    });
    await as({ account: w.dm, campaign: w.campaign }, async (tx) => {
      assert.equal(await addUse(tx, elsewhere, theirPage, theirImage), "refused", "another campaign's page and image named with it");
      assert.equal(await addUse(tx, w.campaign, w.dmPage, theirImage), "refused", "another campaign's image, which the policy refuses before its foreign key would");
      assert.equal(await addImage(tx, elsewhere, null, w.dm), "refused", "an image in another campaign");
    });
    await as({ account: theirDm, campaign: w.campaign }, async (tx) => {
      assert.equal(await addImage(tx, w.campaign, null, theirDm), "refused", "a stranger naming the campaign");
      assert.deepEqual(await ids(tx, "select id from assets"), [], "and reads none of its images");
    });

    // Dana, made a DM after keeping an only-me page as a Player, adds to her own budget as Appendix B lets a promoted DM.
    await insertPage(owner, { campaign: w.campaign, owner: w.dm2 });
    const own = randomUUID();
    await as({ account: w.dm2, campaign: w.campaign }, async (tx) => {
      assert.equal(await addImage(tx, w.campaign, w.dm2, w.dm2, own), 1);
    });
    assert.deepEqual(await as({ account: w.dm2, campaign: w.campaign }, (tx) => ids(tx, "select id from assets where owner_id is not null")), [own], "her own, and no other member's");

    await owner.query("update campaigns set archived_at = now() where id = $1", [w.campaign]);
    for (const [account, ownerId, page, image] of [
      [w.dm, null, w.dmPage, dmsImage],
      [w.player, w.player, w.playerPage, playerImage],
    ] as const) {
      await as({ account, campaign: w.campaign }, async (tx) => {
        assert.equal(await addImage(tx, w.campaign, ownerId, account), "refused", `${account === w.dm ? "the DM" : "the Player"} of an archived campaign`);
        assert.equal(await addUse(tx, w.campaign, page, image), "refused");
        assert.equal(await attempt(tx, "delete from asset_uses"), 0);
      });
    }
  });

  test("the app's role changes and deletes no image, writes no budget and reads or writes nothing of the queue, in a DM's own scope", async () => {
    const w = await world();
    const image = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    await owner.query("delete from assets where id = $1", [await insertImage(owner, { campaign: w.campaign, createdBy: w.dm })]);
    await as({ account: w.dm, campaign: w.campaign }, async (tx) => {
      for (const sql of [
        "update assets set uses = 0",
        "update assets set unused_since = now()",
        "update assets set owner_id = owner_id",
        "delete from assets",
        "insert into image_bytes (campaign_id, owner_id, bytes) values ($1, null, 0)",
        "update image_bytes set bytes = 0",
        "delete from image_bytes",
        "select * from image_files_gone",
        "delete from image_files_gone",
        "update asset_uses set page_id = page_id",
      ]) {
        assert.equal(await attempt(tx, sql, sql.includes("$1") ? [w.campaign] : []), "no privilege", sql);
      }
    });
    assert.equal((await owner.query("select 1 from assets where id = $1", [image])).rowCount, 1);
  });

  test("a DM's preview reads the images of the pages the previewed Player or the party reads, never the DM's own budget, and the definers answer a preview nothing", async () => {
    const w = await world();
    const dmsImage = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    const sharedImage = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    const playerImage = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    const shared = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "chosen", readers: [w.player] });
    await insertUse(owner, w.campaign, w.dmPage, dmsImage);
    await insertUse(owner, w.campaign, shared, sharedImage);
    await insertUse(owner, w.campaign, w.playerPage, playerImage);
    const scope = { account: w.dm, campaign: w.campaign };
    assert.deepEqual(await as(scope, (tx) => ids(tx, "select id from assets"), w.player), [sharedImage], "Corin's preview: the page shared with him, and none of his own");
    assert.deepEqual(await as(scope, (tx) => ids(tx, "select id from assets"), w.bare), [], "Edda's");
    assert.deepEqual(await as(scope, (tx) => ids(tx, "select id from assets"), "party"), [], "the party's");
    assert.deepEqual(await as(scope, (tx) => ids(tx, "select id from assets")), sorted([dmsImage, sharedImage]), "and the DM's own");
    assert.deepEqual(await as({ account: w.player, campaign: w.campaign }, (tx) => ids(tx, "select id from assets"), w.bare), [], "a Player's preview reads nothing, her own included");
    const answers = await as(scope, async (tx) => ({
      inBudget: (await tx.query<{ yes: boolean }>("select hoard_image_in_budget($1, null) as yes", [dmsImage])).rows[0]!.yes,
      locked: (await tx.query<{ n: number }>("select hoard_lock_images($1::uuid[]) as n", [[dmsImage]])).rows[0]!.n,
    }), "party");
    assert.deepEqual(answers, { inBudget: false, locked: 0 });
  });
});

describe("covers (docs/design/m4b-covers.md, section 2 and Appendix C)", () => {
  /** A scope's reads of covers and images: each cover row it reads with its point and description, and the images I admits, by ID. */
  const coverReads = (scope: Scope, preview?: string) =>
    as(
      scope,
      async (tx) => ({
        covers: (
          await tx.query<{ page_id: string; asset_id: string; focus_x: number; focus_y: number; description: string }>(
            "select page_id, asset_id, focus_x, focus_y, description from asset_uses where part = 'cover' order by page_id",
          )
        ).rows,
        images: await ids(tx, "select id from assets"),
      }),
      preview,
    );

  test("Appendix C's run: a DM's covers on a page hidden from the party and on the party page, the Player and the Viewer reading the party page's cover, point, description and image and nothing of the hidden page's, and a DM's previews reading as they do", async () => {
    const w = await world();
    const partyPage = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "party", title: "The Docks" });
    // The hidden cover's image is used by nothing else, so only the cover could ever admit it.
    const [hidden, shared] = [await insertImage(owner, { campaign: w.campaign, createdBy: w.dm }), await insertImage(owner, { campaign: w.campaign, createdBy: w.dm })];
    const [before, partyBefore] = [await counted(w.dmPage), await counted(partyPage)];
    await as({ account: w.dm, campaign: w.campaign }, async (tx) => {
      assert.equal(await addCover(tx, w.campaign, w.dmPage, hidden, 2500, 7500, "Mira at the docks"), 1, "the DM's cover on a page only the DMs read");
      assert.equal(await addCover(tx, w.campaign, partyPage, shared, 5000, 3333, "A rusted key"), 1, "and on the party page");
    });
    assert.deepEqual([await usesOf(hidden), await usesOf(shared)], [{ uses: 1, unused: false }, { uses: 1, unused: false }], "each cover counts one use");
    assert.deepEqual([await counted(w.dmPage), await counted(partyPage)], [before + 128 + 17, partyBefore + 128 + 12], "and 128 bytes and its description's");

    const partyCover = { page_id: partyPage, asset_id: shared, focus_x: 5000, focus_y: 3333, description: "A rusted key" };
    const hiddenCover = { page_id: w.dmPage, asset_id: hidden, focus_x: 2500, focus_y: 7500, description: "Mira at the docks" };
    const bothCovers = [partyCover, hiddenCover].sort((a, b) => (a.page_id < b.page_id ? -1 : 1));
    const party = { covers: [partyCover], images: [shared] };
    for (const account of [w.player, w.bare, w.viewer]) assert.deepEqual(await coverReads({ account, campaign: w.campaign }), party, "a Player or a Viewer reads the party page's cover alone");
    for (const account of [w.dm, w.dm2]) assert.deepEqual(await coverReads({ account, campaign: w.campaign }), { covers: bothCovers, images: sorted([hidden, shared]) }, "every DM reads both");
    const scope = { account: w.dm, campaign: w.campaign };
    assert.deepEqual(await coverReads(scope, w.player), party, "the DM previewing the Player");
    assert.deepEqual(await coverReads(scope, "party"), party, "and the party");

    // Hidden again, the party page's cover leaves its readers with its image, and Restore of a trash move works the same way.
    await owner.query("update pages set audience = 'dms' where id = $1", [partyPage]);
    assert.deepEqual(await coverReads({ account: w.player, campaign: w.campaign }), { covers: [], images: [] }, "hidden again");
    await owner.query("update pages set audience = 'party', trashed_at = now() where id = $1", [partyPage]);
    assert.deepEqual(await coverReads({ account: w.viewer, campaign: w.campaign }), { covers: [], images: [] }, "in the trash");
    assert.deepEqual((await coverReads({ account: w.dm2, campaign: w.campaign })).covers, bothCovers, "while the DMs still read it there");
  });

  test("a cover goes in only on a page its writer writes, of an image of that page's own budget: the Player's on the DM's page, the DMs' image on the Player's page and the Player's on a DM page are refused by the policy, and a page holds one cover beside its body's use of the same image", async () => {
    const w = await world();
    const dmsImage = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    const playerImage = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    const other = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    const shared = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "chosen", readers: [w.player] });
    await as({ account: w.player, campaign: w.campaign }, async (tx) => {
      assert.equal(await addCover(tx, w.campaign, w.dmPage, dmsImage), "refused", "the Player's cover on the DM's page");
      assert.equal(await addCover(tx, w.campaign, shared, dmsImage), "refused", "on a DM page shared with her, which she reads and does not write");
      assert.equal(await addCover(tx, w.campaign, w.playerPage, dmsImage), "refused", "the DMs' image on her own page");
      assert.equal(await addCover(tx, w.campaign, w.playerPage, playerImage, 0, 10000, "Corin's portrait"), 1, "her own image on her own page");
    });
    await as({ account: w.dm, campaign: w.campaign }, async (tx) => {
      assert.equal(await addCover(tx, w.campaign, w.dmPage, playerImage), "refused", "the Player's image on a DM page");
      assert.equal(await addCover(tx, w.campaign, w.playerPage, playerImage), "refused", "the DM on the Player's own page");
      assert.equal(await addUse(tx, w.campaign, w.dmPage, dmsImage), 1, "a body's use of the DMs' image");
      assert.equal(await addCover(tx, w.campaign, w.dmPage, dmsImage, 1, 2, ""), 1, "and the same image as the page's cover beside it");
      assert.equal(await addCover(tx, w.campaign, w.dmPage, other), "23505", "a second cover on the page");
    });
    assert.deepEqual(await usesOf(dmsImage), { uses: 2, unused: false }, "the body's use and the cover count twice");
    assert.deepEqual(
      (await owner.query("select page_id, part, asset_id from asset_uses where campaign_id = $1 order by page_id, part", [w.campaign])).rows,
      [
        { page_id: w.dmPage, part: "body", asset_id: dmsImage },
        { page_id: w.dmPage, part: "cover", asset_id: dmsImage },
        { page_id: w.playerPage, part: "cover", asset_id: playerImage },
      ].sort((a, b) => (a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : a.part < b.part ? -1 : 1)),
      "nothing else went in",
    );
  });

  test("a Viewer, a Player who writes no page there, another campaign's DM and an archived campaign's members put in no cover, a reader deletes none, and no one updates a cover's row, so moving one replaces it", async () => {
    const w = await world();
    const dmsImage = await insertImage(owner, { campaign: w.campaign, createdBy: w.dm });
    const playerImage = await insertImage(owner, { campaign: w.campaign, owner: w.player });
    const viewerPage = await insertPage(owner, { campaign: w.campaign, owner: w.viewer });
    const viewerImage = await insertImage(owner, { campaign: w.campaign, owner: w.viewer });
    const partyPage = await insertPage(owner, { campaign: w.campaign, createdBy: w.dm, audience: "party" });
    const theirDm = await insertAccount(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'viewer')", [w.campaign, theirDm]);
    const elsewhere = randomUUID();
    await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Two', $2)", [elsewhere, theirDm]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [elsewhere, theirDm]);
    await owner.query("insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, 'cover', $3, 5000, 5000, 'The docks')", [w.campaign, partyPage, dmsImage]);

    await as({ account: w.viewer, campaign: w.campaign }, async (tx) => {
      assert.equal(await addCover(tx, w.campaign, viewerPage, viewerImage), "refused", "a Viewer on her own only-me page, with her own image");
      assert.equal(await addCover(tx, w.campaign, w.dmPage, dmsImage), "refused", "a Viewer on a DM page");
      assert.equal(await attempt(tx, "delete from asset_uses where part = 'cover'"), 0, "and she deletes no cover she reads");
    });
    await as({ account: w.bare, campaign: w.campaign }, async (tx) => {
      assert.equal(await addCover(tx, w.campaign, w.dmPage, dmsImage), "refused", "a Player who writes no page there");
      assert.equal(await addCover(tx, w.campaign, w.playerPage, playerImage), "refused", "on another Player's page");
    });
    await as({ account: theirDm, campaign: elsewhere }, async (tx) => {
      assert.equal(await addCover(tx, w.campaign, w.dmPage, dmsImage), "refused", "another campaign's DM naming this one's page");
    });
    await as({ account: w.dm, campaign: w.campaign }, async (tx) => {
      for (const sql of [
        "update asset_uses set focus_x = 0 where part = 'cover'",
        "update asset_uses set focus_y = focus_y",
        "update asset_uses set description = ''",
        "update asset_uses set part = 'body'",
        "update asset_uses set asset_id = asset_id",
      ]) {
        assert.equal(await attempt(tx, sql), "no privilege", sql);
      }
      // A move is the old row out and the new one in, which uses_delete and uses_make admit to the page's writer.
      assert.equal(await attempt(tx, "delete from asset_uses where page_id = $1 and part = 'cover'", [partyPage]), 1);
      assert.equal(await addCover(tx, w.campaign, partyPage, dmsImage, 0, 10000, "The docks"), 1);
    });
    assert.deepEqual((await owner.query("select focus_x, focus_y from asset_uses where page_id = $1 and part = 'cover'", [partyPage])).rows, [{ focus_x: 0, focus_y: 10000 }]);

    await owner.query("update campaigns set archived_at = now() where id = $1", [w.campaign]);
    for (const [account, page, image] of [
      [w.dm, w.dmPage, dmsImage],
      [w.player, w.playerPage, playerImage],
    ] as const) {
      await as({ account, campaign: w.campaign }, async (tx) => {
        assert.equal(await addCover(tx, w.campaign, page, image), "refused", `${account === w.dm ? "the DM" : "the Player"} of an archived campaign`);
        assert.equal(await attempt(tx, "delete from asset_uses where part = 'cover'"), 0, "and deletes none");
      });
    }
  });
});
