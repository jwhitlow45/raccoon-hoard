import pg from "pg";
import { SETTLE } from "#shared/live/limits.ts";
import type { CommitRecord } from "../auth/tx.ts";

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
 * narrowed: it never leaves a socket a document it may have lost.
 *
 * The backend is ended only while it still runs that transaction, as
 * `pg_stat_activity` names it, so a process ID the system gave another
 * backend since is never touched.
 */

export type SettleLog = { warn(fields: Record<string, unknown>, msg: string): void };

/**
 * How a transaction ended, whether its backend was ended first, and how
 * long the settle took. `unknown` is a status not read within the
 * settle's bound, a status Postgres no longer keeps, or a settler closed
 * with the app.
 */
export type Settled = { outcome: "committed" | "aborted" | "unknown"; terminated: boolean; tookMs: number };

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
    const done = (outcome: Settled["outcome"]): Settled => ({ outcome, terminated, tookMs: this.#now() - started });
    for (;;) {
      if (this.#closed || this.#now() - started >= this.#limits.unknownAfterMs) return done("unknown");
      try {
        const client = await this.#connection();
        const { rows } = await client.query<{ status: string | null }>("select pg_xact_status($1::xid8) as status", [record.xid]);
        const status = rows[0]?.status ?? null;
        if (status === "committed" || status === "aborted") return done(status);
        if (status === null) return done("unknown");
        if (!asked && this.#now() - started >= this.#limits.endAfterMs) {
          asked = true;
          const { rows: ended } = await client.query<{ ended: boolean }>(
            "select pg_terminate_backend(a.pid) as ended from pg_stat_activity a where a.pid = $1 and a.backend_xid = xid($2::xid8)",
            [record.pid, record.xid],
          );
          terminated = ended[0]?.ended === true;
        }
      } catch (err) {
        this.#drop();
        this.#log.warn({ err }, "commit status unread");
      }
      await new Promise((resolve) => setTimeout(resolve, this.#limits.pollMs));
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const client = this.#client;
    this.#client = null;
    await client?.end().catch(() => undefined);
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
        await client.end().catch(() => undefined);
        throw err;
      }
      if (this.#closed) {
        await client.end().catch(() => undefined);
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
    void client?.end().catch(() => undefined);
  }
}
