import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { sha256 } from "#core/server/tokens.ts";
import { admin, clearLoopbackLimits, devMails, emailedAccount, linkInMail, makeInvite, newAddress, PASSWORD, signInCookie, stillSignedIn, useSession, visitorIp, type TestAccount } from "./accounts.ts";
import { invitePanel, newCampaign, newInvite } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, holdClock, launchChrome, openLine, ROOT, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * The flows of a server with email in the browser
 * (docs/design/m1-accounts.md, sections 4.2, 4.5, 7 and 11, Flows end to
 * end and Narrow screens), with DEV_MAIL_DIR standing in for the relay:
 * open sign-up from the address to the finished account, Forgot password
 * and the reset ending on **Sign in** with the address filled in
 * (D-261129-24), confirmation from the banner, and an email change from
 * the Account page through its link's Confirm (D-261129-14). Each link's
 * fragment is gone from the address bar before the app's first render.
 * Every state of Sign up by email, Finish signing up, Forgot password,
 * Reset password, Confirm email, the banner and the Account page's
 * **Change email** at 320, 360, 390 and 768 px, with nothing overflowing
 * sideways and 44 px targets on phones.
 *
 * The server trusts CF-Connecting-IP, and each page sends an address of
 * its own in it, so each counts as its own visitor, under the slow limits
 * and the request limiter alike.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = (typeof WIDTHS)[number];
const PHONE = WIDTHS[2];
const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";
/** The longest local part an address may have, so every state shows it at its widest. */
const LONG = "a".repeat(55);

const MAIL_DIR = path.join(ROOT, "test-results", "e2e-mail", randomUUID());
const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { DEV_MAIL_DIR: MAIL_DIR, TRUST_CF_CONNECTING_IP: "1" } });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  await clearLoopbackLimits();
  browser = await launchChrome();
});

// Every test here signs up, asks for mail and signs in from the browser's
// one address, so each starts with that address's slow limits unspent.
beforeEach(async () => {
  await clearLimits();
});

after(async () => {
  await browser?.close();
  await admin(server, ["signup-mode", "invite"]).catch(() => undefined);
  await db?.end();
  await server?.stop();
  rmSync(MAIL_DIR, { recursive: true, force: true });
});

/**
 * A page in a fresh context, as a visitor at a client address of its own,
 * recording the address bar at each of the app's renders, as
 * accounts.e2e.ts does.
 */
async function open(size: Size, at: string, opts: { account?: TestAccount; prepare?: (page: Page) => Promise<void> } = {}): Promise<{ context: BrowserContext; page: Page; ip: string }> {
  const ip = visitorIp();
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone, extraHTTPHeaders: { "cf-connecting-ip": ip } });
  if (opts.account) await useSession(context, server, opts.account);
  const page = await context.newPage();
  await page.addInitScript(() => {
    const g = globalThis as unknown as {
      __renders: string[];
      location: { href: string };
      document: { getElementById(id: string): { querySelector(s: string): unknown } | null };
      MutationObserver: new (cb: () => void) => { observe(target: unknown, opts: unknown): void };
    };
    g.__renders = [];
    new g.MutationObserver(() => {
      if (g.document.getElementById("root")?.querySelector("section, header")) g.__renders.push(g.location.href);
    }).observe(g.document, { childList: true, subtree: true });
  });
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  await opts.prepare?.(page);
  await page.goto(server.origin + at);
  await page.locator("section, header").first().waitFor();
  return { context, page, ip };
}

