import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { clearLoopbackLimits, newAddress, PASSWORD, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, askedOf, invitePanel, longCampaignName, newCampaign, newInvite, REVOKE } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, homeStep, launchChrome, SHOT_DIR, Shots, startServer, stopClock, type Server } from "./harness.ts";
import { checkSideways, checkTargets } from "./layout.ts";

/**
 * Invites and joining in the browser (docs/design/m2-campaigns.md,
 * sections 5.2, 5.3 and 8, and section 12's Flows end to end and Narrow
 * screens, as far as a signed-in or signing-in device reaches): Day one's
 * invite link with **Copy link** and the QR sheet, a player joining from
 * the link signed in and another from the code after signing in, the
 * fragment gone before the first render, and Members with its list, the
 * invite panel, **New code**, **Copy code** and **Revoke**. Every screen and state is
 * checked at 320, 360, 390 and 768 px with an 80-character campaign name
 * and 40-character display names, failing on anything that overflows
 * sideways, with 44 px targets on phones.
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

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];

before(async () => {
  // A DM here makes a campaign at each width, past the default 5 a day.
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { NEW_CAMPAIGNS_PER_DAY: "50" } });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
});

// The file signs up about as many accounts as one address may in an hour.
beforeEach(clearLoopbackLimits);

/**
 * A page in a fresh context, signed in as `account` when given. Its init
 * script records the address each time the app draws into the page, so a
 * test can tell what the address bar held at the first render.
 */
async function open(size: Size, path: string, opts: { account?: TestAccount } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.origin });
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
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  return { context, page };
}

/** The address bar at the app's first render. */
function firstRender(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { __renders: string[] }).__renders[0]);
}

async function layoutOk(page: Page, size: Size, name: string, opts: { fullPage?: boolean } = {}): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `${name}-${size.width}`, opts);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/** Taps on a phone and clicks elsewhere, as a person would. */
async function press(size: Size, target: ReturnType<Page["getByRole"]>): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

/** The words of the element that has focus, without the unseen ones whose room it holds. */
async function focusedText(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { innerText: string } | null } }).document.activeElement?.innerText.trim());
}

/** A link's path and fragment, as a page opens it. */
function pathOf(link: string): string {
  const url = new URL(link);
  return url.pathname + url.hash;
}

/** The theme's outlines, as the browser reports them: a field's (`controlBorder`) and a card's or a button's (`border`). */
const CONTROL_BORDER = "rgb(118, 116, 127)";

/** An element's top border color, as drawn. */
function borderColor(target: ReturnType<Page["getByRole"]>): Promise<string> {
  return target.evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { borderTopColor: string } }).getComputedStyle(el).borderTopColor);
}

/** Day one's code, from its line under the link. */
async function dayOneCode(page: Page): Promise<string> {
  const line = (await page.getByText(/^Or type this code at localhost:\d+\/join within 24 hours: /).textContent()) ?? "";
  const code = /: ([0-9A-Z]{4} [0-9A-Z]{4} [0-9A-Z]{2})$/.exec(line)?.[1];
  assert.ok(code, line);
  return code;
}

async function checkStatus(body: unknown): Promise<number> {
  return (await fetch(`${server.origin}/api/campaign-invites/check`, { method: "POST", headers: { "content-type": "application/json", origin: server.origin }, body: JSON.stringify(body) })).status;
}

