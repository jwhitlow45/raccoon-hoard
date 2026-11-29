import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import type { BrowserContext } from "playwright-core";
import { DATABASE_URL, ROOT, type Server } from "./harness.ts";

/**
 * Accounts for the browser tests: invites from the admin command, as the
 * owner makes them, and accounts made through the sign-up route, so a test
 * of another screen can start signed in.
 */

const run = promisify(execFile);

export const PASSWORD = "otter-lantern-maple-harbor-kettle";

/** A fresh address, so runs against the same database never collide. */
export function newAddress(local = "e2e"): string {
  return `${local}-${randomUUID().slice(0, 8)}@example.com`;
}

/** The link `invite` prints, made by the admin command against the test server's database and origin. */
export async function makeInvite(server: Server, uses = 1): Promise<string> {
  const env = { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL, PUBLIC_ORIGIN: server.origin };
  const { stdout } = await run(process.execPath, ["server/admin.ts", "--no-schema", "invite", "--uses", String(uses)], { cwd: ROOT, env });
  const link = stdout.split("\n").find((line) => line.includes("#invite="));
  if (!link) throw new Error(`invite printed no link:\n${stdout}`);
  return link.trim();
}

/** The admin command's other commands, such as `signup-mode closed`. */
export async function admin(server: Server, args: string[]): Promise<string> {
  const env = { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL, PUBLIC_ORIGIN: server.origin };
  const { stdout } = await run(process.execPath, ["server/admin.ts", "--no-schema", ...args], { cwd: ROOT, env });
  return stdout;
}

export type TestAccount = { email: string; displayName: string; password: string; cookie: string };

/** An account made from a fresh invite through the sign-up route, with the session cookie it was given. */
export async function signedUpAccount(server: Server, opts: { email?: string; displayName?: string; password?: string } = {}): Promise<TestAccount> {
  const invite = new URL(await makeInvite(server)).hash.replace("#invite=", "");
  const email = opts.email ?? newAddress();
  const displayName = opts.displayName ?? "Bree";
  const password = opts.password ?? PASSWORD;
  const res = await fetch(`${server.origin}/api/sign-up/invite`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin },
    body: JSON.stringify({ invite, email, displayName, password }),
  });
  if (res.status !== 201) throw new Error(`sign-up answered ${res.status}: ${await res.text()}`);
  const cookie = /(?:^|;\s*)hoard=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  if (!cookie) throw new Error("sign-up set no session cookie");
  return { email, displayName, password, cookie };
}

/** Puts an account's session cookie in a browser context, so its pages open signed in. */
export async function useSession(context: BrowserContext, server: Server, account: Pick<TestAccount, "cookie">): Promise<void> {
  await context.addCookies([{ name: "hoard", value: account.cookie, url: server.origin, httpOnly: true, sameSite: "Strict" }]);
}

/**
 * Clears the slow limits that the browser tests' own address has spent in
 * earlier runs on this database, so a run never waits out the last one's
 * sign-ups and sign-ins. Only the loopback addresses' rows go.
 */
export async function clearLoopbackLimits(): Promise<void> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    await client.query("delete from rate_events where key like '%:127.0.0.1' or key like '%:0:0:0:0::/64'");
  } finally {
    await client.end();
  }
}

/** A new device signed in to the account through the sign-in route, by its cookie. */
export async function signInCookie(server: Server, account: Pick<TestAccount, "email" | "password">): Promise<string> {
  const res = await fetch(`${server.origin}/api/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: server.origin, "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15" },
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  if (res.status !== 200) throw new Error(`sign-in answered ${res.status}: ${await res.text()}`);
  const cookie = /(?:^|;\s*)hoard=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  if (!cookie) throw new Error("sign-in set no session cookie");
  return cookie;
}

/** Whether a cookie still names a live session, as the server answers it. */
export async function stillSignedIn(server: Server, cookie: string): Promise<boolean> {
  return (await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${cookie}` } })).status === 200;
}
