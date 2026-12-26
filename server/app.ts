import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fastifyCookie from "@fastify/cookie";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import type pg from "pg";
import type { Dispatcher } from "undici";
import { BusyError, DEFAULT_HASHING_QUEUE, PasswordHasher } from "#core/server/passwords.ts";
import type { ApiErrorCode } from "#shared/apiErrors.ts";
import { pruneEmailLinks } from "./accounts/emailLinks.ts";
import { pruneInvites } from "./accounts/invites.ts";
import { addressHmac, addressKey } from "./auth/addressKey.ts";
import { clientIp } from "./auth/clientIp.ts";
import { HttpError, sendHttpError } from "./auth/http.ts";
import { registerRequestLimits, RequestLimited, SlowLimits } from "./auth/ratelimit.ts";
import { assertCookieSettings, cookieSettings, SessionStore } from "./auth/sessions.ts";
import { asOneRequest } from "./auth/tx.ts";
import { pruneCampaignInvites } from "./campaigns/invites.ts";
import { attachReaderCleanups, ReaderCleanups } from "./campaigns/readerCleanups.ts";
import { hasEmail, type Config } from "./config.ts";
import { checkAppRole, PoolBusy } from "./db.ts";
import { FreeDisk, type MeasureDisk } from "./disk.ts";
import { createEgress, type PublicWay } from "./egress.ts";
import { registerAccountRoutes } from "./http/account.ts";
import { registerCampaignRoutes } from "./http/campaigns.ts";
import type { AuthDeps } from "./http/deps.ts";
import { registerEmailLinkRoutes } from "./http/emailLinks.ts";
import { registerImageRoutes } from "./http/images.ts";
import { registerInviteRoutes } from "./http/invites.ts";
import { registerMemberRoutes } from "./http/members.ts";
import { registerPageRoutes } from "./http/pages.ts";
import { registerPreview } from "./http/preview.ts";
import { registerSecurity, securityHeaders } from "./http/security.ts";
import { registerDeadCookieClear, registerSessionRoutes } from "./http/sessions.ts";
import { registerSignInRoutes } from "./http/signIn.ts";
import { registerSignUpRoutes } from "./http/signUp.ts";
import { registerSsoRoutes } from "./http/sso.ts";
import { registerStatic } from "./http/static.ts";
import { ImageCleanup } from "./images/cleanup.ts";
import { Images, type ImagesOptions } from "./images/upload.ts";
import { HttpConnections } from "./live/connections.ts";
import { registerLive, type LiveOptions } from "./live/socket.ts";
import { loggerOptions, type LogDestination } from "./log.ts";
import { MailQueue } from "./mail/queue.ts";
import { createMailTransport, type MailTransport } from "./mail/transport.ts";
import { OidcClient } from "./sso/oidc.ts";
import { providerWay } from "./sso/providerWay.ts";
import { pruneProofs } from "./sso/proofs.ts";
import { pruneTrips } from "./sso/trips.ts";

