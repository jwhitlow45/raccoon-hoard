import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { applySchema, closePool, getPool } from "./db.ts";
import { shutDown } from "./shutdown.ts";

/**
 * Boot: configuration, database, server, graceful shutdown
 * (server/shutdown.ts). A bad setting or an unreachable database stops the
 * boot here, before anything listens.
 */
const config = loadConfig();
const pool = getPool(config.DATABASE_URL);
await applySchema(pool);
const app = await buildApp({ config, pool });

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
await listening;
