import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { mintResetLink } from "../accounts/emailLinks.ts";
import { mintInvite } from "../accounts/invites.ts";
import { setSignupMode } from "../accounts/signupMode.ts";
import { buildApp } from "../app.ts";
import { withTx } from "../auth/tx.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { accountWithPassword, emailConfig, linkToken, mailSettled, pageSession, prepareTestDatabase, scratchDatabase, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * A client that hangs up before its answer (docs/design/m1-accounts.md,
 * sections 4.8 and 5): each request goes over a real socket, which the
 * test destroys once the server has read the whole request and before the
 * route runs, as a client that closes during the route's hash or
 * transaction would. The change still commits, and its email is still
 * queued: a security notice at the change's commit, and every other email
 * at once, since the answer it waits for has nobody to hear it.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";
const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";
/** The header that asks the test's hook to hold a request until its client is gone. */
const HANG_UP = "x-test-hang-up";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let app: FastifyInstance;
let port: number;
let transport: FakeTransport;
const hasher = new TestHasher();
const log = new LogCapture();
let reached: (() => void) | null = null;

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  transport = new FakeTransport();
  transport.auto = true;
  app = await buildApp({ config: emailConfig(db.url), pool, log, dist: null, hasher, transport });
  // Runs once the body is read, before the route: it waits for the client's
  // socket to close, so the route's every step runs after the hang-up.
  app.addHook("preHandler", async (req) => {
    if (req.headers[HANG_UP] !== "1") return;
    const socket = req.raw.socket;
    const gone = socket.destroyed ? Promise.resolve() : new Promise<void>((resolve) => socket.once("close", () => resolve()));
    reached?.();
    await gone;
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
  await app?.close();
  await pool?.end();
  await db?.drop();
});

afterEach(async () => {
  await mailSettled(app);
});

function address(): string {
  return `hangup-${randomUUID().slice(0, 8)}@example.com`;
}

async function member(opts: { confirmed?: boolean } = {}): Promise<{ id: string; email: string }> {
  const email = address();
  const id = await accountWithPassword(pool, hasher, { email, password: PASSWORD });
  if (opts.confirmed !== false) await pool.query("update users set email_confirmed_at = now() where id = $1", [id]);
  return { id, email };
}

async function signIn(email: string, password = PASSWORD): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/sign-in", headers: SAME_ORIGIN, payload: JSON.stringify({ email, password }) });
  assert.equal(res.statusCode, 200, res.body);
  return res.cookies.find((c) => c.name === "hoard")!.value;
}

/**
 * Sends one request over a socket of its own and destroys the socket once
 * the server holds the whole request, before its route runs. Resolves
 * when the socket is gone.
 */
async function hangUp(method: "POST" | "DELETE", url: string, body: unknown, cookie?: string): Promise<void> {
  const payload = JSON.stringify(body);
  const session = await pageSession(pool, cookie);
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => undefined);
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  const headers = { ...SAME_ORIGIN, host: `127.0.0.1:${port}`, "content-length": String(Buffer.byteLength(payload)), [HANG_UP]: "1", ...(cookie ? { cookie: `hoard=${cookie}` } : {}), ...session };
  socket.write(`${method} ${url} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${payload}`);
  await arrived;
  reached = null;
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.destroy();
  await closed;
}

/** Waits for an email with `subject` to reach `to`, or fails after a few seconds. */
async function mailTo(to: string, subject: string): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    await mailSettled(app);
    if (transport.sent.some((m) => m.to === to && m.email.subject === subject)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`no "${subject}" email went out`);
}

describe("a security notice, after a client hangs up before the answer", () => {
  test("a password change commits and its notice goes", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    await hangUp("POST", "/api/account/password", { password: PASSWORD, newPassword: NEW_PASSWORD }, cookie);
    await mailTo(m.email, "Your Raccoon Hoard password was changed");
    assert.equal(await signIn(m.email, NEW_PASSWORD).then(() => true), true, "the new password works");
  });

  test("a reset commits and its notice goes", async () => {
    const m = await member();
    const minted = await withTx(pool, (tx) => mintResetLink(tx, m.id, 30));
    await hangUp("POST", "/api/password/reset", { token: minted!.token, password: NEW_PASSWORD });
    await mailTo(m.email, "Your Raccoon Hoard password was reset");
    assert.equal(await signIn(m.email, NEW_PASSWORD).then(() => true), true, "the new password works");
  });

  test("an email change's Confirm moves the account and its notice goes to the old address", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const to = address();
    const asked = await app.inject({ method: "POST", url: "/api/account/email", headers: { ...SAME_ORIGIN, cookie: `hoard=${cookie}`, ...(await pageSession(pool, cookie)) }, payload: JSON.stringify({ email: to, password: PASSWORD }) });
    assert.equal(asked.statusCode, 202, asked.body);
    await mailTo(to, "Confirm your new email for Raccoon Hoard");
    const token = linkToken(transport.sent.findLast((mail) => mail.to === to), "/confirm", "change");
    await hangUp("POST", "/api/email/confirm", { token });
    await mailTo(m.email, "Your Raccoon Hoard email was changed");
    const { rows } = await pool.query<{ email: string }>("select email from users where id = $1", [m.id]);
    assert.equal(rows[0]?.email, to);
  });
});

describe("an email whose answer hides the address, after a client hangs up before the answer", () => {
  test("open sign-up's link goes", async () => {
    await setSignupMode(pool, "open");
    try {
      const to = address();
      await hangUp("POST", "/api/sign-up", { email: to });
      await mailTo(to, "Finish signing up for Raccoon Hoard");
    } finally {
      await setSignupMode(pool, "invite");
    }
  });

  test("a sign-up from an invite gets its link", async () => {
    const { token } = await mintInvite(pool, { uses: 1, days: 7, note: null });
    const to = address();
    await hangUp("POST", "/api/sign-up", { email: to, invite: token });
    await mailTo(to, "Finish signing up for Raccoon Hoard");
  });

  test("Forgot password's link goes", async () => {
    const m = await member();
    await hangUp("POST", "/api/password/forgot", { email: m.email });
    await mailTo(m.email, "Reset your Raccoon Hoard password");
  });

  test("the confirm banner's Send link goes", async () => {
    const m = await member({ confirmed: false });
    const cookie = await signIn(m.email);
    await hangUp("POST", "/api/email/confirm/send", {}, cookie);
    await mailTo(m.email, "Confirm your email for Raccoon Hoard");
  });

  test("an email change's link goes to the new address", async () => {
    const m = await member();
    const cookie = await signIn(m.email);
    const to = address();
    await hangUp("POST", "/api/account/email", { email: to, password: PASSWORD }, cookie);
    await mailTo(to, "Confirm your new email for Raccoon Hoard");
  });
});
