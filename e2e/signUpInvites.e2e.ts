import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page, Route } from "playwright-core";
import { admin, clearLoopbackLimits, devMails, emailedAccount, linkInMail, makeInvite, newAddress, PASSWORD, signedUpAccount, visitorIp, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign, newInvite } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, ROOT, SHOT_DIR, Shots, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";
import { startServices, type Services } from "./services.ts";

/**
 * Sign-up from a campaign invite in the browser
 * (docs/design/m2-campaigns.md, sections 5.3 and 8, Appendix F, and
 * section 12's Flows end to end and Narrow screens, as far as sign-up
 * reaches): on a server with email, a signed-out visitor opens the DM's
 * link, signs up to join, and finishes from the emailed link on another
 * device, landing in the campaign, and another does the same from the
 * code in one tab, with DEV_MAIL_DIR standing in for the relay. On a
 * server without email, one form makes the account and joins. Each link's
 * fragment is gone before the first render. Every state of Sign up to
 * join and Finish signing up at 320, 360, 390 and 768 px with an
 * 80-character campaign name, nothing overflowing sideways and 44 px
 * targets on phones.
 *
 * Sign up to join also meets an invite that stops working, which it then
 * drops, a server that closes under it, a code sent while the tab holds an
 * older link of another kind, and a campaign invite link the tab takes in
 * without a preview, which goes back to Join. On a server with Turnstile,
 * the first time the server asks for the check for a code, focus moves to
 * its words.
 *
 * Every server trusts CF-Connecting-IP, and each page sends an address of
 * its own in it, so each counts as its own visitor under the slow limits.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = (typeof WIDTHS)[number];
const PHONE = WIDTHS[2];
/** A campaign holds 3 members here, so a test can fill one. */
const CAP = 3;

const MAIL_DIR = path.join(ROOT, "test-results", "e2e-mail", randomUUID());
const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];

before(async () => {
  db = new pg.Pool({ connectionString: DATABASE_URL });
  await clearLoopbackLimits();
  // Each run mails dozens of sign-up links from invites, and each server-wide hour holds 100, so runs close together would meet it.
  // The visitors' addresses come round again in each run, so their hours start empty too.
  await db.query("delete from rate_events where key in ('mail:campaign-invited', 'mail:invited') or key like '%:198.19.%'");
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await db?.end();
  rmSync(MAIL_DIR, { recursive: true, force: true });
});

function startWith(env: Record<string, string>): Promise<Server> {
  return startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { TRUST_CF_CONNECTING_IP: "1", NEW_CAMPAIGNS_PER_DAY: "50", MEMBERS_PER_CAMPAIGN: String(CAP), ...env } });
}

/** A page in a fresh context, as a visitor at a client address of its own, recording the address bar at each of the app's renders. */
async function open(size: Size, at: string, prepare?: (context: BrowserContext) => Promise<void>): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone, extraHTTPHeaders: { "cf-connecting-ip": visitorIp() } });
  await prepare?.(context);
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
  await page.goto(server.origin + at);
  await page.locator("section, header").first().waitFor();
  return { context, page };
}

/** The address bar at the app's first render. */
function firstRender(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { __renders: string[] }).__renders[0]);
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/** Taps on a phone and clicks elsewhere, as a person would. */
async function press(size: Size, target: ReturnType<Page["getByRole"]>): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

/** A link's path and fragment, as a page opens it. */
function pathOf(link: string): string {
  const url = new URL(link);
  return url.pathname + url.hash;
}

async function roleOf(campaignId: string, email: string): Promise<string | undefined> {
  const { rows } = await db.query<{ role: string }>("select m.role from campaign_members m join users u on u.id = m.account_id where m.campaign_id = $1 and u.email = $2", [campaignId, email]);
  return rows[0]?.role;
}

async function accountsAt(email: string): Promise<number> {
  return (await db.query("select 1 from users where email = $1", [email])).rowCount ?? 0;
}

/**
 * Moves the app to `at` without a reload, as a link inside the app would,
 * so the tab keeps the secrets it holds. Signed out, no link inside the
 * app leads to Join, so the test moves it as the app's own navigation does.
 */