export type AppDeps = {
  config: Config;
  /** The runtime pool, logged in as the app's own role (`config.appRole`), never as the owner. */
  pool: pg.Pool;
  /** Where log lines go. Tests pass a capture. Unset, they go to stdout, except under NODE_ENV=test, which logs nothing. */
  log?: LogDestination;
  /** The built client to serve. Unset, the repository's dist/ when it exists. Null serves none. */
  dist?: string | null;
  /** The argon2id queue. Unset, one at core's sizes (section 6). Tests pass one that counts or holds its calls. */
  hasher?: PasswordHasher;
  /**
   * Where email goes on a server with email. Unset, the transport the
   * settings call for (server/mail/transport.ts). Tests pass one they
   * drive, with DEV_MAIL_DIR set so the server has email.
   */
  transport?: MailTransport;
  /**
   * The strict egress port's dispatcher, which Turnstile and the
   * breached-password check call out through. Unset, the one the settings
   * call for (server/egress.ts). Tests pass a stand-in for the services.
   */
  strict?: Dispatcher;
  /**
   * The public way out, for images added from their address
   * (docs/design/m4b-images.md, section 5.5). Unset, the one the settings
   * call for (server/egress.ts). Tests pass the real way pointed at a
   * stand-in for the internet (server/fixtures/egressStub.ts).
   */
  publicWay?: PublicWay;
  /**
   * How the free-disk stop reads the database's disk (server/disk.ts).
   * Unset, `statfs()`. Tests pass a stand-in for a disk short of space.
   */
  measureDisk?: MeasureDisk;
  /**
   * When the cleanup runs: once `afterBootMs` after the build, then every
   * `everyMs`, as the server passes `CLEANUP_TIMES`. Unset, it never runs,
   * so no test's app purges under a test that frees a seat and reads its
   * departure, or ages rows and counts a purge (M3F-OPUS-2). A test of the
   * cleanup passes the times it needs.
   */
  cleanupTimes?: { afterBootMs: number; everyMs: number };
  /**
   * When the orphan sweep of image files runs (docs/design/m4b-images.md,
   * section 5.10): once `afterBootMs` after the build, then every `everyMs`,
   * as the server passes `ORPHAN_TIMES`. Unset, it never runs, so no
   * test's app, whose IMAGE_DIR may be development's own folder, moves
   * files that the test's scratch database names no row for. A test of
   * the sweep passes the times it needs with a folder of its own.
   */
  orphanTimes?: { afterBootMs: number; everyMs: number };
  /**
   * The image service's parts (docs/design/m4b-images.md): its decoder,
   * slots, hourly counts, body limits and clock. Unset, the server's own.
   * Tests pass a decoder they drive, shorter limits or a clock they move.
   */
  images?: Pick<ImagesOptions, "decoder" | "slots" | "fetchSlots" | "fetchTimeoutMs" | "hourly" | "body" | "now">;
  /** The live socket's caps, budgets and timings (docs/design/m5-coediting.md, section 7). Unset, the server's own. Tests pass smaller ones. */
  live?: LiveOptions;
  /** The HTTP class's cap, the slow readers' answers and its timings (server/live/connections.ts). Unset, the server's own. */
  connections?: { cap?: number; answerCap?: number; patienceMs?: number; speedWindowMs?: number; upgradeMs?: number };
};

/** How long /healthz waits for the database before it reports it unreachable. */
export const HEALTH_DATABASE_MS = 2_000;

/**
 * How often the slow limits' old rows, expired sessions, spent or expired
 * email links, and sign-up and campaign invites that ended are deleted
 * (docs/design/m1-accounts.md, section 6, and docs/design/m2-campaigns.md,
 * section 5.2), and the pages, departures and detached links due are
 * purged (docs/design/m3-pages.md, section 5.10).
 */
export const CLEANUP_MS = 3_600_000;

/**
 * When the cleanup first runs after a start, so a server that restarts
 * more often than hourly never puts the purge off, and with it the
 * departures that hold seats (docs/design/m3-pages.md, section 5.10,
 * M3-ASTRA-18).
 */
export const CLEANUP_AFTER_BOOT_MS = 60_000;

/** The server's own cleanup times, which `server/main.ts` passes to `buildApp()`. */
export const CLEANUP_TIMES = { afterBootMs: CLEANUP_AFTER_BOOT_MS, everyMs: CLEANUP_MS } as const;

export { ORPHAN_TIMES } from "./images/cleanup.ts";

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));

const queues = new WeakMap<FastifyInstance, MailQueue>();
const cleanups = new WeakMap<FastifyInstance, ImageCleanup>();

/** The app's image cleanup, whose moves after a deletion tests wait on (`settled()`). */
export function imageCleanupOf(app: FastifyInstance): ImageCleanup {
  const cleanup = cleanups.get(app);
  if (!cleanup) throw new Error("no image cleanup for this app");
  return cleanup;
}

