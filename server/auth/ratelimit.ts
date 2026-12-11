import { createHash } from "node:crypto";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Config } from "../config.ts";
import { clientIp } from "./clientIp.ts";
import { ipKey } from "./ipKey.ts";
import { inTx, type Queryable } from "./tx.ts";

/**
 * Rate limits (docs/design/m1-accounts.md, section 6), in two layers.
 *
 * Fast limits on every request live in memory in @fastify/rate-limit. A
 * group at one table shares one IP, so a request with a live session is
 * counted per session (600 a minute), and only a request without one per
 * IP (120 a minute). The key comes from a real session lookup, not the raw
 * cookie, so an invented cookie value is counted against its IP like no
 * cookie at all.
 *
 * Slow limits (sign-ups, sign-in attempts and failures, emails) are counted
 * in `rate_events`, so a restart resets nothing, and keyed per address,
 * account or typed address, so minting new sessions resets nothing either.
 *
 * Copied from raccoon-vtt's server/auth/ratelimit.ts at commit d2768be0258d,
 * with the request limiter's rate headers off, and from SlowLimits only the
 * window, the record, the growing delay and the prune, with reserve() added
 * for budgets that two requests must never both take the last slot of.
 */
const SESSION_PER_MINUTE = 600;
const IP_PER_MINUTE = 120;
/** Image reads with a live session, on a key of their own, as RaccoonVTT's `IMAGE_READS_PER_MINUTE` (docs/design/m4b-images.md, section 4). */
const IMAGE_READS_PER_MINUTE = 3_000;

declare module "fastify" {
  interface FastifyContextConfig {
    /** Set on the routes of the build's files alone (server/http/static.ts), the only reads the request limiter exempts. */
    staticFile?: boolean;
    /** Set on the image route alone (server/http/images.ts), whose reads with a session count on `images:read`. */
    imageRead?: boolean;
  }
}

/**
 * A read of an image's file. A page of pictures fetches dozens at once, so
 * a signed-in device's image reads get an allowance of their own, far above
 * the 600, and never spend what an autosave needs. It is still a limit:
 * the policies are read only inside the route, so an unlimited read would
 * let any session send the database unlimited lookups of made-up IDs.
 */
function isImageRead(req: FastifyRequest): boolean {
  return (req.method === "GET" || req.method === "HEAD") && req.routeOptions.config.imageRead === true;
}

/**
 * A read of one of the build's files. Marked by the route rather than
 * guessed from the path, so a route such as /healthz, which queries the
 * database, counts like any other, and a percent-encoded path counts as the
 * route it reaches.
 */
function isStatic(req: FastifyRequest): boolean {
  return (req.method === "GET" || req.method === "HEAD") && req.routeOptions.config.staticFile === true;
}

/** The live session a request carries, by its ID, or null for none (server/auth/sessions.ts, which server/app.ts passes in). */
export type SessionLookup = (req: FastifyRequest) => Promise<string | null>;

/**
 * What the request limiter throws past a limit. The app's error handler
 * answers it as `429 rate_limited`, and the limiter has already set
 * Retry-After by then.
 */
export class RequestLimited extends Error {
  readonly statusCode = 429;
  constructor() {
    super("request limit reached");
    this.name = "RequestLimited";
  }
}

/**
 * Registers the per-request limiter. It hooks routes as they are added, so it
 * must be registered before any route it should cover.
 *
 * It sends no `x-ratelimit-*` headers, only Retry-After on a 429: a count
 * left in a header would tell apart two answers that must look the same,
 * such as a sign-in to an address with an account and one without.
 */
export async function registerRequestLimits(app: FastifyInstance, deps: { config: Pick<Config, "TRUST_CF_CONNECTING_IP">; session?: SessionLookup }): Promise<void> {
  const trust = deps.config.TRUST_CF_CONNECTING_IP === "1";
  const session = deps.session ?? (async () => null);
  if (!trust) warnOnceOfCfHeader(app);
  await app.register(rateLimit, {
    global: true,
    timeWindow: 60_000,
    max: (_req, key) => (key.startsWith("images:read:") ? IMAGE_READS_PER_MINUTE : key.startsWith("s:") ? SESSION_PER_MINUTE : IP_PER_MINUTE),
    keyGenerator: async (req) => {
      if (isStatic(req)) return "static";
      const id = await session(req);
      if (id && isImageRead(req)) return `images:read:${id}`;
      return id ? `s:${id}` : `ip:${ipKey(clientIp(req, trust))}`;
    },
    allowList: (_req, key) => key === "static",
    addHeaders: { "x-ratelimit-limit": false, "x-ratelimit-remaining": false, "x-ratelimit-reset": false, "retry-after": true },
    addHeadersOnExceeding: { "x-ratelimit-limit": false, "x-ratelimit-remaining": false, "x-ratelimit-reset": false },
    // The key's family only, never the key, which holds an address or a session ID.
    onExceeded: (req, key) => req.log.info({ limit: key.startsWith("images:read:") ? "images:read" : key.split(":")[0] }, "rate limited"),
    errorResponseBuilder: () => new RequestLimited(),
  });
}

/**
 * Behind Cloudflare every request carries CF-Connecting-IP. With the
 * setting at 0 every request then counts as the front end's one address,
 * so one stranger's wrong passwords slow sign-in for everyone. One line
 * the first time says so, naming the setting and never the header's value,
 * which is an address.
 */
function warnOnceOfCfHeader(app: FastifyInstance): void {
  let warned = false;
  app.addHook("onRequest", async (req) => {
    if (warned || req.headers["cf-connecting-ip"] === undefined) return;
    warned = true;
    req.log.warn({ setting: "TRUST_CF_CONNECTING_IP" }, "CF-Connecting-IP ignored");
  });
}

