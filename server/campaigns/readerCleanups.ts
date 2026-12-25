import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { HttpError } from "../auth/http.ts";
import { unwatched, withTx } from "../auth/tx.ts";

/*
 * The second step of a leave (docs/design/m4-audiences.md, section 2,
 * D-261223-44). A Player who leaves, is removed or stops being a Player
 * comes out of at most 2,000 reader list rows in the leave's own
 * transaction, which in nearly every campaign is all of them. What is left
 * stays open in `reader_cleanups`, and this queue takes it out in calls of
 * `hoard_clean_readers()`, 2,000 rows each, each in a transaction of its
 * own under the campaign's lock, with a pause between calls so that the
 * campaign's other writes get their turn. A name left in a list changes
 * nothing anybody reads, so the queue is for order, not for access.
 *
 * The process has one queue and one loop. Each turn takes the cleanup at
 * the front, makes one call, and puts the cleanup at the back while the
 * call answers it still open, so two large cleanups take turns. A cleanup
 * whose calls take nothing three times in a row is given up to the sweep,
 * so one that makes no progress does not take the campaign's lock after
 * every pause. A cleanup stands in the
 * queue once: a refused rejoin moves it to the front and starts no second
 * loop, which would take the campaign's lock back to back. A call whose
 * cleanup another runner ended does nothing, so the sweep, a commit's
 * call and a move to the front can name the same cleanup safely. A sweep
 * at the start and every hour queues every open cleanup, which finishes
 * what a crash or a failed call left.
 */

/** One call's rows, the most `hoard_clean_readers()` takes out. */
export const CLEANUP_BATCH = 2000;

/** The pause between two calls, so a campaign's saves and reads take the lock between batches. */
const PAUSE_MS = 100;

/** How many calls in a row may take nothing and leave a cleanup open before the queue gives it up to the sweep. */
const STALL_TRIES = 3;

/** The refusal of `hoard_clean_readers()` for an account that is a Player there again, which leaves the cleanup open. */
const PLAYER_AGAIN = "reader_cleanups_player";

/** The refusal of `hoard_wait_for_cleanup()` for a Player whose cleanup is still open. */
const CLEANUP_OPEN = "campaign_member_waits";

/** How long a refused join or role change waits before it tries again. A cleanup of 50,000 lists takes about 25 calls. */
const CLEANUP_RETRY_SECONDS = 2;

export type CleanupLog = {
  warn(fields: Record<string, unknown>, msg: string): void;
  error(fields: Record<string, unknown>, msg: string): void;
};

/** A queued cleanup, with how many calls in a row took nothing and left it open. */
type Cleanup = { campaignId: string; accountId: string; stalls: number };

/** What one call answered: the rows it took out, and whether the cleanup is still open. */
type Answer = { taken: number; leftOpen: boolean };

/** A cleanup's place in the queue. Both IDs lowered, since a route's campaign comes from its path in whatever case it was sent. */
const keyOf = (c: Pick<Cleanup, "campaignId" | "accountId">) => `${c.campaignId.toLowerCase()} ${c.accountId.toLowerCase()}`;

export class ReaderCleanups {
  readonly #pool: pg.Pool;
  readonly #log: CleanupLog;
  readonly #pauseMs: number;
  /** The queue in its order, each cleanup once. */
  #queue = new Map<string, Cleanup>();
  #running: Promise<void> | null = null;
  #closed = false;

  constructor(opts: { pool: pg.Pool; log: CleanupLog; pauseMs?: number }) {
    this.#pool = opts.pool;
    this.#log = opts.log;
    this.#pauseMs = opts.pauseMs ?? PAUSE_MS;
  }