/** The app's mail queue, or null on a server without email. Tests wait on it and look at what waits. */
export function mailQueueOf(app: FastifyInstance): MailQueue | null {
  return queues.get(app) ?? null;
}

/** How long a request may take, its body included, above an upload's 60-second deadline. */
export const REQUEST_TIMEOUT_MS = 120_000;

/**
 * Builds the HTTP server without listening, so tests can drive it with
 * `app.inject`. Each area registers its routes from its own module
 * (server/http/*), one line here per module, after the security hooks.
 *
 * The shape of raccoon-vtt's server/app.ts at commit d2768be0.
 */
export async function buildApp({
  config,
  pool,
  log,
  dist,
  hasher = new PasswordHasher(DEFAULT_HASHING_QUEUE),
  transport,
  strict,
  publicWay,
  measureDisk,
  cleanupTimes,
  orphanTimes,
  images: imageParts,
  live: liveOptions,
  connections: connectionCaps,
}: AppDeps): Promise<FastifyInstance> {
  // Row-level security binds every role but the owner, so an app handed the
  // owner's pool would read every campaign (docs/design/m2-campaigns.md,
  // section 2).
  await checkAppRole(pool, config.appRole);
  const cookie = cookieSettings(config);
  assertCookieSettings(config, cookie);
  const sessions = new SessionStore(pool, cookie);

  const app = Fastify({
    logger:
      log !== undefined || config.NODE_ENV !== "test"
        ? loggerOptions({ level: config.production ? "info" : "debug", destination: log, trustCfConnectingIp: config.TRUST_CF_CONNECTING_IP === "1" })
        : false,
    // cloudflared keeps idle origin connections for 90 s. A shorter Node
    // keep-alive makes it reuse sockets Node already closed, which shows up
    // as sporadic 502s (as RaccoonVTT found).
    keepAliveTimeout: 95_000,
    // On close, every HTTP connection closes, a request in flight included,
    // so a stop never waits out a client's keep-alive.
    forceCloseConnections: true,
    // Every request ends within 2 minutes, its body included, above an
    // upload's own 60-second deadline, so no body trickled to a route, or
    // drained after a refusal, holds a socket longer.
    requestTimeout: REQUEST_TIMEOUT_MS,
    bodyLimit: 64 * 1024,
    // A URL Fastify cannot decode, or a parameter past its length, is
    // refused before any hook runs, so this answer sets the security
    // headers itself and never echoes the path. No hook of the WebSocket
    // plugin runs either, which closes a refused upgrade's connection, so
    // an upgrade's is closed here once its answer is out (D-261223-101).
    frameworkErrors: (_err, req, reply: FastifyReply) => {
      if (req.headers.upgrade !== undefined) {
        const socket = req.raw.socket;
        reply.header("connection", "close");
        reply.raw.once("finish", () => socket.destroy());
      }
      void reply
        .code(400)
        .headers(securityHeaders(config))
        .send({ error: "bad_request" satisfies ApiErrorCode });
    },
  });
  app.server.headersTimeout = 96_000;

  // Each request runs in a context of its own that records whether any of
  // its work committed, so a later wait for a database connection that runs
  // out asks the client to try again only before then (POOL-BUSY). The first
  // hook, so every hook and route after it runs inside.
  app.addHook("onRequest", (_req, _reply, done) => asOneRequest(done));

  // Every connection not yet upgraded is in the HTTP class, at most 64, and
  // the JSON answers they wait to write to slow readers at most 8 MiB
  // (docs/design/m5-coediting.md, section 7, Connections). Image and
  // static files stream, so only an answer sent whole is counted.
  const trustCf = config.TRUST_CF_CONNECTING_IP === "1";
  const connections = new HttpConnections({ ...connectionCaps, addressOf: (req) => clientIp(req, trustCf), log: app.log });
  connections.attach(app.server);
  // The first hook after the request's own context: a request sent before
  // its connection's previous answer was out waits here until it is. A
  // second such request, or one whose connection is gone, reaches no route
  // and no hook after this one (D-261223-106, D-261223-120). Its connection
  // closes once the waiting request's answer is out, or is closed already.
  app.addHook("onRequest", async (req, reply) => {
    await connections.turn(req.raw);
    if (connections.drops(req.raw)) reply.hijack();
  });
  app.addHook("onSend", async (_req, reply, payload) => {
    if (typeof payload === "string" || Buffer.isBuffer(payload)) connections.answering(reply.raw);
    return payload;
  });

  // Every failure is answered with a bare code, never the error's message,
  // which can hold a database address or anything else a library put in
  // it. A client's own mistake keeps its status, and a route's own refusal
  // (server/auth/http.ts) its status and code. Anything else is logged and
  // answered 500, whatever status it carries.
  app.setErrorHandler((err: unknown, req, reply) => {
    // A client that hung up partway through its body is no server failure,
    // and anyone could write error lines at will by doing it.
    if (req.raw.destroyed && !req.raw.complete) {
      req.log.info("the client closed the request before sending all of it");
      return reply.code(400).send({ error: "bad_request" satisfies ApiErrorCode });
    }
    if (err instanceof RequestLimited) return reply.code(429).send({ error: "rate_limited" satisfies ApiErrorCode });
    if (err instanceof HttpError) return sendHttpError(reply, err);
    // The hashing queue is full: refused before any work, as RaccoonVTT does.
    // A deadlock, which Postgres broke by rolling this transaction back,
    // answers the same, since trying again works (docs/design/m2-campaigns.md,
    // section 5.8, rule 3). It means a path took its locks outside the
    // order, so it is logged, by its code alone.
    if (err instanceof BusyError || deadlocked(err)) {
      if (!(err instanceof BusyError)) req.log.warn({ code: DEADLOCK }, "request deadlocked");
      return reply.code(429).header("retry-after", "2").send({ error: "busy" satisfies ApiErrorCode });
    }
    // No database connection came within the pool's wait. Before the request
    // committed any work, trying again is safe, so it answers as the hashing
    // queue does, with a line at warn. After, its work stands, and an answer
    // that asks for it again would repeat it, so it fails as anything else
    // does (POOL-BUSY).
    if (err instanceof PoolBusy && !err.afterWork) {
      req.log.warn({ wait: err.wait }, "no database connection free");
      return reply.code(429).header("retry-after", "2").send({ error: "busy" satisfies ApiErrorCode });
    }
    const status = clientErrorStatus(err);
    if (status !== null) return reply.code(status).send({ error: "bad_request" satisfies ApiErrorCode });
    req.log.error({ err }, "request failed");
    return reply.code(500).send({ error: "internal" satisfies ApiErrorCode });
  });

  // The slow limits every route counts against and the disk the page routes write to, made before the live socket,
  // whose room stores meet both as a save does.
  const limits = new SlowLimits(pool);
  const disk = new FreeDisk(config.DATABASE_DISK_DIR, measureDisk);
  // The live socket's plugin before every hook, so an upgrade any hook refuses still has its connection closed.
  const { route: liveRoute, holds } = await registerLive(app, { config, pool, sessions, connections, pages: { limits, config, disk }, ...(liveOptions ? { options: liveOptions } : {}) });

  // An answer sent before the request's body was wholly read closes the
  // connection, whichever hook or route sent it, as the CSRF check's, the
  // limiter's and the preview hook's refusals do. Node would otherwise read
  // and discard the rest of the body to keep the socket alive, outside
  // every route's own limits (docs/design/m4b-images.md, section 5.2).
  // `complete` is false only on a real socket's request with bytes still
  // to come, so a request with no body, or one wholly received, keeps its
  // connection.
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.raw.complete === false) reply.header("connection", "close");
    return payload;
  });

  // Every API answer can carry account data, so none is kept in a cache
  // (docs/design/m1-accounts.md, section 3). Before the CSRF check, so its
  // refusal is covered too. By the routed path, as the limiter classifies
  // requests, so a percent-encoded one is covered too.
  app.addHook("onRequest", async (req, reply) => {
    if ((req.routeOptions.url ?? req.url).startsWith("/api/")) reply.header("cache-control", "no-store");
  });
  // Headers and CSRF before anything else, so they cover every route, a
  // limited one's 429 included.
  registerSecurity(app, config);
  // The cookie parser before the limiter, which counts a request by the
  // session its cookie names.
  await app.register(fastifyCookie);
  // A 401 to a cookie that names no live session clears the browser's cache of images (docs/design/m4b-images.md, section 5.1).
  registerDeadCookieClear(app, cookie.name);
  // Before every route, since the limiter covers only routes added after it.
  await registerRequestLimits(app, { config, session: async (req) => (await sessions.lookup(req))?.id ?? null });
  // A DM's preview reaches only the routes that read page content, and any
  // other answers `400 previewing` before it runs (docs/design/m4-audiences.md,
  // section 4, OPUS-13). Before every route too, and after the limiter, so a
  // refused preview spends a request as any request does.
  registerPreview(app);
  // The live socket's route, after the limiter and the preview's hook, so both cover it.
  liveRoute();

  // Slow-limit rows older than every window, expired sessions, spent or
  // expired email links, sign-up and campaign invites that ended over a
  // week ago, the pages, departures and detached links the purge has due,
  // the images unused for 48 hours, the files deletions left and the image
  // trash (docs/design/m4b-images.md, section 5.10), and the reader cleanups
  // a crash or a failed batch left open (D-261223-44), one minute after
  // the start and hourly, when the server passes its times. Unref'd so the
  // timers never keep a test process alive.
  const imageCleanup = new ImageCleanup({ pool, dir: config.IMAGE_DIR, log: app.log, measureDisk, hold: (campaign, fn) => holds.system(campaign, fn) });
  cleanups.set(app, imageCleanup);
  app.addHook("onClose", () => imageCleanup.close());
  const readerCleanups = new ReaderCleanups({ pool, log: app.log });
  attachReaderCleanups(app, readerCleanups);
  app.addHook("onClose", () => readerCleanups.close());
  const runCleanup = () => {
    void Promise.all([limits.prune(), sessions.cleanup(), pruneEmailLinks(pool), pruneInvites(pool), pruneCampaignInvites(pool), pruneTrips(pool), pruneProofs(pool), imageCleanup.hourly(), readerCleanups.sweep()]).catch((err: unknown) =>
      app.log.warn({ err }, "hourly cleanup failed"),
    );
  };
  if (orphanTimes !== undefined) {
    const runOrphans = () => void imageCleanup.orphans();
    const firstOrphans = setTimeout(runOrphans, orphanTimes.afterBootMs);
    const orphans = setInterval(runOrphans, orphanTimes.everyMs);
    firstOrphans.unref();
    orphans.unref();
    app.addHook("onClose", async () => {
      clearTimeout(firstOrphans);
      clearInterval(orphans);
    });
  }
  if (cleanupTimes !== undefined) {
    const firstCleanup = setTimeout(runCleanup, cleanupTimes.afterBootMs);
    const cleanup = setInterval(runCleanup, cleanupTimes.everyMs);
    firstCleanup.unref();
    cleanup.unref();
    app.addHook("onClose", async () => {
      clearTimeout(firstCleanup);
      clearInterval(cleanup);
    });
  }

  // The database's state only, never its address or error (the log has the error).
  app.get("/healthz", async (req, reply) => {
    const database = await databaseAnswers(pool, req.log);
    if (!database) reply.code(503);
    return database ? { status: "ok", database: "ok" } : { status: "unavailable", database: "unreachable" };
  });

  // The mail queue, on a server with email (section 5). It counts an
  // address under the same HMAC as the sign-in limits, and on close drops
  // what waits and lets the send in flight finish, before the pool ends.
  const key = addressKey(config.secretKey);
  const email = hasEmail(config);
  const mailTransport = email ? (transport ?? createMailTransport(config)) : null;
  const mail = mailTransport ? new MailQueue({ pool, limits, transport: mailTransport, addressKey: (to) => addressHmac(key, to), log: app.log }) : null;
  if (mail) {
    queues.set(app, mail);
    app.addHook("onClose", async () => {
      await mail.close();
      mailTransport?.close();
    });
  }

  // One strict dispatcher for every call through that port, and the public
  // way for images by address, closed with the app. What a test passes is
  // the test's to close.
  let egress = strict;
  let way = publicWay;
  if (!egress || !way) {
    const made = createEgress(config);
    egress ??= made.strict;
    way ??= made.public;
    app.addHook("onClose", () => made.close());
  }

  const sso = config.sso === null ? null : new OidcClient(config.sso, providerWay(config.sso, egress));
  const auth: AuthDeps = { pool, config, sessions, hasher, limits, addressKey: key, email, mail, strict: egress, sso, imageCleanup, readerCleanups, holds };
  await registerAccountRoutes(app, auth);
  await registerSignInRoutes(app, auth);
  await registerSsoRoutes(app, auth);
  await registerSignUpRoutes(app, auth);
  await registerEmailLinkRoutes(app, auth);
  await registerSessionRoutes(app, auth);
  await registerCampaignRoutes(app, auth);
  await registerMemberRoutes(app, auth);
  await registerInviteRoutes(app, auth);
  await registerPageRoutes(app, auth, { disk });
  // Images: a folder the server cannot write stops the build, as a start (docs/design/m4b-images.md, section 3).
  const images = await Images.open({ config, pool, log: app.log, way, measureDisk, ...imageParts });
  app.addHook("onClose", () => images.close());
  await registerImageRoutes(app, auth, images);

  // The built SPA, when there is one. In development Vite serves it instead.
  const root = dist === undefined ? (existsSync(DIST) ? DIST : null) : dist;
  if (root) {
    await registerStatic(app, root);
  } else {
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not_found" satisfies ApiErrorCode }));
  }

  return app;
}

