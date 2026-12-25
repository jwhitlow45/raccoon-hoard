import { randomUUID } from "node:crypto";
import { access, constants, mkdir, readdir, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";
import { IMAGE_FETCH_LIMIT, IMAGE_LIMIT, IMAGE_UPLOAD_MAX_BYTES, type ImageFacts } from "#shared/images.ts";
import { HttpError } from "../auth/http.ts";
import { CommitOutcomeUnknown } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import type { Config } from "../config.ts";
import { FreeDisk, type MeasureDisk } from "../disk.ts";
import type { PublicWay } from "../egress.ts";
import { WRITES_BY_ROLE } from "../pages/project.ts";
import { lockWriterRole, refusedWrite, writerRole } from "../pages/writer.ts";
import { budgetOf, countedBytes } from "./budget.ts";
import { Decoder, type Decoded } from "./decode.ts";
import { ImageError } from "./errors.ts";
import { fetchPublicImage, FETCH_TIMEOUT_MS } from "./fetch.ts";
import { openIntakeFile, receiveToFile, UPLOAD_DEADLINE_MS, UPLOAD_RATE, type Received } from "./intake.ts";
import { fetchChecks, newImageChecks, SLOW_BODY_MS, SLOW_DECODE_MS, SLOW_UPLOAD_SPEND, WindowLimiter } from "./limits.ts";
import { IMAGE_FOLDERS, imageFolder, instanceTmpDir, tempFile } from "./paths.ts";
import { FETCH_SLOT_LIMITS, IntakeSlots } from "./slots.ts";
import { budgetBytes, findBySha, insertImage, keepImage, placeFiles, removeFiles, type ImageRow } from "./store.ts";

/*
 * Adding an image by upload (docs/design/m4b-images.md, section 5.2), each
 * refusal before any cost the next would add: the path, the type and the
 * declared length (the route's), then the write right and the page in one
 * short transaction, the free disk, the hourly limit, a slot, the hour
 * counted, the body to `tmp/`, a reuse of the same bytes in the same budget
 * or the budget's room, the decoder, and the files placed with the row in
 * one transaction under the campaign's lock. The slot, the queue's place and
 * every temporary file are given back however the upload ends, and placed
 * files are deleted only when the transaction is known to have rolled back.
 *
 * Adding one from its address (section 5.5) takes the same steps, with a
 * fetch slot in place of the intake slot and `images:fetch` beside
 * `images:new`, and its body fetched through the public way out
 * (server/images/fetch.ts) rather than read from the request.
 */

type Actor = { account: string; campaign: string };

/** What the upload needs of the decoder (server/images/decode.ts). */
export type ImageDecoder = Pick<Decoder, "decode" | "close">;

/** How long temporary files may sit before a start deletes them (section 1). */
export const TMP_MAX_AGE_MS = 24 * 3_600_000;

export type ImagesOptions = {
  config: Pick<Config, "IMAGE_DIR" | "IMAGE_BYTES_DMS" | "IMAGE_BYTES_PER_PLAYER">;
  pool: pg.Pool;
  log: FastifyBaseLogger;
  /** The public way out, which a fetch's every hop asks for its name (server/egress.ts). */
  way: PublicWay;
  measureDisk?: MeasureDisk;
  /** The decoder, or a stand-in with its two methods, which a test holds to order two uploads. */
  decoder?: ImageDecoder;
  slots?: IntakeSlots;
  /** The fetch slots, 4 on the server and 1 an account (section 7). */
  fetchSlots?: IntakeSlots;
  /** A fetch's whole time, which tests shorten. */
  fetchTimeoutMs?: number;
  hourly?: WindowLimiter;
  /** Each upload's body limits, which tests shorten. */
  body?: { deadlineMs: number; minBytesPerSec: number; graceMs: number; checkEveryMs?: number };
  /** The clock the slow spend reads, which tests move. */
  now?: () => number;
};

/**
 * Makes `campaigns/`, `tmp/` and `trash/` under IMAGE_DIR and checks that
 * the server can write there, or stops the start with words naming the
 * setting, as DATABASE_DISK_DIR's check does. Then deletes the files under
 * `tmp/` older than 24 hours, one at a time, and a folder only once it is
 * empty, so a start never deletes another instance's upload in flight.
 */
export async function prepareImageDir(dir: string, instance: string, now = Date.now()): Promise<void> {
  try {
    for (const folder of IMAGE_FOLDERS) {
      // Owner only, IMAGE_DIR itself included when the server makes it, so a bind mount or another folder keeps
      // every image from other local users as the image's own folder does (docs/operations.md, Images).
      await mkdir(imageFolder(dir, folder), { recursive: true, mode: 0o700 });
      await access(imageFolder(dir, folder), constants.W_OK);
    }
    const own = instanceTmpDir(dir, instance);
    await mkdir(own, { recursive: true, mode: 0o700 });
    const probe = tempFile(own, "intake");
    await writeFile(probe, "", { flag: "wx", mode: 0o600 });
    await unlink(probe);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`IMAGE_DIR must be a folder the server can write: ${reason}`);
  }
  await sweepTmp(imageFolder(dir, "tmp"), now - TMP_MAX_AGE_MS, instance);
}