async function goInApp(page: Page, at: string): Promise<void> {
  await page.evaluate((to) => {
    const g = globalThis as unknown as { history: { pushState(state: null, unused: string, url: string): void }; dispatchEvent(e: unknown): void; PopStateEvent: new (type: string) => unknown };
    g.history.pushState(null, "", to);
    g.dispatchEvent(new g.PopStateEvent("popstate"));
  }, at);
}

/**
 * The tab takes in the campaign invite `link` without a reload, while the
 * page shows, as a hash change at `/join` would. Only a test can arrange
 * it on another page: the address becomes the link's, the hash change
 * hands its fragment to main.tsx, and the page on show stays.
 */
async function takeInLink(page: Page, link: string): Promise<void> {
  await page.evaluate((to) => {
    const g = globalThis as unknown as { history: { state: unknown; replaceState(state: unknown, unused: string, url: string): void }; dispatchEvent(e: unknown): void; HashChangeEvent: new (type: string) => unknown };
    g.history.replaceState(g.history.state, "", to);
    g.dispatchEvent(new g.HashChangeEvent("hashchange"));
  }, pathOf(link));
}

/** Opens the preview of `link` and goes on to Sign up to join, which names the campaign. */
async function signUpToJoin(size: Size, link: string, name: string): Promise<{ context: BrowserContext; page: Page }> {
  const opened = await open(size, pathOf(link));
  assert.equal(new URL((await firstRender(opened.page)) ?? "").hash, "", "the invite left the address bar before the first render");
  await opened.page.getByRole("heading", { level: 1, name }).waitFor();
  await press(size, opened.page.getByRole("link", { name: "Sign up to join" }));
  await opened.page.waitForURL(`${server.origin}/signup`);
  await opened.page.getByText(`Sign up to join ${name}.`).waitFor();
  return opened;
}

