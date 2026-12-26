import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { clearLoopbackLimits, newAddress, pageHeaders, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, invitePanel, longCampaignName, newCampaign, newInvite, pickInRow } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, homeStep, launchChrome, SHOT_DIR, Shots, startServer, tapTwice, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * A campaign's Settings and the archived banner in the browser
 * (docs/design/m2-campaigns.md, sections 5.1, 8 and 12, Flows end to end
 * and Narrow screens, as far as rename, archive, reopen and delete reach):
 * the index's Settings entry, a rename and its refusals, archive and
 * reopen from Settings and from the banner, what an archived campaign
 * shows a DM and a Player, delete after typing the name, and Your
 * campaigns saying so. The cards follow the campaign as the page finds it,
 * a change that a read overtakes still shows, and one that answers after
 * the page left asks for nothing. Every state is checked at 320, 360, 390
 * and 768 px with an 80-character campaign name, failing on anything that
 * overflows sideways or a breadcrumb cut past its least, with 44 px
 * targets on phones. Memberships other than a creator's, and another DM's
 * archive or rename, are made as the owner, since their routes arrive in
 * later commits.
 *
 * Every change a campaign's pages, New campaign and Join can send is also
 * tried from a tab left open under another DM's sign-in (D-261223-619).
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = (typeof WIDTHS)[number];
const PHONE = WIDTHS[2];
const WIDE = WIDTHS[3];
const BANNER = "This campaign is archived, so it's read only for everyone.";

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];

before(async () => {
  // One DM makes a campaign for each width to delete, past the default 5 a day.
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL, env: { NEW_CAMPAIGNS_PER_DAY: "50" } });
  db = new pg.Pool({ connectionString: DATABASE_URL });
  await clearLoopbackLimits();
  browser = await launchChrome();
});

after(async () => {
  await browser?.close();
  await db?.end();
  await server?.stop();
});

async function open(size: Size, path: string, account: TestAccount): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, isMobile: size.phone, hasTouch: size.phone });
  await useSession(context, server, account);
  const page = await context.newPage();
  const watch = new ConsoleWatch();
  watch.attach(page);
  consoles.push(watch);
  await page.goto(server.origin + path);
  await page.locator("main").first().waitFor();
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  return { context, page };
}

async function layoutOk(page: Page, size: Size, name: string): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document.fonts.ready);
  await shots.take(page, `${name}-${size.width}`);
  assert.deepEqual(await checkSideways(page), [], `${name} at ${size.width} px`);
  assert.deepEqual(await checkCrumbs(page), [], `${name} at ${size.width} px`);
  if (size.phone) assert.deepEqual(await checkTargets(page), [], `${name} at ${size.width} px`);
}

/** Taps on a phone and clicks elsewhere, as a person would. */
async function press(size: Size, target: ReturnType<Page["getByRole"]>): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

async function focusedId(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id);
}

/** The words of the element that has focus. */
async function focusedText(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent?.trim());
}

/** The tab shown again, which makes the page ask for its campaign. */
async function shownAgain(page: Page): Promise<void> {
  await page.evaluate(() => (globalThis as unknown as { document: { dispatchEvent(event: Event): boolean } }).document.dispatchEvent(new Event("visibilitychange")));
}

/** What this device keeps as the campaign `/` opens. */
function lastOpened(page: Page): Promise<string | null> {
  return page.evaluate(() => (globalThis as unknown as { localStorage: { getItem(k: string): string | null } }).localStorage.getItem("hoard.lastCampaign"));
}

async function row(id: string): Promise<{ name: string; archived: boolean } | undefined> {
  return (await db.query<{ name: string; archived: boolean }>("select name, archived_at is not null as archived from campaigns where id = $1", [id])).rows[0];
}