/** Deletes what `tmp/` holds older than `before`, one file at a time, and each other instance's folder once it is empty. */
async function sweepTmp(root: string, before: number, instance: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      const files = await readdir(path).catch(() => []);
      for (const name of files) await unlinkOlder(join(path, name), before);
      if (entry.name !== instance) await rmdir(path).catch(() => undefined);
    } else {
      await unlinkOlder(path, before);
    }
  }
}

async function unlinkOlder(path: string, before: number): Promise<void> {
  try {
    if ((await stat(path)).mtimeMs < before) await unlink(path);
  } catch {
    // Gone already, or a folder: left for its own pass.
  }
}

/** The page an upload is for, as its first transaction read it: whose budget its images count in. */
type UploadPage = { ownerId: string | null };

/** What the route passes once its own checks passed: the body's stream, the request's logger and a signal for a client that went away. */
export type UploadRequest = { actor: Actor; pageId: string; body: Readable; log: FastifyBaseLogger; signal?: AbortSignal };

/** What the fetch route passes once its own checks passed: the address as the request sent it, which this checks before anything goes out. */
export type FetchRequest = { actor: Actor; pageId: string; url: string; log: FastifyBaseLogger; signal?: AbortSignal };

/** What one addition holds until it ends: whether it held its slot long, and every temporary file to delete. */
type AddJob = { slow: boolean; temps: string[] };

/** What step 9 found: a new row, the budget's image of the same bytes kept, or none, for a reuse the sweep deleted. */
type CommitOutcome = { kind: "new" | "kept"; row: ImageRow } | { kind: "gone" };

/** The image an upload answered, and whether it was the budget's own already, a reuse or a twin. */
export type UploadResult = { facts: ImageFacts; bytes: number; reused: boolean };

/** The service behind the upload route: the image folder, the slots, the hourly counts, the decoder and the free-disk stop. */
export class Images {
  readonly dir: string;
  readonly tmpDir: string;
  readonly decoder: ImageDecoder;
  readonly slots: IntakeSlots;
  readonly fetchSlots: IntakeSlots;
  readonly hourly: WindowLimiter;
  readonly disk: FreeDisk;
  readonly #config: ImagesOptions["config"];
  readonly #pool: pg.Pool;
  readonly #way: PublicWay;
  readonly #fetchTimeoutMs: number;
  readonly #body: NonNullable<ImagesOptions["body"]>;
  readonly #now: () => number;

