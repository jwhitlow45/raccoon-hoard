import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "#shared/campaigns.ts";
import { BUSY_RETRY_S, HOLDS } from "#shared/live/limits.ts";
import { HttpError } from "../auth/http.ts";
import { CommitOutcomeUnknown, insideTx, watchCommits, type CommitRecord } from "../auth/tx.ts";
import { requireMember } from "../campaigns/membership.ts";
import { withScope } from "../campaigns/scope.ts";
import { ROUTE_HOLDS, type HoldDeclaration } from "../http/holds.ts";
import { SYSTEM, type Executors } from "./executor.ts";
import { liveKey } from "./keys.ts";
import type { Outcome } from "./rechecks.ts";
import type { Settled, Settler } from "./settle.ts";

/**
 * A route's hold (docs/design/m5-coediting.md, sections 5.2 and 5.9): a
 * task on the campaign's executor that wraps a write, so nothing else of
 * the campaign runs while it lasts, no open, close or check. The route
 * reads its caller's role in a short read first, so a refused caller takes
 * none, then the hold runs the write's transaction, rechecks the sockets
 * it covers and applies the difference before anything that waited behind
 * it runs (D-261222-146).
 *
 * Every route that changes data declares in the route catalog
 * (server/http/holds.ts) the widest hold its request might need, and a
 * hold wider than its route's declaration, one inside a transaction,
 * which would wait on executors while holding a connection and its locks,
 * or one inside another hold, which would wait for ever on the executor
 * it holds, since a narrowing hold never expires, is refused as the bug
 * it is.
 *
 * A hold waits as a compact record of its validated write within the
 * server's hold capacity: 1,024 holds and 16 MiB, each charged twice its
 * JSON's bytes plus 1 KiB, of which 256 holds and 4 MiB are kept for holds
 * that take access from others and 256 holds and 4 MiB for members' own,
 * a leave, a trash of their own page and an account's deletion, which
 * never use the first. Only a narrowing record of at most 16 KiB charged
 * uses a reserve, and an account holds at most one hold in each, so
 * filling a reserve takes as many accounts as it has holds, while in the
 * common part an account's narrowing holds queue as its executor bounds
 * allow, and a DM who hides two secrets in a row never meets a refusal
 * (D-261223-136). Past the capacity a hold answers `429 busy` before its
 * transaction, having written nothing, as it does past its account's
 * bounds on the executor (D-261222-40, D-261222-180). A narrowing hold never expires and runs even if its
 * connection closed. Any other hold leaves the queue unstarted after 10
 * seconds, or when its connection closes, answering `429 busy` and
 * releasing any executors it took (D-261222-34, M5D-ASTRA-51).
 *
 * A write whose COMMIT went unanswered is settled before anything else of
 * the campaign runs (server/live/settle.ts), and its recheck reads what it
 * left once its outcome is known. An outcome that stays unknown narrows:
 * every seat a campaign hold covers ends, since the write may still land
 * after any read, and the settler then follows that write in the
 * background and queues one recheck on the campaign's executor once its
 * outcome reads final (D-261223-134). Until then an open of a page it
 * covers answers `busy` to a viewer with access (D-261225-2).
 *
 * A route calls `run()` only once its session and its binding are checked
 * and its short read let the caller in, so a request answered `401` or
 * `409 session_changed`, or refused `404` or `403` by its short read,
 * takes no hold and no place in any queue. A refusal the write makes
 * under its locks, as a removal whose target is no member, comes inside
 * the hold.
 */

/** Whose access a hold may take: another's, the member's own, or none, for a hold that widens access or changes none. */
export type Narrows = "others" | "own" | null;

export type HoldRequest = {
  /** One campaign, or an account's deletion's campaigns. */
  campaigns: readonly string[];
  /** A page hold's page, rechecked alone. Without one the hold covers the campaign. */
  page?: string;
  narrows: Narrows;
  /** The validated write the hold keeps while it waits, whose JSON it is charged for. */
  record: unknown;
};

