import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { clearLoopbackLimits, newAddress, PASSWORD, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign, onlyDmLinks } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, waitFor, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * Campaigns in the browser (docs/design/m2-campaigns.md, sections 5.1, 5.5,
 * 8 and 12, Flows end to end and Narrow screens, as far as creating and
 * opening a campaign reach): Your campaigns, New campaign and its
 * refusals, Day one, a Player's and a Viewer's Home, `/` opening the
 * campaign this device opened last, a removal seen at the next move, and
 * Delete account naming the campaigns to hand on. Every state is checked
 * at 320, 360, 390 and 768 px with an 80-character campaign name and a
 * 40-character display name, failing on anything that overflows sideways,
 * with 44 px targets on phones. Memberships other than a creator's are
 * made as the owner, since joining has a test file of its own.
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
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A display name of 40 characters, the most a name may have. */
const LONG_DISPLAY_NAME = "Wilhelmina Thistlewood-Ashgrove of Vel".padEnd(40, "e");

const shots = new Shots(SHOT_DIR === "0" ? null : SHOT_DIR);
let server: Server;
let browser: Browser;
let db: pg.Pool;
const consoles: ConsoleWatch[] = [];

before(async () => {
  server = await startServer({ port: E2E_PORT, databaseUrl: DATABASE_URL });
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

async function focusedId(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { id: string } | null } }).document.activeElement?.id);
}

/** Taps on a phone and clicks elsewhere, as a person would. */
async function press(size: Size, target: ReturnType<Page["getByRole"]>): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

/** What this device keeps as the campaign `/` opens. */
function lastOpened(page: Page): Promise<string | null> {
  return page.evaluate(() => (globalThis as unknown as { localStorage: { getItem(k: string): string | null } }).localStorage.getItem("hoard.lastCampaign"));
}

describe("a DM's first campaign", () => {
  test("from Your campaigns to Day one: the empty words, New campaign's refusals, Create campaign, the index's first row, and / opening the campaign again", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const { context, page } = await open(PHONE, "/", account);
    try {
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByRole("heading", { level: 1, name: "Your campaigns" }).waitFor();
      await page.getByText("You're not in a campaign yet. Start one, or open the invite link your DM sent you.").waitFor();
      await page.getByRole("link", { name: "New campaign" }).tap();
      await page.waitForURL(`${server.origin}/campaigns/new`);
      await page.getByRole("heading", { level: 1, name: "New campaign" }).waitFor();
      await page.getByText("You can change it later.").waitFor();
      const name = page.getByLabel("Name", { exact: true });
      const create = page.getByRole("button", { name: "Create campaign" });
      for (const [typed, words] of [
        ["", "Give your campaign a name."],
        ["\u3164\u2800", "Use at least one letter, number or symbol."],
        ["x".repeat(81), "Use at most 80 characters."],
      ] as const) {
        await name.fill(typed);
        await create.tap();
        await page.locator("#campaignName-error").getByText(words).waitFor();
        assert.equal(await focusedId(page), "campaignName", "focus moves to the name");
      }
      await name.fill("  Lanterns of Vel ");
      await create.tap();
      await page.waitForURL(new RegExp(`/c/${UUID}$`));
      const id = new URL(page.url()).pathname.slice(3);
      await page.getByRole("heading", { level: 1, name: "Lanterns of Vel" }).waitFor();
      await page.getByText("D&D 2024 rules · created today").waitFor();
      assert.equal(await lastOpened(page), id);

      await page.getByRole("button", { name: "Menu" }).tap();
      const menu = page.getByRole("dialog", { name: "Index" });
      const first = menu.getByRole("link", { name: "Lanterns of Vel, Just you so far. Your campaigns" });
      assert.equal(await first.textContent(), "LVLanterns of VelJust you so far");
      await first.tap();
      await page.waitForURL(`${server.origin}/campaigns`);
      const row = page.getByRole("list", { name: "Your campaigns" }).getByRole("link");
      await row.waitFor();
      assert.equal(await row.textContent(), "LVLanterns of VelDM", "the crest, the name and the role");
      assert.equal(await row.getAttribute("href"), `/c/${id}`);

      // The account's menu goes to Your campaigns from anywhere.
      await page.goto(`${server.origin}/account`);
      await page.getByRole("button", { name: "Account: Bree" }).tap();
      await page.getByRole("link", { name: "Your campaigns" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);

      // `/` opens the campaign this device opened last.
      await page.goto(server.origin);
      await page.waitForURL(`${server.origin}/c/${id}`);
      await page.getByRole("heading", { level: 1, name: "Lanterns of Vel" }).waitFor();
    } finally {
      await context.close();
    }
  });
});

