import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { clearLoopbackLimits, newAddress, PASSWORD, signedUpAccount, useSession, type TestAccount } from "./accounts.ts";
import { addMember, longCampaignName, newCampaign, onlyDmLinks } from "./campaigns.ts";
import { ConsoleWatch, DATABASE_URL, E2E_PORT, launchChrome, SHOT_DIR, Shots, startServer, type Server } from "./harness.ts";
import { checkCrumbs, checkSideways, checkTargets } from "./layout.ts";

/**
 * **Delete account** for the only DM of campaigns in the browser
 * (docs/design/m2-campaigns.md, section 5.6, Appendix F, and section 12's
 * Flows end to end and Narrow screens): the refusal names each campaign
 * the account is the only DM of, each a link to its Settings, where the
 * DM hands one on with **Leave campaign** and deletes another, after
 * which the account deletes. The refusal is checked at 320, 360, 390 and
 * 768 px with an 80-character campaign name and a 2-character one among
 * several, failing on anything that overflows sideways, on a link a tap at
 * its centre would miss, on a comma or full stop not right after its
 * name's last word, and, on phones, on a target under 44 px. Members
 * other than a campaign's maker are added as the owner.
 */

const WIDTHS = [
  { width: 320, height: 640, phone: true },
  { width: 360, height: 740, phone: true },
  { width: 390, height: 844, phone: true },
  { width: 768, height: 1024, phone: false },
] as const;
type Size = (typeof WIDTHS)[number];
const PHONE = WIDTHS[2];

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

/** Taps on a phone and clicks elsewhere, as a person would. */
async function press(size: Size, target: Locator): Promise<void> {
  if (size.phone) await target.tap();
  else await target.click();
}

/** The words of the element that has focus. */
async function focusedText(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (globalThis as unknown as { document: { activeElement: { textContent: string | null } | null } }).document.activeElement?.textContent?.trim());
}

/** Opens **Delete account** on the Account page and sends the current password, which the only-DM refusal answers before it checks. */
async function tryToDelete(page: Page, size: Size): Promise<Locator> {
  const card = page.getByRole("region", { name: "Delete account", exact: true });
  await press(size, card.getByRole("button", { name: "Delete account" }));
  await card.getByLabel("Current password").fill(PASSWORD);
  await press(size, card.getByRole("button", { name: "Delete my account" }));
  return card;
}

/**
 * The links a tap at their own centre would miss, as when one link's box
 * reaches over another's on the next line (D-261201-115). Each is
 * scrolled to the middle of the screen first, so the point is on it.
 */
function missedLinks(words: Locator): Promise<string[]> {
  return words.evaluate((p) => {
    type El = { textContent: string | null; closest(s: string): unknown; scrollIntoView(o: unknown): void; getBoundingClientRect(): { left: number; top: number; width: number; height: number } };
    const doc = (globalThis as unknown as { document: { elementFromPoint(x: number, y: number): El | null } }).document;
    const missed: string[] = [];
    for (const a of Array.from((p as unknown as { querySelectorAll(s: string): ArrayLike<El> }).querySelectorAll("a"))) {
      a.scrollIntoView({ block: "center" });
      const box = a.getBoundingClientRect();
      if (doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest("a") !== a) missed.push(a.textContent ?? "");
    }
    return missed;
  });
}

/** The refusal's words in the Delete account card, once they show. */
async function refusal(card: Locator): Promise<Locator> {
  const words = card.getByRole("status").filter({ hasText: "You're the only DM of" });
  await words.waitFor();
  return words;
}

async function roleOf(campaignId: string, email: string): Promise<string | undefined> {
  const { rows } = await db.query<{ role: string }>("select m.role from campaign_members m join users u on u.id = m.account_id where m.campaign_id = $1 and u.email = $2", [campaignId, email]);
  return rows[0]?.role;
}

