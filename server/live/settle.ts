import pg from "pg";
import { SETTLE } from "#shared/live/limits.ts";
import type { CommitRecord } from "../auth/tx.ts";
import { closeClient } from "../db.ts";

/**
 * Settling a COMMIT whose answer was lost (docs/design/m5-coediting.md,
 * section 5.2, D-261222-133). The task that sent it keeps its executor,
 * reads `pg_xact_status()` of the transaction for 10 seconds, then ends
 * its backend with `pg_terminate_backend()` and reads again until the
 * status is no longer in progress. Nothing of the campaign runs
 * meanwhile, so no open reads access a write still in flight may change.
 *
 * It reads on a connection of its own, outside the app's pool, since
 * writes waiting on the campaign's lock can hold all 10 of the pool's
 * until their 30-second query timeout, and the task would then wait on
 * writes that wait on it (M5-LOST-COMMIT-CONNECTION, D-261223-134). It
 * connects as the app's role, the role of every pooled backend, which may
 * signal its own backends and read their transaction IDs. It opens at the
 * first settle and stays open, so it takes the boot's owner client's
 * place among the database's 22 connections once the server serves
 * (section 7, Connections).
 *
 * That connection may itself be lost, or busy with another campaign's
 * settle, or the database may not answer at all. Each connect and each
 * read gives up after 2 seconds, a lost connection is opened again at the
 * next read, and a settle that has read no final status after 20 seconds
 * answers `unknown`. The caller treats an unknown outcome as one that
 * narrowed: it never leaves a socket a document it may have lost. Its
 * caller then follows that transaction in the background with `follow()`,
 * at pauses growing from 1 second to a minute, until its status reads
 * final or the server stops, so a write that lands late is rechecked then
 * and not only at the 60-second check (D-261223-134). A follow that reads
 * the transaction still running past the settle's deadline, counted from
 * the settle's start, asks once for the same guarded ending of its
 * backend, when the settle never asked: a backend left idle in its
 * transaction while the database could not be reached would otherwise
 * live as long as TCP keeps it, about two hours by default, and the page
 * answer `busy` that long (LIVE-ANSWERS-OPUS-14).
 *
 * Each connection it ends is ended with `closeClient()`, so a peer that
 * stops answering never holds the server's shutdown.
 *
 * Ending a backend is a guarded request at a later read, not at the
 * moment the database answers again: one statement asks
 * `pg_terminate_backend()` to signal the process ID only where
 * `pg_stat_activity` still shows it running that transaction. The check
 * and the signal are two steps inside Postgres, so a backend that ends
 * between them, its process ID perhaps given to another backend in that
 * moment, can still be signalled, and an answer of true says only that
 * the signal was sent. The next read of the transaction's status tells
 * how it ended (LIVE-ANSWERS-SOL-07).
 */

export type SettleLog = { warn(fields: Record<string, unknown>, msg: string): void };

/**
 * How a transaction ended, whether its backend was ended first, and how
 * long the settle took. `unknown` is a status not read within the
 * settle's bound, a status Postgres no longer keeps, or a settler closed
 * with the app. `asked` is whether the settle asked for its backend's
 * ending, which a follow then does not ask again.
 */
export type Settled = { outcome: "committed" | "aborted" | "unknown"; terminated: boolean; tookMs: number; asked: boolean };

/** One read of a transaction's status: final, still running, or no longer kept, which only a long-finished one is. */
type Status = "committed" | "aborted" | "running" | "forgotten";

/** The settle's waits, as `SETTLE` gives them. */
export type SettleLimits = { readonly [K in keyof typeof SETTLE]: number };

export type SettleOptions = Partial<SettleLimits> & { now?: () => number };

export class Settler {
  readonly #config: pg.ClientConfig;
  readonly #log: SettleLog;
  readonly #limits: SettleLimits;
  readonly #now: () => number;
  #client: pg.Client | null = null;
  #connecting: Promise<pg.Client> | null = null;
  #closed = false;

  /** `config` is the app pool's own, so this connection reaches the same database as the same role. */
  constructor(config: pg.ClientConfig, log: SettleLog, opts: SettleOptions = {}) {
    this.#config = config;
    this.#log = log;
    const { now, ...limits } = opts;
    this.#limits = { ...SETTLE, ...limits };
    this.#now = now ?? Date.now;
  }