describe("on a server with email", () => {
  let dm: TestAccount;

  before(async () => {
    server = await startWith({ DEV_MAIL_DIR: MAIL_DIR });
    dm = await emailedAccount(server, MAIL_DIR, { displayName: "Bree" });
  });

  after(async () => {
    await admin(server, ["signup-mode", "invite"], { DEV_MAIL_DIR: MAIL_DIR }).catch(() => undefined);
    await server?.stop();
  });

  test("a visitor opens the DM's link, signs up to join, finishes from the emailed link on another device and lands in the campaign as a Viewer", async () => {
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newInvite(server, dm, campaign.id, { role: "viewer", uses: 2, days: 7 });
    const email = newAddress("corin");
    const contexts: BrowserContext[] = [];
    try {
      const { context, page } = await signUpToJoin(PHONE, made.link, "Lanterns of Vel");
      contexts.push(context);
      const sent = devMails(MAIL_DIR).length;
      await page.getByLabel("Email").fill(email);
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
      assert.equal(await accountsAt(email), 0);

      // The link finishes on any device: this one has never seen the invite.
      const link = await linkInMail(MAIL_DIR, email, "/welcome", sent);
      const other = await open(PHONE, link);
      contexts.push(other.context);
      const o = other.page;
      assert.equal(new URL((await firstRender(o)) ?? "").hash, "", "the sign-up link left the address bar before the first render");
      await o.getByText("Sign up to join Lanterns of Vel.").waitFor();
      await o.getByLabel("Display name").fill("Corin");
      await o.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await o.getByRole("button", { name: "Create account" }).tap();
      await o.waitForURL(`${server.origin}/c/${campaign.id}`);
      await o.getByText(/^You're a Viewer, so you read what the party reads\. It's in the sections /).waitFor();
      assert.equal(await roleOf(campaign.id, email), "viewer");
    } finally {
      for (const ctx of contexts) await ctx.close();
    }
  });

  test("a visitor types the code, signs up to join and finishes in the same tab, landing in the campaign", async () => {
    const campaign = await newCampaign(server, dm, "The Long Road");
    const made = await newInvite(server, dm, campaign.id);
    assert.ok(made.code);
    const email = newAddress("dana");
    const { context, page } = await open(PHONE, "/join");
    try {
      await page.getByLabel("Invite code").fill(made.code.toLowerCase());
      await page.getByRole("button", { name: "Continue" }).tap();
      await page.getByText("Bree invited you to join as a Player.").waitFor();
      await page.getByRole("link", { name: "Sign up to join" }).tap();
      await page.getByText("Sign up to join The Long Road.").waitFor();
      const sent = devMails(MAIL_DIR).length;
      await page.getByLabel("Email").fill(email);
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
      await page.goto(server.origin + (await linkInMail(MAIL_DIR, email, "/welcome", sent)));
      await page.getByText("Sign up to join The Long Road.").waitFor();
      await page.getByLabel("Display name").fill("Dana");
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.getByRole("button", { name: "Create account" }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}`);
      await page.getByText(/^You're a Player\. What your DM shares with you is in the sections /).waitFor();
      assert.equal(await roleOf(campaign.id, email), "player");
    } finally {
      await context.close();
    }
  });

  /** A sign-up link mailed for a campaign invite, asked for through the route as Sign up asks for one, and its address. */
  async function mailedLink(link: string): Promise<{ email: string; welcome: string }> {
    const email = newAddress("e".repeat(40));
    const sent = devMails(MAIL_DIR).length;
    const res = await fetch(`${server.origin}/api/sign-up`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.origin, "cf-connecting-ip": visitorIp() },
      body: JSON.stringify({ email, campaignInvite: new URL(link).hash.replace("#invite=", "") }),
    });
    assert.equal(res.status, 202);
    return { email, welcome: await linkInMail(MAIL_DIR, email, "/welcome", sent) };
  }

  for (const size of WIDTHS) {
    test(`Sign up to join at ${size.width} px: the form and the link sent`, async () => {
      const name = longCampaignName("Sign up");
      const campaign = await newCampaign(server, dm, name);
      const made = await newInvite(server, dm, campaign.id);
      const { context, page } = await signUpToJoin(size, made.link, name);
      try {
        await layoutOk(page, size, "c6-signup-to-join");
        const email = newAddress("e".repeat(40));
        await page.getByLabel("Email").fill(email);
        await press(size, page.getByRole("button", { name: "Send sign-up link" }));
        await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
        await layoutOk(page, size, "c6-signup-to-join-sent");
      } finally {
        await context.close();
      }
    });

    test(`Finish signing up from a campaign invite at ${size.width} px: the form, a full campaign and an invite that ended`, async () => {
      const name = longCampaignName("Finish");
      const campaign = await newCampaign(server, dm, name);
      const made = await newInvite(server, dm, campaign.id);
      const { email, welcome } = await mailedLink(made.link);
      const contexts: BrowserContext[] = [];
      try {
        const finishing = await open(size, welcome);
        contexts.push(finishing.context);
        const f = finishing.page;
        assert.equal(new URL((await firstRender(f)) ?? "").hash, "", "the sign-up link left the address bar before the first render");
        await f.getByText(`Sign up to join ${name}.`).waitFor();
        await layoutOk(f, size, "c6-finish-to-join");

        // Full: the campaign reached its cap while the link waited, so no account is made.
        await addMember(campaign.id, (await emailedAccount(server, MAIL_DIR)).email, "player");
        await addMember(campaign.id, (await emailedAccount(server, MAIL_DIR)).email, "player");
        await f.getByLabel("Display name").fill("Corin Ashgrove of the Long Name Guild Xy");
        await f.getByLabel("Password", { exact: true }).fill(PASSWORD);
        await press(size, f.getByRole("button", { name: "Create account" }));
        await f.getByText(`${name} has ${CAP} members, the most this server allows, so no account was made. Ask your DM.`).waitFor();
        await layoutOk(f, size, "c6-finish-to-join-full");
        assert.equal(await accountsAt(email), 0);

        // Ended: the link's invite was revoked, so its check says so in the campaign's words.
        await db.query("update campaign_invites set revoked_at = now() where campaign_id = $1", [campaign.id]);
        const ended = await open(size, welcome);
        contexts.push(ended.context);
        await ended.page.getByText("This invite no longer works. Ask your DM for a new one.").waitFor();
        await layoutOk(ended.page, size, "c6-finish-to-join-gone");
      } finally {
        for (const ctx of contexts) await ctx.close();
      }
    });
  }

  test("with sign-up closed, the preview offers only Sign in to join, and a sign-up from the invite makes nothing", async () => {
    const campaign = await newCampaign(server, dm, "Closed Doors");
    const made = await newInvite(server, dm, campaign.id);
    const contexts: BrowserContext[] = [];
    try {
      // Closed when the tab loads: Join offers Sign in alone.
      await admin(server, ["signup-mode", "closed"], { DEV_MAIL_DIR: MAIL_DIR });
      const closed = await open(PHONE, pathOf(made.link));
      contexts.push(closed.context);
      await closed.page.getByText("This server isn't taking new accounts, so sign in with the account you have.").waitFor();
      await closed.page.getByRole("link", { name: "Sign in to join" }).waitFor();
      assert.equal(await closed.page.getByRole("link", { name: "Sign up to join" }).count(), 0);

      // Closed once Sign up to join shows, which the tab's settings cannot know: the answer says so.
      await admin(server, ["signup-mode", "invite"], { DEV_MAIL_DIR: MAIL_DIR });
      const { context, page } = await signUpToJoin(PHONE, made.link, "Closed Doors");
      contexts.push(context);
      await admin(server, ["signup-mode", "closed"], { DEV_MAIL_DIR: MAIL_DIR });
      const email = newAddress("closed");
      await page.getByLabel("Email").fill(email);
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      await page.getByText("This server isn't taking new accounts, so sign in with the account you have.").waitFor();
      assert.equal(await page.getByRole("link", { name: "Sign in to join" }).getAttribute("href"), "/signin?next=%2Fjoin");
      assert.equal(await page.getByLabel("Email").count(), 0, "the form gives way to the notice");
      // Refused before anything is queued, so no email can follow.
      assert.equal(devMails(MAIL_DIR).filter((m) => m.to === email).length, 0);
      assert.equal(await accountsAt(email), 0);
    } finally {
      for (const ctx of contexts) await ctx.close();
      await admin(server, ["signup-mode", "invite"], { DEV_MAIL_DIR: MAIL_DIR });
    }
  });

  for (const size of WIDTHS) {
    test(`Sign up to join at ${size.width} px: an invite that stops working, which Join then does not check again, and a server that closes`, async () => {
      const name = longCampaignName("Ended");
      const campaign = await newCampaign(server, dm, name);
      const contexts: BrowserContext[] = [];
      try {
        // Revoked once the form shows: the page says so and drops the invite.
        const made = await newInvite(server, dm, campaign.id);
        const ended = await signUpToJoin(size, made.link, name);
        contexts.push(ended.context);
        await db.query("update campaign_invites set revoked_at = now() where id = $1", [made.invite.id]);
        await ended.page.getByLabel("Email").fill(newAddress("ended"));
        await press(size, ended.page.getByRole("button", { name: "Send sign-up link" }));
        await ended.page.getByText("This invite no longer works. Ask your DM for a new one.").waitFor();
        await layoutOk(ended.page, size, "c6-signup-to-join-gone");
        await ended.page.goBack();
        await ended.page.waitForURL(`${server.origin}/join`);
        await ended.page.getByText("Open the invite link again, or enter the code.").waitFor();

        // Closed once the form shows: the notice offers Sign in to join, which comes back to Join with the invite.
        const live = await newInvite(server, dm, campaign.id);
        const closing = await signUpToJoin(size, live.link, name);
        contexts.push(closing.context);
        await admin(server, ["signup-mode", "closed"], { DEV_MAIL_DIR: MAIL_DIR });
        await closing.page.getByLabel("Email").fill(newAddress("closing"));
        await press(size, closing.page.getByRole("button", { name: "Send sign-up link" }));
        await closing.page.getByRole("link", { name: "Sign in to join" }).waitFor();
        await layoutOk(closing.page, size, "c6-signup-to-join-closed");
      } finally {
        for (const ctx of contexts) await ctx.close();
        await admin(server, ["signup-mode", "invite"], { DEV_MAIL_DIR: MAIL_DIR });
      }
    });
  }

  test("a code's sign-up while the tab still holds an older link of another kind says what came of it: an invite that ended, then the link sent", async () => {
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const ended = await newInvite(server, dm, campaign.id);
    const made = await newInvite(server, dm, campaign.id);
    assert.ok(ended.code && made.code);
    // An invite from the person who runs the server, opened first in the same tab.
    const { context, page } = await open(PHONE, pathOf(await makeInvite(server)));
    /** Join, without a reload, then Sign up to join from `code`. */
    const signUpWith = async (code: string) => {
      await goInApp(page, "/join");
      await page.getByLabel("Invite code").fill(code);
      await page.getByRole("button", { name: "Continue" }).tap();
      await page.getByText("Bree invited you to join as a Player.").waitFor();
      await page.getByRole("link", { name: "Sign up to join" }).tap();
      await page.getByText("Sign up to join Lanterns of Vel.").waitFor();
    };
    try {
      await page.getByRole("button", { name: "Send sign-up link" }).waitFor();
      await signUpWith(ended.code);
      await db.query("update campaign_invites set revoked_at = now() where id = $1", [ended.invite.id]);
      await page.getByLabel("Email").fill(newAddress("ended"));
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      await page.getByText("This invite no longer works. Ask your DM for a new one.").waitFor();

      await signUpWith(made.code);
      const email = newAddress("held");
      await page.getByLabel("Email").fill(email);
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
    } finally {
      await context.close();
    }
  });

  test("a campaign invite link that reaches Sign up with no preview goes back to Join, which checks it", async () => {
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newInvite(server, dm, campaign.id);
    const { context, page } = await signUpToJoin(PHONE, made.link, "Lanterns of Vel");
    try {
      // The same link again is a new opening, whose preview Join has not shown. Taking it in moves the address to /join at once, so the heading, not the address, shows Join checked it.
      assert.equal(new URL(page.url()).pathname, "/signup");
      await takeInLink(page, made.link);
      await page.getByRole("heading", { level: 1, name: "Lanterns of Vel" }).waitFor();
      await page.getByRole("link", { name: "Sign up to join" }).waitFor();
    } finally {
      await context.close();
    }
  });
});

describe("on a server without email", () => {
  let dm: TestAccount;

  before(async () => {
    server = await startWith({});
    dm = await signedUpAccount(server, { displayName: "Bree" });
  });

  after(async () => {
    await server?.stop();
  });

  test("a visitor opens the DM's link and signs up to join from one form, which signs in and opens the campaign", async () => {
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newInvite(server, dm, campaign.id);
    const email = newAddress("corin");
    const { context, page } = await signUpToJoin(PHONE, made.link, "Lanterns of Vel");
    try {
      await page.getByLabel("Email").fill(email);
      await page.getByLabel("Display name").fill("Corin");
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.getByRole("button", { name: "Create account" }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}`);
      await page.getByText(/^You're a Player\. What your DM shares with you is in the sections /).waitFor();
      assert.equal(await roleOf(campaign.id, email), "player");
      // The link was used, so the tab no longer holds it: Join, back in history, has nothing to check.
      await page.goBack();
      await page.waitForURL(`${server.origin}/join`);
      await page.getByText("Open the invite link again, or enter the code.").waitFor();
    } finally {
      await context.close();
    }
  });

  for (const size of WIDTHS) {
    test(`Sign up to join without email at ${size.width} px: the form, an address with an account and a full campaign`, async () => {
      const name = longCampaignName("Join");
      const campaign = await newCampaign(server, dm, name);
      const made = await newInvite(server, dm, campaign.id);
      const { context, page } = await signUpToJoin(size, made.link, name);
      try {
        await layoutOk(page, size, "c6-signup-to-join-now");
        // An address with an account: Sign in, which comes back to Join with the invite.
        await page.getByLabel("Email").fill(dm.email);
        await page.getByLabel("Display name").fill("Corin Ashgrove of the Long Name Guild Xy");
        await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
        await press(size, page.getByRole("button", { name: "Create account" }));
        // Under the field, and again in the hidden status line a screen reader hears.
        await page.locator("#email-error").getByText("That email already has an account.").waitFor();
        assert.equal(await page.getByRole("link", { name: "Sign in", exact: true }).getAttribute("href"), "/signin?next=%2Fjoin");
        await layoutOk(page, size, "c6-signup-to-join-taken");
        // Full, so no account is made.
        await addMember(campaign.id, (await signedUpAccount(server)).email, "player");
        await addMember(campaign.id, (await signedUpAccount(server)).email, "player");
        const email = newAddress("f".repeat(40));
        await page.getByLabel("Email").fill(email);
        await press(size, page.getByRole("button", { name: "Create account" }));
        await page.getByText(`${name} has ${CAP} members, the most this server allows, so no account was made. Ask your DM.`).waitFor();
        await layoutOk(page, size, "c6-signup-to-join-full");
        assert.equal(await accountsAt(email), 0);
      } finally {
        await context.close();
      }
    });
  }
});

