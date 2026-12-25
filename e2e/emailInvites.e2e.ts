import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { clearLoopbackLimits, devMails, emailedAccount, linkInMail, newAddress, pageHeaders, PASSWORD, signedUpAccount, useSession, visitorIp, type TestAccount } from "./accounts.ts";
import { invitePanel, longCampaignName, newCampaign, newInvite, REVOKE } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, holdClock, launchChrome, pastDoubleTap, ROOT, SHOT_DIR, Shots, sleep, startServer, waitFor, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * Sending a campaign invite by email in the browser
 * (docs/design/m2-campaigns.md, sections 5.4 and 8, Appendix F, and
 * section 12's Flows end to end and Narrow screens, as far as the email
 * invite reaches): on a server with email, a DM sends an invite from
 * Members, the invite list says "Sent by email" with no address, and the
 * invitee opens the link from the captured email, with DEV_MAIL_DIR
 * standing in for the relay, and joins, signed in with the account the
 * address has, or through sign-up for an address with none. Send by email
 * in every state at 320, 360, 390 and 768 px with an 80-character campaign
 * name and a 40-character display name, nothing overflowing sideways and
 * 44 px targets on phones. A server without email shows no Send by email.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = (typeof WIDTHS)[number];
const PHONE = WIDTHS[2];
const LONG_NAME = "Corin Ashgrove of the Long Name Guild Xy";
/** How often Members asks for its list in the first 30 seconds after a send, `SENT_POLL_MS` in client/lib/inviteRefresh.ts. */
const POLL_MS = 3_000;

const MAIL_DIR = path.join(ROOT, "test-results", "e2e-mail", randomUUID());
const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];

before(async () => {
  db = new pg.Pool({ connectionString: DATABASE_URL });
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await db?.end();
  rmSync(MAIL_DIR, { recursive: true, force: true });
});

/** A page in a fresh context, as a visitor at a client address of its own, signed in as `account` when given, recording the address bar at each of the app's renders. */
async function open(size: Size, at: string, opts: { account?: TestAccount } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone, extraHTTPHeaders: { "cf-connecting-ip": visitorIp() } });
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

/** The words of the element that has focus. */
async function focusedText(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent?.trim());
}

async function roleOf(campaignId: string, email: string): Promise<string | undefined> {
  const { rows } = await db.query<{ role: string }>("select m.role from campaign_members m join users u on u.id = m.account_id where m.campaign_id = $1 and u.email = $2", [campaignId, email]);
  return rows[0]?.role;
}

async function idOf(email: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>("select id from users where email = $1", [email]);
  assert.ok(rows[0], email);
  return rows[0].id;
}

/** Sends an invite by email through the route, as the DM's own page would, for a test that needs one sent before the page it looks at. */
async function sendByRoute(dm: TestAccount, campaignId: string, email: string): Promise<void> {
  const res = await fetch(`${server.origin}/api/campaigns/${campaignId}/invites/email`, {
    method: "POST",
    headers: { ...(await pageHeaders(server, dm)), "cf-connecting-ip": visitorIp() },
    body: JSON.stringify({ email, role: "player" }),
  });
  assert.equal(res.status, 202, await res.text());
}

/** The words in Send by email's status line, which a screen reader announces, whether drawn or not. */
function emailStatus(page: Page): Promise<string | null> {
  return page.getByRole("form", { name: "Send by email" }).getByRole("status").textContent();
}

/** How many times the page asks for a campaign's invite list in the next `ms`. */
async function listRequests(page: Page, ms: number): Promise<number> {
  let n = 0;
  const count = (r: { method(): string; url(): string }) => {
    if (r.method() === "GET" && /\/api\/campaigns\/[^/]+\/invites$/.test(r.url())) n++;
  };
  page.on("request", count);
  await sleep(ms);
  page.off("request", count);
  return n;
}

