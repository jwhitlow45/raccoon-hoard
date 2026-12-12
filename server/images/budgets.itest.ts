import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, test } from "node:test";
import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";
import { CommitOutcomeUnknown } from "../auth/tx.ts";
import { loadConfig, type Config } from "../config.ts";
import { insertAccount, insertImage, insertPage, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { BLOCK_BYTES, countedBytes, PIPELINE, ROW_BYTES } from "./budget.ts";
import { Decoder, type Decoded } from "./decode.ts";
import { ImageError } from "./errors.ts";
import { storedImagePaths } from "./paths.ts";
import { animatedWebp, flat } from "./testing.ts";
import { Images, type ImageDecoder, type UploadResult } from "./upload.ts";

/*
 * Budgets and reuse (docs/design/m4b-images.md, sections 1, 5.2 and 6,
 * section 12's Budgets and Reuse rows), through `Images.upload()` as the
 * app's role, with the real decoder child. A decoder that waits at a gate
 * holds two uploads between their decode and their commit, and a pool that
 * waits before a chosen transaction holds a reuse between step 6 and step 9
 * while the sweep runs, and one whose COMMIT loses its answer shows the
 * placed files kept. The folders' modes and a request gone before its body
 * are here too. The route's own refusals are server/http/images.itest.ts's.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let imageDir: string;
/** A logger that keeps nothing: each upload's log lines are the route's, which server/http/images.itest.ts reads. */
const quiet = (): void => undefined;
const log = { level: "info", info: quiet, warn: quiet, error: quiet, debug: quiet, trace: quiet, fatal: quiet, silent: quiet, child: () => log } as unknown as FastifyBaseLogger;
const decoder = new Decoder();
const opened: Images[] = [];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  imageDir = mkdtempSync(join(tmpdir(), "hoard-images-budget-"));
});

after(async () => {
  for (const images of opened) await images.close();
  await decoder.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
  rmSync(imageDir, { recursive: true, force: true });
});

const MIB = 1_048_576;

function config(env: Record<string, string> = {}): Config {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, IMAGE_DIR: imageDir, ...env });
}

