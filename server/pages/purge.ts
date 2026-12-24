import type { FastifyBaseLogger } from "fastify";
import type pg from "pg";
import { withTx } from "../auth/tx.ts";

/*
 * The purge (docs/design/m3-pages.md, sections 5.10, 5.11 and 6): pages in
 * the trash over 30 days, departed members' only-me pages once their 30
 * days end or their seat is freed, with their images once the departure's
 * last page is gone (docs/design/m4b-images.md, section 5.9), and link
 * rows detached over 30 days. It runs with no scope as the app's role,
 * through two definer functions the role alone may call: `hoard_purge_due()`
 * names the campaigns with something to purge, in ascending ID order, and
 * `hoard_purge_campaign()` purges one of them in a transaction of its own,
 * under that campaign's lock taken exclusively before any row, so the
 * purge never holds two campaigns' locks, and no page mutation of that
 * campaign is in flight meanwhile (OPUS-22, M3-ASTRA-07, SEC-06). Since
 * milestone 4b it also names the campaigns with an image unused for 48
 * hours or image files queued for the trash, which server/images/cleanup.ts
 * sweeps and moves after each campaign's purge. Since milestone 5 each
 * of its transactions runs under the system's hold of its campaign, so
 * the pages it takes leave open sockets before anything else of the
 * campaign runs (docs/design/m5-coediting.md, section 5.9).
 */

/** Runs one of the purge's transactions under its campaign's hold. */
export type PurgeHold = <T>(campaign: string, fn: () => Promise<T>) => Promise<T>;

/** The most pages and detached link rows one call purges. A call that fills either is followed by another (M3-ASTRA-12, SEC-13). */
export const PURGE_BATCH = { pages: 1_000, links: 5_000 } as const;

/** What the image cleanup adds to a purge run (docs/design/m4b-images.md, section 5.10). */
export type PurgeOptions = {
  /** Runs after each campaign, its purge failed or not, to sweep its unused images and move the files its deletions left. */
  then?: (campaignId: string) => Promise<void>;
  /** Read before each campaign and each call: true ends the run there, as the app closes (D-261212-11). */
  stopping?: () => boolean;
  /** The live socket's hold, which the app passes. Unset, each transaction runs alone. */
  hold?: PurgeHold;
};

/**
 * Purges every campaign with something due, one transaction a call, and
 * calls again for a campaign while a call filled either batch. Each
 * campaign with pages purged gets one `pages purged` line with its count,
 * once its last call commits. A campaign that fails is logged and left to
 * the next run, and the rest go on. After each campaign `then` runs, and
 * `stopping` ends the run early. The pages purged in all.
 */
export async function purgePages(pool: pg.Pool, log: Pick<FastifyBaseLogger, "info" | "warn">, opts: PurgeOptions = {}): Promise<number> {
  const stopping = opts.stopping ?? (() => false);
  const hold: PurgeHold = opts.hold ?? ((_campaign, fn) => fn());
  const { rows } = await pool.query<{ id: string }>("select c as id from hoard_purge_due() as c");
  let total = 0;
  for (const { id } of rows) {
    if (stopping()) break;
    let count = 0;
    try {
      while (!stopping()) {
        const batch = await hold(id, () =>
          withTx(pool, async (tx) => {
            const { rows: done } = await tx.query<{ pages_deleted: string; links_deleted: string }>("select pages_deleted, links_deleted from hoard_purge_campaign($1)", [id]);
            return { pages: Number(done[0]?.pages_deleted ?? 0), links: Number(done[0]?.links_deleted ?? 0) };
          }),
        );
        count += batch.pages;
        if (batch.pages < PURGE_BATCH.pages && batch.links < PURGE_BATCH.links) break;
      }
    } catch (err) {
      log.warn({ err, campaignId: id }, "page purge failed");
    }
    if (count > 0) log.info({ campaignId: id, count }, "pages purged");
    total += count;
    if (opts.then) await opts.then(id);
  }
  return total;
}