/** Holds a campaign's lock as the owner, as a slow transaction would, until `release()`. */
async function holdCampaign(campaignId: string): Promise<{ release: () => Promise<void> }> {
  const client = await db.connect();
  await client.query("begin");
  await client.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [campaignId]);
  let open = true;
  return {
    release: async () => {
      if (!open) return;
      open = false;
      try {
        await client.query("commit");
      } finally {
        client.release();
      }
    },
  };
}

/** Waits until some session of the database waits on an advisory lock, as a job behind a held campaign lock does. */
async function someoneWaitsOnAdvisory(): Promise<void> {
  await waitFor("a job waiting on the campaign's lock", async () => {
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())");
    return (rows[0]?.n ?? 0) >= 1 || null;
  });
}

/** Sends from Members' Send by email with the role picked in the invite panel, and waits for the page's words. */
async function sendFromMembers(page: Page, size: Size, email: string, role: "Player" | "Viewer" | "DM" = "Player"): Promise<void> {
  const panel = await invitePanel(page, (button) => press(size, button));
  await press(size, panel.getByRole("radio", { name: role, exact: true }));
  await panel.getByText(`Sends an invite for one person, as ${role === "DM" ? "a DM" : `a ${role}`}, good for 7 days.`).waitFor();
  await panel.getByLabel("Email", { exact: true }).fill(email);
  await press(size, panel.getByRole("button", { name: "Send invite" }));
  await panel.getByText(`Invite sent to ${email}.`).waitFor();
}