  /** Queues, at the back, the cleanups a committed membership change may have left open. */
  after(campaignId: string, accountIds: readonly string[]): void {
    for (const accountId of accountIds) {
      const cleanup = { campaignId, accountId, stalls: 0 };
      if (!this.#queue.has(keyOf(cleanup))) this.#queue.set(keyOf(cleanup), cleanup);
    }
    this.#start();
  }

  /**
   * Moves a cleanup to the front, queuing it when it is not there, for a
   * rejoin it refused. A queued cleanup keeps its count of calls that took
   * nothing, so retries cannot keep a cleanup with no progress going.
   */
  hurry(campaignId: string, accountId: string): void {
    const key = keyOf({ campaignId, accountId });
    const cleanup = this.#queue.get(key) ?? { campaignId, accountId, stalls: 0 };
    const rest = [...this.#queue].filter(([other]) => other !== key);
    this.#queue = new Map([[key, cleanup], ...rest]);
    this.#start();
  }

  /** Queues every open cleanup, oldest first, behind those queued already. */
  async sweep(): Promise<void> {
    const { rows } = await this.#pool.query<{ campaign_id: string; account_id: string }>("select campaign_id, account_id from hoard_open_reader_cleanups()");
    for (const row of rows) this.after(row.campaign_id, [row.account_id]);
  }

  /** Resolves once the queue is empty, for a process that exits after its command, and for tests. */
  async drained(): Promise<void> {
    while (this.#running) await this.#running;
  }

  /** Stops after the call in flight. A cleanup left open waits for the next start's sweep. */
  async close(): Promise<void> {
    this.#closed = true;
    await this.drained();
  }

  #start(): void {
    if (this.#running || this.#closed) return;
    // The loop keeps the context of the request that started it, whose `{ done }` (server/auth/tx.ts, POOL-BUSY) its
    // commits can then mark. That changes no answer, so it stays: `after()` runs once the request's own work committed,
    // and the request `hurry()` serves answers `429 busy` without taking another connection. It starts outside the
    // request's hold's watch, whose write has ended, so its transactions tell that watch nothing.
    this.#running = unwatched(() => this.#loop()).finally(() => {
      this.#running = null;
      if (this.#queue.size > 0) this.#start();
    });
  }

  async #loop(): Promise<void> {
    for (let first = true; ; first = false) {
      // The pause comes before the next cleanup is taken, so a move to the front or a close during it counts.
      if (!first) await new Promise((resolve) => setTimeout(resolve, this.#pauseMs));
      if (this.#closed) return;
      const next = this.#queue.values().next();
      if (next.done) return;
      const cleanup = next.value;
      this.#queue.delete(keyOf(cleanup));
      const answer = await this.#call(cleanup);
      if (!answer?.leftOpen) continue;
      // Counted even when a refused rejoin queued the cleanup again while the call ran, which keeps its place.
      const stalls = answer.taken > 0 ? 0 : cleanup.stalls + 1;
      if (stalls < STALL_TRIES) {
        this.#queue.set(keyOf(cleanup), { ...(this.#queue.get(keyOf(cleanup)) ?? cleanup), stalls });
      } else {
        this.#queue.delete(keyOf(cleanup));
        this.#log.warn({ campaignId: cleanup.campaignId, accountId: cleanup.accountId }, "reader cleanup took nothing in three calls and waits for the sweep");
      }
    }
  }

  /**
   * One call and its answer, or null for a failure, which is logged with
   * both IDs and leaves the cleanup to the next sweep. Milestone 5's hold setting
   * belongs here, set in this transaction alone, and never in the function,
   * whose first call runs inside the leave's own transaction.
   */
  async #call(cleanup: Cleanup): Promise<Answer | null> {
    const ids = { campaignId: cleanup.campaignId, accountId: cleanup.accountId };
    try {
      const { rows } = await withTx(this.#pool, (tx) =>
        tx.query<{ taken: number; left_open: boolean }>("select taken, left_open from hoard_clean_readers($1, $2)", [ids.campaignId, ids.accountId]),
      );
      return rows[0] ? { taken: rows[0].taken, leftOpen: rows[0].left_open } : null;
    } catch (err) {
      const { code, constraint } = err as { code?: unknown; constraint?: unknown };
      if (constraint === PLAYER_AGAIN) this.#log.error(ids, "reader cleanup left open: the account is a Player there again");
      else this.#log.warn({ ...ids, code }, "reader cleanup batch failed");
      return null;
    }
  }
}

const attached = new WeakMap<FastifyInstance, ReaderCleanups>();

/** Gives the app its queue, which tests reach through `readerCleanupsOf()`, as `imageCleanupOf()` does. */
export function attachReaderCleanups(app: FastifyInstance, cleanups: ReaderCleanups): void {
  attached.set(app, cleanups);
}

/** The app's queue of reader cleanups. */
export function readerCleanupsOf(app: FastifyInstance): ReaderCleanups {
  const cleanups = attached.get(app);
  if (!cleanups) throw new Error("the app has no queue of reader cleanups");
  return cleanups;
}

/**
 * Runs a write that may make `accountId` a Player in `campaignId`. While the
 * account's cleanup there is open, the trigger refuses it, and this answers
 * `429 busy` with `Retry-After`, saying nothing of why, and moves the
 * cleanup to the front of the queue.
 */
export async function waitingForCleanup<T>(cleanups: Pick<ReaderCleanups, "hurry">, campaignId: string, accountId: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    const { code, constraint } = err as { code?: unknown; constraint?: unknown };
    if (code !== "23514" || constraint !== CLEANUP_OPEN) throw err;
    cleanups.hurry(campaignId, accountId);
    throw new HttpError(429, "busy", { retryAfter: CLEANUP_RETRY_SECONDS });
  }
}