describe("membership as the page sees it", () => {
  test("a Player and a Viewer see their own Home, and a removed Player is told at the next move, after which / opens Your campaigns", async () => {
    const dm = await signedUpAccount(server, { displayName: "Bree" });
    const player = await signedUpAccount(server, { email: newAddress("player"), displayName: "Corin" });
    const viewer = await signedUpAccount(server, { email: newAddress("viewer"), displayName: "Dana" });
    const campaign = await newCampaign(server, dm, "The Long Road");
    await addMember(campaign.id, player.email, "player");
    await addMember(campaign.id, viewer.email, "viewer");

    const watching = await open(WIDE, `/c/${campaign.id}`, viewer);
    try {
      await watching.page.getByRole("heading", { level: 1, name: "The Long Road" }).waitFor();
      await watching.page.getByText(/^You're a Viewer, so you read what the party reads\. It's in the sections /).waitFor();
      await watching.page.getByText("Nothing is shared yet.", { exact: true }).waitFor();
      // A page shared with the party is in its section, so Home no longer says that nothing is.
      await db.query("insert into pages (id, campaign_id, type, title, title_keys, audience, body) values (gen_random_uuid(), $1, 'place', 'The Docks', '{docks}', 'party', $2)", [campaign.id, { type: "doc", content: [{ type: "paragraph" }] }]);
      await watching.page.reload();
      await watching.page.getByRole("link", { name: "Places 1 page", exact: true }).waitFor();
      await watching.page.getByText(/^You're a Viewer, /).waitFor();
      assert.equal(await watching.page.getByText(/Nothing/).count(), 0, "nor do the words under the menu, which are for those who add pages");
    } finally {
      await watching.context.close();
    }

    const { context, page } = await open(WIDE, `/c/${campaign.id}`, player);
    try {
      await page.getByRole("heading", { level: 1, name: "The Long Road" }).waitFor();
      await page.getByText(/^You're a Player\. What your DM shares with you is in the sections /).waitFor();
      const index = page.getByRole("navigation", { name: "Campaign" });
      await index.getByText("3 members").waitFor();
      await index.getByText("Empty sections fill in as your DM shares pages or you add your own.", { exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: "Make invite link" }).count(), 0, "no Day one for a Player");
      await index.getByRole("link", { name: /^People/ }).click();
      await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
      assert.match((await page.getByRole("navigation", { name: "Breadcrumb" }).textContent()) ?? "", /^The Long Road\s\/\sPeople$/);
      // The list's own read is done, so only the next move can find the removal.
      await page.getByText("Nothing in this section is shared with you yet. A page you add here is yours alone.", { exact: true }).waitFor();

      await db.query("delete from campaign_members where campaign_id = $1 and account_id = (select id from users where email = $2)", [campaign.id, player.email]);
      await index.getByRole("link", { name: /^Places/ }).click();
      await page.getByText("This campaign isn't available to you. A DM may have removed you, or deleted it.").waitFor();
      assert.equal(await page.getByRole("navigation", { name: "Campaign" }).count(), 0, "the campaign's index is gone");
      assert.equal(await lastOpened(page), null, "and this device no longer opens it");
      await page.goto(server.origin);
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByText("You're not in a campaign yet. Start one, or open the invite link your DM sent you.").waitFor();
    } finally {
      await context.close();
    }
  });

  test("/ opens Your campaigns for a campaign this device kept that the account is no member of, and forgets it", async () => {
    const owner = await signedUpAccount(server, { displayName: "Bree" });
    const stranger = await signedUpAccount(server, { email: newAddress("stranger"), displayName: "Esk" });
    const theirs = await newCampaign(server, owner, "Not Yours");
    const context = await browser.newContext({ viewport: { width: PHONE.width, height: PHONE.height }, isMobile: true, hasTouch: true });
    try {
      await useSession(context, server, stranger);
      await context.addInitScript((id: string) => {
        const store = (globalThis as unknown as { localStorage: { setItem(k: string, v: string): void; getItem(k: string): string | null } }).localStorage;
        if (store.getItem("hoard.seeded") === null) {
          store.setItem("hoard.lastCampaign", id);
          store.setItem("hoard.seeded", "1");
        }
      }, theirs.id);
      const page = await context.newPage();
      const watch = new ConsoleWatch();
      watch.attach(page);
      consoles.push(watch);
      await page.goto(server.origin);
      await page.waitForURL(`${server.origin}/campaigns`);
      assert.equal(await lastOpened(page), null);
      await page.goto(`${server.origin}/c/${randomUUID()}`);
      await page.getByText("This campaign isn't available to you. A DM may have removed you, or deleted it.").waitFor();
      await page.getByRole("link", { name: "Your campaigns" }).tap();
      await page.waitForURL(`${server.origin}/campaigns`);
    } finally {
      await context.close();
    }
  });
});

describe("answers that land after the page moved on", () => {
  test("a new campaign whose answer lands after the page went to Account is made, and leaves the page on Account", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const { context, page } = await open(WIDE, "/campaigns/new", account);
    try {
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(`${server.origin}/api/campaigns`, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await held;
        return route.continue();
      });
      await page.getByLabel("Name", { exact: true }).fill("Late Lanterns");
      const answered = page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/api/campaigns");
      await page.getByRole("button", { name: "Create campaign" }).click();
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("link", { name: "Account", exact: true }).click();
      await page.waitForURL(`${server.origin}/account`);
      release();
      assert.equal((await answered).status(), 201);
      // A moment for the answer to reach the page, which then must stay put.
      await page.waitForTimeout(300);
      assert.equal(new URL(page.url()).pathname, "/account");
      await page.getByRole("button", { name: "Account: Bree" }).click();
      await page.getByRole("link", { name: "Your campaigns" }).click();
      await page.getByRole("list", { name: "Your campaigns" }).getByRole("link", { name: /Late Lanterns/ }).waitFor();
    } finally {
      await context.close();
    }
  });

  test("a campaign's answer that lands after the page moved to another campaign leaves / opening the other one", async () => {
    const account = await signedUpAccount(server, { displayName: "Bree" });
    const left = await newCampaign(server, account, "Left Behind");
    const opened = await newCampaign(server, account, "Opened Next");
    const { context, page } = await open(WIDE, `/c/${left.id}`, account);
    try {
      await page.getByRole("heading", { level: 1, name: "Left Behind" }).waitFor();
      assert.equal(await lastOpened(page), left.id);
      // Hold the answer to the next ask for the first campaign, which a move within it makes.
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      let asked = () => {};
      const reached = new Promise<void>((resolve) => (asked = resolve));
      await page.route(`${server.origin}/api/campaigns/${left.id}`, async (route) => {
        asked();
        await held;
        return route.continue();
      });
      await page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: /^People/ }).click();
      await reached;
      await page.getByRole("navigation", { name: "Campaign" }).getByRole("link", { name: /Your campaigns$/ }).click();
      await page.getByRole("list", { name: "Your campaigns" }).getByRole("link", { name: /Opened Next/ }).click();
      await page.getByRole("heading", { level: 1, name: "Opened Next" }).waitFor();
      assert.equal(await lastOpened(page), opened.id);
      const answered = page.waitForResponse((res) => new URL(res.url()).pathname === `/api/campaigns/${left.id}`);
      release();
      await answered;
      await page.waitForTimeout(300);
      assert.equal(await lastOpened(page), opened.id, "the answer for the campaign left behind changed nothing");
      await page.goto(server.origin);
      await page.waitForURL(`${server.origin}/c/${opened.id}`);
    } finally {
      await context.close();
    }
  });
});