function firstRender(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { __renders: string[] }).__renders[0]);
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  if (size.width === 320 || size.width === 390) await shots.take(page, `${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

async function focusedId(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id);
}

/** The words of the element that has focus. */
async function focusedText(page: Page): Promise<string | null | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent);
}

/** The next email to `to` with a link to `page`, sent after `after` emails were in the folder, `#change=` for an email change link. */
function nextLink(to: string, page: string, after: number, name = "token"): Promise<string> {
  return linkInMail(MAIL_DIR, to, page, after, name);
}

/** The Account page's Email area. */
function emailArea(page: Page) {
  return page.getByRole("region", { name: "Email", exact: true });
}

/** Asks for an email change on the Account page. */
async function askChange(page: Page, to: string, password = PASSWORD): Promise<void> {
  await openLine(emailArea(page));
  await emailArea(page).getByLabel("New email").fill(to);
  await emailArea(page).getByLabel("Current password").fill(password);
  await emailArea(page).getByRole("button", { name: "Change email" }).click();
}

/**
 * The slow limits that earlier runs on this database spent: the loopback
 * address's, the visitors' (whose addresses each run hands out again) and
 * the server-wide sign-up and mail counts, which every visitor shares.
 */
async function clearLimits(): Promise<void> {
  await clearLoopbackLimits();
  await db.query("delete from rate_events where key like '%:198.19.%' or key in ('signup:site', 'mail:open', 'mail:members', 'mail:invited', 'mail:changes')");
}

/** Opens a link in the tab that is already showing, as a mail app hands a link to a browser: only the hash changes. */
function openInTab(page: Page, hash: string): Promise<string> {
  return page.evaluate((h) => ((globalThis as unknown as { location: { hash: string } }).location.hash = h), hash);
}

/** A link of `purpose` for `email`, stored as the routes store one. */
async function storedLink(purpose: "confirm" | "reset" | "signup", email: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  if (purpose === "signup") await db.query("insert into email_tokens (token_hash, purpose, email, expires_at) values ($1, 'signup', $2, now() + interval '1 day')", [sha256(token), email]);
  else if (purpose === "confirm") await db.query("insert into email_tokens (token_hash, purpose, email, user_id, expires_at) select $1, 'confirm', email, id, now() + interval '1 day' from users where email = $2", [sha256(token), email]);
  else await db.query("insert into email_tokens (token_hash, purpose, email, user_id, auth_epoch, expires_at) select $1, 'reset', email, id, auth_epoch, now() + interval '1 day' from users where email = $2", [sha256(token), email]);
  return token;
}

/**
 * Holds the next request to `path` until released. With `answered`, the
 * server has already answered it and only the answer waits, so whatever
 * the request does on the server is done before the page hears of it.
 * Later requests to `path` go straight through. `release` resolves once
 * the held answer has reached the page.
 */
async function hold(page: Page, path: string, opts: { answered?: boolean } = {}) {
  let release = () => {};
  let arrived = () => {};
  let first = true;
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  await page.route(`**${path}`, async (route) => {
    if (!first) return route.continue();
    first = false;
    const answer = opts.answered ? await route.fetch() : null;
    arrived();
    await new Promise<void>((resolve) => (release = resolve));
    if (answer) await route.fulfill({ response: answer });
    else await route.continue();
  });
  return {
    reached,
    release: async () => {
      const answered = page.waitForResponse((res) => new URL(res.url()).pathname === path);
      release();
      await answered;
    },
  };
}

/** Long enough for a late answer to land and for anything it caused to run. */
function settle(page: Page): Promise<void> {
  return page.waitForTimeout(500);
}

describe("flows end to end", () => {
  test("open sign-up: the address, the emailed link, then Finish signing up makes a confirmed account", async () => {
    await admin(server, ["signup-mode", "open"], { DEV_MAIL_DIR: MAIL_DIR });
    try {
      const sign = await open(PHONE, "/signup");
      const email = newAddress("open");
      const sent = devMails(MAIL_DIR).length;
      try {
        await sign.page.getByLabel("Email", { exact: true }).fill(email);
        await sign.page.getByRole("button", { name: "Send sign-up link" }).tap();
        await sign.page.getByText(`Check your email at ${email} for the next step.`).waitFor();
        assert.equal(await focusedText(sign.page), `Check your email at ${email} for the next step.`, "the words that took the form's place take focus");
      } finally {
        await sign.context.close();
      }
      const link = await nextLink(email, "/welcome", sent);
      const { context, page } = await open(PHONE, link);
      try {
        assert.equal(new URL((await firstRender(page)) ?? "").hash, "", "the token left the address bar before the first render");
        assert.equal(new URL(page.url()).hash, "");
        await page.getByRole("heading", { name: "Finish signing up" }).waitFor();
        assert.equal(await page.getByLabel("Email", { exact: true }).inputValue(), email);
        assert.equal(await page.getByLabel("Email", { exact: true }).getAttribute("autocomplete"), "username");
        await page.getByLabel("Display name", { exact: true }).fill("Wren");
        await page.getByRole("button", { name: "Use a suggested password" }).tap();
        await page.getByRole("button", { name: "Create account" }).tap();
        await page.waitForURL(`${server.origin}/campaigns`);
        await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
        assert.equal(await page.getByRole("button", { name: "Send link" }).count(), 0, "the link confirmed the address, so no banner");
      } finally {
        await context.close();
      }
    } finally {
      await admin(server, ["signup-mode", "invite"]);
    }
  });

  test("Forgot password, the emailed link and Reset password end on Sign in with the address filled in", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("forgetful") });
    const start = await open(PHONE, "/signin");
    const sent = devMails(MAIL_DIR).length;
    try {
      await start.page.getByRole("link", { name: "Forgot password?" }).tap();
      await start.page.waitForURL(`${server.origin}/forgot`);
      await start.page.getByLabel("Email", { exact: true }).fill(account.email.toUpperCase());
      await start.page.getByRole("button", { name: "Send reset link" }).tap();
      await start.page.getByText("If an account uses that address, we sent a link. It works for 30 minutes.").waitFor();
      assert.equal(await focusedText(start.page), "If an account uses that address, we sent a link. It works for 30 minutes.");
    } finally {
      await start.context.close();
    }
    const link = await nextLink(account.email, "/reset", sent);
    const { context, page } = await open(PHONE, link);
    try {
      assert.equal(new URL((await firstRender(page)) ?? "").hash, "", "the token left the address bar before the first render");
      await page.getByRole("heading", { name: "Reset password" }).waitFor();
      assert.equal(await page.getByLabel("Email", { exact: true }).inputValue(), account.email);
      await page.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      await page.getByRole("button", { name: "Save password" }).tap();
      await page.waitForURL(`${server.origin}/signin`);
      await page.getByText("Password saved. Every device is signed out. Sign in with your new password.").waitFor();
      assert.equal(await focusedText(page), "Password saved. Every device is signed out. Sign in with your new password.", "Sign in's words take the form's focus");
      assert.equal(await page.getByLabel("Email", { exact: true }).inputValue(), account.email, "the address is filled in");
      await layoutOk(page, PHONE, "flow-sign-in-after-reset");
      await page.getByLabel("Password", { exact: true }).fill(NEW_PASSWORD);
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      assert.equal((await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${account.cookie}` } })).status, 401, "the reset signed out the device that signed up");
    } finally {
      await context.close();
    }
  });

  test("an account made before the server had email confirms its address from the banner", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("unconfirmed") });
    await db.query("update users set email_confirmed_at = null where email = $1", [account.email]);
    const home = await open(PHONE, "/", { account });
    const sent = devMails(MAIL_DIR).length;
    try {
      await home.page.getByText(`Your email address isn't confirmed yet. We'll send a link to ${account.email}.`).waitFor();
      let asked = 0;
      home.page.on("request", (r) => void (r.method() === "POST" && asked++));
      await holdClock(home.page);
      await home.page.getByRole("button", { name: "Send link" }).tap();
      await home.page.getByText("Check your email for the link.").waitFor();
      // The second tap of a double tap, which would send another link.
      await home.page.getByRole("button", { name: "Send link" }).tap();
      const link = await nextLink(account.email, "/confirm", sent);
      assert.equal(asked, 1);
      await home.page.clock.resume();
      await home.page.goto(server.origin + link);
      await home.page.getByRole("heading", { name: "Confirm email" }).waitFor();
      assert.equal(new URL(home.page.url()).hash, "");
      await home.page.getByText(account.email, { exact: true }).waitFor();
      await home.page.getByRole("button", { name: "Confirm" }).tap();
      await home.page.getByText("Email confirmed.").waitFor();
      assert.equal(await focusedText(home.page), "Email confirmed.");
      await home.page.getByRole("link", { name: "Back to Home" }).tap();
      await home.page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      assert.equal(await home.page.getByRole("button", { name: "Send link" }).count(), 0, "the banner is gone");
    } finally {
      await home.context.close();
    }
  });

  test("New campaign asks the server about the address: a tab opened before a confirmation in another tab creates, and one that thought it confirmed shows the banner", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("confirm-elsewhere") });
    await db.query("update users set email_confirmed_at = null where email = $1", [account.email]);
    const first = await open(PHONE, "/campaigns/new", { account });
    try {
      await first.page.getByText(`Your email address isn't confirmed yet. We'll send a link to ${account.email}.`).waitFor();
      // The address is confirmed in another tab of the same browser, which this tab never hears of.
      const other = await first.context.newPage();
      await other.goto(`${server.origin}/confirm#token=${await storedLink("confirm", account.email)}`);
      await other.getByRole("button", { name: "Confirm" }).tap();
      await other.getByText("Email confirmed.").waitFor();
      await other.close();
      await first.page.getByLabel("Name", { exact: true }).fill("Confirmed Elsewhere");
      await first.page.getByRole("button", { name: "Create campaign" }).tap();
      await first.page.waitForURL(/\/c\/[0-9a-f-]{36}$/);
      await first.page.getByRole("heading", { level: 1, name: "Confirmed Elsewhere" }).waitFor();

      // The other way round: this tab holds the account as confirmed, and the server says it is not.
      await first.page.goto(`${server.origin}/campaigns/new`);
      await first.page.getByRole("button", { name: "Create campaign" }).waitFor();
      assert.equal(await first.page.getByRole("button", { name: "Send link" }).count(), 0);
      await db.query("update users set email_confirmed_at = null where email = $1", [account.email]);
      await first.page.getByLabel("Name", { exact: true }).fill("Not Yet");
      await first.page.getByRole("button", { name: "Create campaign" }).tap();
      await first.page.getByRole("status").getByText("Confirm your email address before you start a campaign.").waitFor();
      await first.page.getByRole("button", { name: "Send link" }).waitFor();
      assert.equal(new URL(first.page.url()).pathname, "/campaigns/new");
    } finally {
      await first.context.close();
    }
  });

  test("Make invite link and Join campaign ask the server about the address too: tabs opened before a confirmation elsewhere invite and join, and ones that thought it confirmed show the banner", async () => {
    const dm = await emailedAccount(server, MAIL_DIR, { email: newAddress("invite-elsewhere") });
    const joiner = await emailedAccount(server, MAIL_DIR, { email: newAddress("join-elsewhere"), displayName: "Corin" });
    const late = await emailedAccount(server, MAIL_DIR, { email: newAddress("join-late"), displayName: "Dana" });
    const campaign = await newCampaign(server, dm, "Confirmed Elsewhere");
    const invite = await newInvite(server, dm, campaign.id);
    const invitePath = new URL(invite.link).pathname + new URL(invite.link).hash;
    await db.query("update users set email_confirmed_at = null where email = any($1)", [[dm.email, joiner.email]]);
    const day = await open(PHONE, `/c/${campaign.id}`, { account: dm });
    const joining = await open(PHONE, invitePath, { account: joiner });
    const contexts = [day.context, joining.context];
    try {
      await day.page.getByText(`Your email address isn't confirmed yet. We'll send a link to ${dm.email}.`).waitFor();
      await joining.page.getByText(`Your email address isn't confirmed yet. We'll send a link to ${joiner.email}.`).waitFor();
      await joining.page.getByText("Bree invited you to join as a Player.").waitFor();
      // Each address is confirmed in another tab of the same browser, which these tabs never hear of.
      for (const [{ context }, account] of [
        [day, dm],
        [joining, joiner],
      ] as const) {
        const other = await context.newPage();
        await other.goto(`${server.origin}/confirm#token=${await storedLink("confirm", account.email)}`);
        await other.getByRole("button", { name: "Confirm" }).tap();
        await other.getByText("Email confirmed.").waitFor();
        await other.close();
      }
      await day.page.getByRole("button", { name: "Make invite link" }).tap();
      await day.page.getByLabel("Invite link, good for 7 days").waitFor();
      await joining.page.getByRole("button", { name: "Join campaign" }).tap();
      await joining.page.waitForURL(`${server.origin}/c/${campaign.id}`);

      // The other way round: new tabs hold the accounts as confirmed, and the server says they are not.
      const members = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
      contexts.push(members.context);
      const panel = await invitePanel(members.page, (button) => button.tap());
      await panel.getByRole("button", { name: "Make invite" }).waitFor();
      assert.equal(await members.page.getByRole("button", { name: "Send link" }).count(), 0);
      const lateJoin = await open(PHONE, invitePath, { account: late });
      contexts.push(lateJoin.context);
      await lateJoin.page.getByRole("button", { name: "Join campaign" }).waitFor();
      await db.query("update users set email_confirmed_at = null where email = any($1)", [[dm.email, late.email]]);
      await panel.getByRole("button", { name: "Make invite" }).tap();
      await panel.getByRole("status").getByText("Confirm your email address before you invite anyone.").waitFor();
      await members.page.getByRole("button", { name: "Send link" }).waitFor();
      await lateJoin.page.getByRole("button", { name: "Join campaign" }).tap();
      await lateJoin.page.getByRole("status").getByText("Confirm your email address before you join.").waitFor();
      await lateJoin.page.getByRole("button", { name: "Send link" }).waitFor();
    } finally {
      for (const context of contexts) await context.close();
    }
  });

  test("a new link opened in the same tab after Confirm or Send sign-up link shows that link, not the last one's outcome", async () => {
    /** A confirmation link to an account's address, made as the banner's Send link makes one. */
    const confirmLink = async (email: string): Promise<string> => {
      const token = randomBytes(32).toString("base64url");
      await db.query("insert into email_tokens (token_hash, purpose, email, user_id, expires_at) select $1, 'confirm', email, id, now() + interval '1 day' from users where email = $2", [sha256(token), email]);
      return token;
    };
    const first = await emailedAccount(server, MAIL_DIR, { email: newAddress("relink-a") });
    const second = await emailedAccount(server, MAIL_DIR, { email: newAddress("relink-b") });
    await db.query("update users set email_confirmed_at = null where email = any($1)", [[first.email, second.email]]);
    const confirm = await open(PHONE, `/confirm#token=${await confirmLink(first.email)}`);
    try {
      await confirm.page.getByRole("button", { name: "Confirm" }).tap();
      await confirm.page.getByText("Email confirmed.").waitFor();
      await openInTab(confirm.page, `token=${await confirmLink(second.email)}`);
      await confirm.page.getByText(second.email, { exact: true }).waitFor();
      assert.equal(await confirm.page.getByText("Email confirmed.").count(), 0, "the last link's outcome is gone");
      await confirm.page.getByRole("button", { name: "Confirm" }).tap();
      await confirm.page.getByText("Email confirmed.").waitFor();
      const { rows } = await db.query<{ n: number }>("select count(*)::int as n from users where email = any($1) and email_confirmed_at is not null", [[first.email, second.email]]);
      assert.equal(rows[0]?.n, 2);
      // An email change link that no longer works, opened after that outcome, says so.
      await openInTab(confirm.page, `change=${"A".repeat(43)}`);
      await confirm.page.getByText("This link no longer works.", { exact: false }).waitFor();
      assert.equal(await confirm.page.getByText("Email confirmed.").count(), 0);
    } finally {
      await confirm.context.close();
    }

    const invite = (await makeInvite(server)).slice(server.origin.length);
    const another = (await makeInvite(server)).slice(server.origin.length + "/signup".length);
    const signUp = await open(PHONE, invite);
    try {
      const email = newAddress("relink-c");
      await signUp.page.getByLabel("Email", { exact: true }).fill(email);
      await signUp.page.getByRole("button", { name: "Send sign-up link" }).click();
      await signUp.page.getByText(`Check your email at ${email} for the next step.`).waitFor();
      await openInTab(signUp.page, another);
      await signUp.page.getByRole("button", { name: "Send sign-up link" }).waitFor();
      assert.equal(await signUp.page.getByLabel("Email", { exact: true }).inputValue(), "", "a fresh form for the new invite");
      assert.equal(await signUp.page.getByText(`Check your email at ${email} for the next step.`).count(), 0);
    } finally {
      await signUp.context.close();
    }
  });

  test("a link's answer that arrives after another link opened in the tab leaves the newer link on screen, at Confirm, Reset, Finish signing up and Sign up", async () => {
    const [a, b] = [await emailedAccount(server, MAIL_DIR, { email: newAddress("stale-a") }), await emailedAccount(server, MAIL_DIR, { email: newAddress("stale-b") })];
    await db.query("update users set email_confirmed_at = null where email = any($1)", [[a.email, b.email]]);
    const confirm = await open(PHONE, `/confirm#token=${await storedLink("confirm", a.email)}`);
    try {
      const held = await hold(confirm.page, "/api/email/confirm");
      await confirm.page.getByRole("button", { name: "Confirm" }).tap();
      await held.reached;
      await openInTab(confirm.page, `token=${await storedLink("confirm", b.email)}`);
      await confirm.page.getByText(b.email, { exact: true }).waitFor();
      await held.release();
      await settle(confirm.page);
      assert.equal(await confirm.page.getByText("Email confirmed.").count(), 0, "the earlier link's outcome stays off the screen");
      await confirm.page.getByText(b.email, { exact: true }).waitFor();
      await confirm.page.unroute("**/api/email/confirm");
      await confirm.page.getByRole("button", { name: "Confirm" }).tap();
      await confirm.page.getByText("Email confirmed.").waitFor();
      const { rows } = await db.query<{ n: number }>("select count(*)::int as n from users where email = any($1) and email_confirmed_at is not null", [[a.email, b.email]]);
      assert.equal(rows[0]?.n, 2, "both links were used, each once");
    } finally {
      await confirm.context.close();
    }

    const [c, d] = [await emailedAccount(server, MAIL_DIR, { email: newAddress("stale-c") }), await emailedAccount(server, MAIL_DIR, { email: newAddress("stale-d") })];
    const reset = await open(PHONE, `/reset#token=${await storedLink("reset", c.email)}`);
    try {
      await reset.page.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      const held = await hold(reset.page, "/api/password/reset");
      await reset.page.getByRole("button", { name: "Save password" }).tap();
      await held.reached;
      await openInTab(reset.page, `token=${await storedLink("reset", d.email)}`);
      await reset.page.getByText(d.email, { exact: true }).waitFor();
      await held.release();
      await settle(reset.page);
      assert.equal(new URL(reset.page.url()).pathname, "/reset", "the earlier link's answer goes nowhere");
      await reset.page.getByText(d.email, { exact: true }).waitFor();
      assert.equal(await reset.page.getByLabel("New password", { exact: true }).inputValue(), "", "a fresh form for the newer link");
      await reset.page.unroute("**/api/password/reset");
      await reset.page.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      await reset.page.getByRole("button", { name: "Save password" }).tap();
      await reset.page.waitForURL(`${server.origin}/signin`);
      assert.equal(await reset.page.getByLabel("Email", { exact: true }).inputValue(), d.email);
    } finally {
      await reset.context.close();
    }

    const [e, f] = [newAddress("stale-e"), newAddress("stale-f")];
    // A sign-up link with no invite makes an account only while sign-up is open.
    await admin(server, ["signup-mode", "open"], { DEV_MAIL_DIR: MAIL_DIR });
    const finish = await open(PHONE, `/welcome#token=${await storedLink("signup", e)}`);
    try {
      await finish.page.getByLabel("Display name", { exact: true }).fill("Bree");
      await finish.page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      const held = await hold(finish.page, "/api/sign-up/finish");
      await finish.page.getByRole("button", { name: "Create account" }).tap();
      await held.reached;
      await openInTab(finish.page, `token=${await storedLink("signup", f)}`);
      await finish.page.getByText(f, { exact: true }).waitFor();
      await held.release();
      await settle(finish.page);
      // The earlier link's answer signed this device in, so the page says so, and stays.
      assert.equal(new URL(finish.page.url()).pathname, "/welcome");
      await finish.page.getByText(`You're signed in as Bree (${e}).`, { exact: false }).waitFor();
      await finish.page.getByRole("button", { name: "Sign out" }).tap();
      await finish.page.getByText(f, { exact: true }).waitFor();
      await finish.page.getByRole("button", { name: "Create account" }).waitFor();
    } finally {
      await finish.context.close();
      await admin(server, ["signup-mode", "invite"]);
    }

    const first = (await makeInvite(server)).slice(server.origin.length);
    const second = (await makeInvite(server)).slice(server.origin.length + "/signup".length);
    const signUp = await open(PHONE, first);
    try {
      const email = newAddress("stale-g");
      await signUp.page.getByLabel("Email", { exact: true }).fill(email);
      const held = await hold(signUp.page, "/api/sign-up");
      await signUp.page.getByRole("button", { name: "Send sign-up link" }).click();
      await held.reached;
      await openInTab(signUp.page, second);
      await signUp.page.waitForFunction(() => (globalThis as unknown as { document: { querySelector(s: string): { value: string } | null } }).document.querySelector("#email")?.value === "");
      await held.release();
      await settle(signUp.page);
      assert.equal(await signUp.page.getByText(`Check your email at ${email} for the next step.`).count(), 0, "the earlier invite's answer shows nothing");
      await signUp.page.getByRole("button", { name: "Send sign-up link" }).waitFor();
      assert.equal(await signUp.page.getByLabel("Email", { exact: true }).inputValue(), "");
    } finally {
      await signUp.context.close();
    }
  });

  test("the same link opened again while its answer is on its way gets a fresh check and form, and the late answer leaves it free to act, at Confirm, Reset, Finish signing up and Sign up", async () => {
    /** Opens `hash` in the tab, waiting for the check the page makes of it. */
    const reopen = async (page: Page, hash: string, check: string) => {
      const checked = page.waitForResponse((res) => new URL(res.url()).pathname === check);
      await openInTab(page, hash);
      await checked;
    };
    /** Waits for a field to be empty, as it is in a fresh form. */
    const emptied = (page: Page, id: string) =>
      page.waitForFunction((at) => (globalThis as unknown as { document: { getElementById(s: string): { value: string } | null } }).document.getElementById(at)?.value === "", id, { timeout: 5000 });
    const notBusy = async (page: Page, name: string) => assert.equal(await page.getByRole("button", { name }).getAttribute("aria-busy"), null, `${name} is not left busy`);

    const a = await emailedAccount(server, MAIL_DIR, { email: newAddress("again-a") });
    await db.query("update users set email_confirmed_at = null where email = $1", [a.email]);
    const confirmToken = await storedLink("confirm", a.email);
    const confirm = await open(PHONE, `/confirm#token=${confirmToken}`);
    try {
      const held = await hold(confirm.page, "/api/email/confirm");
      await confirm.page.getByRole("button", { name: "Confirm" }).tap();
      await held.reached;
      await reopen(confirm.page, `token=${confirmToken}`, "/api/email-links/check");
      await confirm.page.getByText(a.email, { exact: true }).waitFor();
      await held.release();
      await settle(confirm.page);
      assert.equal(await confirm.page.getByText("Email confirmed.").count(), 0, "the first opening's outcome stays off the screen");
      await notBusy(confirm.page, "Confirm");
      await confirm.page.getByRole("button", { name: "Confirm" }).tap();
      await confirm.page.getByText("This link no longer works. Each link works once, for 24 hours.").waitFor();
    } finally {
      await confirm.context.close();
    }

    const c = await emailedAccount(server, MAIL_DIR, { email: newAddress("again-c") });
    const resetToken = await storedLink("reset", c.email);
    const reset = await open(PHONE, `/reset#token=${resetToken}`);
    try {
      await reset.page.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      const held = await hold(reset.page, "/api/password/reset");
      await reset.page.getByRole("button", { name: "Save password" }).tap();
      await held.reached;
      await reopen(reset.page, `token=${resetToken}`, "/api/email-links/check");
      await emptied(reset.page, "password");
      await held.release();
      await settle(reset.page);
      assert.equal(new URL(reset.page.url()).pathname, "/reset", "the first opening's answer goes nowhere");
      await notBusy(reset.page, "Save password");
      await reset.page.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      await reset.page.getByRole("button", { name: "Save password" }).tap();
      await reset.page.getByText("This link no longer works. Each link works once, until it expires.").waitFor();
    } finally {
      await reset.context.close();
    }

    const e = newAddress("again-e");
    await admin(server, ["signup-mode", "open"], { DEV_MAIL_DIR: MAIL_DIR });
    const finishToken = await storedLink("signup", e);
    const finish = await open(PHONE, `/welcome#token=${finishToken}`);
    try {
      await finish.page.getByLabel("Display name", { exact: true }).fill("Bree");
      await finish.page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      const held = await hold(finish.page, "/api/sign-up/finish");
      await finish.page.getByRole("button", { name: "Create account" }).tap();
      await held.reached;
      await reopen(finish.page, `token=${finishToken}`, "/api/email-links/check");
      await emptied(finish.page, "displayName");
      await held.release();
      await settle(finish.page);
      // The first opening's answer signed this device in, so the page says so.
      await finish.page.getByText(`You're signed in as Bree (${e}).`, { exact: false }).waitFor();
    } finally {
      await finish.context.close();
    }

    // Open sign-up's form stays when a link of another kind opens over it, so its late answer must still free it.
    const openForm = await open(PHONE, "/signup");
    try {
      const email = newAddress("again-f");
      await openForm.page.getByLabel("Email", { exact: true }).fill(email);
      const held = await hold(openForm.page, "/api/sign-up");
      await openForm.page.getByRole("button", { name: "Send sign-up link" }).click();
      await held.reached;
      await openInTab(openForm.page, `token=${"A".repeat(43)}`);
      await held.release();
      await settle(openForm.page);
      assert.equal(await openForm.page.getByText(`Check your email at ${email} for the next step.`).count(), 0, "the answer from before the link shows nothing");
      await notBusy(openForm.page, "Send sign-up link");
      await openForm.page.getByRole("button", { name: "Send sign-up link" }).click();
      await openForm.page.getByText(`Check your email at ${email} for the next step.`).waitFor();
    } finally {
      await openForm.context.close();
      await admin(server, ["signup-mode", "invite"]);
    }

    const inviteLink = (await makeInvite(server)).slice(server.origin.length);
    const signUp = await open(PHONE, inviteLink);
    try {
      await signUp.page.getByLabel("Email", { exact: true }).fill(newAddress("again-g"));
      const held = await hold(signUp.page, "/api/sign-up");
      await signUp.page.getByRole("button", { name: "Send sign-up link" }).click();
      await held.reached;
      await reopen(signUp.page, inviteLink.slice("/signup".length), "/api/sign-up-invites/check");
      await emptied(signUp.page, "email");
      await held.release();
      await settle(signUp.page);
      await notBusy(signUp.page, "Send sign-up link");
      const email = newAddress("again-h");
      await signUp.page.getByLabel("Email", { exact: true }).fill(email);
      await signUp.page.getByRole("button", { name: "Send sign-up link" }).click();
      await signUp.page.getByText(`Check your email at ${email} for the next step.`).waitFor();
    } finally {
      await signUp.context.close();
    }
  });

  test("a confirmation's answer that lands after the account moved to a new address in the same tab leaves the new address on screen", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("late-confirm"), displayName: "Bree" });
    await db.query("update users set email_confirmed_at = null where email = $1", [account.email]);
    const to = newAddress("late-moved");
    const { context, page } = await open(PHONE, "/account", { account });
    const sent = devMails(MAIL_DIR).length;
    try {
      await askChange(page, to);
      await emailArea(page).getByText(`Check your email at ${to} to finish.`).waitFor();
      const change = await nextLink(to, "/confirm", sent, "change");
      await page.goto(`${server.origin}/confirm#token=${await storedLink("confirm", account.email)}`);
      await page.getByText(account.email, { exact: true }).waitFor();
      const held = await hold(page, "/api/email/confirm", { answered: true });
      await page.getByRole("button", { name: "Confirm" }).tap();
      await held.reached;
      await openInTab(page, change.slice("/confirm".length));
      await page.getByText(to, { exact: true }).waitFor();
      const reloaded = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/account" && res.request().method() === "GET");
      await page.getByRole("button", { name: "Confirm" }).tap();
      await page.getByText("Your account now uses this address.").waitFor();
      await reloaded;
      await held.release();
      await settle(page);
      await page.getByRole("link", { name: "Back to Home" }).tap();
      await page.getByRole("button", { name: "Account: Bree" }).tap();
      await page.getByRole("link", { name: "Account" }).tap();
      await emailArea(page).getByText(to, { exact: true }).waitFor();
      assert.equal(await emailArea(page).getByText(account.email, { exact: true }).count(), 0, "the address the account left stays off the screen");
    } finally {
      await context.close();
    }
  });

  test("a Send link answer that finds its session gone, arriving after another sign-in, signs nobody out", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("late-banner"), displayName: "Bree" });
    const next = await emailedAccount(server, MAIL_DIR, { email: newAddress("late-next"), displayName: "Corin" });
    await db.query("update users set email_confirmed_at = null where email = $1", [account.email]);
    const { context, page } = await open(PHONE, "/", { account });
    try {
      let release = () => {};
      let arrived = () => {};
      const reached = new Promise<void>((resolve) => (arrived = resolve));
      await page.route("**/api/email/confirm/send", async (route) => {
        arrived();
        await new Promise<void>((resolve) => (release = resolve));
        await route.fulfill({ status: 401, json: { error: "no_session" } });
      });
      await page.getByRole("button", { name: "Send link" }).tap();
      await reached;
      await page.getByRole("button", { name: "Account: Bree" }).tap();
      await page.getByRole("button", { name: "Sign out" }).tap();
      await page.waitForURL(`${server.origin}/signin`);
      await page.getByLabel("Email", { exact: true }).fill(next.email);
      await page.getByLabel("Password", { exact: true }).fill(next.password);
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.getByRole("button", { name: "Account: Corin" }).waitFor();
      release();
      // Long enough for the late answer to land and for a redirect it caused to run.
      await page.waitForTimeout(500);
      assert.notEqual(new URL(page.url()).pathname, "/signin");
      await page.getByRole("button", { name: "Account: Corin" }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("Send link in a tab left open mails nothing to the account that signed in since, and its page stops (D-261223-615)", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("left-banner"), displayName: "Bree" });
    const since = await emailedAccount(server, MAIL_DIR, { email: newAddress("since-banner"), displayName: "Corin" });
    await db.query("update users set email_confirmed_at = null where email = any($1)", [[account.email, since.email]]);
    const { context, page } = await open(PHONE, "/campaigns", { account });
    try {
      const send = page.getByRole("button", { name: "Send link" });
      await send.waitFor();
      // The cookie changes under the tab, which hears nothing of it, as one that sleeps doesn't.
      await useSession(context, server, since);
      await send.tap();
      await page.getByText("Another sign-in took over this device, so this page stopped. Reload to carry on.", { exact: true }).waitFor();
      assert.equal(await send.count(), 0, "the address the banner names is the account's before");
      assert.equal((await db.query("select 1 from email_tokens where purpose = 'confirm' and email = any($1)", [[account.email, since.email]])).rowCount, 0);
      await page.getByRole("button", { name: "Reload", exact: true }).tap();
      await page.getByText(`We'll send a link to ${since.email}.`).waitFor();
    } finally {
      await context.close();
    }
  });

  test("a password change on the Account page ends the wait for an email change it voided, there and after a visit elsewhere", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("waiter") });
    const to = newAddress("voided");
    // A visit to another page without a reload goes through the account's menu.
    const { context, page } = await open(WIDTHS[3], "/account", { account });
    try {
      await askChange(page, to);
      await emailArea(page).getByText(`Waiting for you to confirm ${to}`).waitFor();
      await emailArea(page).getByText(`Check your email at ${to} to finish.`).waitFor();
      const password = page.getByRole("region", { name: "Password", exact: true });
      await openLine(password);
      await password.getByLabel("Current password").fill(account.password);
      await password.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      await password.getByRole("button", { name: "Change password" }).click();
      await password.getByText("Password changed. Every other device is signed out.").waitFor();
      assert.equal(await emailArea(page).getByText(/^Waiting for you to confirm/).count(), 0, "the change it voided waits no more");
      assert.equal(await emailArea(page).getByText(/^Check your email at/).count(), 0, "and its link is not to be looked for");
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("link", { name: "Your campaigns" }).click();
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("link", { name: "Account" }).click();
      await emailArea(page).getByText(account.email, { exact: true }).waitFor();
      assert.equal(await emailArea(page).getByText(/^Waiting for you to confirm/).count(), 0, "nor after a visit to another page");
    } finally {
      await context.close();
    }
  });

  test("an email change's answer that lands after a password change voided its link shows no wait, there and after a visit elsewhere", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("late-waiter") });
    const to = newAddress("late-voided");
    // A visit to another page without a reload goes through the account's menu.
    const { context, page } = await open(WIDTHS[3], "/account", { account });
    try {
      const held = await hold(page, "/api/account/email", { answered: true });
      await askChange(page, to);
      await held.reached;
      const password = page.getByRole("region", { name: "Password", exact: true });
      await openLine(password);
      await password.getByLabel("Current password").fill(account.password);
      await password.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      await password.getByRole("button", { name: "Change password" }).click();
      await password.getByText("Password changed. Every other device is signed out.").waitFor();
      await held.release();
      await settle(page);
      assert.equal(await emailArea(page).getByText(/^Waiting for you to confirm/).count(), 0, "the change the password change voided waits for nothing");
      assert.equal(await emailArea(page).getByText(/^Check your email at/).count(), 0, "and its link is not to be looked for");
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("link", { name: "Your campaigns" }).click();
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("link", { name: "Account" }).click();
      await emailArea(page).getByText(account.email, { exact: true }).waitFor();
      assert.equal(await emailArea(page).getByText(/^Waiting for you to confirm/).count(), 0, "nor after a visit to another page");
    } finally {
      await context.close();
    }
  });

  test("Change email: the emailed link's Confirm moves the account, keeps the device that asked, signs the other out and tells the old address", async () => {
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("mover") });
    const elsewhere = await signInCookie(server, account);
    const to = newAddress("moved");
    const { context, page } = await open(PHONE, "/account", { account });
    const sent = devMails(MAIL_DIR).length;
    try {
      await askChange(page, to);
      await emailArea(page).getByText(`Check your email at ${to} to finish.`).waitFor();
      await emailArea(page).getByText(`Waiting for you to confirm ${to}`).waitFor();
      await emailArea(page).getByText(account.email, { exact: true }).waitFor();
      // Shut, its line says what waits in a row of its own, under the title and the address.
      await emailArea(page).getByRole("button", { name: /^Email/ }).click();
      const waits = (await emailArea(page).getByRole("button", { name: /^Email/ }).getByText(`Waiting for you to confirm ${to}`).boundingBox())!;
      const address = (await emailArea(page).getByText(account.email, { exact: true }).boundingBox())!;
      assert.ok(waits.y >= address.y + address.height, "what waits stands under the address");
      assert.ok(waits.width > PHONE.width / 2, "and has the whole line");
      assert.equal(await stillSignedIn(server, elsewhere), true, "nothing changes before Confirm");

      const link = await nextLink(to, "/confirm", sent, "change");
      await page.goto(server.origin + link);
      await page.getByRole("heading", { name: "Confirm email" }).waitFor();
      assert.equal(new URL((await firstRender(page)) ?? "").hash, "", "the token left the address bar before the first render");
      await page.getByText(to, { exact: true }).waitFor();
      await page.getByRole("button", { name: "Confirm" }).tap();
      await page.getByText("Your account now uses this address.").waitFor();
      assert.equal(await focusedText(page), "Your account now uses this address.");
      await page.getByRole("link", { name: "Back to Home" }).tap();
      await page.getByRole("button", { name: "Account: Bree" }).tap();
      await page.getByRole("link", { name: "Account" }).tap();
      await emailArea(page).getByText(to, { exact: true }).waitFor();
      assert.equal(await emailArea(page).getByText(/^Waiting for you to confirm/).count(), 0, "the wait is over");
      assert.equal(await stillSignedIn(server, account.cookie), true, "the device that asked keeps its session");
      assert.equal(await stillSignedIn(server, elsewhere), false, "every other device is signed out");
      const notice = devMails(MAIL_DIR)
        .slice(sent)
        .find((m) => m.to === account.email);
      assert.equal(notice?.subject, "Your Raccoon Hoard email was changed", "the old address hears of it");
    } finally {
      await context.close();
    }
  });

  test("Try again, a link refused at its step and signing out from a sign-up page each leave focus on what took the control's place", async () => {
    const size = WIDTHS[3]!;
    const account = await emailedAccount(server, MAIL_DIR, { email: newAddress("focus") });
    const sent = devMails(MAIL_DIR).length;
    await fetch(`${server.origin}/api/password/forgot`, { method: "POST", headers: { "content-type": "application/json", origin: server.origin, "cf-connecting-ip": visitorIp() }, body: JSON.stringify({ email: account.email }) });
    const link = await nextLink(account.email, "/reset", sent);

    // The first check fails, so Try again is pressed, and the form that
    // replaces it gets focus once its own check passes.
    let checks = 0;
    const failOnce = async (page: Page) => {
      await page.route("**/api/email-links/check", (route) => (checks++ === 0 ? route.fulfill({ status: 500, json: { error: "internal" } }) : route.continue()));
    };
    const retried = await open(size, link, { prepare: failOnce });
    try {
      await retried.page.getByRole("button", { name: "Try again" }).focus();
      await retried.page.keyboard.press("Enter");
      await retried.page.getByRole("button", { name: "Save password" }).waitFor();
      assert.equal(await focusedId(retried.page), "password");

      // Refused at Save password, the link's notice takes focus from the form.
      await retried.page.route("**/api/password/reset", (route) => route.fulfill({ status: 410, json: { error: "link_gone" } }));
      await retried.page.getByLabel("New password", { exact: true }).fill(NEW_PASSWORD);
      await retried.page.keyboard.press("Enter");
      await retried.page.getByText("This link no longer works. Each link works once, until it expires.").waitFor();
      assert.equal(await focusedText(retried.page), "This link no longer works. Each link works once, until it expires.");
    } finally {
      await retried.context.close();
    }

    // Sign out on Finish signing up shows the page itself, whose first field takes focus once the link is checked.
    await admin(server, ["signup-mode", "open"], { DEV_MAIL_DIR: MAIL_DIR });
    try {
      const email = newAddress("focus-new");
      const before = devMails(MAIL_DIR).length;
      await fetch(`${server.origin}/api/sign-up`, { method: "POST", headers: { "content-type": "application/json", origin: server.origin, "cf-connecting-ip": visitorIp() }, body: JSON.stringify({ email }) });
      const welcome = await nextLink(email, "/welcome", before);
      const { context, page } = await open(size, welcome, { account });
      try {
        await page.getByRole("button", { name: "Sign out" }).focus();
        await page.keyboard.press("Enter");
        await page.getByRole("button", { name: "Create account" }).waitFor();
        assert.equal(await focusedId(page), "displayName");
      } finally {
        await context.close();
      }
    } finally {
      await admin(server, ["signup-mode", "invite"]);
    }
  });
});

