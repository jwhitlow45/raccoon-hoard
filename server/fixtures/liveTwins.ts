import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { buildApp } from "../app.ts";
import type { Config } from "../config.ts";
import { ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { liveConfig } from "./live.ts";
import { recordedDraw } from "./liveStates.ts";
import { TWIN_CAPS, type Twin } from "./twins.ts";

/*
 * The socket twins' apps (docs/design/m5-coediting.md, section 12's Socket
 * twins row): a twin of server/fixtures/twins.ts that listens, so real
 * sockets reach it, with the live tests' settings, each socket's address
 * from CF-Connecting-IP and the origin the socket checks. Both twins read
 * one clock the test moves by hand, so a socket's rates spend alike in
 * both whatever the wall clock does between steps, and the 60-second
 * check runs only when the test asks, so none falls inside a step in one
 * twin alone.
 */

/** A twin that listens, on `port`. Close it with `closeTwin()`. */
/** A twin's app, listening, with the config it reads, which a test may change for a step, and every client its rooms drew for a build. */
export type LiveTwin = Twin & { port: number; config: Config; drawn: ReadonlySet<number> };

/** A clock the twins' sockets read, in milliseconds, which the test moves. */
export type TwinClock = { ms: number };

/** A day, so the 60-second check's own timer never fires inside a run. */
const NO_TIMED_CHECK_MS = 86_400_000;

/**
 * A listening twin, or none: a setup that fails ends what it opened and
 * drops its database, as `openTwin()` does.
 */
export async function openLiveTwin(clock: TwinClock): Promise<LiveTwin> {
  const db = await scratchDatabase();
  const imageDir = mkdtempSync(join(tmpdir(), "hoard-live-twin-images-"));
  let owner: pg.Pool | undefined;
  let pool: pg.Pool | undefined;
  try {
    await prepareTestDatabase(db.url);
    owner = ownerPool(db.url);
    pool = testPool({ connectionString: db.url });
    const log = new LogCapture();
    const caps = Object.fromEntries(Object.entries(TWIN_CAPS).map(([k, v]) => [k, String(v)]));
    const config = liveConfig(db.url, { IMAGE_DIR: imageDir, ...caps });
    const { draw, drawn } = recordedDraw();
    const app = await buildApp({ config, pool, log, dist: null, live: { edits: true, now: () => clock.ms, checkMs: NO_TIMED_CHECK_MS, rooms: { draw } } });
    try {
      await app.listen({ port: 0, host: "127.0.0.1" });
    } catch (err) {
      await app.close();
      throw err;
    }
    const port = (app.server.address() as AddressInfo).port;
    return { url: db.url, owner, pool, app, log, imageDir, egress: null, drop: db.drop, port, config, drawn };
  } catch (err) {
    await pool?.end();
    await owner?.end();
    await db.drop();
    rmSync(imageDir, { recursive: true, force: true });
    throw err;
  }
}
