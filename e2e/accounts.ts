import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import type { BrowserContext } from "playwright-core";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { DATABASE_URL, ROOT, waitFor, type Server } from "./harness.ts";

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

/** The admin command's other commands, such as `signup-mode closed`, with the server's own settings in `env`, such as DEV_MAIL_DIR. */
export async function admin(server: Server, args: string[], extra: Record<string, string> = {}): Promise<string> {
  const env = { PATH: process.env.PATH ?? "", NODE_ENV: "development", DATABASE_URL, PUBLIC_ORIGIN: server.origin, ...extra };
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

/**
 * The headers a page of the account sends with a request that acts: its
 * cookie, and the session it was read under, which the server holds such a
 * request to (docs/design/m3-pages.md, D-261202-34).
 */
export async function pageHeaders(server: Server, account: Pick<TestAccount, "cookie">): Promise<Record<string, string>> {
  const cookie = `hoard=${account.cookie}`;
  const res = await fetch(`${server.origin}/api/account`, { headers: { cookie } });
  const { sessionId } = (await res.json()) as { sessionId: string };
  return { "content-type": "application/json", origin: server.origin, cookie, [PAGE_SESSION_HEADER]: sessionId };
}

/** Whether a cookie still names a live session, as the server answers it. */
export async function stillSignedIn(server: Server, cookie: string): Promise<boolean> {
  return (await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${cookie}` } })).status === 200;
}

/** One email the server wrote into DEV_MAIL_DIR, as nodemailer's message fields. */
export type DevMail = { to: string; subject: string; text: string };

/** Every email in a DEV_MAIL_DIR, oldest first. */
export function devMails(dir: string): DevMail[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return names.map((name) => {
    const fields = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { to?: Array<{ address: string }> | { address: string }; subject: string; text: string };
    const to = Array.isArray(fields.to) ? fields.to[0]?.address : fields.to?.address;
    return { to: to ?? "", subject: fields.subject, text: fields.text };
  });
}

/** The link to `page` in the newest email to `to` that has one, once it arrives: the path and its fragment, `#token=` or, for an email change link, `#change=`. */
export async function linkInMail(dir: string, to: string, page: string, after = 0, name = "token"): Promise<string> {
  return waitFor(`an email to ${to} with a ${page} link`, () => {
    const mail = devMails(dir)
      .slice(after)
      .filter((m) => m.to === to && m.text.includes(`${page}#${name}=`))
      .at(-1);
    const match = mail ? new RegExp(`https?://[^/\\s]+(${page}#${name}=[A-Za-z0-9_-]+)`).exec(mail.text) : null;
    return match?.[1];
  });
}

/**
 * An account on a server with email, made as a person makes one: an invite
 * from the admin command, the address, then the emailed link's finish,
 * through the routes. Its address is confirmed, since the link proved it.
 */
export async function emailedAccount(server: Server, mailDir: string, opts: { email?: string; displayName?: string; password?: string } = {}): Promise<TestAccount> {
  const invite = new URL(await makeInvite(server)).hash.replace("#invite=", "");
  const email = opts.email ?? newAddress();
  const displayName = opts.displayName ?? "Bree";
  const password = opts.password ?? PASSWORD;
  // A visitor of its own, for a server that takes the client address from the header.
  const headers = { "content-type": "application/json", origin: server.origin, "cf-connecting-ip": visitorIp() };
  const asked = await fetch(`${server.origin}/api/sign-up`, { method: "POST", headers, body: JSON.stringify({ email, invite }) });
  if (asked.status !== 202) throw new Error(`sign-up answered ${asked.status}: ${await asked.text()}`);
  const token = (await linkInMail(mailDir, email, "/welcome")).split("#token=")[1];
  const res = await fetch(`${server.origin}/api/sign-up/finish`, { method: "POST", headers, body: JSON.stringify({ token, displayName, password }) });
  if (res.status !== 201) throw new Error(`the finish answered ${res.status}: ${await res.text()}`);
  const cookie = /(?:^|;\s*)hoard=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
  if (!cookie) throw new Error("the finish set no session cookie");
  return { email, displayName, password, cookie };
}

let visitors = 0;

/**
 * A client address of its own, from the block kept for benchmarks
 * (198.18.0.0/15), for a server that trusts CF-Connecting-IP: each browser
 * context or helper request counts as another visitor, so one test file's
 * requests never meet the request limiter's 120 a minute for one address,
 * and a test that fills one visitor's slow limits leaves the others alone.
 */
export function visitorIp(): string {
  visitors++;
  return `198.19.${Math.floor(visitors / 250) % 250}.${(visitors % 250) + 1}`;
}