describe("a DM's Settings, end to end", () => {
  test("rename, archive, the banner for a DM and a Player, reopen from the banner, and delete after typing the name, which a Player meets at their next tap", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, player.email, "player");
    const { context, page } = await open(PHONE, `/c/${campaign.id}`, dm);
    const watching = await open(PHONE, `/c/${campaign.id}`, player);
    try {
      await page.getByRole("heading", { level: 1, name: "Lanterns of Vel" }).waitFor();
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "Settings", exact: true }).tap();
      await page.waitForURL(`${server.origin}/c/${campaign.id}/settings`);
      await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
      assert.match((await page.getByRole("navigation", { name: "Breadcrumb" }).textContent()) ?? "", /^Settings$/);
      assert.equal(await page.getByRole("link", { name: "Settings", exact: true }).count(), 0, "the menu closed as the page moved");

      // Rename, with a refusal first.
      const nameCard = page.getByRole("region", { name: "Name" });
      const name = nameCard.getByLabel("Name", { exact: true });
      assert.equal(await name.inputValue(), "Lanterns of Vel");
      await name.fill("   ");
      await nameCard.getByRole("button", { name: "Save" }).tap();
      await page.locator("#campaignName-error").getByText("Give your campaign a name.").waitFor();
      assert.equal(await focusedId(page), "campaignName");
      await name.fill("  The Long Road ");
      await nameCard.getByRole("button", { name: "Save" }).tap();
      await nameCard.getByRole("status").getByText("Name saved.").waitFor();
      assert.equal(await name.inputValue(), "The Long Road");
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByText("The Long Road", { exact: true }).waitFor();
      await page.keyboard.press("Escape");
      assert.equal((await row(campaign.id))?.name, "The Long Road");

      // Archive from Settings: the banner shows, and the name is text.
      const archiveCard = page.getByRole("region", { name: "Archive" });
      await archiveCard.getByText("Everyone can still read it, and nobody can change it until a DM reopens it.").waitFor();
      await archiveCard.getByRole("button", { name: "Archive campaign" }).tap();
      await archiveCard.getByRole("status").getByText("Campaign archived.").waitFor();
      assert.equal(await focusedText(page), "Campaign archived.", "focus waits on the words");
      const banner = page.getByRole("region", { name: "Archived" });
      await banner.getByText(BANNER, { exact: true }).waitFor();
      await archiveCard.getByRole("button", { name: "Reopen campaign" }).waitFor();
      assert.equal(await nameCard.getByRole("textbox").count(), 0, "the name is read only");
      await nameCard.getByText("Reopen the campaign to rename it.").waitFor();
      assert.equal((await row(campaign.id))?.archived, true);

      // Home while archived: the banner, and Day one's first step says to reopen.
      await page.getByRole("button", { name: "Menu" }).tap();
      await page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: /^Home/ }).tap();
      await page.getByRole("heading", { level: 1, name: "The Long Road" }).waitFor();
      await banner.getByRole("button", { name: "Reopen" }).waitFor();
      // Somebody has joined, so that step is shut, and opens to say so.
      await homeStep(page, 1).line.tap();
      await page.getByText("Reopen the campaign to invite people.").waitFor();
      assert.equal(await page.getByRole("button", { name: "Make invite link" }).count(), 0);
      assert.equal(await page.locator("#day-one-name").isEditable(), false, "the name is read only");
      assert.equal(await page.locator("#day-one-type").isDisabled(), true);
      assert.equal(await page.getByRole("button", { name: "Add page" }).isDisabled(), true);
      // Off, they stay in the keyboard's way and say why, and a tap or Enter does nothing.
      const add = page.getByRole("button", { name: "Add page" });
      await add.focus();
      assert.equal(await focusedText(page), "Add page");
      assert.equal(await add.evaluate((el) => (globalThis as unknown as { document: { getElementById(id: string | null): { textContent: string | null } | null } }).document.getElementById(el.getAttribute("aria-describedby"))?.textContent), BANNER);
      const sent: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "POST") sent.push(req.url());
      });
      await page.keyboard.press("Enter");
      await add.tap({ force: true });
      await page.waitForTimeout(200);
      assert.deepEqual(sent, []);

      // The Player sees the banner at their next move, without Reopen, and Settings shows them the name only.
      await watching.page.getByRole("button", { name: "Menu" }).tap();
      await watching.page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "Settings", exact: true }).tap();
      const theirs = watching.page.getByRole("region", { name: "Archived" });
      await theirs.getByText(`${BANNER} A DM can reopen it.`, { exact: true }).waitFor();
      assert.equal(await theirs.getByRole("button").count(), 0);
      await watching.page.getByText("Only a DM can rename, archive or delete this campaign.").waitFor();
      await watching.page.getByRole("region", { name: "Name" }).getByText("The Long Road", { exact: true }).waitFor();
      // A Player changes nothing of the campaign, and can only leave it.
      assert.deepEqual(await watching.page.getByRole("main").getByRole("button").allTextContents(), ["Leave campaign"], "no change for a Player");

      // Reopen from the banner.
      await banner.getByRole("button", { name: "Reopen" }).tap();
      await banner.getByRole("status").getByText("Campaign reopened.").waitFor();
      assert.equal(await focusedText(page), "Campaign reopened.");
      await page.getByRole("button", { name: "Make invite link" }).waitFor();
      assert.equal(await page.locator("#day-one-name").isEditable(), true);
      assert.equal(await page.getByRole("button", { name: "Add page" }).isDisabled(), false);
      assert.equal((await row(campaign.id))?.archived, false);
      await watching.page.getByRole("button", { name: "Menu" }).tap();
      await watching.page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: /^Home/ }).tap();
      await watching.page.getByText(/^You're a Player\. What your DM shares with you is in the sections /).waitFor();
      // The move's answer takes the banner away.
      await watching.page.getByRole("region", { name: "Archived" }).waitFor({ state: "detached" });

      // Delete, with a wrong name first.
      await page.goto(`${server.origin}/c/${campaign.id}/settings`);
      const deleteCard = page.getByRole("region", { name: "Delete campaign" });
      await deleteCard.getByText("This deletes The Long Road for everyone, with everything in it. This can't be undone.").waitFor();
      await deleteCard.getByRole("button", { name: "Delete campaign" }).tap();
      const typed = deleteCard.getByLabel("Type the campaign's name to confirm");
      await typed.waitFor();
      assert.equal(await focusedText(page), "Delete The Long Road for everyone?");
      // Cancel takes the step away and focus back to its button.
      await deleteCard.getByRole("button", { name: "Cancel" }).tap();
      await deleteCard.getByRole("button", { name: "Delete campaign" }).waitFor();
      assert.equal(await focusedText(page), "Delete campaign");
      await deleteCard.getByRole("button", { name: "Delete campaign" }).tap();
      const deletions: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "DELETE") deletions.push(req.url());
      });
      await typed.fill("the long road");
      await deleteCard.getByRole("button", { name: "Delete for everyone" }).tap();
      await page.locator("#deleteName-error").getByText("That isn't the campaign's name.").waitFor();
      assert.equal(await focusedId(page), "deleteName");
      assert.deepEqual(deletions, [], "the page knows the name, so a wrong one never leaves it");
      assert.ok(await row(campaign.id), "nothing was deleted");
      await typed.fill(" The Long Road ");
      await deleteCard.getByRole("button", { name: "Delete for everyone" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByRole("status").getByText("The Long Road is deleted.").waitFor();
      assert.equal(await focusedText(page), "The Long Road is deleted.");
      await page.getByText("You're not in a campaign yet. Start one, or open the invite link your DM sent you.").waitFor();
      assert.equal(await row(campaign.id), undefined);
      assert.equal(await lastOpened(page), null, "this device no longer opens it");
      // Away and back without a reload, which would forget it anyway.
      await page.getByRole("button", { name: "Account: Bree" }).tap();
      await page.getByRole("link", { name: "Account", exact: true }).tap();
      await page.waitForURL(`${server.origin}/account`);
      await page.getByRole("button", { name: "Account: Bree" }).tap();
      await page.getByRole("link", { name: "Your campaigns" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByText("You're not in a campaign yet. Start one, or open the invite link your DM sent you.").waitFor();
      assert.equal(await page.getByText("The Long Road is deleted.").count(), 0, "said once");
      await page.goto(server.origin);
      await page.waitForURL(`${server.origin}/campaigns`);

      await watching.page.getByRole("button", { name: "Menu" }).tap();
      await watching.page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: /^People/ }).tap();
      await watching.page.getByText("This campaign isn't available to you. A DM may have removed you, or deleted it.").waitFor();
    } finally {
      await watching.context.close();
      await context.close();
    }
  });

  test("a rename another DM's archive beat shows the banner, with focus on its words, and leaves the name as it was", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(WIDE, `/c/${campaign.id}/settings`, dm);
    try {
      const nameCard = page.getByRole("region", { name: "Name" });
      await nameCard.getByLabel("Name", { exact: true }).fill("The Long Road");
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
      await nameCard.getByRole("button", { name: "Save" }).click();
      await page.getByRole("region", { name: "Archived" }).getByText(BANNER, { exact: true }).waitFor();
      assert.equal(await focusedText(page), BANNER);
      await nameCard.getByText("Lanterns of Vel", { exact: true }).waitFor();
      assert.equal(await nameCard.getByRole("textbox").count(), 0);
      assert.equal((await row(campaign.id))?.name, "Lanterns of Vel");
    } finally {
      await context.close();
    }
  });

  test("the cards follow the campaign: the banner's Reopen takes the card's words away, and the name field takes a rename from elsewhere unless the DM edited it", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(WIDE, `/c/${campaign.id}/settings`, dm);
    try {
      const archiveCard = page.getByRole("region", { name: "Archive" });
      const banner = page.getByRole("region", { name: "Archived" });
      const unreachable = "Can't reach the server. Check your connection and try again.";
      const archives = `${server.origin}/api/campaigns/${campaign.id}/archive`;
      await page.route(archives, (route) => route.abort());
      await archiveCard.getByRole("button", { name: "Archive campaign" }).click();
      await archiveCard.getByRole("status").getByText(unreachable).waitFor();
      await page.unroute(archives);
      // Another DM archives it, then reopens it: the words about the open campaign go, and stay gone.
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
      await shownAgain(page);
      await archiveCard.getByRole("button", { name: "Reopen campaign" }).waitFor();
      assert.equal(await archiveCard.getByText(unreachable).count(), 0);
      await db.query("update campaigns set archived_at = null where id = $1", [campaign.id]);
      await shownAgain(page);
      await banner.waitFor({ state: "detached" });
      assert.equal(await archiveCard.getByText(unreachable).count(), 0, "no words for a state the campaign left, even once it is back in it");

      await archiveCard.getByRole("button", { name: "Archive campaign" }).click();
      await archiveCard.getByRole("status").getByText("Campaign archived.").waitFor();
      await banner.getByRole("button", { name: "Reopen" }).click();
      await banner.getByRole("status").getByText("Campaign reopened.").waitFor();
      await archiveCard.getByRole("button", { name: "Archive campaign" }).waitFor();
      assert.equal(await archiveCard.getByText("Campaign archived.").count(), 0, "no words for an archive the campaign left");

      // An archive whose answer comes late, once the page has shown it archived and then another DM's reopen, says nothing, then or when the campaign is archived again.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(archives, async (route) => {
        const committed = await route.fetch();
        await held;
        return route.fulfill({ response: committed });
      });
      const answered = page.waitForResponse((res) => res.url() === archives);
      await archiveCard.getByRole("button", { name: "Archive campaign" }).click();
      await waitFor("the archive to commit", async () => (await row(campaign.id))?.archived || null);
      await shownAgain(page);
      await archiveCard.getByRole("button", { name: "Reopen campaign" }).waitFor();
      await db.query("update campaigns set archived_at = null where id = $1", [campaign.id]);
      await shownAgain(page);
      await archiveCard.getByRole("button", { name: "Archive campaign" }).waitFor();
      release();
      assert.equal((await answered).status(), 200);
      // A moment for the answer, and the read it asks for after it, to reach the page.
      await page.waitForTimeout(300);
      await archiveCard.getByRole("button", { name: "Archive campaign" }).waitFor();
      assert.equal(await archiveCard.getByText("Campaign archived.").count(), 0, "no words for an archive the page saw undone");
      await page.unroute(archives);
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
      await shownAgain(page);
      await archiveCard.getByRole("button", { name: "Reopen campaign" }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(await archiveCard.getByText("Campaign archived.").count(), 0, "nor once the campaign is archived again");
      await db.query("update campaigns set archived_at = null where id = $1", [campaign.id]);
      await shownAgain(page);
      await archiveCard.getByRole("button", { name: "Archive campaign" }).waitFor();

      // A refusal that comes as late still says why the DM's own archive failed, in the open campaign the page shows again.
      let refuse = () => {};
      const refusing = new Promise<void>((resolve) => (refuse = resolve));
      await page.route(archives, async (route) => {
        await refusing;
        return route.abort();
      });
      await archiveCard.getByRole("button", { name: "Archive campaign" }).click();
      await db.query("update campaigns set archived_at = now() where id = $1", [campaign.id]);
      await shownAgain(page);
      await archiveCard.getByRole("button", { name: "Reopen campaign" }).waitFor();
      await db.query("update campaigns set archived_at = null where id = $1", [campaign.id]);
      await shownAgain(page);
      await archiveCard.getByRole("button", { name: "Archive campaign" }).waitFor();
      refuse();
      await archiveCard.getByRole("status").getByText(unreachable).waitFor();
      await page.unroute(archives);

      const nameCard = page.getByRole("region", { name: "Name" });
      const name = nameCard.getByLabel("Name", { exact: true });
      const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
      await name.fill("The Long Road");
      await nameCard.getByRole("button", { name: "Save" }).click();
      await nameCard.getByRole("status").getByText("Name saved.").waitFor();
      // Another DM renames it, and the page finds it when the tab is shown again.
      await db.query("update campaigns set name = 'Elsewhere' where id = $1", [campaign.id]);
      await shownAgain(page);
      await crumbs.getByText("Elsewhere", { exact: true }).waitFor();
      assert.equal(await name.inputValue(), "Elsewhere", "a field the DM has not edited takes the new name");
      assert.equal(await nameCard.getByText("Name saved.").count(), 0, "no words for a name the campaign no longer has");
      await name.fill("Mine");
      await db.query("update campaigns set name = 'Elsewhere Again' where id = $1", [campaign.id]);
      await shownAgain(page);
      await crumbs.getByText("Elsewhere Again", { exact: true }).waitFor();
      assert.equal(await name.inputValue(), "Mine", "a field the DM has edited keeps their words");
    } finally {
      await context.close();
    }
  });

  test("the members that Leave campaign waits for are read again by themselves once the connection is back, which takes nobody's focus but Try again's, and Try again hands its own to the question", async () => {
    const [dm, other] = [await signedUpAccount(server, { displayName: "Bree" }), await signedUpAccount(server, { displayName: "Corin" })];
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    await addMember(campaign.id, other.email, "dm");
    const { context, page } = await open(WIDE, `/c/${campaign.id}/settings`, dm);
    try {
      const name = page.getByRole("region", { name: "Name" }).getByLabel("Name", { exact: true });
      const card = page.getByRole("region", { name: "Leave campaign" });
      const again = card.getByRole("button", { name: "Try again", exact: true });
      const members = `**/api/campaigns/${campaign.id}/members`;
      await name.waitFor();
      await page.route(members, (route) => route.abort());
      for (const { pressed, onIt } of [
        { pressed: true, onIt: true },
        { pressed: false, onIt: true },
        { pressed: false, onIt: false },
      ]) {
        await page.reload();
        await card.getByRole("button", { name: "Leave campaign" }).click();
        await again.waitFor();
        await (onIt ? again : name).focus();
        await page.unroute(members);
        if (pressed) await again.click();
        else await page.evaluate(() => (globalThis as unknown as { dispatchEvent(e: Event): void }).dispatchEvent(new Event("online")));
        await again.waitFor({ state: "detached" });
        if (onIt) await waitFor("the question's focus", async () => (await focusedText(page))?.startsWith("Leave Lanterns of Vel?") || null);
        else assert.equal(await name.evaluate((el) => (el as unknown as { ownerDocument: { activeElement: unknown } }).ownerDocument.activeElement === el), true, "somebody who went on to the name keeps it");
        await page.route(members, (route) => route.abort());
      }
    } finally {
      await context.close();
    }
  });

  test("a rename or an archive that a read overtakes, with the campaign from before it, shows once it answers, and the card's words wait for it", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(WIDE, `/c/${campaign.id}/settings`, dm);
    try {
      const crumbs = page.getByRole("navigation", { name: "Breadcrumb" });
      await crumbs.getByText("Lanterns of Vel", { exact: true }).waitFor();
      const reads = `${server.origin}/api/campaigns/${campaign.id}`;
      const asRead = async () => (await page.request.get(reads)).text();
      // The next read answers with `stale`, as one that ran while a change waited on the campaign's lock would, or waits on `hold`.
      let stale: string | null = null;
      let hold: Promise<void> | null = null;
      let readHeld = () => {};
      await page.route(reads, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        if (stale !== null) {
          const body = stale;
          stale = null;
          return route.fulfill({ status: 200, contentType: "application/json", body });
        }
        if (hold) {
          const waiting = hold;
          hold = null;
          readHeld();
          await waiting;
        }
        return route.continue();
      });
      /** Holds a change once the server has run it, until the read the test arms has answered with the campaign from before it. */
      const overtaken = async (path: string, act: () => Promise<void>, before: string): Promise<void> => {
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        let sent = () => {};
        const reached = new Promise<void>((resolve) => (sent = resolve));
        await page.route(`${reads}/${path}`, async (route) => {
          sent();
          const committed = await route.fetch();
          await held;
          return route.fulfill({ response: committed });
        });
        const answered = page.waitForResponse((res) => res.url() === `${reads}/${path}`);
        await act();
        await reached;
        stale = before;
        const read = page.waitForResponse((res) => res.request().method() === "GET" && res.url() === reads);
        await shownAgain(page);
        await read;
        // A moment for the read's answer to show, before the change's arrives as the older one.
        await page.waitForTimeout(300);
        release();
        assert.equal((await answered).status(), 200);
      };

      const nameCard = page.getByRole("region", { name: "Name" });
      await nameCard.getByLabel("Name", { exact: true }).fill("The Long Road");
      await overtaken("name", () => nameCard.getByRole("button", { name: "Save" }).click(), await asRead());
      await nameCard.getByRole("status").getByText("Name saved.").waitFor();
      await crumbs.getByText("The Long Road", { exact: true }).waitFor();
      assert.equal((await row(campaign.id))?.name, "The Long Road");

      // The same for an archive, with the read the archive asks for after it held, so the page still shows the campaign open.
      const archiveCard = page.getByRole("region", { name: "Archive" });
      let release = () => {};
      const asked = new Promise<void>((resolve) => (readHeld = resolve));
      const before = await asRead();
      await overtaken(
        "archive",
        async () => {
          hold = new Promise<void>((resolve) => (release = resolve));
          await archiveCard.getByRole("button", { name: "Archive campaign" }).click();
        },
        before,
      );
      await asked;
      await page.waitForTimeout(300);
      await archiveCard.getByRole("button", { name: "Archive campaign" }).waitFor();
      assert.equal(await archiveCard.getByText("Campaign archived.").count(), 0, "no words beside a campaign the page still shows open");
      release();
      await archiveCard.getByRole("status").getByText("Campaign archived.").waitFor();
      await archiveCard.getByRole("button", { name: "Reopen campaign" }).waitFor();
      assert.equal((await row(campaign.id))?.archived, true);
    } finally {
      await context.close();
    }
  });

  test("a change that answers after the page left the campaign asks for nothing, whether it went through or was refused", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(WIDE, `/c/${campaign.id}/settings`, dm);
    try {
      let reads = 0;
      page.on("request", (req) => {
        if (new URL(req.url()).pathname === `/api/campaigns/${campaign.id}`) reads += 1;
      });
      for (const refused of [false, true]) {
        await page.goto(`${server.origin}/c/${campaign.id}/settings`);
        const nameCard = page.getByRole("region", { name: "Name" });
        await nameCard.getByLabel("Name", { exact: true }).fill(refused ? "Refused" : "Went Through");
        let release = () => {};
        const held = new Promise<void>((resolve) => (release = resolve));
        const renames = `${server.origin}/api/campaigns/${campaign.id}/name`;
        // A refusal for a DM made a Player meanwhile, which makes a page still on the campaign ask again.
        await page.route(renames, async (route) => {
          await held;
          return refused ? route.fulfill({ status: 403, json: { error: "dm_only" } }) : route.continue();
        });
        const answered = page.waitForResponse((res) => res.url() === renames);
        await nameCard.getByRole("button", { name: "Save" }).click();
        await page.getByRole("button", { name: "Account: Bree" }).click();
        await page.getByRole("link", { name: "Account", exact: true }).click();
        await page.waitForURL(`${server.origin}/account`);
        reads = 0;
        release();
        assert.equal((await answered).status(), refused ? 403 : 200);
        // A moment for the answer to reach the hook, which must then ask for nothing.
        await page.waitForTimeout(300);
        assert.equal(reads, 0, refused ? "a refusal" : "a change that went through");
        await page.unroute(renames);
      }
      assert.equal((await row(campaign.id))?.name, "Went Through");
    } finally {
      await context.close();
    }
  });

  test("a deletion that answers after the tab moved on deletes the campaign and forgets it, but leaves the page where it went", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const campaign = await newCampaign(server, dm, "Lanterns of Vel");
    const { context, page } = await open(WIDE, `/c/${campaign.id}/settings`, dm);
    try {
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(`${server.origin}/api/campaigns/${campaign.id}`, async (route) => {
        if (route.request().method() !== "DELETE") return route.continue();
        await held;
        return route.continue();
      });
      const deleteCard = page.getByRole("region", { name: "Delete campaign" });
      await deleteCard.getByRole("button", { name: "Delete campaign" }).click();
      await deleteCard.getByLabel("Type the campaign's name to confirm").fill("Lanterns of Vel");
      const answered = page.waitForResponse((res) => res.request().method() === "DELETE");
      await deleteCard.getByRole("button", { name: "Delete for everyone" }).click();
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("link", { name: "Account", exact: true }).click();
      await page.waitForURL(`${server.origin}/account`);
      release();
      assert.equal((await answered).status(), 204);
      // A moment for the answer to reach the page, which then must stay put.
      await page.waitForTimeout(300);
      assert.equal(new URL(page.url()).pathname, "/account");
      assert.equal(await row(campaign.id), undefined);
      assert.equal(await lastOpened(page), null);
      await page.goto(`${server.origin}/campaigns`);
      await page.getByText("You're not in a campaign yet. Start one, or open the invite link your DM sent you.").waitFor();
      assert.equal(await page.getByText("Lanterns of Vel is deleted.").count(), 0, "no words for a deletion the page never showed");
    } finally {
      await context.close();
    }
  });
});

