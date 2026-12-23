import { effectiveSignupMode, storedSignupMode } from "./accounts/signupMode.ts";
import { buildApp, CLEANUP_TIMES, ORPHAN_TIMES } from "./app.ts";
import { hasEmail, loadConfig } from "./config.ts";
import { closePool, getPool, startDatabase, type BootLog } from "./db.ts";
import { scrubLine, serializeError } from "./log.ts";
import { shutDown } from "./shutdown.ts";
import { lockedOutAccounts } from "./sso/identities.ts";

/** The boot's lines before the app's logger exists, in the shape that logger writes. */
const bootLog: BootLog = {
  warn: (fields, msg) => process.stdout.write(scrubLine(JSON.stringify({ level: 40, time: Date.now(), msg, ...fields }))),
};

/** Set once the app is built: what a lost startup lock does. Before that, the boot stops. */
let lockLost: (err?: Error) => void = (err) => bootFailed(err ?? new Error("the startup lock's connection ended"));

/**
 * Boot: configuration, database, the startup lock, server, graceful
 * shutdown (server/shutdown.ts). A bad setting, an unreachable database or
 * another server on the same database stops the boot here, before anything
 * listens, and another server stops it before it changes the database.
 * The schema runs as the owner, and only then does the runtime pool open,
 * as the app's own role.
 */
async function boot() {
  const config = loadConfig();
  const lock = await startDatabase(config, bootLog, { onLost: (err) => lockLost(err) });
  const pool = getPool(config);
  const app = await buildApp({ config, pool, cleanupTimes: CLEANUP_TIMES, orphanTimes: ORPHAN_TIMES });
  // In every mode, since turning the provider off strands an account with no password as surely as turning passwords off
  // strands one with no link. The `accounts` command says which.
  const lockedOut = await lockedOutAccounts(pool, config);
  if (lockedOut > 0) app.log.warn({ accounts: lockedOut, passwordLogin: config.passwordLogin }, "accounts with no way to sign in");
  // A stored `open` on a server without email reads as `invite`, so the
  // line says both, for an owner who set open and then removed SMTP.
  const stored = await storedSignupMode(pool);
  app.log.info({ stored, effective: effectiveSignupMode(stored, hasEmail(config)) }, "sign-up mode");
  return { config, app, lock };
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

const { config, app, lock } = await boot().catch(bootFailed);

let closing = false;
let listening: Promise<unknown> = Promise.resolve();
/** The pool, then the lock, so the next server starts only once this one stopped using the database. */
const endDatabase = async (): Promise<void> => {
  await closePool();
  await lock.release();
};
function onSignal(signal: string): void {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, "shutting down");
  // A stop asked for while the server is still binding waits for the bind, so the close finds it whole.
  void listening.catch(() => undefined).then(() => shutDown(app, endDatabase));
}
// The lock is gone, so another server may already hold the database: this
// one fails closed, closing every socket 1012, and exits 1 (docs/design/m5-coediting.md, section 6).
lockLost = (err) => {
  app.log.error({ err }, "startup lock lost");
  if (closing) return;
  closing = true;
  void listening.catch(() => undefined).then(() => shutDown(app, closePool, { exit: () => process.exit(1) }));
};
process.on("SIGTERM", () => onSignal("SIGTERM"));
process.on("SIGINT", () => onSignal("SIGINT"));

listening = app.listen({ port: config.PORT, host: config.HOST });
await listening.catch(bootFailed);
