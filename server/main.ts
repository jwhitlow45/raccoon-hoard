import { effectiveSignupMode, storedSignupMode } from "./accounts/signupMode.ts";
import { buildApp } from "./app.ts";
import { hasEmail, loadConfig } from "./config.ts";
import { applySchema, closePool, getPool } from "./db.ts";
import { serializeError } from "./log.ts";
import { shutDown } from "./shutdown.ts";

/**
 * Boot: configuration, database, server, graceful shutdown
 * (server/shutdown.ts). A bad setting or an unreachable database stops the
 * boot here, before anything listens.
 */
async function boot() {
  const config = loadConfig();
  const pool = getPool(config.DATABASE_URL);
  await applySchema(pool);
  const app = await buildApp({ config, pool });
  // A stored `open` on a server without email reads as `invite`, so the
  // line says both, for an owner who set open and then removed SMTP.
  const stored = await storedSignupMode(pool);
  app.log.info({ stored, effective: effectiveSignupMode(stored, hasEmail(config)) }, "sign-up mode");
  return { config, app };
}

/**
 * One scrubbed line, as the logger would write it. Left to Node, an
 * uncaught error prints with every property, and a Postgres error's
 * `detail` can quote a row.
 */
function bootFailed(err: unknown): never {
  console.error(JSON.stringify({ level: 60, time: Date.now(), msg: "boot failed", err: serializeError(err) }));
  process.exit(1);
}

const { config, app } = await boot().catch(bootFailed);

let closing = false;
let listening: Promise<unknown> = Promise.resolve();
function onSignal(signal: string): void {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, "shutting down");
  // A stop asked for while the server is still binding waits for the bind, so the close finds it whole.
  void listening.catch(() => undefined).then(() => shutDown(app, closePool));
}
process.on("SIGTERM", () => onSignal("SIGTERM"));
process.on("SIGINT", () => onSignal("SIGINT"));

listening = app.listen({ port: config.PORT, host: config.HOST });
await listening.catch(bootFailed);