/** The SQLSTATE of a deadlock that Postgres broke by ending one of its transactions. */
const DEADLOCK = "40P01";

function deadlocked(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === DEADLOCK;
}

/**
 * The status of a client's own mistake: one of Fastify's errors, such as a
 * body that is not JSON, too large or of a wrong content type, each with an
 * `FST_` code. Null for anything else, such as a library's error whose
 * status describes some other request.
 */
function clientErrorStatus(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const { statusCode, code } = err as { statusCode?: unknown; code?: unknown };
  if (typeof statusCode !== "number" || statusCode < 400 || statusCode > 499) return null;
  return typeof code === "string" && code.startsWith("FST_") ? statusCode : null;
}

async function databaseAnswers(pool: pg.Pool, log: FastifyInstance["log"]): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${HEALTH_DATABASE_MS} ms`)), HEALTH_DATABASE_MS);
  });
  // The query's own timeout fails a check the database took but never
  // answers, and the pool then drops that connection, so stalled checks
  // cannot fill the pool. The timer bounds the wait for a free connection.
  // @types/pg leaves query_timeout off QueryConfig, though pg's Client.query reads it.
  const check: pg.QueryConfig & { query_timeout: number } = { text: "select 1", query_timeout: HEALTH_DATABASE_MS };
  try {
    await Promise.race([pool.query(check), late]);
    return true;
  } catch (err) {
    log.warn({ err }, "health check: the database did not answer");
    return false;
  } finally {
    clearTimeout(timer);
  }
}