/** What a hold rechecks once its write is done: for a campaign hold every seat of the campaign with its membership, ended without reading when the outcome stayed unknown. A page hold reads that page's subscriptions alone, and closes them without reading when the outcome stayed unknown. */
export type Recheck = (campaign: string, page: string | null, outcome: Outcome) => Promise<void>;

type HoldsLog = { info(fields: Record<string, unknown>, msg: string): void; error(fields: Record<string, unknown>, msg: string): void };

/** Which part of the capacity a hold took. */
type Part = "common" | "others" | "own";

/** The capacity's numbers, as HOLDS sets them, or smaller ones in a test. */
export type HoldLimits = { readonly [K in keyof typeof HOLDS]: number };

/** The hold capacity: the common part and the two reserves, each counted in holds and bytes. */
export class HoldCapacity {
  readonly limits: HoldLimits;
  readonly #used: Record<Part, { count: number; bytes: number }> = { common: { count: 0, bytes: 0 }, others: { count: 0, bytes: 0 }, own: { count: 0, bytes: 0 } };

  constructor(limits: Partial<HoldLimits> = {}) {
    this.limits = { ...HOLDS, ...limits };
  }

  /** A record's charge: twice its JSON's bytes plus 1 KiB. */
  charge(record: unknown): number {
    return 2 * Buffer.byteLength(JSON.stringify(record ?? null)) + this.limits.recordBase;
  }

