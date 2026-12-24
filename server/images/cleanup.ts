import type { Dirent } from "node:fs";
import { readdir, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";
import type { ImageSize } from "#shared/images.ts";
import { withTx } from "../auth/tx.ts";
import { FREE_DISK_FLOOR, hasFreeDisk, type MeasureDisk } from "../disk.ts";
import { purgePages, type PurgeHold } from "../pages/purge.ts";
import {
  campaignFolder,
  imageFolder,
  isImageId,
  readImageFileName,
  storedImageFile,
  storedImagePaths,
  trashedCampaignFolder,
  trashedImageFile,
  trashedImagePaths,
  type ImageFile,
} from "./paths.ts";
import { emptyTrashEarly, moveFile, moveFolder, purgeTrash, trashDay } from "./trash.ts";

/*
 * The cleanup of images (docs/design/m4b-images.md, section 5.10,
 * D-261208-122). Every part runs with no scope as the app's role, through
 * the definers the role alone may call, and each answers nothing to a
 * caller in a scope.
 *
 * - **The sweep:** an image no page has used for 48 hours is deleted, at
 *   most 1,000 a call of `hoard_sweep_images()`, each call a transaction
 *   of its own under the campaign's lock taken exclusively, after the
 *   campaign's page purge in the hourly cleanup.
 * - **The mover:** no file moves on a deletion's word. The delete triggers
 *   queue an image's files, or a deleted campaign's folder, in the
 *   deleting transaction, so only a deletion that committed leaves a row,
 *   and the mover reads the queue itself (`hoard_files_gone()`), moves
 *   each file to the trash and then deletes the rows it moved
 *   (`hoard_files_moved()`). It runs after each account deletion and
 *   campaign deletion that answered, and in each hourly cleanup for every
 *   campaign the purge names, a campaign with files queued among them,
 *   after its purge and sweep whether they failed or not, since the queue
 *   holds only what committed (D-261212-10). A deletion whose commit's
 *   answer was lost moves nothing then: the next hourly cleanup reads the
 *   queue and moves what committed.
 * - **The trash** (server/images/trash.ts): days deleted 48 hours after
 *   they end, and under IMAGE_DIR's 2 GiB floor, files that waited 2 hours
 *   first.
 * - **Orphans:** weekly and an hour after each start, files under
 *   `campaigns/` that no row names and that are more than 24 hours old
 *   move to the trash, so a file whose row never committed, or whose
 *   deletion committed while the server was stopped, goes, while an upload
 *   whose files are placed and whose row is still to commit, or whose
 *   commit's answer was lost, is never touched. A run that finds campaign
 *   folders and a row for none of them is skipped with a warn line, since
 *   that is a server started on the wrong database or an empty one, whose
 *   sweep would move every file (D-261212-9).
 *
 * A failure is logged with its code alone, never its message, which for a
 * file names the file (section 9), and the next run tries again. A stop
 * ends a run early: `close()` sets a flag that each part reads before each
 * campaign and each batch, and the orphan sweep's walk and the early
 * emptying before each file, so the app's close waits for one batch at
 * most, and what is left waits for the next run (D-261212-11,
 * M4B5-ASTRA-02).
 */

/** What the cleanup writes its lines to. */
export type CleanupLog = Pick<FastifyBaseLogger, "info" | "warn">;

/** The most images one call of `hoard_sweep_images()` deletes, and files `hoard_files_gone()` answers (section 5.10). */
export const CLEANUP_BATCH = 1_000;

/** How old a file no row names must be before the orphan sweep moves it (section 5.10). */
export const ORPHAN_AGE_MS = 24 * 3_600_000;

/** When the orphan sweep runs: an hour after each start, then weekly (section 5.10). */
export const ORPHAN_TIMES = { afterBootMs: 3_600_000, everyMs: 7 * 24 * 3_600_000 } as const;

/** A campaign folder's two-character folders, one for each start of an image ID. */
const PREFIX = /^[0-9a-f]{2}$/;

/** A failure's code for a log line: a file's error code or a database's SQLSTATE, never a message, which can name a file. */
function codeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function listFolder(folder: string): Promise<Dirent[]> {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch (err) {
    if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return [];
    throw err;
  }
}

type Queued = { image_id: string | null; pipeline: number | null; phone: boolean | null };

export type ImageCleanupOptions = {
  pool: pg.Pool;
  /** IMAGE_DIR. */
  dir: string;
  log: CleanupLog;
  /** How the floor reads IMAGE_DIR's disk. Unset, `statfs()`. Tests pass a stand-in. */
  measureDisk?: MeasureDisk;
  /** The clock the trash, its days and the orphans' age read. Tests move it. */
  now?: () => number;
  /** The system's hold of a campaign on its executor, which each of the purge's transactions runs under (docs/design/m5-coediting.md, section 5.9). */
  hold?: PurgeHold;
};

/** The image cleanup's parts, shared by the hourly cleanup, the deletions' routes, the orphan sweep and the admin command. */
export class ImageCleanup {
  readonly #pool: pg.Pool;
  readonly #dir: string;
  readonly #log: CleanupLog;
  readonly #measure: MeasureDisk | undefined;
  readonly #now: () => number;
  readonly #hold: PurgeHold | undefined;
  readonly #pending = new Set<Promise<void>>();
  #hourly: Promise<void> | null = null;
  #orphans: Promise<number> | null = null;
  #closing = false;

  constructor(opts: ImageCleanupOptions) {
    this.#pool = opts.pool;
    this.#dir = opts.dir;
    this.#log = opts.log;
    this.#measure = opts.measureDisk;
    this.#now = opts.now ?? Date.now;
    this.#hold = opts.hold;
  }

  /**
   * The hourly cleanup's share: under the disk floor the trash that waited
   * 2 hours first, then each campaign the purge names, its pages purged,
   * its unused images swept and the files its deletions left moved, and
   * last the trash's days past their 48 hours. One run at a time: a call
   * while one runs answers that run. It never fails, since each part logs
   * its own failure.
   */
  hourly(): Promise<void> {
    this.#hourly ??= this.#hourlyRun().finally(() => {
      this.#hourly = null;
    });
    return this.#hourly;
  }

  async #hourlyRun(): Promise<void> {
    await this.#emptyEarlyUnderFloor();
    try {
      await purgePages(this.#pool, this.#log, {
        // The queue holds only what committed, so a purge or sweep that failed, a lost commit's answer among them, still has its campaign's queue moved.
        then: async (campaignId) => {
          await this.sweep(campaignId);
          await this.#moveLogged(campaignId);
        },
        stopping: () => this.#closing,
        ...(this.#hold ? { hold: this.#hold } : {}),
      });
    } catch (err) {
      // The purge's list of campaigns failed, as the whole hourly cleanup's line names it, and the trash still runs.
      this.#log.warn({ err }, "hourly cleanup failed");
    }
    if (this.#closing) return;
    try {
      const days = await purgeTrash(this.#dir, this.#now());
      if (days.length > 0) this.#log.info({ days: days.length }, "image trash emptied");
    } catch (err) {
      this.#log.warn({ code: codeOf(err) }, "image trash failed");
    }
  }

  /** Empties the trash that waited 2 hours, when IMAGE_DIR's disk is under the floor. A reading that fails empties nothing early. */
  async #emptyEarlyUnderFloor(): Promise<void> {
    let short: boolean;
    try {
      short = !(await hasFreeDisk(this.#dir, FREE_DISK_FLOOR, this.#measure));
    } catch (err) {
      this.#log.warn({ code: codeOf(err) }, "image trash failed");
      return;
    }
    if (!short) return;
    try {
      const days = await emptyTrashEarly(this.#dir, this.#now(), () => this.#closing);
      if (days.length > 0) this.#log.warn({ days: days.length }, "image trash emptied early");
    } catch (err) {
      this.#log.warn({ code: codeOf(err) }, "image trash failed");
    }
  }

  /**
   * Sweeps one campaign's images unused for 48 hours, a call at a time,
   * calling again while a call is full, and writes `images swept` with the
   * count and the counted bytes. Whether every call committed: a failure,
   * a lost commit's answer among them, writes `image sweep failed`.
   */
  async sweep(campaignId: string): Promise<boolean> {
    let count = 0;
    let bytes = 0;
    let ok = true;
    try {
      while (!this.#closing) {
        const swept = await withTx(this.#pool, async (tx) => (await tx.query<{ bytes: number }>("select bytes from hoard_sweep_images($1)", [campaignId])).rows);
        count += swept.length;
        bytes += swept.reduce((sum, row) => sum + row.bytes, 0);
        if (swept.length < CLEANUP_BATCH) break;
      }
    } catch (err) {
      ok = false;
      this.#log.warn({ err, campaignId }, "image sweep failed");
    }
    if (count > 0) this.#log.info({ campaignId, count, bytes }, "images swept");
    return ok;
  }

  /**
   * The mover for one campaign: the files its committed deletions queued,
   * a deleted campaign's folder first, each moved to today's trash under
   * its own path, then their rows deleted, a batch at a time. A file
   * already gone from its place counts as moved, so a run cut off midway
   * finishes on the next. Writes `image files moved` with the files it
   * moved, and answers them. A failure throws, leaving the batch's rows.
   */
  async move(campaignId: string): Promise<number> {
    let moved = 0;
    try {
      while (!this.#closing) {
        const { rows } = await this.#pool.query<Queued>("select image_id, pipeline, phone from hoard_files_gone($1)", [campaignId]);
        if (rows.length === 0) break;
        const at = new Date(this.#now());
        const day = trashDay(at);
        const images: string[] = [];
        let folder = false;
        for (const row of rows) {
          if (row.image_id === null) {
            moved += await moveFolder(campaignFolder(this.#dir, campaignId), trashedCampaignFolder(this.#dir, day, campaignId), at);
            folder = true;
            continue;
          }
          const image = { campaignId, id: row.image_id, pipeline: row.pipeline ?? 0, phone: row.phone === true };
          const [from, to] = [storedImagePaths(this.#dir, image), trashedImagePaths(this.#dir, day, image)];
          for (const [source, target] of [
            [from.full, to.full],
            [from.phone, to.phone],
            [from.small, to.small],
          ] as const) {
            if (source !== null && target !== null && (await moveFile(source, target, at))) moved++;
          }
          images.push(row.image_id);
        }
        let settled = 0;
        if (folder) settled += (await this.#pool.query<{ n: number }>("select hoard_files_moved($1, null) as n", [campaignId])).rows[0]?.n ?? 0;
        if (images.length > 0) settled += (await this.#pool.query<{ n: number }>("select hoard_files_moved($1, $2::uuid[]) as n", [campaignId, images])).rows[0]?.n ?? 0;
        // A full batch reads the queue again, unless no row of it went, which would read the same rows for ever.
        if (rows.length < CLEANUP_BATCH || settled === 0) break;
      }
    } finally {
      if (moved > 0) this.#log.info({ campaignId, count: moved }, "image files moved");
    }
    return moved;
  }

  async #moveLogged(campaignId: string): Promise<void> {
    try {
      await this.move(campaignId);
    } catch (err) {
      this.#log.warn({ campaignId, code: codeOf(err) }, "image move failed");
    }
  }

  /**
   * The mover for each campaign a committed deletion named, one at a time
   * in ID order, each failure logged. An ID from a request's URL may be in
   * capitals, which the database takes and a folder's name never holds.
   */
  async afterDeletion(campaignIds: readonly string[]): Promise<void> {
    for (const id of [...new Set(campaignIds.map((c) => c.toLowerCase()))].sort()) await this.#moveLogged(id);
  }

  /** `afterDeletion()` without waiting, for a route that answers once its deletion commits. `settled()` waits for it. */
  moveAfter(campaignIds: readonly string[]): void {
    const run = this.afterDeletion(campaignIds).finally(() => this.#pending.delete(run));
    this.#pending.add(run);
  }

  /** Resolves once every move `moveAfter()` started, and any hourly run or orphan sweep in flight, has ended. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#pending, this.#hourly, this.#orphans]);
  }

  /**
   * The orphan sweep: each campaign folder listed, the IDs that still have
   * rows asked of `hoard_campaign_rows()` and `hoard_image_rows()`, and
   * every file the server writes that no row names and that is more than
   * 24 hours old moved to the trash under its own path. A deleted
   * campaign's folder goes once nothing younger is left in it. Names the
   * server never writes are left alone. A campaign whose folder fails is
   * logged and the rest go on. A run that finds campaign folders and a row
   * for none of them moves nothing and writes `image orphan sweep
   * skipped`. Writes `image files cleaned` with the files it moved, and
   * answers them. One run at a time, and it never fails, since it logs its
   * own failures.
   */
  orphans(): Promise<number> {
    this.#orphans ??= this.#orphansRun().finally(() => {
      this.#orphans = null;
    });
    return this.#orphans;
  }

  async #orphansRun(): Promise<number> {
    let names: string[];
    const live = new Set<string>();
    try {
      names = (await listFolder(imageFolder(this.#dir, "campaigns")))
        .filter((entry) => entry.isDirectory() && isImageId(entry.name))
        .map((entry) => entry.name)
        .sort();
      for (const ids of chunks(names, CLEANUP_BATCH)) {
        const { rows } = await this.#pool.query<{ id: string }>("select r as id from hoard_campaign_rows($1::uuid[]) r", [ids]);
        for (const row of rows) live.add(row.id);
      }
    } catch (err) {
      this.#log.warn({ code: codeOf(err) }, "image orphan sweep failed");
      return 0;
    }
    // IMAGE_DIR belongs to one database. Folders none of whose campaigns it
    // knows mean a server on the wrong database or an empty one, where every
    // file would look like an orphan, so the run moves nothing. Folders left
    // by campaigns that were all deleted wait too, logged each run: a rare
    // leak, taken over deleting everything (D-261212-9).
    if (names.length > 0 && live.size === 0) {
      this.#log.warn({ folders: names.length }, "image orphan sweep skipped");
      return 0;
    }
    const now = this.#now();
    let cleaned = 0;
    for (const campaignId of names) {
      if (this.#closing) break;
      try {
        cleaned += await this.#cleanCampaign(campaignId, live.has(campaignId), now);
      } catch (err) {
        // A folder the server cannot read stops only its own campaign, and the next run tries it again.
        this.#log.warn({ campaignId, code: codeOf(err) }, "image orphan sweep failed");
      }
    }
    if (cleaned > 0) this.#log.info({ count: cleaned }, "image files cleaned");
    return cleaned;
  }

  /**
   * One campaign folder's orphans moved, and the folder of a deleted
   * campaign removed once they leave it empty. It walks the folder and
   * settles the old files it finds a batch of a thousand at a time: the
   * rows asked about their IDs, for a live campaign, and those no row names
   * moved. A stop is read before each batch, each two-character folder
   * and each file the walk looks at, so after it no question starts, no
   * file moves and the walk reads no further file (M4B5-ASTRA-02).
   */
  async #cleanCampaign(campaignId: string, live: boolean, now: number): Promise<number> {
    const folder = campaignFolder(this.#dir, campaignId);
    const before = now - ORPHAN_AGE_MS;
    const at = new Date(now);
    const day = trashDay(at);
    let moved = 0;
    let batch: Array<ImageFile & { size: ImageSize }> = [];
    const settle = async (): Promise<boolean> => {
      if (this.#closing) return false;
      let orphans = batch;
      if (live) {
        const { rows } = await this.#pool.query<{ id: string }>("select r as id from hoard_image_rows($1, $2::uuid[]) r", [campaignId, [...new Set(batch.map((file) => file.id))]]);
        const named = new Set(rows.map((row) => row.id));
        orphans = batch.filter((file) => !named.has(file.id));
      }
      for (const file of orphans) {
        if (await moveFile(storedImageFile(this.#dir, file, file.size), trashedImageFile(this.#dir, day, file, file.size), at)) moved++;
      }
      batch = [];
      return true;
    };
    const prefixes = (await listFolder(folder)).filter((entry) => entry.isDirectory() && PREFIX.test(entry.name)).map((entry) => entry.name);
    for (const prefix of prefixes) {
      if (this.#closing) return moved;
      for (const entry of await listFolder(join(folder, prefix))) {
        // Young files and failed stats never fill a batch, so a campaign of them alone would walk on past a stop without this.
        if (this.#closing) return moved;
        const named = entry.isFile() ? readImageFileName(entry.name) : null;
        if (named === null || named.id.slice(0, 2) !== prefix) continue;
        const file = { campaignId, id: named.id, pipeline: named.pipeline, size: named.size };
        const modified = await stat(storedImageFile(this.#dir, file, file.size)).then(
          (s) => s.mtimeMs,
          () => null,
        );
        if (modified === null || modified >= before) continue;
        batch.push(file);
        if (batch.length === CLEANUP_BATCH && !(await settle())) return moved;
      }
    }
    if (batch.length > 0 && !(await settle())) return moved;
    // A live campaign's empty folders stay, since an upload makes its folder and then renames a file into it.
    if (!live) {
      for (const prefix of prefixes) await rmdir(join(folder, prefix)).catch(() => undefined);
      await rmdir(folder).catch(() => undefined);
    }
    return moved;
  }

  /**
   * How many of the files the image rows name are not at their place, the
   * small file from pipeline 2 on (m4b-covers.md, section 11), for
   * finish-restore's --images-missing, which finishes a restore that could
   * not put every file back (D-261212-17).
   */
  async missingFiles(): Promise<number> {
    const { rows } = await this.#pool.query<{ campaign_id: string; id: string; pipeline: number; phone: boolean }>("select campaign_id, id, pipeline, phone from public.assets");
    let missing = 0;
    for (const row of rows) {
      const paths = storedImagePaths(this.#dir, { campaignId: row.campaign_id, id: row.id, pipeline: row.pipeline, phone: row.phone });
      for (const file of [paths.full, paths.phone, row.pipeline >= 2 ? paths.small : null]) {
        if (file !== null && !(await stat(file).then((s) => s.isFile(), () => false))) missing++;
      }
    }
    return missing;
  }

  /**
   * Stops each run at its next campaign, batch, or folder or file of the
   * orphan walk, and waits for the one in flight, as the app closes, before
   * its pool ends.
   */
  async close(): Promise<void> {
    this.#closing = true;
    await this.settled();
  }
}