/** The shared decoder behind a gate that holds each decoded image until the test opens it. */
class GatedDecoder implements ImageDecoder {
  decoded = 0;
  #open: Promise<void> = Promise.resolve();
  #release: () => void = () => undefined;
  #waiters: Array<() => void> = [];
  shut(): void {
    this.#open = new Promise((resolve) => (this.#release = resolve));
  }
  open(): void {
    this.#release();
  }
  /** Resolves once `n` decodes in all have finished and wait at the gate. */
  async reached(n: number): Promise<void> {
    while (this.decoded < n) await new Promise<void>((resolve) => this.#waiters.push(resolve));
  }
  async decode(input: string, tmp: string, signal?: AbortSignal): Promise<Decoded> {
    const decoded = await decoder.decode(input, tmp, signal);
    this.decoded++;
    for (const wake of this.#waiters.splice(0)) wake();
    await this.#open;
    return decoded;
  }
  async close(): Promise<void> {}
}

/** The app's pool, with a hook run before the `n`th connection taken from now, which holds a transaction before it starts. */
function hookedPool(n: number, hook: () => Promise<void>): pg.Pool {
  let taken = 0;
  const hooked = Object.create(pool) as pg.Pool;
  hooked.connect = (async () => {
    if (++taken === n) await hook();
    return pool.connect();
  }) as pg.Pool["connect"];
  return hooked;
}

/**
 * The app's pool, whose `n`th connection taken from now commits and then
 * throws as if the COMMIT's answer were lost, as a connection dropped just
 * after Postgres applied it would. withTx then destroys that connection.
 */
function lostCommitPool(n: number): pg.Pool {
  let taken = 0;
  const hooked = Object.create(pool) as pg.Pool;
  hooked.connect = (async () => {
    const client = await pool.connect();
    if (++taken !== n) return client;
    const query = client.query;
    client.query = (async (...args: unknown[]) => {
      const result = await (query as (...a: unknown[]) => Promise<unknown>).apply(client, args);
      if (args[0] === "commit") throw new Error("the connection dropped before the COMMIT's answer");
      return result;
    }) as typeof client.query;
    return client;
  }) as pg.Pool["connect"];
  return hooked;
}

async function open(env: Record<string, string> = {}, opts: { decoder?: ImageDecoder; pool?: pg.Pool } = {}): Promise<Images> {
  // These tests upload alone, so the way out for fetches refuses every hop.
  const way = { hop: () => Promise.reject(new Error("no fetch goes out here")) };
  const images = await Images.open({ config: config(env), pool: opts.pool ?? pool, log, way, decoder: opts.decoder ?? decoder });
  opened.push(images);
  return images;
}

/** A campaign with two DMs, a Player and their pages. */
async function world() {
  const [dm, dm2, player] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Budgets', $2)", [campaign, dm]);
  for (const [id, role] of [
    [dm, "dm"],
    [dm2, "dm"],
    [player, "player"],
  ] as const)
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [campaign, id, role]);
  const dmPage = await insertPage(owner, { campaign, createdBy: dm });
  const ownPage = await insertPage(owner, { campaign, owner: player });
  return { dm, dm2, player, campaign, dmPage, ownPage };
}

let shade = 0;
/** A small picture no other test sends, whose files each fit in one 4 KiB block. */
async function picture(width = 40, height = 30): Promise<Buffer> {
  shade++;
  return flat(width, height, { color: { r: shade % 256, g: (shade >> 8) % 256, b: 33 } })
    .png()
    .toBuffer();
}

const upload = (images: Images, account: string, campaign: string, pageId: string, bytes: Buffer): Promise<UploadResult> =>
  images.upload({ actor: { account, campaign }, pageId, body: Readable.from([bytes]), log });

async function budget(campaign: string, ownerId: string | null): Promise<number> {
  const { rows } = await owner.query("select bytes from image_bytes where campaign_id = $1 and owner_id is not distinct from $2", [campaign, ownerId]);
  return Number(rows[0]?.bytes ?? 0);
}

async function rows(campaign: string): Promise<Array<{ id: string; owner_id: string | null; bytes: number }>> {
  return (await owner.query("select id, owner_id, bytes from assets where campaign_id = $1 order by created_at, id", [campaign])).rows;
}

const imageSpace = (max: number, cap: "dms" | "player") => (err: unknown) => {
  assert.ok(err instanceof ImageError, String(err));
  assert.deepEqual([err.status, err.code, err.extra], [409, "image_space", { max, cap }]);
  return true;
};

/** What a picture of one block a file counts: its full file and its small file, and its row (docs/design/m4b-covers.md, section 1). */
const SMALL_PICTURE = ROW_BYTES + 2 * BLOCK_BYTES;

/** What the tmp folders hold, which every upload leaves empty. */
const temporaries = () => readdirSync(join(imageDir, "tmp")).flatMap((d) => readdirSync(join(imageDir, "tmp", d)));

describe("budgets", () => {
  test("each budget apart, counted as files rounded to 4 KiB with the row's 1 KiB", async () => {
    const images = await open();
    const w = await world();
    const dms = await upload(images, w.dm, w.campaign, w.dmPage, await picture(3_000, 2_000));
    const own = await upload(images, w.player, w.campaign, w.ownPage, await picture());
    const files = storedImagePaths(imageDir, { campaignId: w.campaign, id: dms.facts.id, pipeline: PIPELINE, phone: true });
    const full = statSync(files.full).size;
    const phone = statSync(files.phone!).size;
    const small = statSync(files.small).size;
    const round = (n: number) => Math.ceil(n / BLOCK_BYTES) * BLOCK_BYTES;
    assert.equal(dms.bytes, round(full) + round(phone) + round(small) + ROW_BYTES, "the small file counts in the row's bytes (docs/design/m4b-covers.md, section 1)");
    assert.equal(countedBytes(full, phone, small), dms.bytes);
    assert.equal(own.bytes, 2 * BLOCK_BYTES + ROW_BYTES, "a small image with no phone file, and its small file");
    assert.equal(await budget(w.campaign, null), dms.bytes);
    assert.equal(await budget(w.campaign, w.player), own.bytes);
    assert.deepEqual(
      (await rows(w.campaign)).map((r) => r.owner_id),
      [null, w.player],
    );
  });

  test("a full budget refuses at step 6 before the decoder, one that the new image would pass refuses at the commit, and neither leaves a file", async () => {
    const gate = new GatedDecoder();
    const images = await open({ IMAGE_BYTES_DMS: String(MIB) }, { decoder: gate });
    const w = await world();
    await insertImage(owner, { campaign: w.campaign, bytes: MIB, createdBy: w.dm });
    await assert.rejects(upload(images, w.dm, w.campaign, w.dmPage, await picture()), imageSpace(MIB, "dms"));
    assert.equal(gate.decoded, 0, "step 6 refused before a decode");
    const v = await world();
    await insertImage(owner, { campaign: v.campaign, bytes: MIB - SMALL_PICTURE + 1, createdBy: v.dm });
    await assert.rejects(upload(images, v.dm, v.campaign, v.dmPage, await picture()), imageSpace(MIB, "dms"));
    assert.equal(gate.decoded, 1, "the commit refused after the decode");
    assert.equal((await rows(v.campaign)).length, 1);
    assert.equal(await budget(v.campaign, null), MIB - SMALL_PICTURE + 1);
    assert.deepEqual(readdirSync(join(imageDir, "campaigns")).filter((c) => c === v.campaign).flatMap((c) => readdirSync(join(imageDir, "campaigns", c), { recursive: true }).filter((f) => String(f).endsWith(".webp"))), []);
    assert.deepEqual(temporaries(), []);
    const exact = await world();
    await insertImage(owner, { campaign: exact.campaign, bytes: MIB - SMALL_PICTURE, createdBy: exact.dm });
    const fits = await upload(images, exact.dm, exact.campaign, exact.dmPage, await picture());
    assert.equal(fits.bytes, SMALL_PICTURE, "an image that brings the budget to its limit exactly passes");
    assert.equal(await budget(exact.campaign, null), MIB);
    await assert.rejects(upload(images, exact.dm, exact.campaign, exact.dmPage, await picture()), imageSpace(MIB, "dms"), "and the next is refused at step 6");
  });

  test("two uploads racing at the limit on two connections make one image", async () => {
    const gate = new GatedDecoder();
    const images = await open({ IMAGE_BYTES_DMS: String(MIB) }, { decoder: gate });
    const w = await world();
    await insertImage(owner, { campaign: w.campaign, bytes: MIB - SMALL_PICTURE, createdBy: w.dm });
    gate.shut();
    const racing = [upload(images, w.dm, w.campaign, w.dmPage, await picture()), upload(images, w.dm2, w.campaign, w.dmPage, await picture())].map((p) =>
      p.then(
        (r) => ({ ok: true as const, r }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
    );
    await gate.reached(2);
    gate.open();
    const results = await Promise.all(racing);
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    const lost = results.find((r) => !r.ok);
    assert.ok(lost && !lost.ok && imageSpace(MIB, "dms")(lost.err));
    assert.equal((await rows(w.campaign)).length, 2);
    assert.equal(await budget(w.campaign, null), MIB);
  });

  test("a reuse costs nothing: answered at the limit, above a lowered limit and after a lost answer, while a new image is refused", async () => {
    const images = await open({ IMAGE_BYTES_DMS: String(2 * MIB) });
    const w = await world();
    const bytes = await picture();
    const first = await upload(images, w.dm, w.campaign, w.dmPage, bytes);
    await insertImage(owner, { campaign: w.campaign, bytes: 2 * MIB - first.bytes, createdBy: w.dm });
    assert.equal(await budget(w.campaign, null), 2 * MIB);
    // The same bytes again, as a retry whose first answer was lost would send them, by the same DM and by another.
    for (const who of [w.dm, w.dm2]) {
      const again = await upload(images, who, w.campaign, w.dmPage, bytes);
      assert.deepEqual(again, { ...first, reused: true });
    }
    await assert.rejects(upload(images, w.dm, w.campaign, w.dmPage, await picture()), imageSpace(2 * MIB, "dms"));
    const lowered = await open({ IMAGE_BYTES_DMS: String(MIB) });
    assert.deepEqual(await upload(lowered, w.dm, w.campaign, w.dmPage, bytes), { ...first, reused: true }, "above a lowered limit");
    await assert.rejects(upload(lowered, w.dm, w.campaign, w.dmPage, await picture()), imageSpace(MIB, "dms"), "a lowered limit refuses only growth");
    assert.equal(await budget(w.campaign, null), 2 * MIB);
    assert.equal((await rows(w.campaign)).length, 2);
  });

  test("a Player's limit counts their own budget alone, however full the DMs' is", async () => {
    const images = await open({ IMAGE_BYTES_PER_PLAYER: String(MIB) });
    const w = await world();
    await insertImage(owner, { campaign: w.campaign, bytes: 4 * MIB, createdBy: w.dm });
    await insertImage(owner, { campaign: w.campaign, owner: w.dm2, bytes: 2 * MIB });
    const own = await upload(images, w.player, w.campaign, w.ownPage, await picture());
    assert.equal(await budget(w.campaign, w.player), own.bytes);
    await insertImage(owner, { campaign: w.campaign, owner: w.player, bytes: MIB - own.bytes });
    await assert.rejects(upload(images, w.player, w.campaign, w.ownPage, await picture()), imageSpace(MIB, "player"));
  });
});

describe("reuse", () => {
  test("the same bytes make one row in one budget, by two writers and a retry, and two in two budgets or two campaigns", async () => {
    const images = await open();
    const w = await world();
    const other = await world();
    const bytes = await picture();
    const a = await upload(images, w.dm, w.campaign, w.dmPage, bytes);
    const b = await upload(images, w.dm2, w.campaign, w.dmPage, bytes);
    const c = await upload(images, w.dm, w.campaign, w.dmPage, bytes);
    assert.equal(a.reused, false);
    assert.deepEqual([b, c], [{ ...a, reused: true }, { ...a, reused: true }]);
    const own = await upload(images, w.player, w.campaign, w.ownPage, bytes);
    const elsewhere = await upload(images, other.dm, other.campaign, other.dmPage, bytes);
    assert.equal(own.reused || elsewhere.reused, false);
    assert.equal(new Set([a.facts.id, own.facts.id, elsewhere.facts.id]).size, 3);
    const sha = createHash("sha256").update(bytes).digest();
    const { rows: made } = await owner.query("select campaign_id, owner_id, created_by from assets where sha256 = $1 order by campaign_id, owner_id nulls first", [sha]);
    assert.equal(made.length, 3);
    assert.equal(made.find((r) => r.campaign_id === w.campaign && r.owner_id === null)?.created_by, w.dm, "a reuse leaves the row as its first writer made it");
  });

  test("a reuse restarts the 48 hours, so the sweep keeps the image", async () => {
    const images = await open();
    const w = await world();
    const bytes = await picture();
    const made = await upload(images, w.dm, w.campaign, w.dmPage, bytes);
    await owner.query("update assets set unused_since = now() - interval '47 hours 59 minutes' where id = $1", [made.facts.id]);
    await upload(images, w.dm, w.campaign, w.dmPage, bytes);
    const { rows: kept } = await owner.query("select now() - unused_since < interval '1 minute' as fresh from assets where id = $1", [made.facts.id]);
    assert.equal(kept[0].fresh, true);
    await owner.query("update assets set unused_since = now() - interval '47 hours' where id = $1", [made.facts.id]);
    await owner.query("select * from hoard_sweep_images($1)", [w.campaign]);
    assert.equal((await rows(w.campaign)).length, 1, "the sweep took nothing kept within 48 hours");
  });

  test("a reuse the sweep deletes between step 6 and the commit is made again as new, and never answered for the deleted image or past the budget", async () => {
    for (const full of [false, true]) {
      const w = await world();
      const bytes = await picture();
      const first = await upload(await open(), w.dm, w.campaign, w.dmPage, bytes);
      await owner.query("update assets set unused_since = now() - interval '49 hours' where id = $1", [first.facts.id]);
      if (full) await insertImage(owner, { campaign: w.campaign, bytes: MIB - ROW_BYTES, createdBy: w.dm });
      const sweeper = await owner.connect();
      let swept: Promise<unknown> = Promise.resolve();
      // The connections the upload takes: step 2, step 6, then the reuse's commit, held until the sweep holds the
      // campaign's lock and has deleted the image, and let go while the sweep's transaction is still open.
      const images = await open(
        { IMAGE_BYTES_DMS: String(MIB) },
        {
          pool: hookedPool(3, async () => {
            await sweeper.query("begin");
            const { rows: gone } = await sweeper.query("select image_id from hoard_sweep_images($1)", [w.campaign]);
            assert.deepEqual(
              gone.map((r) => r.image_id),
              [first.facts.id],
            );
            swept = new Promise((resolve) => setTimeout(resolve, 300)).then(() => sweeper.query("commit"));
          }),
        },
      );
      const again = upload(images, w.dm, w.campaign, w.dmPage, bytes);
      try {
        if (full) {
          await assert.rejects(again, imageSpace(MIB, "dms"), "made again, it is held to the budget");
          assert.equal(await budget(w.campaign, null), MIB - ROW_BYTES);
        } else {
          const made = await again;
          assert.equal(made.reused, false);
          assert.notEqual(made.facts.id, first.facts.id, "never the deleted image's ID");
          assert.deepEqual({ ...made.facts, id: "" }, { ...first.facts, id: "" });
          assert.ok(existsSync(storedImagePaths(imageDir, { campaignId: w.campaign, id: made.facts.id, pipeline: PIPELINE, phone: made.facts.phone }).full));
        }
      } finally {
        await swept;
        sweeper.release();
      }
      assert.ok(!(await rows(w.campaign)).some((r) => r.id === first.facts.id));
    }
  });

  test("an animated image's reuse, retry and twin answer as the new image did, still included", async () => {
    const gate = new GatedDecoder();
    const images = await open({}, { decoder: gate });
    const w = await world();
    const bytes = await animatedWebp(3, 40, 30);
    gate.shut();
    const twins = [upload(images, w.dm, w.campaign, w.dmPage, bytes), upload(images, w.dm2, w.campaign, w.dmPage, bytes)];
    await gate.reached(2);
    gate.open();
    const [one, two] = await Promise.all(twins);
    assert.ok(one && two);
    assert.equal(one.facts.still, true);
    assert.deepEqual(
      [one, two].map((r) => r.facts),
      [one.facts, one.facts],
      "the twin answers the row the other made",
    );
    assert.deepEqual(
      [one.reused, two.reused].sort(),
      [false, true],
    );
    assert.deepEqual(await upload(images, w.dm, w.campaign, w.dmPage, bytes), { ...one, reused: true }, "a retry");
    assert.equal((await rows(w.campaign)).length, 1);
    const files = readdirSync(join(imageDir, "campaigns", w.campaign), { recursive: true }).filter((f) => String(f).endsWith(".webp"));
    assert.deepEqual(files.map((f) => String(f).replace(/^.*-(full|small)-v\d+\.webp$/, "$1")).sort(), ["full", "small"], "the twin's own files were removed");
    assert.deepEqual(temporaries(), []);
  });
});

describe("the commit, the request and the folders", () => {
  test("a COMMIT whose answer is lost keeps the placed files, since its row may have landed", async () => {
    const w = await world();
    // The upload's third transaction is its commit, after the page's check and step 6.
    const images = await open({}, { pool: lostCommitPool(3) });
    await assert.rejects(upload(images, w.dm, w.campaign, w.dmPage, await picture(2_000, 1_000)), (err: unknown) => err instanceof CommitOutcomeUnknown);
    const landed = await rows(w.campaign);
    assert.equal(landed.length, 1, "the row landed");
    const files = storedImagePaths(imageDir, { campaignId: w.campaign, id: landed[0]!.id, pipeline: PIPELINE, phone: true });
    assert.ok(existsSync(files.full) && existsSync(files.phone!), "and its files stay with it");
    assert.deepEqual(temporaries(), []);
  });

  test("a request gone before its body's turn is refused upload_aborted before its body is read, and leaves no slot, row or file", async () => {
    const images = await open();
    const w = await world();
    const bytes = await picture();
    let read = false;
    const body = new Readable({
      read() {
        read = true;
        this.push(bytes);
        this.push(null);
      },
    });
    const gone = images.upload({ actor: { account: w.dm, campaign: w.campaign }, pageId: w.dmPage, body, log, signal: AbortSignal.abort() });
    await assert.rejects(gone, (err: unknown) => err instanceof ImageError && err.status === 400 && err.code === "upload_aborted");
    assert.equal(read, false, "no byte of the body is read, nor the decoder's turn waited for");
    assert.equal(images.slots.inUse, 0);
    assert.deepEqual(await rows(w.campaign), []);
    assert.deepEqual(temporaries(), []);
  });

  test("every folder the server makes under IMAGE_DIR, IMAGE_DIR itself included, is its owner's alone", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "hoard-images-modes-")), "images");
    try {
      const images = await open({ IMAGE_DIR: root });
      const w = await world();
      const made = await upload(images, w.dm, w.campaign, w.dmPage, await picture(2_000, 1_000));
      const full = storedImagePaths(root, { campaignId: w.campaign, id: made.facts.id, pipeline: PIPELINE, phone: true }).full;
      const folders = [root, join(root, "campaigns"), join(root, "tmp"), join(root, "trash"), images.tmpDir, join(root, "campaigns", w.campaign), join(full, "..")];
      for (const folder of folders) assert.equal(statSync(folder).mode & 0o777, 0o700, folder.slice(root.length) || "IMAGE_DIR");
    } finally {
      rmSync(join(root, ".."), { recursive: true, force: true });
    }
  });
});
