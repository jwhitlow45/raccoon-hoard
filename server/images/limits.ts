/**
 * Sliding-window counters for the hourly limits on new images
 * (docs/design/m4b-images.md, section 7): 120 an hour an account, and 240
 * an hour for a campaign's DM pages together.
 *
 * These live in memory rather than in `rate_events`, as RaccoonVTT's
 * hourly limits do. A restart forgets them, which costs little: the window
 * is one hour, a deploy is rare, and nobody outside can cause a restart.
 * Each key keeps at most `limit` times, and empty keys are dropped on a
 * sweep, so memory stays bounded by the keys active in the last hour.
 *
 * `WindowLimiter` is copied from raccoon-vtt's server/assets/limits.ts at
 * commit 282963d130ec as it is. The keys are Hoard's: per account, not
 * per session or address, and per campaign for DM pages alone, so a
 * Player's limit never depends on what the DMs added (D-261208-115).
 */
export class WindowLimiter {
  readonly windowMs: number;
  #events = new Map<string, number[]>();
  #now: () => number;
  #lastSweep = 0;

  constructor(windowMs: number, now: () => number = Date.now) {
    this.windowMs = windowMs;
    this.#now = now;
  }

  /**
   * Seconds until every key has room for one more event, or 0 when all do.
   * Checking is separate from recording, so a request that is turned away
   * later (no free slot, say) does not spend the caller's budget.
   */
  retryAfter(checks: ReadonlyArray<{ key: string; limit: number }>): number {
    const now = this.#now();
    this.#sweep(now);
    let wait = 0;
    for (const { key, limit } of checks) {
      const times = this.#live(key, now);
      if (times.length >= limit) {
        const oldest = times[times.length - limit]!;
        wait = Math.max(wait, Math.ceil((oldest + this.windowMs - now) / 1000));
      }
    }
    return wait;
  }

  record(checks: ReadonlyArray<{ key: string; limit: number }>): void {
    const now = this.#now();
    for (const { key, limit } of checks) {
      const times = this.#live(key, now);
      times.push(now);
      if (times.length > limit) times.splice(0, times.length - limit);
      this.#events.set(key, times);
    }
  }

  /** How many events a key holds in the window, for the tests. */
  count(key: string): number {
    return this.#live(key, this.#now()).length;
  }

  #live(key: string, now: number): number[] {
    const times = this.#events.get(key);
    if (!times) return [];
    const cutoff = now - this.windowMs;
    let drop = 0;
    while (drop < times.length && times[drop]! <= cutoff) drop++;
    if (drop > 0) times.splice(0, drop);
    return times;
  }

  #sweep(now: number): void {
    if (now - this.#lastSweep < 60_000) return;
    this.#lastSweep = now;
    for (const key of [...this.#events.keys()]) {
      if (this.#live(key, now).length === 0) this.#events.delete(key);
    }
  }
}

/** New images an account adds in an hour, and a campaign's DM pages together (section 7). */
export const IMAGES_PER_HOUR = 120;
export const DM_IMAGES_PER_HOUR = 240;
/** Fetches by address an account makes in an hour, within `images:new` (section 7). */
export const FETCHES_PER_HOUR = 30;

/**
 * What an upload that held its slot long spends: one whose body took more
 * than 15 seconds or whose decode took more than 10 counts 10 of the
 * hour's 120, whatever its end, so time held costs more than a quick
 * upload (section 5.2, step 4, and 5.11).
 */
export const SLOW_UPLOAD_SPEND = 10;
export const SLOW_BODY_MS = 15_000;
export const SLOW_DECODE_MS = 10_000;

/**
 * The hourly limits a new image spends, by key: the account's, and for a
 * DM page the campaign's DM pages' as well. An only-me page's upload spends
 * the account's alone, so a member's own uploads never meet the DMs' count.
 */
export function newImageChecks(accountId: string, campaignId: string, dmPage: boolean): Array<{ key: string; limit: number }> {
  return [{ key: `images:new:${accountId}`, limit: IMAGES_PER_HOUR }, ...(dmPage ? [{ key: `images:new:dms:${campaignId}`, limit: DM_IMAGES_PER_HOUR }] : [])];
}

/** The hourly limit a fetch spends beside `newImageChecks()`: the account's 30, apart from its 120 new images (section 5.5). */
export function fetchChecks(accountId: string): Array<{ key: string; limit: number }> {
  return [{ key: `images:fetch:${accountId}`, limit: FETCHES_PER_HOUR }];
}
