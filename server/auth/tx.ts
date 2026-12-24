import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";

/*
 * Transactions on one pooled connection, with callbacks that run only once
 * the transaction commits (docs/design/m1-accounts.md, section 4.9).
 *
 * Copied from raccoon-vtt's server/auth/tx.ts at commit d2768be0258d.
 */

/** A pool or a client inside a transaction: anything that runs a query. */
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

/** The error thrown when the COMMIT itself failed, so the outcome must be read back before any retry. */
export class CommitOutcomeUnknown extends Error {
  constructor(cause: unknown) {
    super("commit outcome unknown", { cause });
    this.name = "CommitOutcomeUnknown";
  }
}

/** No pooled connection came within the transaction's checkout bound. Nothing ran. */
export class CheckoutTimeout extends Error {
  constructor(ms: number) {
    super(`no database connection within ${ms} ms`);
    this.name = "CheckoutTimeout";
  }
}

export type TxOptions = {
  /**
   * How long to wait for a pooled connection. A connection that arrives
   * after the bound is released unused, so a stalled pool costs the caller
   * a known refusal rather than an unbounded wait.
   */
  checkoutMs?: number;
  /** Set for a transaction begun read only, whose commit leaves no work behind to count (POOL-BUSY). */
  readsOnly?: boolean;
};

// The after-commit callbacks of each open transaction, by its client, so a
// helper deep in a transaction can register one with only the client in hand.
const callbacks = new WeakMap<object, Array<(known: boolean) => void>>();

/**
 * Runs `fn` once the transaction on `tx` has committed, synchronously as the
 * COMMIT resolves, so it happens before anything the caller does next. It
 * also runs when the COMMIT's answer was lost (CommitOutcomeUnknown), since
 * the transaction may have committed: every callback must be idempotent and
 * harmless when it did not, or do nothing when `known` is false, which says
 * that the answer was lost. Never run on a rollback.
 */
export function afterCommit(tx: Queryable, fn: (known: boolean) => void): void {
  const list = callbacks.get(tx);
  if (!list) throw new Error("afterCommit needs a transaction from withTx");
  list.push(fn);
}

/**
 * Per request, whether any of its work may have committed (POOL-BUSY). A
 * request whose later wait for a connection runs out must not be told to
 * try again, since its first transaction already stands.
 */
const requestWork = new AsyncLocalStorage<{ done: boolean }>();

/** Runs `fn` as one request, whose commits workDoneInRequest() then reports. server/app.ts wraps every request. */
export function asOneRequest<T>(fn: () => T): T {
  return requestWork.run({ done: false }, fn);
}

/** Marks the running request's work as committed: a transaction's commit, or a write outside one. */
export function noteWorkDone(): void {
  const work = requestWork.getStore();
  if (work) work.done = true;
}

/** Whether the running request has committed work, or may have. False outside a request. */
export function workDoneInRequest(): boolean {
  return requestWork.getStore()?.done === true;
}

/** Whether `q` is a client inside a withTx transaction, rather than a pool or a bare client. */
export function inTx(q: Queryable): boolean {
  return callbacks.has(q);
}

/**
 * Runs `fn` in a transaction on one pooled connection. A connection whose
 * rollback also failed is destroyed rather than returned, because its
 * transaction state is unknown and the next borrower would inherit it.
 *
 * A failure of the COMMIT statement itself throws CommitOutcomeUnknown: the
 * connection may have dropped after Postgres applied it, so a caller that
 * must know reads the outcome back. Every failure before COMMIT was sent is
 * a clean rollback and is rethrown as it is.
 */
export async function withTx<T>(pool: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  const client = await checkout(pool, opts.checkoutMs);
  let broken = false;
  let committing = false;
  const after: Array<(known: boolean) => void> = [];
  callbacks.set(client, after);
  try {
    await client.query("begin");
    const result = await fn(client);
    committing = true;
    await client.query("commit");
    if (!opts.readsOnly) noteWorkDone();
    callbacks.delete(client);
    runAll(after, true);
    return result;
  } catch (err) {
    callbacks.delete(client);
    if (committing) {
      // The connection's transaction state is unknown, so the pool must not hand it to anyone else.
      broken = true;
      if (!opts.readsOnly) noteWorkDone();
      runAll(after, false);
      throw new CommitOutcomeUnknown(err);
    }
    await client.query("rollback").catch(() => {
      broken = true;
    });
    throw err;
  } finally {
    client.release(broken);
  }
}

/** A callback that throws must not turn a committed transaction into a failure. */
function runAll(list: ReadonlyArray<(known: boolean) => void>, known: boolean): void {
  for (const run of list) {
    try {
      run(known);
    } catch {
      // The transaction stands either way. A callback whose failure matters reports it itself.
    }
  }
}

async function checkout(pool: pg.Pool, ms: number | undefined): Promise<pg.PoolClient> {
  if (ms === undefined) return pool.connect();
  const pending = pool.connect();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ms);
  });
  try {
    const first = await Promise.race([pending, late]);
    if (first !== "late") return first;
  } finally {
    clearTimeout(timer);
  }
  // The pool still owes this connection, and nobody waits for it now.
  void pending.then(
    (client) => client.release(),
    () => undefined,
  );
  throw new CheckoutTimeout(ms);
}