describe("inviting and joining, end to end", () => {
  test("a DM invites from Day one, one player joins from the link signed in, another signs in and joins from the code, and Members shows them, a new code and a revoke", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(PHONE, `/c/${campaign.id}`, { account: dm });
    const contexts = [context];
    try {
      // Day one makes a Player invite for 6 people and 7 days, and shows it once.
      await page.getByText("0 of 2 done").waitFor();
      await page.getByRole("button", { name: "Make invite link" }).tap();
      const link = await page.getByLabel("Invite link, good for 7 days").inputValue();
      assert.match(link, new RegExp(`^${server.origin}/join#invite=[A-Za-z0-9_-]{43}$`));
      assert.equal(await focusedText(page), "Copy link", "the link took the button's place, and focus went to Copy link");
      const wide = async (name: string) => (await page.getByRole("button", { name, exact: true }).boundingBox())!.width;
      assert.equal(await wide("Copy link"), await wide("Show QR code"), "buttons that stand under each other on a phone are as wide as the widest");
      const code = await dayOneCode(page);
      await page.getByRole("button", { name: "Copy link" }).tap();
      await page.getByText("Copied.").waitFor();
      assert.equal(await page.evaluate(() => (globalThis as unknown as { navigator: { clipboard: { readText(): Promise<string> } } }).navigator.clipboard.readText()), link);
      const { rows } = await db.query<{ role: string; max_uses: number; days: number }>(
        "select role, max_uses, round(extract(epoch from expires_at - created_at) / 86400)::int as days from campaign_invites where campaign_id = $1",
        [campaign.id],
      );
      assert.deepEqual(rows, [{ role: "player", max_uses: 6, days: 7 }]);

      // The QR sheet, which Done closes, giving focus back.
      await page.getByRole("button", { name: "Show QR code" }).tap();
      const sheet = page.getByRole("dialog", { name: "Scan to join Lanterns of Vel" });
      const qr = sheet.getByRole("img", { name: "QR code of the invite link" });
      await qr.waitFor();
      const box = await qr.boundingBox();
      assert.deepEqual([box?.width, box?.height], [240, 240]);
      // The code under the QR code, read by a screen reader as an invite code.
      assert.equal((await sheet.getByText(code).textContent())?.trim(), `Invite code: ${code}`);
      await sheet.getByRole("button", { name: "Done" }).tap();
      await sheet.waitFor({ state: "hidden" });
      assert.equal(await focusedText(page), "Show QR code");

      // Corin, signed in, opens the link, sees the preview and joins.
      const corinOpen = await open(PHONE, pathOf(link), { account: corin });
      contexts.push(corinOpen.context);
      const c = corinOpen.page;
      assert.equal(new URL((await firstRender(c)) ?? "").hash, "", "the invite left the address bar before the first render");
      await c.getByRole("heading", { level: 1, name: "Lanterns of Vel" }).waitFor();
      await c.getByText("Bree invited you to join as a Player.").waitFor();
      await c.getByText(/^This invite works until /).waitFor();
      await c.getByText(`You're signed in as Corin (${corin.email}).`).waitFor();
      await c.getByRole("button", { name: "Join campaign" }).tap();
      await c.waitForURL(`${server.origin}/c/${campaign.id}`);
      await c.getByText(/^You're a Player\. What your DM shares with you is in the sections /).waitFor();

      // Dana, signed out, types the code, signs in on the way, and joins.
      const danaOpen = await open(PHONE, "/join");
      contexts.push(danaOpen.context);
      const d = danaOpen.page;
      await d.getByRole("heading", { level: 1, name: "Join a campaign" }).waitFor();
      await d.getByLabel("Invite code").fill(code.toLowerCase().replaceAll(" ", "-"));
      await d.getByRole("button", { name: "Continue" }).tap();
      await d.getByText("Bree invited you to join as a Player.").waitFor();
      await d.getByRole("link", { name: "Sign up to join" }).waitFor();
      await d.getByRole("link", { name: "Sign in to join" }).tap();
      await d.waitForURL(`${server.origin}/signin?next=%2Fjoin`);
      await d.getByLabel("Email", { exact: true }).fill(dana.email);
      await d.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await d.getByRole("button", { name: "Sign in" }).tap();
      await d.waitForURL(`${server.origin}/join`);
      await d.getByText(`You're signed in as Dana (${dana.email}).`).waitFor();
      await d.getByRole("button", { name: "Join campaign" }).tap();
      await d.waitForURL(`${server.origin}/c/${campaign.id}`);

      // The DM's next move shows the step done and the members, DMs first. The step was open when it got done, so it stays open.
      await page.getByRole("link", { name: "More invite choices" }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}/members`);
      const list = page.getByRole("region", { name: "Members" });
      await list.getByText("Dana").waitFor();
      // A DM sees each member's role as the word that opens the list of roles.
      assert.deepEqual(await list.getByRole("button").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label"))), ["Role of Bree: DM", "Role of Corin: Player", "Role of Dana: Player"]);
      await list.getByText("(you)").waitFor();
      // The invite this tab made shows here too, once, and the list holds it with its count.
      const panel = page.getByRole("region", { name: "Invite people" });
      assert.equal(await panel.getByLabel("Invite link").inputValue(), link);
      const live = page.getByRole("region", { name: "Invites that still work" });
      await live.getByText("Player · 2 of 6 joined").waitFor();
      await live.getByText(/^Until .+ ·\smade by Bree$/).waitFor();
      await live.getByText(/^Code works until /).waitFor();

      await live.getByRole("button", { name: "New code" }).scrollIntoViewIfNeeded();
      const [codeWas, rowWas] = [await live.getByRole("button", { name: "New code" }).boundingBox(), await live.getByRole("listitem").boundingBox()];
      await live.getByRole("button", { name: "New code" }).tap();
      const fresh = /^([0-9A-Z]{4} [0-9A-Z]{4} [0-9A-Z]{2}), shown only once$/.exec((await live.getByText(/, shown only once$/).textContent()) ?? "")?.[1];
      assert.ok(fresh && fresh !== code);
      assert.equal(await checkStatus({ code }), 410, "the old code no longer works");
      assert.equal(await checkStatus({ code: fresh }), 200);
      // The button copies it now, in the same place and as wide, and the line says so.
      const copyCode = live.getByRole("button", { name: "Copy code", exact: true });
      assert.deepEqual([await copyCode.boundingBox(), await live.getByRole("listitem").boundingBox()], [codeWas, rowWas]);
      await copyCode.tap();
      await live.getByText(`${fresh}, copied`).waitFor();
      assert.equal(await page.evaluate(() => (globalThis as unknown as { navigator: { clipboard: { readText(): Promise<string> } } }).navigator.clipboard.readText()), fresh);
      assert.equal(await live.getByRole("button", { name: "New code" }).count(), 0);
      // The invite on show takes the new code too, in the panel, its QR sheet and Day one, since the old one no longer works.
      await panel.getByText(`Or type this code at ${new URL(server.origin).host}/join within 24 hours: ${fresh}`).waitFor();
      await panel.getByRole("button", { name: "Show QR code" }).tap();
      const panelSheet = page.getByRole("dialog", { name: "Scan to join Lanterns of Vel" });
      assert.equal((await panelSheet.getByText(fresh).textContent())?.trim(), `Invite code: ${fresh}`);
      await panelSheet.getByRole("button", { name: "Done" }).tap();
      await panelSheet.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "Home", exact: true }).tap();
      // Two people joined, so the step folds to a line that says so, and a tap on it opens the link again.
      const { step, line } = homeStep(page, 1);
      await line.getByText("2 people have joined", { exact: true }).waitFor();
      assert.equal(await line.getAttribute("aria-expanded"), "false");
      assert.equal(await step.getByRole("link", { name: "More invite choices" }).count(), 0);
      await line.tap();
      assert.equal(await dayOneCode(page), fresh);
      await page.getByRole("button", { name: "Show QR code" }).tap();
      assert.equal((await sheet.getByText(fresh).textContent())?.trim(), `Invite code: ${fresh}`);
      await sheet.getByRole("button", { name: "Done" }).tap();
      await page.getByRole("link", { name: "More invite choices" }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}/members`);

      // Revoke asks on its own spot. A double tap, Escape, a tap beside it and 10 seconds all leave the invite.
      const ends: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "DELETE") ends.push(req.url());
      });
      const revoke = live.getByRole("button", { name: /^Revoke/ });
      const [asked, resting] = [askedOf(live), live.getByRole("button", { name: REVOKE }).filter({ hasNotText: "Revoke?" })];
      const said = live.getByRole("status").filter({ hasText: "Revoke? Tap again to revoke this invite." });
      // The members come in over the invites and push them down, after which a tap on one counts for nothing for a moment.
      await page.getByRole("region", { name: "Members", exact: true }).getByRole("button").first().waitFor();
      // Playwright scrolls what it taps into view, so the button stands there before it is measured.
      await revoke.scrollIntoViewIfNeeded();
      const edges = async () => {
        const { y, height } = (await revoke.boundingBox())!;
        return { top: y, bottom: y + height };
      };
      const [rowBefore, before] = [await live.getByRole("listitem").boundingBox(), await edges()];
      // The page's time stands still, so a slow machine makes no double tap of two and lets no question run out.
      await stopClock(page);
      await revoke.tap();
      await page.clock.runFor(400);
      await revoke.tap();
      await asked.waitFor();
      await said.waitFor({ state: "attached" });
      assert.deepEqual(await live.getByRole("listitem").boundingBox(), rowBefore);
      assert.deepEqual(await edges(), before, "the question opens over the bin, as tall");
      await layoutOk(page, PHONE, "revoke-asks");
      await page.clock.runFor(600);
      await page.keyboard.press("Escape");
      await resting.waitFor();
      assert.equal(await said.count(), 0);
      await revoke.tap();
      await asked.waitFor();
      await page.clock.runFor(600);
      await live.getByRole("heading", { name: "Invites that still work" }).tap();
      await resting.waitFor();
      await revoke.tap();
      await asked.waitFor();
      await page.clock.runFor(9900);
      assert.equal(await asked.count(), 1);
      await page.clock.runFor(200);
      await resting.waitFor();
      // Enter held down asks and never answers, and the focus leaving puts the question away.
      await revoke.focus();
      await page.keyboard.down("Enter");
      await asked.waitFor();
      await page.clock.runFor(600);
      await page.keyboard.down("Enter");
      await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
      assert.equal(await asked.count(), 1);
      await page.keyboard.press("Tab");
      await resting.waitFor();
      assert.deepEqual(ends, [], "nothing went to the server yet");
      await revoke.tap();
      await page.clock.runFor(600);
      await revoke.tap();
      await page.clock.resume();
      // The row keeps its size, and says so where its buttons were.
      await live.getByText("Revoked", { exact: true }).waitFor();
      assert.equal(await focusedText(page), "Revoked");
      assert.equal((await live.getByRole("listitem").boundingBox())!.height, rowBefore!.height);
      assert.equal(await live.getByRole("button").count(), 0);
      assert.equal(await checkStatus({ invite: new URL(link).hash.slice("#invite=".length) }), 410);
      assert.equal(await panel.getByLabel("Invite link").count(), 0, "a revoked invite's link is no longer shown");

      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "Home", exact: true }).tap();
      await page.getByText("1 of 2 done").waitFor();
      assert.deepEqual(await page.locator('main [data-kind="main"]').allTextContents(), ["Add page"], "the finished step's button is yellow no more, and the next one's is");

      // A field whose error clears gets its own outline back, not the text's color.
      await page.goto(`${server.origin}/c/${campaign.id}/settings`);
      const nameField = page.getByRole("region", { name: "Name" }).getByLabel("Name", { exact: true });
      await nameField.fill(" ");
      await page.getByRole("region", { name: "Name" }).getByRole("button", { name: "Save" }).tap();
      await page.getByText("Give your campaign a name.").first().waitFor();
      await nameField.fill("Lanterns of Vel");
      await page.getByRole("region", { name: "Name" }).getByRole("button", { name: "Save" }).tap();
      await page.getByRole("region", { name: "Name" }).getByText("Name saved.").waitFor();
      assert.equal(await borderColor(nameField), CONTROL_BORDER);
    } finally {
      for (const ctx of contexts) await ctx.close();
    }
  });

  test("a link opened signed out keeps the invite through Sign in, a link that no longer works says so, and a reload drops the invite", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const erin = await signedUpAccount(server, { email: newAddress("erin"), displayName: "Erin" });
    const campaign = await newCampaign(server, dm, "The Long Road");
    const made = await newInvite(server, dm, campaign.id, { role: "viewer", uses: 1, days: 3 });
    const { context, page } = await open(PHONE, pathOf(made.link));
    try {
      assert.equal(new URL((await firstRender(page)) ?? "").hash, "");
      await page.getByText("Bree invited you to join as a Viewer.").waitFor();
      await page.getByRole("link", { name: "Sign in to join" }).tap();
      await page.getByLabel("Email", { exact: true }).fill(erin.email);
      await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await page.getByRole("button", { name: "Sign in" }).tap();
      await page.getByText(`You're signed in as Erin (${erin.email}).`).waitFor();
      await page.getByRole("button", { name: "Join campaign" }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}`);
      await page.getByText(/^You're a Viewer, so you read what the party reads\. It's in the sections /).waitFor();

      // The invite was for one person, so it no longer works.
      await page.goto(server.origin + pathOf(made.link));
      await page.getByText("This invite no longer works. Ask your DM for a new one.").waitFor();
      await page.getByLabel("Invite code").waitFor();

      // A reload drops the link, which the page says.
      const again = await newInvite(server, dm, campaign.id);
      await page.goto(server.origin + pathOf(again.link));
      await page.getByText("Bree invited you to join as a Player.").waitFor();
      await page.reload();
      await page.getByText("Open the invite link again, or enter the code.").waitFor();
    } finally {
      await context.close();
    }
  });

  test("Members says of an invite deleted elsewhere that it no longer works, at New code's 404, leaves out a revoked one when it is opened again, and shows neither one's link", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "The Salt Roads");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      const panel = page.getByRole("region", { name: "Invite people" });
      const live = page.getByRole("region", { name: "Invites that still work" });
      await live.getByText("No invites are waiting.").waitFor();

      // Deleted, as its maker's account's deletion deletes it, while the page shows it.
      await panel.getByRole("button", { name: "Make invite" }).tap();
      await live.getByText("Player · 0 of 6 joined").waitFor();
      await panel.getByLabel("Invite link").waitFor();
      await db.query("delete from campaign_invites where campaign_id = $1", [campaign.id]);
      await live.getByRole("button", { name: "New code" }).tap();
      await live.getByText("No longer works", { exact: true }).waitFor();
      assert.equal(await focusedText(page), "No longer works");
      assert.equal(await panel.getByLabel("Invite link").count(), 0, "the deleted invite's link is no longer shown");

      // Revoked by another DM: the page opened again leaves it out, and Members and Day one stop showing its link.
      await panel.getByRole("button", { name: "Make invite" }).tap();
      await live.getByRole("listitem").nth(1).waitFor();
      await panel.getByLabel("Invite link").waitFor();
      await db.query("update campaign_invites set revoked_at = now() where campaign_id = $1", [campaign.id]);
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "Home", exact: true }).tap();
      await page.getByLabel("Invite link, good for 7 days").waitFor();
      await page.getByRole("link", { name: "More invite choices" }).tap();
      await live.getByText("No invites are waiting.").waitFor();
      assert.equal(await panel.getByLabel("Invite link").count(), 0, "the revoked invite's link is no longer shown");
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "Home", exact: true }).tap();
      await page.getByRole("button", { name: "Make invite link" }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("a 30-day invite on show leaves the panel when it ends, on a page left idle past the longest delay a timer keeps", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "The Long Watch");
    const { context, page } = await open(PHONE, `/c/${campaign.id}/members`, { account: dm });
    try {
      // The page's own timers and clock from here on, so the test can close the laptop lid for weeks.
      await page.clock.install();
      const panel = page.getByRole("region", { name: "Invite people" });
      // A DM invite has no code, so its own end is the only one the page waits for.
      await panel.getByRole("radio", { name: "DM", exact: true }).tap();
      await panel.getByLabel("Works for").selectOption({ label: "30 days" });
      await panel.getByRole("button", { name: "Make invite" }).tap();
      const made = panel.getByText(/^Anyone with this link can join as a DM until /);
      await made.waitFor();
      // Past the 24.8 days a browser's timer can wait, and short of the invite's end: still shown.
      await page.clock.fastForward(25 * 24 * 3_600_000);
      await page.waitForTimeout(200);
      assert.equal(await made.count(), 1, "the invite still works, so it still shows");
      await page.clock.fastForward(5 * 24 * 3_600_000 + 60_000);
      await made.waitFor({ state: "detached" });
      assert.equal(await panel.getByLabel("Invite link").count(), 0, "its link goes with it");
    } finally {
      await context.close();
    }
  });

  test("Join acts for one invite at a time: a code typed under a dead link is kept through Sign in, Enter another code drops the invite, and a link left by Open campaign is not shown again", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const fen = await signedUpAccount(server, { email: newAddress("fen"), displayName: "Fen" });
    const campaign = await newCampaign(server, dm, "The Ember Coast");
    const dead = await newInvite(server, dm, campaign.id);
    const live = await newInvite(server, dm, campaign.id);
    await db.query("update campaign_invites set revoked_at = now() where id = $1", [dead.invite.id]);
    const contexts: BrowserContext[] = [];
    try {
      // Signed out: a dead link, then a code that works, then Sign in.
      const out = await open(PHONE, pathOf(dead.link));
      contexts.push(out.context);
      const p = out.page;
      await p.getByText("This invite no longer works. Ask your DM for a new one.").waitFor();
      await p.getByLabel("Invite code").fill(live.code ?? "");
      await p.getByRole("button", { name: "Continue" }).tap();
      await p.getByText("Bree invited you to join as a Player.").waitFor();
      await p.getByRole("link", { name: "Sign in to join" }).tap();
      await p.getByLabel("Email", { exact: true }).fill(fen.email);
      await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
      await p.getByRole("button", { name: "Sign in" }).tap();
      await p.waitForURL(`${server.origin}/join`);
      // The code's preview again, signed in, not the dead link's words.
      await p.getByText(`You're signed in as Fen (${fen.email}).`).waitFor();
      await p.getByRole("heading", { level: 1, name: "The Ember Coast" }).waitFor();
      await p.getByRole("button", { name: "Join campaign" }).waitFor();

      // Enter another code: the form, empty, with focus in it.
      await p.getByRole("button", { name: "Enter another code" }).tap();
      await p.getByLabel("Invite code").waitFor();
      assert.equal(await p.getByLabel("Invite code").inputValue(), "");
      assert.equal(await p.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id), "code");
      assert.equal(await p.getByText("This invite no longer works. Ask your DM for a new one.").count(), 0);

      // Links opened into the page one after another, as from a chat in the same tab: each shows in turn.
      const viewer = await newInvite(server, dm, campaign.id, { role: "viewer", uses: 1, days: 3 });
      await p.evaluate((hash) => ((globalThis as unknown as { location: { hash: string } }).location.hash = hash), new URL(live.link).hash);
      await p.getByText("Bree invited you to join as a Player.").waitFor();
      await p.evaluate((hash) => ((globalThis as unknown as { location: { hash: string } }).location.hash = hash), new URL(viewer.link).hash);
      await p.getByText("Bree invited you to join as a Viewer.").waitFor();
      assert.equal(new URL(p.url()).hash, "", "each link left the address bar");

      // The DM opens their own link, sees they are in, and opens the campaign. Enter invite code later shows the form.
      const own = await open(PHONE, pathOf(live.link), { account: dm });
      contexts.push(own.context);
      const d = own.page;
      await d.getByText("You're already in The Ember Coast as a DM.").waitFor();
      await d.getByRole("link", { name: "Open campaign" }).tap();
      await d.waitForURL(`${server.origin}/c/${campaign.id}`);
      await d.getByRole("button", { name: "Account: Bree" }).tap();
      await d.getByRole("link", { name: "Your campaigns" }).tap();
      await d.getByRole("link", { name: "Enter invite code" }).tap();
      await d.waitForURL(`${server.origin}/join`);
      await d.getByLabel("Invite code").waitFor();
      assert.equal(await d.getByText("You're already in The Ember Coast as a DM.").count(), 0);
      assert.equal(await d.getByText("Checking your invite…").count(), 0, "the link left behind is not checked again");
    } finally {
      for (const ctx of contexts) await ctx.close();
    }
  });
});