/**
 * Cloudflare's script, as a stub that keeps to Trusted Types, draws a box
 * of the compact widget's size, and gives a token that the siteverify stub
 * passes only once the test calls `__stubSolve()`.
 */
const STUB_SCRIPT = `(() => {
  const boxes = new Map();
  let n = 0;
  window.turnstile = {
    render(container, options) {
      const id = "stub-" + ++n;
      const box = document.createElement("div");
      box.setAttribute("data-stub-turnstile", id);
      Object.assign(box.style, { width: "150px", height: "140px", border: "1px solid #5a5a66", borderRadius: "4px" });
      container.appendChild(box);
      boxes.set(id, box);
      window.__stubSolve = () => options.callback("solved-" + id + "-" + Math.random().toString(36).slice(2));
      return id;
    },
    remove(id) {
      boxes.get(id)?.remove();
      boxes.delete(id);
    },
  };
})();`;

async function routeTurnstile(context: BrowserContext): Promise<void> {
  await context.route("https://challenges.cloudflare.com/**", (route: Route) =>
    route.request().url().startsWith("https://challenges.cloudflare.com/turnstile/v0/api.js") ? route.fulfill({ status: 200, contentType: "text/javascript", body: STUB_SCRIPT }) : route.abort(),
  );
}

/** Solves the check on show, once its widget has drawn: the newest widget's token is the one `__stubSolve()` gives. */
async function solve(page: Page): Promise<void> {
  await page.locator("[data-stub-turnstile]").last().waitFor();
  await page.evaluate(() => (globalThis as unknown as { __stubSolve(): void }).__stubSolve());
}