  used(part: Part): { count: number; bytes: number } {
    return { ...this.#used[part] };
  }

  /**
   * Takes room for a hold of `charge` bytes, the common part first, then
   * its own reserve when it narrows, is small enough and `mayReserve` says
   * its account holds no room there yet, or answers null.
   */
  take(charge: number, narrows: Narrows, mayReserve: (part: Exclude<Part, "common">) => boolean = () => true): Part | null {
    const l = this.limits;
    const common = { count: l.count - 2 * l.reserveCount, bytes: l.bytes - 2 * l.reserveBytes };
    const order: Part[] = ["common"];
    if (narrows !== null && charge <= l.reserveRecord && mayReserve(narrows)) order.push(narrows);
    for (const part of order) {
      const cap = part === "common" ? common : { count: l.reserveCount, bytes: l.reserveBytes };
      const used = this.#used[part];
      if (used.count + 1 <= cap.count && used.bytes + charge <= cap.bytes) {
        used.count++;
        used.bytes += charge;
        return part;
      }
    }
    return null;
  }

  give(part: Part, charge: number): void {
    this.#used[part].count--;
    this.#used[part].bytes -= charge;
  }
}

/**
 * The short read before a hold: the caller's membership, with the roles
 * the route allows, so a refused caller takes no hold and a Viewer cannot
 * pause a campaign with a call it may not make (D-261222-146). The write
 * checks again under its locks.
 */
export async function roleFirst(pool: pg.Pool, actor: { account: string; campaign: string }, roles?: readonly Role[]): Promise<Role> {
  return withScope(pool, actor, (tx) => requireMember(tx, actor, roles), SHORT_READ);
}

/**
 * How every short read before a hold runs: as one that only reads, so a
 * write that then finds no free connection answers `429 busy`, safe to try
 * again, and not `500` for work it never did (POOL-BUSY).
 */
export const SHORT_READ = { readsOnly: true } as const;

/**
 * Marks the work of a running hold, so a hold inside it is refused. The
 * mark ends with the hold's write, as its watch does, so work started
 * inside that outlives it, as the reader cleanups' loop, may take a hold
 * of its own.
 */
const holding = new AsyncLocalStorage<{ ended: boolean }>();

/** Refuses a hold inside a transaction or inside another hold. */
function outside(): void {
  if (insideTx()) throw new Error("a live hold inside a transaction");
  if (holding.getStore()?.ended === false) throw new Error("a live hold inside another hold");
}

/** A hold refused for load: past the capacity, its account's bounds, its wait or its connection. */
function busy(): HttpError {
  return new HttpError(429, "busy", { retryAfter: BUSY_RETRY_S });
}

/** The route's key in the catalog, as the route catalog test reads it. */
export function routeKey(req: FastifyRequest): string {
  return `${req.method} ${req.routeOptions.url ?? ""}`;
}

/** Refuses a hold its route's declaration does not allow. */
function allowed(decl: HoldDeclaration | undefined, key: string, need: HoldRequest): void {
  if (decl === undefined || decl.hold === "none") throw new Error(`${key} declares no hold`);
  if (need.campaigns.length === 0) throw new Error(`${key}: a hold names a campaign`);
  // A campaign named twice would wait on its own executor.
  if (new Set(need.campaigns.map(liveKey)).size !== need.campaigns.length) throw new Error(`${key}: a hold names a campaign twice`);
  if (need.page !== undefined) liveKey(need.page);
  if (need.campaigns.length > 1 && decl.hold !== "campaigns") throw new Error(`${key} declares one campaign's hold`);
  if (need.page === undefined && decl.hold === "page") throw new Error(`${key} declares a page's hold`);
  if (need.narrows !== null && !decl.narrows) throw new Error(`${key} declares a hold that narrows nothing`);
}

/** What a follow needs of the settle before it: whether it asked for the backend's ending, and how long it took. */
type Settle = Pick<Settled, "asked" | "tookMs">;

export class Holds {
  readonly capacity: HoldCapacity;
  readonly #executors: Executors;
  readonly #settler: Settler;
  readonly #recheck: Recheck;
  readonly #live: (campaign: string, page: string) => boolean;
  readonly #storeRoom: (campaign: string, page: string, unless?: () => Promise<boolean>) => Promise<void>;
  readonly #waitMs: number;
  /**
   * Each reserve's accounts holding room there, from the count until the
   * room comes back, so one account holds at most one hold in each and a
   * reserve takes as many accounts as it has holds to fill (D-261223-136).
   */
  readonly #reserved: Record<Exclude<Part, "common">, Set<string>> = { others: new Set(), own: new Set() };
  /**
   * Each campaign's writes whose outcome a settle left unknown, followed
   * until each reads final and then rechecked once, with what the recheck
   * covers: a page, or the whole campaign once a second write joins. Each
   * write keeps the page it covers, null for the whole campaign, which an
   * open asks about, so a write on one hidden page never shows on another
   * (D-261225-2). One watch a campaign, whose list grows by at most one
   * write for each 20 seconds of its executor's time, since each unknown
   * outcome holds the executor that long.
   */
  readonly #late = new Map<string, { records: Array<{ record: CommitRecord; page: string | null; settled: Settle }>; page: string | null }>();

  readonly #log: HoldsLog;

  constructor(opts: { executors: Executors; settler: Settler; recheck: Recheck; log: HoldsLog; capacity?: HoldCapacity; waitMs?: number; live?: (campaign: string, page: string) => boolean; storeRoom?: (campaign: string, page: string, unless?: () => Promise<boolean>) => Promise<void> }) {
    this.#live = opts.live ?? (() => false);
    this.#storeRoom = opts.storeRoom ?? (async () => undefined);
    this.#log = opts.log;
    this.#executors = opts.executors;
    this.#settler = opts.settler;
    this.#recheck = opts.recheck;
    this.capacity = opts.capacity ?? new HoldCapacity();
    this.#waitMs = opts.waitMs ?? this.capacity.limits.waitMs;
  }

