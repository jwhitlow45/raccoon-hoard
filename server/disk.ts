import { statfsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/*
 * The free-disk stop for page text (docs/design/m3-pages.md, section 7,
 * D-261202-29): every write that can grow page text reads first whether
 * the database's disk has 2 GiB free, as uploads stop in RaccoonVTT, so
 * one campaign cannot fill the disk that Postgres and every other campaign
 * share.
 *
 * `hasFreeDisk()` is copied from raccoon-vtt's server/assets/quota.ts and
 * `checkDatabaseDisk()` from its server/config.ts, both at commit
 * 282963d130ec, reading DATABASE_DISK_DIR or the app's own folder.
 */

/** The free space under which a write that grows page text is refused (section 7). */
export const FREE_DISK_FLOOR = 2 * 1_024 * 1_024 * 1_024;

/** How long one reading of the free space stands (section 7). */
export const FREE_DISK_CACHE_MS = 10_000;

/** The app's own folder, which shares the database's disk in the usual one-disk setup, read when DATABASE_DISK_DIR is unset. */
export const APP_DIR = fileURLToPath(new URL("..", import.meta.url));

/** What `statfs()` answers that the check reads. Tests pass a stand-in. */
export type DiskStats = { bavail: number | bigint; bsize: number | bigint };
export type MeasureDisk = (dir: string) => Promise<DiskStats>;

/** Whether the volume holding `dir` has at least `minFreeBytes` free. */
export async function hasFreeDisk(dir: string, minFreeBytes: number, measure: MeasureDisk = statfs): Promise<boolean> {
  if (minFreeBytes <= 0) return true;
  const stats = await measure(dir);
  return Number(stats.bavail) * Number(stats.bsize) >= minFreeBytes;
}

/**
 * DATABASE_DISK_DIR, when set, must be a folder whose disk can be measured,
 * since every write that grows page text reads it first. A wrong path would
 * refuse every such write for as long as the server runs, each failed
 * check counting as a full disk, so the boot stops here instead, once. The
 * check at each write still fails closed.
 */
export function checkDatabaseDisk(config: { DATABASE_DISK_DIR?: string | undefined }, measure: (dir: string) => unknown = statfsSync): void {
  const dir = config.DATABASE_DISK_DIR;
  if (dir === undefined) return;
  try {
    measure(dir);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`DATABASE_DISK_DIR must be a folder on the database's disk that the server can read: ${reason}`);
  }
}

/**
 * The database's disk as the page routes read it: free or not, from one
 * `statfs()` that stands for 10 seconds, so a burst of saves costs one
 * reading. A reading that fails counts as a full disk, so the stop fails
 * closed, and it is not kept, so the next write reads again.
 */
export class FreeDisk {
  readonly #dir: string;
  readonly #measure: MeasureDisk;
  readonly #now: () => number;
  #reading: { at: number; free: Promise<boolean> } | null = null;

  constructor(dir: string | undefined, measure: MeasureDisk = statfs, now: () => number = Date.now) {
    this.#dir = dir ?? APP_DIR;
    this.#measure = measure;
    this.#now = now;
  }

  async free(): Promise<boolean> {
    const at = this.#now();
    const last = this.#reading;
    if (last && at - last.at < FREE_DISK_CACHE_MS) return last.free;
    const free = hasFreeDisk(this.#dir, FREE_DISK_FLOOR, this.#measure).catch(() => {
      if (this.#reading?.free === free) this.#reading = null;
      return false;
    });
    this.#reading = { at, free };
    return free;
  }
}
