import type { FastifyInstance } from "fastify";

/** The longest a stop may take before the process exits anyway, inside the container's 30 s grace period. */
export const SHUTDOWN_DEADLINE_MS = 25_000;

/**
 * The graceful shutdown on a signal: stop accepting, close every live
 * socket `1012` (server/live/socket.ts's `preClose`) and every HTTP
 * connection (Fastify's `forceCloseConnections`, server/app.ts), then end
 * the pool, then exit 0. A step that fails never stops the step after it,
 * so the pool still ends, and the exit is then 1. A stop still running at
 * the deadline exits 1 too, so a stalled database cannot hold a deploy.
 * Each step logs when it ends, in ms since the stop began, so a stop that
 * hangs shows the step it hangs in.
 *
 * The shape of raccoon-vtt's server/shutdown.ts at commit d2768be0, which
 * also saves rooms. Rooms' stores come with milestone 5a's later commits.
 */
export async function shutDown(
  app: FastifyInstance,
  endPool: () => Promise<void>,
  opts: { deadlineMs?: number; exit?: (code: number) => void } = {},
): Promise<void> {
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const started = Date.now();
  const step = (msg: string) => app.log.info({ ms: Date.now() - started }, `shutdown: ${msg}`);
  // The timer also keeps the process alive, so a stop stuck on a promise
  // that nothing will settle still reaches it rather than exiting 0 when
  // nothing is left to run.
  const timer = setTimeout(() => {
    app.log.error({ ms: Date.now() - started }, "shutdown did not finish in time: forced exit");
    exit(1);
  }, opts.deadlineMs ?? SHUTDOWN_DEADLINE_MS);
  let failed = false;
  try {
    await app.close();
    step("server closed");
  } catch (err) {
    failed = true;
    app.log.error({ err }, "shutdown: the server's close failed");
  }
  try {
    await endPool();
    step("pool closed");
  } catch (err) {
    failed = true;
    app.log.error({ err }, "shutdown: the pool's close failed");
  }
  clearTimeout(timer);
  app.log.info({ ms: Date.now() - started }, failed ? "shut down with failures" : "shut down");
  exit(failed ? 1 : 0);
}