describe("on a server with Turnstile", () => {
  const work = path.join(ROOT, "test-results", "e2e-signup-turnstile", randomUUID());
  let services: Services;
  let dm: TestAccount;

  before(async () => {
    services = await startServices(work);
    // Cloudflare's published test site key, which holds nothing secret.
    server = await startWith({ DEV_MAIL_DIR: MAIL_DIR, TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET: "test-secret", ...services.serverEnv });
    dm = await emailedAccount(server, MAIL_DIR, { displayName: "Bree" });
  });

  after(async () => {
    // The server-wide count would ask every later code in this database for the check.
    await db.query("delete from rate_events where key = 'invite:site'");
    await server?.stop();
    await services?.close();
    rmSync(work, { recursive: true, force: true });
  });

  test("the first time the server asks a code's sign-up for the check, focus moves to its words, and the link goes once it is solved", async () => {
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const made = await newInvite(server, dm, campaign.id);
    assert.ok(made.code);
    // Past invite:site's 1,000 refused codes an hour, every request with a code needs the check.
    await db.query("insert into rate_events (key, at) select 'invite:site', now() from generate_series(1, 1000)");
    const { context, page } = await open(PHONE, "/join", routeTurnstile);
    try {
      await page.getByLabel("Invite code").fill(made.code);
      await page.getByRole("button", { name: "Continue" }).tap();
      await page.getByText("Confirm you're a person to use a code.").waitFor();
      await solve(page);
      await page.getByText("Bree invited you to join as a Player.").waitFor();
      await page.getByRole("link", { name: "Sign up to join" }).tap();
      await page.getByText("Sign up to join Lanterns of Vel.").waitFor();
      const email = newAddress("checked");
      await page.getByLabel("Email").fill(email);
      await page.getByRole("button", { name: "Send sign-up link" }).tap();
      await waitFor(
        "focus on the check's words, in a status a screen reader reads",
        () =>
          page.evaluate(() => {
            const at = (globalThis as unknown as { document: { activeElement: { getAttribute(name: string): string | null; textContent: string | null } | null } }).document.activeElement;
            return at?.getAttribute("role") === "status" && at.textContent === "Confirm you're a person to use a code.";
          }),
        5_000,
      );
      await solve(page);
      await page.getByText(`Check your email at ${email} for the next step.`).waitFor();
    } finally {
      await context.close();
    }
  });
});

describe("the pages' console", () => {
  test("no page logged an error or a warning, but for the browser's own line for a refused request", () => {
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