describe("a tab left open", () => {
  test("changes nothing as the DM who signed in since, whatever it sends, and stops (D-261223-619)", async () => {
    // Both run the campaign, so every change the first one's tab sends is one the second may make.
    const [bree, corin, dana, eli, fen] = [await signedUpAccount(server, { displayName: "Bree" }), await signedUpAccount(server, { displayName: "Corin" }), await signedUpAccount(server, { displayName: "Dana" }), await signedUpAccount(server, { displayName: "Eli" }), await signedUpAccount(server, { displayName: "Fen" })];
    const [open1, archived, joined] = [await newCampaign(server, bree, "Lanterns of Vel"), await newCampaign(server, bree, "Long Ago"), await newCampaign(server, fen, "Fen's Own")];
    await addMember(open1.id, corin.email, "dm");
    await addMember(archived.id, corin.email, "dm");
    for (const player of [dana, eli]) await addMember(open1.id, player.email, "player");
    // Eli leaves an only-me page behind, whose seat is held for them.
    for (const [path, body] of [["pages", { type: "person", title: "Eli's own" }], ["leave", {}]] as const) {
      const res = await fetch(`${server.origin}/api/campaigns/${open1.id}/${path}`, { method: "POST", headers: await pageHeaders(server, eli), body: JSON.stringify(body) });
      assert.ok(res.ok, `${path} answered ${res.status}`);
    }
    await newInvite(server, bree, open1.id);
    const toJoin = await newInvite(server, fen, joined.id);
    await db.query("update campaigns set archived_at = now() where id = $1", [archived.id]);
    /** Everything the changes below would change. */
    const stored = async () =>
      (
        await db.query(
          `with mine as (select id from campaigns where id = any($1) or created_by in (select id from users where email = any($2)))
           select (select json_agg(c order by c.id) from campaigns c join mine using (id)) as campaigns,
             (select json_agg(m order by m.campaign_id, m.account_id) from campaign_members m join mine on mine.id = m.campaign_id) as members,
             (select json_agg(i order by i.id) from campaign_invites i join mine on mine.id = i.campaign_id) as invites,
             (select json_agg(d order by d.id) from page_owner_departures d join mine on mine.id = d.campaign_id) as departures`,
          [[open1.id, archived.id, joined.id], [bree.email, corin.email]],
        )
      ).rows;
    const { context, page } = await open(PHONE, "/campaigns", bree);
    const card = (name: string) => page.getByRole("region", { name, exact: true });
    const tap = (where: string, button: string) => card(where).getByRole("button", { name: button, exact: true }).tap();
    const [settings, members] = [`/c/${open1.id}/settings`, `/c/${open1.id}/members`];
    try {
      const changes: Array<[string, string, () => Promise<void>]> = [
        ["rename", settings, async () => (await card("Name").getByLabel("Name", { exact: true }).fill("Taken Over"), await tap("Name", "Save"))],
        ["archive", settings, () => tap("Archive", "Archive campaign")],
        ["leave", settings, async () => (await tap("Leave campaign", "Leave campaign"), await tap("Leave campaign", "Leave"))],
        [
          "delete",
          settings,
          async () => {
            await tap("Delete campaign", "Delete campaign");
            await card("Delete campaign").getByLabel("Type the campaign's name to confirm").fill("Lanterns of Vel");
            await tap("Delete campaign", "Delete for everyone");
          },
        ],
        ["reopen", `/c/${archived.id}/settings`, () => tap("Archive", "Reopen campaign")],
        ["reopen from the banner", `/c/${archived.id}`, () => tap("Archived", "Reopen")],
        ["change a role", members, async () => (await pickInRow(card("Members"), "Dana", "Viewer", (button) => button.tap()), await tap("Members", "Change role"))],
        [
          "remove a member",
          members,
          async () => {
            await pickInRow(card("Members"), "Dana", "Remove from campaign", (button) => button.tap());
            await tap("Members", "Remove");
          },
        ],
        ["free a held seat", members, async () => (await tap("Members", "Delete now"), await tap("Members", "Delete for good"))],
        ["make an invite", members, async () => (await invitePanel(page, (button) => button.tap()), await tap("Invite people", "Make invite"))],
        ["make a new code", members, () => tap("Invites that still work", "New code")],
        ["revoke an invite", members, () => tapTwice(card("Invites that still work").getByRole("button", { name: /^Revoke/ }), (button) => button.tap())],
        ["make Day one's invite", `/c/${open1.id}`, async () => (await homeStep(page, 1).line.tap(), await page.getByRole("button", { name: "Make invite link" }).tap())],
        ["make a campaign", "/campaigns/new", async () => (await page.getByLabel("Name", { exact: true }).fill("Taken Over"), await page.getByRole("button", { name: "Create campaign" }).tap())],
        ["join a campaign", new URL(toJoin.link).pathname + new URL(toJoin.link).hash, () => page.getByRole("button", { name: "Join campaign" }).tap()],
      ];
      const kept = await stored();
      for (const [what, path, change] of changes) {
        await useSession(context, server, bree);
        // A path that differs by its fragment alone would not load the page again.
        await page.goto("about:blank");
        await page.goto(server.origin + path);
        await page.locator("main").first().waitFor();
        await page.waitForLoadState("networkidle");
        // The cookie changes under the tab, which hears nothing of it, as one that sleeps doesn't.
        await useSession(context, server, corin);
        await change();
        await page.getByText("Another sign-in took over this device, so this page stopped. Reload to carry on.", { exact: true }).waitFor({ timeout: 10_000 }).catch((err: unknown) => assert.fail(`${what}: ${String(err)}`));
        assert.deepEqual(await stored(), kept, what);
        assert.equal(await page.getByRole("main").getByRole("button").count(), 1, `${what}: Reload alone is left`);
      }
    } finally {
      await context.close();
    }
  });
});