  private constructor(opts: ImagesOptions, instance: string) {
    this.dir = opts.config.IMAGE_DIR;
    this.tmpDir = instanceTmpDir(this.dir, instance);
    this.#config = opts.config;
    this.#pool = opts.pool;
    this.#way = opts.way;
    this.#fetchTimeoutMs = opts.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
    this.decoder = opts.decoder ?? new Decoder({ log: opts.log });
    this.slots = opts.slots ?? new IntakeSlots();
    this.fetchSlots = opts.fetchSlots ?? new IntakeSlots(FETCH_SLOT_LIMITS);
    this.#now = opts.now ?? Date.now;
    this.hourly = opts.hourly ?? new WindowLimiter(3_600_000, this.#now);
    this.disk = new FreeDisk(this.dir, opts.measureDisk);
    this.#body = opts.body ?? { deadlineMs: UPLOAD_DEADLINE_MS, ...UPLOAD_RATE };
  }

  /** The service, once its folder is ready. A folder the server cannot write stops the start. */
  static async open(opts: ImagesOptions): Promise<Images> {
    const instance = randomUUID();
    await prepareImageDir(opts.config.IMAGE_DIR, instance);
    return new Images(opts, instance);
  }

  async close(): Promise<void> {
    await this.decoder.close();
  }

  /** Steps 2 to 10 of section 5.2. The route has checked the path, the type and the declared length. */
  async upload(req: UploadRequest): Promise<UploadResult> {
    const { actor } = req;
    const page = await this.#writablePage(actor, req.pageId);
    if (!(await this.disk.free())) throw new ImageError(507, "storage_full");

    const checks = newImageChecks(actor.account, actor.campaign, page.ownerId === null);
    this.#roomInHour(req.log, checks, IMAGE_LIMIT);
    const release = this.slots.acquire({ campaignId: actor.campaign, accountId: actor.account });
    this.hourly.record(checks);

    const job: AddJob = { slow: false, temps: [] };
    try {
      const intake = tempFile(this.tmpDir, "intake");
      job.temps.push(intake);
      // A client gone while the steps before ran holds its slot no longer.
      if (req.signal?.aborted) throw new ImageError(400, "upload_aborted");
      const bodyStarted = this.#now();
      let received: Received;
      try {
        received = await receiveToFile(req.body, await openIntakeFile(intake), { maxBytes: IMAGE_UPLOAD_MAX_BYTES, ...this.#body });
      } finally {
        if (this.#now() - bodyStarted > SLOW_BODY_MS) job.slow = true;
      }
      return await this.#add(actor, req.pageId, page, intake, received, req.signal, job);
    } finally {
      // An upload that held its slot long spends 10 of the hour, whatever its end (section 5.2, step 4).
      if (job.slow) for (let n = 1; n < SLOW_UPLOAD_SPEND; n++) this.hourly.record(checks);
      release();
      await removeFiles(job.temps);
    }
  }

  /**
   * Section 5.5: steps 2 to 4 of section 5.2 with a fetch slot, 4 on the
   * server and 1 an account, in place of the intake slot and
   * `images:fetch` beside `images:new`, then the address checked and the
   * image fetched through the public way out, then steps 6 to 10 as an
   * upload's. The route has checked the path and that fetch by address is
   * on. A fetch whose decode took more than 10 seconds spends 10 of the
   * hour, as an upload's does. Its body is done within the fetch's 10.
   */
  async fetch(req: FetchRequest): Promise<UploadResult> {
    const { actor } = req;
    const page = await this.#writablePage(actor, req.pageId);
    if (!(await this.disk.free())) throw new ImageError(507, "storage_full");

    const checks = newImageChecks(actor.account, actor.campaign, page.ownerId === null);
    const fetches = fetchChecks(actor.account);
    this.#roomInHour(req.log, checks, IMAGE_LIMIT);
    this.#roomInHour(req.log, fetches, IMAGE_FETCH_LIMIT);
    const release = this.fetchSlots.acquire({ campaignId: actor.campaign, accountId: actor.account });
    this.hourly.record(checks);
    this.hourly.record(fetches);

    const job: AddJob = { slow: false, temps: [] };
    try {
      const intake = tempFile(this.tmpDir, "intake");
      job.temps.push(intake);
      if (req.signal?.aborted) throw new ImageError(400, "upload_aborted");
      const received = await fetchPublicImage(req.url, { way: this.#way, open: () => openIntakeFile(intake), timeoutMs: this.#fetchTimeoutMs, ...(req.signal ? { signal: req.signal } : {}) });
      return await this.#add(actor, req.pageId, page, intake, received, req.signal, job);
    } finally {
      if (job.slow) for (let n = 1; n < SLOW_UPLOAD_SPEND; n++) this.hourly.record(checks);
      release();
      await removeFiles(job.temps);
    }
  }

  /** Step 4's hourly check: room for one more in each of `checks`, else `429 rate_limited` naming `limit`, with one `rate limited` line as every other limit's refusal writes. */
  #roomInHour(log: FastifyBaseLogger, checks: ReadonlyArray<{ key: string; limit: number }>, limit: string): void {
    const wait = this.hourly.retryAfter(checks);
    if (wait === 0) return;
    log.info({ limit }, "rate limited");
    throw new ImageError(429, "rate_limited", { retryAfter: wait, extra: { limit } });
  }

  /**
   * Steps 6 to 10 for a body received into `intake`: a reuse of the same
   * bytes in the page's budget, or the budget's room, then the decoder, and
   * the files placed with the row. Every temporary file goes into
   * `job.temps` for the caller to delete, and a slow decode sets `job.slow`.
   */
  async #add(actor: Actor, pageId: string, page: UploadPage, intake: string, received: Received, signal: AbortSignal | undefined, job: AddJob): Promise<UploadResult> {
    const decodeOnce = async (): Promise<Decoded> => {
      // The decode's own run, from when it leaves the queue to the child's reply or the decode's failure: the wait behind
      // other accounts' decodes is theirs (D-261211-14), and the wait for the child's exit after it the server's.
      let started: number | null = null;
      let replied: number | null = null;
      try {
        const decoded = await this.decoder.decode(
          intake,
          this.tmpDir,
          signal,
          () => {
            started = this.#now();
          },
          () => {
            replied = this.#now();
          },
        );
        job.temps.push(decoded.full.path, ...(decoded.phone ? [decoded.phone.path] : []), decoded.small.path);
        return decoded;
      } finally {
        if (started !== null && (replied ?? this.#now()) - started > SLOW_DECODE_MS) job.slow = true;
      }
    };

    // Step 6: the budget's image of the same bytes, or room for a new one.
    const reuse = await withScope(this.#pool, actor, async (tx) => {
      const found = await findBySha(tx, actor.campaign, page.ownerId, received.sha256);
      if (found) return found;
      const budget = budgetOf(page.ownerId, this.#config);
      if ((await budgetBytes(tx, actor.campaign, page.ownerId)) >= budget.max) throw new ImageError(409, "image_space", { extra: { max: budget.max, cap: budget.cap } });
      return null;
    });

    let row: ImageRow | null = null;
    let reused = false;
    if (reuse) {
      // Step 9 for a reuse: the row read again under the lock the sweep takes exclusively.
      const kept = await this.#commit(actor, pageId, page, received.sha256, null);
      if (kept.kind === "kept") {
        row = kept.row;
        reused = true;
      }
    }
    if (!row) {
      const decoded = await decodeOnce();
      const placed = await placeFiles(this.dir, actor.campaign, decoded);
      let outcome: CommitOutcome;
      try {
        outcome = await this.#commit(actor, pageId, page, received.sha256, { id: placed.id, decoded });
      } catch (err) {
        // A commit whose answer was lost may have landed: its files stay, and the orphan sweep takes them if no row did.
        if (!(err instanceof CommitOutcomeUnknown)) await removeFiles(placed.paths);
        throw err;
      }
      if (outcome.kind !== "new") await removeFiles(placed.paths);
      if (outcome.kind === "gone") throw new Error("an upload with placed files found its image neither new nor kept");
      row = outcome.row;
      reused = outcome.kind === "kept";
    }
    return { facts: { id: row.id, width: row.width, height: row.height, phone: row.phone, still: row.still }, bytes: row.bytes, reused };
  }

  /**
   * Step 2: the write right, the campaign's lock in shared mode with the
   * role and archive read again, and the page under R with O, so a reader
   * who does not write it meets `403 read_only` and anyone else `404
   * not_found`, then the archive and the trash. The transaction ends before
   * a byte of the body is read.
   */
  async #writablePage(actor: Actor, pageId: string): Promise<UploadPage> {
    return withScope(this.#pool, actor, async (tx) => {
      await writerRole(tx, actor);
      const { archived } = await lockWriterRole(tx, actor);
      const { rows } = await tx.query<{ writes: boolean; owner_id: string | null; trashed: boolean }>(
        `select ${WRITES_BY_ROLE} as writes, p.owner_id, p.trashed_at is not null as trashed from pages p where p.campaign_id = $1 and p.id = $2`,
        [actor.campaign, pageId],
      );
      const row = rows[0];
      if (!row) throw new HttpError(404, "not_found");
      if (!row.writes) throw new HttpError(403, "read_only");
      if (archived) throw new HttpError(409, "campaign_archived");
      if (row.trashed) throw new HttpError(409, "page_in_trash");
      return { ownerId: row.owner_id };
    });
  }

  /**
   * Step 9: in one transaction, the campaign's lock shared, the page under
   * W again, the archive and the trash again, and the budget's image of
   * these bytes read again under that lock, which the sweep takes
   * exclusively. Present, it is kept and answered. Gone, a reuse the sweep
   * deleted, the caller decodes it as new. Otherwise the new row goes in,
   * a twin's conflict answered as a reuse, and the budget is read after
   * its trigger moved the bytes, past its limit rolling the whole back.
   */
  async #commit(
    actor: Actor,
    pageId: string,
    page: UploadPage,
    sha256: Buffer,
    made: { id: string; decoded: Decoded } | null,
  ): Promise<CommitOutcome> {
    return withScope(this.#pool, actor, async (tx) => {
      const { archived } = await lockWriterRole(tx, actor);
      const { rows } = await tx.query<{ trashed: boolean }>("select p.trashed_at is not null as trashed from pages p where p.campaign_id = $1 and p.id = $2 for key share", [actor.campaign, pageId]);
      const held = rows[0];
      if (!held) throw await refusedWrite(tx, actor.campaign, pageId);
      if (archived) throw new HttpError(409, "campaign_archived");
      if (held.trashed) throw new HttpError(409, "page_in_trash");
      const found = await findBySha(tx, actor.campaign, page.ownerId, sha256);
      if (found) {
        await keepImage(tx, found.id);
        return { kind: "kept", row: found };
      }
      if (!made) return { kind: "gone" };
      const { decoded } = made;
      const inserted = await insertImage(tx, {
        campaignId: actor.campaign,
        id: made.id,
        ownerId: page.ownerId,
        sha256,
        width: decoded.width,
        height: decoded.height,
        phone: decoded.phone !== null,
        still: decoded.still,
        bytes: countedBytes(decoded.full.bytes, decoded.phone?.bytes ?? null, decoded.small.bytes),
        createdBy: actor.account,
      });
      if (!inserted) {
        // A twin upload of the same bytes took the key first and committed, so its row is read as a reuse's.
        const twin = await findBySha(tx, actor.campaign, page.ownerId, sha256);
        if (!twin) throw new Error("an image's key conflicted with a row its budget's writer cannot read");
        await keepImage(tx, twin.id);
        return { kind: "kept", row: twin };
      }
      const budget = budgetOf(page.ownerId, this.#config);
      if ((await budgetBytes(tx, actor.campaign, page.ownerId)) > budget.max) throw new ImageError(409, "image_space", { extra: { max: budget.max, cap: budget.cap } });
      return { kind: "new", row: inserted };
    });
  }
}