describe("on a server with email", () => {
  let dm: TestAccount;

  before(async () => {
    server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { DEV_MAIL_DIR: MAIL_DIR, TRUST_CF_CONNECTING_IP: "1", NEW_CAMPAIGNS_PER_DAY: "50" } });
    // Once the server has run the schema: the counts this file spends, which earlier runs on the database may have spent too, the visitors' own among them.
    await clearLoopbackLimits();
    await db.query("delete from rate_events where key in ('mail:campaign-invites', 'mail:invited', 'mail:campaign-invited') or key like '%:198.19.%'");
    dm = await emailedAccount(server, MAIL_DIR, { displayName: "Bree" });
  });

  after(async () => {
    await server?.stop();
  });

  test("a DM sends a Viewer invite by email from Members, the list says Sent by email, and the address's account opens the emailed link and joins signed in", async () => {
    const corin = await emailedAccount(server, MAIL_DIR, { email: newAddress("corin"), displayName: "Corin" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const contexts: BrowserContext[] = [];
    try {
      const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
      contexts.push(context);
      const mailed = devMails(MAIL_DIR).length;
      await sendFromMembers(page, PHONE, corin.email, "Viewer");
      await waitFor("focus on the sent words", async () => (await focusedText(page)) === `Invite sent to ${corin.email}.` || null);
      assert.equal(await page.getByRole("region", { name: "Invite people" }).getByLabel("Email", { exact: true }).inputValue(), "", "the field empties for the next address");
      const live = page.getByRole("region", { name: "Invites that still work" });
      await live.getByText("Sent by email").waitFor();
      await live.getByText("Viewer · 0 of 1 joined").waitFor();
      assert.ok(!(await live.textContent())?.includes(corin.email), "the list holds no address");

      const link = await linkInMail(MAIL_DIR, corin.email, "/join", mailed, "invite");
      const mail = devMails(MAIL_DIR)
        .slice(mailed)
        .find((m) => m.to === corin.email);
      assert.equal(mail?.subject, "You're invited to a campaign on Raccoon Hoard");
      assert.ok(mail?.text.startsWith("Bree invited you to join Lanterns of Vel as a viewer on Raccoon Hoard at "), mail?.text);

      const invitee = await open(PHONE, link, { account: corin });
      contexts.push(invitee.context);
      const p = invitee.page;
      assert.equal(new URL((await firstRender(p)) ?? "").hash, "", "the invite left the address bar before the first render");
      await p.getByText("Bree invited you to join as a Viewer.").waitFor();
      await p.getByText(`You're signed in as Corin (${corin.email}).`).waitFor();
      await p.getByRole("button", { name: "Join campaign" }).tap();
      await p.waitForURL(`${server.origin}/c/${campaign.id}`);
      await p.getByText(/^You're a Viewer, so you read what the party reads\. It's in the sections /).waitFor();
      assert.equal(await roleOf(campaign.id, corin.email), "viewer");

      // Used once, the invite leaves the DM's list.
      await page.reload();
      await page.getByRole("region", { name: "Invites that still work" }).getByText("No invites are waiting.").waitFor();
    } finally {
      for (const ctx of contexts) await ctx.close();
    }
  });

  test("an address with no account opens the emailed link, signs up to join, and finishes from the sign-up email in the campaign as a Player", async () => {
    const campaign = await newCampaign(server, dm, "The Long Road");
    const email = newAddress("dana");
    const contexts: BrowserContext[] = [];
    try {
      const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
      contexts.push(context);
      let mailed = devMails(MAIL_DIR).length;
      await sendFromMembers(page, PHONE, email);
      const link = await linkInMail(MAIL_DIR, email, "/join", mailed, "invite");
      assert.ok(devMails(MAIL_DIR).slice(mailed).find((m) => m.to === email)?.text.startsWith("Bree invited you to join The Long Road as a player on Raccoon Hoard at "));

      const visitor = await open(PHONE, link);
      contexts.push(visitor.context);
      const v = visitor.page;
      assert.equal(new URL((await firstRender(v)) ?? "").hash, "", "the invite left the address bar before the first render");
      await v.getByText("Bree invited you to join as a Player.").waitFor();
      await v.getByRole("link", { name: "Sign up to join" }).tap();
      await v.getByText("Sign up to join The Long Road.").waitFor();
      mailed = devMails(MAIL_DIR).length;
      await v.getByLabel("Email").fill(email);
      await v.getByRole("button", { name: "Send sign-up link" }).tap();
      await v.getByText(`Check your email at ${email} for the next step.`).waitFor();
      await v.goto(server.origin + (await linkInMail(MAIL_DIR, email, "/welcome", mailed)));
      await v.getByText("Sign up to join The Long Road.").waitFor();
      await v.getByLabel("Display name").fill("Dana");
      await v.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await v.getByRole("button", { name: "Create account" }).tap();
      await v.waitForURL(`${server.origin}/c/${campaign.id}`);
      await v.getByText(/^You're a Player\. What your DM shares with you is in the sections /).waitFor();
      assert.equal(await roleOf(campaign.id, email), "player");
    } finally {
      for (const ctx of contexts) await ctx.close();
    }
  });

  test("a mistyped address is refused under its field before anything is sent, and the status line says so too", async () => {
    const campaign = await newCampaign(server, dm, "Tomb and Tide");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      const panel = page.getByRole("region", { name: "Invite people" });
      const mailed = devMails(MAIL_DIR).length;
      let asked = 0;
      page.on("request", (r) => {
        if (r.url().endsWith("/invites/email")) asked++;
      });
      const field = panel.getByLabel("Email", { exact: true });
      await field.fill("dana at example");
      // Enter from the field, where focus already is, so only the status line can announce the refusal.
      await field.press("Enter");
      await page.locator("#invite-email-error").getByText("Enter an email address, such as bree@example.com.").waitFor();
      assert.equal(await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id), "invite-email");
      assert.equal(await emailStatus(page), "Enter an email address, such as bree@example.com.");
      assert.equal(devMails(MAIL_DIR).length, mailed);
      assert.equal(asked, 0, "the page checks the address before it asks the server");
    } finally {
      await context.close();
    }
  });

  test("a double tap on Send invite sends one, and says so rather than that the emptied field is no address", async () => {
    const campaign = await newCampaign(server, dm, "The Twice-Tapped Road");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      let sends = 0;
      page.on("request", (r) => void (r.method() === "POST" && r.url().endsWith("/invites/email") && sends++));
      const form = page.getByRole("form", { name: "Send by email" });
      const to = newAddress("twice");
      await form.getByLabel("Email", { exact: true }).fill(to);
      const send = form.getByRole("button", { name: "Send invite" });
      // The members' list stands above the button and moves it as it comes, and a move under the held clock takes the tap.
      await page.getByRole("region", { name: "Members", exact: true }).getByRole("listitem").first().waitFor();
      await holdClock(page);
      await send.tap();
      await form.getByText(`Invite sent to ${to}.`).waitFor();
      await send.tap();
      await sleep(300);
      assert.equal(await emailStatus(page), `Invite sent to ${to}.`);
      assert.equal(sends, 1);
      await pastDoubleTap(page);
      await send.tap();
      await page.locator("#invite-email-error").waitFor();
    } finally {
      await context.close();
    }
  });

  test("the address's own limit, sent with Enter, shows under the field and reaches the status line", async () => {
    const campaign = await newCampaign(server, dm, "The Popular Road");
    const popular = newAddress("popular");
    for (let i = 0; i < 3; i++) await sendByRoute(dm, campaign.id, popular);
    await waitFor("three invites to one address", () => devMails(MAIL_DIR).filter((m) => m.to === popular).length === 3 || null);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      const field = page.getByRole("region", { name: "Invite people" }).getByLabel("Email", { exact: true });
      await field.fill(popular);
      await field.press("Enter");
      const words = "That address has had 3 invites from this server today. Try again tomorrow.";
      await waitFor("the address's limit in the status line", async () => (await emailStatus(page)) === words || null);
      await page.locator("#invite-email-error").getByText(words).waitFor();
    } finally {
      await context.close();
    }
  });

  test("an invite whose email waits behind a slow one shows in the list once it is made, with Revoke, without leaving the page", async () => {
    const other = await emailedAccount(server, MAIL_DIR, { email: newAddress("fen"), displayName: "Fen" });
    const slow = await newCampaign(server, other, "The Slow Road");
    const campaign = await newCampaign(server, dm, "Behind the Queue");
    // The server sends one email at a time, so a job held on its campaign's lock holds every email queued after it.
    const held = await holdCampaign(slow.id);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      const live = page.getByRole("region", { name: "Invites that still work" });
      await live.getByText("No invites are waiting.").waitFor();
      await sendByRoute(other, slow.id, newAddress("first"));
      await someoneWaitsOnAdvisory();
      await sendFromMembers(page, PHONE, newAddress("queued"));
      // Longer than the page used to wait before it stopped asking.
      await sleep(5_000);
      assert.equal(await live.getByText("Sent by email").count(), 0, "the invite is not made while its email waits");
      await held.release();
      await live.getByText("Sent by email").waitFor({ timeout: 15_000 });
      await live.getByRole("button", { name: REVOKE }).waitFor();
    } finally {
      await held.release();
      await context.close();
    }
  });

  test("two sends made before either invite is: the first one's shows, the page goes on asking, and the second one's shows too without leaving the page", async () => {
    const other = await emailedAccount(server, MAIL_DIR, { email: newAddress("gale"), displayName: "Gale" });
    const slow = await newCampaign(server, other, "The Long Wait");
    const campaign = await newCampaign(server, dm, "Two in a Row");
    // The server sends one email at a time. The first send's job waits on its campaign's lock, another DM's job queued next waits on its own, and the second send queues behind both, so its invite is made well after the first.
    const ours = await holdCampaign(campaign.id);
    const theirs = await holdCampaign(slow.id);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      const live = page.getByRole("region", { name: "Invites that still work" });
      await live.getByText("No invites are waiting.").waitFor();
      await sendFromMembers(page, PHONE, newAddress("first"));
      await someoneWaitsOnAdvisory();
      await sendByRoute(other, slow.id, newAddress("between"));
      await sendFromMembers(page, PHONE, newAddress("second"));
      await ours.release();
      await live.getByText("Sent by email").waitFor({ timeout: 15_000 });
      assert.ok((await listRequests(page, POLL_MS * 2 + 500)) >= 2, "the first invite showed, and the page goes on asking for the second");
      assert.equal(await live.getByText("Sent by email").count(), 1, "the second invite is not made while its email waits");
      await theirs.release();
      await waitFor("the second invite in the list", async () => (await live.getByText("Sent by email").count()) === 2 || null);
      assert.equal(await live.getByRole("button", { name: REVOKE }).count(), 2);
    } finally {
      await ours.release();
      await theirs.release();
      await context.close();
    }
  });

  test("a send whose answer comes after the DM left Members asks for no list", async () => {
    const campaign = await newCampaign(server, dm, "Answered Late");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      await page.getByRole("region", { name: "Invites that still work" }).getByText("No invites are waiting.").waitFor();
      const held: { answer?: () => void } = {};
      await page.route("**/api/campaigns/*/invites/email", async (route) => {
        // The server takes the send, and its 202 reaches the page only once the page has gone.
        const response = await route.fetch();
        await new Promise<void>((resolve) => {
          held.answer = resolve;
        });
        await route.fulfill({ response });
      });
      const panel = page.getByRole("region", { name: "Invite people" });
      await panel.getByLabel("Email", { exact: true }).fill(newAddress("late"));
      await panel.getByRole("button", { name: "Send invite" }).tap();
      const answer = await waitFor("the server's answer, held from the page", () => held.answer ?? null);
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("link", { name: "Settings" }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}/settings`);
      const answered = page.waitForResponse((r) => r.url().endsWith("/invites/email") && r.status() === 202);
      const asked = listRequests(page, POLL_MS * 2 + 500);
      answer();
      await answered;
      assert.equal(await asked, 0);
    } finally {
      await context.close();
    }
  });

  test("leaving Members stops the asking after a send", async () => {
    const campaign = await newCampaign(server, dm, "Gone Elsewhere");
    // The job waits on the campaign's lock, so its invite is not made while the page would still be asking.
    const held = await holdCampaign(campaign.id);
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      await page.getByRole("region", { name: "Invites that still work" }).getByText("No invites are waiting.").waitFor();
      await sendFromMembers(page, PHONE, newAddress("left"));
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("link", { name: "Settings" }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}/settings`);
      assert.equal(await listRequests(page, POLL_MS * 2 + 500), 0);
    } finally {
      await held.release();
      await context.close();
    }
  });

  test("a list that answers after a newer one is dropped, so the sent invite stays on show", async () => {
    const campaign = await newCampaign(server, dm, "Two Answers");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    let held: { release: () => Promise<void> } | null = null;
    try {
      const live = page.getByRole("region", { name: "Invites that still work" });
      await live.getByText("No invites are waiting.").waitFor();
      held = await holdCampaign(campaign.id);
      const lock = held;
      let holdNext = true;
      let lateAnswered = false;
      await page.route("**/api/campaigns/*/invites", async (route) => {
        if (route.request().method() !== "GET" || !holdNext) {
          await route.continue();
          return;
        }
        holdNext = false;
        // The list the send asks for at once is read while the invite's job still waits on the campaign's lock, so it has no invite, and it answers after the next list.
        const response = await route.fetch();
        await lock.release();
        await sleep(POLL_MS + 1_500);
        await route.fulfill({ response });
        lateAnswered = true;
      });
      await sendFromMembers(page, PHONE, newAddress("twice"));
      await live.getByText("Sent by email").waitFor();
      await waitFor("the older list's late answer", () => lateAnswered || null);
      await sleep(500);
      assert.equal(await live.getByText("Sent by email").count(), 1, "the older list did not take the newer one's place");
    } finally {
      await held?.release();
      await context.close();
    }
  });

  test("the list is asked for again when the tab is shown again", async () => {
    const campaign = await newCampaign(server, dm, "Seen Again");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      const live = page.getByRole("region", { name: "Invites that still work" });
      await live.getByText("No invites are waiting.").waitFor();
      await newInvite(server, dm, campaign.id);
      await page.evaluate(() => (globalThis as unknown as { document: EventTarget }).document.dispatchEvent(new Event("visibilitychange")));
      await live.getByText("Player · 0 of 6 joined").waitFor();
    } finally {
      await context.close();
    }
  });

  for (const size of WIDTHS) {
    test(`Send by email at ${size.width} px, with long names: the form, a refused address, sent, each limit and the list`, async () => {
      const longDm = await emailedAccount(server, MAIL_DIR, { email: newAddress("long"), displayName: LONG_NAME });
      const campaign = await newCampaign(server, longDm, longCampaignName());
      const dmId = await idOf(longDm.email);
      const { context, page } = await open(size, `/c/${campaign.id}/members`, { account: longDm });
      try {
        const panel = page.getByRole("region", { name: "Invite people" });
        await panel.getByRole("button", { name: "Send invite" }).waitFor();
        await layoutOk(page, size, "c7-send-by-email");

        await panel.getByLabel("Email", { exact: true }).fill("not an address");
        await press(size, panel.getByRole("button", { name: "Send invite" }));
        await page.locator("#invite-email-error").getByText("Enter an email address, such as bree@example.com.").waitFor();
        await layoutOk(page, size, "c7-send-by-email-bad");

        // A long address of its own, since one address takes 3 invites a day.
        const long = `${randomUUID().replaceAll("-", "")}${"a".repeat(8)}.${"b".repeat(20)}@${"c".repeat(30)}.example.com`;
        await sendFromMembers(page, size, long);
        await page.getByRole("region", { name: "Invites that still work" }).getByText("Sent by email").waitFor();
        await layoutOk(page, size, "c7-send-by-email-sent");

        // The address's own limit, under its field: 3 from this server today, one of them just now.
        const popular = newAddress("popular");
        for (let i = 0; i < 3; i++) await sendByRoute(longDm, campaign.id, popular);
        // Each is charged when it is sent, so the page asks once all three have gone.
        await waitFor("three invites to one address", () => devMails(MAIL_DIR).filter((m) => m.to === popular).length === 3 || null);
        await panel.getByLabel("Email", { exact: true }).fill(popular);
        await press(size, panel.getByRole("button", { name: "Send invite" }));
        await page.locator("#invite-email-error").getByText("That address has had 3 invites from this server today. Try again tomorrow.").waitFor();
        await layoutOk(page, size, "c7-send-by-email-address-limit");

        // The DM's own limit, and the server's, in the status line.
        await db.query("insert into rate_events (key, at) select $1, now() from generate_series(1, 20)", [`mail:inviter:${dmId}`]);
        await panel.getByLabel("Email", { exact: true }).fill(newAddress("next"));
        await press(size, panel.getByRole("button", { name: "Send invite" }));
        await panel.getByText("You've sent 20 invites by email today, the most this server allows. Try again tomorrow.").waitFor();
        await layoutOk(page, size, "c7-send-by-email-dm-limit");
        await db.query("delete from rate_events where key = $1", [`mail:inviter:${dmId}`]);
        await db.query("insert into rate_events (key, at) select 'mail:campaign-invites', now() from generate_series(1, 100)");
        try {
          await press(size, panel.getByRole("button", { name: "Send invite" }));
          await panel.getByText(/^This server has sent all the invite emails it can for now\. Try again in \d+ minutes?\.$/).waitFor();
          await layoutOk(page, size, "c7-send-by-email-server-limit");
        } finally {
          await db.query("delete from rate_events where key = 'mail:campaign-invites'");
        }
      } finally {
        await context.close();
      }
    });
  }
});

describe("on a server without email", () => {
  before(async () => {
    server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { NEW_CAMPAIGNS_PER_DAY: "50" } });
  });

  after(async () => {
    await server?.stop();
  });

  test("Members has no Send by email", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      const panel = page.getByRole("region", { name: "Invite people" });
      await panel.getByRole("button", { name: "Make invite" }).waitFor();
      assert.equal(await panel.getByRole("button", { name: "Send invite" }).count(), 0);
      assert.equal(await panel.getByText("Send by email").count(), 0);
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
