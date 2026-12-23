import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { CLOSE, MAX_FRAME_BYTES } from "#shared/live/limits.ts";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { liveConfig, openSocket, refusedUpgrade, signedIn, until } from "../fixtures/live.ts";
import { freshIp, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * The socket's log lines (docs/design/m5-coediting.md, section 9, Appendix
 * D, section 12's Logs row): canaries sent through every message type, in
 * a display name the server sends back, in fields the union refuses, in
 * a frame that does not parse, a binary frame, a frame past the bound and
 * the upgrade's query string, are found in no line, and each line has
 * Appendix D's fields and no message body.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
const log = new LogCapture();

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: liveConfig(db.url), pool, log, dist: null });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

test("no canary sent through any message reaches a line, and each line holds only its fields", async () => {
  const canaries = ["CANARY-NAME-bf31", "CANARY-FIELD-a90c", "CANARY-GARBAGE-77de", "CANARY-BINARY-5e21", "CANARY-BIG-0c4f", "CANARY-QUERY-d2e8", "CANARY-PING-41aa"];
  const dm = await signedIn(owner, { displayName: canaries[0] });
  const campaign = await seedCampaign(owner, [[dm.account, "dm"]]);
  const at = () => ({ "cf-connecting-ip": freshIp() });

  const good = await openSocket({ port, campaign, cookie: dm.cookie, headers: at(), path: `/api/campaigns/${campaign}/live?token=${canaries[5]}` });
  const welcome = await good.hello(dm);
  assert.equal(welcome.name, canaries[0], "the canary went out in the welcome");
  good.send({ t: "ping" });
  await good.next("pong");
  good.send({ t: "ping", note: canaries[6] });
  assert.equal((await good.closed).code, CLOSE.violation);

  const extra = await openSocket({ port, campaign, cookie: dm.cookie, headers: at() });
  extra.send({ t: "hello", v: 1, session: dm.id, tab: randomUUID(), [canaries[1]!]: canaries[1] });
  assert.equal((await extra.closed).code, CLOSE.violation);

  const garbage = await openSocket({ port, campaign, cookie: dm.cookie, headers: at() });
  await garbage.hello(dm);
  garbage.send(`{"t": "${canaries[2]}"`);
  assert.equal((await garbage.closed).code, CLOSE.violation);

  const binary = await openSocket({ port, campaign, cookie: dm.cookie, headers: at() });
  await binary.hello(dm);
  binary.ws.send(Buffer.from(canaries[3]!));
  assert.equal((await binary.closed).code, CLOSE.violation);

  const big = await openSocket({ port, campaign, cookie: dm.cookie, headers: at() });
  await big.hello(dm);
  big.send(`"${canaries[4]!.repeat(Math.ceil(MAX_FRAME_BYTES / canaries[4]!.length))}"`);
  assert.equal((await big.closed).code, CLOSE.tooBig);

  assert.deepEqual(await refusedUpgrade({ port, campaign, headers: at(), path: `/api/campaigns/${campaign}/live?session=${canaries[5]}` }), { status: 401, error: "no_session" });

  await until("every close's line", () => log.entries().filter((e) => e.msg === "socket closed").length >= 5);
  for (const canary of canaries) assert.ok(!log.text.includes(canary), canary);

  const entries = log.entries();
  const base = ["level", "time", "pid", "hostname", "reqId", "msg"];
  const fields = (e: Record<string, unknown>) => Object.keys(e).filter((k) => !base.includes(k)).sort();
  for (const e of entries.filter((x) => x.msg === "socket opened")) assert.deepEqual(fields(e), ["accountId", "campaignId", "socketId"]);
  for (const e of entries.filter((x) => x.msg === "socket closed")) assert.deepEqual(fields(e), ["accountId", "campaignId", "closedWith", "code", "edits", "pages", "socketId"]);
  const refused = entries.filter((x) => x.msg === "socket refused");
  assert.ok(refused.length > 0);
  // A refusal by a cap names the cap too, as upgrade.itest.ts holds.
  for (const e of refused) assert.deepEqual(fields(e).filter((k) => k !== "campaignId" && k !== "cap"), ["reason"]);
  // The upgrade's request line names the route, never its path's values or its query.
  const requests = entries.filter((x) => x.msg === "incoming request").map((x) => (x.req as { url: string }).url);
  assert.ok(requests.includes("/api/campaigns/:id/live"));
  assert.ok(!requests.some((u) => u.includes("?")));
});
