import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import type pg from "pg";
import type { ApiErrorCode } from "#shared/apiErrors.ts";
import type { Config } from "./config.ts";
import { registerSecurity } from "./http/security.ts";
import { registerStatic } from "./http/static.ts";
import { loggerOptions, type LogDestination } from "./log.ts";

export type AppDeps = {
  config: Config;
  pool: pg.Pool;
  /** Where log lines go. Tests pass a capture. Unset, they go to stdout, except under NODE_ENV=test, which logs nothing. */
  log?: LogDestination;
  /** The built client to serve. Unset, the repository's dist/ when it exists. Null serves none. */
  dist?: string | null;
};

/** How long /healthz waits for the database before it reports it unreachable. */
export const HEALTH_DATABASE_MS = 2_000;

const DIST = fileURLToPath(new URL("../dist/", import.meta.url));

/**
 * Builds the HTTP server without listening, so tests can drive it with
 * `app.inject`. Each area registers its routes from its own module
 * (server/http/*), one line here per module, after the security hooks.
 *
 * The shape of raccoon-vtt's server/app.ts at commit d2768be0.
 */
export async function buildApp({ config, pool, log, dist }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: log !== undefined || config.NODE_ENV !== "test" ? loggerOptions({ level: config.production ? "info" : "debug", destination: log }) : false,
    // cloudflared keeps idle origin connections for 90 s. A shorter Node
    // keep-alive makes it reuse sockets Node already closed, which shows up
    // as sporadic 502s (as RaccoonVTT found).
    keepAliveTimeout: 95_000,
    // On close, every HTTP connection closes, a request in flight included,
    // so a stop never waits out a client's keep-alive.
    forceCloseConnections: true,
    bodyLimit: 64 * 1024,
  });
  app.server.headersTimeout = 96_000;

  // An unexpected failure is logged and answered with a bare code: Fastify's
  // default would send the error's own message and code, such as a database
  // address, to anyone who can trigger it. Client errors from Fastify itself
  // (a malformed body, a wrong content type) keep their default answers.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status < 500) throw err;
    req.log.error({ err }, "request failed");
    return reply.code(status).send({ error: "internal" satisfies ApiErrorCode });
  });

  // Headers and CSRF before anything else, so they cover every route.
  registerSecurity(app, config);

  // The database's state only, never its address or error (the log has the error).
  app.get("/healthz", async (req, reply) => {
    const database = await databaseAnswers(pool, req.log);
    if (!database) reply.code(503);
    return database ? { status: "ok", database: "ok" } : { status: "unavailable", database: "unreachable" };
  });

  // The built SPA, when there is one. In development Vite serves it instead.
  const root = dist === undefined ? (existsSync(DIST) ? DIST : null) : dist;
  if (root) {
    await registerStatic(app, root);
  } else {
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not_found" satisfies ApiErrorCode }));
  }

  return app;
}

async function databaseAnswers(pool: pg.Pool, log: FastifyInstance["log"]): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${HEALTH_DATABASE_MS} ms`)), HEALTH_DATABASE_MS);
  });
  try {
    await Promise.race([pool.query("select 1"), late]);
    return true;
  } catch (err) {
    log.warn({ err }, "health check: the database did not answer");
    return false;
  } finally {
    clearTimeout(timer);
  }
}
