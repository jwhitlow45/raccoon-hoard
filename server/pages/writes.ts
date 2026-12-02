import type { FastifyBaseLogger } from "fastify";
import { HttpError } from "../auth/http.ts";

/*
 * `page:writes` (docs/design/m3-pages.md, sections 4 and 7): 120 writes a
 * minute per session on every route that writes a page, in memory as the
 * everyday limiter is, so autosave's at most 12 saves a minute for a page
 * leave room for several pages at once while a stuck loop stops within a
 * minute. A restart forgets the counts, as it forgets the everyday
 * limiter's.
 */

/** Writes one session may make in a window. */
export const PAGE_WRITES_PER_MINUTE = 120;
const WINDOW_MS = 60_000;

/** Windows kept before a sweep drops the ended ones, so sessions that stopped writing cost nothing for long. */
const SWEEP_AT = 10_000;

/**
 * A fixed window per session, as @fastify/rate-limit counts the everyday
 * limit: the first write opens a minute, and the 121st within it is
 * refused until the minute ends.
 */
export class PageWrites {
  readonly #windows = new Map<string, { start: number; n: number }>();
  readonly #now: () => number;
  readonly #limit: number;

  constructor(opts: { now?: () => number; limit?: number } = {}) {
    this.#now = opts.now ?? Date.now;
    this.#limit = opts.limit ?? PAGE_WRITES_PER_MINUTE;
  }

  /**
   * Counts one write of the session, or throws `429 rate_limited` with
   * Retry-After once its minute holds 120, after one `rate limited` line
   * naming the family, never the session (Appendix J).
   */
  take(sessionId: string, log: Pick<FastifyBaseLogger, "info">): void {
    const now = this.#now();
    if (this.#windows.size >= SWEEP_AT) this.#sweep(now);
    const window = this.#windows.get(sessionId);
    if (!window || now - window.start >= WINDOW_MS) {
      this.#windows.set(sessionId, { start: now, n: 1 });
      return;
    }
    if (window.n >= this.#limit) {
      log.info({ limit: "page:writes" }, "rate limited");
      throw new HttpError(429, "rate_limited", { retryAfter: Math.max(1, Math.ceil((window.start + WINDOW_MS - now) / 1_000)) });
    }
    window.n += 1;
  }

  /** How many sessions' windows are kept, for the test of the sweep. */
  get tracked(): number {
    return this.#windows.size;
  }

  #sweep(now: number): void {
    for (const [key, window] of this.#windows) if (now - window.start >= WINDOW_MS) this.#windows.delete(key);
  }
}