/** Seconds to wait before retrying, or null when allowed. */
export type Verdict = number | null;

/** A key's rows in a window: how many, when the oldest leaves it, and how long since the newest. */
export type WindowState = { n: number; oldestExpiresIn: number; sinceNewest: number };

const DAY = 24 * 3600;
const FAILURES_FREE = 20;
const FAILURE_WINDOW = 10 * 60;
const LOCKOUT = 15 * 60;

/**
 * The advisory lock that serializes one budget's reservations. Its 64 bits
 * come from a hash of the key, so two budgets share a lock only by a
 * collision too rare to plan for, and the prefix keeps budget keys apart
 * from any other name this app locks.
 */
function budgetLock(key: string): string {
  return createHash("sha256").update(`raccoon-hoard budget\0${key}`).digest().readBigInt64BE(0).toString();
}

export class SlowLimits {
  #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  /**
   * Takes one slot of a budget, `limit` rows of `key` in a sliding window of
   * `seconds`: null when it took one, or the seconds until the oldest row
   * leaves the window when the budget is spent, and then it records nothing.
   *
   * Counting and recording are one step under an advisory lock on the key,
   * held until `tx` ends, so two requests at a budget's last slot let one
   * through, on one app instance or several (section 4.9, rule 3). The lock
   * is its own statement, before the count: under read committed, which
   * every transaction here uses, a statement reads the rows committed when
   * it starts, so a count that starts once the lock is granted sees the
   * slot that the lock's last holder took. A caller that reserves two
   * budgets reserves the specific one before the site-wide one (rule 5), so
   * two transactions never wait on each other in a cycle.
   */
  async reserve(tx: Queryable, key: string, seconds: number, limit: number): Promise<Verdict> {
    // A lock outside a transaction ends with its own statement, so it would hold nothing.
    if (!inTx(tx)) throw new Error("reserve needs a transaction from withTx");
    await tx.query("select pg_advisory_xact_lock($1::bigint)", [budgetLock(key)]);
    const state = await this.window(key, seconds, tx);
    if (state.n >= limit) return wait(state.oldestExpiresIn);
    await this.record(tx, [key]);
    return null;
  }

  /**
   * Failures, such as wrong passwords from one address. The first 20 in 10
   * minutes cost nothing. Past that, each retry waits 2^(n - 20) seconds
   * after the latest failure, where n counts the last 15 minutes, up to the
   * full 15-minute lockout. Counting the longer window keeps a burst of 30
   * or more locked for the whole 15 minutes rather than releasing it when
   * the 10-minute window empties.
   */
  async growingDelay(key: string, q: Queryable = this.#pool): Promise<Verdict> {
    const recent = await this.window(key, FAILURE_WINDOW, q);
    const longer = await this.window(key, LOCKOUT, q);
    if (recent.n >= FAILURES_FREE || longer.n >= FAILURES_FREE + 10) {
      const delay = Math.min(LOCKOUT, 2 ** (longer.n - FAILURES_FREE));
      if (longer.sinceNewest < delay) return wait(delay - longer.sinceNewest);
    }
    return null;
  }

  /**
   * The growing delay of a failure key, read under the key's advisory lock,
   * which is held until `tx` ends. For a failure with no hash in front of
   * it, such as an `email_taken` answer: the hashing queue bounds how many
   * sign-in failures can be in flight past the read, and nothing bounds
   * these, so the caller records its failure in `tx` and the next request
   * reads it. The free 20 and each delay are then exact, on one app
   * instance or several.
   */
  async lockedDelay(tx: Queryable, key: string): Promise<Verdict> {
    if (!inTx(tx)) throw new Error("lockedDelay needs a transaction from withTx");
    await tx.query("select pg_advisory_xact_lock($1::bigint)", [budgetLock(key)]);
    return this.growingDelay(key, tx);
  }

  /** Every window is at most a day long, so older rows count for nothing. */
  async prune(): Promise<number> {
    const result = await this.#pool.query("delete from rate_events where at < now() - interval '1 day'");
    return result.rowCount ?? 0;
  }

  /**
   * A key's rows in the last `seconds`. Ages are computed by Postgres
   * against its own clock, the same clock that stamped the rows, so app and
   * database clock skew cannot matter.
   */
  async window(key: string, seconds: number, q: Queryable = this.#pool): Promise<WindowState> {
    // The hourly prune keeps a day of rows, so a longer window would count short.
    if (!(seconds > 0 && seconds <= DAY)) throw new RangeError(`a window of ${seconds} s is not within a day`);
    const { rows } = await q.query<{ n: number; oldest_expires_in: number | null; since_newest: number | null }>(
      `select count(*)::int as n,
         extract(epoch from min(at) + make_interval(secs => $2) - now())::float8 as oldest_expires_in,
         extract(epoch from now() - max(at))::float8 as since_newest
       from rate_events where key = $1 and at > now() - make_interval(secs => $2)`,
      [key, seconds],
    );
    const row = rows[0];
    return {
      n: row?.n ?? 0,
      oldestExpiresIn: row?.oldest_expires_in ?? 0,
      sinceNewest: row?.since_newest ?? Number.POSITIVE_INFINITY,
    };
  }

  /**
   * One row for each key, stamped now. A failure count only records, and
   * may overshoot by the requests in flight, unless the caller read it with
   * `lockedDelay()` in the same transaction.
   */
  async record(q: Queryable, keys: readonly string[]): Promise<void> {
    await q.query("insert into rate_events (key, at) select unnest($1::text[]), now()", [keys]);
  }
}

function wait(seconds: number): number {
  return Math.max(1, Math.ceil(seconds));
}
