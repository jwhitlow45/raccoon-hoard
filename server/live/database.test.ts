import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closePool, getOwnerPool, getPool } from "../db.ts";
import { smtpOptions } from "../mail/transport.ts";
import { testConfig } from "../testing.ts";

/**
 * The connections the app holds besides its sockets and HTTP
 * (docs/design/m5-coediting.md, section 7, Connections, D-261222-185): 22
 * to the database at most, the app's pool of 10, the admin command's owner
 * pool of 10, and the boot's owner client, which holds the boot lock until
 * the startup lock's own connection holds the serving lock, and its short
 * login client, after which the startup lock holds one of its own
 * (server/live/startupLock.itest.ts), and the settle's one connection,
 * opened after the boot's client closed, the first time a hold's COMMIT
 * goes unanswered (server/live/settle.ts),
 * and SMTP's tunnels, one a send, which the mail queue's one worker sends
 * one at a time (server/mail/queue.itest.ts), so 2 are never passed.
 */

after(async () => {
  await closePool();
});

test("the app's pool and the owner's pool each stop at 10 connections", () => {
  const config = testConfig();
  assert.equal(getPool(config).options.max, 10);
  assert.equal(getOwnerPool(config.DATABASE_URL).options.max, 10);
});

test("each email opens its own SMTP connection and keeps none in a pool", () => {
  const options = smtpOptions({ ...testConfig({ SMTP_HOST: "smtp.example.com", SMTP_FROM: "hoard@example.com", SMTP_PORT: "587" }), EGRESS_STRICT_PROXY: "http://egress:3128" }) as { pool?: unknown };
  assert.equal(options.pool, undefined);
});