  /**
   * Runs a route's write `fn` under its hold, for the account asking, and
   * answers what it answers. Call it after the route's short read of the
   * caller's role, and outside any transaction.
   */
  async run<T>(req: FastifyRequest, account: string, need: HoldRequest, fn: () => Promise<T>): Promise<T> {
    outside();
    const key = routeKey(req);
    allowed(ROUTE_HOLDS.get(key), key, need);
    const charge = this.capacity.charge(need.record);
    // Whether the hold takes a reserve is decided here, in the one synchronous step that counts it and marks its account.
    const part = this.capacity.take(charge, need.narrows, (reserve) => !this.#reserved[reserve].has(account));
    if (part === null) throw busy();
    if (part !== "common") this.#reserved[part].add(account);
    let releases: Array<() => void> = [];
    try {
      // A narrowing hold never expires, and runs whether or not its request is still there.
      const expiry = need.narrows === null ? { until: Date.now() + this.#waitMs, connection: req.raw.socket } : null;
      releases = await this.#acquire([...need.campaigns].sort(), account, charge, expiry);
      return await this.#write(need, fn);
    } finally {
      for (const release of releases.reverse()) release();
      this.capacity.give(part, charge);
      if (part !== "common") this.#reserved[part].delete(account);
    }
  }

  /** The system's own hold of one campaign, as the purge takes it: it narrows, never expires and is charged nothing. */
  async system<T>(campaign: string, fn: () => Promise<T>): Promise<T> {
    outside();
    liveKey(campaign);
    const releases = await this.#acquire([campaign], SYSTEM, 0, null);
    try {
      return await this.#write({ campaigns: [campaign], narrows: "others", record: null }, fn);
    } finally {
      for (const release of releases) release();
    }
  }

  /** The write and its recheck, with the executors held. A write that left no transaction ID changed nothing, and nothing is rechecked. */
  async #write<T>(need: HoldRequest, fn: () => Promise<T>): Promise<T> {
    const records: CommitRecord[] = [];
    let outcome: Outcome = "known";
    const mark = { ended: false };
    try {
      // The mark ends with the write, before any settle, as the watch's does.
      return await holding.run(mark, () => watchCommits((record) => records.push(record), fn).finally(() => (mark.ended = true)));
    } catch (err) {
      const lost = err instanceof CommitOutcomeUnknown ? err.record : null;
      if (lost !== null) {
        const { asked, ...settled } = await this.#settler.settle(lost);
        this.#log.info({ campaignId: need.campaigns[0], task: "hold", ...settled }, "commit settled");
        if (settled.outcome === "unknown") {
          outcome = "unknown";
          for (const campaign of need.campaigns) this.#follow(campaign, need.campaigns.length === 1 ? (need.page ?? null) : null, lost, { asked, tookMs: settled.tookMs });
        }
      }
      throw err;
    } finally {
      if (records.length > 0) {
        for (const campaign of need.campaigns) await this.#recheck(campaign, need.campaigns.length === 1 ? (need.page ?? null) : null, outcome);
      }
    }
  }

  /** Follows a write whose outcome stayed unknown, and rechecks what it covered on the campaign's executor each time an outcome reads final. */
  #follow(campaign: string, page: string | null, record: CommitRecord, settled: Settle): void {
    const waiting = this.#late.get(campaign);
    if (waiting) {
      waiting.records.push({ record, page, settled });
      waiting.page = null;
      return;
    }
    const watch = { records: [{ record, page, settled }], page };
    this.#late.set(campaign, watch);
    const started = Date.now();
    // A recheck queued and not yet started reads after every outcome that is final by then, so one waits at a time.
    let queued = false;
    const recheck = () => {
      queued = true;
      this.#executors
        .run(campaign, SYSTEM, 0, () => {
          queued = false;
          return this.#recheck(campaign, watch.page, "known");
        })
        .catch((err: unknown) => this.#log.error({ err, campaignId: campaign }, "membership recheck failed"));
    };
    void (async () => {
      while (watch.records.length > 0) {
        const next = watch.records[0]!;
        const outcome = await this.#settler.follow(next.record, next.settled);
        if (outcome === null) break;
        watch.records.shift();
        this.#log.info({ campaignId: campaign, task: "hold", outcome, late: true, tookMs: Date.now() - started }, "commit settled");
        if (!queued) recheck();
      }
      this.#late.delete(campaign);
    })().catch((err: unknown) => this.#log.error({ err, campaignId: campaign }, "membership recheck failed"));
  }

  /**
   * Whether a write on `page`, or on the whole campaign, whose outcome stayed unknown is still followed. An open of such a
   * page answers `busy` until then (server/live/pages.ts, D-261225-2). Each write is set before its hold's executor is
   * released and cleared once its outcome reads final, so an open that reads after it reads that write.
   */
  followed(campaign: string, page: string): boolean {
    return this.#late.get(campaign)?.records.some((r) => r.page === null || r.page === page) ?? false;
  }

  /**
   * Whether a room holds the page or a socket holds or is opening it, which a save asks before it takes its page's
   * hold (section 6, rule 3). Asked outside the executor, so an open that starts after it may read the page, or load
   * its room, before the save commits: a save that took no hold asks again once it commits, and has the page rechecked
   * with `recheckSoon()` when the answer is now yes (D-261225-11).
   */
  live(campaign: string, page: string): boolean {
    return this.#live(liveKey(campaign), liveKey(page));
  }

  /**
   * Stores the page's loaded room inside a save's hold, before the save writes, so what the room took reaches the page
   * first and the save's recheck finds nothing of the room unstored (section 6, rule 3). Only a hold keeps every edit
   * of the campaign out between this store and the save. A room with something to store asks `unless` first, and
   * stores nothing when it answers true (`Rooms.storeNow()`).
   */
  async storeRoom(campaign: string, page: string, unless?: () => Promise<boolean>): Promise<void> {
    if (holding.getStore()?.ended !== false) throw new Error("a room stored for a save outside its hold");
    await this.#storeRoom(liveKey(campaign), liveKey(page), unless);
  }

  /**
   * Queues the page's recheck on its campaign's executor, as a page hold's recheck runs, for a save that took no hold
   * and found the page held once it committed. The recheck loads a room an open left stale again and sends `reset`, or
   * closes `busy`, each subscription holding a document the save changed (ROOMS-FABLE-1).
   */
  recheckSoon(campaign: string, page: string): void {
    const key = liveKey(campaign);
    this.#executors
      .run(key, SYSTEM, 0, () => this.#recheck(key, liveKey(page), "known"))
      .catch((err: unknown) => this.#log.error({ err, campaignId: key, pageId: page }, "membership recheck failed"));
  }

  /** Takes each campaign's executor in ascending ID, releasing those it took when a later one is refused or its wait ends. */
  async #acquire(campaigns: readonly string[], account: string, bytes: number, expiry: { until: number; connection: { once(e: "close", f: () => void): unknown; removeListener(e: "close", f: () => void): unknown; destroyed: boolean } } | null): Promise<Array<() => void>> {
    const taken: Array<() => void> = [];
    try {
      for (const campaign of campaigns) taken.push(await this.#take(campaign, account, bytes, expiry));
      return taken;
    } catch (err) {
      for (const release of taken.reverse()) release();
      throw err;
    }
  }

  #take(campaign: string, account: string, bytes: number, expiry: { until: number; connection: { once(e: "close", f: () => void): unknown; removeListener(e: "close", f: () => void): unknown; destroyed: boolean } } | null): Promise<() => void> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let leave: (() => void) | undefined;
      const done = () => {
        clearTimeout(timer);
        if (leave) expiry?.connection.removeListener("close", leave);
      };
      const queued = this.#executors.queue(
        campaign,
        account,
        bytes,
        (release) => {
          done();
          resolve(release);
        },
        false,
      );
      if ("refused" in queued) {
        reject(busy());
        return;
      }
      if (expiry === null) return;
      leave = () => {
        if (!queued.leave()) return;
        done();
        reject(busy());
      };
      timer = setTimeout(leave, Math.max(0, expiry.until - Date.now()));
      expiry.connection.once("close", leave);
      if (expiry.connection.destroyed) leave();
    });
  }
}