describe("narrow screens", () => {
  let dm: TestAccount;
  /** An account in no campaign yet. */
  let newcomer: TestAccount;
  let unbroken: string;
  let worded: string;
  let played: string;
  let watched: string;
  let archived: string;

  before(async () => {
    dm = await signedUpAccount(server, { email: newAddress("narrow"), displayName: LONG_DISPLAY_NAME });
    newcomer = await signedUpAccount(server, { email: newAddress("newcomer"), displayName: LONG_DISPLAY_NAME });
    const other = await signedUpAccount(server, { email: newAddress("other"), displayName: "Corin" });
    // One name with no space to break at, and one of words, each the longest a name may be.
    unbroken = (await newCampaign(server, dm, "Lanterns".repeat(10))).id;
    worded = (await newCampaign(server, dm, longCampaignName("Lanterns"))).id;
    played = (await newCampaign(server, other, longCampaignName("Played"))).id;
    await addMember(played, dm.email, "player");
    watched = (await newCampaign(server, other, longCampaignName("Watched"))).id;
    await addMember(watched, dm.email, "viewer");
    archived = (await newCampaign(server, other, longCampaignName("Archived"))).id;
    await addMember(archived, dm.email, "viewer");
    await db.query("update campaigns set archived_at = now() where id = $1", [archived]);
  });

  for (const size of WIDTHS) {
    test(`${size.width} px: Your campaigns, New campaign and its refusals, Day one, a Player's Home, the menu, a campaign that is gone, and Delete account's campaigns`, async () => {
      const { context, page } = await open(size, "/campaigns", dm);
      try {
        await page.getByRole("heading", { level: 2, name: "Archived" }).waitFor();
        assert.equal(await page.getByRole("list", { name: "Your campaigns" }).getByRole("listitem").count(), 4);
        assert.equal(await page.getByRole("list", { name: "Archived" }).getByRole("listitem").count(), 1);
        await layoutOk(page, size, "your-campaigns");

        await page.goto(`${server.origin}/campaigns/new`);
        const name = page.getByLabel("Name", { exact: true });
        const create = page.getByRole("button", { name: "Create campaign" });
        await name.fill("x".repeat(81));
        await press(size, create);
        await page.locator("#campaignName-error").getByText("Use at most 80 characters.").waitFor();
        await layoutOk(page, size, "new-campaign-long");
        // The server's refusals, answered here so each shows without spending this account's real limits.
        await name.fill("Lanterns of Vel");
        for (const [answer, words, shot] of [
          [{ status: 403, body: { error: "email_unconfirmed" } }, "Confirm your email address before you start a campaign.", "new-campaign-unconfirmed"],
          [{ status: 409, body: { error: "campaign_limit", max: 20 } }, "You're a DM of 20 campaigns, the most this server allows. Delete one you no longer need first.", "new-campaign-cap"],
          [{ status: 429, body: { error: "rate_limited", limit: "campaigns:new", max: 5 }, retryAfter: "3600" }, "You've started 5 campaigns today, the most this server allows. Try again tomorrow.", "new-campaign-daily"],
        ] as const) {
          await page.route(`${server.origin}/api/campaigns`, (route) =>
            route.fulfill({ status: answer.status, contentType: "application/json", headers: "retryAfter" in answer ? { "retry-after": answer.retryAfter } : {}, body: JSON.stringify(answer.body) }),
          );
          await press(size, create);
          await page.getByRole("status").getByText(words).waitFor();
          assert.equal(await focusedId(page), "", "focus is on the words, which belong to no field");
          await layoutOk(page, size, shot);
          await page.unroute(`${server.origin}/api/campaigns`);
        }

        await page.goto(`${server.origin}/c/${unbroken}`);
        await page.getByRole("heading", { level: 1, name: "Lanterns".repeat(10) }).waitFor();
        await layoutOk(page, size, "day-one-long-name");
        if (size.phone) {
          await page.getByRole("button", { name: "Menu" }).tap();
          await page.getByRole("dialog", { name: "Index" }).waitFor();
          await layoutOk(page, size, "menu-long-name");
          await page.keyboard.press("Escape");
          // The browser still goes back from the menu's step for a moment, and a page loaded meanwhile would lose to that.
          await waitFor("the menu's step gone", () => page.evaluate(() => (globalThis as unknown as { history: { state: { sheet?: true } | null } }).history.state?.sheet !== true));
        }
        await page.goto(`${server.origin}/c/${worded}/people`);
        await page.getByRole("heading", { level: 1, name: "People" }).waitFor();
        await layoutOk(page, size, "section-long-name");
        // The section's own crumb stays whole, even beside a 40-character display name at 320 px. The campaign's keeps its first letter, and on a phone it is in Menu instead.
        const crumbs = page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("listitem");
        assert.equal(await crumbs.last().evaluate((el) => (el as unknown as { scrollWidth: number; clientWidth: number }).scrollWidth <= (el as unknown as { clientWidth: number }).clientWidth), true, "the section's crumb is whole");
        if (size.phone) assert.equal(await crumbs.count(), 1, "the section alone");
        else assert.ok(((await crumbs.first().boundingBox())?.width ?? 0) > 30, "the campaign's crumb shows");
        await page.goto(`${server.origin}/c/${played}`);
        const where = `in the sections ${size.phone ? "under Menu" : "on the left"}.`;
        await page.getByText(`You're a Player. What your DM shares with you is ${where} You can write pages of your own there too, and only you see them.`, { exact: true }).waitFor();
        await layoutOk(page, size, "player-home");
        await page.goto(`${server.origin}/c/${watched}`);
        await page.getByText(`You're a Viewer, so you read what the party reads. It's ${where}`, { exact: true }).waitFor();
        await layoutOk(page, size, "viewer-home");
        await page.goto(`${server.origin}/c/${randomUUID()}`);
        await page.getByText("This campaign isn't available to you. A DM may have removed you, or deleted it.").waitFor();
        await layoutOk(page, size, "campaign-gone");

        await page.goto(`${server.origin}/account`);
        const card = page.getByRole("region", { name: "Delete account", exact: true });
        await press(size, card.getByRole("button", { name: "Delete account" }));
        await card.getByLabel("Current password").fill(PASSWORD);
        await press(size, card.getByRole("button", { name: "Delete my account" }));
        const words = card.getByRole("status").filter({ hasText: "You're the only DM of" });
        await words.waitFor();
        // The unbroken name sorts last, so its full stop follows the last line it wraps to.
        const links = await onlyDmLinks(words);
        assert.deepEqual(
          links.map(({ name, mark }) => ({ name, mark })),
          [
            { name: (await campaignName(worded)) ?? "", mark: "" },
            { name: "Lanterns".repeat(10), mark: "." },
          ],
        );
        assert.deepEqual(links.filter((l) => !l.flows).map((l) => l.name), [], "each name and its mark run on as text");
        assert.match((await words.textContent()) ?? "", /^You're the only DM of .+ and .+\. Make another member a DM of each, or delete it, before you delete your account\.$/);
        for (const link of await words.getByRole("link").all()) assert.match((await link.getAttribute("href")) ?? "", new RegExp(`^/c/(${unbroken}|${worded})/settings$`));
        await layoutOk(page, size, "delete-account-only-dm");
        assert.equal((await fetch(`${server.origin}/api/account`, { headers: { cookie: `hoard=${dm.cookie}` } })).status, 200, "nothing was deleted");
      } finally {
        await context.close();
      }
    });

    test(`${size.width} px: Your campaigns with none yet, and New campaign's empty and blank names`, async () => {
      const { context, page } = await open(size, "/campaigns", newcomer);
      try {
        await page.getByText("You're not in a campaign yet. Start one, or open the invite link your DM sent you.").waitFor();
        await layoutOk(page, size, "your-campaigns-empty");
        await press(size, page.getByRole("link", { name: "New campaign" }));
        const create = page.getByRole("button", { name: "Create campaign" });
        await create.waitFor();
        await layoutOk(page, size, "new-campaign");
        await press(size, create);
        await page.locator("#campaignName-error").getByText("Give your campaign a name.").waitFor();
        await layoutOk(page, size, "new-campaign-empty");
        await page.getByLabel("Name", { exact: true }).fill("\u3164\u2800");
        await press(size, create);
        await page.locator("#campaignName-error").getByText("Use at least one letter, number or symbol.").waitFor();
        await layoutOk(page, size, "new-campaign-blank");
      } finally {
        await context.close();
      }
    });
  }
});

async function campaignName(id: string): Promise<string | undefined> {
  return (await db.query<{ name: string }>("select name from campaigns where id = $1", [id])).rows[0]?.name;
}

describe("the pages' console", () => {
  test("no page logged an error or a warning, but for the browser's own line for a refused request, such as a campaign's 404", () => {
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