for (const size of WIDTHS) {
  describe(`the email screens at ${size.width} px`, () => {
    test("Sign up by email: the form, the address sent, a bad address and each limit", async () => {
      await admin(server, ["signup-mode", "open"], { DEV_MAIL_DIR: MAIL_DIR });
      const { context, page, ip } = await open(size, "/signup");
      try {
        await page.getByRole("button", { name: "Send sign-up link" }).waitFor();
        await layoutOk(page, size, "sign-up-email");
        await page.getByLabel("Email", { exact: true }).fill("not an address");
        await page.getByRole("button", { name: "Send sign-up link" }).click();
        await page.getByText("Enter an email address, such as bree@example.com.").first().waitFor();
        assert.equal(await focusedId(page), "email");
        await layoutOk(page, size, "sign-up-email-bad");

        for (const [key, rows, words, name] of [
          [`signup:ip:${ip}`, 5, "Too many sign-ups from your network today. Try again tomorrow.", "sign-up-email-slowed"],
          ["signup:site", 50, "This server has taken all the sign-ups it can today. Try again tomorrow.", "sign-up-email-full"],
          [`mail:ip:${ip}`, 20, "Too many emails from your network. Try again in an hour.", "sign-up-email-mail"],
        ] as const) {
          await db.query("insert into rate_events (key, at) select $1, now() from generate_series(1, $2::int)", [key, rows]);
          try {
            await page.getByLabel("Email", { exact: true }).fill(newAddress(LONG));
            await page.getByRole("button", { name: "Send sign-up link" }).click();
            await page.getByText(words).waitFor();
            await layoutOk(page, size, name);
          } finally {
            await db.query("delete from rate_events where key = $1", [key]);
          }
        }

        const email = newAddress(LONG);
        await page.getByLabel("Email", { exact: true }).fill(email);
        await page.getByRole("button", { name: "Send sign-up link" }).click();
        await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
        await layoutOk(page, size, "sign-up-email-sent");
      } finally {
        await context.close();
        await admin(server, ["signup-mode", "invite"]);
      }
    });

    test("Sign up by email from an invite, and the invite's link at Finish signing up", async () => {
      const invite = (await makeInvite(server)).slice(server.origin.length);
      const email = newAddress(LONG);
      const sent = devMails(MAIL_DIR).length;
      const sign = await open(size, invite);
      try {
        await sign.page.getByRole("button", { name: "Send sign-up link" }).waitFor();
        assert.equal(new URL((await firstRender(sign.page)) ?? "").hash, "");
        await sign.page.getByLabel("Email", { exact: true }).fill(email);
        await sign.page.getByRole("button", { name: "Send sign-up link" }).click();
        await sign.page.getByText(`Check your email at ${email} for the next step.`).waitFor();
      } finally {
        await sign.context.close();
      }
      const link = await nextLink(email, "/welcome", sent);

      // The invite's own mail budget, 3 a day for its 1 use, spent.
      const { rows } = await db.query<{ id: string }>("select id from signup_invites order by created_at desc limit 1");
      const key = `mail:invite:${rows[0]!.id}`;
      await db.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 3)", [key]);
      const spent = await open(size, invite);
      try {
        await spent.page.getByLabel("Email", { exact: true }).fill(newAddress(LONG));
        await spent.page.getByRole("button", { name: "Send sign-up link" }).click();
        await spent.page.getByText("This invite has sent all the sign-up links it can today. Try again tomorrow, or ask the person who sent it.").waitFor();
        await layoutOk(spent.page, size, "sign-up-email-invite-mail");
      } finally {
        await spent.context.close();
        await db.query("delete from rate_events where key = $1", [key]);
      }

      const { context, page } = await open(size, link);
      try {
        await page.getByRole("button", { name: "Create account" }).waitFor();
        await page.getByText(email, { exact: true }).waitFor();
        await layoutOk(page, size, "welcome");
        await page.getByLabel("Display name", { exact: true }).fill("Corin Ashgrove of the Long Name Guild");
        await page.getByLabel("Password", { exact: true }).fill("short");
        await page.getByRole("button", { name: "Create account" }).click();
        await page.getByText("Use at least 15 characters.").first().waitFor();
        assert.equal(await focusedId(page), "password");
        await layoutOk(page, size, "welcome-short");

        // Someone made an account at the address since the link went out.
        await db.query("insert into users (id, email, display_name, password_hash) values (gen_random_uuid(), $1, 'Someone', 'not-a-hash')", [email]);
        await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
        await page.getByRole("button", { name: "Create account" }).click();
        await page.getByText("That email already has an account.").first().waitFor();
        await page.getByRole("link", { name: "Sign in" }).waitFor();
        await layoutOk(page, size, "welcome-taken");
      } finally {
        await context.close();
      }
    });

    test("Finish signing up: a link that no longer works, and a device already signed in", async () => {
      const gone = await open(size, `/welcome#token=${"A".repeat(43)}`);
      try {
        await gone.page.getByText("This link no longer works. Each link works once, for 24 hours.").waitFor();
        assert.equal(new URL((await firstRender(gone.page)) ?? "").hash, "");
        await gone.page.getByRole("link", { name: "Start again" }).waitFor();
        await layoutOk(gone.page, size, "welcome-gone");
      } finally {
        await gone.context.close();
      }
      const account = await emailedAccount(server, MAIL_DIR, { email: newAddress(LONG), displayName: "Corin Ashgrove of the Long Name Guild" });
      const signedIn = await open(size, `/welcome#token=${"B".repeat(43)}`, { account });
      try {
        await signedIn.page.getByText(/^You're signed in as Corin Ashgrove of the Long Name Guild \(a{55}-/).waitFor();
        await layoutOk(signedIn.page, size, "welcome-signed-in");
      } finally {
        await signedIn.context.close();
      }
    });

    test("Forgot password: the form, sent and slowed", async () => {
      const { context, page, ip } = await open(size, "/forgot");
      try {
        await page.getByRole("button", { name: "Send reset link" }).waitFor();
        await layoutOk(page, size, "forgot");
        await db.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 20)", [`mail:ip:${ip}`]);
        try {
          await page.getByLabel("Email", { exact: true }).fill(newAddress(LONG));
          await page.getByRole("button", { name: "Send reset link" }).click();
          await page.getByText("Too many emails from your network. Try again in an hour.").waitFor();
          await layoutOk(page, size, "forgot-slowed");
        } finally {
          await db.query("delete from rate_events where key = $1", [`mail:ip:${ip}`]);
        }
        await page.getByRole("button", { name: "Send reset link" }).click();
        await page.getByText("If an account uses that address, we sent a link. It works for 30 minutes.").waitFor();
        await layoutOk(page, size, "forgot-sent");
      } finally {
        await context.close();
      }
    });

    test("Reset password: the form, a refused password and a link that no longer works", async () => {
      const account = await emailedAccount(server, MAIL_DIR, { email: newAddress(LONG) });
      const sent = devMails(MAIL_DIR).length;
      await fetch(`${server.origin}/api/password/forgot`, { method: "POST", headers: { "content-type": "application/json", origin: server.origin, "cf-connecting-ip": visitorIp() }, body: JSON.stringify({ email: account.email }) });
      const link = await nextLink(account.email, "/reset", sent);
      const { context, page } = await open(size, link);
      try {
        await page.getByRole("button", { name: "Save password" }).waitFor();
        await layoutOk(page, size, "reset");
        await page.getByLabel("New password", { exact: true }).fill(account.email);
        await page.getByRole("button", { name: "Save password" }).click();
        await page.getByText("Don't use your email address or your name in your password.").first().waitFor();
        assert.equal(await focusedId(page), "password");
        await layoutOk(page, size, "reset-personal");
      } finally {
        await context.close();
      }
      const gone = await open(size, `/reset#token=${"A".repeat(43)}`);
      try {
        await gone.page.getByText("This link no longer works. Each link works once, until it expires.").waitFor();
        await gone.page.getByRole("link", { name: "Send a new link" }).waitFor();
        await layoutOk(gone.page, size, "reset-gone");
      } finally {
        await gone.context.close();
      }
    });

    test("Confirm email and the banner: sent, slowed, the Confirm step, confirmed and a link that no longer works", async () => {
      const account = await emailedAccount(server, MAIL_DIR, { email: newAddress(LONG) });
      await db.query("update users set email_confirmed_at = null where email = $1", [account.email]);
      const home = await open(size, "/", { account });
      const sent = devMails(MAIL_DIR).length;
      try {
        await home.page.getByRole("button", { name: "Send link" }).waitFor();
        await layoutOk(home.page, size, "banner");
        await home.page.getByRole("button", { name: "Send link" }).click();
        await home.page.getByText("Check your email for the link.").waitFor();
        await layoutOk(home.page, size, "banner-sent");
        const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [account.email]);
        await db.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 5)", [`mail:account:${rows[0]!.id}`]);
        await home.page.getByRole("button", { name: "Send link" }).click();
        await home.page.getByText("You've asked for a lot of links. Try again in an hour.").waitFor();
        await layoutOk(home.page, size, "banner-slowed");
      } finally {
        await home.context.close();
      }
      const link = await nextLink(account.email, "/confirm", sent);
      const { context, page } = await open(size, link);
      try {
        await page.getByRole("button", { name: "Confirm" }).waitFor();
        await layoutOk(page, size, "confirm");
        await page.getByRole("button", { name: "Confirm" }).click();
        await page.getByText("Email confirmed.").waitFor();
        await layoutOk(page, size, "confirm-done");
      } finally {
        await context.close();
      }
      const gone = await open(size, link);
      try {
        await gone.page.getByText("This link no longer works. Each link works once, for 24 hours.").waitFor();
        await layoutOk(gone.page, size, "confirm-gone");
      } finally {
        await gone.context.close();
      }
    });
  });
}