describe("narrow screens", () => {
  let dm: TestAccount;
  let player: TestAccount;
  /** A DM's campaign with an 80-character name of words, and one with no space to break at. */
  let worded: string;
  let unbroken: string;
  /** A campaign the DM runs and the Player plays, archived. */
  let archived: string;

  before(async () => {
    dm = await signedUpAccount(server, { email: newAddress("narrow"), displayName: "Wilhelmina Thistlewood-Ashgrove of Vel".padEnd(40, "e") });
    player = await signedUpAccount(server, { email: newAddress("narrow-player"), displayName: "Corin" });
    worded = (await newCampaign(server, dm, longCampaignName("Settings"))).id;
    unbroken = (await newCampaign(server, dm, "Settings".repeat(10))).id;
    archived = (await newCampaign(server, dm, longCampaignName("Archived"))).id;
    await addMember(archived, player.email, "player");
    await db.query("update campaigns set archived_at = now() where id = $1", [archived]);
  });

  for (const size of WIDTHS) {
    test(`${size.width} px: Settings and its refusals and outcomes, the delete step, the archived banner for a DM and a Player, and Your campaigns after a delete`, async () => {
      const { context, page } = await open(size, `/c/${worded}/settings`, dm);
      try {
        await page.getByRole("heading", { level: 1, name: "Settings" }).waitFor();
        await layoutOk(page, size, "settings");
        if (size.phone) {
          await page.getByRole("button", { name: "Menu" }).tap();
          const settings = page.getByRole("dialog", { name: "Index" }).getByRole("link", { name: "Settings", exact: true });
          assert.equal(await settings.getAttribute("aria-current"), "page");
          await layoutOk(page, size, "settings-menu");
          await page.keyboard.press("Escape");
        } else {
          assert.equal(await page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: "Settings", exact: true }).getAttribute("aria-current"), "page");
        }

        const nameCard = page.getByRole("region", { name: "Name" });
        const name = nameCard.getByLabel("Name", { exact: true });
        const save = nameCard.getByRole("button", { name: "Save" });
        for (const [typed, words, shot] of [
          ["", "Give your campaign a name.", "settings-name-empty"],
          ["x".repeat(81), "Use at most 80 characters.", "settings-name-long"],
          ["\u3164\u2800", "Use at least one letter, number or symbol.", "settings-name-blank"],
        ] as const) {
          await name.fill(typed);
          await press(size, save);
          await page.locator("#campaignName-error").getByText(words).waitFor();
          await layoutOk(page, size, shot);
        }
        const current = (await row(worded))!.name;
        await name.fill(current);
        await press(size, save);
        await nameCard.getByRole("status").getByText("Name saved.").waitFor();
        await layoutOk(page, size, "settings-saved");

        const deleteCard = page.getByRole("region", { name: "Delete campaign" });
        await press(size, deleteCard.getByRole("button", { name: "Delete campaign" }));
        await deleteCard.getByLabel("Type the campaign's name to confirm").fill("Not this one");
        await press(size, deleteCard.getByRole("button", { name: "Delete for everyone" }));
        await page.locator("#deleteName-error").getByText("That isn't the campaign's name.").waitFor();
        await layoutOk(page, size, "settings-delete-wrong-name");

        await page.goto(`${server.origin}/c/${unbroken}/settings`);
        await page.getByRole("region", { name: "Delete campaign" }).getByText(`This deletes ${"Settings".repeat(10)} for everyone`, { exact: false }).waitFor();
        await layoutOk(page, size, "settings-unbroken-name");

        // An archived campaign, for its DM: Settings and Home under the banner.
        await page.goto(`${server.origin}/c/${archived}/settings`);
        await page.getByRole("region", { name: "Archived" }).getByRole("button", { name: "Reopen" }).waitFor();
        await page.getByRole("region", { name: "Archive" }).getByRole("button", { name: "Reopen campaign" }).waitFor();
        await layoutOk(page, size, "settings-archived");
        await page.goto(`${server.origin}/c/${archived}`);
        await press(size, homeStep(page, 1).line);
        await page.getByText("Reopen the campaign to invite people.").waitFor();
        await page.locator("#day-one-name").waitFor();
        const type = page.locator("#day-one-type");
        assert.deepEqual([await type.isDisabled(), await type.getAttribute("data-off")], [true, ""], "a list that can't be opened is drawn as off");
        const first = page.locator("#day-one-name");
        await first.focus();
        assert.deepEqual([await first.isDisabled(), await first.isEditable(), await first.getAttribute("data-off")], [false, false, ""], "a name that can't be typed is drawn as off beside it, and keeps the focus");
        await layoutOk(page, size, "day-one-archived");

        // A campaign made for this width and deleted, with the longest name.
        const doomedName = longCampaignName("Deleted");
        const doomed = await newCampaign(server, dm, doomedName);
        await page.goto(`${server.origin}/c/${doomed.id}/settings`);
        const doomedCard = page.getByRole("region", { name: "Delete campaign" });
        await press(size, doomedCard.getByRole("button", { name: "Delete campaign" }));
        await doomedCard.getByLabel("Type the campaign's name to confirm").fill(doomedName);
        await layoutOk(page, size, "settings-delete-step");
        await press(size, doomedCard.getByRole("button", { name: "Delete for everyone" }));
        await page.getByText(`${doomedName} is deleted.`).waitFor();
        await layoutOk(page, size, "campaigns-deleted");
      } finally {
        await context.close();
      }

      const theirs = await open(size, `/c/${archived}`, player);
      try {
        await theirs.page.getByRole("region", { name: "Archived" }).getByText(`${BANNER} A DM can reopen it.`, { exact: true }).waitFor();
        await layoutOk(theirs.page, size, "player-home-archived");
        await theirs.page.goto(`${server.origin}/c/${archived}/settings`);
        await theirs.page.getByText("Only a DM can rename, archive or delete this campaign.").waitFor();
        await layoutOk(theirs.page, size, "player-settings-archived");
      } finally {
        await theirs.context.close();
      }
    });
  }
});

describe("the pages' console", () => {
  test("no page logged an error or a warning, but for the browser's own line for a refused request, such as a wrong name's 400", () => {
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