  /** Waits until the transaction is no longer in progress, or the settle's bound passes, and answers how it ended. */
  async settle(record: CommitRecord): Promise<Settled> {
    const started = this.#now();
    let asked = false;
    let terminated = false;
    const done = (outcome: Settled["outcome"]): Settled => ({ outcome, terminated, tookMs: this.#now() - started, asked });
    for (;;) {
      if (this.#closed || this.#now() - started >= this.#limits.unknownAfterMs) return done("unknown");
      try {
        const client = await this.#connection();
        const status = await this.#status(client, record);
        if (status === "committed" || status === "aborted") return done(status);
        if (status === "forgotten") return done("unknown");
        if (!asked && this.#now() - started >= this.#limits.endAfterMs) {
          terminated = await this.#end(client, record);
          // Asked only once the asking answered, so a read that failed asks again at the next.
          asked = true;
        }
      } catch (err) {
        this.#drop();
        this.#log.warn({ err }, "commit status unread");
      }
      await new Promise((resolve) => setTimeout(resolve, this.#limits.pollMs));
    }
  }

  /**
   * Follows a transaction a settle left unknown, at pauses growing from
   * `lateFirstMs` to `lateMaxMs`, and answers its outcome once a read
   * finds it no longer running, or null once the settler closes. A status
   * Postgres no longer keeps answers `unknown`: it finished long ago, so
   * whatever reads the database next reads what it left. The first read
   * that finds it running once `endAfterMs` has passed since the settle
   * began, the settle's `tookMs` before this call, asks for its backend's
   * ending, unless the settle did.
   */
  async follow(record: CommitRecord, settled: Pick<Settled, "asked" | "tookMs">): Promise<Settled["outcome"] | null> {
    const started = this.#now() - settled.tookMs;
    let pause = this.#limits.lateFirstMs;
    let asked = settled.asked;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, pause).unref());
      if (this.#closed) return null;
      pause = Math.min(pause * 2, this.#limits.lateMaxMs);
      try {
        const client = await this.#connection();
        const status = await this.#status(client, record);
        if (status === "committed" || status === "aborted") return status;
        if (status === "forgotten") return "unknown";
        if (!asked && this.#now() - started >= this.#limits.endAfterMs) {
          await this.#end(client, record);
          asked = true;
          // An ended backend is gone in moments, so the next read comes at the first pause, not after one grown through
          // an outage, during which its page would still answer `busy` (LIVE-ANSWERS-OPUS-18).
          pause = this.#limits.lateFirstMs;
        }
      } catch (err) {
        this.#drop();
        this.#log.warn({ err }, "commit status unread");
      }
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const client = this.#client;
    this.#client = null;
    if (client) await closeClient(client);
  }

  /** Ends the transaction's backend while it still runs that transaction, and answers whether it did. */
  async #end(client: pg.Client, record: CommitRecord): Promise<boolean> {
    const { rows } = await client.query<{ ended: boolean }>(
      "select pg_terminate_backend(a.pid) as ended from pg_stat_activity a where a.pid = $1 and a.backend_xid = xid($2::xid8)",
      [record.pid, record.xid],
    );
    return rows[0]?.ended === true;
  }

  async #status(client: pg.Client, record: CommitRecord): Promise<Status> {
    const { rows } = await client.query<{ status: string | null }>("select pg_xact_status($1::xid8) as status", [record.xid]);
    const status = rows[0]?.status ?? null;
    if (status === "committed" || status === "aborted") return status;
    return status === null ? "forgotten" : "running";
  }

  async #connection(): Promise<pg.Client> {
    if (this.#client) return this.#client;
    this.#connecting ??= (async () => {
      // A database that holds the connect or a read gives up after queryMs, so the settle's own bound is kept. A
      // pool keeps its password as a property no spread copies, so it is read by name.
      const config = { ...this.#config, password: this.#config.password };
      const client = new pg.Client({ ...config, keepAlive: true, connectionTimeoutMillis: this.#limits.queryMs, query_timeout: this.#limits.queryMs });
      client.on("error", () => {
        if (this.#client === client) this.#client = null;
      });
      try {
        await client.connect();
      } catch (err) {
        await closeClient(client);
        throw err;
      }
      if (this.#closed) {
        await closeClient(client);
        throw new Error("the settler closed");
      }
      this.#client = client;
      return client;
    })().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  #drop(): void {
    const client = this.#client;
    this.#client = null;
    if (client) void closeClient(client);
  }
}