for (const size of WIDTHS) {
  describe(`Change email with email at ${size.width} px`, () => {
    test("the Account page's refusals, sent and waiting, then Confirm email for a change link: its step, moved, taken and a link that no longer works", async () => {
      const account = await emailedAccount(server, MAIL_DIR, { email: newAddress(LONG), displayName: "Corin Ashgrove of the Long Name Guild" });
      const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [account.email]);
      const id = rows[0]!.id;
      const { context, page } = await open(size, "/account", { account });
      let link: string;
      let second: string;
      const taken = newAddress(LONG);
      try {
        await openLine(emailArea(page));
        await emailArea(page).getByRole("button", { name: "Change email" }).waitFor();
        await layoutOk(page, size, "account-email");

        await askChange(page, account.email.toUpperCase());
        await emailArea(page).getByText("That's already your email address.").first().waitFor();
        assert.equal(await focusedId(page), "newEmail");
        await layoutOk(page, size, "account-email-same");

        await askChange(page, newAddress(LONG), "not-the-password-at-all");
        await emailArea(page).getByText("That isn't your current password.").first().waitFor();
        assert.equal(await focusedId(page), "emailPassword");
        await layoutOk(page, size, "account-email-wrong-password");

        for (const [key, n, words, name] of [
          [`reauth:try:${id}`, 30, "Too many tries. If you don't recognize a device, sign it out from Signed-in devices, or use Forgot password.", "account-email-slowed"],
          [`mail:account:${id}`, 5, "You've asked for a lot of links. Try again in an hour.", "account-email-links-slowed"],
        ] as const) {
          await db.query("insert into rate_events (key, at) select $1, now() from generate_series(1, $2::int)", [key, n]);
          try {
            await askChange(page, newAddress(LONG));
            await emailArea(page).getByText(words).waitFor();
            await layoutOk(page, size, name);
          } finally {
            await db.query("delete from rate_events where key = $1", [key]);
          }
        }

        const to = newAddress(LONG);
        const sent = devMails(MAIL_DIR).length;
        await askChange(page, to);
        await emailArea(page).getByText(`Check your email at ${to} to finish.`).waitFor();
        await emailArea(page).getByText(`Waiting for you to confirm ${to}`).waitFor();
        await layoutOk(page, size, "account-email-sent");
        link = await nextLink(to, "/confirm", sent, "change");
        // A second link to an address someone else takes before its Confirm.
        const before = devMails(MAIL_DIR).length;
        await askChange(page, taken);
        await emailArea(page).getByText(`Check your email at ${taken} to finish.`).waitFor();
        second = await nextLink(taken, "/confirm", before, "change");
        assert.equal(await page.getByText(`Waiting for you to confirm ${taken}`).count(), 1, "only the newest change waits");
      } finally {
        await context.close();
      }

      // The newer request voided the first link.
      const gone = await open(size, link);
      try {
        await gone.page.getByText("This link no longer works. Each link works once, until it expires, and only while you stay signed in on the device that asked.").waitFor();
        await layoutOk(gone.page, size, "confirm-change-gone");
      } finally {
        await gone.context.close();
      }

      await db.query("insert into users (id, email, display_name, password_hash) values (gen_random_uuid(), $1, 'Someone', 'not-a-hash')", [taken]);
      const tap = await open(size, second);
      try {
        await tap.page.getByRole("button", { name: "Confirm" }).waitFor();
        await tap.page.getByText(taken, { exact: true }).waitFor();
        await layoutOk(tap.page, size, "confirm-change");
        await tap.page.getByRole("button", { name: "Confirm" }).click();
        await tap.page.getByText("This address already has an account, so it can't be added to yours.").waitFor();
        await layoutOk(tap.page, size, "confirm-taken");
      } finally {
        await tap.context.close();
      }
      await db.query("delete from users where email = $1", [taken]);

      // The same link, once the address is free again, moves the account from a device that is not signed in.
      const moved = await open(size, second);
      try {
        await moved.page.getByRole("button", { name: "Confirm" }).click();
        await moved.page.getByText("Your account now uses this address.").waitFor();
        await moved.page.getByRole("link", { name: "Sign in" }).waitFor();
        await layoutOk(moved.page, size, "confirm-moved");
      } finally {
        await moved.context.close();
      }
    });
  });
}

describe("the server's log", () => {
  test("its boot line names the stored and the effective sign-up mode", () => {
    const line = server
      .output()
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l.msg === "sign-up mode");
    assert.ok(line, "a sign-up mode line at boot");
    assert.ok(typeof line.stored === "string" && line.effective === line.stored, "a server with email takes the stored mode as it is");
  });
});

describe("the pages' console", () => {
  test("no page logged an error or a warning, a Trusted Types or CSP refusal included", () => {
    // Chrome logs every answer of 400 or more as a failed resource, such as the 410 of a link that no longer works.
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