describe("narrow screens", () => {
  for (const size of WIDTHS) {
    test(`Day one's invite, the QR sheet, Members and Join at ${size.width} px, with long names`, async () => {
      const dm = await signedUpAccount(server, { displayName: LONG_NAME });
      const player = await signedUpAccount(server, { email: newAddress("player"), displayName: `${LONG_NAME.slice(0, 38)}Pl` });
      const joiner = await signedUpAccount(server, { email: newAddress("joiner"), displayName: `${LONG_NAME.slice(0, 38)}Jo` });
      const name = longCampaignName();
      const campaign = await newCampaign(server, dm, name);
      await addMember(campaign.id, player.email, "player");
      const contexts: BrowserContext[] = [];
      try {
        const { context, page } = await open(size, "/campaigns", { account: dm });
        contexts.push(context);
        await page.getByRole("link", { name: "Enter invite code" }).waitFor();
        await layoutOk(page, size, "c5-campaigns");

        await page.goto(`${server.origin}/c/${campaign.id}`);
        await page.getByText("1 of 2 done").waitFor();
        await layoutOk(page, size, "c5-day-one");
        await press(size, homeStep(page, 1).line);
        await page.getByRole("button", { name: "Make invite link" }).waitFor();
        await layoutOk(page, size, "c5-day-one-open");
        // One line holds both but on the smallest phone, where the other choices stand under the button.
        const [make, more] = [(await page.getByRole("button", { name: "Make invite link" }).boundingBox())!, (await page.getByRole("link", { name: "More invite choices" }).boundingBox())!];
        assert.ok(size.width === 320 ? more.y > make.y + make.height / 2 : more.x >= make.x + make.width && Math.abs(more.y + more.height / 2 - (make.y + make.height / 2)) <= 1, `the other choices beside the button: ${JSON.stringify([make, more])}`);
        await press(size, page.getByRole("button", { name: "Make invite link" }));
        const link = await page.getByLabel(/^Invite link, good for 7 days$/).inputValue();
        await dayOneCode(page);
        await layoutOk(page, size, "c5-day-one-invite");

        await press(size, page.getByRole("button", { name: "Show QR code" }));
        const sheet = page.getByRole("dialog", { name: `Scan to join ${name}` });
        await sheet.getByRole("img", { name: "QR code of the invite link" }).waitFor();
        await layoutOk(page, size, "c5-qr-sheet", { fullPage: false });
        const sheetBox = await sheet.boundingBox();
        assert.ok(sheetBox && sheetBox.x >= 0 && sheetBox.x + sheetBox.width <= size.width, "the sheet fits the screen");
        await press(size, sheet.getByRole("button", { name: "Done" }));
        await sheet.waitFor({ state: "hidden" });

        // Members as the DM: the list, the invite this tab made, a DM invite and a new code.
        await page.goto(`${server.origin}/c/${campaign.id}/members`);
        const live = page.getByRole("region", { name: "Invites that still work" });
        await live.getByText("Player · 0 of 6 joined").waitFor();
        await layoutOk(page, size, "c5-members-dm");
        const panel = await invitePanel(page, (button) => press(size, button));
        // A number of people out of bounds is refused under its field, and its outline comes back once the next invite is made.
        await panel.getByLabel("How many people").fill("0");
        await press(size, panel.getByRole("button", { name: "Make invite" }));
        await panel.locator("#invite-uses-error").getByText("Use 1 to 50 people.").waitFor();
        await panel.getByLabel("How many people").fill("6");
        await press(size, panel.getByRole("button", { name: "Make invite" }));
        // Two Player invites now: Day one's and the one just made.
        await live.getByText("Player · 0 of 6 joined").nth(1).waitFor();
        await panel.locator("#invite-uses-error").waitFor({ state: "detached" });
        assert.equal(await borderColor(panel.getByLabel("How many people")), CONTROL_BORDER);
        // One of three, in one frame: a tap moves the pick, and so do the arrow keys, from the one place Tab stops at.
        const roles = panel.getByRole("radiogroup", { name: "Join as" });
        const picked = () => roles.getByRole("radio", { checked: true }).allTextContents();
        assert.deepEqual(await picked(), ["Player"]);
        await press(size, roles.getByRole("radio", { name: "Viewer", exact: true }));
        assert.deepEqual(await picked(), ["Viewer"]);
        await page.keyboard.press("ArrowRight");
        assert.deepEqual(await picked(), ["DM"]);
        assert.equal(await roles.locator(":focus").textContent(), "DM", "the focus goes with the pick");
        assert.equal(await roles.locator('[tabindex="0"]').count(), 1);
        await panel.getByText("A DM reads and changes everything, your secrets included. A DM invite works for one person, as a link only.").waitFor();
        const uses = panel.getByLabel("How many people");
        assert.equal(await uses.inputValue(), "1");
        // Off, and drawn so: its edge is no longer that of a field to write in.
        assert.deepEqual([await uses.isDisabled(), await uses.getAttribute("data-off"), (await borderColor(uses)) === CONTROL_BORDER], [true, "", false]);
        await press(size, panel.getByRole("button", { name: "Make invite" }));
        await panel.getByText(/^Anyone with this link can join as a DM until .+, up to 1 person\. Copy it now: this is the only time it shows\.$/).waitFor();
        await live.getByText("DM · 0 of 1 joined").waitFor();
        await press(size, live.getByRole("listitem").filter({ hasText: "Player · 0 of 6 joined" }).first().getByRole("button", { name: "New code" }));
        await live.getByText(/, shown only once$/).waitFor();
        await layoutOk(page, size, "c5-members-dm-made");

        // Members as a Player: the list alone.
        const asPlayer = await open(size, `/c/${campaign.id}/members`, { account: player });
        contexts.push(asPlayer.context);
        await asPlayer.page.getByRole("region", { name: "Members" }).getByText("Player", { exact: true }).waitFor();
        assert.equal(await asPlayer.page.getByRole("button", { name: "Invite people" }).count(), 0);
        await layoutOk(asPlayer.page, size, "c5-members-player");

        // Join, signed out: the code form, a code that does not work, and a link's preview.
        const out = await open(size, "/join");
        contexts.push(out.context);
        await out.page.getByLabel("Invite code").waitFor();
        await layoutOk(out.page, size, "c5-join-code");
        await out.page.getByLabel("Invite code").fill("K7QH 2MXA 4U");
        await press(size, out.page.getByRole("button", { name: "Continue" }));
        await out.page.locator("#code-error").getByText("That code doesn't work. Check it, or ask your DM for a new one.").waitFor();
        await layoutOk(out.page, size, "c5-join-code-gone");
        await out.page.goto(server.origin + pathOf(link));
        await out.page.getByRole("link", { name: "Sign in to join" }).waitFor();
        await layoutOk(out.page, size, "c5-join-preview-signed-out");

        // Join, signed in: the preview, then a member's own.
        const signedIn = await open(size, pathOf(link), { account: joiner });
        contexts.push(signedIn.context);
        await signedIn.page.getByRole("button", { name: "Join campaign" }).waitFor();
        await layoutOk(signedIn.page, size, "c5-join-preview");
        const member = await open(size, pathOf(link), { account: player });
        contexts.push(member.context);
        await member.page.getByText(`You're already in ${name} as a Player.`).waitFor();
        await layoutOk(member.page, size, "c5-join-member");
      } finally {
        for (const ctx of contexts) await ctx.close();
      }
    });
  }
});

describe("the pages' console", () => {
  test("no page logged an error or a warning, but for the browser's own line for a refused request, such as a code that does not work", () => {
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