describe("the only DM's Delete account", () => {
  test("names each campaign to hand on or delete, each link opens its Settings, and once both are done the account deletes", async () => {
    await clearLoopbackLimits();
    const bree = await signedUpAccount(server, { displayName: "Bree" });
    const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
    const dana = await signedUpAccount(server, { email: newAddress("dana"), displayName: "Dana" });
    const handed = await newCampaign(server, bree, "Lanterns of Vel");
    await addMember(handed.id, corin.email, "player");
    const solo = await newCampaign(server, bree, "The Long Road");
    // Another DM runs this one too, so it is no reason to refuse.
    const shared = await newCampaign(server, bree, "Ashen Watch");
    await addMember(shared.id, dana.email, "dm");
    const { context, page } = await open(PHONE, "/account", bree);
    try {
      let card = await tryToDelete(page, PHONE);
      let words = await refusal(card);
      assert.equal((await words.textContent()) ?? "", "You're the only DM of Lanterns of Vel and The Long Road. Make another member a DM of each, or delete it, before you delete your account.");
      assert.equal(await focusedText(page), (await words.textContent())?.trim(), "focus moves to the words");
      assert.deepEqual(await words.getByRole("link").evaluateAll((links) => links.map((a) => a.getAttribute("href"))), [`/c/${handed.id}/settings`, `/c/${solo.id}/settings`]);
      await layoutOk(page, PHONE, "only-dm-two");
      assert.equal(await roleOf(handed.id, bree.email), "dm", "nothing was deleted");

      // Lanterns of Vel goes to Corin through Leave campaign's picker.
      await press(PHONE, words.getByRole("link", { name: "Lanterns of Vel" }));
      await page.waitForURL(`${server.origin}/c/${handed.id}/settings`);
      const leave = page.getByRole("region", { name: "Leave campaign" });
      await press(PHONE, leave.getByRole("button", { name: "Leave campaign" }));
      await leave.getByText("You're the only DM. Pick who runs it next.").waitFor();
      await leave.getByLabel("Who runs it next", { exact: true }).selectOption({ label: "Corin" });
      await press(PHONE, leave.getByRole("button", { name: "Make DM and leave" }));
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByText("You left Lanterns of Vel.").waitFor();
      assert.equal(await roleOf(handed.id, corin.email), "dm");

      // The Long Road is left, by itself.
      await page.goto(`${server.origin}/account`);
      card = await tryToDelete(page, PHONE);
      words = await refusal(card);
      assert.equal((await words.textContent()) ?? "", "You're the only DM of The Long Road. Make another member a DM of it, or delete it, before you delete your account.");
      await layoutOk(page, PHONE, "only-dm-one");

      // It is deleted from its Settings.
      await press(PHONE, words.getByRole("link", { name: "The Long Road" }));
      await page.waitForURL(`${server.origin}/c/${solo.id}/settings`);
      const remove = page.getByRole("region", { name: "Delete campaign" });
      await press(PHONE, remove.getByRole("button", { name: "Delete campaign" }));
      await remove.getByLabel("Type the campaign's name to confirm").fill("The Long Road");
      await press(PHONE, remove.getByRole("button", { name: "Delete for everyone" }));
      await page.waitForURL(`${server.origin}/campaigns`);
      await page.getByText("The Long Road is deleted.").waitFor();

      // Nothing is left to hand on, so the account deletes and the device signs out.
      await page.goto(`${server.origin}/account`);
      await tryToDelete(page, PHONE);
      await page.waitForURL(`${server.origin}/signin`);
      const { rows } = await db.query("select 1 from users where email = $1", [bree.email]);
      assert.equal(rows.length, 0);
      assert.equal(await roleOf(shared.id, dana.email), "dm", "the campaign another DM ran stays theirs");
      assert.equal(await roleOf(handed.id, corin.email), "dm");
    } finally {
      await context.close();
    }
  });
});

describe("narrow screens", () => {
  for (const size of WIDTHS) {
    test(`the refusal at ${size.width} px names several campaigns, an 80-character name and a 2-character one among them, each a whole target`, async () => {
      await clearLoopbackLimits();
      const bree = await signedUpAccount(server, { displayName: "Bree Underhill of the Longest Name Guild" });
      const corin = await signedUpAccount(server, { email: newAddress("corin"), displayName: "Corin" });
      // Named to sort last, so its full stop follows a wrapped name.
      const long = await newCampaign(server, bree, longCampaignName("Wayward"));
      const road = await newCampaign(server, bree, "The Long Road");
      const vel = await newCampaign(server, bree, "Lanterns of Vel");
      // A name of 2 characters, which only the link's own box makes a 44 px target.
      const oz = await newCampaign(server, bree, "Oz");
      await addMember(vel.id, corin.email, "player");
      const { context, page } = await open(size, "/account", bree);
      try {
        const card = await tryToDelete(page, size);
        const words = await refusal(card);
        assert.match((await words.textContent()) ?? "", /^You're the only DM of .+, .+, .+ and .+\. Make another member a DM of each, or delete it, before you delete your account\.$/);
        const links = await onlyDmLinks(words);
        assert.deepEqual(
          links.map(({ name, mark, href }) => ({ name, mark, href })),
          [
            { name: vel.name, mark: ",", href: `/c/${vel.id}/settings` },
            { name: oz.name, mark: ",", href: `/c/${oz.id}/settings` },
            { name: road.name, mark: "", href: `/c/${road.id}/settings` },
            { name: long.name, mark: ".", href: `/c/${long.id}/settings` },
          ],
        );
        assert.ok((links[3]?.lines ?? 0) > 1, `the long name wraps at ${size.width} px`);
        assert.deepEqual(links.filter((l) => !l.flows).map((l) => l.name), [], `each name and its mark run on as text at ${size.width} px`);
        assert.deepEqual(links.filter((l) => l.boxUnderlined).map((l) => l.name), [], "only the name is underlined, not its mark");
        assert.deepEqual(await missedLinks(words), [], `at ${size.width} px`);
        await layoutOk(page, size, "only-dm-several");
      } finally {
        await context.close();
      }
    });
  }
});

describe("the pages' console", () => {
  test("no page logged an error or a warning, but for the browser's own line for a refused request", () => {
    for (const watch of consoles) {
      assert.deepEqual(watch.errors.filter((e) => !e.includes("Failed to load resource")), []);
      assert.deepEqual(watch.warnings, []);
    }
  });
});
